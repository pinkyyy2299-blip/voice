import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAnalysisCacheKey,
  clearAllStudioCacheFromDb,
  clearMemoryStudioCacheForTesting,
  getCachedAnalysisFromDb,
  getCachedTtsAudioFromDb,
  getStudioCacheStats,
  saveCachedAnalysisToDb,
  saveCachedTtsAudioToDb,
} from './studioCacheDb';

test('getStudioCacheStats and clearAllStudioCacheFromDb inspect and wipe both analysis and TTS caches cleanly', async () => {
  clearMemoryStudioCacheForTesting();

  await saveCachedAnalysisToDb('test_analysis_1', {
    detectedMode: 'single',
    speakerCount: 1,
    title: 'Cache Test',
    characters: [],
    segments: [],
  });
  const sampleAudio = new Uint8Array(4096).buffer;
  await saveCachedTtsAudioToDb('test_tts_1', sampleAudio, 24000, 'gemini-2.5-pro-preview-tts');

  const statsBefore = await getStudioCacheStats();
  assert.equal(statsBefore.analysisCount, 1);
  assert.equal(statsBefore.ttsAudioCount, 1);
  assert.ok(statsBefore.totalBytes >= 4096);

  const cleared = await clearAllStudioCacheFromDb();
  assert.equal(cleared.clearedAnalysis, 1);
  assert.equal(cleared.clearedTts, 1);

  const statsAfter = await getStudioCacheStats();
  assert.equal(statsAfter.analysisCount, 0);
  assert.equal(statsAfter.ttsAudioCount, 0);
  assert.equal(statsAfter.totalBytes, 0);

  assert.equal(await getCachedAnalysisFromDb('test_analysis_1'), null);
  assert.equal(await getCachedTtsAudioFromDb('test_tts_1'), null);
});

test('buildAnalysisCacheKey preserves legacy hash when glossaryFingerprint is omitted/empty and changes hash when glossary is active or modified', async () => {
  const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  const legacyHash = await buildAnalysisCacheKey(bytes, {
    context: 'sales_livestream',
    forcedSpeakerMode: 'single',
  });
  const emptyGlossaryHash = await buildAnalysisCacheKey(bytes, {
    context: 'sales_livestream',
    forcedSpeakerMode: 'single',
    glossaryFingerprint: '   ',
  });
  assert.equal(emptyGlossaryHash, legacyHash);

  const withGlossaryA = await buildAnalysisCacheKey(bytes, {
    context: 'sales_livestream',
    forcedSpeakerMode: 'single',
    glossaryFingerprint: 'Shop ABC=>សប អេប៊ីស៊ី',
  });
  const withGlossaryB = await buildAnalysisCacheKey(bytes, {
    context: 'sales_livestream',
    forcedSpeakerMode: 'single',
    glossaryFingerprint: 'Shop ABC=>Shop ABC|VIP=>វីអាយភី',
  });

  assert.notEqual(withGlossaryA, legacyHash);
  assert.notEqual(withGlossaryB, legacyHash);
  assert.notEqual(withGlossaryA, withGlossaryB);
});

test('buildAnalysisCacheKey keeps legacy hash for fast/default mode and isolates pro 2-tier translation cache', async () => {
  const bytes = new Uint8Array([9, 8, 7, 6, 5, 4, 3, 2]);
  const omittedHash = await buildAnalysisCacheKey(bytes, {
    context: 'daily_family',
    forcedSpeakerMode: 'auto',
  });
  const fastHash = await buildAnalysisCacheKey(bytes, {
    context: 'daily_family',
    forcedSpeakerMode: 'auto',
    translationQuality: 'fast',
  });
  const proHash = await buildAnalysisCacheKey(bytes, {
    context: 'daily_family',
    forcedSpeakerMode: 'auto',
    translationQuality: 'pro',
  });

  assert.equal(fastHash, omittedHash);
  assert.notEqual(proHash, fastHash);
});
