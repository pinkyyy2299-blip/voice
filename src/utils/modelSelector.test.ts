import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildInitialModelQueue,
  buildInitialTtsModelQueue,
  DEFAULT_ANALYSIS_MODEL,
  extractTransientStatusCode,
  FALLBACK_ANALYSIS_MODEL,
  isModelNotFoundError,
  isRecoverableMediaFormatError,
  isTransientUnavailableError,
  normalizeModelId,
  parsePcmSampleRateFromMime,
  sanitizeRawApiError,
  SECONDARY_FALLBACK_ANALYSIS_MODEL,
  selectRankedGenerateContentModels,
  selectRankedTtsModels,
  selectStableRescueModels,
} from './modelSelector';

test('buildInitialModelQueue shares working Tab 1 default model and deduplicates preference', () => {
  assert.deepEqual(buildInitialModelQueue('auto'), [
    DEFAULT_ANALYSIS_MODEL,
    FALLBACK_ANALYSIS_MODEL,
    SECONDARY_FALLBACK_ANALYSIS_MODEL,
  ]);
  assert.deepEqual(buildInitialModelQueue('auto'), [
    'gemini-2.5-flash',
    'gemini-2.5-pro',
    'gemini-2.0-flash',
  ]);

  assert.deepEqual(buildInitialModelQueue('gemini-2.5-flash-lite'), [
    'gemini-2.5-flash-lite',
    DEFAULT_ANALYSIS_MODEL,
    FALLBACK_ANALYSIS_MODEL,
    SECONDARY_FALLBACK_ANALYSIS_MODEL,
  ]);

  assert.deepEqual(buildInitialModelQueue('models/gemini-2.5-flash', ['gemini-2.5-flash-lite']), [
    DEFAULT_ANALYSIS_MODEL,
    FALLBACK_ANALYSIS_MODEL,
    SECONDARY_FALLBACK_ANALYSIS_MODEL,
    'gemini-2.5-flash-lite',
  ]);
});

test('selectRankedGenerateContentModels excludes TTS/Embedding/Imagen and prioritizes reliable active Flash models', () => {
  const ranked = selectRankedGenerateContentModels([
    { name: 'models/text-embedding-004', supportedActions: ['embedContent'] },
    { name: 'models/gemini-2.5-flash-preview-tts', supportedActions: ['generateContent'] },
    { name: 'models/gemini-3.8-flash-tts', supportedActions: ['generateContent'] },
    { name: 'models/imagen-4.0-generate-001', supportedActions: ['predict'] },
    { name: 'models/gemini-2.0-flash', supportedActions: ['generateContent'] },
    { name: 'models/gemini-2.5-pro', supportedActions: ['generateContent'] },
    { name: 'models/gemini-2.5-flash', supportedActions: ['generateContent'] },
    { name: 'models/gemini-2.5-flash-lite', supportedActions: ['generateContent'] },
  ]);

  assert.equal(ranked[0], 'gemini-2.5-flash');
  assert.equal(ranked.includes('gemini-2.5-pro'), true);
  assert.equal(ranked.includes('gemini-2.0-flash'), true);
  assert.equal(ranked.includes('gemini-2.5-flash-preview-tts'), false);
  assert.equal(ranked.includes('gemini-3.8-flash-tts'), false);
  assert.equal(ranked.includes('text-embedding-004'), false);
  assert.equal(ranked.includes('imagen-4.0-generate-001'), false);
});

test('selectRankedGenerateContentModels skips already-tried models', () => {
  const ranked = selectRankedGenerateContentModels(
    [
      { name: 'models/gemini-2.5-flash', supportedActions: ['generateContent'] },
      { name: 'models/gemini-2.0-flash', supportedActions: ['generateContent'] },
    ],
    new Set(['gemini-2.5-flash'])
  );

  assert.deepEqual(ranked, ['gemini-2.0-flash']);
});

test('error classifiers and raw error sanitizer behave safely', () => {
  assert.equal(isModelNotFoundError({ status: 404, message: 'Not Found' }), true);
  assert.equal(
    isModelNotFoundError(new Error('models/gemini-2.5-flash is not found for API version v1beta')),
    true
  );
  assert.equal(isModelNotFoundError({ status: 429, message: 'RESOURCE_EXHAUSTED' }), false);

  assert.equal(
    isRecoverableMediaFormatError({ status: 400, message: 'INVALID_ARGUMENT: Unable to process input video' }),
    true
  );
  assert.equal(
    isRecoverableMediaFormatError({ status: 429, message: 'RESOURCE_EXHAUSTED' }),
    false
  );
  assert.equal(
    isRecoverableMediaFormatError({ status: 403, message: 'API_KEY_INVALID' }),
    false
  );

  assert.equal(normalizeModelId('models/gemini-2.5-flash'), 'gemini-2.5-flash');
  assert.equal(normalizeModelId('../bad/path'), '');

  const sanitized = sanitizeRawApiError('Request failed with key AIzaSyABCDEF1234567890xyz in url ?key=secret123');
  assert.equal(sanitized.includes('AIzaSyABCDEF'), false);
  assert.equal(sanitized.includes('secret123'), false);
  assert.equal(sanitized.includes('REDACTED'), true);
});

test('selectRankedTtsModels strictly keeps only Gemini TTS models and ranks newest first', () => {
  const ranked = selectRankedTtsModels(
    [
      { name: 'models/gemini-2.5-pro', supportedActions: ['generateContent'] },
      { name: 'models/gemini-2.5-flash', supportedActions: ['generateContent'] },
      { name: 'models/text-embedding-004', supportedActions: ['embedContent'] },
      { name: 'models/gemini-2.5-pro-preview-tts', supportedActions: ['generateContent'] },
      { name: 'models/gemini-2.5-flash-preview-tts', supportedActions: ['generateContent'] },
      { name: 'models/gemini-3.8-flash-tts', supportedActions: ['generateContent'] },
      { name: 'models/gemini-3.8-flash-lite-tts', supportedActions: ['generateContent'] },
    ],
    new Set(['gemini-3.8-flash-lite-tts'])
  );

  assert.deepEqual(ranked, [
    'gemini-3.8-flash-tts',
    'gemini-2.5-flash-preview-tts',
    'gemini-2.5-pro-preview-tts',
  ]);
  assert.equal(ranked.includes('gemini-2.5-pro'), false);
  assert.equal(ranked.includes('gemini-2.5-flash'), false);
});

test('buildInitialTtsModelQueue orders requested -> fallback -> remaining known TTS models without duplicates', () => {
  assert.deepEqual(buildInitialTtsModelQueue('auto', 'gemini-2.5-flash-preview-tts'), [
    'gemini-2.5-flash-preview-tts',
    'gemini-2.5-pro-preview-tts',
    'gemini-3.8-flash-lite-tts',
    'gemini-3.8-flash-tts',
  ]);

  assert.deepEqual(
    buildInitialTtsModelQueue('gemini-2.5-pro-preview-tts', 'gemini-2.5-flash-preview-tts'),
    [
      'gemini-2.5-pro-preview-tts',
      'gemini-2.5-flash-preview-tts',
      'gemini-3.8-flash-lite-tts',
      'gemini-3.8-flash-tts',
    ]
  );
});

test('parsePcmSampleRateFromMime extracts sample rate safely with 24000Hz fallback', () => {
  assert.equal(parsePcmSampleRateFromMime('audio/L16;codec=pcm;rate=24000'), 24000);
  assert.equal(parsePcmSampleRateFromMime('audio/pcm; rate=16000'), 16000);
  assert.equal(parsePcmSampleRateFromMime('audio/wav'), 24000);
  assert.equal(parsePcmSampleRateFromMime(undefined, 24000), 24000);
});

test('isTransientUnavailableError and extractTransientStatusCode accurately classify 503/500/504 without misclassifying 429/404/403', () => {
  assert.equal(isTransientUnavailableError({ status: 503, message: 'UNAVAILABLE: high demand' }), true);
  assert.equal(extractTransientStatusCode({ status: 503, message: 'UNAVAILABLE' }), 503);

  assert.equal(isTransientUnavailableError({ status: 500, message: 'INTERNAL server error' }), true);
  assert.equal(extractTransientStatusCode({ status: 500, message: 'INTERNAL' }), 500);

  assert.equal(isTransientUnavailableError({ status: 504, message: 'DEADLINE_EXCEEDED' }), true);
  assert.equal(extractTransientStatusCode({ status: 504, message: 'gateway timeout' }), 504);

  assert.equal(isTransientUnavailableError(new Error('This model is currently experiencing high demand')), true);
  assert.equal(extractTransientStatusCode(new Error('DEADLINE_EXCEEDED while calling model')), 504);
  assert.equal(extractTransientStatusCode(new Error('INTERNAL error occurred')), 500);

  // Never classify 429, 404, 403, 401, or 400 as transient overload
  assert.equal(isTransientUnavailableError({ status: 429, message: 'RESOURCE_EXHAUSTED' }), false);
  assert.equal(isTransientUnavailableError({ status: 404, message: 'NOT_FOUND' }), false);
  assert.equal(isTransientUnavailableError({ status: 403, message: 'PERMISSION_DENIED' }), false);
  assert.equal(isTransientUnavailableError({ status: 400, message: 'API_KEY_INVALID' }), false);
  assert.equal(isTransientUnavailableError({ status: 503, isRateLimit: true, message: '429' }), false);
});

test('selectStableRescueModels prioritizes stable non-preview Flash models and excludes already-tried models', () => {
  const candidates = selectStableRescueModels(
    [
      'gemini-2.5-flash-preview-05-20',
      'gemini-2.0-flash-exp',
      'gemini-2.5-flash-preview-tts',
      'gemini-4-hydrogen',
      'gemini-2.5-flash',
      'gemini-3.5-flash-lite',
      'gemini-2.5-pro',
    ],
    ['gemini-4-hydrogen']
  );

  assert.equal(candidates.includes('gemini-4-hydrogen'), false);
  assert.equal(candidates.includes('gemini-2.5-flash-preview-tts'), false);
  // Stable non-preview Flash models come BEFORE preview/exp models
  const stableFlashIdx = candidates.indexOf('gemini-2.5-flash');
  const previewIdx = candidates.indexOf('gemini-2.5-flash-preview-05-20');
  const expIdx = candidates.indexOf('gemini-2.0-flash-exp');
  assert.ok(stableFlashIdx >= 0);
  assert.ok(previewIdx > stableFlashIdx);
  assert.ok(expIdx > stableFlashIdx);
});


