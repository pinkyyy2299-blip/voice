import test from 'node:test';
import assert from 'node:assert/strict';
import type { ApiKeyState } from '../types';
import {
  API_KEY_STORAGE_KEY,
  buildApiKeysBackupJson,
  DEFAULT_API_KEY_STATE,
  DEFAULT_COOLDOWN_SEC,
  DEFAULT_SYSTEM_KEY_META,
  estimateKeyPoolDailyCapacity,
  filterCustomApiKeys,
  findNextAvailableKey,
  formatCountdownMs,
  getActiveKeyCandidate,
  getEarliestCooldownRecoveryMs,
  getKeyVisualState,
  getOrderedGroqApiKeys,
  isPoolKeyInErrorState,
  isValidAzureSpeechKeyFormat,
  isValidAzureSpeechRegion,
  isValidGroqApiKeyFormat,
  loadApiKeyState,
  maskApiKey,
  MAX_CONCURRENT_KEY_TESTS,
  MAX_GROQ_POOL_KEYS,
  parseApiKeysBackupJson,
  parseBulkApiKeys,
  parseGroqApiKeysInput,
  parseRetryAfterSeconds,
  partitionProblemCustomKeyIds,
  resolvePoolStatus,
  resolveSystemKeyDisplayStatus,
  runConcurrentKeyTests,
  sanitizeAzureSpeechKey,
  sanitizeAzureSpeechRegion,
  shouldShowSystemKeyInFilter,
  summarizeApiKeyVaultCounts,
  summarizePoolHealth,
  SYSTEM_KEY_ID,
  TEST_KEY_429_COOLDOWN_SEC,
  updatePoolKeyStatus,
} from './apiKeyManager';
import { VoicePreviewCache } from './voicePreviewCache';

const BASE_NOW = 1_700_000_000_000;

const SAMPLE_STATE: ApiKeyState = {
  activeKeyId: 'k1',
  autoRotateOn429: true,
  systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
  keys: [
    {
      id: 'k1',
      label: 'Key #1',
      key: 'AIzaSyAAAAAAAAAAAAAAAAAAA1111',
      addedAt: '2026-01-01T00:00:00Z',
      status: 'ready',
    },
    {
      id: 'k2',
      label: 'Key #2',
      key: 'AIzaSyBBBBBBBBBBBBBBBBBBB2222',
      addedAt: '2026-01-01T00:00:00Z',
      status: 'invalid',
      lastError: '403 Forbidden',
    },
    {
      id: 'k3',
      label: 'Key #3',
      key: 'AIzaSyCCCCCCCCCCCCCCCCCCC3333',
      addedAt: '2026-01-01T00:00:00Z',
      status: 'cooldown',
      cooldownUntil: BASE_NOW + 60_000,
    },
    {
      id: 'k4',
      label: 'Key #4',
      key: 'AIzaSyDDDDDDDDDDDDDDDDDDD4444',
      addedAt: '2026-01-01T00:00:00Z',
      status: 'ready',
    },
  ],
};

test('maskApiKey conceals middle characters cleanly', () => {
  assert.equal(maskApiKey('AIzaSyD1234567890abcd8x9Q'), 'AIzaSy...8x9Q');
  assert.equal(maskApiKey('short'), 'sh...rt');
  assert.equal(maskApiKey('1234'), '••••');
});

test('parseBulkApiKeys supports bare keys, labeled keys, filters blanks/duplicates/invalid lines', () => {
  const existing = [SAMPLE_STATE.keys[0]];
  const pasted = `

    AIzaSyAAAAAAAAAAAAAAAAAAA1111
    Key Gmail Phụ | AIzaSyEEEEEEEEEEEEEEEEEEE5555
    AIzaSyFFFFFFFFFFFFFFFFFFF6666
    AIzaSyFFFFFFFFFFFFFFFFFFF6666
    too-short
    invalid key with spaces 1234567890123456
  `;

  const result = parseBulkApiKeys(pasted, existing, '2026-02-01T00:00:00Z');
  assert.equal(result.added.length, 2);
  assert.equal(result.added[0].label, 'Key Gmail Phụ');
  assert.equal(result.added[0].key, 'AIzaSyEEEEEEEEEEEEEEEEEEE5555');
  assert.equal(result.added[0].status, 'ready');
  assert.equal(result.added[1].label, 'Key #3');
  assert.equal(result.added[1].key, 'AIzaSyFFFFFFFFFFFFFFFFFFF6666');
  assert.equal(result.duplicateCount, 2);
  assert.equal(result.invalidLineCount, 2);
});

test('buildApiKeysBackupJson & parseApiKeysBackupJson round-trip safely without duplicates', () => {
  const json = buildApiKeysBackupJson(SAMPLE_STATE);
  assert.equal(json.includes(SYSTEM_KEY_ID), false);

  const restoredIntoEmpty = parseApiKeysBackupJson(json, []);
  assert.equal(restoredIntoEmpty.ok, true);
  if (restoredIntoEmpty.ok) {
    assert.equal(restoredIntoEmpty.added.length, 4);
    assert.equal(restoredIntoEmpty.autoRotateOn429, true);
  }

  const restoredIntoSame = parseApiKeysBackupJson(json, SAMPLE_STATE.keys);
  assert.equal(restoredIntoSame.ok, true);
  if (restoredIntoSame.ok) {
    assert.equal(restoredIntoSame.added.length, 0);
    assert.equal(restoredIntoSame.duplicateCount, 4);
  }

  const malformed = parseApiKeysBackupJson('{bad json', []);
  assert.equal(malformed.ok, false);

  const fencedWithBom = `\uFEFF\`\`\`json\n${json}\n\`\`\``;
  const restoredFromFenced = parseApiKeysBackupJson(fencedWithBom, []);
  assert.equal(restoredFromFenced.ok, true);
  if (restoredFromFenced.ok) {
    assert.equal(restoredFromFenced.added.length, 4);
  }
});

test('4-state resolution recovers expired cooldowns and skips invalid/cooling keys in rotation', () => {
  assert.equal(getKeyVisualState(true, 'ready', undefined, BASE_NOW), 'active');
  assert.equal(getKeyVisualState(false, 'ready', undefined, BASE_NOW), 'ready');
  assert.equal(getKeyVisualState(false, 'cooldown', BASE_NOW + 30_000, BASE_NOW), 'cooldown');
  assert.equal(getKeyVisualState(false, 'cooldown', BASE_NOW - 1000, BASE_NOW), 'ready');
  assert.equal(getKeyVisualState(false, 'invalid', undefined, BASE_NOW), 'invalid');

  // Starting from k1 (tried), k2 is invalid (skipped), k3 is cooling (skipped), so k4 is picked!
  const next = findNextAvailableKey(SAMPLE_STATE, new Set(['k1']), BASE_NOW);
  assert.equal(next?.id, 'k4');

  // After k3's cooldown expires (+70s), k3 becomes available again!
  assert.equal(resolvePoolStatus('cooldown', BASE_NOW + 60_000, BASE_NOW + 70_000), 'ready');
  const nextAfterRecovery = findNextAvailableKey(
    SAMPLE_STATE,
    new Set(['k1']),
    BASE_NOW + 70_000
  );
  assert.equal(nextAfterRecovery?.id, 'k3');
});

test('summarizePoolHealth, updatePoolKeyStatus, getEarliestCooldownRecoveryMs, and formatCountdownMs', () => {
  const health = summarizePoolHealth(SAMPLE_STATE, BASE_NOW);
  assert.deepEqual(health, { total: 5, ready: 3, cooldown: 1, invalid: 1 });
  assert.equal(getEarliestCooldownRecoveryMs(SAMPLE_STATE, BASE_NOW), BASE_NOW + 60_000);
  assert.equal(formatCountdownMs(900_000), '15:00');
  assert.equal(formatCountdownMs(65_000), '01:05');
  assert.equal(DEFAULT_COOLDOWN_SEC, 900);

  const updated = updatePoolKeyStatus(SAMPLE_STATE, 'k2', 'ready');
  assert.equal(updated.keys.find((k) => k.id === 'k2')?.status, 'ready');
});

test('getActiveKeyCandidate falls back to system key when activeKeyId is missing', () => {
  const missingActive: ApiKeyState = { ...SAMPLE_STATE, activeKeyId: 'nonexistent' };
  const active = getActiveKeyCandidate(missingActive);
  assert.equal(active.id, SYSTEM_KEY_ID);
  assert.equal(active.apiKey, null);
});

test('parseRetryAfterSeconds extracts seconds and minutes from Gemini 429 messages', () => {
  assert.equal(parseRetryAfterSeconds('Please retry in 32.4s.'), 33);
  assert.equal(parseRetryAfterSeconds('{"retryDelay": "45s"}'), 45);
  assert.equal(parseRetryAfterSeconds('{"retryDelay": "15m"}'), 900);
  assert.equal(parseRetryAfterSeconds('Generic error'), undefined);
});

test('VoicePreviewCache stores and retrieves preview blobs/buffers by voiceId and greeting', () => {
  const cache = new VoicePreviewCache();
  const fakeBlob = new Blob(['test-audio'], { type: 'audio/wav' });
  const fakeBuffer = { duration: 2.5 } as AudioBuffer;

  assert.equal(cache.has('Kore', 'សួស្តី'), false);
  cache.set('Kore', 'សួស្តី', fakeBlob, fakeBuffer);
  assert.equal(cache.has('Kore', 'សួស្តី'), true);
  assert.equal(cache.get('Kore', 'សួស្តី')?.buffer.duration, 2.5);
});

test('loadApiKeyState falls back safely on null, array, or corrupted localStorage payloads', () => {
  const store = new Map<string, string>();
  const prevWindow = (globalThis as unknown as { window?: unknown }).window;
  (globalThis as unknown as { window: unknown }).window = {
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
    },
  };

  try {
    store.set(API_KEY_STORAGE_KEY, 'null');
    assert.deepEqual(loadApiKeyState(), DEFAULT_API_KEY_STATE);

    store.set(API_KEY_STORAGE_KEY, '[1,2,3]');
    assert.deepEqual(loadApiKeyState(), DEFAULT_API_KEY_STATE);

    store.set(API_KEY_STORAGE_KEY, '{corrupt json');
    assert.deepEqual(loadApiKeyState(), DEFAULT_API_KEY_STATE);
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as unknown as { window?: unknown }).window;
    } else {
      (globalThis as unknown as { window: unknown }).window = prevWindow;
    }
  }
});

test('estimateKeyPoolDailyCapacity does not invent quota from key counts', () => {
  const empty = estimateKeyPoolDailyCapacity(0);
  assert.equal(empty.readyKeys, 0);
  assert.equal(empty.estimatedShortVideosPerDay, null);

  const three = estimateKeyPoolDailyCapacity(3);
  assert.equal(three.readyKeys, 3);
  assert.equal(three.estimatedShortVideosPerDay, null);
  assert.ok(three.summaryText.includes('3 Key'));
  assert.ok(three.summaryText.includes('quota project/model'));
});

test('runConcurrentKeyTests enforces max 3 concurrent workers and reports progress', async () => {
  const items = [1, 2, 3, 4, 5, 6, 7];
  let inFlight = 0;
  let peakInFlight = 0;
  const progressEvents: number[] = [];

  const results = await runConcurrentKeyTests(
    items,
    async (item) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 8));
      inFlight -= 1;
      return item * 10;
    },
    {
      concurrency: 10, // should be capped to 3
      onItemComplete: (completed) => {
        progressEvents.push(completed);
      },
    }
  );

  assert.deepEqual(results, [10, 20, 30, 40, 50, 60, 70]);
  assert.ok(peakInFlight <= 3, `Expected peak <= 3, got ${peakInFlight}`);
  assert.equal(progressEvents.length, 7);
  assert.equal(progressEvents[progressEvents.length - 1], 7);
});

test('filterCustomApiKeys filters accurately by status pill (all, ready, error) and cooldown expiry', () => {
  const allEntries = filterCustomApiKeys(SAMPLE_STATE.keys, {
    statusFilter: 'all',
    searchQuery: '',
    nowMs: BASE_NOW,
  });
  assert.deepEqual(
    allEntries.map((e) => e.item.id),
    ['k1', 'k2', 'k3', 'k4']
  );

  const readyEntries = filterCustomApiKeys(SAMPLE_STATE.keys, {
    statusFilter: 'ready',
    searchQuery: '',
    nowMs: BASE_NOW,
  });
  assert.deepEqual(
    readyEntries.map((e) => e.item.id),
    ['k1', 'k4']
  );

  const errorEntries = filterCustomApiKeys(SAMPLE_STATE.keys, {
    statusFilter: 'error',
    searchQuery: '',
    nowMs: BASE_NOW,
  });
  assert.deepEqual(
    errorEntries.map((e) => e.item.id),
    ['k2', 'k3']
  );
  assert.equal(isPoolKeyInErrorState('invalid', undefined, BASE_NOW), true);
  assert.equal(isPoolKeyInErrorState('cooldown', BASE_NOW + 60_000, BASE_NOW), true);
  assert.equal(isPoolKeyInErrorState('cooldown', BASE_NOW - 1000, BASE_NOW), false);

  // After k3's cooldown expires (+70s), k3 moves from error back into ready
  const errorAfterExpiry = filterCustomApiKeys(SAMPLE_STATE.keys, {
    statusFilter: 'error',
    searchQuery: '',
    nowMs: BASE_NOW + 70_000,
  });
  assert.deepEqual(
    errorAfterExpiry.map((e) => e.item.id),
    ['k2']
  );
});

test('filterCustomApiKeys instant search matches #number, number, label, and last 4 characters', () => {
  const keys = [
    ...SAMPLE_STATE.keys,
    {
      id: 'k5',
      label: 'Gmail Chính Studio',
      key: 'AIzaSyZZZZZZZZZZZZZZZZZZZe7Ww',
      addedAt: '2026-01-01T00:00:00Z',
      status: 'ready' as const,
    },
  ];

  // Match by #number
  const byHash = filterCustomApiKeys(keys, {
    statusFilter: 'all',
    searchQuery: '#5',
    nowMs: BASE_NOW,
  });
  assert.deepEqual(
    byHash.map((e) => e.item.id),
    ['k5']
  );

  // Match by bare number
  const byNum = filterCustomApiKeys(keys, {
    statusFilter: 'all',
    searchQuery: '2',
    nowMs: BASE_NOW,
  });
  assert.deepEqual(
    byNum.map((e) => e.item.id),
    ['k2']
  );

  // Match by last 4 chars (case-insensitive)
  const byLast4 = filterCustomApiKeys(keys, {
    statusFilter: 'all',
    searchQuery: 'e7ww',
    nowMs: BASE_NOW,
  });
  assert.deepEqual(
    byLast4.map((e) => e.item.id),
    ['k5']
  );

  // Match by label substring
  const byLabel = filterCustomApiKeys(keys, {
    statusFilter: 'ready',
    searchQuery: 'chính studio',
    nowMs: BASE_NOW,
  });
  assert.deepEqual(
    byLabel.map((e) => e.item.id),
    ['k5']
  );

  // Non-matching query returns empty list
  const noMatch = filterCustomApiKeys(keys, {
    statusFilter: 'all',
    searchQuery: 'zzzz-not-found',
    nowMs: BASE_NOW,
  });
  assert.equal(noMatch.length, 0);
});

test('system key reports unconfigured when hasSystemEnvKey=false and never inflates ready/error counts', () => {
  assert.equal(
    resolveSystemKeyDisplayStatus(false, { status: 'ready' }, BASE_NOW),
    'unconfigured'
  );
  assert.equal(
    resolveSystemKeyDisplayStatus(true, { status: 'ready' }, BASE_NOW),
    'ready'
  );
  assert.equal(
    resolveSystemKeyDisplayStatus(
      true,
      { status: 'cooldown', cooldownUntil: BASE_NOW + 10_000 },
      BASE_NOW
    ),
    'cooldown'
  );

  const countsWithoutEnv = summarizeApiKeyVaultCounts(SAMPLE_STATE, false, BASE_NOW);
  assert.equal(countsWithoutEnv.systemConfigured, false);
  assert.equal(countsWithoutEnv.systemStatus, 'unconfigured');
  assert.equal(countsWithoutEnv.totalCount, 4);
  assert.equal(countsWithoutEnv.readyCount, 2);
  assert.equal(countsWithoutEnv.errorCount, 2);

  const countsWithEnv = summarizeApiKeyVaultCounts(SAMPLE_STATE, true, BASE_NOW);
  assert.equal(countsWithEnv.systemConfigured, true);
  assert.equal(countsWithEnv.systemStatus, 'ready');
  assert.equal(countsWithEnv.totalCount, 5);
  assert.equal(countsWithEnv.readyCount, 3);
  assert.equal(countsWithEnv.errorCount, 2);

  // Unconfigured system key shows under 'all', but hidden under 'ready' and 'error'
  assert.equal(
    shouldShowSystemKeyInFilter({
      hasSystemEnvKey: false,
      systemKeyMeta: { status: 'ready' },
      statusFilter: 'all',
      searchQuery: '',
      nowMs: BASE_NOW,
    }),
    true
  );
  assert.equal(
    shouldShowSystemKeyInFilter({
      hasSystemEnvKey: false,
      systemKeyMeta: { status: 'ready' },
      statusFilter: 'ready',
      searchQuery: '',
      nowMs: BASE_NOW,
    }),
    false
  );
  assert.equal(
    shouldShowSystemKeyInFilter({
      hasSystemEnvKey: false,
      systemKeyMeta: { status: 'ready' },
      statusFilter: 'error',
      searchQuery: '',
      nowMs: BASE_NOW,
    }),
    false
  );
});

test('partitionProblemCustomKeyIds separates invalid (400/403) keys from 429 cooldown keys so bulk delete never removes healthy cooldown keys', () => {
  const partitioned = partitionProblemCustomKeyIds(SAMPLE_STATE.keys, BASE_NOW);
  assert.deepEqual(partitioned.invalidKeyIds, ['k2']);
  assert.deepEqual(partitioned.cooldownKeyIds, ['k3']);
  assert.deepEqual(partitioned.allProblemKeyIds, ['k2', 'k3']);

  // Once k3's cooldown expires (+70s), k3 recovers to ready and is excluded from both lists
  const afterRecovery = partitionProblemCustomKeyIds(SAMPLE_STATE.keys, BASE_NOW + 70_000);
  assert.deepEqual(afterRecovery.invalidKeyIds, ['k2']);
  assert.deepEqual(afterRecovery.cooldownKeyIds, []);
  assert.deepEqual(afterRecovery.allProblemKeyIds, ['k2']);

  // Vault counts expose customInvalidCount separately from customCooldownCount
  const counts = summarizeApiKeyVaultCounts(SAMPLE_STATE, false, BASE_NOW);
  assert.equal(counts.customInvalidCount, 1);
  assert.equal(counts.customCooldownCount, 1);
  assert.equal(counts.customErrorCount, 2);
  assert.equal(counts.totalCount, SAMPLE_STATE.keys.length);
});

test('TEST_KEY_429_COOLDOWN_SEC is 60s while preserving DEFAULT_COOLDOWN_SEC=900 and MAX_CONCURRENT_KEY_TESTS=3, and runConcurrentKeyTests paces starts with delayBetweenStartsMs', async () => {
  assert.equal(TEST_KEY_429_COOLDOWN_SEC, 60);
  assert.equal(DEFAULT_COOLDOWN_SEC, 900);
  assert.equal(MAX_CONCURRENT_KEY_TESTS, 3);

  const sleeps: number[] = [];
  const startedOrder: string[] = [];
  const results = await runConcurrentKeyTests(
    ['k1', 'k2', 'k3', 'k4'],
    async (item) => {
      startedOrder.push(item);
      return `ok:${item}`;
    },
    {
      concurrency: 1,
      delayBetweenStartsMs: 350,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    }
  );

  assert.deepEqual(startedOrder, ['k1', 'k2', 'k3', 'k4']);
  assert.deepEqual(results, ['ok:k1', 'ok:k2', 'ok:k3', 'ok:k4']);
  // 4 items paced sequentially -> 3 inter-start sleeps of 350ms
  assert.deepEqual(sleeps, [350, 350, 350]);

  // AbortSignal stops pacing immediately without running remaining items
  const controller = new AbortController();
  const abortedOrder: string[] = [];
  await runConcurrentKeyTests(
    ['a1', 'a2', 'a3'],
    async (item) => {
      abortedOrder.push(item);
      if (item === 'a1') controller.abort();
      return item;
    },
    {
      concurrency: 1,
      delayBetweenStartsMs: 350,
      signal: controller.signal,
      sleep: async () => {},
    }
  );
  assert.deepEqual(abortedOrder, ['a1']);
});

test('isValidGroqApiKeyFormat validates gsk_ keys and JSON backup/restore preserves groqApiKey while remaining backward-compatible with old backups', () => {
  const validGroq = 'gsk_ValidPersonalGroqKey1234567890abcd';
  assert.equal(isValidGroqApiKeyFormat(validGroq), true);
  assert.equal(isValidGroqApiKeyFormat(`  ${validGroq}  `), true);
  assert.equal(isValidGroqApiKeyFormat('gsk_short'), false);
  assert.equal(isValidGroqApiKeyFormat('AIzaSyNotAGroqKey1234567890'), false);
  assert.equal(isValidGroqApiKeyFormat('gsk_with space 12345678901234'), false);

  const backupJson = buildApiKeysBackupJson({
    ...DEFAULT_API_KEY_STATE,
    keys: [
      {
        id: 'k1',
        label: 'Primary',
        key: 'AIzaSyBackupGeminiKey111111111111',
        addedAt: '2026-01-01T00:00:00Z',
        status: 'ready',
      },
    ],
    groqApiKey: validGroq,
  });

  const restored = parseApiKeysBackupJson(backupJson, []);
  assert.equal(restored.ok, true);
  if (restored.ok) {
    assert.equal(restored.added.length, 1);
    assert.equal(restored.groqApiKey, validGroq);
  }

  // Legacy backup JSON without groqApiKey restores cleanly
  const legacyBackup = JSON.stringify({
    schemaVersion: 1,
    app: 'khmer-ai-voice-studio-pro',
    exportedAt: '2026-01-01T00:00:00Z',
    autoRotateOn429: true,
    keys: [{ label: 'Legacy', key: 'AIzaSyLegacyGeminiKey222222222222' }],
  });
  const legacyRestored = parseApiKeysBackupJson(legacyBackup, []);
  assert.equal(legacyRestored.ok, true);
  if (legacyRestored.ok) {
    assert.equal(legacyRestored.added.length, 1);
    assert.equal(legacyRestored.groqApiKey, undefined);
  }
});

test('parseGroqApiKeysInput & getOrderedGroqApiKeys parse up to 100 keys with labels, deduplicate, and enforce MAX_GROQ_POOL_KEYS', () => {
  assert.equal(MAX_GROQ_POOL_KEYS, 100);
  const generated = Array.from(
    { length: 101 },
    (_, idx) => `gsk_PoolKey${String(idx + 1).padStart(3, '0')}_1234567890abcd`
  );
  const k1 = generated[0];
  const k2 = generated[1];
  const k3 = generated[2];

  const parsed = parseGroqApiKeysInput(
    [
      `Groq 1: ${k1}`,
      `${k2}, ${k1}`, // duplicate k1
      'not-a-valid-key',
      ...generated.slice(2), // k3..k101 -> k101 overflows 100-key ceiling
    ].join('\n')
  );

  assert.equal(parsed.keys.length, 100);
  assert.equal(parsed.keys[0], k1);
  assert.equal(parsed.keys[99], generated[99]);
  assert.equal(parsed.duplicateCount, 1);
  assert.equal(parsed.invalidCount, 1);
  assert.equal(parsed.overflowCount, 1);

  const ordered = getOrderedGroqApiKeys({
    groqApiKey: k2,
    groqApiKeys: [k1, k2, k3],
  });
  assert.deepEqual(ordered, [k2, k1, k3]);
});

test('Azure Speech key/region sanitizers validate cleanly and JSON backup/restore preserves groqApiKeys + azureSpeechKey/Region', () => {
  const validAzureKey = '1234567890abcdef1234567890abcdef';
  assert.equal(sanitizeAzureSpeechKey(`  ${validAzureKey}  `), validAzureKey);
  assert.equal(sanitizeAzureSpeechKey('short'), undefined);
  assert.equal(sanitizeAzureSpeechKey('has space inside 1234567890'), undefined);
  assert.equal(isValidAzureSpeechKeyFormat(validAzureKey), true);

  assert.equal(sanitizeAzureSpeechRegion('  SouthEastAsia '), 'southeastasia');
  assert.equal(sanitizeAzureSpeechRegion('bad region!'), undefined);
  assert.equal(isValidAzureSpeechRegion('eastus'), true);
  assert.equal(isValidAzureSpeechRegion('bad/path'), false);

  const k1 = 'gsk_BackupPoolOne1111111111111';
  const k2 = 'gsk_BackupPoolTwo2222222222222';
  const backupJson = buildApiKeysBackupJson({
    ...DEFAULT_API_KEY_STATE,
    keys: [
      {
        id: 'k1',
        label: 'Primary',
        key: 'AIzaSyBackupGeminiKey333333333333',
        addedAt: '2026-01-01T00:00:00Z',
        status: 'ready',
      },
    ],
    groqApiKey: k1,
    groqApiKeys: [k1, k2],
    azureSpeechKey: validAzureKey,
    azureSpeechRegion: 'southeastasia',
  });

  const restored = parseApiKeysBackupJson(backupJson, []);
  assert.equal(restored.ok, true);
  if (restored.ok) {
    assert.equal(restored.groqApiKey, k1);
    assert.deepEqual(restored.groqApiKeys, [k1, k2]);
    assert.equal(restored.azureSpeechKey, validAzureKey);
    assert.equal(restored.azureSpeechRegion, 'southeastasia');
  }
});




