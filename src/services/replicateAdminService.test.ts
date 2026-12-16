import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  aggregateTopDemucsConsumers,
  computeEstimatedRemainingBalance,
  sanitizeReplicateBudgetConfig,
} from './replicateAdminService.ts';

describe('replicateAdminService helpers', () => {
  it('sanitizes Replicate budget config safely with fallbacks', () => {
    const fallback = { topUpUsd: 10, startDateYmd: '2026-04-01', vndPerUsd: 25500 };
    const clean = sanitizeReplicateBudgetConfig(
      { topUpUsd: 25.456, startDateYmd: '2026-05-10', vndPerUsd: 26000.4 },
      fallback
    );
    assert.deepEqual(clean, {
      topUpUsd: 25.46,
      startDateYmd: '2026-05-10',
      vndPerUsd: 26000,
    });

    const invalid = sanitizeReplicateBudgetConfig(
      { topUpUsd: -5, startDateYmd: 'invalid-date', vndPerUsd: 100 },
      fallback
    );
    assert.deepEqual(invalid, fallback);
  });

  it('aggregates Top Demucs Consumers across 7-day and 30-day windows', () => {
    const nowMs = Date.parse('2026-05-20T12:00:00.000Z');
    const dayMs = 24 * 60 * 60 * 1000;

    const result = aggregateTopDemucsConsumers(
      [
        {
          user_id: 'u1',
          created_at: new Date(nowMs - 1 * dayMs).toISOString(),
          audio_duration_sec: 45.5,
          profiles: { email: 'alice@shop.vn', full_name: 'Alice' },
        },
        {
          user_id: 'u1',
          created_at: new Date(nowMs - 10 * dayMs).toISOString(),
          audio_duration_sec: 120,
          profiles: { email: 'alice@shop.vn', full_name: 'Alice' },
        },
        {
          user_id: 'u2',
          created_at: new Date(nowMs - 2 * dayMs).toISOString(),
          audio_duration_sec: 30,
          profiles: [{ email: 'bob@agency.vn', full_name: 'Bob' }],
        },
        {
          user_id: 'u2',
          created_at: new Date(nowMs - 3 * dayMs).toISOString(),
          audio_duration_sec: 60,
          profiles: [{ email: 'bob@agency.vn', full_name: 'Bob' }],
        },
        {
          user_id: 'u2',
          created_at: new Date(nowMs - 4 * dayMs).toISOString(),
          audio_duration_sec: 15,
          profiles: [{ email: 'bob@agency.vn', full_name: 'Bob' }],
        },
        // Older than 30 days -> excluded
        {
          user_id: 'u1',
          created_at: new Date(nowMs - 45 * dayMs).toISOString(),
          audio_duration_sec: 300,
          profiles: { email: 'alice@shop.vn', full_name: 'Alice' },
        },
      ],
      nowMs
    );

    assert.equal(result.totalRuns30d, 5);
    assert.equal(result.rows.length, 2);

    // Bob has 3 runs in 30d -> ranked #1
    assert.equal(result.rows[0].email, 'bob@agency.vn');
    assert.equal(result.rows[0].runs7d, 3);
    assert.equal(result.rows[0].runs30d, 3);
    assert.equal(result.rows[0].totalDurationSec7d, 105);
    assert.equal(result.rows[0].totalDurationSec30d, 105);

    // Alice has 2 runs in 30d (1 in 7d) -> ranked #2
    assert.equal(result.rows[1].email, 'alice@shop.vn');
    assert.equal(result.rows[1].runs7d, 1);
    assert.equal(result.rows[1].runs30d, 2);
    assert.equal(result.rows[1].totalDurationSec7d, 45.5);
    assert.equal(result.rows[1].totalDurationSec30d, 165.5);
  });

  it('computes estimated remaining Replicate balance and low-balance flags', () => {
    const res = computeEstimatedRemainingBalance(
      { topUpUsd: 5, startDateYmd: '2026-05-01', vndPerUsd: 25500 },
      [
        { createdAt: '2026-04-28T10:00:00Z', estimatedCostUsd: 2.0, predictTimeSec: 100, status: 'succeeded' },
        { createdAt: '2026-05-05T10:00:00Z', estimatedCostUsd: 4.2, predictTimeSec: 200, status: 'succeeded' },
      ],
      6.2
    );
    assert.equal(res.spentSinceStartUsd, 4.2);
    assert.equal(res.remainingUsd, 0.8);
    assert.equal(res.isLowBalance, true);
    assert.equal(res.isDepleted, false);
  });
});
