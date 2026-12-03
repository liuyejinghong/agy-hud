/**
 * Lightweight local persistence store for Agy HUD quota calibration:
 * tracks sequential quota snapshots, cycle transitions, pool-isolated dry runs,
 * and cross-cycle historical priors. Atomic writes, debounced >= 30s.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HOUR_MS, weightedMedian } from './quota_estimator.mjs';

const STATE_FILE = 'quota-estimator.json';
const SAVE_DEBOUNCE_MS = 30_000;
const RESET_JITTER_MS = 10 * 60_000;
const SNAPSHOT_HEARTBEAT_MS = 5 * 60_000;
const MAX_SNAPSHOTS = 64;
const MAX_HISTORY_CYCLES = 12;

function bucketKeyOf(poolId, win) {
  return `${poolId}:${win}`;
}

function createEmptyBucketState() {
  return {
    activeCycle: null,
    historyCycles: [],
    lastCarried: null,
    lastQuotaFetchedAt: 0,
  };
}

function createActiveCycle(resetTimeMs, observedStartMs = null) {
  return {
    resetTimeMs,
    observedStartMs,
    lastUsedPct: 0,
    dryRun: { lastLeftMs: 0, firstDryMs: 0, paidOtherwise: false },
    snapshots: [],
    lastEstMeta: null,
  };
}

function computePriorFromHistory(historyCycles) {
  const clean = (Array.isArray(historyCycles) ? historyCycles : [])
    .filter((c) => c && c.clean && Number.isFinite(c.estFullUsd) && c.estFullUsd > 0)
    .slice(-8);
  if (!clean.length) return null;

  const usdItems = [];
  const netTokItems = [];
  const totalTokItems = [];
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i];
    const age = clean.length - 1 - i;
    const decay = Math.pow(0.85, age);
    const weight = Math.max(1, (c.usedPct || 10) * decay);
    usdItems.push({ value: c.estFullUsd, weight });
    if (c.estFullNetTok > 0) netTokItems.push({ value: c.estFullNetTok, weight });
    if (c.estFullTotalTok > 0) totalTokItems.push({ value: c.estFullTotalTok, weight });
  }

  const estFullUsd = weightedMedian(usdItems);
  if (!estFullUsd) return null;
  return {
    estFullUsd,
    estFullNetTok: Math.round(weightedMedian(netTokItems) || 0),
    estFullTotalTok: Math.round(weightedMedian(totalTokItems) || 0),
    cycleCount: clean.length,
  };
}

function computeRecentSnapshotBurn(snapshots, nowMs, windowName) {
  if (!Array.isArray(snapshots) || snapshots.length < 2) return null;
  const latest = snapshots[snapshots.length - 1];
  const minSpanMs = windowName === 'weekly' ? 2 * HOUR_MS : 10 * 60_000;
  const maxSpanMs = windowName === 'weekly' ? 24 * HOUR_MS : 60 * 60_000;

  let anchor = null;
  for (let i = snapshots.length - 2; i >= 0; i--) {
    const s = snapshots[i];
    const dt = latest.atMs - s.atMs;
    if (dt >= minSpanMs && dt <= maxSpanMs) {
      anchor = s;
    } else if (dt > maxSpanMs) {
      break;
    }
  }
  if (!anchor) return null;
  const dtHours = (latest.atMs - anchor.atMs) / HOUR_MS;
  const dPct = latest.usedPct - anchor.usedPct;
  if (dtHours <= 0 || dPct < 0) return null;
  if (nowMs - latest.atMs > maxSpanMs) return 0;
  return dPct / dtHours;
}

export function createQuotaStore({ stateDir = '', saveDebounceMs = SAVE_DEBOUNCE_MS } = {}) {
  const filePath = stateDir ? join(stateDir, STATE_FILE) : '';
  let data = { version: 1, buckets: {} };
  let dirty = false;
  let lastSavedAt = 0;

  function load() {
    if (!filePath || !existsSync(filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf-8'));
      if (parsed && parsed.version === 1 && parsed.buckets && typeof parsed.buckets === 'object') {
        data = parsed;
      }
    } catch {
      data = { version: 1, buckets: {} };
    }
  }
  load();

  function save(nowMs = Date.now(), { force = false } = {}) {
    if (!filePath || !dirty) return false;
    if (!force && lastSavedAt > 0 && nowMs - lastSavedAt < saveDebounceMs) return false;
    let tmpPath = '';
    try {
      mkdirSync(stateDir, { recursive: true });
      tmpPath = join(stateDir, `.quota-estimator-${process.pid}-${Date.now()}.tmp`);
      writeFileSync(tmpPath, JSON.stringify(data), 'utf-8');
      renameSync(tmpPath, filePath);
      dirty = false;
      lastSavedAt = nowMs;
      return true;
    } catch {
      if (tmpPath) {
        try { unlinkSync(tmpPath); } catch {}
      }
      return false;
    }
  }

  function ensureBucket(key) {
    if (!data.buckets[key] || typeof data.buckets[key] !== 'object') {
      data.buckets[key] = createEmptyBucketState();
    }
    const b = data.buckets[key];
    if (!Array.isArray(b.historyCycles)) b.historyCycles = [];
    return b;
  }

  function peekBucketHints(poolId, win) {
    const b = data.buckets[bucketKeyOf(poolId, win)];
    if (!b || !b.activeCycle) {
      return { observedStartMs: null, dryFirstMs: 0 };
    }
    return {
      observedStartMs: b.activeCycle.observedStartMs || null,
      dryFirstMs: b.activeCycle.dryRun?.firstDryMs || 0,
    };
  }

  function archiveCycle(b, active, nowMs) {
    const meta = active.lastEstMeta;
    const usedPct = active.lastUsedPct || 0;
    const isClean =
      usedPct >= 10 &&
      !active.dryRun?.paidOtherwise &&
      meta &&
      Number.isFinite(meta.estFullUsd) &&
      meta.estFullUsd > 0 &&
      !meta.leakDetected;

    if (!isClean) return;

    if (meta.regimeShift) {
      b.historyCycles = [];
    }
    b.historyCycles.push({
      endedAtMs: nowMs,
      usedPct,
      estFullUsd: meta.estFullUsd,
      estFullNetTok: meta.estFullNetTok || 0,
      estFullTotalTok: meta.estFullTotalTok || 0,
      clean: true,
    });
    if (b.historyCycles.length > MAX_HISTORY_CYCLES) {
      b.historyCycles = b.historyCycles.slice(-MAX_HISTORY_CYCLES);
    }
    b.lastCarried = {
      estFullUsd: meta.estFullUsd,
      estFullNetTok: meta.estFullNetTok || 0,
      estFullTotalTok: meta.estFullTotalTok || 0,
      atMs: nowMs,
    };
  }

  function recordAndGetState({
    poolId,
    window: win,
    usedPct,
    resetTimeMs,
    spanMs,
    nowMs = Date.now(),
    quotaFetchedAt = nowMs,
    localUsage = null,
    recentDryCalls = 0,
  }) {
    const key = bucketKeyOf(poolId, win);
    const b = ensureBucket(key);
    const remPct = Math.max(0, 100 - usedPct);
    const hasReset = Number.isFinite(resetTimeMs);

    if (hasReset && quotaFetchedAt > (b.lastQuotaFetchedAt || 0)) {
      b.lastQuotaFetchedAt = quotaFetchedAt;
      let active = b.activeCycle;

      const isNewCycle =
        !active ||
        !Number.isFinite(active.resetTimeMs) ||
        Math.abs(resetTimeMs - active.resetTimeMs) > RESET_JITTER_MS ||
        usedPct <= (active.lastUsedPct || 0) - 10;

      if (isNewCycle) {
        let observedStartMs = null;
        if (active) {
          archiveCycle(b, active, nowMs);
          const nominalStart = resetTimeMs - spanMs;
          if (Number.isFinite(active.resetTimeMs) && active.resetTimeMs <= nowMs) {
            observedStartMs = Math.max(active.resetTimeMs, nominalStart);
          } else if (usedPct <= (active.lastUsedPct || 0) - 10) {
            observedStartMs = nowMs;
          }
        }
        active = createActiveCycle(resetTimeMs, observedStartMs);
        b.activeCycle = active;
        dirty = true;
      } else {
        active.resetTimeMs = resetTimeMs;
      }

      active.lastUsedPct = usedPct;

      // Pool-isolated dry-run credit-contamination tracking
      if (remPct > 0) {
        active.dryRun.lastLeftMs = nowMs;
      } else {
        if (!active.dryRun.firstDryMs) {
          active.dryRun.firstDryMs = nowMs;
          dirty = true;
        }
        if (recentDryCalls > 0) {
          active.dryRun.paidOtherwise = true;
          dirty = true;
        }
      }

      // Throttled snapshot append (paired strictly with fresh quota reading)
      const locCost = Number(localUsage?.costUsd) || 0;
      const locNetTok = Number(localUsage?.netTok) || 0;
      const snaps = active.snapshots;
      const last = snaps.length ? snaps[snaps.length - 1] : null;
      const shouldAppend =
        !last ||
        Math.abs(usedPct - last.usedPct) >= 0.5 ||
        nowMs - last.atMs >= SNAPSHOT_HEARTBEAT_MS;

      if (shouldAppend) {
        snaps.push({
          atMs: quotaFetchedAt,
          usedPct,
          cumLocalCostUsd: Number(locCost.toFixed(4)),
          cumLocalNetTok: Math.round(locNetTok),
        });
        if (snaps.length > MAX_SNAPSHOTS) {
          active.snapshots = snaps.slice(-MAX_SNAPSHOTS);
        }
        dirty = true;
      }

      save(nowMs);
    }

    const active = b.activeCycle;
    const snapshots = active ? active.snapshots : [];
    const prior = computePriorFromHistory(b.historyCycles);
    const recentBurnPctPerHour = computeRecentSnapshotBurn(snapshots, nowMs, win);

    return {
      observedStartMs: active?.observedStartMs || null,
      dryRunPaidOtherwise: Boolean(active?.dryRun?.paidOtherwise),
      snapshots,
      prior,
      prevCarriedHold: b.lastCarried || null,
      recentBurnPctPerHour,
    };
  }

  function noteEstimateMeta(poolId, win, meta) {
    const b = data.buckets[bucketKeyOf(poolId, win)];
    if (!b || !b.activeCycle || !meta) return;
    b.activeCycle.lastEstMeta = {
      estFullUsd: meta.estFullUsd,
      estFullNetTok: meta.estFullNetTok || 0,
      estFullTotalTok: meta.estFullTotalTok || 0,
      leakDetected: Boolean(meta.leakDetected),
      regimeShift: Boolean(meta.regimeShift),
    };
    if (meta.estFullUsd > 0 && !meta.leakDetected && (b.activeCycle.lastUsedPct || 0) >= 10) {
      if (!b.lastCarried || Math.abs(b.lastCarried.estFullUsd - meta.estFullUsd) > 1) {
        b.lastCarried = {
          estFullUsd: meta.estFullUsd,
          estFullNetTok: meta.estFullNetTok || 0,
          estFullTotalTok: meta.estFullTotalTok || 0,
          atMs: Date.now(),
        };
        dirty = true;
      }
    }
  }

  return {
    peekBucketHints,
    recordAndGetState,
    noteEstimateMeta,
    flush: (nowMs = Date.now()) => save(nowMs, { force: true }),
    _getRawState: () => data,
  };
}
