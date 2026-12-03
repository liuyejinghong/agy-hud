/**
 * Pure 5h / weekly quota capacity & burn-rate estimation engine for Agy HUD.
 * Zero external dependencies, zero I/O, language-agnostic structured outputs.
 */

export const HOLDS_FLOOR_PCT = 5;
export const HOUR_MS = 3600 * 1000;
export const FIVE_H_MS = 5 * HOUR_MS;
export const WEEK_MS = 7 * 24 * HOUR_MS;
export const DEFAULT_PRIOR_WEIGHT_PCT = 8;

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

export function weightedMedian(items) {
  const valid = items
    .filter((x) => Number.isFinite(x.value) && x.value > 0 && Number.isFinite(x.weight) && x.weight > 0)
    .sort((a, b) => a.value - b.value);
  if (!valid.length) return null;
  const totalW = valid.reduce((s, x) => s + x.weight, 0);
  let acc = 0;
  for (const x of valid) {
    acc += x.weight;
    if (acc >= totalW / 2) return x.value;
  }
  return valid[valid.length - 1].value;
}

/**
 * Classifies a model ID / display name into Antigravity's real quota pools.
 */
export function classifyModelPool(modelId) {
  const s = String(modelId || '').trim().toLowerCase();
  if (!s) return 'other';
  if (
    s.startsWith('gemini-') ||
    /gemini|orchestrator|neon|hydrogen|carbon|argon|flash/.test(s)
  ) {
    return 'gemini';
  }
  if (s.startsWith('claude-') || s.startsWith('gpt-') || /claude|gpt/.test(s)) {
    return 'claude_gpt';
  }
  return 'other';
}

/**
 * Computes effective [startMs, endMs] window bounds, narrowing to observedStartMs
 * when an early refill / cycle boundary was recorded inside the nominal span.
 */
export function effectiveWindowBounds(bucket, nowMs) {
  const spanMs = bucket.spanMs || (bucket.window === 'weekly' ? WEEK_MS : FIVE_H_MS);
  if (!Number.isFinite(bucket.resetTimeMs)) {
    return { ok: false, spanMs, startMs: null, endMs: null };
  }
  const nominalStart = bucket.resetTimeMs - spanMs;
  const startMs =
    Number.isFinite(bucket.observedStartMs) &&
    bucket.observedStartMs > nominalStart &&
    bucket.observedStartMs < nowMs
      ? bucket.observedStartMs
      : nominalStart;
  return { ok: true, spanMs, startMs, endMs: bucket.resetTimeMs };
}

/**
 * Computes Magpie-style even-pace deviation: positive means burning faster than even pace.
 */
export function computePace(usedPct, nowMs, bounds) {
  if (!bounds.ok) {
    return { elapsedPct: null, paceDeltaPct: null, elapsedMs: null, remTimeMs: null };
  }
  const elapsedMs = Math.max(0, nowMs - bounds.startMs);
  const remTimeMs = Math.max(0, bounds.endMs - nowMs);
  const elapsedPct = clamp((elapsedMs / bounds.spanMs) * 100, 0, 100);
  const paceDeltaPct = usedPct - elapsedPct;
  return { elapsedPct, paceDeltaPct, elapsedMs, remTimeMs };
}

/**
 * Computes dual-timescale burn-rate runway and exhaustion projection.
 * Returns structured fields only (all copy is localized in i18n.js).
 */
export function computeRunway(input, nowMs, bounds, pace, estFullUsd = null) {
  if (!bounds.ok) {
    return {
      status: 'neutral',
      mode: 'unknown',
      willExhaustBeforeReset: false,
      etaHours: null,
      leadHours: null,
      projectedEndUsedPct: null,
      projRemPct: null,
      burnPctPerHour: null,
    };
  }

  const usedPct = clamp(Number(input.usedPct) || 0, 0, 100);
  const remPct = Math.max(0, 100 - usedPct);
  const remHours = pace.remTimeMs / HOUR_MS;
  const elapsedHours = Math.max(0.08, pace.elapsedMs / HOUR_MS);

  if (usedPct >= 100) {
    return {
      status: 'danger',
      mode: 'exhausted',
      willExhaustBeforeReset: true,
      etaHours: 0,
      leadHours: remHours,
      projectedEndUsedPct: 100,
      projRemPct: 0,
      burnPctPerHour: 0,
    };
  }

  const avgPctPerHour = usedPct / elapsedHours;

  // Prefer snapshot-derived recent burn rate; fallback to recent local transcript spend velocity.
  let recentPctPerHour = Number.isFinite(input.recentBurnPctPerHour) ? input.recentBurnPctPerHour : null;
  if (
    recentPctPerHour === null &&
    Number.isFinite(estFullUsd) &&
    estFullUsd > 0 &&
    Number.isFinite(input.recentLocalCostUsd) &&
    input.recentLocalCostUsd > 0 &&
    Number.isFinite(input.recentWindowHours) &&
    input.recentWindowHours > 0
  ) {
    recentPctPerHour = ((input.recentLocalCostUsd / estFullUsd) * 100) / input.recentWindowHours;
  }

  let burnPctPerHour = avgPctPerHour;
  let mode = 'avg';
  if (
    input.window === '5h' &&
    recentPctPerHour !== null &&
    ((recentPctPerHour > avgPctPerHour * 1.35 && recentPctPerHour >= 4) ||
      (recentPctPerHour >= 25 && recentPctPerHour >= avgPctPerHour * 0.95))
  ) {
    burnPctPerHour = recentPctPerHour;
    mode = 'recent_burst';
  } else if (input.window === 'weekly' && recentPctPerHour !== null && recentPctPerHour > 0) {
    burnPctPerHour = avgPctPerHour * 0.6 + recentPctPerHour * 0.4;
    mode = 'weekly_blend';
  }

  if (burnPctPerHour <= 0.01) {
    return {
      status: 'ok',
      mode: 'idle',
      willExhaustBeforeReset: false,
      etaHours: null,
      leadHours: null,
      projectedEndUsedPct: usedPct,
      projRemPct: Math.round(remPct),
      burnPctPerHour: 0,
    };
  }

  const etaHours = remPct / burnPctPerHour;
  const projectedEndUsedPct = clamp(usedPct + burnPctPerHour * remHours, usedPct, 200);
  const willExhaustBeforeReset = etaHours < remHours;

  if (willExhaustBeforeReset) {
    const leadHours = Math.max(0, remHours - etaHours);
    const isDanger =
      mode === 'recent_burst' ||
      etaHours < 1.5 ||
      (input.window === '5h' ? leadHours >= 1.0 : leadHours >= 12);
    return {
      status: isDanger ? 'danger' : 'warn',
      mode,
      willExhaustBeforeReset: true,
      etaHours: Number(etaHours.toFixed(2)),
      leadHours: Number(leadHours.toFixed(2)),
      projectedEndUsedPct: Number(projectedEndUsedPct.toFixed(1)),
      projRemPct: 0,
      burnPctPerHour: Number(burnPctPerHour.toFixed(2)),
    };
  }

  const projRemPct = Math.max(0, Math.round(100 - projectedEndUsedPct));
  return {
    status: projRemPct < 15 ? 'warn' : 'ok',
    mode,
    willExhaustBeforeReset: false,
    etaHours: Number(etaHours.toFixed(2)),
    leadHours: 0,
    projectedEndUsedPct: Number(projectedEndUsedPct.toFixed(1)),
    projRemPct,
    burnPctPerHour: Number(burnPctPerHour.toFixed(2)),
  };
}

/**
 * Algorithm A: Faithful replica of yetone/magpie (window_holds.go + window_holds_carry.go + pace).
 */
export function estimateBucketMagpie(input, nowMs) {
  const bounds = effectiveWindowBounds(input, nowMs);
  const usedPct = clamp(Number(input.usedPct) || 0, 0, 100);
  const remPct = Math.max(0, 100 - usedPct);
  const pace = computePace(usedPct, nowMs, bounds);

  if (!bounds.ok) {
    return { ok: false, why: 'no_clock', carried: false, usedPct, remPct, pace };
  }
  if (usedPct < HOLDS_FLOOR_PCT) {
    if (input.prevCarriedHold && input.prevCarriedHold.estFullUsd > 0) {
      const p = input.prevCarriedHold;
      return {
        ok: true,
        why: '',
        carried: true,
        carriedAtMs: p.atMs || null,
        estFullUsd: p.estFullUsd,
        estRemUsd: p.estFullUsd * (remPct / 100),
        estFullNetTok: p.estFullNetTok || 0,
        estFullTotalTok: p.estFullTotalTok || 0,
        usedPct,
        remPct,
        pace,
      };
    }
    return { ok: false, why: 'low', carried: false, usedPct, remPct, pace };
  }
  if (!Number.isFinite(input.firstLogMs) || input.firstLogMs > bounds.startMs) {
    return { ok: false, why: 'before_log', carried: false, usedPct, remPct, pace };
  }
  const loc = input.localUsage || {};
  if ((loc.netTok || 0) <= 0 && (loc.costUsd || 0) <= 0) {
    return { ok: false, why: 'none_routed', carried: false, usedPct, remPct, pace };
  }
  if (input.dryRunPaidOtherwise) {
    return { ok: false, why: 'credits', carried: false, usedPct, remPct, pace };
  }

  const scale = 100 / usedPct;
  const estFullUsd = (loc.costUsd || 0) * scale;
  const estRemUsd = estFullUsd * (remPct / 100);
  const estFullNetTok = Math.round((loc.netTok || 0) * scale);
  const estFullTotalTok = Math.round((loc.totalTok || 0) * scale);

  return {
    ok: true,
    why: '',
    carried: false,
    estFullUsd,
    estRemUsd,
    estFullNetTok,
    estFullTotalTok,
    usedPct,
    remPct,
    scale,
    pace,
  };
}

/**
 * Algorithm B: Enhanced Hybrid Estimator for Agy HUD.
 * Upgrades Magpie with delta-interval weighted median, external leak detection,
 * Empirical Bayes prior shrinkage with change-point reset, confidence intervals,
 * and dual-timescale burn-rate runway.
 */
export function estimateBucketHybrid(input, nowMs, opts = {}) {
  const priorWeightPct = Number.isFinite(opts.priorWeightPct)
    ? Math.max(0, opts.priorWeightPct)
    : DEFAULT_PRIOR_WEIGHT_PCT;
  const bounds = effectiveWindowBounds(input, nowMs);
  const usedPct = clamp(Number(input.usedPct) || 0, 0, 100);
  const remPct = Math.max(0, 100 - usedPct);
  const pace = computePace(usedPct, nowMs, bounds);
  const loc = input.localUsage || { calls: 0, costUsd: 0, netTok: 0, totalTok: 0 };
  const prior = input.prior && input.prior.estFullUsd > 0 ? input.prior : null;

  if (!bounds.ok) {
    return {
      ok: false,
      why: 'no_clock',
      confidence: 'blocked',
      usedPct,
      remPct,
      pace,
      runway: computeRunway(input, nowMs, bounds, pace, null),
    };
  }
  if (input.dryRunPaidOtherwise) {
    return {
      ok: false,
      why: 'credits',
      confidence: 'blocked',
      usedPct,
      remPct,
      pace,
      runway: computeRunway(input, nowMs, bounds, pace, prior?.estFullUsd ?? null),
    };
  }

  // 1. Delta-interval weighted median from sequential quota snapshots
  const snaps = Array.isArray(input.snapshots) ? input.snapshots : [];
  const deltaSamplesUsd = [];
  const deltaSamplesTok = [];
  let deltaPctSum = 0;
  for (let i = 1; i < snaps.length; i++) {
    const prev = snaps[i - 1];
    const cur = snaps[i];
    const dPct = cur.usedPct - prev.usedPct;
    const dUsd = cur.cumLocalCostUsd - prev.cumLocalCostUsd;
    const dTok = (cur.cumLocalNetTok || 0) - (prev.cumLocalNetTok || 0);
    if (dPct >= 1.0 && dUsd > 0) {
      deltaSamplesUsd.push({ value: dUsd * (100 / dPct), weight: dPct });
      if (dTok > 0) deltaSamplesTok.push({ value: dTok * (100 / dPct), weight: dPct });
      deltaPctSum += dPct;
    }
  }
  const deltaEstUsd = weightedMedian(deltaSamplesUsd);
  const deltaEstTok = weightedMedian(deltaSamplesTok);

  // 2. Full-window ratio (when local log reaches window start & usedPct >= 5%)
  const logCoversStart = Number.isFinite(input.firstLogMs) && input.firstLogMs <= bounds.startMs;
  const hasFullObs = usedPct >= HOLDS_FLOOR_PCT && (loc.costUsd || 0) > 0 && logCoversStart;
  const fullEstUsd = hasFullObs ? loc.costUsd * (100 / usedPct) : null;
  const fullEstTok = hasFullObs && (loc.netTok || 0) > 0 ? loc.netTok * (100 / usedPct) : null;

  // 3. External leak detection (multi-device / CLI usage missing from local transcripts)
  let leakDetected = false;
  let externalSharePct = 0;
  let obsEstUsd = fullEstUsd;
  let obsEstTok = fullEstTok;
  let obsWeight = usedPct;
  let obsSource = 'full_window';

  if (deltaEstUsd && deltaPctSum >= 4) {
    if (fullEstUsd && fullEstUsd < 0.78 * deltaEstUsd) {
      leakDetected = true;
      externalSharePct = clamp((1 - fullEstUsd / deltaEstUsd) * 100, 0, 95);
      obsEstUsd = deltaEstUsd;
      obsEstTok = deltaEstTok || fullEstTok;
      obsWeight = deltaPctSum;
      obsSource = 'delta_calibrated';
    } else if (!fullEstUsd) {
      obsEstUsd = deltaEstUsd;
      obsEstTok = deltaEstTok;
      obsWeight = deltaPctSum;
      obsSource = 'delta_only';
    }
  }

  // 4. Cold start -> fallback to calibrated cross-cycle prior
  if (!obsEstUsd) {
    if (prior) {
      const estFullUsd = prior.estFullUsd;
      const estFullNetTok = prior.estFullNetTok || 0;
      const runway = computeRunway(input, nowMs, bounds, pace, estFullUsd);
      return {
        ok: true,
        why: '',
        source: 'prior',
        confidence: 'prior',
        estFullUsd,
        estRemUsd: estFullUsd * (remPct / 100),
        lowUsd: estFullUsd * 0.85,
        highUsd: estFullUsd * 1.15,
        relErrPct: 15,
        estFullNetTok,
        estFullTotalTok: prior.estFullTotalTok || 0,
        fullEstUsd,
        deltaEstUsd,
        deltaSamplesCount: deltaSamplesUsd.length,
        priorUsd: prior.estFullUsd,
        wLive: 0,
        leakDetected: false,
        externalSharePct: 0,
        regimeShift: false,
        usedPct,
        remPct,
        pace,
        runway,
      };
    }
    const why = usedPct < HOLDS_FLOOR_PCT ? 'low' : (!logCoversStart ? 'before_log' : 'none_routed');
    return {
      ok: false,
      why,
      confidence: 'blocked',
      usedPct,
      remPct,
      pace,
      runway: computeRunway(input, nowMs, bounds, pace, null),
    };
  }

  // 5. Empirical Bayes shrinkage + change-point reset (e.g. Pro -> Ultra upgrade)
  let estFullUsd = obsEstUsd;
  let estFullNetTok = obsEstTok || 0;
  let wLive = 1;
  let regimeShift = false;
  let source = obsSource;

  if (prior && priorWeightPct > 0) {
    const relDiff = Math.abs(obsEstUsd - prior.estFullUsd) / prior.estFullUsd;
    if (usedPct >= 12 && relDiff > 0.40 && (deltaSamplesUsd.length >= 2 || usedPct >= 20)) {
      regimeShift = true;
      wLive = 1;
      source = 'regime_shift';
    } else if (usedPct < 25 && !leakDetected) {
      wLive = obsWeight / (obsWeight + priorWeightPct);
      estFullUsd = wLive * obsEstUsd + (1 - wLive) * prior.estFullUsd;
      if (prior.estFullNetTok && obsEstTok) {
        estFullNetTok = Math.round(wLive * obsEstTok + (1 - wLive) * prior.estFullNetTok);
      }
      source = 'bayes_blend';
    } else if (!leakDetected) {
      wLive = obsWeight / (obsWeight + priorWeightPct * 0.4);
      estFullUsd = wLive * obsEstUsd + (1 - wLive) * prior.estFullUsd;
      if (prior.estFullNetTok && obsEstTok) {
        estFullNetTok = Math.round(wLive * obsEstTok + (1 - wLive) * prior.estFullNetTok);
      }
    }
  }

  const estFullTotalTok =
    (loc.totalTok || 0) > 0 && (loc.netTok || 0) > 0 && estFullNetTok > 0
      ? Math.round(estFullNetTok * (loc.totalTok / loc.netTok))
      : Math.round((loc.totalTok || 0) * (100 / Math.max(usedPct, 1)));

  // 6. Confidence tier & relative uncertainty interval
  let relErr = 0.04 + 0.45 / Math.max(obsWeight, 2);
  if (leakDetected) relErr += 0.07;
  if (regimeShift) relErr += 0.06;
  if (deltaSamplesUsd.length >= 2) {
    const vals = deltaSamplesUsd.map((s) => s.value);
    const spread = (Math.max(...vals) - Math.min(...vals)) / Math.max(estFullUsd, 1);
    relErr += Math.min(0.12, spread * 0.25);
  }
  relErr = clamp(relErr, 0.05, 0.40);

  let confidence = 'medium';
  if (obsWeight >= 20 && !leakDetected && relErr <= 0.12) confidence = 'high';
  else if (obsWeight < 8 || relErr >= 0.24) confidence = 'low';

  const runway = computeRunway(input, nowMs, bounds, pace, estFullUsd);

  return {
    ok: true,
    why: '',
    source,
    confidence,
    estFullUsd,
    estRemUsd: estFullUsd * (remPct / 100),
    lowUsd: estFullUsd * (1 - relErr),
    highUsd: estFullUsd * (1 + relErr),
    relErrPct: Math.round(relErr * 100),
    estFullNetTok: Math.round(estFullNetTok),
    estFullTotalTok,
    fullEstUsd,
    deltaEstUsd,
    deltaSamplesCount: deltaSamplesUsd.length,
    priorUsd: prior ? prior.estFullUsd : null,
    wLive: Number(wLive.toFixed(3)),
    leakDetected,
    externalSharePct: Math.round(externalSharePct),
    regimeShift,
    usedPct,
    remPct,
    pace,
    runway,
  };
}
