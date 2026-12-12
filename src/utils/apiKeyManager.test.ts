import test from 'node:test';
import assert from 'node:assert/strict';
import type { ApiKeyState } from '../types';
import {
  API_KEY_STORAGE_KEY,
  buildApiKeysBackupJson,
  DEFAULT_API_KEY_STATE,
  DEFAULT_COOLDOWN_SEC,
  DEFAULT_SYSTEM_KEY_META,
  findNextAvailableKey,
  formatCountdownMs,
  getActiveKeyCandidate,
  getEarliestCooldownRecoveryMs,
  getKeyVisualState,
  loadApiKeyState,
  maskApiKey,
  parseApiKeysBackupJson,
  parseBulkApiKeys,
  parseRetryAfterSeconds,
  resolvePoolStatus,
  summarizePoolHealth,
  SYSTEM_KEY_ID,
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
