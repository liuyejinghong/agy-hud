import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  FIVE_H_MS,
  HOUR_MS,
  WEEK_MS,
  classifyModelPool,
  estimateBucketHybrid,
  estimateBucketMagpie,
} from '../sidecars/hud/quota_estimator.mjs';
import { createQuotaStore } from '../sidecars/hud/quota_store.mjs';
import { createUsageScanner, parseTranscriptDetailed } from '../sidecars/hud/usage.mjs';

const NOW_MS = Date.parse('2026-12-03T14:31:33+08:00');
const FIRST_LOG_MS = Date.parse('2026-11-20T13:19:38Z');

test('classifyModelPool maps Antigravity models to exact quota pools', () => {
  for (const m of [
    'gemini-4-neon-xhigh',
    'gemini-4-hydrogen-high',
    'gemini-4-carbon-high',
    'gemini-4-argon-high',
    'gemini-3.8-flash',
    'gemini-flash-worker-agy',
    'gemini-pro-orchestrator-neon',
    'Orchestrator (Neon)',
  ]) {
    assert.equal(classifyModelPool(m), 'gemini', `expected gemini for ${m}`);
  }
  for (const m of ['claude-opus-5-5-high', 'claude-sonnet-5-5-medium', 'gpt-oss-120b', 'Claude Opus 5.5']) {
    assert.equal(classifyModelPool(m), 'claude_gpt', `expected claude_gpt for ${m}`);
  }
  assert.equal(classifyModelPool('some-custom-model'), 'other');
  assert.equal(classifyModelPool(''), 'other');
});

test('parseTranscriptDetailed preserves minute-level precision alongside hourly rows', () => {
  const sample = [
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-03T06:05:12Z',
      model: 'claude-opus-5-5-high',
      input_tokens: 1000,
      cache_read_tokens: 5000,
      output_tokens: 500,
    }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-03T06:42:55Z',
      model: 'claude-opus-5-5-high',
      input_tokens: 2000,
      cache_read_tokens: 10000,
      output_tokens: 800,
    }),
  ].join('\n');

  const parsed = parseTranscriptDetailed(sample);
  assert.equal(parsed.rows.length, 1, 'same hour merges into 1 hourly row');
  assert.equal(parsed.minuteRows.length, 2, 'different minutes stay separate for 5h accuracy');
  assert.equal(parsed.minTsMs, Date.parse('2026-12-03T06:05:12Z'));
});

test('Scenario 1: real snapshot matches expected baseline for Magpie & Hybrid', () => {
  const gemini5h = {
    window: '5h',
    usedPct: 20.0,
    resetTimeMs: NOW_MS + 45 * 1000,
    spanMs: FIVE_H_MS,
    firstLogMs: FIRST_LOG_MS,
    dryRunPaidOtherwise: false,
    localUsage: { calls: 1085, costUsd: 107.05, netTok: 19_520_000, totalTok: 238_680_000 },
    snapshots: [
      { atMs: NOW_MS - 3 * HOUR_MS, usedPct: 8.5, cumLocalCostUsd: 45.4, cumLocalNetTok: 8_200_000 },
      { atMs: NOW_MS, usedPct: 20.0, cumLocalCostUsd: 107.05, cumLocalNetTok: 19_520_000 },
    ],
    prior: { estFullUsd: 528, estFullNetTok: 96_000_000, estFullTotalTok: 1_160_000_000, cycleCount: 9 },
  };

  const m = estimateBucketMagpie(gemini5h, NOW_MS);
  const h = estimateBucketHybrid(gemini5h, NOW_MS);
  assert.equal(m.ok, true);
  assert.ok(Math.abs(m.estFullUsd - 535.25) < 0.5);
  assert.equal(h.ok, true);
  assert.equal(h.confidence, 'high');
  assert.ok(h.estFullUsd > 525 && h.estFullUsd < 545);
});

test('Scenario 2: cold start (<5%) returns HoldsLow in Magpie and calibrated prior in Hybrid', () => {
  const cold = {
    window: '5h',
    usedPct: 2.1,
    resetTimeMs: NOW_MS + 4.7 * HOUR_MS,
    spanMs: FIVE_H_MS,
    firstLogMs: FIRST_LOG_MS,
    dryRunPaidOtherwise: false,
    localUsage: { calls: 42, costUsd: 11.4, netTok: 2_100_000, totalTok: 24_000_000 },
    snapshots: [],
    prior: { estFullUsd: 532, estFullNetTok: 97_000_000, estFullTotalTok: 1_180_000_000, cycleCount: 9 },
    prevCarriedHold: null,
  };

  const m = estimateBucketMagpie(cold, NOW_MS);
  const h = estimateBucketHybrid(cold, NOW_MS);
  assert.equal(m.ok, false);
  assert.equal(m.why, 'low');
  assert.equal(h.ok, true);
  assert.equal(h.confidence, 'prior');
  assert.equal(h.estFullUsd, 532);
  assert.ok(Math.abs(h.estRemUsd - 532 * 0.979) < 0.5);
});

test('Scenario 3: external leak detection recovers true capacity via delta-interval slope', () => {
  const leaked = {
    window: '5h',
    usedPct: 32.0,
    resetTimeMs: NOW_MS + 2.3 * HOUR_MS,
    spanMs: FIVE_H_MS,
    firstLogMs: FIRST_LOG_MS,
    dryRunPaidOtherwise: false,
    localUsage: { calls: 690, costUsd: 75.04, netTok: 13_600_000, totalTok: 162_000_000 },
    snapshots: [
      { atMs: NOW_MS - 1.5 * HOUR_MS, usedPct: 18.0, cumLocalCostUsd: 0, cumLocalNetTok: 0 },
      { atMs: NOW_MS - 1.0 * HOUR_MS, usedPct: 22.5, cumLocalCostUsd: 24.12, cumLocalNetTok: 4_380_000 },
      { atMs: NOW_MS - 0.5 * HOUR_MS, usedPct: 27.2, cumLocalCostUsd: 49.31, cumLocalNetTok: 8_950_000 },
      { atMs: NOW_MS, usedPct: 32.0, cumLocalCostUsd: 75.04, cumLocalNetTok: 13_600_000 },
    ],
    prior: { estFullUsd: 530, estFullNetTok: 96_000_000, cycleCount: 9 },
  };

  const m = estimateBucketMagpie(leaked, NOW_MS);
  const h = estimateBucketHybrid(leaked, NOW_MS);
  assert.ok(m.estFullUsd < 240, 'raw Magpie severely underestimates on external leak');
  assert.equal(h.ok, true);
  assert.equal(h.leakDetected, true);
  assert.ok(h.externalSharePct >= 50);
  assert.ok(h.estFullUsd > 515 && h.estFullUsd < 555, `recovered ~536, got ${h.estFullUsd}`);
});

test('Scenario 4: Swarm burst burn triggers danger early-exhaustion warning', () => {
  const burst = {
    window: '5h',
    usedPct: 16.0,
    resetTimeMs: NOW_MS + (4 * 60 + 35) * 60_000,
    spanMs: FIVE_H_MS,
    firstLogMs: FIRST_LOG_MS,
    dryRunPaidOtherwise: false,
    recentBurnPctPerHour: 38.4,
    localUsage: { calls: 840, costUsd: 86.2, netTok: 15_700_000, totalTok: 192_000_000 },
    snapshots: [],
    prior: { estFullUsd: 532, estFullNetTok: 97_000_000, cycleCount: 9 },
  };

  const h = estimateBucketHybrid(burst, NOW_MS);
  assert.equal(h.runway.willExhaustBeforeReset, true);
  assert.equal(h.runway.status, 'danger');
  assert.equal(h.runway.mode, 'recent_burst');
  assert.ok(h.runway.etaHours > 2.0 && h.runway.etaHours < 2.4);
});

test('Scenario 5: 2x plan upgrade triggers regimeShift and drops stale prior', () => {
  const upgraded = {
    window: '5h',
    usedPct: 22.0,
    resetTimeMs: NOW_MS + 2.25 * HOUR_MS,
    spanMs: FIVE_H_MS,
    firstLogMs: FIRST_LOG_MS,
    dryRunPaidOtherwise: false,
    localUsage: { calls: 2150, costUsd: 238.0, netTok: 43_000_000, totalTok: 520_000_000 },
    snapshots: [
      { atMs: NOW_MS - 2 * HOUR_MS, usedPct: 6.0, cumLocalCostUsd: 64.8, cumLocalNetTok: 11_700_000 },
      { atMs: NOW_MS - 1 * HOUR_MS, usedPct: 14.0, cumLocalCostUsd: 151.4, cumLocalNetTok: 27_400_000 },
      { atMs: NOW_MS, usedPct: 22.0, cumLocalCostUsd: 238.0, cumLocalNetTok: 43_000_000 },
    ],
    prior: { estFullUsd: 535, estFullNetTok: 97_000_000, cycleCount: 9 },
  };

  const h = estimateBucketHybrid(upgraded, NOW_MS);
  assert.equal(h.ok, true);
  assert.equal(h.regimeShift, true);
  assert.equal(h.wLive, 1);
  assert.ok(h.estFullUsd > 1070 && h.estFullUsd < 1095);
});

test('Scenario 6: dry-run credits blocks affected pool only', () => {
  const claudeDry = {
    window: '5h',
    usedPct: 100,
    resetTimeMs: NOW_MS + 1.2 * HOUR_MS,
    spanMs: FIVE_H_MS,
    firstLogMs: FIRST_LOG_MS,
    dryRunPaidOtherwise: true,
    localUsage: { calls: 260, costUsd: 29.4, netTok: 4_600_000, totalTok: 27_000_000 },
    snapshots: [],
  };
  assert.equal(estimateBucketMagpie(claudeDry, NOW_MS).why, 'credits');
  const h = estimateBucketHybrid(claudeDry, NOW_MS);
  assert.equal(h.ok, false);
  assert.equal(h.why, 'credits');
  assert.equal(h.confidence, 'blocked');
});

test('quota_store handles cycle archive, reset jitter, early refill, dry-run, persistence, and corrupt JSON', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-hud-qstore-'));
  try {
    const store = createQuotaStore({ stateDir: dir, saveDebounceMs: 0 });
    const reset1 = NOW_MS + 3 * HOUR_MS;

    // 1. Initial reading + mature progress
    store.recordAndGetState({
      poolId: 'gemini',
      window: '5h',
      usedPct: 12.0,
      resetTimeMs: reset1,
      spanMs: FIVE_H_MS,
      nowMs: NOW_MS,
      quotaFetchedAt: NOW_MS,
      localUsage: { costUsd: 64.0, netTok: 11_000_000 },
    });
    store.noteEstimateMeta('gemini', '5h', {
      estFullUsd: 533.3,
      estFullNetTok: 91_600_000,
      estFullTotalTok: 1_100_000_000,
      leakDetected: false,
      regimeShift: false,
    });

    // 2. Small reset jitter (3 min) must NOT start a new cycle
    const sJitter = store.recordAndGetState({
      poolId: 'gemini',
      window: '5h',
      usedPct: 15.0,
      resetTimeMs: reset1 + 3 * 60_000,
      spanMs: FIVE_H_MS,
      nowMs: NOW_MS + 15 * 60_000,
      quotaFetchedAt: NOW_MS + 15 * 60_000,
      localUsage: { costUsd: 80.0, netTok: 13_800_000 },
    });
    assert.equal(sJitter.snapshots.length, 2, 'jitter stays in same cycle');
    assert.equal(sJitter.prior, null, 'not archived yet');

    // 3. New cycle after reset -> archives previous clean cycle into prior
    const afterReset = reset1 + 10 * 60_000;
    const sNew = store.recordAndGetState({
      poolId: 'gemini',
      window: '5h',
      usedPct: 1.2,
      resetTimeMs: afterReset + FIVE_H_MS - 10 * 60_000,
      spanMs: FIVE_H_MS,
      nowMs: afterReset,
      quotaFetchedAt: afterReset,
      localUsage: { costUsd: 6.4, netTok: 1_100_000 },
    });
    assert.ok(sNew.prior && Math.abs(sNew.prior.estFullUsd - 533.3) < 0.5, 'prior populated from archived cycle');
    assert.equal(sNew.snapshots.length, 1, 'snapshots reset for new cycle');

    // 4. Pool-isolated dry-run on claude_gpt does not affect gemini
    store.recordAndGetState({
      poolId: 'claude_gpt',
      window: '5h',
      usedPct: 100,
      resetTimeMs: afterReset + 2 * HOUR_MS,
      spanMs: FIVE_H_MS,
      nowMs: afterReset,
      quotaFetchedAt: afterReset,
      localUsage: { costUsd: 16, netTok: 2_500_000 },
      recentDryCalls: 0,
    });
    const cDry = store.recordAndGetState({
      poolId: 'claude_gpt',
      window: '5h',
      usedPct: 100,
      resetTimeMs: afterReset + 2 * HOUR_MS,
      spanMs: FIVE_H_MS,
      nowMs: afterReset + 5 * 60_000,
      quotaFetchedAt: afterReset + 5 * 60_000,
      localUsage: { costUsd: 20, netTok: 3_100_000 },
      recentDryCalls: 3,
    });
    assert.equal(cDry.dryRunPaidOtherwise, true);
    assert.equal(store.peekBucketHints('gemini', '5h').dryFirstMs, 0);

    // 5. Flush & reload from disk
    store.flush(afterReset + 6 * 60_000);
    const reloaded = createQuotaStore({ stateDir: dir });
    const gReload = reloaded.recordAndGetState({
      poolId: 'gemini',
      window: '5h',
      usedPct: 1.2,
      resetTimeMs: afterReset + FIVE_H_MS - 10 * 60_000,
      spanMs: FIVE_H_MS,
      nowMs: afterReset,
      quotaFetchedAt: afterReset, // same fetchedAt -> read-only
      localUsage: { costUsd: 6.4, netTok: 1_100_000 },
    });
    assert.ok(gReload.prior && Math.abs(gReload.prior.estFullUsd - 533.3) < 0.5, 'persisted prior survives reload');

    // 6. Corrupt JSON recovers cleanly without throwing
    writeFileSync(join(dir, 'quota-estimator.json'), '{bad json', 'utf-8');
    const recovered = createQuotaStore({ stateDir: dir });
    assert.deepEqual(recovered._getRawState().buckets, {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Real-data smoke test against local ~/.gemini/antigravity/brain (read-only)', (t) => {
  const appData = join(homedir(), '.gemini', 'antigravity');
  if (!existsSync(join(appData, 'brain'))) {
    t.skip('No local Antigravity brain directory found');
    return;
  }
  const pricingPath = new URL('../sidecars/hud/pricing.json', import.meta.url).pathname;
  const scanner = createUsageScanner({ appData, pricingPath });
  const now = Date.now();
  const queries = [
    { key: 'gemini:5h', poolId: 'gemini', startMs: now - FIVE_H_MS, endMs: now, recentWindowMs: 45 * 60_000, drySinceMs: 0 },
    { key: 'gemini:weekly', poolId: 'gemini', startMs: now - WEEK_MS, endMs: now, recentWindowMs: 24 * HOUR_MS, drySinceMs: 0 },
  ];

  const first = scanner.getPoolWindowUsage(queries, { nowMs: now });
  assert.ok(Number.isFinite(first.firstLogMs), 'firstLogMs populated');
  assert.ok(first.results.has('gemini:5h'));

  const t0 = Date.now();
  const second = scanner.getPoolWindowUsage(queries, { nowMs: now + 100 });
  const incMs = Date.now() - t0;
  assert.ok(incMs < 200, `incremental query should be fast (<200ms), took ${incMs}ms`);

  const gWk = second.results.get('gemini:weekly');
  const est = estimateBucketHybrid(
    {
      window: 'weekly',
      usedPct: 30,
      resetTimeMs: now + 4 * 24 * HOUR_MS,
      spanMs: WEEK_MS,
      firstLogMs: second.firstLogMs,
      dryRunPaidOtherwise: false,
      localUsage: gWk,
      snapshots: [],
    },
    now
  );
  if (gWk.costUsd > 0) {
    assert.equal(est.ok, true);
    assert.ok(Number.isFinite(est.estFullUsd) && est.estFullUsd > 0);
  }
});
