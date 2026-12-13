import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ANALYSIS_COMPAT_MODEL,
  ANALYSIS_FLASH_MODEL,
  buildTieredModelPlan,
  classifyCooldownSeconds,
  clearAllKeyModelQuotas,
  clearDiscoveredModelsCache,
  DAILY_COOLDOWN_SEC,
  DEFAULT_ANALYSIS_PRO_MODEL,
  discoverProPriorityModelsForKey,
  getCachedDiscoveredModelsForKey,
  getEarliestTierRecoveryMs,
  getKeyModelQuotaStatus,
  getKeyTierBadgeStatus,
  isAccountInvalidKeyError,
  isKeyModelAvailable,
  isModelSpecificUnavailableError,
  markKeyModelCooldown,
  markKeyModelUnavailable,
  MODEL_DISCOVERY_CACHE_TTL_MS,
  rankProPriorityAnalysisModels,
  rankProPriorityTtsModels,
  RPM_COOLDOWN_SEC,
  TTS_FLASH_MODEL,
  TTS_PRO_MODEL,
} from './geminiModelSelector';

test('rankProPriorityAnalysisModels ranks highest Pro models strictly first before Flash', () => {
  const ranked = rankProPriorityAnalysisModels([
    { name: 'models/gemini-2.0-flash', supportedActions: ['generateContent'] },
    { name: 'models/gemini-2.5-flash', supportedActions: ['generateContent'] },
    { name: 'models/gemini-2.5-pro', supportedActions: ['generateContent'] },
    { name: 'models/gemini-3-pro-preview', supportedActions: ['generateContent'] },
    { name: 'models/gemini-3.1-pro-preview', supportedActions: ['generateContent'] },
    { name: 'models/gemini-2.5-pro-preview-tts', supportedActions: ['generateContent'] },
    { name: 'models/text-embedding-004', supportedActions: ['embedContent'] },
  ]);

  assert.deepEqual(ranked.slice(0, 5), [
    'gemini-3.1-pro-preview',
    'gemini-3-pro-preview',
    'gemini-2.5-pro',
    'gemini-2.5-flash',
    'gemini-2.0-flash',
  ]);
  assert.equal(ranked.includes('gemini-2.5-pro-preview-tts'), false);
  assert.equal(ranked.includes('text-embedding-004'), false);
});

test('rankProPriorityTtsModels places gemini-2.5-pro-preview-tts ahead of gemini-2.5-flash-preview-tts', () => {
  const ranked = rankProPriorityTtsModels([
    { name: 'models/gemini-2.5-flash-preview-tts', supportedActions: ['generateContent'] },
    { name: 'models/gemini-2.5-pro-preview-tts', supportedActions: ['generateContent'] },
    { name: 'models/gemini-2.5-pro', supportedActions: ['generateContent'] },
  ]);

  assert.deepEqual(ranked, [TTS_PRO_MODEL, TTS_FLASH_MODEL]);
});

test('discoverProPriorityModelsForKey caches per API Key for 15 minutes and refreshes after TTL', async () => {
  clearDiscoveredModelsCache();
  let listCallCount = 0;
  const T0 = 1_770_000_000_000;

  const first = await discoverProPriorityModelsForKey(
    'key_alpha',
    async () => {
      listCallCount++;
      return [
        { name: 'models/gemini-3.1-pro-preview', supportedActions: ['generateContent'] },
        { name: 'models/gemini-2.5-pro', supportedActions: ['generateContent'] },
        { name: 'models/gemini-2.5-flash', supportedActions: ['generateContent'] },
      ];
    },
    T0
  );
  assert.equal(listCallCount, 1);
  assert.equal(first.analysisModels[0], 'gemini-3.1-pro-preview');

  // Within 15 minutes -> cache hit (0 extra network calls)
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
      return [{ name: 'models/gemini-2.5-pro', supportedActions: ['generateContent'] }];
    },
    T0 + 6 * 60 * 1000
  );
  assert.equal(listCallCount, 2);

  // After 15 min TTL -> refreshes automatically
  await discoverProPriorityModelsForKey(
    'key_alpha',
    async () => {
      listCallCount++;
      return [{ name: 'models/gemini-2.5-pro', supportedActions: ['generateContent'] }];
    },
    T0 + MODEL_DISCOVERY_CACHE_TTL_MS + 1000
  );
  assert.equal(listCallCount, 3);
});

test('buildTieredModelPlan produces accurate tiers for pro_first, pro_only, and flash_first', () => {
  // Analysis: pro_first with discovered gemini-3.1-pro-preview
  const proFirstPlan = buildTieredModelPlan('analysis', 'pro_first', {
    preferredModel: 'auto',
    discoveredAnalysisModels: ['gemini-3.1-pro-preview', 'gemini-2.5-pro', 'gemini-2.5-flash'],
  });
  assert.deepEqual(proFirstPlan, [
    { tier: 'pro', models: ['gemini-3.1-pro-preview', DEFAULT_ANALYSIS_PRO_MODEL] },
    { tier: 'flash', models: [ANALYSIS_FLASH_MODEL] },
    { tier: 'compat', models: [ANALYSIS_COMPAT_MODEL] },
  ]);

  // Analysis: pro_only locks strictly to Pro tier (never Flash)
  const proOnlyPlan = buildTieredModelPlan('analysis', 'pro_only', {
    preferredModel: 'auto',
  });
  assert.deepEqual(proOnlyPlan, [{ tier: 'pro', models: [DEFAULT_ANALYSIS_PRO_MODEL] }]);

  // Analysis: flash_first starts directly on Flash
  const flashFirstPlan = buildTieredModelPlan('analysis', 'flash_first', {
    preferredModel: 'auto',
  });
  assert.equal(flashFirstPlan[0].tier, 'flash');
  assert.deepEqual(flashFirstPlan[0].models, [ANALYSIS_FLASH_MODEL]);

  // TTS: pro_first defaults to gemini-2.5-pro-preview-tts -> gemini-2.5-flash-preview-tts
  const ttsProFirst = buildTieredModelPlan('tts', 'pro_first', { preferredModel: 'auto' });
  assert.deepEqual(ttsProFirst, [
    { tier: 'pro', models: [TTS_PRO_MODEL] },
    { tier: 'flash', models: [TTS_FLASH_MODEL] },
  ]);

  // TTS: pro_only locks strictly to gemini-2.5-pro-preview-tts
  const ttsProOnly = buildTieredModelPlan('tts', 'pro_only', { preferredModel: 'auto' });
  assert.deepEqual(ttsProOnly, [{ tier: 'pro', models: [TTS_PRO_MODEL] }]);

  // TTS: flash_first starts directly on gemini-2.5-flash-preview-tts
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

  // Mark ONLY Key 1 :: gemini-2.5-pro in 65s cooldown
  markKeyModelCooldown('k1', 'gemini-2.5-pro', RPM_COOLDOWN_SEC, T0, '429 RPM');

  assert.equal(isKeyModelAvailable('k1', 'gemini-2.5-pro', T0 + 10_000), false);
  // Key 1 :: gemini-2.5-flash MUST remain Ready!
  assert.equal(isKeyModelAvailable('k1', 'gemini-2.5-flash', T0 + 10_000), true);
  // Key 2 :: gemini-2.5-pro MUST remain Ready!
  assert.equal(isKeyModelAvailable('k2', 'gemini-2.5-pro', T0 + 10_000), true);

  // Badges reflect Pro cooldown + Flash ready on Key 1 simultaneously
  const proBadge = getKeyTierBadgeStatus('k1', 'pro', 'ready', undefined, T0 + 10_000);
  const flashBadge = getKeyTierBadgeStatus('k1', 'flash', 'ready', undefined, T0 + 10_000);
  assert.equal(proBadge.state, 'cooldown');
  assert.equal(proBadge.remainingMs, 55_000);
  assert.equal(flashBadge.state, 'ready');

  // After 65s expires, Key 1 :: gemini-2.5-pro automatically recovers
  assert.equal(isKeyModelAvailable('k1', 'gemini-2.5-pro', T0 + 66_000), true);
  assert.equal(getKeyModelQuotaStatus('k1', 'gemini-2.5-pro', T0 + 66_000).status, 'ready');
});

test('error classifiers distinguish account-invalid 401/403 from model-specific 404/403', () => {
  assert.equal(
    isAccountInvalidKeyError({ status: 401, message: 'API key not valid' }),
    true
  );
  assert.equal(
    isAccountInvalidKeyError({ status: 403, message: 'API_KEY_SERVICE_BLOCKED' }),
    true
  );
  assert.equal(
    isModelSpecificUnavailableError({ status: 404, message: 'models/gemini-3.1-pro-preview is not found' }),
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
  markKeyModelCooldown('k1', 'gemini-2.5-pro', 90, T0);
  markKeyModelCooldown('k2', 'gemini-2.5-pro', 42, T0);
  markKeyModelUnavailable('k3', 'gemini-2.5-pro', T0);
  const earliest = getEarliestTierRecoveryMs(['k1', 'k2', 'k3'], ['gemini-2.5-pro'], T0);
  assert.equal(earliest, 42_000);
});
