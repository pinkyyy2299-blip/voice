import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildInitialModelQueue,
  buildInitialTtsModelQueue,
  DEFAULT_ANALYSIS_MODEL,
  extractSuggestedReplacementModel,
  extractTransientStatusCode,
  FALLBACK_ANALYSIS_MODEL,
  isModelNotFoundError,
  isRecoverableMediaFormatError,
  isRetiredDefaultModel,
  isTransientUnavailableError,
  normalizeModelId,
  parsePcmSampleRateFromMime,
  sanitizeRawApiError,
  SECONDARY_FALLBACK_ANALYSIS_MODEL,
  selectRankedGenerateContentModels,
  selectRankedTtsModels,
  selectStableRescueModels,
} from './modelSelector';

test('buildInitialModelQueue defaults to gemini-3.8-flash first and keeps gemini-3.* models unblocked', () => {
  assert.deepEqual(buildInitialModelQueue('auto'), [
    DEFAULT_ANALYSIS_MODEL,
    FALLBACK_ANALYSIS_MODEL,
    SECONDARY_FALLBACK_ANALYSIS_MODEL,
  ]);
  assert.deepEqual(buildInitialModelQueue('auto'), [
    'gemini-3.8-flash',
    'gemini-3.5-flash-lite',
    'gemini-2.5-flash-lite',
  ]);

  assert.equal(isRetiredDefaultModel('gemini-1.5-pro'), true);
  assert.equal(isRetiredDefaultModel('models/gemini-1.0-pro'), true);
  assert.equal(isRetiredDefaultModel('gemini-3.0-flash'), false);
  assert.equal(isRetiredDefaultModel('gemini-3.1-pro-preview'), false);
  assert.equal(isRetiredDefaultModel('gemini-2.5-pro'), false);

  // Live gemini-3.* and preview models are allowed directly in queue
  assert.deepEqual(
    buildInitialModelQueue('gemini-3.1-pro-preview', ['gemini-3.0-flash', 'gemini-2.5-flash']),
    [
      'gemini-3.1-pro-preview',
      'gemini-3.0-flash',
      'gemini-2.5-flash',
      'gemini-3.8-flash',
      'gemini-3.5-flash-lite',
      'gemini-2.5-flash-lite',
    ]
  );

  // Retired 1.5 models are stripped cleanly
  assert.deepEqual(buildInitialModelQueue('models/gemini-1.5-pro', ['gemini-3.0-flash']), [
    'gemini-3.0-flash',
    'gemini-3.8-flash',
    'gemini-3.5-flash-lite',
    'gemini-2.5-flash-lite',
  ]);
});

test('selectRankedGenerateContentModels unblocks gemini-3.* / previews, ranks highest version first (3.5 > 3.1 > 3.0 > 2.5, stable before preview), and excludes TTS/Embedding/Imagen', () => {
  const ranked = selectRankedGenerateContentModels([
    { name: 'models/text-embedding-004', supportedActions: ['embedContent'] },
    { name: 'models/gemini-2.5-flash-preview-tts', supportedActions: ['generateContent'] },
    { name: 'models/gemini-3.8-flash-tts', supportedActions: ['generateContent'] },
    { name: 'models/imagen-4.0-generate-001', supportedActions: ['predict'] },
    { name: 'models/gemini-2.0-flash', supportedActions: ['generateContent'] },
    { name: 'models/gemini-2.5-pro', supportedActions: ['generateContent'] },
    { name: 'models/gemini-3.1-pro-preview', supportedActions: ['generateContent'] },
    { name: 'models/gemini-3.0-flash-preview', supportedActions: ['generateContent'] },
    { name: 'models/gemini-3.0-flash', supportedActions: ['generateContent'] },
    { name: 'models/gemini-3.5-pro', supportedActions: ['generateContent'] },
    { name: 'models/gemini-2.5-flash', supportedActions: ['generateContent'] },
  ]);

  // Highest version first: 3.5 > 3.1 > 3.0 (stable before preview) > 2.5 > 2.0
  assert.equal(ranked[0], 'gemini-3.5-pro');
  assert.equal(ranked[1], 'gemini-3.1-pro-preview');
  assert.ok(ranked.indexOf('gemini-3.0-flash') < ranked.indexOf('gemini-3.0-flash-preview'));
  assert.ok(ranked.indexOf('gemini-3.0-flash') < ranked.indexOf('gemini-2.5-flash'));
  assert.equal(ranked.includes('gemini-2.5-flash-preview-tts'), false);
  assert.equal(ranked.includes('gemini-3.8-flash-tts'), false);
  assert.equal(ranked.includes('text-embedding-004'), false);
  assert.equal(ranked.includes('imagen-4.0-generate-001'), false);
});

test('selectRankedGenerateContentModels skips already-tried models', () => {
  const ranked = selectRankedGenerateContentModels(
    [
      { name: 'models/gemini-3.0-flash', supportedActions: ['generateContent'] },
      { name: 'models/gemini-2.5-flash', supportedActions: ['generateContent'] },
      { name: 'models/gemini-2.0-flash', supportedActions: ['generateContent'] },
    ],
    new Set(['gemini-3.0-flash'])
  );

  assert.deepEqual(ranked, ['gemini-2.5-flash', 'gemini-2.0-flash']);
});

test('error classifiers detect 404/no-longer-available and extract Google suggested replacement model', () => {
  assert.equal(isModelNotFoundError({ status: 404, message: 'Not Found' }), true);
  assert.equal(
    isModelNotFoundError(new Error('models/gemini-2.5-flash is not found for API version v1beta')),
    true
  );
  const deprecated404 = {
    status: 404,
    message:
      'This model models/gemini-2.5-pro is no longer available to new users. Please update your code to use models/gemini-3.0-flash for the latest features and improvements.',
  };
  assert.equal(isModelNotFoundError(deprecated404), true);
  assert.equal(
    extractSuggestedReplacementModel(deprecated404, 'gemini-2.5-pro'),
    'gemini-3.0-flash'
  );
  assert.equal(isModelNotFoundError({ status: 429, message: 'RESOURCE_EXHAUSTED' }), false);

  assert.equal(
    isRecoverableMediaFormatError({
      status: 400,
      message: 'INVALID_ARGUMENT: Unable to process input video',
    }),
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

  assert.equal(normalizeModelId('models/gemini-3.0-flash'), 'gemini-3.0-flash');
  assert.equal(normalizeModelId('../bad/path'), '');

  const sanitized = sanitizeRawApiError(
    'Request failed with key AIzaSyABCDEF1234567890xyz and gsk_GroqSecretToken1234567890 in url ?key=secret123'
  );
  assert.equal(sanitized.includes('AIzaSyABCDEF'), false);
  assert.equal(sanitized.includes('gsk_GroqSecretToken'), false);
  assert.equal(sanitized.includes('secret123'), false);
  assert.equal(sanitized.includes('REDACTED'), true);
});

test('selectRankedTtsModels dynamically keeps any *-tts model and ranks Pro TTS above Flash TTS', () => {
  const ranked = selectRankedTtsModels([
    { name: 'models/gemini-3.0-flash', supportedActions: ['generateContent'] },
    { name: 'models/gemini-2.5-pro', supportedActions: ['generateContent'] },
    { name: 'models/text-embedding-004', supportedActions: ['embedContent'] },
    { name: 'models/gemini-2.5-flash-preview-tts', supportedActions: ['generateContent'] },
    { name: 'models/gemini-2.5-pro-preview-tts', supportedActions: ['generateContent'] },
    { name: 'models/gemini-3.0-flash-tts', supportedActions: ['generateContent'] },
  ]);

  assert.deepEqual(ranked, [
    'gemini-2.5-pro-preview-tts',
    'gemini-3.0-flash-tts',
    'gemini-2.5-flash-preview-tts',
  ]);
  assert.equal(ranked.includes('gemini-3.0-flash'), false);
  assert.equal(ranked.includes('gemini-2.5-pro'), false);
});

test('buildInitialTtsModelQueue defaults to live Flash TTS models without duplicates', () => {
  assert.deepEqual(buildInitialTtsModelQueue('auto', 'gemini-3.8-flash-tts'), [
    'gemini-3.8-flash-tts',
    'gemini-3.8-flash-lite-tts',
    'gemini-2.5-flash-preview-tts',
  ]);

  assert.deepEqual(
    buildInitialTtsModelQueue('gemini-2.5-flash-preview-tts', 'gemini-3.8-flash-tts'),
    ['gemini-2.5-flash-preview-tts', 'gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts']
  );

  assert.deepEqual(
    buildInitialTtsModelQueue('auto', 'gemini-3.8-flash-tts', [
      'gemini-3.0-pro-tts',
      'gemini-3.0-flash-tts',
    ]),
    [
      'gemini-3.0-pro-tts',
      'gemini-3.0-flash-tts',
      'gemini-3.8-flash-tts',
      'gemini-3.8-flash-lite-tts',
      'gemini-2.5-flash-preview-tts',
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
  assert.equal(
    isTransientUnavailableError({ status: 503, message: 'UNAVAILABLE: high demand' }),
    true
  );
  assert.equal(extractTransientStatusCode({ status: 503, message: 'UNAVAILABLE' }), 503);

  assert.equal(
    isTransientUnavailableError({ status: 500, message: 'INTERNAL server error' }),
    true
  );
  assert.equal(extractTransientStatusCode({ status: 500, message: 'INTERNAL' }), 500);

  assert.equal(
    isTransientUnavailableError({ status: 504, message: 'DEADLINE_EXCEEDED' }),
    true
  );
  assert.equal(extractTransientStatusCode({ status: 504, message: 'gateway timeout' }), 504);

  assert.equal(
    isTransientUnavailableError(new Error('This model is currently experiencing high demand')),
    true
  );
  assert.equal(
    extractTransientStatusCode(new Error('DEADLINE_EXCEEDED while calling model')),
    504
  );
  assert.equal(extractTransientStatusCode(new Error('INTERNAL error occurred')), 500);

  // Never classify 429, 404, 403, 401, or 400 as transient overload
  assert.equal(isTransientUnavailableError({ status: 429, message: 'RESOURCE_EXHAUSTED' }), false);
  assert.equal(isTransientUnavailableError({ status: 404, message: 'NOT_FOUND' }), false);
  assert.equal(isTransientUnavailableError({ status: 403, message: 'PERMISSION_DENIED' }), false);
  assert.equal(isTransientUnavailableError({ status: 400, message: 'API_KEY_INVALID' }), false);
  assert.equal(
    isTransientUnavailableError({ status: 503, isRateLimit: true, message: '429' }),
    false
  );
});

test('selectStableRescueModels excludes timeout-prone 3.7 flash, includes 3.8 flash first, and prioritizes 3.8-flash -> 3.6-flash -> 3.5-flash -> 3.0-flash', () => {
  const candidates = selectStableRescueModels(
    [
      'gemini-pro-latest',
      'gemini-flash-latest',
      'gemini-flash-lite-latest',
      'gemini-3.8-flash',
      'gemini-3.7-flash',
      'gemini-3.6-flash',
      'gemini-3.5-flash',
      'gemini-3.0-flash',
      'gemini-3.1-pro-preview',
      'gemini-2.5-flash-preview-tts',
      'gemini-4-hydrogen',
      'gemini-2.5-flash',
      'gemini-2.0-flash',
      'gemini-1.5-pro',
    ],
    ['gemini-4-hydrogen']
  );

  assert.equal(candidates.includes('gemini-4-hydrogen'), false);
  assert.equal(candidates.includes('gemini-2.0-flash'), false);
  assert.equal(candidates.includes('gemini-3.8-flash'), true);
  assert.equal(candidates.includes('gemini-3.7-flash'), false);
  assert.equal(candidates.includes('gemini-pro-latest'), false);
  assert.equal(candidates.includes('gemini-flash-latest'), false);
  assert.equal(candidates.includes('gemini-flash-lite-latest'), false);
  assert.equal(candidates.includes('gemini-2.5-flash-preview-tts'), false);
  assert.equal(candidates.includes('gemini-1.5-pro'), false);
  assert.deepEqual(candidates.slice(0, 4), [
    'gemini-3.8-flash',
    'gemini-3.6-flash',
    'gemini-2.5-flash',
    'gemini-3.5-flash',
  ]);
  assert.ok(candidates.includes('gemini-3.1-pro-preview'));

  // When gemini-3.8-flash already failed/excluded, next rescue candidate follows STABLE_RESCUE_PRIORITY
  const afterExcluded = selectStableRescueModels(
    ['gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-3.0-flash'],
    ['gemini-3.8-flash']
  );
  assert.equal(afterExcluded.includes('gemini-3.8-flash'), false);
  assert.equal(afterExcluded.includes('gemini-3.7-flash'), false);
  assert.deepEqual(afterExcluded.slice(0, 3), [
    'gemini-3.6-flash',
    'gemini-2.5-flash',
    'gemini-3.5-flash',
  ]);

  const ranked = selectRankedGenerateContentModels([
    { name: 'models/gemini-pro-latest', supportedActions: ['generateContent'] },
    { name: 'models/gemini-flash-latest', supportedActions: ['generateContent'] },
    { name: 'models/gemini-flash-lite-latest', supportedActions: ['generateContent'] },
    { name: 'models/gemini-4-hydrogen', supportedActions: ['generateContent'] },
    { name: 'models/gemini-2.5-flash', supportedActions: ['generateContent'] },
  ]);
  assert.deepEqual(ranked, ['gemini-2.5-flash']);
});

test('extractSuggestedReplacementModel extracts live *-tts replacement model from TTS 404 errors', () => {
  const tts404 = {
    status: 404,
    message:
      'This model models/gemini-2.5-pro-preview-tts is no longer available to new users. Please update your code to use models/gemini-3.0-flash-tts for the latest features.',
  };
  assert.equal(
    extractSuggestedReplacementModel(tts404, 'gemini-2.5-pro-preview-tts'),
    'gemini-3.0-flash-tts'
  );
  // Must NOT return a non-TTS chat model when failedModel is TTS
  const badSuggestion = {
    status: 404,
    message: 'models/gemini-2.5-pro-preview-tts not found. Please use models/gemini-3.0-flash instead.',
  };
  assert.equal(
    extractSuggestedReplacementModel(badSuggestion, 'gemini-2.5-pro-preview-tts'),
    null
  );
});
