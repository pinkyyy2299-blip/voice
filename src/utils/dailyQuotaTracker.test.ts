import test from 'node:test';
import assert from 'node:assert/strict';
import {
  estimateFreeTierDailyCapForModel,
  getDailyQuotaSnapshot,
  getPacificDateString,
  recordApiQuotaEvent,
  resetDailyQuotaTracker,
  subscribeDailyQuota,
} from './dailyQuotaTracker.ts';

test('dailyQuotaTracker tracks Pacific-day Gemini calls, 60s RPM, and offload ratio accurately', () => {
  const T0 = Date.UTC(2026, 6, 15, 20, 0, 0); // 13:00 PDT on 2026-07-15
  resetDailyQuotaTracker(T0);

  let notified = 0;
  const unsub = subscribeDailyQuota(() => {
    notified += 1;
  });

  try {
    recordApiQuotaEvent({ provider: 'gemini', outcome: 'ok', model: 'gemini-2.5-flash', keyId: 'k1', nowMs: T0 });
    recordApiQuotaEvent({ provider: 'gemini', outcome: '429', model: 'gemini-2.5-flash', keyId: 'k1', nowMs: T0 + 5_000 });
    recordApiQuotaEvent({ provider: 'gemini', outcome: 'ok', model: 'gemini-2.5-flash-preview-tts', keyId: 'k2', nowMs: T0 + 10_000 });
    recordApiQuotaEvent({ provider: 'groqStt', outcome: 'ok', nowMs: T0 + 11_000 });
    recordApiQuotaEvent({ provider: 'groqLlm', outcome: 'ok', nowMs: T0 + 12_000 });
    recordApiQuotaEvent({ provider: 'azureSpeech', outcome: 'ok', nowMs: T0 + 13_000 });
    recordApiQuotaEvent({ provider: 'cacheHit', outcome: 'ok', count: 4, nowMs: T0 + 14_000 });

    const snap = getDailyQuotaSnapshot(T0 + 20_000);
    assert.equal(snap.pacificDate, '2026-07-15');
    assert.equal(snap.geminiCallsToday, 3);
    assert.equal(snap.gemini429Today, 1);
    assert.equal(snap.geminiRpmLast60s, 3);
    assert.equal(snap.offloadedCallsToday, 3);
    assert.equal(snap.cacheSavedToday, 4);
    assert.equal(snap.totalSavedFromGemini, 7);
    assert.equal(snap.offloadRatioPct, 70); // 7 / (3 + 7) = 70%
    assert.equal(snap.models.length, 2);
    assert.equal(snap.models[0].model, 'gemini-2.5-flash');
    assert.equal(snap.models[0].ok, 1);
    assert.equal(snap.models[0].rateLimited429, 1);
    assert.equal(snap.keys['k1']?.ok, 1);
    assert.equal(snap.keys['k1']?.rateLimited429, 1);
    assert.equal(notified, 7);

    // After 61s, rolling 60s RPM drops to 0 while daily totals remain intact
    const afterMinute = getDailyQuotaSnapshot(T0 + 75_000);
    assert.equal(afterMinute.geminiRpmLast60s, 0);
    assert.equal(afterMinute.geminiCallsToday, 3);

    // Next Pacific calendar day auto-resets all daily counters
    const nextPacificDay = Date.UTC(2026, 6, 16, 8, 0, 0); // 01:00 PDT on 2026-07-16
    assert.equal(getPacificDateString(nextPacificDay), '2026-07-16');
    const resetSnap = getDailyQuotaSnapshot(nextPacificDay);
    assert.equal(resetSnap.pacificDate, '2026-07-16');
    assert.equal(resetSnap.geminiCallsToday, 0);
    assert.equal(resetSnap.totalSavedFromGemini, 0);
  } finally {
    unsub();
    resetDailyQuotaTracker();
  }
});

test('estimateFreeTierDailyCapForModel assigns conservative family caps (TTS < Pro < Flash < Flash-Lite)', () => {
  assert.equal(estimateFreeTierDailyCapForModel('gemini-2.5-flash-preview-tts'), 15);
  assert.equal(estimateFreeTierDailyCapForModel('gemini-2.5-pro'), 100);
  assert.equal(estimateFreeTierDailyCapForModel('gemini-2.5-flash'), 250);
  assert.equal(estimateFreeTierDailyCapForModel('gemini-3.5-flash-lite'), 1000);
});
