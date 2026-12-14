import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ANALYSIS_FLASH_MODEL,
  buildSafeThinkingConfig,
  buildTieredModelPlan,
  classifyCooldownSeconds,
  clearAllKeyModelQuotas,
  clearDiscoveredModelsCache,
  clearKeyModelQuotasForKey,
  countTtsWords,
  DAILY_COOLDOWN_SEC,
  discoverProPriorityModelsForKey,
  getCachedDiscoveredModelsForKey,
  getEarliestTierRecoveryMs,
  getKeyModelQuotaStatus,
  getKeyTierBadgeStatus,
  groupLiveDiscoveredModels,
  isAccountInvalidKeyError,
  isBlockedExperimentalAnalysisModel,
  isKeyModelAvailable,
  isModelSpecificUnavailableError,
  isShortTtsExclamation,
  loadModelPriorityMode,
  markKeyModelCooldown,
  markKeyModelUnavailable,
  MODEL_DISCOVERY_CACHE_TTL_MS,
  purgeLegacyModelDiscoveryCaches,
  rankProPriorityAnalysisModels,
  rankProPriorityTtsModels,
  RPM_COOLDOWN_SEC,
  TTS_FLASH_MODEL,
  TTS_PRO_MODEL,
} from './geminiModelSelector';

test('rankProPriorityAnalysisModels unblocks gemini-3.* / previews and sorts highest version first (3.5 > 3.1 > 3.0 > 2.5, stable before preview)', () => {
  const ranked = rankProPriorityAnalysisModels([
    { name: 'models/gemini-2.0-flash', supportedActions: ['generateContent'] },
    { name: 'models/gemini-2.5-flash', supportedActions: ['generateContent'] },
    { name: 'models/gemini-2.5-pro', supportedActions: ['generateContent'] },
    { name: 'models/gemini-3.0-flash-preview', supportedActions: ['generateContent'] },
    { name: 'models/gemini-3.0-flash', supportedActions: ['generateContent'] },
    { name: 'models/gemini-3.1-pro-preview', supportedActions: ['generateContent'] },
    { name: 'models/gemini-3.5-pro', supportedActions: ['generateContent'] },
    { name: 'models/gemini-2.5-pro-preview-tts', supportedActions: ['generateContent'] },
    { name: 'models/text-embedding-004', supportedActions: ['embedContent'] },
  ]);

  assert.equal(ranked[0], 'gemini-3.5-pro');
  assert.equal(ranked[1], 'gemini-3.1-pro-preview');
  assert.equal(ranked[2], 'gemini-3.0-flash');
  assert.ok(ranked.indexOf('gemini-3.0-flash') < ranked.indexOf('gemini-3.0-flash-preview'));
  assert.ok(ranked.indexOf('gemini-3.0-flash') < ranked.indexOf('gemini-2.5-flash'));
  assert.equal(ranked.includes('gemini-2.5-pro-preview-tts'), false);
  assert.equal(ranked.includes('text-embedding-004'), false);

  assert.equal(isBlockedExperimentalAnalysisModel('gemini-3.1-pro-preview'), false);
  assert.equal(isBlockedExperimentalAnalysisModel('gemini-3.0-flash'), false);
  assert.equal(isBlockedExperimentalAnalysisModel('gemini-3.5-pro'), false);
});

test('rankProPriorityTtsModels auto-discovers any *-tts models and places Pro TTS ahead of Flash TTS', () => {
  const ranked = rankProPriorityTtsModels([
    { name: 'models/gemini-2.5-flash-preview-tts', supportedActions: ['generateContent'] },
    { name: 'models/gemini-2.5-pro-preview-tts', supportedActions: ['generateContent'] },
    { name: 'models/gemini-3.0-flash-tts', supportedActions: ['generateContent'] },
    { name: 'models/gemini-3.0-flash', supportedActions: ['generateContent'] },
  ]);

  assert.deepEqual(ranked, [TTS_PRO_MODEL, 'gemini-3.0-flash-tts', TTS_FLASH_MODEL]);

  const grouped = groupLiveDiscoveredModels([
    { name: 'models/gemini-3.1-pro-preview', supportedActions: ['generateContent'] },
    { name: 'models/gemini-3.0-flash', supportedActions: ['generateContent'] },
    { name: 'models/gemini-2.5-flash', supportedActions: ['generateContent'] },
    { name: 'models/gemini-3.0-flash-tts', supportedActions: ['generateContent'] },
  ]);
  assert.deepEqual(grouped.flashModels, ['gemini-3.0-flash', 'gemini-2.5-flash']);
  assert.deepEqual(grouped.proModels, ['gemini-3.1-pro-preview']);
  assert.deepEqual(grouped.ttsModels, ['gemini-3.0-flash-tts']);
});

test('discoverProPriorityModelsForKey caches per API Key for 24 hours and preserves live Gemini 3.x models', async () => {
  clearDiscoveredModelsCache();
  let listCallCount = 0;
  const T0 = 1_770_000_000_000;

  const first = await discoverProPriorityModelsForKey(
    'key_alpha',
    async () => {
      listCallCount++;
      return [
        { name: 'models/gemini-3.1-pro-preview', supportedActions: ['generateContent'] },
        { name: 'models/gemini-3.0-flash', supportedActions: ['generateContent'] },
        { name: 'models/gemini-2.5-flash', supportedActions: ['generateContent'] },
      ];
    },
    T0
  );
  assert.equal(listCallCount, 1);
  assert.equal(first.analysisModels[0], 'gemini-3.1-pro-preview');
  assert.equal(first.analysisModels.includes('gemini-3.0-flash'), true);

  // Within TTL -> cache hit (0 extra network calls)
  const second = await discoverProPriorityModelsForKey(
    'key_alpha',
    async () => {
      listCallCount++;
      return [];
    },
    T0 + 5 * 60 * 1000
  );
  assert.equal(listCallCount, 1);
  assert.equal(second.analysisModels[0], 'gemini-3.1-pro-preview');
  assert.ok(getCachedDiscoveredModelsForKey('key_alpha', T0 + 5 * 60 * 1000));

  // Different key -> separate cache entry
  await discoverProPriorityModelsForKey(
    'key_beta',
    async () => {
      listCallCount++;
      return [{ name: 'models/gemini-3.0-flash', supportedActions: ['generateContent'] }];
    },
    T0 + 6 * 60 * 1000
  );
  assert.equal(listCallCount, 2);

  // After 24h TTL -> refreshes automatically
  await discoverProPriorityModelsForKey(
    'key_alpha',
    async () => {
      listCallCount++;
      return [{ name: 'models/gemini-3.0-flash', supportedActions: ['generateContent'] }];
    },
    T0 + MODEL_DISCOVERY_CACHE_TTL_MS + 1000
  );
  assert.equal(listCallCount, 3);
});

test('buildTieredModelPlan prioritizes live discovered models and defaults to gemini-3.0-flash when discovery is empty', () => {
  // Analysis: pro_first with live discovered Gemini 3.x models
  const proFirstLive = buildTieredModelPlan('analysis', 'pro_first', {
    preferredModel: 'auto',
    discoveredAnalysisModels: ['gemini-3.1-pro-preview', 'gemini-3.0-flash', 'gemini-2.5-flash'],
  });
  assert.equal(proFirstLive[0].tier, 'pro');
  assert.deepEqual(proFirstLive[0].models, ['gemini-3.1-pro-preview']);
  assert.equal(proFirstLive[1].tier, 'flash');
  assert.deepEqual(proFirstLive[1].models, ['gemini-3.0-flash', 'gemini-2.5-flash']);

  // Analysis: when discovery fails/is empty, smart_auto & flash_first default to gemini-3.0-flash (NEVER hardcoding gemini-2.5-pro first)
  const offlineSmartHear = buildTieredModelPlan('analysis', 'smart_auto', {
    purpose: 'transcribe_diarize',
  });
  assert.equal(offlineSmartHear[0].tier, 'flash');
  assert.equal(offlineSmartHear[0].models[0], 'gemini-3.0-flash');

  const offlineSmartTranslate = buildTieredModelPlan('analysis', 'smart_auto', {
    purpose: 'translate_khmer',
  });
  assert.equal(offlineSmartTranslate[0].models[0], 'gemini-3.0-flash');

  // Analysis: flash_first starts directly on gemini-3.0-flash
  const flashFirstPlan = buildTieredModelPlan('analysis', 'flash_first', {
    preferredModel: 'auto',
  });
  assert.equal(flashFirstPlan[0].tier, 'flash');
  assert.equal(flashFirstPlan[0].models[0], ANALYSIS_FLASH_MODEL);

  // Analysis: pro_only locks strictly to Pro tier (live Pro or fallback Pro)
  const proOnlyPlan = buildTieredModelPlan('analysis', 'pro_only', {
    preferredModel: 'auto',
    discoveredAnalysisModels: ['gemini-3.1-pro-preview', 'gemini-3.0-flash'],
  });
  assert.deepEqual(proOnlyPlan, [{ tier: 'pro', models: ['gemini-3.1-pro-preview'] }]);

  // TTS: pro_first defaults to gemini-2.5-pro-preview-tts -> gemini-2.5-flash-preview-tts
  const ttsProFirst = buildTieredModelPlan('tts', 'pro_first', { preferredModel: 'auto' });
  assert.deepEqual(ttsProFirst, [
    { tier: 'pro', models: [TTS_PRO_MODEL] },
    { tier: 'flash', models: [TTS_FLASH_MODEL] },
  ]);

  // TTS: auto-discovers newer *-tts models when returned by models.list()
  const ttsLive = buildTieredModelPlan('tts', 'pro_first', {
    preferredModel: 'auto',
    discoveredTtsModels: ['gemini-3.0-pro-tts', 'gemini-3.0-flash-tts'],
  });
  assert.equal(ttsLive[0].tier, 'pro');
  assert.equal(ttsLive[0].models[0], 'gemini-3.0-pro-tts');
  assert.equal(ttsLive[1].tier, 'flash');
  assert.equal(ttsLive[1].models[0], 'gemini-3.0-flash-tts');

  // TTS: when live models.list() returns only Flash TTS (e.g. new API Key without Pro TTS), skip hardcoded Pro TTS 404
  const ttsLiveFlashOnly = buildTieredModelPlan('tts', 'smart_auto', {
    preferredModel: 'auto',
    discoveredTtsModels: ['gemini-3.0-flash-tts', 'gemini-2.5-flash-preview-tts'],
  });
  assert.equal(ttsLiveFlashOnly.length, 1);
  assert.equal(ttsLiveFlashOnly[0].tier, 'flash');
  assert.deepEqual(ttsLiveFlashOnly[0].models, ['gemini-3.0-flash-tts', 'gemini-2.5-flash-preview-tts']);

  // TTS: pro_only locks strictly to Pro TTS
  const ttsProOnly = buildTieredModelPlan('tts', 'pro_only', { preferredModel: 'auto' });
  assert.deepEqual(ttsProOnly, [{ tier: 'pro', models: [TTS_PRO_MODEL] }]);

  // TTS: flash_first starts directly on Flash TTS
  const ttsFlashFirst = buildTieredModelPlan('tts', 'flash_first', { preferredModel: 'auto' });
  assert.equal(ttsFlashFirst[0].tier, 'flash');
  assert.deepEqual(ttsFlashFirst[0].models, [TTS_FLASH_MODEL]);
});

test('per-(Key + Model) cooldown isolates Pro 429 without locking Flash and differentiates RPM vs Daily quota', () => {
  clearAllKeyModelQuotas();
  const T0 = 1_770_100_000_000;

  assert.equal(classifyCooldownSeconds('RESOURCE_EXHAUSTED: RPM limit reached'), RPM_COOLDOWN_SEC);
  assert.equal(classifyCooldownSeconds('Quota exceeded: requests per day (RPD)'), DAILY_COOLDOWN_SEC);
  assert.equal(classifyCooldownSeconds('Rate limit', 42), 42);

  // Mark ONLY Key 1 :: gemini-3.1-pro-preview in 65s cooldown
  markKeyModelCooldown('k1', 'gemini-3.1-pro-preview', RPM_COOLDOWN_SEC, T0, '429 RPM');

  assert.equal(isKeyModelAvailable('k1', 'gemini-3.1-pro-preview', T0 + 10_000), false);
  // Key 1 :: gemini-3.0-flash MUST remain Ready!
  assert.equal(isKeyModelAvailable('k1', 'gemini-3.0-flash', T0 + 10_000), true);
  // Key 2 :: gemini-3.1-pro-preview MUST remain Ready!
  assert.equal(isKeyModelAvailable('k2', 'gemini-3.1-pro-preview', T0 + 10_000), true);

  // Badges reflect Pro cooldown + Flash ready on Key 1 simultaneously
  const proBadge = getKeyTierBadgeStatus('k1', 'pro', 'ready', undefined, T0 + 10_000);
  const flashBadge = getKeyTierBadgeStatus('k1', 'flash', 'ready', undefined, T0 + 10_000);
  assert.equal(proBadge.state, 'cooldown');
  assert.equal(proBadge.remainingMs, 55_000);
  assert.equal(flashBadge.state, 'ready');

  // After 65s expires, Key 1 :: gemini-3.1-pro-preview automatically recovers
  assert.equal(isKeyModelAvailable('k1', 'gemini-3.1-pro-preview', T0 + 66_000), true);
  assert.equal(getKeyModelQuotaStatus('k1', 'gemini-3.1-pro-preview', T0 + 66_000).status, 'ready');
});

test('error classifiers distinguish account-invalid 401/403 from model-specific 404/no-longer-available/403', () => {
  assert.equal(
    isAccountInvalidKeyError({ status: 401, message: 'API key not valid' }),
    true
  );
  assert.equal(
    isAccountInvalidKeyError({ status: 403, message: 'API_KEY_SERVICE_BLOCKED' }),
    true
  );
  assert.equal(
    isModelSpecificUnavailableError({
      status: 404,
      message: 'This model models/gemini-2.5-pro is no longer available to new users.',
    }),
    true
  );
  assert.equal(
    isModelSpecificUnavailableError({
      status: 403,
      message: 'Permission denied on model gemini-2.5-pro for this billing tier',
    }),
    true
  );
  assert.equal(
    isAccountInvalidKeyError({
      status: 403,
      message: 'Permission denied on model gemini-2.5-pro for this billing tier',
    }),
    false
  );

  // Earliest recovery picks shortest remaining cooldown across keys
  clearAllKeyModelQuotas();
  const T0 = 1_770_200_000_000;
  markKeyModelCooldown('k1', 'gemini-3.1-pro-preview', 90, T0);
  markKeyModelCooldown('k2', 'gemini-3.1-pro-preview', 42, T0);
  markKeyModelUnavailable('k3', 'gemini-3.1-pro-preview', T0);
  const earliest = getEarliestTierRecoveryMs(['k1', 'k2', 'k3'], ['gemini-3.1-pro-preview'], T0);
  assert.equal(earliest, 42_000);
});

test('smart_auto purpose routing, 24h discovery cache TTL, short TTS detection, and Gemini 3.x safe thinkingConfig guard', () => {
  assert.equal(MODEL_DISCOVERY_CACHE_TTL_MS, 24 * 60 * 60 * 1000);
  assert.equal(loadModelPriorityMode(), 'smart_auto');

  // Hearing/diarization -> live Flash first (gemini-3.0-flash)
  const hearPlan = buildTieredModelPlan('analysis', 'smart_auto', {
    purpose: 'transcribe_diarize',
    discoveredAnalysisModels: ['gemini-3.1-pro-preview', 'gemini-3.0-flash', 'gemini-2.5-flash'],
  });
  assert.equal(hearPlan[0].tier, 'flash');
  assert.equal(hearPlan[0].models[0], 'gemini-3.0-flash');

  // Colloquial Khmer translation -> live Pro first, dropping cleanly to gemini-3.0-flash
  const translatePlan = buildTieredModelPlan('analysis', 'smart_auto', {
    purpose: 'translate_khmer',
    discoveredAnalysisModels: ['gemini-3.1-pro-preview', 'gemini-3.0-flash', 'gemini-2.5-pro'],
  });
  assert.equal(translatePlan[0].tier, 'pro');
  assert.equal(translatePlan[0].models[0], 'gemini-3.1-pro-preview');
  assert.equal(translatePlan[1].tier, 'flash');
  assert.equal(translatePlan[1].models[0], 'gemini-3.0-flash');

  // Short exclamation (<= 4 words) -> Flash TTS directly in smart_auto
  assert.equal(countTtsWords('ចាស៎ អរគុណបង!'), 3);
  assert.equal(isShortTtsExclamation('ចាស៎ អរគុណបង!'), true);
  assert.equal(isShortTtsExclamation('សួស្តី បងប្អូន ទាំងអស់គ្នា ថ្ងៃនេះ យើង មក ញ៉ាំ បាយ'), false);

  const shortTtsPlan = buildTieredModelPlan('tts', 'smart_auto', { purpose: 'tts_short' });
  assert.equal(shortTtsPlan[0].models[0], TTS_FLASH_MODEL);

  const mainTtsPlan = buildTieredModelPlan('tts', 'smart_auto', { purpose: 'tts_main' });
  assert.equal(mainTtsPlan[0].models[0], TTS_PRO_MODEL);
  assert.equal(mainTtsPlan[1].models[0], TTS_FLASH_MODEL);

  // Strict thinkingConfig guard:
  // - gemini-3.* (Flash & Pro) -> NEVER send thinkingConfig (undefined)
  // - gemini-2.5-flash hearing/short_combined -> { thinkingBudget: 0 }
  // - gemini-2.5-pro, gemini-2.0-flash, *-tts -> undefined
  assert.equal(buildSafeThinkingConfig('gemini-3.0-flash', 'transcribe_diarize'), undefined);
  assert.equal(buildSafeThinkingConfig('gemini-3.0-flash', 'analyze_short_combined'), undefined);
  assert.equal(buildSafeThinkingConfig('gemini-3.1-pro-preview', 'translate_khmer'), undefined);
  assert.equal(buildSafeThinkingConfig('gemini-3.5-pro', 'translate_khmer'), undefined);
  assert.deepEqual(buildSafeThinkingConfig('gemini-2.5-flash', 'transcribe_diarize'), {
    thinkingBudget: 0,
  });
  assert.deepEqual(buildSafeThinkingConfig('gemini-2.5-flash', 'analyze_short_combined'), {
    thinkingBudget: 0,
  });
  assert.equal(buildSafeThinkingConfig('gemini-2.5-pro', 'translate_khmer'), undefined);
  assert.equal(buildSafeThinkingConfig('gemini-2.5-pro', 'transcribe_diarize'), undefined);
  assert.equal(buildSafeThinkingConfig('gemini-2.0-flash', 'transcribe_diarize'), undefined);
  assert.equal(buildSafeThinkingConfig('gemini-2.5-pro-preview-tts', 'tts_main'), undefined);
  assert.equal(buildSafeThinkingConfig('gemini-2.5-flash-preview-tts', 'tts_short'), undefined);

  // Legacy model discovery cache purge helper is safe to call in Node/Browser
  assert.equal(typeof purgeLegacyModelDiscoveryCaches, 'function');
  purgeLegacyModelDiscoveryCaches();
});

test('clearKeyModelQuotasForKey clears ONLY target key 404/cooldown entries and preserves sibling keys', () => {
  clearAllKeyModelQuotas();
  const T0 = 1_770_300_000_000;

  markKeyModelUnavailable('k1', 'gemini-2.5-pro', T0, '404 k1');
  markKeyModelUnavailable('k2', 'gemini-2.5-pro', T0, '404 k2');
  markKeyModelCooldown('k2', 'gemini-3.0-flash', 65, T0, '429 k2');

  assert.equal(isKeyModelAvailable('k1', 'gemini-2.5-pro', T0 + 1000), false);
  assert.equal(isKeyModelAvailable('k2', 'gemini-2.5-pro', T0 + 1000), false);
  assert.equal(isKeyModelAvailable('k2', 'gemini-3.0-flash', T0 + 1000), false);

  // Clear ONLY k1
  clearKeyModelQuotasForKey('k1');

  assert.equal(isKeyModelAvailable('k1', 'gemini-2.5-pro', T0 + 1000), true);
  // k2's 404 and cooldown MUST remain intact!
  assert.equal(isKeyModelAvailable('k2', 'gemini-2.5-pro', T0 + 1000), false);
  assert.equal(isKeyModelAvailable('k2', 'gemini-3.0-flash', T0 + 1000), false);
});

