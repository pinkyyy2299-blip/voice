import test from 'node:test';
import assert from 'node:assert/strict';
import { dailyQuotaCooldownSeconds, ZERO_QUOTA_REVALIDATION_SEC } from './quotaReset';
import {
  ANALYSIS_FLASH_MODEL,
  ANALYSIS_SECONDARY_FLASH_MODEL,
  buildSafeThinkingConfig,
  buildTieredModelPlan,
  classifyCooldownSeconds,
  clearAllKeyModelQuotas,
  clearDiscoveredModelsCache,
  clearKeyModelQuotasForKey,
  clearSessionTimeoutDeprioritizedModels,
  clearSessionZeroQuotaDeprioritizedModels,
  CONSECUTIVE_429_WINDOW_MS,
  countTtsWords,
  DAILY_COOLDOWN_SEC,
  DEFAULT_ANALYSIS_PRO_MODEL,
  DISCOVERY_STORAGE_KEY_PREFIX,
  discoverProPriorityModelsForKey,
  extractDiscoveredFlashAnalysisModels,
  extractDiscoveredProAnalysisModels,
  getCachedDiscoveredModelsForKey,
  getEarliestTierRecoveryMs,
  getKeyModelQuotaStatus,
  getKeyTierBadgeStatus,
  groupLiveDiscoveredModels,
  isAccountInvalidKeyError,
  isBlockedExperimentalAnalysisModel,
  isGlobalModelEndpointUnsupportedError,
  isKeyModelAvailable,
  isMediaTimeoutProneModel,
  isModelDeprioritizedForTimeoutSession,
  isModelDeprioritizedForZeroQuotaSession,
  isModelSpecificUnavailableError,
  isShortTtsExclamation,
  isZeroQuotaFreeTierModelError,
  markKeyModelCooldown,
  markKeyModelUnavailable,
  MEDIA_ANALYSIS_TIER1_FLASH_MODELS,
  MEDIA_ANALYSIS_TIER2_FLASH_LITE_MODELS,
  MEDIA_ANALYSIS_TIER3_PRO_RESCUE_MODELS,
  MEDIA_TIMEOUT_PRONE_MODELS,
  MODEL_DISCOVERY_CACHE_TTL_MS,
  PINNED_MEDIA_ANALYSIS_MODELS,
  PINNED_TEXT_ANALYSIS_MODELS,
  PINNED_TTS_MODELS,
  purgeLegacyModelDiscoveryCaches,
  rankAnalysisRescueModels,
  rankProPriorityAnalysisModels,
  rankProPriorityTtsModels,
  recordConsecutive429ForPair,
  recordTimeoutHitForModel,
  recordZeroQuotaHitForModel,
  RPM_COOLDOWN_SEC,
  TTS_FLASH_MODEL,
  TTS_PRO_MODEL,
  ZERO_QUOTA_SESSION_SKIP_THRESHOLD,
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

test('rejects gemini-4-hydrogen, internal codenames, -latest aliases, and non-flash/pro models in all discovery and planning functions', () => {
  assert.equal(DISCOVERY_STORAGE_KEY_PREFIX, 'model_discovery_v6_');

  const pollutedRawModels = [
    { name: 'models/gemini-4-hydrogen', supportedActions: ['generateContent'] },
    { name: 'models/gemini-4-argon', supportedActions: ['generateContent'] },
    { name: 'models/gemini-4-carbon', supportedActions: ['generateContent'] },
    { name: 'models/gemini-4-neon', supportedActions: ['generateContent'] },
    { name: 'models/gemini-4-helium', supportedActions: ['generateContent'] },
    { name: 'models/gemini-4-lithium', supportedActions: ['generateContent'] },
    { name: 'models/gemini-4-barium', supportedActions: ['generateContent'] },
    { name: 'models/gemini-4-cobalt', supportedActions: ['generateContent'] },
    { name: 'models/gemini-4-experimental', supportedActions: ['generateContent'] },
    { name: 'models/gemini-pro-latest', supportedActions: ['generateContent'] },
    { name: 'models/gemini-flash-latest', supportedActions: ['generateContent'] },
    { name: 'models/gemini-flash-lite-latest', supportedActions: ['generateContent'] },
    { name: 'models/gemini-3.0-flash', supportedActions: ['generateContent'] },
    { name: 'models/gemini-3.1-pro-preview', supportedActions: ['generateContent'] },
    { name: 'models/gemini-2.5-flash', supportedActions: ['generateContent'] },
  ];

  const ranked = rankProPriorityAnalysisModels(pollutedRawModels);
  assert.deepEqual(ranked, ['gemini-3.1-pro-preview', 'gemini-3.0-flash', 'gemini-2.5-flash']);
  assert.equal(ranked.includes('gemini-4-hydrogen'), false);
  assert.equal(ranked.includes('gemini-pro-latest'), false);
  assert.equal(ranked.includes('gemini-flash-latest'), false);
  assert.equal(ranked.includes('gemini-flash-lite-latest'), false);
  assert.equal(isBlockedExperimentalAnalysisModel('gemini-4-hydrogen'), true);
  assert.equal(isBlockedExperimentalAnalysisModel('gemini-4-cobalt'), true);
  assert.equal(isBlockedExperimentalAnalysisModel('gemini-pro-latest'), true);
  assert.equal(isBlockedExperimentalAnalysisModel('gemini-flash-latest'), true);
  assert.equal(isBlockedExperimentalAnalysisModel('gemini-flash-lite-latest'), true);

  // extractDiscoveredFlashAnalysisModels MUST strictly require versioned flash (never bucket hydrogen or -latest into Flash)
  const flashOnly = extractDiscoveredFlashAnalysisModels([
    'gemini-4-hydrogen',
    'gemini-4-neon',
    'gemini-flash-latest',
    'gemini-flash-lite-latest',
    'gemini-3.1-pro-preview',
    'gemini-3.0-flash',
    'gemini-2.5-flash',
  ]);
  assert.deepEqual(flashOnly, ['gemini-3.0-flash', 'gemini-2.5-flash']);

  const proOnly = extractDiscoveredProAnalysisModels([
    'gemini-4-hydrogen',
    'gemini-pro-latest',
    'gemini-3.1-pro-preview',
    'gemini-3.0-flash',
  ]);
  assert.deepEqual(proOnly, ['gemini-3.1-pro-preview']);

  const grouped = groupLiveDiscoveredModels(pollutedRawModels);
  assert.deepEqual(grouped.flashModels, ['gemini-3.0-flash', 'gemini-2.5-flash']);
  assert.deepEqual(grouped.proModels, ['gemini-3.1-pro-preview']);

  // Even if passed via discoveredAnalysisModels or preferredModel, hydrogen & -latest are stripped from buildTieredModelPlan
  const plan = buildTieredModelPlan('analysis', {
    purpose: 'analyze_short_combined',
    preferredModel: 'gemini-pro-latest',
    discoveredAnalysisModels: ['gemini-4-hydrogen', 'gemini-pro-latest', 'gemini-3.0-flash', 'gemini-2.5-flash'],
  });
  const flatModels = plan.flatMap((g) => g.models);
  assert.equal(flatModels.includes('gemini-4-hydrogen'), false);
  assert.equal(flatModels.includes('gemini-pro-latest'), false);
  assert.equal(plan[0].tier, 'flash');
  assert.equal(plan[0].models[0], 'gemini-3.8-flash');
});

test('buildTieredModelPlan prioritizes live Free-Tier 3.x models ahead of legacy 2.5 models and preserves up to 6 models for explicit preferredModel', () => {
  assert.equal(DEFAULT_ANALYSIS_PRO_MODEL, 'gemini-3.8-flash');
  assert.equal(ANALYSIS_FLASH_MODEL, 'gemini-3.8-flash');
  assert.equal(ANALYSIS_SECONDARY_FLASH_MODEL, 'gemini-3.5-flash-lite');
  assert.deepEqual([...PINNED_MEDIA_ANALYSIS_MODELS], [
    'gemini-3.8-flash',
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-3.6-flash',
    'gemini-2.5-flash-lite',
    'gemini-2.5-flash',
  ]);
  assert.deepEqual([...PINNED_TEXT_ANALYSIS_MODELS], [
    'gemini-3.8-flash',
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-3.6-flash',
    'gemini-2.5-flash-lite',
    'gemini-2.5-flash',
  ]);
  assert.deepEqual([...PINNED_TTS_MODELS], [
    'gemini-3.8-flash-tts',
    'gemini-3.8-flash-lite-tts',
    'gemini-2.5-flash-preview-tts',
  ]);

  // 1. translate_khmer / general_analysis in auto: 2 Free-Tier flash tiers (3.x live first -> 2.5 legacy backup)
  //    (NEVER appends discoveredAnalysisModels!)
  const translateAuto = buildTieredModelPlan('analysis', {
    purpose: 'translate_khmer',
    preferredModel: 'auto',
    discoveredAnalysisModels: ['gemini-3.8-flash', 'gemini-3.1-pro-preview', 'gemini-3.0-flash', 'gemini-2.5-flash'],
  });
  assert.deepEqual(translateAuto, [
    {
      tier: 'flash',
      models: ['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.6-flash'],
    },
    {
      tier: 'flash',
      models: ['gemini-2.5-flash-lite', 'gemini-2.5-flash'],
    },
  ]);

  const generalAuto = buildTieredModelPlan('analysis', {
    purpose: 'general_analysis',
    discoveredAnalysisModels: ['gemini-3.1-pro-preview', 'gemini-3.0-flash'],
  });
  assert.deepEqual(generalAuto, [
    {
      tier: 'flash',
      models: ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.8-flash', 'gemini-3.6-flash'],
    },
    {
      tier: 'flash',
      models: ['gemini-2.5-flash-lite', 'gemini-2.5-flash'],
    },
  ]);

  // 2. transcribe_diarize & analyze_short_combined in auto: 3 resilient fallback tiers
  //    (Tier 1 Flash 3.8/3.6/3.5 -> Tier 2 Flash-Lite + 2.5 backup -> Tier 3 Pro 2.5 rescue, excluding timeout-prone 3.7)
  assert.deepEqual([...MEDIA_ANALYSIS_TIER1_FLASH_MODELS], ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash']);
  assert.deepEqual([...MEDIA_ANALYSIS_TIER2_FLASH_LITE_MODELS], [
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-2.5-flash-lite',
    'gemini-2.5-flash',
  ]);
  assert.deepEqual([...MEDIA_ANALYSIS_TIER3_PRO_RESCUE_MODELS], ['gemini-2.5-pro']);

  const hearAuto = buildTieredModelPlan('analysis', {
    purpose: 'transcribe_diarize',
    discoveredAnalysisModels: [
      'gemini-3.1-pro-preview',
      'gemini-3.8-flash',
      'gemini-3.7-flash',
      'gemini-3.0-flash',
      'gemini-3-flash-preview',
      'gemini-2.5-flash',
    ],
  });
  assert.deepEqual(hearAuto, [
    { tier: 'flash', models: ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash'] },
    {
      tier: 'flash',
      models: ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-2.5-flash-lite', 'gemini-2.5-flash'],
    },
    { tier: 'pro', models: ['gemini-2.5-pro'] },
  ]);

  const shortCombinedAuto = buildTieredModelPlan('analysis', {
    purpose: 'analyze_short_combined',
    discoveredAnalysisModels: ['gemini-3.1-pro-preview', 'gemini-3.8-flash', 'gemini-3.7-flash'],
  });
  assert.deepEqual(shortCombinedAuto, [
    { tier: 'flash', models: ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash'] },
    {
      tier: 'flash',
      models: ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-2.5-flash-lite', 'gemini-2.5-flash'],
    },
    { tier: 'pro', models: ['gemini-2.5-pro'] },
  ]);
  const flatShortCombined = shortCombinedAuto.flatMap((g) => g.models);
  assert.equal(flatShortCombined.includes('gemini-3.7-flash'), false);
  assert.equal(flatShortCombined.includes('gemini-3.8-flash'), true);

  // 3. TTS in auto: tailored per purpose (tts_main -> 3.8-flash-tts, tts_short -> 3.8-flash-lite-tts, tts_multispeaker -> 2.5-flash-preview-tts)
  const ttsMainAuto = buildTieredModelPlan('tts', {
    purpose: 'tts_main',
    preferredModel: 'auto',
    discoveredTtsModels: ['gemini-2.5-pro-preview-tts', 'gemini-3.0-pro-tts', 'gemini-3.8-flash-tts'],
  });
  assert.deepEqual(ttsMainAuto, [
    {
      tier: 'flash',
      models: ['gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts', 'gemini-2.5-flash-preview-tts'],
    },
  ]);

  const ttsShortAuto = buildTieredModelPlan('tts', {
    purpose: 'tts_short',
    preferredModel: 'auto',
  });
  assert.deepEqual(ttsShortAuto, [
    {
      tier: 'flash',
      models: ['gemini-3.8-flash-lite-tts', 'gemini-3.8-flash-tts', 'gemini-2.5-flash-preview-tts'],
    },
  ]);

  const ttsMultiAuto = buildTieredModelPlan('tts', {
    purpose: 'tts_multispeaker',
    preferredModel: 'auto',
  });
  assert.deepEqual(ttsMultiAuto, [
    {
      tier: 'flash',
      models: ['gemini-2.5-flash-preview-tts', 'gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts'],
    },
  ]);

  const ttsExcluded = buildTieredModelPlan('tts', {
    purpose: 'tts_main',
    preferredModel: 'auto',
    excludeModels: ['gemini-3.8-flash-tts'],
  });
  assert.deepEqual(ttsExcluded, [
    { tier: 'flash', models: ['gemini-3.8-flash-lite-tts', 'gemini-2.5-flash-preview-tts'] },
  ]);

  // 4. Explicit preferredModel: [rawPreferred] + pinned backups (up to 6 models total, never truncated to 2!)
  const explicitProText = buildTieredModelPlan('analysis', {
    purpose: 'translate_khmer',
    preferredModel: 'gemini-3.1-pro-preview',
    discoveredAnalysisModels: ['gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.0-flash'],
  });
  assert.deepEqual(explicitProText, [
    { tier: 'pro', models: ['gemini-3.1-pro-preview'] },
    {
      tier: 'flash',
      models: [
        'gemini-3.8-flash',
        'gemini-3.5-flash-lite',
        'gemini-3.1-flash-lite',
        'gemini-3.6-flash',
        'gemini-2.5-flash-lite',
      ],
    },
  ]);

  const explicitMedia = buildTieredModelPlan('analysis', {
    purpose: 'analyze_short_combined',
    preferredModel: 'gemini-3.0-flash',
  });
  assert.deepEqual(explicitMedia, [
    {
      tier: 'flash',
      models: [
        'gemini-3.0-flash',
        'gemini-3.8-flash',
        'gemini-3.5-flash-lite',
        'gemini-3.1-flash-lite',
        'gemini-3.6-flash',
        'gemini-2.5-flash-lite',
      ],
    },
  ]);

  const explicitProTts = buildTieredModelPlan('tts', {
    purpose: 'tts_main',
    preferredModel: TTS_PRO_MODEL,
  });
  assert.deepEqual(explicitProTts, [
    { tier: 'pro', models: [TTS_PRO_MODEL] },
    { tier: 'flash', models: ['gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts'] },
  ]);
});

test('per-(Key + Model) cooldown isolates Pro 429 without locking Flash and differentiates RPM vs Daily quota', () => {
  clearAllKeyModelQuotas();
  const T0 = 1_770_100_000_000;

  assert.equal(classifyCooldownSeconds('RESOURCE_EXHAUSTED: RPM limit reached'), RPM_COOLDOWN_SEC);
  const now = Date.parse('2026-12-25T06:00:00Z');
  assert.equal(classifyCooldownSeconds('Quota exceeded: requests per day (RPD)', undefined, now), dailyQuotaCooldownSeconds(now));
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

  assert.equal(
    isModelSpecificUnavailableError({
      status: 400,
      rawErrorMessage: 'PROXY_GENERATION_DISABLED: generateContent is not supported',
    }),
    true
  );
  assert.equal(
    isGlobalModelEndpointUnsupportedError({
      status: 400,
      rawErrorMessage: 'PROXY_GENERATION_DISABLED: generateContent is not supported',
    }),
    true
  );
  assert.equal(
    isGlobalModelEndpointUnsupportedError({
      status: 400,
      message: 'Model is not supported for generateContent in this region',
    }),
    true
  );

  // PROXY_GENERATION_DISABLED, generateContent is not supported, and HTTP 404 must NEVER mark an API key invalid
  assert.equal(
    isAccountInvalidKeyError({
      status: 400,
      isInvalidKey: true,
      rawErrorMessage: 'PROXY_GENERATION_DISABLED: generateContent is not supported',
    }),
    false
  );
  assert.equal(
    isAccountInvalidKeyError({
      status: 400,
      message: 'generateContent is not supported for this model',
    }),
    false
  );
  assert.equal(
    isAccountInvalidKeyError({
      status: 404,
      isInvalidKey: true,
      message: 'HTTP 404 Not Found',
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

test('unified purpose routing, 24h discovery cache TTL, short TTS detection, and safe thinkingConfig guard', () => {
  assert.equal(MODEL_DISCOVERY_CACHE_TTL_MS, 24 * 60 * 60 * 1000);

  // Hearing/diarization -> 3 resilient fallback tiers (Flash primary -> Flash-Lite -> Pro 2.5)
  const hearPlan = buildTieredModelPlan('analysis', {
    purpose: 'transcribe_diarize',
    discoveredAnalysisModels: ['gemini-3.1-pro-preview', 'gemini-3.0-flash', 'gemini-2.5-flash'],
  });
  assert.equal(hearPlan.length, 3);
  assert.equal(hearPlan[0].tier, 'flash');
  assert.deepEqual(hearPlan[0].models, ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash']);
  assert.equal(hearPlan[1].tier, 'flash');
  assert.deepEqual(hearPlan[1].models, [
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-2.5-flash-lite',
    'gemini-2.5-flash',
  ]);
  assert.equal(hearPlan[2].tier, 'pro');
  assert.deepEqual(hearPlan[2].models, ['gemini-2.5-pro']);

  // Colloquial Khmer translation -> Tier 1 live 3.x flash -> Tier 2 legacy 2.5 flash backup
  const translatePlan = buildTieredModelPlan('analysis', {
    purpose: 'translate_khmer',
    discoveredAnalysisModels: ['gemini-3.1-pro-preview', 'gemini-3.0-flash', 'gemini-2.5-pro'],
  });
  assert.equal(translatePlan[0].tier, 'flash');
  assert.deepEqual(translatePlan[0].models, [
    'gemini-3.8-flash',
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-3.6-flash',
  ]);
  assert.equal(translatePlan[1].tier, 'flash');
  assert.deepEqual(translatePlan[1].models, ['gemini-2.5-flash-lite', 'gemini-2.5-flash']);

  // Short exclamation detection & pinned TTS pair
  assert.equal(countTtsWords('ចាស៎ អរគុណបង!'), 3);
  assert.equal(isShortTtsExclamation('ចាស៎ អរគុណបង!'), true);
  assert.equal(isShortTtsExclamation('សួស្តី បងប្អូន ទាំងអស់គ្នា ថ្ងៃនេះ យើង មក ញ៉ាំ បាយ'), false);

  const shortTtsPlan = buildTieredModelPlan('tts', { purpose: 'tts_short' });
  assert.deepEqual(shortTtsPlan, [
    {
      tier: 'flash',
      models: ['gemini-3.8-flash-lite-tts', 'gemini-3.8-flash-tts', 'gemini-2.5-flash-preview-tts'],
    },
  ]);

  const mainTtsPlan = buildTieredModelPlan('tts', { purpose: 'tts_main' });
  assert.deepEqual(mainTtsPlan, [
    {
      tier: 'flash',
      models: ['gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts', 'gemini-2.5-flash-preview-tts'],
    },
  ]);

  // Strict thinkingConfig guard:
  // - gemini-3.*-flash (including gemini-3.5-flash) -> { thinkingLevel: 'MINIMAL' }
  // - gemini-2.5-flash & gemini-2.5-flash-lite (purpose !== 'translate_khmer') -> { thinkingBudget: 0 }
  // - gemini-2.5-pro, gemini-3.*-pro, gemini-2.0-flash, *-tts -> undefined
  assert.deepEqual(buildSafeThinkingConfig('gemini-3.0-flash', 'transcribe_diarize'), {
    thinkingLevel: 'MINIMAL',
  });
  assert.deepEqual(buildSafeThinkingConfig('gemini-3.5-flash', 'transcribe_diarize'), {
    thinkingLevel: 'MINIMAL',
  });
  assert.deepEqual(buildSafeThinkingConfig('gemini-3.5-flash', 'analyze_short_combined'), {
    thinkingLevel: 'MINIMAL',
  });
  assert.deepEqual(buildSafeThinkingConfig('gemini-3.8-flash', 'analyze_short_combined'), { thinkingLevel: 'LOW' });
  assert.deepEqual(buildSafeThinkingConfig('gemini-3.6-flash', 'analyze_short_combined'), {
    thinkingLevel: 'MINIMAL',
  });
  assert.equal(buildSafeThinkingConfig('gemini-3.1-pro-preview', 'translate_khmer'), undefined);
  assert.equal(buildSafeThinkingConfig('gemini-3.5-pro', 'translate_khmer'), undefined);
  assert.deepEqual(buildSafeThinkingConfig('gemini-2.5-flash', 'transcribe_diarize'), {
    thinkingBudget: 0,
  });
  assert.deepEqual(buildSafeThinkingConfig('gemini-2.5-flash', 'analyze_short_combined'), {
    thinkingBudget: 0,
  });
  assert.deepEqual(buildSafeThinkingConfig('gemini-2.5-flash-lite', 'transcribe_diarize'), {
    thinkingBudget: 0,
  });
  assert.deepEqual(buildSafeThinkingConfig('gemini-2.5-flash-lite', 'analyze_short_combined'), {
    thinkingBudget: 0,
  });
  assert.equal(buildSafeThinkingConfig('gemini-2.5-flash', 'translate_khmer'), undefined);
  assert.equal(buildSafeThinkingConfig('gemini-2.5-flash-lite', 'translate_khmer'), undefined);
  assert.equal(buildSafeThinkingConfig('gemini-2.5-pro', 'translate_khmer'), undefined);
  assert.equal(buildSafeThinkingConfig('gemini-2.5-pro', 'transcribe_diarize'), undefined);
  assert.equal(buildSafeThinkingConfig('gemini-2.0-flash', 'transcribe_diarize'), undefined);
  assert.equal(buildSafeThinkingConfig('gemini-3.8-flash-tts', 'tts_main'), undefined);
  assert.equal(buildSafeThinkingConfig('gemini-2.5-pro-preview-tts', 'tts_main'), undefined);
  assert.equal(buildSafeThinkingConfig('gemini-2.5-flash-preview-tts', 'tts_short'), undefined);

  // MEDIA_TIMEOUT_PRONE_MODELS blocks ONLY 3.7 flash analysis, NEVER gemini-3.8-flash or gemini-3.8-flash-tts
  assert.equal(MEDIA_TIMEOUT_PRONE_MODELS.has('gemini-3.7-flash'), true);
  assert.equal(MEDIA_TIMEOUT_PRONE_MODELS.has('gemini-3.8-flash'), false);
  assert.equal(isMediaTimeoutProneModel('gemini-3.7-flash'), true);
  assert.equal(isMediaTimeoutProneModel('models/gemini-3.8-flash'), false);
  assert.equal(isMediaTimeoutProneModel('gemini-3.8-flash-tts'), false);
  assert.equal(isMediaTimeoutProneModel('gemini-3.5-flash'), false);

  // rankAnalysisRescueModels excludes 3.7 flash, includes 3.8 flash first, and strictly follows rescue priority order
  const rescueRanked = rankAnalysisRescueModels([
    'gemini-3.8-flash',
    'gemini-3.7-flash',
    'gemini-3.1-pro-preview',
    'gemini-3.1-flash-lite',
    'gemini-3.0-flash',
    'gemini-3.6-flash',
    'gemini-3.5-flash',
    'gemini-2.5-flash',
  ]);
  assert.equal(rescueRanked.includes('gemini-3.8-flash'), true);
  assert.equal(rescueRanked.includes('gemini-3.7-flash'), false);
  assert.deepEqual(rescueRanked.slice(0, 5), [
    'gemini-3.8-flash',
    'gemini-3.1-flash-lite',
    'gemini-3.6-flash',
    'gemini-2.5-flash',
    'gemini-3.5-flash',
  ]);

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

test('isZeroQuotaFreeTierModelError and RAM-only session fast-skip trigger after 3 distinct keys without locking untested keys', () => {
  clearAllKeyModelQuotas();
  clearSessionZeroQuotaDeprioritizedModels();
  assert.equal(ZERO_QUOTA_SESSION_SKIP_THRESHOLD, 3);

  assert.equal(
    isZeroQuotaFreeTierModelError({
      status: 429,
      rawError: 'Quota exceeded for metric: generate_content_free_tier_requests, limit: 0',
    }),
    true
  );
  assert.equal(
    isZeroQuotaFreeTierModelError({
      status: 429,
      rawError: 'Quota exceeded for metric: generate_content_free_tier_requests, limit: 10',
    }),
    false
  );
  assert.equal(
    isZeroQuotaFreeTierModelError({
      status: 500,
      rawError: 'limit: 0',
    }),
    false
  );

  const T0 = 1_770_400_000_000;
  const r1 = recordZeroQuotaHitForModel('k1', TTS_PRO_MODEL, T0);
  assert.equal(r1.distinctKeyCount, 1);
  assert.equal(r1.deprioritizedForSession, false);
  assert.equal(isModelDeprioritizedForZeroQuotaSession(TTS_PRO_MODEL), false);

  // Duplicate hit on same key k1 does not increment distinct key count
  const r1Dup = recordZeroQuotaHitForModel('k1', TTS_PRO_MODEL, T0);
  assert.equal(r1Dup.distinctKeyCount, 1);
  assert.equal(r1Dup.deprioritizedForSession, false);

  const r2 = recordZeroQuotaHitForModel('k2', TTS_PRO_MODEL, T0);
  assert.equal(r2.distinctKeyCount, 2);
  assert.equal(r2.deprioritizedForSession, false);

  const r3 = recordZeroQuotaHitForModel('k3', TTS_PRO_MODEL, T0);
  assert.equal(r3.distinctKeyCount, 3);
  assert.equal(r3.deprioritizedForSession, true);
  assert.equal(isModelDeprioritizedForZeroQuotaSession(TTS_PRO_MODEL), true);

  // ONLY tested failing keys (k1, k2, k3) are marked unavailable; untested k4 remains ready!
  assert.equal(isKeyModelAvailable('k1', TTS_PRO_MODEL, T0 + 1000), false);
  assert.equal(isKeyModelAvailable('k4', TTS_PRO_MODEL, T0 + 1000), true);

  // Clearing session cache immediately re-enables the model for newly added / paid keys
  clearSessionZeroQuotaDeprioritizedModels();
  assert.equal(isModelDeprioritizedForZeroQuotaSession(TTS_PRO_MODEL), false);
});

test('RAM-only session timeout tracker deprioritizes primary after 1 hit, requires >= 2 hits for secondary flash model, and clears via clearAllKeyModelQuotas', () => {
  clearSessionTimeoutDeprioritizedModels();
  assert.equal(isModelDeprioritizedForTimeoutSession('gemini-3.8-flash'), false);
  assert.equal(isModelDeprioritizedForTimeoutSession(ANALYSIS_SECONDARY_FLASH_MODEL), false);

  // Primary models deprioritize on the 1st timeout
  recordTimeoutHitForModel('models/gemini-3.8-flash');
  assert.equal(isModelDeprioritizedForTimeoutSession('gemini-3.8-flash'), true);

  // Secondary flash model (gemini-3.5-flash-lite) is protected on its 1st timeout, deprioritized only on >= 2 timeouts
  recordTimeoutHitForModel(ANALYSIS_SECONDARY_FLASH_MODEL);
  assert.equal(isModelDeprioritizedForTimeoutSession(ANALYSIS_SECONDARY_FLASH_MODEL), false);
  recordTimeoutHitForModel(ANALYSIS_SECONDARY_FLASH_MODEL);
  assert.equal(isModelDeprioritizedForTimeoutSession(ANALYSIS_SECONDARY_FLASH_MODEL), true);

  clearAllKeyModelQuotas();
  assert.equal(isModelDeprioritizedForTimeoutSession('gemini-3.8-flash'), false);
  assert.equal(isModelDeprioritizedForTimeoutSession(ANALYSIS_SECONDARY_FLASH_MODEL), false);
});

test('recordConsecutive429ForPair uses a 10-minute rolling window and resets count to 1 after expiry', () => {
  clearAllKeyModelQuotas();
  assert.equal(CONSECUTIVE_429_WINDOW_MS, 10 * 60 * 1000);

  const T0 = 1_770_500_000_000;
  assert.equal(recordConsecutive429ForPair('k1', 'gemini-2.5-flash', T0), 1);
  // 2nd hit within 10 minutes -> increments to 2
  assert.equal(recordConsecutive429ForPair('k1', 'gemini-2.5-flash', T0 + 5 * 60 * 1000), 2);
  // 3rd hit within 10 minutes of 2nd hit -> increments to 3
  assert.equal(recordConsecutive429ForPair('k1', 'gemini-2.5-flash', T0 + 10 * 60 * 1000), 3);
  // Hit after > 10 minutes since last hit -> resets cleanly to 1
  assert.equal(
    recordConsecutive429ForPair('k1', 'gemini-2.5-flash', T0 + 10 * 60 * 1000 + CONSECUTIVE_429_WINDOW_MS + 1),
    1
  );
});

test('classifyCooldownSeconds keeps short RPM cooldown when PerMinute or retryAfterSec <= 60 appears alongside generic daily quota text', () => {
  // Generic "daily quota" wording with explicit PerMinute metric -> MUST stay short RPM cooldown, NOT 15-min daily
  assert.equal(
    classifyCooldownSeconds(
      'You exceeded your current quota (check your daily quota): GenerateRequestsPerMinutePerProjectPerModel'
    ),
    RPM_COOLDOWN_SEC
  );
  // Generic "daily quota" wording with short retryAfterSec=20 -> MUST stay 20s, NOT DAILY_COOLDOWN_SEC
  assert.equal(
    classifyCooldownSeconds('Resource exhausted; review your daily quota limits', 20),
    20
  );
  // Strict PerDay / RPD / limit: 0 MUST still trigger DAILY_COOLDOWN_SEC even if retryAfterSec <= 60
  assert.equal(
    classifyCooldownSeconds(
      'Quota exceeded for metric GenerateRequestsPerDayPerProjectPerModel, limit: 20',
      20, Date.parse('2026-12-25T06:00:00Z')
    ),
    dailyQuotaCooldownSeconds(Date.parse('2026-12-25T06:00:00Z'))
  );
  assert.equal(
    classifyCooldownSeconds('Quota exceeded: free tier limit: 0 for this model', 18),
    ZERO_QUOTA_REVALIDATION_SEC
  );
});

test('isZeroQuotaFreeTierModelError and classifyCooldownSeconds detect raw/escaped JSON quota_limit_value:"0" even alongside PerMinute metrics', () => {
  const realEscapedGoogle429 =
    '{"error":{"code":429,"message":"You exceeded your current quota.","status":"RESOURCE_EXHAUSTED","details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"RATE_LIMIT_EXCEEDED","metadata":{"quota_metric":"generativelanguage.googleapis.com/generate_content_free_tier_requests","quota_limit":"GenerateContentRequestsPerMinutePerProjectPerRegion","quota_limit_value":"0"}}]}}';
  const doubleEscapedGoogle429 = JSON.stringify({ rawError: realEscapedGoogle429 });

  assert.equal(
    isZeroQuotaFreeTierModelError({ status: 429, rawError: realEscapedGoogle429 }),
    true
  );
  assert.equal(
    isZeroQuotaFreeTierModelError({ status: 429, rawErrorMessage: doubleEscapedGoogle429 }),
    true
  );
  assert.equal(classifyCooldownSeconds(realEscapedGoogle429, 30), ZERO_QUOTA_REVALIDATION_SEC);
  assert.equal(classifyCooldownSeconds(doubleEscapedGoogle429), ZERO_QUOTA_REVALIDATION_SEC);

  // Non-zero quota_limit_value must NOT be treated as Zero-Quota
  const nonZeroLimit =
    '{"quota_limit":"GenerateContentRequestsPerMinutePerProjectPerRegion","quota_limit_value":"15"}';
  assert.equal(isZeroQuotaFreeTierModelError({ status: 429, rawError: nonZeroLimit }), false);
  assert.equal(classifyCooldownSeconds(nonZeroLimit), RPM_COOLDOWN_SEC);
});

test('buildTieredModelPlan for translate_khmer includes 3.8/3.5-lite/3.1-lite/2.5-lite backups in both auto and explicit gemini-2.5-pro modes', () => {
  const autoFlat = buildTieredModelPlan('analysis', {
    purpose: 'translate_khmer',
    preferredModel: 'auto',
  }).flatMap((g) => g.models);

  for (const requiredModel of [
    'gemini-3.8-flash',
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-2.5-flash-lite',
  ]) {
    assert.ok(
      autoFlat.includes(requiredModel),
      `Expected auto translate_khmer plan to include ${requiredModel}, got ${JSON.stringify(autoFlat)}`
    );
  }

  const explicit25ProFlat = buildTieredModelPlan('analysis', {
    purpose: 'translate_khmer',
    preferredModel: 'gemini-2.5-pro',
  }).flatMap((g) => g.models);

  assert.equal(explicit25ProFlat[0], 'gemini-2.5-pro');
  for (const requiredModel of [
    'gemini-3.8-flash',
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-2.5-flash-lite',
  ]) {
    assert.ok(
      explicit25ProFlat.includes(requiredModel),
      `Expected explicit gemini-2.5-pro translate_khmer plan to include ${requiredModel}, got ${JSON.stringify(explicit25ProFlat)}`
    );
  }
});

test('markKeyModelCooldown persists to localStorage across reloads and auto-evicts once Pacific midnight reset passes', async () => {
  const { COOLDOWN_STORAGE_KEY, getKeyDailyCooldownSummary } = await import('./geminiModelSelector');
  const backing = new Map<string, string>();
  const mockLocalStorage = {
    get length() {
      return backing.size;
    },
    key: (idx: number) => Array.from(backing.keys())[idx] ?? null,
    getItem: (k: string) => backing.get(k) ?? null,
    setItem: (k: string, v: string) => {
      backing.set(k, v);
    },
    removeItem: (k: string) => {
      backing.delete(k);
    },
    clear: () => backing.clear(),
  };

  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = { localStorage: mockLocalStorage };

  try {
    clearAllKeyModelQuotas();
    const tNow = Date.parse('2026-12-25T06:00:00Z'); // 22:00 PST
    const secUntilReset = dailyQuotaCooldownSeconds(tNow);
    const entry = markKeyModelCooldown('key_persist_1', 'gemini-3.8-flash-tts', secUntilReset, tNow, 'RPD exhausted');

    const rawStored = backing.get(COOLDOWN_STORAGE_KEY);
    assert.ok(rawStored && rawStored.includes('key_persist_1'), 'Cooldown must be persisted to localStorage');

    // Verify daily summary detects the persisted cooldown
    const summaryBefore = getKeyDailyCooldownSummary('key_persist_1', tNow + 60_000);
    assert.equal(summaryBefore.anyDailyCooldown, true);
    assert.equal(summaryBefore.coolingModelCount, 1);

    // Simulate reload: snapshot localStorage, wipe RAM store, restore localStorage
    const snapshot = backing.get(COOLDOWN_STORAGE_KEY)!;
    clearAllKeyModelQuotas();
    backing.set(COOLDOWN_STORAGE_KEY, snapshot);

    const statusBeforeReset = getKeyModelQuotaStatus('key_persist_1', 'gemini-3.8-flash-tts', tNow + 60_000);
    assert.equal(statusBeforeReset.status, 'cooldown');
    assert.equal(isKeyModelAvailable('key_persist_1', 'gemini-3.8-flash-tts', tNow + 60_000), false);

    // Advance past Pacific midnight reset -> automatically becomes ready and cleans up localStorage
    const afterReset = (entry.cooldownUntil ?? tNow) + 5_000;
    const statusAfterReset = getKeyModelQuotaStatus('key_persist_1', 'gemini-3.8-flash-tts', afterReset);
    assert.equal(statusAfterReset.status, 'ready');
    assert.equal(isKeyModelAvailable('key_persist_1', 'gemini-3.8-flash-tts', afterReset), true);
    assert.equal(backing.get(COOLDOWN_STORAGE_KEY), undefined, 'Expired cooldown entry must be evicted from localStorage');
  } finally {
    clearAllKeyModelQuotas();
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  }
});


