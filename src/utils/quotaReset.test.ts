import test from 'node:test';
import assert from 'node:assert/strict';
import { nextPacificQuotaResetMs, dailyQuotaCooldownSeconds } from './quotaReset';

test('Pacific quota resets at 08:00 UTC during PST and 07:00 UTC during PDT', () => {
  assert.equal(nextPacificQuotaResetMs(Date.parse('2026-12-25T01:00:00Z')), Date.parse('2026-12-25T08:00:00Z'));
  assert.equal(nextPacificQuotaResetMs(Date.parse('2026-07-01T01:00:00Z')), Date.parse('2026-07-01T07:00:00Z'));
  assert.equal(nextPacificQuotaResetMs(Date.parse('2026-12-25T08:00:00Z')), Date.parse('2026-12-26T08:00:00Z'));
});
test('daily cooldown is not 15 minutes when midnight is hours away', () => {
  assert.equal(dailyQuotaCooldownSeconds(Date.parse('2026-12-25T06:00:00Z')), 7205);
});
