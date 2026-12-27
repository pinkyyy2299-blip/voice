import test from 'node:test';
import assert from 'node:assert/strict';
import type { ApiKeyState } from '../types';
import {
  DEFAULT_COOLDOWN_SEC,
  DEFAULT_SYSTEM_KEY_META,
  SYSTEM_KEY_ID,
  acquireKeyLease,
  releaseKeyLease,
  resetKeyLoadTracker,
  updatePoolKeyStatus,
} from '../utils/apiKeyManager';
import {
  analyzeMediaFileUpload,
  analyzeMediaInline,
  autoCastCharacters,
  beginGeminiManagedVideoJob,
  buildAllModelsOverloadedMessage,
  clearTranslateScriptCacheForTesting,
  createStudioAbortError,
  executeWithKeyFailover,
  executeWithProPriorityAcrossKeys,
  extractModelText,
  FAST_OVERLOAD_RETRY_DELAY_MS,
  isAbortError,
  isBrowserProxyFallbackActive,
  isZeroConfigTerminalError,
  MAX_NETWORK_FAILURES_PER_MODEL,
  MAX_OVERLOAD_KEYS_PER_MODEL,
  registerApiKeyExecutionContext,
  resetBrowserProxyFallbackForTesting,
  resetPreferGroqLlmOffloadForTesting,
  resetPreferPersonalAzureTtsForTesting,
  resetRoundRobinKeyCursor,
  resetStrictManagedProjectLockForTesting,
  resetSystemKeyCooldownGateForTesting,
  setPreferGroqLlmOffload,
  setPreferPersonalAzureTts,
  setServerHasSystemApiKey,
  setStrictManagedProjectLock,
  setFreeAiProviderAvailability,
  testGeminiApiKey,
  StudioApiError,
  SYSTEM_TRIAL_DAILY_QUOTA_EXHAUSTED_MESSAGE,
  SYSTEM_TRIAL_MAX_SHORT_429_RETRIES,
  SYSTEM_TRIAL_OVERLOAD_MESSAGE,
  synthesizeMultiSpeakerTts,
  synthesizeSingleLineTts,
  TIMEOUT_LIST_TEST_MS,
  TIMEOUT_MEDIA_ANALYSIS_MS,
  TIMEOUT_MEDIA_CHUNK_MS,
  TIMEOUT_TEXT_MS,
  TIMEOUT_TTS_MS,
  TRANSIENT_RETRY_DELAY_MS,
  transcribeMediaAudioInline,
  translateTranscriptToKhmer,
  translateVietnameseToKhmer,
  withTimeout,
  type ActiveExecutionEvent,
  type KeyRotationEvent,
  type ModelFailoverEvent,
  type TierDowngradeEvent,
  type TransientStatusEvent,
} from './studioApi';
import { resetGroqKeyCooldownsForTesting } from './groqSttClient';
import {
  getDailyQuotaSnapshot,
  resetDailyQuotaTracker,
} from '../utils/dailyQuotaTracker';
import {
  setClientGeminiFactoryForTesting,
  type ClientGeminiFactory,
} from './clientGeminiEngine';
import {
  clearAllKeyModelQuotas,
  clearDiscoveredModelsCache,
  clearSessionZeroQuotaDeprioritizedModels,
  DAILY_COOLDOWN_SEC,
  getKeyModelQuotaStatus,
  isKeyModelAvailable,
  isModelDeprioritizedForZeroQuotaSession,
  markKeyModelUnavailable,
  rememberVerifiedTranslationModel,
  RPM_COOLDOWN_SEC,
} from '../utils/geminiModelSelector';

function createAsyncIterable<T>(items: T[]): AsyncIterable<T> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const item of items) {
        yield item;
      }
    },
  };
}

function makeMockModelListFactory(
  modelsByKey: Record<string, string[]> | string[],
  ttsModels: string[] = [],
  onListCall?: (apiKey: string) => void
): ClientGeminiFactory {
  return ((apiKey: string) => {
    const list = Array.isArray(modelsByKey) ? modelsByKey : modelsByKey[apiKey] ?? [];
    return {
      models: {
        list: async () => {
          onListCall?.(apiKey);
          return createAsyncIterable(
            [...list, ...ttsModels].map((id) => ({
              name: `models/${id}`,
              supportedActions: ['generateContent'],
            }))
          );
        },
        generateContent: async () => {
          throw new Error('Unexpected generateContent call in list-only mock');
        },
      },
      files: {
        upload: async () => {
          throw new Error('Unexpected files.upload call in list-only mock');
        },
        get: async () => ({ state: 'ACTIVE' }),
        delete: async () => ({}),
      },
    };
  }) as unknown as ClientGeminiFactory;
}

function assertFetchNeverCalled(): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input.toString();
    throw new Error(`Unexpected fetch call: ${url}`);
  }) as typeof fetch;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function getHeader(headers: HeadersInit | undefined, name: string): string {
  if (!headers) return '';
  if (headers instanceof Headers) return headers.get(name) || '';
  if (Array.isArray(headers)) {
    const found = headers.find(([k]) => k.toLowerCase() === name.toLowerCase());
    return found ? found[1] : '';
  }
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return String(v);
  }
  return '';
}

function makeMockWavBase64(byteLen = 64): string {
  const buf = Buffer.alloc(44 + byteLen, 0);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + byteLen, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(24000, 24);
  buf.writeUInt32LE(48000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(byteLen, 40);
  return buf.toString('base64');
}

const T0 = 1_700_000_000_000;

function makePoolState(): ApiKeyState {
  return {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      {
        id: 'k1',
        label: 'Key #1',
        key: 'AIzaSy1111111111111111111111',
        addedAt: '2026-01-01T00:00:00Z',
        status: 'ready',
      },
      {
        id: 'k2',
        label: 'Key #2',
        key: 'AIzaSy2222222222222222222222',
        addedAt: '2026-01-01T00:00:00Z',
        status: 'invalid',
        lastError: '403 Forbidden',
      },
      {
        id: 'k3',
        label: 'Key #3',
        key: 'AIzaSy3333333333333333333333',
        addedAt: '2026-01-01T00:00:00Z',
        status: 'ready',
      },
    ],
  };
}

test('executeWithKeyFailover marks 429 key in cooldown, skips invalid key, rotates to next ready key, and retries exact task', async () => {
  let state = makePoolState();
  const rotations: KeyRotationEvent[] = [];
  const calledKeyIds: string[] = [];

  const result = await executeWithKeyFailover(
    async (candidate) => {
      calledKeyIds.push(candidate.id);
      if (candidate.id === 'k1') {
        throw new StudioApiError({
          message: 'RESOURCE_EXHAUSTED',
          status: 429,
          isRateLimit: true,
          retryAfterSec: 120,
        });
      }
      return `ok-from-${candidate.id}`;
    },
    {
      getKeyState: () => state,
      now: () => T0,
      onRotateKey: (ev) => {
        rotations.push(ev);
        state = { ...state, activeKeyId: ev.toKeyId };
      },
      onMarkKeyStatus: (keyId, status, opts) => {
        state = updatePoolKeyStatus(state, keyId, status, opts);
      },
    }
  );

  assert.equal(result, 'ok-from-k3');
  assert.deepEqual(calledKeyIds, ['k1', 'k3']); // k2 (invalid) was skipped cleanly!
  assert.equal(rotations.length, 1);
  assert.equal(rotations[0].fromLabel, 'Key #1');
  assert.equal(rotations[0].toLabel, 'Key #3');
  assert.equal(rotations[0].reason, 'rate_limit');

  const k1 = state.keys.find((k) => k.id === 'k1');
  assert.equal(k1?.status, 'cooldown');
  assert.equal(k1?.cooldownUntil, T0 + 120_000);
  assert.equal(state.activeKeyId, 'k3');
});

test('executeWithKeyFailover applies conservative short cooldown when 429 has no retryDelay and handles 403 invalid key failover', async () => {
  let state = makePoolState();
  state.keys[1].status = 'ready'; // Make k2 ready initially so it hits 403 at runtime

  const result = await executeWithKeyFailover(
    async (candidate) => {
      if (candidate.id === 'k1') {
        throw new StudioApiError({
          message: 'Quota exceeded',
          status: 429,
          isRateLimit: true,
        });
      }
      if (candidate.id === 'k2') {
        throw new StudioApiError({
          message: 'API_KEY_INVALID',
          status: 403,
          isInvalidKey: true,
        });
      }
      return `recovered-${candidate.id}`;
    },
    {
      getKeyState: () => state,
      now: () => T0,
      onRotateKey: (ev) => {
        state = { ...state, activeKeyId: ev.toKeyId };
      },
      onMarkKeyStatus: (keyId, status, opts) => {
        state = updatePoolKeyStatus(state, keyId, status, opts);
      },
    }
  );

  assert.equal(result, 'recovered-k3');
  assert.equal(state.keys.find((k) => k.id === 'k1')?.cooldownUntil, T0 + RPM_COOLDOWN_SEC * 1000);
  assert.equal(state.keys.find((k) => k.id === 'k2')?.status, 'invalid');
});

test('executeWithKeyFailover stops safely without infinite loop when all keys are exhausted and reports earliest recovery', async () => {
  let state = makePoolState();
  let attempts = 0;

  await assert.rejects(
    async () => {
      await executeWithKeyFailover(
        async (candidate) => {
          attempts += 1;
          const waitSec = candidate.id === 'k3' ? 45 : 300;
          throw new StudioApiError({
            message: '429 RESOURCE_EXHAUSTED',
            status: 429,
            isRateLimit: true,
            retryAfterSec: waitSec,
          });
        },
        {
          getKeyState: () => state,
          now: () => T0,
          onRotateKey: (ev) => {
            state = { ...state, activeKeyId: ev.toKeyId };
          },
          onMarkKeyStatus: (keyId, status, opts) => {
            state = updatePoolKeyStatus(state, keyId, status, opts);
          },
        }
      );
    },
    (err: unknown) => {
      assert.ok(err instanceof StudioApiError);
      assert.equal(err.exhaustedPool, true);
      assert.equal(err.triedKeyCount, 3); // k1, k3, system (k2 invalid skipped!)
      assert.equal(err.earliestRecoveryMs, T0 + 45_000);
      assert.equal(attempts, 3);
      return true;
    }
  );
});

test('503 transient overload waits 2s, retries once on current model, emits live status, and keeps API key ready', async () => {
  let state = makePoolState();
  const sleepCalls: number[] = [];
  const statusEvents: TransientStatusEvent[] = [];
  const failoverEvents: ModelFailoverEvent[] = [];
  const rotations: KeyRotationEvent[] = [];
  const calls: Array<{ keyId: string; model?: string }> = [];

  const result = await executeWithKeyFailover(
    async (candidate, modelOverride) => {
      calls.push({ keyId: candidate.id, model: modelOverride });
      if (calls.length === 1) {
        throw new StudioApiError({
          message: 'UNAVAILABLE: high demand',
          status: 503,
          isTransientOverload: true,
          modelAttempted: modelOverride,
        });
      }
      return `ok-${modelOverride}`;
    },
    {
      getKeyState: () => state,
      now: () => T0,
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
      onRotateKey: (ev) => rotations.push(ev),
      onMarkKeyStatus: (keyId, status, opts) => {
        state = updatePoolKeyStatus(state, keyId, status, opts);
      },
      onTransientStatus: (ev) => statusEvents.push(ev),
      onModelFailover: (ev) => failoverEvents.push(ev),
    },
    { kind: 'analysis', initialModel: 'gemini-2.5-flash' }
  );

  assert.equal(result, 'ok-gemini-2.5-flash');
  assert.deepEqual(sleepCalls, [TRANSIENT_RETRY_DELAY_MS]);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].model, 'gemini-2.5-flash');
  assert.equal(calls[1].model, 'gemini-2.5-flash');
  assert.equal(statusEvents.length, 1);
  assert.equal(statusEvents[0].message, 'Model đang quá tải (503), đang thử lại...');
  assert.equal(failoverEvents.length, 0);
  assert.equal(rotations.length, 0);
  assert.equal(state.keys.find((k) => k.id === 'k1')?.status, 'ready');
});

test('503 persistent overload jumps from Model A to next same-kind Model B (analysis & TTS) with exact Toast and zero key penalty', async () => {
  let state = makePoolState();
  const failoverEvents: ModelFailoverEvent[] = [];
  const rotations: KeyRotationEvent[] = [];
  const sleepCalls: number[] = [];
  const seenModels: string[] = [];

  const analysisResult = await executeWithKeyFailover(
    async (_candidate, modelOverride) => {
      seenModels.push(modelOverride || '');
      if (modelOverride === 'gemini-2.5-flash') {
        throw new StudioApiError({
          message: '503 UNAVAILABLE',
          status: 503,
          isTransientOverload: true,
          modelAttempted: modelOverride,
        });
      }
      return `translated-by-${modelOverride}`;
    },
    {
      getKeyState: () => state,
      now: () => T0,
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
      onRotateKey: (ev) => rotations.push(ev),
      onMarkKeyStatus: (keyId, status, opts) => {
        state = updatePoolKeyStatus(state, keyId, status, opts);
      },
      onModelFailover: (ev) => failoverEvents.push(ev),
    },
    { kind: 'analysis', initialModel: 'gemini-2.5-flash' }
  );

  assert.equal(analysisResult, 'translated-by-gemini-3.8-flash');
  assert.deepEqual(seenModels, [
    'gemini-2.5-flash',
    'gemini-2.5-flash',
    'gemini-3.8-flash',
  ]);
  assert.deepEqual(sleepCalls, [2000]);
  assert.equal(failoverEvents.length, 1);
  assert.equal(
    failoverEvents[0].message,
    'Model gemini-2.5-flash đang quá tải (503) -> Đã tự chuyển sang gemini-3.8-flash và tiếp tục chạy'
  );
  assert.equal(rotations.length, 0);
  assert.equal(state.keys.find((k) => k.id === 'k1')?.status, 'ready');

  // Verify TTS failover strictly stays within TTS models
  const ttsFailovers: ModelFailoverEvent[] = [];
  const ttsSeen: string[] = [];
  const ttsResult = await executeWithKeyFailover(
    async (_candidate, modelOverride) => {
      ttsSeen.push(modelOverride || '');
      if (modelOverride === 'gemini-2.5-flash-preview-tts') {
        throw new StudioApiError({
          message: '503 UNAVAILABLE',
          status: 503,
          isTransientOverload: true,
          modelAttempted: modelOverride,
        });
      }
      return `tts-by-${modelOverride}`;
    },
    {
      getKeyState: () => state,
      now: () => T0,
      sleep: async () => {},
      onModelFailover: (ev) => ttsFailovers.push(ev),
    },
    { kind: 'tts', initialModel: 'auto', fallbackModel: 'gemini-2.5-flash-preview-tts' }
  );

  assert.equal(ttsResult, 'tts-by-gemini-3.8-flash-tts');
  assert.deepEqual(ttsSeen, [
    'gemini-2.5-flash-preview-tts',
    'gemini-2.5-flash-preview-tts',
    'gemini-3.8-flash-tts',
  ]);
  assert.equal(
    ttsFailovers[0].message,
    'Model gemini-2.5-flash-preview-tts đang quá tải (503) -> Đã tự chuyển sang gemini-3.8-flash-tts và tiếp tục chạy'
  );
});

test('500 and 504 transient errors trigger 2s retry and automatic next-model switch without penalizing API key', async () => {
  let state = makePoolState();
  const failovers: ModelFailoverEvent[] = [];
  const sleepCalls: number[] = [];

  const result = await executeWithKeyFailover(
    async (_candidate, modelOverride) => {
      if (modelOverride === 'gemini-3.8-flash') {
        throw new StudioApiError({
          message: '500 INTERNAL',
          status: 500,
          isTransientOverload: true,
          modelAttempted: modelOverride,
        });
      }
      if (modelOverride === 'gemini-3.5-flash-lite') {
        throw new StudioApiError({
          message: '504 DEADLINE_EXCEEDED',
          status: 504,
          isTransientOverload: true,
          modelAttempted: modelOverride,
        });
      }
      return `ok-${modelOverride}`;
    },
    {
      getKeyState: () => state,
      now: () => T0,
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
      onMarkKeyStatus: (keyId, status, opts) => {
        state = updatePoolKeyStatus(state, keyId, status, opts);
      },
      onModelFailover: (ev) => failovers.push(ev),
    },
    { kind: 'analysis', initialModel: 'auto' }
  );

  assert.equal(result, 'ok-gemini-2.5-flash-lite');
  assert.deepEqual(sleepCalls, [2000, 2000]);
  assert.equal(failovers.length, 2);
  // Default order: gemini-3.8-flash fails with 500 first, then gemini-3.5-flash-lite fails with 504
  assert.equal(failovers[0].status, 500);
  assert.equal(failovers[1].status, 504);
  assert.equal(state.keys.find((k) => k.id === 'k1')?.status, 'ready');
});

test('all models returning 503 halts safely with friendly Vietnamese message, triedModels, rawError, and untouched API key', async () => {
  let state = makePoolState();
  let attempts = 0;
  const rotations: KeyRotationEvent[] = [];

  await assert.rejects(
    async () => {
      await executeWithKeyFailover(
        async (_candidate, modelOverride) => {
          attempts += 1;
          throw new StudioApiError({
            message: 'UNAVAILABLE',
            status: 503,
            rawError: `[503 - ${modelOverride}] (translateVietnameseToKhmer) The model is overloaded due to high demand`,
            isTransientOverload: true,
            modelAttempted: modelOverride,
          });
        },
        {
          getKeyState: () => state,
          now: () => T0,
          sleep: async () => {},
          onRotateKey: (ev) => rotations.push(ev),
          onMarkKeyStatus: (keyId, status, opts) => {
            state = updatePoolKeyStatus(state, keyId, status, opts);
          },
        },
        { kind: 'analysis', initialModel: 'auto' }
      );
    },
    (err: unknown) => {
      assert.ok(err instanceof StudioApiError);
      assert.equal(err.status, 503);
      assert.equal(err.isTransientOverload, true);
      assert.equal(err.exhaustedModels, true);
      assert.equal(err.isRateLimit, false);
      assert.equal(err.isInvalidKey, false);
      assert.equal(err.message, buildAllModelsOverloadedMessage(503));
      assert.deepEqual(err.triedModels, [
        'gemini-3.8-flash',
        'gemini-3.5-flash-lite',
        'gemini-2.5-flash-lite',
      ]);
      assert.ok(err.rawError?.includes('503'));
      // 3 models x 2 tries each = 6 attempts (no infinite loop!)
      assert.equal(attempts, 6);
      return true;
    }
  );

  assert.equal(rotations.length, 0);
  assert.equal(state.keys.find((k) => k.id === 'k1')?.status, 'ready');
});

test('executeWithKeyFailover with loadBalance=round_robin distributes parallel TTS calls across ready keys while skipping invalid keys', async () => {
  resetRoundRobinKeyCursor();
  const state = makePoolState(); // k1: ready, k2: invalid, k3: ready, system: ready
  const chosenKeyIds: string[] = [];

  for (let i = 0; i < 6; i++) {
    const out = await executeWithKeyFailover(
      async (candidate) => {
        chosenKeyIds.push(candidate.id);
        return candidate.id;
      },
      {
        getKeyState: () => state,
        now: () => T0,
      },
      undefined,
      { loadBalance: 'round_robin' }
    );
    assert.ok(out);
  }

  // Should rotate across k1, k3, system (and never select invalid k2)
  assert.equal(chosenKeyIds.includes('k2'), false);
  assert.deepEqual(chosenKeyIds.slice(0, 3), ['k1', 'k3', 'system']);
  assert.deepEqual(chosenKeyIds.slice(3, 6), ['k1', 'k3', 'system']);
});

test('concurrent workers see sibling 429 cooldown updates before rotating keys', async () => {
  let state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    keys: [
      { id: 'k1', label: 'Key #1', key: 'AIzaSyTestKeyOne0000000001', addedAt: '2026-01-01T00:00:00Z', status: 'ready' },
      { id: 'k2', label: 'Key #2', key: 'AIzaSyTestKeyTwo0000000002', addedAt: '2026-01-01T00:00:00Z', status: 'ready' },
      { id: 'k3', label: 'Key #3', key: 'AIzaSyTestKeyThree00000003', addedAt: '2026-01-01T00:00:00Z', status: 'ready' },
    ],
    systemKeyMeta: { status: 'invalid' },
  };
  const triedOrder: string[] = [];

  const result = await executeWithKeyFailover(
    async (candidate) => {
      triedOrder.push(candidate.id);
      if (candidate.id === 'k1') {
        // Simulate a sibling parallel worker marking k2 as cooldown while k1 was in-flight
        state = updatePoolKeyStatus(state, 'k2', 'cooldown', {
          cooldownUntil: T0 + 60_000,
          lastError: '429 from sibling worker',
        });
        throw new StudioApiError({
          message: '429 RESOURCE_EXHAUSTED',
          status: 429,
          isRateLimit: true,
          retryAfterSec: 45,
        });
      }
      return `ok-via-${candidate.id}`;
    },
    {
      getKeyState: () => state,
      now: () => T0,
      onMarkKeyStatus: (keyId, status, opts) => {
        state = updatePoolKeyStatus(state, keyId, status, opts);
      },
    }
  );

  // Worker must skip k2 (marked cooldown by sibling) and jump straight to k3!
  assert.equal(result, 'ok-via-k3');
  assert.deepEqual(triedOrder, ['k1', 'k3']);
});

test('analyzeMediaFileUpload with personal key runs directly via browser @google/genai SDK (zero /api/* fetch) and falls back Pro -> Flash on 404', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetKeyLoadTracker();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = assertFetchNeverCalled();

  const modelsAttempted: string[] = [];
  const deletedFiles: string[] = [];

  let state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      {
        id: 'k1',
        label: 'Key cá nhân #1',
        key: 'AIzaSyDirectClientSdkKey1234',
        addedAt: '2026-01-01T00:00:00Z',
        status: 'ready',
      },
    ],
  };

  setServerHasSystemApiKey(false);
  registerApiKeyExecutionContext({
    getKeyState: () => state,
    now: () => T0,
    sleep: async () => {},
    onMarkKeyStatus: (keyId, status, opts) => {
      state = updatePoolKeyStatus(state, keyId, status, opts);
    },
    onRotateKey: (ev) => {
      state = { ...state, activeKeyId: ev.toKeyId };
    },
  });

  setClientGeminiFactoryForTesting(((apiKey: string) => {
    assert.equal(apiKey, 'AIzaSyDirectClientSdkKey1234');
    return {
      models: {
        list: async () =>
          createAsyncIterable([
            { name: 'models/gemini-2.5-pro', supportedActions: ['generateContent'] },
            { name: 'models/gemini-2.5-flash', supportedActions: ['generateContent'] },
          ]),
        generateContent: async (args: { model: string }) => {
          modelsAttempted.push(args.model);
          if (args.model === 'gemini-3.8-flash') {
            const err = new Error('models/gemini-3.8-flash is not found for API version') as Error & {
              status: number;
            };
            err.status = 404;
            throw err;
          }
          return {
            candidates: [
              {
                finishReason: 'STOP',
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        detectedMode: 'single',
                        speakerCount: 1,
                        speakersSummary: 'Nam 25–35 tuổi',
                        title: 'Video test direct SDK',
                        detectedLanguage: 'Tiếng Việt',
                        contextSummary: 'Thân thiện',
                        characters: [
                          {
                            id: 'spk_1',
                            name: 'Người nói 1',
                            gender: 'male',
                            ageGroup: 'young',
                            voiceId: 'Fenrir',
                          },
                        ],
                        segments: [
                          {
                            speakerId: 'spk_1',
                            startTime: '00:00.0',
                            endTime: '00:03.0',
                            khmerText: 'សួស្តីបងប្អូន!',
                            vietnameseText: 'Xin chào mọi người!',
                            emotion: 'Vui vẻ',
                            actingNote: 'Tươi sáng',
                          },
                        ],
                      }),
                    },
                  ],
                },
              },
            ],
          };
        },
      },
      files: {
        upload: async () => ({
          name: 'files/mock-1',
          uri: 'https://generativelanguage.googleapis.com/v1beta/files/mock-1',
          mimeType: 'audio/wav',
          state: 'ACTIVE',
        }),
        get: async () => ({
          name: 'files/mock-1',
          uri: 'https://generativelanguage.googleapis.com/v1beta/files/mock-1',
          mimeType: 'audio/wav',
          state: 'ACTIVE',
        }),
        delete: async (p: { name: string }) => {
          deletedFiles.push(p.name);
          return {};
        },
      },
    };
  }) as unknown as ClientGeminiFactory);

  try {
    const fakeBlob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/wav' });
    const res = await analyzeMediaFileUpload({
      blob: fakeBlob,
      mimeType: 'audio/wav',
      fileName: 'clip.wav',
      context: 'daily_family',
      analysisModel: 'auto',
      purpose: 'translate_khmer',
    });

    assert.equal(res.modelUsed, 'gemini-3.5-flash-lite');
    assert.equal(res.autoFallbackUsed, true);
    assert.equal(res.segments?.length, 1);
    assert.deepEqual(modelsAttempted, ['gemini-3.8-flash', 'gemini-3.5-flash-lite']);
    assert.ok(deletedFiles.length >= 1);
  } finally {
    setClientGeminiFactoryForTesting(null);
    globalThis.fetch = originalFetch;
  }
});

test('analyzeMediaInline with personal key runs directly via browser @google/genai SDK on smart_auto (gemini-2.5-flash, zero /api/* fetch)', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetKeyLoadTracker();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = assertFetchNeverCalled();

  const capturedModels: string[] = [];

  const state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      {
        id: 'k1',
        label: 'Key Inline',
        key: 'AIzaSyInlineDirectKey000001',
        addedAt: '2026-01-01T00:00:00Z',
        status: 'ready',
      },
    ],
  };

  setServerHasSystemApiKey(false);
  registerApiKeyExecutionContext({
    getKeyState: () => state,
    now: () => T0,
    sleep: async () => {},
  });

  setClientGeminiFactoryForTesting((() => ({
    models: {
      list: async () =>
        createAsyncIterable([
          { name: 'models/gemini-2.5-pro', supportedActions: ['generateContent'] },
          { name: 'models/gemini-2.5-flash', supportedActions: ['generateContent'] },
        ]),
      generateContent: async (args: { model: string }) => {
        capturedModels.push(args.model);
        return {
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      detectedMode: 'single',
                      speakerCount: 1,
                      speakersSummary: 'Nữ trẻ',
                      title: 'Inline Direct SDK Test',
                      detectedLanguage: 'Tiếng Việt',
                      contextSummary: 'Thân thiện',
                      characters: [
                        { id: 'spk_1', name: 'MC', gender: 'female', ageGroup: 'young', voiceId: 'Zephyr' },
                      ],
                      segments: [
                        {
                          speakerId: 'spk_1',
                          startTime: '00:00.0',
                          endTime: '00:02.0',
                          khmerText: 'សួស្តីចាស៎!',
                          vietnameseText: 'Xin chào ạ!',
                          emotion: 'Vui vẻ',
                          actingNote: 'Tươi sáng',
                        },
                      ],
                    }),
                  },
                ],
              },
            },
          ],
        };
      },
    },
    files: { upload: async () => ({}), get: async () => ({}), delete: async () => ({}) },
  })) as unknown as ClientGeminiFactory);

  try {
    const smallBase64 = Buffer.from('RIFF0000WAVEfmt data1234567890').toString('base64');
    const res = await analyzeMediaInline({
      mediaBase64: smallBase64,
      mimeType: 'audio/wav',
      context: 'daily_family',
      analysisModel: 'auto',
      purpose: 'analyze_short_combined',
    });

    assert.equal(res.modelUsed, 'gemini-3.8-flash');
    assert.equal(res.segments?.length, 1);
    assert.equal(res.segments?.[0].khmerText, 'សួស្តីចាស៎!');
    assert.deepEqual(capturedModels, ['gemini-3.8-flash']);
  } finally {
    setClientGeminiFactoryForTesting(null);
    globalThis.fetch = originalFetch;
  }
});

test('missing personal API key throws clear 401 StudioApiError without calling fetch', async () => {
  clearAllKeyModelQuotas();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = assertFetchNeverCalled();

  const emptyState: ApiKeyState = {
    activeKeyId: 'system',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [],
  };

  setServerHasSystemApiKey(false);
  registerApiKeyExecutionContext({
    getKeyState: () => emptyState,
    now: () => T0,
  });

  try {
    await assert.rejects(
      async () => {
        await synthesizeSingleLineTts({
          text: 'សួស្តី',
          voiceName: 'Kore',
          ttsModel: 'auto',
        });
      },
      (err: unknown) => {
        assert.ok(err instanceof StudioApiError);
        assert.equal(err.status, 401);
        assert.equal(err.isInvalidKey, true);
        assert.ok(err.message.includes('Kho API Key'));
        return true;
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('synthesizeSingleLineTts rotates API Key on empty audio via direct client SDK (zero /api/* fetch) and recovers via pinned backup gemini-3.8-flash-tts', async () => {
  clearAllKeyModelQuotas();
  resetKeyLoadTracker();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = assertFetchNeverCalled();

  const attempts: Array<{ apiKey: string; model: string }> = [];
  const rotatedEvents: string[] = [];

  const state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      {
        id: 'k1',
        label: 'Key #1',
        key: 'AIzaSyTtsTier3KeyOne000000001',
        addedAt: '2026-01-01T00:00:00Z',
        status: 'ready',
      },
      {
        id: 'k2',
        label: 'Key #2',
        key: 'AIzaSyTtsTier3KeyTwo000000002',
        addedAt: '2026-01-01T00:00:01Z',
        status: 'ready',
      },
    ],
  };

  setServerHasSystemApiKey(false);
  registerApiKeyExecutionContext({
    getKeyState: () => state,
    onRotateKey: (ev) => rotatedEvents.push(`${ev.fromKeyId}->${ev.toKeyId}:${ev.reason}`),
    now: () => T0,
    sleep: async () => {},
  });

  setClientGeminiFactoryForTesting(((apiKey: string) => ({
    models: {
      list: async () => createAsyncIterable([]),
      generateContent: async (args: { model: string }) => {
        attempts.push({ apiKey, model: args.model });
        if (args.model === 'gemini-2.5-flash-preview-tts') {
          return {
            candidates: [{ finishReason: 'OTHER', content: { parts: [] } }],
          };
        }
        return {
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [
                  {
                    inlineData: {
                      mimeType: 'audio/wav',
                      data: makeMockWavBase64(64),
                    },
                  },
                ],
              },
            },
          ],
        };
      },
    },
    files: { upload: async () => ({}), get: async () => ({}), delete: async () => ({}) },
  })) as unknown as ClientGeminiFactory);

  try {
    const out = await synthesizeSingleLineTts({
      text: 'អរគុណច្រើនណាស់បងប្អូនទាំងអស់គ្នា',
      voiceName: 'Kore',
      ttsModel: 'gemini-2.5-flash-preview-tts',
    });

    assert.equal(out.modelUsed, 'gemini-3.8-flash-tts');
    assert.equal(out.mimeType, 'audio/wav');
    // Direct client SDK runs Tier 1 (styled) -> Tier 2 (plain text) rescue on k1 before rotating to k2, then recovers on pinned backup gemini-3.8-flash-tts
    const uniqueKeyModelSequence = attempts.filter(
      (item, idx) =>
        idx === 0 ||
        attempts[idx - 1].apiKey !== item.apiKey ||
        attempts[idx - 1].model !== item.model
    );
    assert.deepEqual(uniqueKeyModelSequence, [
      { apiKey: 'AIzaSyTtsTier3KeyOne000000001', model: 'gemini-2.5-flash-preview-tts' },
      { apiKey: 'AIzaSyTtsTier3KeyTwo000000002', model: 'gemini-2.5-flash-preview-tts' },
      { apiKey: 'AIzaSyTtsTier3KeyOne000000001', model: 'gemini-3.8-flash-tts' },
    ]);
    assert.deepEqual(rotatedEvents, ['k1->k2:tts_fallback', 'k2->k1:tts_fallback']);
  } finally {
    setClientGeminiFactoryForTesting(null);
    globalThis.fetch = originalFetch;
  }
});

test('executeWithKeyFailover rotates to next ready API key when 503 overload exhausts TTS model queue without marking old key invalid', async () => {
  const markedStatuses: Array<{ keyId: string; status: string }> = [];
  const rotatedReasons: string[] = [];
  const state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      {
        id: 'k1',
        label: 'Key #1',
        key: 'AIzaSyOverloadKeyOne000000001',
        addedAt: '2026-01-01T00:00:00Z',
        status: 'ready',
      },
      {
        id: 'k2',
        label: 'Key #2',
        key: 'AIzaSyOverloadKeyTwo000000002',
        addedAt: '2026-01-01T00:00:01Z',
        status: 'ready',
      },
    ],
  };

  const out = await executeWithKeyFailover(
    async (candidate, model) => {
      if (candidate.id === 'k1') {
        throw new StudioApiError({
          message: 'Service Unavailable',
          status: 503,
          isTransientOverload: true,
          modelAttempted: model,
        });
      }
      return { ok: true, keyId: candidate.id, model };
    },
    {
      getKeyState: () => state,
      onMarkKeyStatus: (keyId, status) => markedStatuses.push({ keyId, status }),
      onRotateKey: (ev) => rotatedReasons.push(`${ev.fromKeyId}->${ev.toKeyId}:${ev.reason}`),
      now: () => T0,
      sleep: async () => {},
    },
    { kind: 'tts', initialModel: 'gemini-2.5-flash-preview-tts' }
  );

  assert.equal(out.keyId, 'k2');
  assert.deepEqual(rotatedReasons, ['k1->k2:overload']);
  assert.equal(
    markedStatuses.some((m) => m.keyId === 'k1' && (m.status === 'invalid' || m.status === 'cooldown')),
    false
  );
});

// =============================================================================
// Pro-First Outer-Tier / Inner-Key & Smart Auto Orchestrator Tests (Hybrid Client SDK + System Fallback)
// =============================================================================

test('executeWithProPriorityAcrossKeys exhausts Tier 1 across ALL Keys before switching to Tier 2 without fake 503 failover, keeping Key #1 Tier 2 Ready', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetKeyLoadTracker();
  setServerHasSystemApiKey(false);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = assertFetchNeverCalled();

  const callTrace: string[] = [];
  const activeEvents: ActiveExecutionEvent[] = [];
  const downgrades: TierDowngradeEvent[] = [];
  const failovers: ModelFailoverEvent[] = [];
  const rotations: KeyRotationEvent[] = [];

  const state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      { id: 'k1', label: 'Key #1', key: 'AIzaSyProFirstKeyOne00000001', addedAt: '2026-01-01', status: 'ready' },
      { id: 'k2', label: 'Key #2', key: 'AIzaSyProFirstKeyTwo00000002', addedAt: '2026-01-02', status: 'ready' },
    ],
  };

  try {
    const result = await executeWithProPriorityAcrossKeys(
      async (candidate, model) => {
        callTrace.push(`${candidate.id}::${model}`);
        if (model === 'gemini-2.5-pro') {
          throw new StudioApiError({
            message: 'RESOURCE_EXHAUSTED RPM',
            status: 429,
            isRateLimit: true,
            modelAttempted: model,
          });
        }
        return { keyId: candidate.id, modelUsed: model };
      },
      { kind: 'analysis', purpose: 'translate_khmer', preferredModel: 'gemini-2.5-pro' },
      {
        getKeyState: () => state,
        onActiveExecution: (ev) => activeEvents.push(ev),
        onTierDowngrade: (ev) => downgrades.push(ev),
        onModelFailover: (ev) => failovers.push(ev),
        onRotateKey: (ev) => rotations.push(ev),
        now: () => T0,
        sleep: async () => {},
      }
    );

    assert.deepEqual(callTrace, [
      'k1::gemini-2.5-pro',
      'k2::gemini-2.5-pro',
      'k1::gemini-3.8-flash',
    ]);
    assert.equal(result.keyId, 'k1');
    assert.equal(result.modelUsed, 'gemini-3.8-flash');
    assert.equal(rotations.length, 1);
    assert.equal(rotations[0].fromKeyId, 'k1');
    assert.equal(rotations[0].toKeyId, 'k2');
    assert.equal(rotations[0].model, 'gemini-2.5-pro');
    assert.equal(downgrades.length, 1);
    assert.equal(downgrades[0].fromTier, 'pro');
    assert.equal(downgrades[0].toTier, 'flash');
    // Must NEVER emit fake status: 503 failover toast on silent tier switch
    assert.equal(failovers.length, 0);
    assert.equal(activeEvents[activeEvents.length - 1].model, 'gemini-3.8-flash');
    assert.equal(isKeyModelAvailable('k1', 'gemini-2.5-pro', T0 + 1000), false);
    assert.equal(isKeyModelAvailable('k1', 'gemini-3.8-flash', T0 + 1000), true);
  } finally {
    setClientGeminiFactoryForTesting(null);
    globalThis.fetch = originalFetch;
  }
});

test('executeWithProPriorityAcrossKeys immediately skips HTTP 400 PROXY_GENERATION_DISABLED across ALL keys and jumps straight to pinned backup model', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetKeyLoadTracker();
  setServerHasSystemApiKey(false);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = assertFetchNeverCalled();

  const callTrace: string[] = [];
  const state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      { id: 'k1', label: 'Key #1', key: 'AIzaSyProxyDisKeyOne00000001', addedAt: '2026-01-01', status: 'ready' },
      { id: 'k2', label: 'Key #2', key: 'AIzaSyProxyDisKeyTwo00000002', addedAt: '2026-01-02', status: 'ready' },
      { id: 'k3', label: 'Key #3', key: 'AIzaSyProxyDisKeyThree000003', addedAt: '2026-01-03', status: 'ready' },
    ],
  };

  try {
    const result = await executeWithProPriorityAcrossKeys(
      async (candidate, model) => {
        callTrace.push(`${candidate.id}::${model}`);
        if (model === 'gemini-3.8-flash') {
          throw new StudioApiError({
            message: 'PROXY_GENERATION_DISABLED: generateContent is not supported',
            rawErrorMessage: 'PROXY_GENERATION_DISABLED: generateContent is not supported',
            rawError: 'PROXY_GENERATION_DISABLED: generateContent is not supported',
            status: 400,
            modelAttempted: model,
          });
        }
        return { keyId: candidate.id, modelUsed: model };
      },
      { kind: 'analysis', purpose: 'translate_khmer', preferredModel: 'auto' },
      {
        getKeyState: () => state,
        now: () => T0,
        sleep: async () => {},
      }
    );

    // Must NOT waste calls on k2/k3 for the unsupported model — jumps immediately to gemini-3.5-flash-lite on k1!
    assert.deepEqual(callTrace, ['k1::gemini-3.8-flash', 'k1::gemini-3.5-flash-lite']);
    assert.equal(result.keyId, 'k1');
    assert.equal(result.modelUsed, 'gemini-3.5-flash-lite');
    // Marked unavailable on ALL keys in the pool
    assert.equal(isKeyModelAvailable('k1', 'gemini-3.8-flash', T0 + 1000), false);
    assert.equal(isKeyModelAvailable('k2', 'gemini-3.8-flash', T0 + 1000), false);
    assert.equal(isKeyModelAvailable('k3', 'gemini-3.8-flash', T0 + 1000), false);
    assert.equal(isKeyModelAvailable('k1', 'gemini-3.5-flash-lite', T0 + 1000), true);
  } finally {
    setClientGeminiFactoryForTesting(null);
    globalThis.fetch = originalFetch;
  }
});

test('analyzeMediaInline filters out gemini-4-hydrogen / internal codenames from models.list() and routes straight to gemini-3.0-flash', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetKeyLoadTracker();
  setServerHasSystemApiKey(false);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = assertFetchNeverCalled();

  const attemptedModels: string[] = [];
  const state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      { id: 'k1', label: 'Key #1', key: 'AIzaSyHydrogenFilterKey00001', addedAt: '2026-01-01', status: 'ready' },
    ],
  };

  registerApiKeyExecutionContext({
    getKeyState: () => state,
    now: () => T0,
    sleep: async () => {},
  });

  setClientGeminiFactoryForTesting((() => ({
    models: {
      list: async () =>
        createAsyncIterable([
          { name: 'models/gemini-4-hydrogen', supportedActions: ['generateContent'] },
          { name: 'models/gemini-4-neon', supportedActions: ['generateContent'] },
          { name: 'models/gemini-3.0-flash', supportedActions: ['generateContent'] },
          { name: 'models/gemini-2.5-flash', supportedActions: ['generateContent'] },
        ]),
      generateContent: async (args: { model: string }) => {
        attemptedModels.push(args.model);
        return {
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      detectedMode: 'single',
                      speakerCount: 1,
                      title: 'Hydrogen Blocked OK',
                      characters: [
                        { id: 'spk_1', name: 'MC', gender: 'female', ageGroup: 'young', voiceId: 'Kore' },
                      ],
                      segments: [
                        {
                          speakerId: 'spk_1',
                          startTime: '00:00.0',
                          endTime: '00:02.0',
                          khmerText: 'សួស្តី!',
                          vietnameseText: 'Xin chào!',
                        },
                      ],
                    }),
                  },
                ],
              },
            },
          ],
        };
      },
    },
    files: { upload: async () => ({}), get: async () => ({}), delete: async () => ({}) },
  })) as unknown as ClientGeminiFactory);

  try {
    const res = await analyzeMediaInline({
      mediaBase64: Buffer.from('RIFF0000WAVEfmt data1234').toString('base64'),
      mimeType: 'audio/wav',
      context: 'daily_family',
      purpose: 'analyze_short_combined',
    });

    assert.equal(res.modelUsed, 'gemini-3.8-flash');
    assert.deepEqual(attemptedModels, ['gemini-3.8-flash']);
    assert.equal(attemptedModels.includes('gemini-4-hydrogen'), false);
  } finally {
    setClientGeminiFactoryForTesting(null);
    globalThis.fetch = originalFetch;
  }
});

test('404 and model-scoped 403 mark ONLY key1::model unavailable without invalidating Key #1 globally and immediately rotate to Key #2', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetKeyLoadTracker();
  setServerHasSystemApiKey(false);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = assertFetchNeverCalled();

  const markedStatuses: Array<{ keyId: string; status: string }> = [];
  const callTrace: string[] = [];

  const state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      { id: 'k1', label: 'Key #1', key: 'AIzaSyPro404KeyOne0000000001', addedAt: '2026-01-01', status: 'ready' },
      { id: 'k2', label: 'Key #2', key: 'AIzaSyPro404KeyTwo0000000002', addedAt: '2026-01-02', status: 'ready' },
    ],
  };

  try {
    const out = await executeWithProPriorityAcrossKeys(
      async (candidate, model) => {
        callTrace.push(`${candidate.id}::${model}`);
        if (candidate.id === 'k1' && model === 'gemini-3.8-flash') {
          throw new StudioApiError({
            message: 'API Key chưa có quyền truy cập model gemini-3.8-flash (403).',
            status: 403,
            isInvalidKey: false,
            modelAttempted: model,
          });
        }
        return { keyId: candidate.id, model };
      },
      { kind: 'analysis', purpose: 'translate_khmer', preferredModel: 'auto' },
      {
        getKeyState: () => state,
        onMarkKeyStatus: (keyId, status) => markedStatuses.push({ keyId, status }),
        now: () => T0,
      }
    );

    assert.deepEqual(callTrace, ['k1::gemini-3.8-flash', 'k2::gemini-3.8-flash']);
    assert.equal(out.keyId, 'k2');
    assert.equal(out.model, 'gemini-3.8-flash');
    assert.equal(markedStatuses.some((m) => m.keyId === 'k1' && m.status === 'invalid'), false);
    assert.equal(isKeyModelAvailable('k1', 'gemini-3.8-flash', T0 + 1000), false);
    assert.equal(isKeyModelAvailable('k1', 'gemini-3.5-flash-lite', T0 + 1000), true);
  } finally {
    setClientGeminiFactoryForTesting(null);
    globalThis.fetch = originalFetch;
  }
});

test('pinned 2-model startup skips models.list() completely on normal execution and key rotation (0 proactive discovery calls)', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetKeyLoadTracker();
  setServerHasSystemApiKey(false);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = assertFetchNeverCalled();

  const listCalls: string[] = [];
  const callTrace: string[] = [];

  setClientGeminiFactoryForTesting(
    makeMockModelListFactory(
      {
        AIzaSyLazyKeyOne000000000001: ['gemini-3.1-pro-preview', 'gemini-3.0-flash'],
        AIzaSyLazyKeyTwo000000000002: ['gemini-3.0-flash'],
        AIzaSyLazyKeyThree0000000003: ['gemini-3.1-pro-preview', 'gemini-3.0-flash'],
      },
      [],
      (apiKey) => listCalls.push(apiKey)
    )
  );

  const state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      { id: 'k1', label: 'Key #1', key: 'AIzaSyLazyKeyOne000000000001', addedAt: '2026-01-01', status: 'ready' },
      { id: 'k2', label: 'Key #2', key: 'AIzaSyLazyKeyTwo000000000002', addedAt: '2026-01-02', status: 'ready' },
      { id: 'k3', label: 'Key #3', key: 'AIzaSyLazyKeyThree0000000003', addedAt: '2026-01-03', status: 'ready' },
    ],
  };

  try {
    // 1) Normal execution runs pinned gemini-3.8-flash immediately with ZERO models.list() calls
    const quickOk = await executeWithProPriorityAcrossKeys(
      async (candidate, model) => ({ keyId: candidate.id, model }),
      { kind: 'analysis', purpose: 'translate_khmer', preferredModel: 'auto' },
      { getKeyState: () => state, now: () => T0 }
    );
    assert.equal(quickOk.keyId, 'k1');
    assert.equal(quickOk.model, 'gemini-3.8-flash');
    assert.deepEqual(listCalls, []);

    // 2) Rotation across k1 (429) -> k2 (404) -> k3 (OK) still makes ZERO models.list() calls!
    const rotated = await executeWithProPriorityAcrossKeys(
      async (candidate, model) => {
        callTrace.push(`${candidate.id}::${model}`);
        if (candidate.id === 'k1' && model === 'gemini-3.8-flash') {
          throw new StudioApiError({
            message: '429 RPM',
            status: 429,
            isRateLimit: true,
            modelAttempted: model,
          });
        }
        if (candidate.id === 'k2' && model === 'gemini-3.8-flash') {
          throw new StudioApiError({
            message: 'models/gemini-3.8-flash is not found for API version v1beta',
            status: 404,
            modelAttempted: model,
          });
        }
        return { keyId: candidate.id, model };
      },
      { kind: 'analysis', purpose: 'translate_khmer', preferredModel: 'auto' },
      { getKeyState: () => state, now: () => T0, sleep: async () => {} }
    );
    assert.equal(rotated.keyId, 'k3');
    assert.equal(rotated.model, 'gemini-3.8-flash');
    assert.deepEqual(listCalls, []);
    assert.deepEqual(callTrace, [
      'k1::gemini-3.8-flash',
      'k2::gemini-3.8-flash',
      'k3::gemini-3.8-flash',
    ]);
  } finally {
    setClientGeminiFactoryForTesting(null);
    globalThis.fetch = originalFetch;
  }
});

test('least-busy key leasing routes parallel round_robin requests to idle keys ahead of busy in-flight keys', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetKeyLoadTracker();
  resetRoundRobinKeyCursor();
  setServerHasSystemApiKey(false);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = assertFetchNeverCalled();
  setClientGeminiFactoryForTesting(makeMockModelListFactory([]));

  const state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      { id: 'k1', label: 'Key #1', key: 'AIzaSyBusyKeyOne000000000001', addedAt: '2026-01-01', status: 'ready' },
      { id: 'k2', label: 'Key #2', key: 'AIzaSyBusyKeyTwo000000000002', addedAt: '2026-01-02', status: 'ready' },
      { id: 'k3', label: 'Key #3', key: 'AIzaSyBusyKeyThree0000000003', addedAt: '2026-01-03', status: 'ready' },
    ],
  };

  // Hold active leases on k1 (2 in-flight) and k2 (1 in-flight), leaving k3 completely idle (0 in-flight)
  acquireKeyLease('k1', T0);
  acquireKeyLease('k1', T0);
  acquireKeyLease('k2', T0);

  try {
    const picked = await executeWithProPriorityAcrossKeys(
      async (candidate) => candidate.id,
      { kind: 'tts', purpose: 'tts_short', preferredModel: 'gemini-2.5-flash-preview-tts' },
      { getKeyState: () => state, now: () => T0 },
      { loadBalance: 'round_robin' }
    );
    assert.equal(picked, 'k3');
  } finally {
    releaseKeyLease('k1');
    releaseKeyLease('k1');
    releaseKeyLease('k2');
    resetKeyLoadTracker();
    setClientGeminiFactoryForTesting(null);
    globalThis.fetch = originalFetch;
  }
});

test('analyzeMediaFileUpload re-uploads file with Key #2 via direct client SDK when Key #1 hits 429 on Pro (avoiding fileUri 403 mismatch)', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetKeyLoadTracker();
  setServerHasSystemApiKey(false);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = assertFetchNeverCalled();

  const uploadCalls: Array<{ keyTag: string; model: string }> = [];

  const state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      { id: 'k1', label: 'Key #1', key: 'AIzaSyFileApiKeyOne000000001', addedAt: '2026-01-01', status: 'ready' },
      { id: 'k2', label: 'Key #2', key: 'AIzaSyFileApiKeyTwo000000002', addedAt: '2026-01-02', status: 'ready' },
    ],
  };

  registerApiKeyExecutionContext({
    getKeyState: () => state,
    now: () => T0,
    sleep: async () => {},
  });

  setClientGeminiFactoryForTesting(((apiKey: string) => {
    const keyTag = apiKey.endsWith('1') ? 'k1' : 'k2';
    return {
      models: {
        list: async () =>
          createAsyncIterable([
            { name: 'models/gemini-3.1-pro-preview', supportedActions: ['generateContent'] },
            { name: 'models/gemini-3.0-flash', supportedActions: ['generateContent'] },
          ]),
        generateContent: async (args: { model: string }) => {
          uploadCalls.push({ keyTag, model: args.model });
          if (keyTag === 'k1') {
            const err = new Error('RESOURCE_EXHAUSTED quota exceeded') as Error & { status: number };
            err.status = 429;
            throw err;
          }
          return {
            candidates: [
              {
                finishReason: 'STOP',
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        detectedMode: 'single',
                        speakerCount: 1,
                        speakersSummary: 'Nữ 24 tuổi',
                        title: 'Re-upload Pro Success',
                        detectedLanguage: 'Tiếng Việt',
                        contextSummary: 'Tự nhiên',
                        characters: [
                          { id: 'spk_1', name: 'Người nói 1', gender: 'female', ageGroup: 'young', voiceId: 'Zephyr' },
                        ],
                        segments: [
                          {
                            speakerId: 'spk_1',
                            startTime: '00:00.0',
                            endTime: '00:02.5',
                            khmerText: 'សួស្តីចាស៎!',
                            vietnameseText: 'Xin chào ạ!',
                            emotion: 'Vui vẻ',
                            actingNote: 'Tươi sáng',
                          },
                        ],
                      }),
                    },
                  ],
                },
              },
            ],
          };
        },
      },
      files: {
        upload: async () => ({
          name: `files/${keyTag}-sample`,
          uri: `https://generativelanguage.googleapis.com/v1beta/files/${keyTag}-sample`,
          mimeType: 'audio/wav',
          state: 'ACTIVE',
        }),
        get: async () => ({
          name: `files/${keyTag}-sample`,
          uri: `https://generativelanguage.googleapis.com/v1beta/files/${keyTag}-sample`,
          mimeType: 'audio/wav',
          state: 'ACTIVE',
        }),
        delete: async () => ({}),
      },
    };
  }) as unknown as ClientGeminiFactory);

  try {
    const blob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/wav' });
    const res = await analyzeMediaFileUpload({
      blob,
      mimeType: 'audio/wav',
      fileName: 'sample.wav',
      context: 'daily_family',
      analysisModel: 'auto',
      purpose: 'translate_khmer',
    });

    assert.equal(res.modelUsed, 'gemini-3.8-flash');
    assert.deepEqual(uploadCalls, [
      { keyTag: 'k1', model: 'gemini-3.8-flash' },
      { keyTag: 'k2', model: 'gemini-3.8-flash' },
    ]);
  } finally {
    setClientGeminiFactoryForTesting(null);
    globalThis.fetch = originalFetch;
  }
});

test('synthesizeSingleLineTts with auto exhausts gemini-3.8-flash-tts across ALL Keys before dropping to gemini-3.8-flash-lite-tts (direct client SDK)', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetKeyLoadTracker();
  setServerHasSystemApiKey(false);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = assertFetchNeverCalled();

  const trace: string[] = [];
  const state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      { id: 'k1', label: 'Key #1', key: 'AIzaSyTtsProKeyOne0000000001', addedAt: '2026-01-01', status: 'ready' },
      { id: 'k2', label: 'Key #2', key: 'AIzaSyTtsProKeyTwo0000000002', addedAt: '2026-01-02', status: 'ready' },
    ],
  };

  registerApiKeyExecutionContext({
    getKeyState: () => state,
    now: () => T0,
    sleep: async () => {},
  });

  setClientGeminiFactoryForTesting(((apiKey: string) => {
    const tag = apiKey.endsWith('1') ? 'k1' : 'k2';
    return {
      models: {
        list: async () => createAsyncIterable([]),
        generateContent: async (args: { model: string }) => {
          trace.push(`${tag}::${args.model}`);
          if (args.model === 'gemini-3.8-flash-tts') {
            const err = new Error('RESOURCE_EXHAUSTED') as Error & { status: number };
            err.status = 429;
            throw err;
          }
          return {
            candidates: [
              {
                finishReason: 'STOP',
                content: {
                  parts: [{ inlineData: { mimeType: 'audio/wav', data: makeMockWavBase64(64) } }],
                },
              },
            ],
          };
        },
      },
      files: { upload: async () => ({}), get: async () => ({}), delete: async () => ({}) },
    };
  }) as unknown as ClientGeminiFactory);

  try {
    const out = await synthesizeSingleLineTts({
      text: 'សួស្តីបងប្អូនទាំងអស់គ្នាថ្ងៃនេះយើងទៅផ្សារ',
      voiceName: 'Zephyr',
      ttsModel: 'auto',
    });

    assert.deepEqual(trace, [
      'k1::gemini-3.8-flash-tts',
      'k2::gemini-3.8-flash-tts',
      'k1::gemini-3.8-flash-lite-tts',
    ]);
    assert.equal(out.modelUsed, 'gemini-3.8-flash-lite-tts');
  } finally {
    setClientGeminiFactoryForTesting(null);
    globalThis.fetch = originalFetch;
  }
});

test('smart_auto routes transcribe -> Flash, translate -> Pro, and short <=4 word TTS straight to Flash TTS via direct client SDK (zero /api/* fetch)', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetKeyLoadTracker();
  setServerHasSystemApiKey(false);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = assertFetchNeverCalled();

  const recorded: Array<{ mode: string; model: string }> = [];

  const state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      { id: 'k1', label: 'Key Smart', key: 'AIzaSySmartAutoKey000000001', addedAt: '2026-01-01', status: 'ready' },
    ],
  };

  registerApiKeyExecutionContext({
    getKeyState: () => state,
    now: () => T0,
    sleep: async () => {},
  });

  setClientGeminiFactoryForTesting(((_apiKey: string, mode: 'text' | 'tts') => ({
    models: {
      list: async () =>
        createAsyncIterable([
          { name: 'models/gemini-2.5-pro', supportedActions: ['generateContent'] },
          { name: 'models/gemini-2.5-flash', supportedActions: ['generateContent'] },
        ]),
      generateContent: async (args: { model: string; contents?: unknown }) => {
        recorded.push({ mode, model: args.model });
        if (mode === 'tts') {
          return {
            candidates: [
              {
                finishReason: 'STOP',
                content: {
                  parts: [{ inlineData: { mimeType: 'audio/wav', data: makeMockWavBase64(64) } }],
                },
              },
            ],
          };
        }
        const isFirstTranscribeCall = recorded.filter((r) => r.mode === 'text').length === 1;
        if (isFirstTranscribeCall) {
          return {
            candidates: [
              {
                finishReason: 'STOP',
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        detectedMode: 'single',
                        speakerCount: 1,
                        speakersSummary: 'Nữ trẻ',
                        detectedLanguage: 'Tiếng Việt',
                        characters: [
                          { id: 'spk_1', name: 'MC', gender: 'female', ageGroup: 'young', voiceId: 'Zephyr' },
                        ],
                        segments: [
                          {
                            speakerId: 'spk_1',
                            startTime: '00:00.0',
                            endTime: '00:03.0',
                            sourceText: 'Xin chào cả nhà hôm nay mình đi chợ nhé!',
                          },
                        ],
                      }),
                    },
                  ],
                },
              },
            ],
          };
        }
        return {
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      detectedMode: 'single',
                      speakerCount: 1,
                      speakersSummary: 'Nữ trẻ',
                      title: 'Đi chợ cùng cả nhà',
                      detectedLanguage: 'Tiếng Việt',
                      contextSummary: 'Vui vẻ',
                      characters: [
                        { id: 'spk_1', name: 'MC', gender: 'female', ageGroup: 'young', voiceId: 'Zephyr' },
                      ],
                      segments: [
                        {
                          speakerId: 'spk_1',
                          startTime: '00:00.0',
                          endTime: '00:03.0',
                          khmerText: 'សួស្តីបងប្អូន ថ្ងៃនេះខ្ញុំទៅផ្សារណា!',
                          vietnameseText: 'Xin chào cả nhà hôm nay mình đi chợ nhé!',
                          emotion: 'Vui vẻ',
                          actingNote: 'Tươi sáng',
                        },
                      ],
                    }),
                  },
                ],
              },
            },
          ],
        };
      },
    },
    files: { upload: async () => ({}), get: async () => ({}), delete: async () => ({}) },
  })) as unknown as ClientGeminiFactory);

  try {
    const transcript = await transcribeMediaAudioInline({
      mediaBase64: Buffer.from('RIFF0000WAVEfmt data1234').toString('base64'),
      mimeType: 'audio/wav',
    });
    assert.equal(transcript.modelUsed, 'gemini-3.8-flash');
    assert.equal(transcript.segments.length, 1);

    const translated = await translateTranscriptToKhmer({
      transcript,
      context: 'daily_family',
    });
    assert.equal(translated.modelUsed, 'gemini-3.8-flash');
    assert.equal(translated.segments?.length, 1);

    const shortTts = await synthesizeSingleLineTts({
      text: 'ចាស៎ បង',
      voiceName: 'Zephyr',
      ttsModel: 'auto',
    });
    assert.equal(shortTts.modelUsed, 'gemini-3.8-flash-lite-tts');

    assert.deepEqual(recorded, [
      { mode: 'text', model: 'gemini-3.8-flash' },
      { mode: 'text', model: 'gemini-3.8-flash' },
      { mode: 'tts', model: 'gemini-3.8-flash-lite-tts' },
    ]);
  } finally {
    setClientGeminiFactoryForTesting(null);
    globalThis.fetch = originalFetch;
  }
});

test('extractModelText strips thought parts, extracts output parts, and reports finishReason + candidatesCount', () => {
  const extracted = extractModelText({
    text: 'FALLBACK_TEXT_SHOULD_NOT_WIN',
    candidates: [
      {
        finishReason: 'STOP',
        content: {
          parts: [
            { text: 'internal chain of thought', thought: true },
            { text: '{"seg":[{"s":"00:00.0","e":"00:02.0","p":"spk_1","k":"សួស្តី!"}]}' },
          ],
        },
      },
    ],
  });

  assert.equal(extracted.text, '{"seg":[{"s":"00:00.0","e":"00:02.0","p":"spk_1","k":"សួស្តី!"}]}');
  assert.equal(extracted.finishReason, 'STOP');
  assert.equal(extracted.candidatesCount, 1);
  assert.equal(extracted.thoughtPartsCount, 1);

  const emptyResp = extractModelText({
    candidates: [],
    promptFeedback: { blockReason: 'SAFETY' },
  });
  assert.equal(emptyResp.text, '');
  assert.equal(emptyResp.candidatesCount, 0);
  assert.equal(emptyResp.blockReason, 'SAFETY');
});

test('Step 1 immediately switches to next live model (gemini-3.0-flash -> gemini-3.1-pro-preview) when direct SDK returns empty model response', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetKeyLoadTracker();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = assertFetchNeverCalled();
  const T1 = 1_771_200_000_000;
  const modelsCalled: string[] = [];

  const state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      { id: 'k1', label: 'Key Failover', key: 'AIzaSyFailoverTestKey00001', addedAt: '2026-01-01', status: 'ready' },
    ],
  };

  setServerHasSystemApiKey(false);
  registerApiKeyExecutionContext({
    getKeyState: () => state,
    now: () => T1,
    sleep: async () => {},
  });

  setClientGeminiFactoryForTesting((() => ({
    models: {
      list: async () =>
        createAsyncIterable([
          { name: 'models/gemini-3.1-pro-preview', supportedActions: ['generateContent'] },
          { name: 'models/gemini-3.0-flash', supportedActions: ['generateContent'] },
        ]),
      generateContent: async (args: { model: string }) => {
        modelsCalled.push(args.model);
        if (args.model === 'gemini-3.8-flash' || args.model === 'gemini-3.0-flash') {
          return {
            candidates: [{ finishReason: 'UNKNOWN', content: { parts: [] } }],
          };
        }
        return {
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      detectedMode: 'single',
                      speakerCount: 1,
                      title: 'Failover Recovered',
                      characters: [
                        { id: 'spk_1', name: 'MC', gender: 'female', ageGroup: 'young', voiceId: 'Kore' },
                      ],
                      segments: [
                        {
                          speakerId: 'spk_1',
                          startTime: '00:00.0',
                          endTime: '00:02.5',
                          khmerText: 'សួស្តីបងប្អូន!',
                          vietnameseText: 'Xin chào cả nhà!',
                        },
                      ],
                    }),
                  },
                ],
              },
            },
          ],
        };
      },
    },
    files: { upload: async () => ({}), get: async () => ({}), delete: async () => ({}) },
  })) as unknown as ClientGeminiFactory);

  try {
    const res = await analyzeMediaInline({
      mediaBase64: Buffer.from('RIFF0000WAVEfmt data1234').toString('base64'),
      mimeType: 'audio/wav',
      context: 'daily_family',
      purpose: 'analyze_short_combined',
    });

    // Direct client SDK tries pinned gemini-3.8-flash -> immediately switches to pinned gemini-3.6-flash
    const uniqueModelSequence = modelsCalled.filter(
      (model, idx) => idx === 0 || modelsCalled[idx - 1] !== model
    );
    assert.deepEqual(uniqueModelSequence, [
      'gemini-3.8-flash',
      'gemini-3.6-flash',
    ]);
    assert.equal(res.modelUsed, 'gemini-3.6-flash');
    assert.equal(res.segments?.length, 1);
    assert.equal(res.segments?.[0]?.khmerText, 'សួស្តីបងប្អូន!');
  } finally {
    setClientGeminiFactoryForTesting(null);
    globalThis.fetch = originalFetch;
  }
});

test('when server has GEMINI_API_KEY and user has zero personal keys, analyzeMediaInline runs via server /api/* without x-gemini-api-key header', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetKeyLoadTracker();
  const originalFetch = globalThis.fetch;

  const receivedCustomKeyHeaders: string[] = [];

  const emptyState: ApiKeyState = {
    activeKeyId: 'system',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [],
  };

  setServerHasSystemApiKey(true);
  registerApiKeyExecutionContext({
    getKeyState: () => emptyState,
    now: () => T0,
    sleep: async () => {},
  });

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    receivedCustomKeyHeaders.push(getHeader(init?.headers, 'x-gemini-api-key'));

    if (url === '/api/models/list') {
      return jsonResponse({
        models: ['gemini-2.5-pro', 'gemini-2.5-flash'],
        rawModels: [
          { name: 'models/gemini-2.5-pro', supportedActions: ['generateContent'] },
          { name: 'models/gemini-2.5-flash', supportedActions: ['generateContent'] },
        ],
      });
    }

    if (url === '/api/analyze-media') {
      return jsonResponse({
        detectedMode: 'single',
        speakerCount: 1,
        title: 'Server System Key OK',
        modelUsed: 'gemini-2.5-flash',
        characters: [{ id: 'spk_1', name: 'MC', gender: 'female', ageGroup: 'young', voiceId: 'Kore' }],
        segments: [
          {
            speakerId: 'spk_1',
            startTime: '00:00.0',
            endTime: '00:02.0',
            khmerText: 'សួស្តី!',
            vietnameseText: 'Xin chào!',
          },
        ],
      });
    }

    throw new Error(`Unexpected fetch URL: ${url}`);
  }) as typeof fetch;

  try {
    const res = await analyzeMediaInline({
      mediaBase64: Buffer.from('RIFF0000WAVEfmt data1234').toString('base64'),
      mimeType: 'audio/wav',
      context: 'daily_family',
      purpose: 'analyze_short_combined',
    });

    assert.equal(res.title, 'Server System Key OK');
    assert.equal(res.segments?.length, 1);
    assert.ok(receivedCustomKeyHeaders.length >= 1);
    assert.equal(receivedCustomKeyHeaders.every((h) => h === ''), true);
  } finally {
    setServerHasSystemApiKey(false);
    globalThis.fetch = originalFetch;
  }
});

test('Google 404 "models/gemini-2.5-pro is no longer available ... use models/gemini-3.0-flash" permanently evicts 2.5-pro and auto-injects gemini-3.0-flash without halting', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetKeyLoadTracker();
  setServerHasSystemApiKey(false);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = assertFetchNeverCalled();
  setClientGeminiFactoryForTesting(makeMockModelListFactory(['gemini-2.5-pro']));

  const callTrace: string[] = [];
  const state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      { id: 'k1', label: 'Key #1', key: 'AIzaSyDeprecated404Key00001', addedAt: '2026-01-01', status: 'ready' },
    ],
  };

  try {
    const result = await executeWithProPriorityAcrossKeys(
      async (candidate, model) => {
        callTrace.push(`${candidate.id}::${model}`);
        if (model === 'gemini-2.5-pro') {
          throw new StudioApiError({
            message:
              'This model models/gemini-2.5-pro is no longer available to new users. Please update your code to use models/gemini-3.0-flash for the latest features and improvements.',
            rawError:
              'This model models/gemini-2.5-pro is no longer available to new users. Please update your code to use models/gemini-3.0-flash for the latest features and improvements.',
            status: 404,
            modelAttempted: model,
          });
        }
        return { keyId: candidate.id, modelUsed: model };
      },
      { kind: 'analysis', purpose: 'translate_khmer', preferredModel: 'gemini-2.5-pro' },
      {
        getKeyState: () => state,
        now: () => T0,
        sleep: async () => {},
      }
    );

    assert.deepEqual(callTrace, ['k1::gemini-2.5-pro', 'k1::gemini-3.0-flash']);
    assert.equal(result.modelUsed, 'gemini-3.0-flash');
    assert.equal(isKeyModelAvailable('k1', 'gemini-2.5-pro', T0 + 1000), false);
    assert.equal(isKeyModelAvailable('k1', 'gemini-3.0-flash', T0 + 1000), true);
  } finally {
    setClientGeminiFactoryForTesting(null);
    globalThis.fetch = originalFetch;
  }
});

test('two-environment adaptive routing: PROXY_GENERATION_DISABLED flips to local /api/* with x-gemini-api-key (AI Studio Preview), and Vercel HTML 404 resets back to direct browser SDK', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetKeyLoadTracker();
  resetBrowserProxyFallbackForTesting();
  setServerHasSystemApiKey(false);
  const originalFetch = globalThis.fetch;

  const markedStatuses: Array<{ keyId: string; status: string }> = [];
  const serverHeadersSeen: string[] = [];
  let directSdkCalls = 0;
  let simulateBrowserProxyBlocked = true;
  let simulateVercel404 = false;

  const state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      {
        id: 'k1',
        label: 'Personal Key Adaptive',
        key: 'AIzaSyAdaptiveProxyTestKey001',
        addedAt: '2026-01-01',
        status: 'ready',
      },
    ],
  };

  registerApiKeyExecutionContext({
    getKeyState: () => state,
    onMarkKeyStatus: (keyId, status) => markedStatuses.push({ keyId, status }),
    now: () => T0,
    sleep: async () => {},
  });

  setClientGeminiFactoryForTesting((() => ({
    models: {
      list: async () =>
        createAsyncIterable([
          { name: 'models/gemini-pro-latest', supportedActions: ['generateContent'] },
          { name: 'models/gemini-3.0-flash', supportedActions: ['generateContent'] },
          { name: 'models/gemini-2.5-flash', supportedActions: ['generateContent'] },
        ]),
      generateContent: async (args: { model: string }) => {
        directSdkCalls += 1;
        if (simulateBrowserProxyBlocked) {
          const err = new Error('PROXY_GENERATION_DISABLED: generateContent is not supported') as Error & {
            status: number;
          };
          err.status = 400;
          throw err;
        }
        return {
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      detectedMode: 'single',
                      speakerCount: 1,
                      title: 'Direct Browser SDK Recovered',
                      characters: [{ id: 'spk_1', name: 'MC', gender: 'female', ageGroup: 'young', voiceId: 'Kore' }],
                      segments: [
                        {
                          speakerId: 'spk_1',
                          startTime: '00:00.0',
                          endTime: '00:02.0',
                          khmerText: 'សួស្តី!',
                          vietnameseText: 'Xin chào!',
                        },
                      ],
                    }),
                  },
                ],
              },
            },
          ],
          modelUsed: args.model,
        };
      },
    },
    files: { upload: async () => ({}), get: async () => ({}), delete: async () => ({}) },
  })) as unknown as ClientGeminiFactory);

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const keyHeader = getHeader(init?.headers, 'x-gemini-api-key');
    serverHeadersSeen.push(keyHeader);

    if (simulateVercel404) {
      return new Response('<!doctype html><html><body>404: NOT_FOUND - The page could not be found</body></html>', {
        status: 404,
        headers: { 'Content-Type': 'text/html' },
      });
    }

    if (url.includes('/api/models')) {
      return jsonResponse({
        models: ['gemini-3.0-flash', 'gemini-2.5-flash'],
        rawModels: [
          { name: 'models/gemini-3.0-flash', supportedActions: ['generateContent'] },
          { name: 'models/gemini-2.5-flash', supportedActions: ['generateContent'] },
        ],
      });
    }
    if (url.includes('/api/analyze-media')) {
      return jsonResponse({
        detectedMode: 'single',
        speakerCount: 1,
        title: 'AI Studio Express Proxy OK',
        modelUsed: 'gemini-3.0-flash',
        characters: [{ id: 'spk_1', name: 'MC', gender: 'female', ageGroup: 'young', voiceId: 'Kore' }],
        segments: [
          {
            speakerId: 'spk_1',
            startTime: '00:00.0',
            endTime: '00:02.0',
            khmerText: 'សួស្តីបង!',
            vietnameseText: 'Xin chào anh!',
          },
        ],
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  }) as typeof fetch;

  try {
    // 1. AI Studio Preview sandbox blocks direct browser SDK -> flips flag and retries seamlessly via /api/analyze-media with x-gemini-api-key
    assert.equal(isBrowserProxyFallbackActive(), false);
    const res1 = await analyzeMediaInline({
      mediaBase64: Buffer.from('RIFF0000WAVEfmt data1234').toString('base64'),
      mimeType: 'audio/wav',
      context: 'daily_family',
      purpose: 'analyze_short_combined',
    });

    assert.equal(isBrowserProxyFallbackActive(), true);
    assert.equal(res1.title, 'AI Studio Express Proxy OK');
    assert.equal(directSdkCalls, 1);
    assert.ok(serverHeadersSeen.includes('AIzaSyAdaptiveProxyTestKey001'));
    // Must NEVER mark the personal key invalid!
    assert.equal(markedStatuses.some((m) => m.status === 'invalid'), false);

    // 2. If running on Vercel where /api/* returns HTML 404, flag resets to false and retries directly via browser SDK!
    simulateBrowserProxyBlocked = false;
    simulateVercel404 = true;
    const res2 = await analyzeMediaInline({
      mediaBase64: Buffer.from('RIFF0000WAVEfmt data1234').toString('base64'),
      mimeType: 'audio/wav',
      context: 'daily_family',
      purpose: 'analyze_short_combined',
    });

    assert.equal(isBrowserProxyFallbackActive(), false);
    assert.equal(res2.title, 'Direct Browser SDK Recovered');
    assert.equal(directSdkCalls, 2);
    assert.equal(markedStatuses.some((m) => m.status === 'invalid'), false);
  } finally {
    resetBrowserProxyFallbackForTesting();
    setClientGeminiFactoryForTesting(null);
    globalThis.fetch = originalFetch;
  }
});

test('withTimeout aborts hung promises with StudioApiError(504, isTransientOverload=true, isTimeout=true) and propagates modelAttempted while distinguishing external AbortSignal cleanly', async () => {
  assert.equal(TIMEOUT_LIST_TEST_MS, 10_000);
  assert.equal(TIMEOUT_MEDIA_CHUNK_MS, 75_000);
  assert.equal(TIMEOUT_MEDIA_ANALYSIS_MS, 90_000);
  assert.equal(TIMEOUT_TEXT_MS, 55_000);
  assert.equal(TIMEOUT_TTS_MS, 65_000);
  assert.equal(FAST_OVERLOAD_RETRY_DELAY_MS, 1400);
  assert.equal(MAX_OVERLOAD_KEYS_PER_MODEL, 3);
  assert.equal(MAX_NETWORK_FAILURES_PER_MODEL, 4);

  let signalAborted = false;
  await assert.rejects(
    () =>
      withTimeout(
        (sig) =>
          new Promise<string>((_resolve, reject) => {
            sig.addEventListener('abort', () => {
              signalAborted = true;
              reject(createStudioAbortError('timeout'));
            });
          }),
        30,
        undefined,
        'Phân tích media',
        'gemini-3.6-flash'
      ),
    (err: unknown) =>
      err instanceof StudioApiError &&
      err.status === 504 &&
      err.isTransientOverload === true &&
      err.isTimeout === true &&
      err.modelAttempted === 'gemini-3.6-flash' &&
      err.detail.includes('gemini-3.6-flash')
  );
  assert.equal(signalAborted, true);

  // External user cancellation MUST throw pure AbortError (NOT StudioApiError / NOT isTimeout)
  const externalController = new AbortController();
  const cancelTimer = setTimeout(() => externalController.abort(), 15);
  try {
    await assert.rejects(
      () =>
        withTimeout(
          (sig) =>
            new Promise<string>((_resolve, reject) => {
              sig.addEventListener('abort', () => reject(createStudioAbortError('user-cancel')));
            }),
          5000,
          externalController.signal,
          'Phân tích media'
        ),
      (err: unknown) => isAbortError(err) && !(err instanceof StudioApiError)
    );
  } finally {
    clearTimeout(cancelTimer);
  }
});

test('executeWithProPriorityAcrossKeys bails out immediately on AbortError with zero retries and zero key penalties', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetKeyLoadTracker();
  setServerHasSystemApiKey(false);
  setClientGeminiFactoryForTesting(
    makeMockModelListFactory(['gemini-3.0-flash', 'gemini-2.5-flash'])
  );

  const state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      { id: 'k1', label: 'Key #1', key: 'AIzaSyAbortTestKeyOne000001', addedAt: '2026-01-01', status: 'ready' },
      { id: 'k2', label: 'Key #2', key: 'AIzaSyAbortTestKeyTwo000002', addedAt: '2026-01-02', status: 'ready' },
    ],
  };

  const controller = new AbortController();
  const statusUpdates: string[] = [];
  let attempts = 0;

  try {
    await assert.rejects(
      () =>
        executeWithProPriorityAcrossKeys(
          async () => {
            attempts += 1;
            controller.abort();
            throw createStudioAbortError();
          },
          { kind: 'analysis', purpose: 'analyze_short_combined', preferredModel: 'auto' },
          {
            getKeyState: () => state,
            onMarkKeyStatus: (id, status) => statusUpdates.push(`${id}:${status}`),
            now: () => T0,
          },
          { signal: controller.signal }
        ),
      (err: unknown) => isAbortError(err)
    );
    assert.equal(attempts, 1);
    assert.deepEqual(statusUpdates, []);
  } finally {
    setClientGeminiFactoryForTesting(null);
  }
});

test('executeWithProPriorityAcrossKeys caps 503/504 overload attempts at 3 distinct keys per model on large pools before failing over to next model', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetKeyLoadTracker();
  setServerHasSystemApiKey(false);
  setClientGeminiFactoryForTesting(
    makeMockModelListFactory(['gemini-3.0-flash', 'gemini-2.5-flash'])
  );

  const keys = Array.from({ length: 12 }, (_, idx) => ({
    id: `k${idx + 1}`,
    label: `Key #${idx + 1}`,
    key: `AIzaSyLargePoolKey${String(idx + 1).padStart(12, '0')}`,
    addedAt: '2026-01-01',
    status: 'ready' as const,
  }));

  const state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys,
  };

  const trace: string[] = [];
  const sleepDelays: number[] = [];

  try {
    const out = await executeWithProPriorityAcrossKeys(
      async (candidate, model) => {
        trace.push(`${candidate.id}::${model}`);
        if (model === 'gemini-3.8-flash') {
          throw new StudioApiError({
            message: '503 overloaded',
            status: 503,
            isTransientOverload: true,
            modelAttempted: model,
          });
        }
        return { keyId: candidate.id, model };
      },
      { kind: 'analysis', purpose: 'analyze_short_combined', preferredModel: 'auto' },
      {
        getKeyState: () => state,
        now: () => T0,
        sleep: async (ms) => {
          sleepDelays.push(ms);
        },
      }
    );

    const flash38Calls = trace.filter((t) => t.endsWith('::gemini-3.8-flash'));
    // Must try at most 3 distinct keys on overloaded gemini-3.8-flash (NOT all 12 keys, and no duplicate retries on same key!)
    assert.equal(flash38Calls.length, 3);
    assert.equal(new Set(flash38Calls).size, 3);
    // Uses deterministic FAST_OVERLOAD_RETRY_DELAY_MS (1400ms) when ctx.sleep is provided
    assert.deepEqual(sleepDelays, [FAST_OVERLOAD_RETRY_DELAY_MS, FAST_OVERLOAD_RETRY_DELAY_MS]);
    // Immediately jumps to backup gemini-3.6-flash and succeeds!
    assert.equal(out.model, 'gemini-3.6-flash');
  } finally {
    setClientGeminiFactoryForTesting(null);
  }
});

test('executeWithProPriorityAcrossKeys caps isTimeout failover at 2 distinct models, throws explicit isTimeout error, and still allows 1 key retry on single-model plan', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetKeyLoadTracker();
  setServerHasSystemApiKey(false);

  const state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      { id: 'k1', label: 'Key #1', key: 'AIzaSyTimeoutKeyOne0000001', addedAt: '2026-01-01', status: 'ready' },
      { id: 'k2', label: 'Key #2', key: 'AIzaSyTimeoutKeyTwo0000002', addedAt: '2026-01-02', status: 'ready' },
      { id: 'k3', label: 'Key #3', key: 'AIzaSyTimeoutKeyThree00003', addedAt: '2026-01-03', status: 'ready' },
    ],
  };

  const trace: string[] = [];

  try {
    // 1) Multi-model pinned plan: when first 2 pinned models time out, MUST stop immediately (2 attempts across 2 models)
    await assert.rejects(
      () =>
        executeWithProPriorityAcrossKeys(
          async (candidate, model) => {
            trace.push(`${candidate.id}::${model}`);
            throw new StudioApiError({
              message: `Timeout 75s on ${model}`,
              status: 504,
              isTransientOverload: true,
              isTimeout: true,
              retryAfterSec: 75,
              modelAttempted: model,
            });
          },
          { kind: 'analysis', purpose: 'analyze_short_combined', preferredModel: 'auto' },
          {
            getKeyState: () => state,
            now: () => T0,
            sleep: async () => {},
          }
        ),
      (err: unknown) =>
        err instanceof StudioApiError &&
        err.status === 504 &&
        err.isTimeout === true &&
        err.isTransientOverload === false &&
        err.message.includes('Hết thời gian chờ phản hồi từ AI (Timeout sau 75s trên model') &&
        (err.triedModels?.length ?? 0) === 3
    );

    // Exactly 3 attempts across 3 distinct models: 2 Tier-1 Flash models + 1 forced ANALYSIS_SECONDARY_FLASH_MODEL rescue
    assert.equal(trace.length, 3);
    assert.deepEqual(trace, ['k1::gemini-3.8-flash', 'k1::gemini-3.6-flash', 'k1::gemini-3.5-flash-lite']);

    // 2) Single-model plan (when backups are excluded): only 1 model times out on k1 -> allowed 1 retry on k2 and succeeds!
    clearAllKeyModelQuotas();
    clearDiscoveredModelsCache();
    const singleTrace: string[] = [];

    const out = await executeWithProPriorityAcrossKeys(
      async (candidate, model) => {
        singleTrace.push(`${candidate.id}::${model}`);
        if (candidate.id === 'k1') {
          throw new StudioApiError({
            message: 'Timeout 75s on k1',
            status: 504,
            isTransientOverload: true,
            isTimeout: true,
            retryAfterSec: 75,
            modelAttempted: model,
          });
        }
        return { keyId: candidate.id, model };
      },
      {
        kind: 'analysis',
        purpose: 'analyze_short_combined',
        preferredModel: 'auto',
        excludeModels: [
          'gemini-3.6-flash',
          'gemini-3.5-flash',
          'gemini-3.5-flash-lite',
          'gemini-3.1-flash-lite',
          'gemini-2.5-flash-lite',
          'gemini-2.5-flash',
          'gemini-2.5-pro',
        ],
      },
      {
        getKeyState: () => state,
        now: () => T0,
        sleep: async () => {},
      }
    );

    assert.deepEqual(singleTrace, ['k1::gemini-3.8-flash', 'k2::gemini-3.8-flash']);
    assert.equal(out.keyId, 'k2');
    assert.equal(out.model, 'gemini-3.8-flash');
  } finally {
    setClientGeminiFactoryForTesting(null);
  }
});

test('executeWithProPriorityAcrossKeys does not block an explicitly selected untested key after 3 other keys return quota zero', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  clearSessionZeroQuotaDeprioritizedModels();
  resetKeyLoadTracker();
  setServerHasSystemApiKey(false);

  const keys = Array.from({ length: 10 }, (_, idx) => ({
    id: `k${idx + 1}`,
    label: `Key #${idx + 1}`,
    key: `AIzaSyFreeTierTtsKey${String(idx + 1).padStart(10, '0')}`,
    addedAt: '2026-01-01',
    status: 'ready' as const,
  }));

  const state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys,
  };

  const firstTrace: string[] = [];
  const secondTrace: string[] = [];

  try {
    // Call 1: explicit Pro TTS hits `429 limit: 0` on k1, k2, k3 -> immediately deprioritizes for session
    // and jumps straight to pinned backup gemini-3.8-flash-tts (saving 7 wasted 429 calls!)
    const res1 = await executeWithProPriorityAcrossKeys(
      async (candidate, model) => {
        firstTrace.push(`${candidate.id}::${model}`);
        if (model === 'gemini-2.5-pro-preview-tts') {
          throw new StudioApiError({
            message: 'Quota exceeded',
            status: 429,
            isRateLimit: true,
            rawErrorMessage: 'Quota exceeded for metric generate_content_free_tier_requests, limit: 0',
            modelAttempted: model,
          });
        }
        return { keyId: candidate.id, model };
      },
      { kind: 'tts', purpose: 'tts_main', preferredModel: 'gemini-2.5-pro-preview-tts' },
      { getKeyState: () => state, now: () => T0 }
    );

    assert.equal(res1.model, 'gemini-3.8-flash-tts');
    const proCallsFirst = firstTrace.filter((t) => t.endsWith('::gemini-2.5-pro-preview-tts'));
    assert.equal(proCallsFirst.length, 3);
    assert.equal(isModelDeprioritizedForZeroQuotaSession('gemini-2.5-pro-preview-tts'), true);
    // Untested key k4 must NOT be marked unavailable in quota store!
    assert.equal(isKeyModelAvailable('k4', 'gemini-2.5-pro-preview-tts', T0 + 1000), true);

    // Explicitly selected key in same session must not inherit quota errors from other keys.
    const res2 = await executeWithProPriorityAcrossKeys(
      async (candidate, model) => {
        secondTrace.push(`${candidate.id}::${model}`);
        return { keyId: candidate.id, model };
      },
      { kind: 'tts', purpose: 'tts_main', preferredModel: 'gemini-2.5-pro-preview-tts' },
      { getKeyState: () => ({ ...state, activeKeyId: 'k4', autoRotateOn429: false }), now: () => T0 + 5000 }
    );

    assert.equal(res2.model, 'gemini-2.5-pro-preview-tts');
    assert.deepEqual(secondTrace, ['k4::gemini-2.5-pro-preview-tts']);
  } finally {
    clearSessionZeroQuotaDeprioritizedModels();
    setClientGeminiFactoryForTesting(null);
  }
});

test('executeWithProPriorityAcrossKeys stops after 2 timed-out models and attaches exact candidateModel when timeout error omits modelAttempted', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  clearSessionZeroQuotaDeprioritizedModels();
  resetKeyLoadTracker();
  setServerHasSystemApiKey(false);
  setClientGeminiFactoryForTesting(
    makeMockModelListFactory(['gemini-3.6-flash', 'gemini-2.5-flash', 'gemini-2.5-pro'])
  );

  const state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      { id: 'k1', label: 'Key #1', key: 'AIzaSyTimeoutModelTagKey001', addedAt: '2026-01-01', status: 'ready' },
    ],
  };

  const attemptedModels: string[] = [];
  try {
    await assert.rejects(
      () =>
        executeWithProPriorityAcrossKeys(
          async (_candidate, model) => {
            attemptedModels.push(model);
            // Simulate a timeout StudioApiError without modelAttempted pre-filled
            throw new StudioApiError({
              message: 'Yêu cầu quá thời gian chờ',
              status: 504,
              detail: 'Client hard timeout after 60000ms (analyze-media)',
              isTimeout: true,
              isTransientOverload: true,
              retryAfterSec: 60,
            });
          },
          { kind: 'analysis', purpose: 'analyze_short_combined', preferredModel: 'auto' },
          { getKeyState: () => state, now: () => T0 }
        ),
      (err: unknown) =>
        err instanceof StudioApiError &&
        err.isTimeout === true &&
        err.status === 504 &&
        Boolean(err.modelAttempted) &&
        err.modelAttempted !== 'Gemini' &&
        err.message.includes(`trên model ${err.modelAttempted}`)
    );

    assert.equal(attemptedModels.length, 3);
    assert.deepEqual(attemptedModels, ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite']);
  } finally {
    setClientGeminiFactoryForTesting(null);
  }
});

test('executeWithProPriorityAcrossKeys fast-skips timed-out preferred models in session and falls back immediately to pinned backup', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetKeyLoadTracker();
  setServerHasSystemApiKey(false);

  const state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      { id: 'k1', label: 'Key #1', key: 'AIzaSyTimeoutRescueKey0001', addedAt: '2026-01-01', status: 'ready' },
    ],
  };

  const firstAttempted: string[] = [];
  const secondAttempted: string[] = [];
  try {
    const res1 = await executeWithProPriorityAcrossKeys(
      async (_candidate, model) => {
        firstAttempted.push(model);
        if (model === 'gemini-3.8-pro') {
          throw new StudioApiError({
            message: 'Yêu cầu quá thời gian chờ',
            status: 504,
            detail: `Client hard timeout after 35000ms (analyze-media [${model}])`,
            isTimeout: true,
            isTransientOverload: true,
            retryAfterSec: 35,
            modelAttempted: model,
          });
        }
        return { model, ok: true };
      },
      { kind: 'analysis', purpose: 'translate_khmer', preferredModel: 'gemini-3.8-pro' },
      { getKeyState: () => state, now: () => T0 }
    );

    // Preferred gemini-3.8-pro times out -> immediately switches to pinned backup gemini-3.8-flash!
    assert.deepEqual(firstAttempted, ['gemini-3.8-pro', 'gemini-3.8-flash']);
    assert.equal(res1.model, 'gemini-3.8-flash');

    // Second call in the same session MUST fast-skip timed-out gemini-3.8-pro!
    const res2 = await executeWithProPriorityAcrossKeys(
      async (_candidate, model) => {
        secondAttempted.push(model);
        return { model, ok: true };
      },
      { kind: 'analysis', purpose: 'translate_khmer', preferredModel: 'gemini-3.8-pro' },
      { getKeyState: () => state, now: () => T0 + 2000 }
    );

    assert.deepEqual(secondAttempted, ['gemini-3.8-flash']);
    assert.equal(res2.model, 'gemini-3.8-flash');
  } finally {
    clearAllKeyModelQuotas();
    setClientGeminiFactoryForTesting(null);
  }
});

test('executeWithProPriorityAcrossKeys runs live gemini-3.8-flash immediately on analyze_short_combined without calling models.list', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetKeyLoadTracker();
  setServerHasSystemApiKey(false);
  setClientGeminiFactoryForTesting(
    makeMockModelListFactory(['gemini-3.8-flash', 'gemini-3.7-flash'])
  );

  const state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      { id: 'k1', label: 'Key #1', key: 'AIzaSyAudioRescueKey00001', addedAt: '2026-01-01', status: 'ready' },
    ],
  };

  const attempted: string[] = [];
  try {
    const res = await executeWithProPriorityAcrossKeys(
      async (_candidate, model) => {
        attempted.push(model);
        return { model, ok: true };
      },
      { kind: 'analysis', purpose: 'analyze_short_combined', preferredModel: 'auto' },
      { getKeyState: () => state, now: () => T0 }
    );

    // gemini-3.8-flash runs immediately at idx 0
    assert.deepEqual(attempted, ['gemini-3.8-flash']);
    assert.equal(res.model, 'gemini-3.8-flash');
  } finally {
    clearAllKeyModelQuotas();
    setClientGeminiFactoryForTesting(null);
  }
});

test('executeWithProPriorityAcrossKeys Auto-Wait & Resume waits across 60s minute-quota cooldown when clock advances, emits status 429 countdown, and resumes cleanly', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetKeyLoadTracker();
  setServerHasSystemApiKey(false);
  setClientGeminiFactoryForTesting(makeMockModelListFactory(['gemini-2.5-flash']));

  const state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      { id: 'k1', label: 'Key #1', key: 'AIzaSyAutoWaitKey0000001', addedAt: '2026-01-01', status: 'ready' },
      { id: 'k2', label: 'Key #2', key: 'AIzaSyAutoWaitKey0000002', addedAt: '2026-01-02', status: 'ready' },
    ],
  };

  let fakeNow = T0;
  let attempts = 0;
  const statusEvents: TransientStatusEvent[] = [];

  try {
    const res = await executeWithProPriorityAcrossKeys(
      async (candidate, model) => {
        attempts += 1;
        // Cycle 0: both keys hit 60s RPM 429
        if (fakeNow < T0 + 60_000) {
          throw new StudioApiError({
            message: '429 RESOURCE_EXHAUSTED (RPM)',
            status: 429,
            rawError: '[429] Quota exceeded per minute',
            isRateLimit: true,
            retryAfterSec: 60,
            modelAttempted: model,
          });
        }
        return { keyId: candidate.id, model, resumed: true };
      },
      { kind: 'analysis', purpose: 'analyze_short_combined', preferredModel: 'auto' },
      {
        getKeyState: () => state,
        now: () => fakeNow,
        sleep: async (ms) => {
          fakeNow += ms;
        },
        onTransientStatus: (ev) => statusEvents.push(ev),
      }
    );

    assert.equal(res.resumed, true);
    assert.equal(res.model, 'gemini-3.8-flash');
    assert.ok(attempts >= 3);
    assert.ok(statusEvents.some((e) => e.status === 429 && e.message.includes('Chạm giới hạn phút (429)')));
    assert.ok(fakeNow >= T0 + 60_000);
  } finally {
    clearAllKeyModelQuotas();
    setClientGeminiFactoryForTesting(null);
  }
});

test('executeWithProPriorityAcrossKeys preserves lastRateLimitError rawError (not trailing 404), rotates across all 16 ready keys on initial model, and still throws 429 cleanly under fixed mock clock', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetKeyLoadTracker();
  setServerHasSystemApiKey(false);
  setClientGeminiFactoryForTesting(
    makeMockModelListFactory(['gemini-2.5-flash', 'gemini-3.1-pro-preview'])
  );

  const keys = Array.from({ length: 16 }, (_, idx) => ({
    id: `k${idx + 1}`,
    label: `Key #${idx + 1}`,
    key: `AIzaSyRapidBurstKey${String(idx + 1).padStart(8, '0')}`,
    addedAt: '2026-01-01',
    status: 'ready' as const,
  }));
  const state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys,
  };

  const trace: string[] = [];
  try {
    await assert.rejects(
      () =>
        executeWithProPriorityAcrossKeys(
          async (candidate, model) => {
            trace.push(`${candidate.id}::${model}`);
            if (model === 'gemini-3.8-flash') {
              throw new StudioApiError({
                message: '429 RESOURCE_EXHAUSTED',
                status: 429,
                rawError: '[429] REAL_RATE_LIMIT_RAW_ERROR',
                isRateLimit: true,
                retryAfterSec: 60,
                modelAttempted: model,
              });
            }
            // Fallback model returns 404 — final 429 error MUST preserve REAL_RATE_LIMIT_RAW_ERROR, not this 404!
            throw new StudioApiError({
              message: 'models/gemini-3.1-pro-preview is not found for API version v1',
              status: 404,
              rawError: '[404] models/gemini-3.1-pro-preview is not found',
              modelAttempted: model,
            });
          },
          { kind: 'analysis', purpose: 'analyze_short_combined', preferredModel: 'auto' },
          {
            getKeyState: () => state,
            now: () => T0, // Fixed mock clock -> Auto-Wait guard exits immediately and throws 429!
            sleep: async () => {},
          }
        ),
      (err: unknown) =>
        err instanceof StudioApiError &&
        err.status === 429 &&
        err.isRateLimit === true &&
        err.rawError === '[429] REAL_RATE_LIMIT_RAW_ERROR' &&
        err.modelAttempted === 'gemini-3.8-flash'
    );

    // Must try all 16 ready keys on primary gemini-3.8-flash before stepping down instead of aborting after 3 keys
    const flashCalls = trace.filter((t) => t.endsWith('::gemini-3.8-flash'));
    assert.equal(flashCalls.length, 16);
  } finally {
    clearAllKeyModelQuotas();
    setClientGeminiFactoryForTesting(null);
  }
});

test('Passive 404 Rescue calls models.list() ONLY ONCE when ALL planned models return 404, excludes 3.7 flash, and follows rescue priority', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetKeyLoadTracker();
  setServerHasSystemApiKey(false);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = assertFetchNeverCalled();

  const listCalls: string[] = [];
  setClientGeminiFactoryForTesting(
    makeMockModelListFactory(
      [
        'gemini-3.8-flash',
        'gemini-3.7-flash',
        'gemini-3.1-pro-preview',
        'gemini-3.1-flash-lite',
        'gemini-3.0-flash',
        'gemini-3.6-flash',
        'gemini-3.5-flash',
        'gemini-2.5-flash',
      ],
      ['gemini-3.9-flash-tts', 'gemini-3.5-pro-preview-tts'],
      (apiKey) => listCalls.push(apiKey)
    )
  );

  const state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      { id: 'k1', label: 'Key #1', key: 'AIzaSyPassive404Key000001', addedAt: '2026-01-01', status: 'ready' },
      { id: 'k2', label: 'Key #2', key: 'AIzaSyPassive404Key000002', addedAt: '2026-01-02', status: 'ready' },
    ],
  };

  try {
    // 1) Only 1st pinned model 404s, 2nd pinned model (gemini-3.6-flash) succeeds -> ZERO models.list() calls!
    const partialTrace: string[] = [];
    const partialRes = await executeWithProPriorityAcrossKeys(
      async (_candidate, model) => {
        partialTrace.push(model);
        if (model === 'gemini-3.8-flash') {
          throw new StudioApiError({
            message: 'models/gemini-3.8-flash is not found',
            status: 404,
            modelAttempted: model,
          });
        }
        return { model };
      },
      { kind: 'analysis', purpose: 'analyze_short_combined', preferredModel: 'auto' },
      { getKeyState: () => state, now: () => T0, sleep: async () => {} }
    );
    assert.equal(partialRes.model, 'gemini-3.6-flash');
    assert.equal(listCalls.length, 0);

    // 2) ALL 3-tier planned media models return 404 -> Passive 404 Rescue triggers models.list() EXACTLY ONCE,
    //    NEVER picks timeout-prone gemini-3.7-flash, and selects gemini-3.0-flash!
    clearAllKeyModelQuotas();
    clearDiscoveredModelsCache();
    const rescueTrace: string[] = [];
    const rescuedRes = await executeWithProPriorityAcrossKeys(
      async (_candidate, model) => {
        rescueTrace.push(model);
        if (
          model === 'gemini-3.8-flash' ||
          model === 'gemini-3.6-flash' ||
          model === 'gemini-3.5-flash' ||
          model === 'gemini-3.5-flash-lite' ||
          model === 'gemini-3.1-flash-lite' ||
          model === 'gemini-2.5-flash-lite' ||
          model === 'gemini-2.5-flash' ||
          model === 'gemini-2.5-pro'
        ) {
          throw new StudioApiError({
            message: `models/${model} is not found for API version v1beta`,
            status: 404,
            modelAttempted: model,
          });
        }
        return { model, rescued: true };
      },
      { kind: 'analysis', purpose: 'analyze_short_combined', preferredModel: 'auto' },
      { getKeyState: () => state, now: () => T0, sleep: async () => {} }
    );

    assert.equal(listCalls.length, 1);
    assert.equal(rescuedRes.rescued, true);
    assert.equal(rescueTrace.includes('gemini-3.7-flash'), false);
    assert.ok(rescueTrace.includes('gemini-3.8-flash'));
    assert.ok(rescueTrace.includes('gemini-3.6-flash'));
    assert.equal(rescuedRes.model, 'gemini-3.0-flash');
    assert.equal(rescueTrace[rescueTrace.length - 1], 'gemini-3.0-flash');
  } finally {
    clearAllKeyModelQuotas();
    setClientGeminiFactoryForTesting(null);
    globalThis.fetch = originalFetch;
  }
});

test('Passive 404 Rescue NEVER triggers when model #1 hits 429 RPM or Timeout even if remaining models return 404', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetKeyLoadTracker();
  setServerHasSystemApiKey(false);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = assertFetchNeverCalled();

  const listCalls: string[] = [];
  setClientGeminiFactoryForTesting(
    makeMockModelListFactory(
      ['gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.6-flash', 'gemini-3.0-flash'],
      ['gemini-3.8-flash-tts'],
      (apiKey) => listCalls.push(apiKey)
    )
  );

  const state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      { id: 'k1', label: 'Key #1', key: 'AIzaSyNoRescueGateKey0001', addedAt: '2026-01-01', status: 'ready' },
    ],
  };

  try {
    // Case A: gemini-3.8-flash hits 429 RPM, remaining 3-tier models return 404 -> MUST NOT trigger passive404Rescued (0 models.list calls)
    const trace429: string[] = [];
    await assert.rejects(
      () =>
        executeWithProPriorityAcrossKeys(
          async (_candidate, model) => {
            trace429.push(model);
            if (model === 'gemini-3.8-flash') {
              throw new StudioApiError({
                message: 'RESOURCE_EXHAUSTED 429',
                status: 429,
                isRateLimit: true,
                retryAfterSec: 60,
                modelAttempted: model,
              });
            }
            throw new StudioApiError({
              message: `models/${model} is not found`,
              status: 404,
              modelAttempted: model,
            });
          },
          { kind: 'analysis', purpose: 'analyze_short_combined', preferredModel: 'auto' },
          { getKeyState: () => state, now: () => T0, sleep: async () => {} }
        ),
      (err: unknown) => err instanceof StudioApiError && err.status === 429
    );
    assert.equal(listCalls.length, 0);
    assert.deepEqual(trace429, [
      'gemini-3.8-flash',
      'gemini-3.6-flash',
      'gemini-3.5-flash',
      'gemini-3.5-flash-lite',
      'gemini-3.1-flash-lite',
      'gemini-2.5-flash-lite',
      'gemini-2.5-flash',
      'gemini-2.5-pro',
    ]);

    // Case B: gemini-3.8-flash hits Timeout (504), remaining 3-tier models return 404 -> MUST NOT trigger passive404Rescued (0 models.list calls)
    clearAllKeyModelQuotas();
    clearDiscoveredModelsCache();
    const traceTimeout: string[] = [];
    await assert.rejects(
      () =>
        executeWithProPriorityAcrossKeys(
          async (_candidate, model) => {
            traceTimeout.push(model);
            if (model === 'gemini-3.8-flash') {
              throw new StudioApiError({
                message: 'Client hard timeout after 50000ms',
                status: 504,
                isTransientOverload: true,
                isTimeout: true,
                retryAfterSec: 50,
                modelAttempted: model,
              });
            }
            throw new StudioApiError({
              message: `models/${model} is not found`,
              status: 404,
              modelAttempted: model,
            });
          },
          { kind: 'analysis', purpose: 'analyze_short_combined', preferredModel: 'auto' },
          { getKeyState: () => state, now: () => T0, sleep: async () => {} }
        ),
      (err: unknown) => err instanceof StudioApiError
    );
    assert.equal(listCalls.length, 0);
    assert.deepEqual(traceTimeout, [
      'gemini-3.8-flash',
      'gemini-3.6-flash',
      'gemini-3.5-flash',
      'gemini-3.5-flash-lite',
      'gemini-3.1-flash-lite',
      'gemini-2.5-flash-lite',
      'gemini-2.5-flash',
      'gemini-2.5-pro',
    ]);
  } finally {
    clearAllKeyModelQuotas();
    setClientGeminiFactoryForTesting(null);
    globalThis.fetch = originalFetch;
  }
});

test('consecutive 429 with short retryAfterSec <= 90 stays on short RPM cooldown instead of escalating to 15m DAILY_COOLDOWN_SEC', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetKeyLoadTracker();
  setServerHasSystemApiKey(false);

  let fakeNow = T0;
  const state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      { id: 'k1', label: 'Key #1', key: 'AIzaSyShortRetryKey000001', addedAt: '2026-01-01', status: 'ready' },
    ],
  };

  try {
    // 1st 429 with retryAfterSec = 45 -> 45s cooldown
    await assert.rejects(() =>
      executeWithProPriorityAcrossKeys(
        async (_c, model) => {
          throw new StudioApiError({
            message: '429 RPM',
            status: 429,
            isRateLimit: true,
            retryAfterSec: 45,
            modelAttempted: model,
          });
        },
        { kind: 'tts', purpose: 'tts_main', preferredModel: 'gemini-3.8-flash-tts', excludeModels: ['gemini-2.5-flash-preview-tts'] },
        {
          getKeyState: () => state,
          now: () => fakeNow,
          sleep: async () => {},
        }
      )
    );
    const afterFirst = getKeyModelQuotaStatus('k1', 'gemini-3.8-flash-tts', fakeNow);
    assert.equal(afterFirst.status, 'cooldown');
    assert.equal(afterFirst.remainingMs, 45_000);

    // Advance 60s so cooldown expires, hit 2nd 429 with retryAfterSec = 50 (still <= 90s) -> MUST NOT escalate to 900s!
    fakeNow += 60_000;
    await assert.rejects(() =>
      executeWithProPriorityAcrossKeys(
        async (_c, model) => {
          throw new StudioApiError({
            message: '429 RPM',
            status: 429,
            isRateLimit: true,
            retryAfterSec: 50,
            modelAttempted: model,
          });
        },
        { kind: 'tts', purpose: 'tts_main', preferredModel: 'gemini-3.8-flash-tts', excludeModels: ['gemini-2.5-flash-preview-tts'] },
        {
          getKeyState: () => state,
          now: () => fakeNow,
          sleep: async () => {},
        }
      )
    );
    const afterSecondShort = getKeyModelQuotaStatus('k1', 'gemini-3.8-flash-tts', fakeNow);
    assert.equal(afterSecondShort.status, 'cooldown');
    assert.equal(afterSecondShort.remainingMs, 50_000);

    // Advance 60s, hit 3rd 429 WITHOUT retryAfterSec (within 10-min rolling window) -> escalates to DAILY_COOLDOWN_SEC (900s)
    fakeNow += 60_000;
    await assert.rejects(() =>
      executeWithProPriorityAcrossKeys(
        async (_c, model) => {
          throw new StudioApiError({
            message: '429 RESOURCE_EXHAUSTED',
            status: 429,
            isRateLimit: true,
            modelAttempted: model,
          });
        },
        { kind: 'tts', purpose: 'tts_main', preferredModel: 'gemini-3.8-flash-tts', excludeModels: ['gemini-2.5-flash-preview-tts'] },
        {
          getKeyState: () => state,
          now: () => fakeNow,
          sleep: async () => {},
        }
      )
    );
    const afterEscalated = getKeyModelQuotaStatus('k1', 'gemini-3.8-flash-tts', fakeNow);
    assert.equal(afterEscalated.status, 'cooldown');
    assert.equal(afterEscalated.remainingMs, DAILY_COOLDOWN_SEC * 1000);
    assert.ok(RPM_COOLDOWN_SEC < DAILY_COOLDOWN_SEC);
  } finally {
    clearAllKeyModelQuotas();
  }
});

test('concurrent Auto-Wait workers stagger wakeup delays (+1500ms per waiter slot) to avoid thundering herd', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetKeyLoadTracker();
  setServerHasSystemApiKey(false);

  const state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      { id: 'k1', label: 'Key #1', key: 'AIzaSyStaggerWaitKey00001', addedAt: '2026-01-01', status: 'ready' },
    ],
  };

  let clockA = T0;
  let clockB = T0;
  let waitedMsA = 0;
  let waitedMsB = 0;
  let attemptCountA = 0;
  let attemptCountB = 0;
  let bothEnteredSleep!: () => void;
  const bothReadyPromise = new Promise<void>((resolve) => {
    bothEnteredSleep = resolve;
  });
  let enteredFirstTickCount = 0;

  const makeWorkerSleep = (worker: 'A' | 'B') => async (ms: number) => {
    if (worker === 'A') {
      waitedMsA += ms;
      clockA += ms;
    } else {
      waitedMsB += ms;
      clockB += ms;
    }
    if ((worker === 'A' && waitedMsA === ms) || (worker === 'B' && waitedMsB === ms)) {
      enteredFirstTickCount += 1;
      if (enteredFirstTickCount === 2) {
        bothEnteredSleep();
      }
      await bothReadyPromise;
    } else {
      await Promise.resolve();
    }
  };

  try {
    const workerA = executeWithProPriorityAcrossKeys(
      async (_c, model) => {
        attemptCountA += 1;
        if (attemptCountA === 1) {
          throw new StudioApiError({
            message: '429 RPM',
            status: 429,
            isRateLimit: true,
            retryAfterSec: 10,
            modelAttempted: model,
          });
        }
        return 'okA';
      },
      {
        kind: 'tts',
        purpose: 'tts_main',
        preferredModel: 'gemini-3.8-flash-tts',
        excludeModels: ['gemini-3.8-flash-lite-tts', 'gemini-2.5-flash-preview-tts'],
      },
      { getKeyState: () => state, now: () => clockA, sleep: makeWorkerSleep('A') }
    );

    const workerB = executeWithProPriorityAcrossKeys(
      async (_c, model) => {
        attemptCountB += 1;
        if (attemptCountB === 1 && clockB === T0) {
          throw new StudioApiError({
            message: '429 RPM',
            status: 429,
            isRateLimit: true,
            retryAfterSec: 10,
            modelAttempted: model,
          });
        }
        return 'okB';
      },
      {
        kind: 'tts',
        purpose: 'tts_main',
        preferredModel: 'gemini-3.8-flash-tts',
        excludeModels: ['gemini-3.8-flash-lite-tts', 'gemini-2.5-flash-preview-tts'],
      },
      { getKeyState: () => state, now: () => clockB, sleep: makeWorkerSleep('B') }
    );

    const [resA, resB] = await Promise.all([workerA, workerB]);
    assert.equal(resA, 'okA');
    assert.equal(resB, 'okB');
    // classifyCooldownSeconds clamps minimum retryAfterSec to 15s -> slot 0 waits (15 + 4)s = 19000ms, slot 1 waits 20500ms (+1500ms stagger)
    const sorted = [waitedMsA, waitedMsB].sort((a, b) => a - b);
    assert.equal(sorted[0], 19_000);
    assert.equal(sorted[1], 20_500);
    assert.equal(sorted[1] - sorted[0], 1500);
  } finally {
    clearAllKeyModelQuotas();
  }
});

test('executeWithProPriorityAcrossKeys fast-skips 404 model after >= 2 distinct keys instead of waiting for MAX_NETWORK_FAILURES_PER_MODEL', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetKeyLoadTracker();
  setServerHasSystemApiKey(false);

  const keys = Array.from({ length: 6 }, (_, idx) => ({
    id: `k${idx + 1}`,
    label: `Key #${idx + 1}`,
    key: `AIzaSyFastSkip404Key${String(idx + 1).padStart(8, '0')}`,
    addedAt: '2026-01-01',
    status: 'ready' as const,
  }));
  const state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys,
  };

  const trace: string[] = [];
  try {
    const out = await executeWithProPriorityAcrossKeys(
      async (candidate, model) => {
        trace.push(`${candidate.id}::${model}`);
        if (model === 'gemini-3.8-flash') {
          throw new StudioApiError({
            message: 'models/gemini-3.8-flash is not found',
            status: 404,
            modelAttempted: model,
          });
        }
        return { keyId: candidate.id, model };
      },
      { kind: 'analysis', purpose: 'analyze_short_combined', preferredModel: 'auto' },
      { getKeyState: () => state, now: () => T0, sleep: async () => {} }
    );

    const flash38Calls = trace.filter((t) => t.endsWith('::gemini-3.8-flash'));
    assert.equal(flash38Calls.length, 2);
    assert.equal(out.model, 'gemini-3.6-flash');
  } finally {
    clearAllKeyModelQuotas();
  }
});

test('executeWithProPriorityAcrossKeys cascades 503 overload across all 3 media tiers down to Tier 3 gemini-2.5-pro rescue', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetKeyLoadTracker();
  setServerHasSystemApiKey(false);

  const state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      { id: 'k1', label: 'Key #1', key: 'AIzaSyThreeTierRescue0001', addedAt: '2026-01-01', status: 'ready' },
    ],
  };

  const modelsAttempted: string[] = [];
  try {
    const res = await executeWithProPriorityAcrossKeys(
      async (_candidate, model) => {
        modelsAttempted.push(model);
        if (model !== 'gemini-2.5-pro') {
          throw new StudioApiError({
            message: 'This model is currently experiencing high demand. UNAVAILABLE',
            status: 503,
            isTransientOverload: true,
            modelAttempted: model,
          });
        }
        return { model, rescuedByPro: true };
      },
      { kind: 'analysis', purpose: 'analyze_short_combined', preferredModel: 'auto' },
      { getKeyState: () => state, now: () => T0, sleep: async () => {} }
    );

    assert.equal(res.rescuedByPro, true);
    assert.equal(res.model, 'gemini-2.5-pro');
    assert.deepEqual(modelsAttempted, [
      'gemini-3.8-flash',
      'gemini-3.6-flash',
      'gemini-3.5-flash',
      'gemini-3.5-flash-lite',
      'gemini-3.1-flash-lite',
      'gemini-2.5-flash-lite',
      'gemini-2.5-flash',
      'gemini-2.5-pro',
    ]);
  } finally {
    clearAllKeyModelQuotas();
  }
});

test('analyzeMediaInline embeds accurate httpStatus: 503 inside diagnostics rawError when Gemini SDK throws 503 UNAVAILABLE', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetKeyLoadTracker();
  setServerHasSystemApiKey(false);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = assertFetchNeverCalled();

  const state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      { id: 'k1', label: 'Key #1', key: 'AIzaSyDiag503StatusKey001', addedAt: '2026-01-01', status: 'ready' },
    ],
  };

  registerApiKeyExecutionContext({
    getKeyState: () => state,
    now: () => T0,
    sleep: async () => {},
  });

  setClientGeminiFactoryForTesting((() => ({
    models: {
      list: async () => createAsyncIterable([]),
      generateContent: async () => {
        const err = new Error('This model is currently experiencing high demand. UNAVAILABLE') as Error & {
          status: number;
        };
        err.status = 503;
        throw err;
      },
    },
    files: { upload: async () => ({}), get: async () => ({}), delete: async () => ({}) },
  })) as unknown as ClientGeminiFactory);

  try {
    await assert.rejects(
      () =>
        analyzeMediaInline({
          mediaBase64: Buffer.from('RIFF0000WAVEfmt data1234').toString('base64'),
          mimeType: 'audio/wav',
          context: 'daily_family',
          analysisModel: 'gemini-3.5-flash',
          excludeModels: ['gemini-2.5-flash'],
          purpose: 'analyze_short_combined',
        }),
      (err: unknown) => {
        assert.ok(err instanceof StudioApiError);
        assert.equal(err.status, 503);
        assert.equal(err.isTransientOverload, true);
        assert.ok(err.rawError?.includes('"httpStatus": 503'), `Expected "httpStatus": 503 in rawError, got: ${err.rawError}`);
        return true;
      }
    );
  } finally {
    setClientGeminiFactoryForTesting(null);
    globalThis.fetch = originalFetch;
    clearAllKeyModelQuotas();
  }
});

test('executeWithProPriorityAcrossKeys preserves 502 / isEmptyModelResponse instead of overwriting into 503 after an earlier 503 model', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetKeyLoadTracker();
  setServerHasSystemApiKey(false);

  const state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      { id: 'k1', label: 'Key #1', key: 'AIzaSyNoOverwrite502Key0001', addedAt: '2026-01-01', status: 'ready' },
    ],
  };

  let callIdx = 0;
  try {
    await assert.rejects(
      () =>
        executeWithProPriorityAcrossKeys(
          async (_candidate, model) => {
            callIdx += 1;
            if (callIdx === 1) {
              throw new StudioApiError({
                message: '503 UNAVAILABLE',
                status: 503,
                isTransientOverload: true,
                modelAttempted: model,
              });
            }
            throw new StudioApiError({
              message: 'Phản hồi JSON rỗng từ model (502)',
              status: 502,
              detail: 'ZERO_SEGMENTS',
              isEmptyModelResponse: true,
              isTransientOverload: false,
              apiFinishReason: 'STOP',
              rawModelTextSnippet: '[{}]',
              modelAttempted: model,
            });
          },
          {
            kind: 'analysis',
            purpose: 'translate_khmer',
            preferredModel: 'auto',
          },
          {
            getKeyState: () => state,
            now: () => T0,
            sleep: async () => {},
          }
        ),
      (err: unknown) => {
        assert.ok(err instanceof StudioApiError);
        assert.equal(err.status, 502);
        assert.equal(err.isEmptyModelResponse, true);
        assert.equal(err.isTransientOverload, false);
        assert.equal(err.apiFinishReason, 'STOP');
        assert.equal(err.rawModelTextSnippet, '[{}]');
        assert.deepEqual(err.triedModels, [
          'gemini-3.8-flash',
          'gemini-3.5-flash-lite',
          'gemini-3.1-flash-lite',
          'gemini-3.6-flash',
          'gemini-2.5-flash-lite',
          'gemini-2.5-flash',
        ]);
        return true;
      }
    );
  } finally {
    clearAllKeyModelQuotas();
  }
});

test('SYSTEM_KEY_ID 429 auto-waits up to 4 retries with progressive backoff, live countdown, and no 15m cooldown', async () => {
  clearAllKeyModelQuotas();
  resetKeyLoadTracker();
  resetSystemKeyCooldownGateForTesting();
  setServerHasSystemApiKey(true);
  assert.equal(SYSTEM_TRIAL_MAX_SHORT_429_RETRIES, 4);

  let state: ApiKeyState = {
    activeKeyId: 'system',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [],
  };

  const statusMessages: string[] = [];
  const sleeps: number[] = [];
  const markedStatuses: Array<{ keyId: string; status: string }> = [];
  let calls = 0;

  try {
    const res = await executeWithProPriorityAcrossKeys(
      async () => {
        calls += 1;
        if (calls <= 2) {
          throw new StudioApiError({
            message: '429 RESOURCE_EXHAUSTED',
            status: 429,
            isRateLimit: true,
            retryAfterSec: 4,
          });
        }
        return 'recovered-on-third-call';
      },
      { kind: 'analysis', purpose: 'translate_khmer', preferredModel: 'auto' },
      {
        getKeyState: () => state,
        now: () => T0,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        onMarkKeyStatus: (keyId, status, opts) => {
          markedStatuses.push({ keyId, status });
          state = updatePoolKeyStatus(state, keyId, status, opts);
        },
        onTransientStatus: (ev) => {
          statusMessages.push(ev.message);
        },
      }
    );

    assert.equal(res, 'recovered-on-third-call');
    assert.equal(calls, 3);
    assert.equal(
      markedStatuses.some((m) => m.keyId === 'system' && m.status === 'cooldown'),
      false,
      'SYSTEM_KEY_ID must not be placed into 15-minute cooldown on short 429'
    );
    // Progressive backoff: attempt 1 -> max(4, 1*6) = 6s, attempt 2 -> max(4, 2*6) = 12s (total 18s in 1s steps)
    assert.ok(
      statusMessages.includes(
        'Kho dùng thử đang giãn nhịp để tránh quá tải, tự động tiếp tục sau 6s (lần thử 1/4)...'
      ),
      `Expected attempt 1/4 live countdown message, got: ${JSON.stringify(statusMessages)}`
    );
    assert.ok(
      statusMessages.includes(
        'Kho dùng thử đang giãn nhịp để tránh quá tải, tự động tiếp tục sau 12s (lần thử 2/4)...'
      ),
      `Expected attempt 2/4 progressive 12s countdown message, got: ${JSON.stringify(statusMessages)}`
    );
    assert.ok(
      statusMessages.includes(
        'Kho dùng thử đang giãn nhịp để tránh quá tải, tự động tiếp tục sau 1s (lần thử 2/4)...'
      ),
      `Expected countdown to reach 1s, got: ${JSON.stringify(statusMessages)}`
    );
    assert.equal(sleeps.length, 18); // 6s + 12s in 1s steps
  } finally {
    resetSystemKeyCooldownGateForTesting();
  }
});

test('SYSTEM_KEY_ID 429 countdown is abortable, respects 4 retries / 75s budget, and shares systemKeyWaitUntilMs cooldown gate across parallel workers', async () => {
  clearAllKeyModelQuotas();
  resetKeyLoadTracker();
  resetSystemKeyCooldownGateForTesting();
  setServerHasSystemApiKey(true);

  const emptyState: ApiKeyState = {
    activeKeyId: 'system',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [],
  };

  try {
    // 1. Exhausts 4 auto-wait retries (6s + 12s + 18s + 24s = 60s <= 75s budget) -> friendly trial overload copy
    let attempts = 0;
    const totalSleeps1: number[] = [];
    await assert.rejects(
      () =>
        executeWithKeyFailover(
          async () => {
            attempts += 1;
            throw new StudioApiError({
              message: '429 RESOURCE_EXHAUSTED',
              status: 429,
              isRateLimit: true,
              retryAfterSec: 3,
            });
          },
          {
            getKeyState: () => emptyState,
            now: () => T0,
            sleep: async (ms) => {
              totalSleeps1.push(ms);
            },
          }
        ),
      (err: unknown) => {
        assert.ok(err instanceof StudioApiError);
        assert.equal(err.status, 429);
        assert.equal(err.message, SYSTEM_TRIAL_OVERLOAD_MESSAGE);
        assert.equal(err.triedKeyCount, undefined);
        assert.equal(attempts, 5); // initial + 4 retries
        return true;
      }
    );
    assert.equal(
      totalSleeps1.reduce((sum, ms) => sum + ms, 0),
      60_000
    );

    // 2. Caps per-attempt wait at 30s and total wait budget at 75s (30 + 30 + 15 = 75s -> 3 retries instead of exceeding budget)
    resetSystemKeyCooldownGateForTesting();
    let budgetAttempts = 0;
    const budgetSleeps: number[] = [];
    await assert.rejects(
      () =>
        executeWithKeyFailover(
          async () => {
            budgetAttempts += 1;
            throw new StudioApiError({
              message: '429 RESOURCE_EXHAUSTED',
              status: 429,
              isRateLimit: true,
              retryAfterSec: 45,
            });
          },
          {
            getKeyState: () => emptyState,
            now: () => T0,
            sleep: async (ms) => {
              budgetSleeps.push(ms);
            },
          }
        ),
      (err: unknown) => err instanceof StudioApiError && err.status === 429
    );
    assert.equal(budgetAttempts, 4); // initial + 3 retries (30s + 30s + 15s = 75s budget)
    assert.equal(
      budgetSleeps.reduce((sum, ms) => sum + ms, 0),
      75_000
    );

    // 3. Abort mid-countdown exits immediately with AbortError
    resetSystemKeyCooldownGateForTesting();
    const controller = new AbortController();
    let sleepSteps = 0;
    await assert.rejects(
      () =>
        executeWithProPriorityAcrossKeys(
          async () => {
            throw new StudioApiError({
              message: '429 RESOURCE_EXHAUSTED',
              status: 429,
              isRateLimit: true,
              retryAfterSec: 10,
            });
          },
          { kind: 'tts', preferredModel: 'auto' },
          {
            getKeyState: () => emptyState,
            now: () => T0,
            sleep: async () => {
              sleepSteps += 1;
              if (sleepSteps === 1) {
                controller.abort();
              }
            },
          },
          { signal: controller.signal }
        ),
      (err: unknown) => isAbortError(err)
    );
    assert.equal(sleepSteps, 1);

    // 4. Shared cooldown gate: when Worker 1 gets 429 (sets gate +6000ms), sibling Worker 2 pauses for the shared gate BEFORE invoking apiTask!
    resetSystemKeyCooldownGateForTesting();
    let worker1Calls = 0;
    let worker2SleptMs = 0;
    let worker2InvokedAfterGate = false;
    let releaseWorker1Sleep!: () => void;
    const worker1EnteredSleep = new Promise<void>((resolve) => {
      releaseWorker1Sleep = resolve;
    });

    const pWorker1 = executeWithProPriorityAcrossKeys(
      async () => {
        worker1Calls += 1;
        if (worker1Calls === 1) {
          throw new StudioApiError({
            message: '429 RESOURCE_EXHAUSTED',
            status: 429,
            isRateLimit: true,
            retryAfterSec: 6,
          });
        }
        return 'w1-ok';
      },
      { kind: 'tts', preferredModel: 'auto' },
      {
        getKeyState: () => emptyState,
        now: () => T0,
        sleep: async () => {
          releaseWorker1Sleep();
        },
      }
    );

    await worker1EnteredSleep;

    // Sibling Worker 2 starts while shared gate is at T0 + 6000ms -> MUST wait 6000ms before calling apiTask!
    const pWorker2 = executeWithProPriorityAcrossKeys(
      async () => {
        worker2InvokedAfterGate = worker2SleptMs >= 6000;
        return 'w2-ok';
      },
      { kind: 'tts', preferredModel: 'auto' },
      {
        getKeyState: () => emptyState,
        now: () => T0,
        sleep: async (ms) => {
          worker2SleptMs += ms;
        },
      }
    );

    const [r1, r2] = await Promise.all([pWorker1, pWorker2]);
    assert.equal(r1, 'w1-ok');
    assert.equal(r2, 'w2-ok');
    assert.equal(worker2InvokedAfterGate, true);
    assert.equal(worker2SleptMs, 6000);
  } finally {
    resetSystemKeyCooldownGateForTesting();
  }
});

test('0-BYOK trial mode bails out immediately on pure per-day 429 (no 4x retry loop) and never locks SYSTEM_KEY_ID in client Flash× quota store', async () => {
  const T0 = 1_790_000_000_000;
  const emptyState: ApiKeyState = {
    activeKeyId: SYSTEM_KEY_ID,
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [],
  };

  resetSystemKeyCooldownGateForTesting();
  clearAllKeyModelQuotas();

  try {
    // 1. Even if a stale Flash× unavailable entry existed for SYSTEM_KEY_ID, 0-BYOK trial MUST NOT skip it!
    markKeyModelUnavailable(SYSTEM_KEY_ID, 'gemini-2.5-flash');
    let invokedWithStaleQuota = false;
    const recovered = await executeWithProPriorityAcrossKeys(
      async (candidate, model) => {
        invokedWithStaleQuota = true;
        assert.equal(candidate.id, SYSTEM_KEY_ID);
        assert.equal(model, 'gemini-2.5-flash');
        return 'ok-despite-stale-flash-x';
      },
      { kind: 'analysis', preferredModel: 'gemini-2.5-flash' },
      { getKeyState: () => emptyState, now: () => T0 }
    );
    assert.equal(invokedWithStaleQuota, true);
    assert.equal(recovered, 'ok-despite-stale-flash-x');

    // 2. Pure per-day 429 (rateLimitPerDayCount > 0, rateLimitPerMinuteCount === 0) bails out in 1 attempt with ZERO sleeps
    //    and NEVER calls onMarkKeyStatus(..., 'cooldown') or marks client model quota!
    clearAllKeyModelQuotas();
    const markedStatuses: Array<{ keyId: string; status: string }> = [];
    const sleepsKeyFailover: number[] = [];
    let keyFailoverAttempts = 0;

    await assert.rejects(
      () =>
        executeWithKeyFailover(
          async () => {
            keyFailoverAttempts += 1;
            throw new StudioApiError({
              message: '429 RESOURCE_EXHAUSTED daily quota',
              status: 429,
              isRateLimit: true,
              poolDiag: {
                totalKeys: 15,
                attemptedKeys: 15,
                rateLimitPerDayCount: 15,
                rateLimitPerMinuteCount: 0,
                invalidCount: 0,
                scope: 'gemini-2.5-flash',
              },
            });
          },
          {
            getKeyState: () => emptyState,
            now: () => T0,
            sleep: async (ms) => {
              sleepsKeyFailover.push(ms);
            },
            onMarkKeyStatus: (keyId, status) => {
              markedStatuses.push({ keyId, status });
            },
          }
        ),
      (err: unknown) => {
        assert.ok(err instanceof StudioApiError);
        assert.equal(err.status, 429);
        assert.equal(err.message, SYSTEM_TRIAL_DAILY_QUOTA_EXHAUSTED_MESSAGE);
        return true;
      }
    );
    assert.equal(keyFailoverAttempts, 1);
    assert.equal(sleepsKeyFailover.length, 0);
    assert.equal(markedStatuses.length, 0);

    // 3. Same fast-bail guarantee in executeWithProPriorityAcrossKeys (tiered model failover)
    const sleepsTiered: number[] = [];
    let tieredAttempts = 0;
    await assert.rejects(
      () =>
        executeWithProPriorityAcrossKeys(
          async () => {
            tieredAttempts += 1;
            throw new StudioApiError({
              message: '429 RESOURCE_EXHAUSTED daily quota',
              status: 429,
              isRateLimit: true,
              poolDiag: {
                totalKeys: 15,
                attemptedKeys: 15,
                rateLimitPerDayCount: 15,
                rateLimitPerMinuteCount: 0,
                invalidCount: 0,
                scope: 'gemini-2.5-flash',
              },
            });
          },
          { kind: 'analysis', preferredModel: 'gemini-2.5-flash' },
          {
            getKeyState: () => emptyState,
            now: () => T0,
            sleep: async (ms) => {
              sleepsTiered.push(ms);
            },
            onMarkKeyStatus: (keyId, status) => {
              markedStatuses.push({ keyId, status });
            },
          }
        ),
      (err: unknown) => {
        assert.ok(err instanceof StudioApiError);
        assert.equal(err.status, 429);
        assert.equal(err.message, SYSTEM_TRIAL_DAILY_QUOTA_EXHAUSTED_MESSAGE);
        return true;
      }
    );
    assert.equal(tieredAttempts, 1);
    assert.equal(sleepsTiered.length, 0);
    assert.equal(markedStatuses.length, 0);
    assert.equal(isKeyModelAvailable(SYSTEM_KEY_ID, 'gemini-2.5-flash', T0), true);

    // 4. Model 404 in 0-BYOK trial mode MUST NOT write unavailable (Flash×) into client quota store for SYSTEM_KEY_ID
    clearAllKeyModelQuotas();
    await assert.rejects(() =>
      executeWithProPriorityAcrossKeys(
        async () => {
          throw new StudioApiError({
            message: 'Model not found',
            status: 404,
            isRateLimit: false,
          });
        },
        { kind: 'analysis', preferredModel: 'gemini-2.5-flash' },
        { getKeyState: () => emptyState, now: () => T0 }
      )
    );
    assert.equal(isKeyModelAvailable(SYSTEM_KEY_ID, 'gemini-2.5-flash', T0), true);
  } finally {
    clearAllKeyModelQuotas();
    resetSystemKeyCooldownGateForTesting();
  }
});

test('isPaidByokOnly strictly blocks SYSTEM_KEY_ID fallback in both executeWithProPriorityAcrossKeys and executeWithKeyFailover', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetKeyLoadTracker();
  setServerHasSystemApiKey(true);

  const emptyState: ApiKeyState = {
    activeKeyId: SYSTEM_KEY_ID,
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [],
  };

  try {
    // 1. 0 personal keys -> immediate 403 PAID_USER_BYOK_REQUIRED with 0 calls to apiTask
    let proCalls = 0;
    await assert.rejects(
      () =>
        executeWithProPriorityAcrossKeys(
          async () => {
            proCalls += 1;
            return 'never';
          },
          { kind: 'analysis', preferredModel: 'auto' },
          {
            getKeyState: () => emptyState,
            isPaidByokOnly: () => true,
            now: () => T0,
          }
        ),
      (err: unknown) => {
        assert.ok(err instanceof StudioApiError);
        assert.equal(err.status, 403);
        assert.equal(err.code, 'PAID_USER_BYOK_REQUIRED');
        assert.equal(isZeroConfigTerminalError(err), true);
        return true;
      }
    );
    assert.equal(proCalls, 0);

    let failoverCalls = 0;
    await assert.rejects(
      () =>
        executeWithKeyFailover(
          async () => {
            failoverCalls += 1;
            return 'never';
          },
          {
            getKeyState: () => emptyState,
            isPaidByokOnly: () => true,
            now: () => T0,
          }
        ),
      (err: unknown) => {
        assert.ok(err instanceof StudioApiError);
        assert.equal(err.status, 403);
        assert.equal(err.code, 'PAID_USER_BYOK_REQUIRED');
        return true;
      }
    );
    assert.equal(failoverCalls, 0);

    // 2. With 1 personal key that hits 429 (even when serverHasSystemApiKey=true), NEVER rotates into SYSTEM_KEY_ID!
    const paidWithOneKey: ApiKeyState = {
      activeKeyId: SYSTEM_KEY_ID, // Even if stale activeKeyId pointed at 'system'
      autoRotateOn429: true,
      systemKeyMeta: { status: 'ready' },
      keys: [
        {
          id: 'paid_k1',
          label: 'Paid Key #1',
          key: 'AIzaSyPaidPersonalOnlyKey11111111',
          addedAt: '2026-01-01T00:00:00Z',
          status: 'ready',
        },
      ],
    };

    const usedCandidateIdsPro: string[] = [];
    await assert.rejects(() =>
      executeWithProPriorityAcrossKeys(
        async (candidate, model) => {
          usedCandidateIdsPro.push(candidate.id);
          throw new StudioApiError({
            message: 'RESOURCE_EXHAUSTED',
            status: 429,
            isRateLimit: true,
            modelAttempted: model,
          });
        },
        { kind: 'analysis', preferredModel: 'gemini-2.5-flash' },
        {
          getKeyState: () => paidWithOneKey,
          isPaidByokOnly: () => true,
          now: () => T0,
          sleep: async () => {},
        }
      )
    );
    assert.ok(usedCandidateIdsPro.length > 0);
    assert.equal(usedCandidateIdsPro.includes(SYSTEM_KEY_ID), false);
    assert.ok(usedCandidateIdsPro.every((id) => id === 'paid_k1'));

    const usedCandidateIdsFailover: string[] = [];
    await assert.rejects(() =>
      executeWithKeyFailover(
        async (candidate) => {
          usedCandidateIdsFailover.push(candidate.id);
          throw new StudioApiError({
            message: 'RESOURCE_EXHAUSTED',
            status: 429,
            isRateLimit: true,
          });
        },
        {
          getKeyState: () => paidWithOneKey,
          isPaidByokOnly: () => true,
          now: () => T0,
          sleep: async () => {},
        }
      )
    );
    assert.deepEqual(usedCandidateIdsFailover, ['paid_k1']);
  } finally {
    setServerHasSystemApiKey(false);
    clearAllKeyModelQuotas();
    resetKeyLoadTracker();
  }
});

test('Stops repeated zero-quota attempts within budget instead of probing all models', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  clearSessionZeroQuotaDeprioritizedModels();
  resetKeyLoadTracker();
  setServerHasSystemApiKey(false);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = assertFetchNeverCalled();

  const listCalls: string[] = [];
  setClientGeminiFactoryForTesting(
    makeMockModelListFactory(
      ['gemini-3.9-flash', 'gemini-3.8-flash', 'gemini-2.5-flash'],
      [],
      (apiKey) => listCalls.push(apiKey)
    )
  );

  const state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      { id: 'k1', label: 'Key #1', key: 'AIzaSyZeroQuotaRescueKey001', addedAt: '2026-01-01', status: 'ready' },
      { id: 'k2', label: 'Key #2', key: 'AIzaSyZeroQuotaRescueKey002', addedAt: '2026-01-02', status: 'ready' },
      { id: 'k3', label: 'Key #3', key: 'AIzaSyZeroQuotaRescueKey003', addedAt: '2026-01-03', status: 'ready' },
    ],
  };

  const zeroQuotaJson =
    '{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","details":[{"metadata":{"quota_limit":"GenerateContentRequestsPerMinutePerProjectPerRegion","quota_limit_value":"0"}}]}}';

  try {
    let attempts = 0;
    await assert.rejects(() => executeWithProPriorityAcrossKeys(
      async (_candidate, model) => {
        attempts += 1;
        if (model !== 'gemini-3.9-flash') {
          throw new StudioApiError({
            message: '429 RESOURCE_EXHAUSTED',
            status: 429,
            isRateLimit: true,
            rawError: zeroQuotaJson,
            modelAttempted: model,
          });
        }
        return { model, rescuedFromZeroQuota: true };
      },
      { kind: 'analysis', purpose: 'translate_khmer', preferredModel: 'auto' },
      { getKeyState: () => state, now: () => T0, sleep: async () => {} }
    ), (error: unknown) => {
      assert.ok(error instanceof StudioApiError);
      assert.equal(error.status, 429);
      assert.equal(error.isQuotaUnallocated, true);
      assert.match(error.message, /quota = 0/);
      assert.equal(error.earliestRecoveryMs, undefined);
      assert.equal(error.retryAfterSec, undefined);
      return true;
    });
    assert.ok(attempts <= 8);
    assert.equal(listCalls.length, 0);
  } finally {
    clearAllKeyModelQuotas();
    clearSessionZeroQuotaDeprioritizedModels();
    setClientGeminiFactoryForTesting(null);
    globalThis.fetch = originalFetch;
  }
});

test('executeWithProPriorityAcrossKeys strictly prioritizes ready keys ahead of 10 unexpired cooldown keys on attempt #1 and pins activeKeyId via onRotateKey on success', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  clearSessionZeroQuotaDeprioritizedModels();
  resetKeyLoadTracker();
  setServerHasSystemApiKey(false);

  const coolingKeys = Array.from({ length: 10 }, (_, idx) => ({
    id: `k${idx + 1}`,
    label: `Cooling Key #${idx + 1}`,
    key: `AIzaSyCoolingPoolKey${String(idx + 1).padStart(8, '0')}`,
    addedAt: '2026-01-01',
    status: 'cooldown' as const,
    cooldownUntil: T0 + (idx + 1) * 60_000,
  }));
  const readyKeys = [
    {
      id: 'k11',
      label: 'Ready Key #11',
      key: 'AIzaSyReadyPoolKey00000011',
      addedAt: '2026-01-01',
      status: 'ready' as const,
    },
    {
      id: 'k12',
      label: 'Ready Key #12',
      key: 'AIzaSyReadyPoolKey00000012',
      addedAt: '2026-01-01',
      status: 'ready' as const,
    },
  ];

  let currentState: ApiKeyState = {
    activeKeyId: 'k1', // Active key is currently cooling!
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [...coolingKeys, ...readyKeys],
  };

  const calledKeyIds: string[] = [];
  const rotationEvents: KeyRotationEvent[] = [];

  try {
    const res = await executeWithProPriorityAcrossKeys(
      async (candidate, model) => {
        calledKeyIds.push(candidate.id);
        return { usedKeyId: candidate.id, model };
      },
      { kind: 'analysis', purpose: 'analyze_short_combined', preferredModel: 'auto' },
      {
        getKeyState: () => currentState,
        now: () => T0,
        sleep: async () => {},
        onRotateKey: (ev) => {
          rotationEvents.push(ev);
          currentState = { ...currentState, activeKeyId: ev.toKeyId };
        },
      }
    );

    // Must hit a ready key (k11) on attempt #1 with ZERO calls wasted on k1..k10
    assert.deepEqual(calledKeyIds, ['k11']);
    assert.equal(res.usedKeyId, 'k11');
    // Must pin activeKeyId to k11 via onRotateKey
    assert.equal(currentState.activeKeyId, 'k11');
    assert.equal(rotationEvents.length, 1);
    assert.equal(rotationEvents[0].fromKeyId, 'k1');
    assert.equal(rotationEvents[0].toKeyId, 'k11');
    assert.equal(rotationEvents[0].reason, 'skip_unavailable');

    // Also verify round_robin loadBalance strictly picks from ready keys (k11/k12) and never a cooling key
    const rrCalledKeyIds: string[] = [];
    const rrRes = await executeWithProPriorityAcrossKeys(
      async (candidate, model) => {
        rrCalledKeyIds.push(candidate.id);
        return { usedKeyId: candidate.id, model };
      },
      { kind: 'analysis', purpose: 'analyze_short_combined', preferredModel: 'auto' },
      {
        getKeyState: () => currentState,
        now: () => T0,
        sleep: async () => {},
        onRotateKey: (ev) => {
          currentState = { ...currentState, activeKeyId: ev.toKeyId };
        },
      },
      { loadBalance: 'round_robin' }
    );
    assert.equal(rrCalledKeyIds.length, 1);
    assert.ok(
      rrRes.usedKeyId === 'k11' || rrRes.usedKeyId === 'k12',
      `Expected round_robin to call a ready key, got ${rrRes.usedKeyId}`
    );
  } finally {
    clearAllKeyModelQuotas();
    clearSessionZeroQuotaDeprioritizedModels();
    setClientGeminiFactoryForTesting(null);
  }
});









test('system file-upload fallback uses the deployed inline JSON routes, rejects oversized bodies before fetching', async () => {
  clearAllKeyModelQuotas();
  resetKeyLoadTracker();
  resetSystemKeyCooldownGateForTesting();
  setServerHasSystemApiKey(true);
  const state: ApiKeyState = { activeKeyId: 'system', keys: [], autoRotateOn429: true, systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META } };
  registerApiKeyExecutionContext({ getKeyState: () => state, now: () => T0, sleep: async () => {} });
  const originalFetch = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    requests.push(url);
    assert.equal(url, '/api/analyze-media');
    assert.equal(JSON.parse(String(init?.body)).mediaBase64, Buffer.from('test wav').toString('base64'));
    return jsonResponse({ title: 'Mock upload', modelUsed: 'gemini-3.8-flash', segments: [] });
  }) as typeof fetch;
  try {
    const result = await analyzeMediaFileUpload({ blob: new Blob(['test wav'], {type:'audio/wav'}), mimeType:'audio/wav', fileName:'test.wav', context:'daily_family' });
    assert.equal(result.title, 'Mock upload');
    assert.deepEqual(requests, ['/api/analyze-media']);
    requests.length = 0;
    await assert.rejects(() => analyzeMediaFileUpload({blob: new Blob([new Uint8Array(3 * 1024 * 1024)], {type:'audio/wav'}), mimeType:'audio/wav', fileName:'large.wav', context:'daily_family'}), (err: unknown) => err instanceof StudioApiError && err.status === 413);
    assert.deepEqual(requests, []);
  } finally {
    globalThis.fetch = originalFetch;
    setServerHasSystemApiKey(false);
    clearAllKeyModelQuotas();
    resetSystemKeyCooldownGateForTesting();
  }
});

test('StudioApiError distinguishes regional project zero allocation from temporary RPM exhaustion', () => {
  const providerError = JSON.stringify({error: {code: 429, status: 'RESOURCE_EXHAUSTED', details: [{metadata: {
    quota_limit: 'GenerateContentRequestsPerMinutePerProjectPerRegion', quota_location: 'asia-east1',
    quota_limit_value: '0'
  }}]}});
  const wrapped = JSON.stringify({error: {message: providerError}});
  const failure = new StudioApiError({message: 'Quota exceeded', status: 429, isRateLimit: true, rawError: wrapped});
  assert.equal(failure.isQuotaUnallocated, true);
  assert.equal(new StudioApiError({message: 'Quota exceeded', status: 429, rawError: providerError.replace('"0"', '"15"')}).isQuotaUnallocated, false);
});

test('manual quota probe generates once; bulk metadata test does not generate or claim quota', async () => {
  const calls: string[] = [];
  resetBrowserProxyFallbackForTesting();
  setClientGeminiFactoryForTesting((() => ({
    models: {
      get: async () => { calls.push('metadata'); return {}; },
      generateContent: async (request: {model: string}) => { calls.push(request.model); return {text: 'OK'}; },
    },
  })) as unknown as ClientGeminiFactory);
  try {
    const metadata = await testGeminiApiKey('test-key');
    assert.equal(metadata.ok, true);
    assert.match(metadata.message || '', /chưa kiểm tra quota/);
    const quota = await testGeminiApiKey('test-key', undefined, 'gemini-3.5-flash-lite');
    assert.equal(quota.ok, true);
    assert.deepEqual(calls, ['metadata', 'gemini-3.5-flash-lite']);
  } finally { setClientGeminiFactoryForTesting(null); }
});

test('translation uses the recent verified model of a deliberately pinned key', async () => {
  clearAllKeyModelQuotas();
  const state: ApiKeyState = {
    activeKeyId: 'verified-key', autoRotateOn429: false,
    systemKeyMeta: {...DEFAULT_SYSTEM_KEY_META},
    keys: [{ id: 'verified-key', label: 'Test', key: 'test-key', status: 'ready', addedAt: '2026-01-01' }],
  };
  rememberVerifiedTranslationModel('verified-key', 'gemini-3.5-flash-lite', T0);
  try {
    const trace: string[] = [];
    const result = await executeWithProPriorityAcrossKeys(async (candidate, model) => {
      trace.push(candidate.id + '::' + model);
      return model;
    }, { kind: 'analysis', purpose: 'translate_khmer', preferredModel: 'auto' },
    { getKeyState: () => state, now: () => T0 + 1000 });
    assert.equal(result, 'gemini-3.5-flash-lite');
    assert.deepEqual(trace, ['verified-key::gemini-3.5-flash-lite']);
  } finally { clearAllKeyModelQuotas(); }
});


test('registered Gemini project automatically selects a model with remaining RPD and reserves before the provider call',async()=>{
  clearAllKeyModelQuotas();resetKeyLoadTracker();
  const state:ApiKeyState={activeKeyId:'managed-pinned',autoRotateOn429:true,systemKeyMeta:{...DEFAULT_SYSTEM_KEY_META},keys:[
    {id:'managed-pinned',label:'Approved project',key:'test-key',status:'ready',addedAt:'2026-01-01'},
    {id:'other-project',label:'Other project',key:'another-test-key',status:'ready',addedAt:'2026-01-01'},
  ]};
  const original=globalThis.fetch;const trace:string[]=[];
  setFreeAiProviderAvailability({geminiManagedQuota:true});
  globalThis.fetch=(async(_url:RequestInfo|URL,init?:RequestInit)=>{
    const body=JSON.parse(String(init?.body));trace.push(body.task);
    if(body.task==='gemini-quota-status')return new Response(JSON.stringify({managed:true,source:'app_budget_estimate',models:[
      {model:'gemini-3.8-flash',rpd:20,rpm:5,remainingDay:0,remainingMinute:5},
      {model:'gemini-3.5-flash-lite',rpd:500,rpm:15,remainingDay:498,remainingMinute:14}
    ]}),{status:200});
    assert.equal(body.model,'gemini-3.5-flash-lite');
    return new Response(JSON.stringify({allowed:true,remainingDay:497}),{status:200});
  }) as typeof fetch;
  try {
    let observed=0;
    const chosen=await executeWithProPriorityAcrossKeys(async(candidate,model)=>{
      trace.push('generate');assert.equal(candidate.id,'managed-pinned');return model;
    },{kind:'analysis',purpose:'translate_khmer',preferredModel:'auto'},
    {getKeyState:()=>state,canUseServerFreeAi:()=>true,now:()=>T0,onGeminiBudgetStatus:s=>{observed=s.models?.find(m=>m.model==='gemini-3.5-flash-lite')?.remainingDay??0;}});
    assert.equal(chosen,'gemini-3.5-flash-lite');assert.equal(observed,497);
    assert.deepEqual(trace,['gemini-quota-status','gemini-reserve','generate']);
  }finally{globalThis.fetch=original;setFreeAiProviderAvailability(null);clearAllKeyModelQuotas();}
});

test('registered project with no daily budget stops before making a Gemini generation call',async()=>{
  setStrictManagedProjectLock(true);
  const state:ApiKeyState={activeKeyId:'blocked-project',autoRotateOn429:true,systemKeyMeta:{...DEFAULT_SYSTEM_KEY_META},keys:[{id:'blocked-project',label:'Blocked',key:'test-key',status:'ready',addedAt:'2026-01-01'}]};
  const original=globalThis.fetch;let calls=0;
  setFreeAiProviderAvailability({geminiManagedQuota:true});
  globalThis.fetch=(async()=>new Response(JSON.stringify({managed:true,source:'app_budget_estimate',models:[{model:'gemini-3.5-flash-lite',rpd:500,rpm:15,remainingDay:0,remainingMinute:15}]}),{status:200})) as typeof fetch;
  try{
    await assert.rejects(()=>executeWithProPriorityAcrossKeys(async()=>{calls++;return 'unexpected';},{kind:'analysis',purpose:'translate_khmer',preferredModel:'auto'},
    {getKeyState:()=>state,canUseServerFreeAi:()=>true,now:()=>T0}), (error:unknown)=>error instanceof StudioApiError&&error.code==='GEMINI_BUDGET_RPD');
    assert.equal(calls,0);
  }finally{resetStrictManagedProjectLockForTesting();globalThis.fetch=original;setFreeAiProviderAvailability(null);}
});

test('project-wide regional zero quota pauses immediately and blocks every model on that credential',async()=>{
  clearAllKeyModelQuotas();
  setStrictManagedProjectLock(true);
  const state:ApiKeyState={activeKeyId:'suspended-key',autoRotateOn429:true,systemKeyMeta:{...DEFAULT_SYSTEM_KEY_META},keys:[
    {id:'suspended-key',label:'Blocked project',key:'test-key',status:'ready',addedAt:'2026-01-01'},
    {id:'unrelated',label:'Other project',key:'different-key',status:'ready',addedAt:'2026-01-01'},
  ]};
  const ctx={getKeyState:()=>state,now:()=>T0};
  let calls=0;
  const raw='{"quota_limit_value":"0","quota_limit":"GenerateContentRequestsPerMinutePerProjectPerRegion","consumer":"projects/414020789593"}';
  try {
    await assert.rejects(()=>executeWithProPriorityAcrossKeys(async()=>{calls++;throw new StudioApiError({status:429,isRateLimit:true,message:'Google 429',rawError:raw});},
      {kind:'analysis',purpose:'analyze_short_combined',preferredModel:'auto'},ctx),
      (e:unknown)=>e instanceof StudioApiError&&e.code==='GEMINI_PROJECT_QUOTA_ZERO');
    assert.equal(calls,1);
    assert.equal(isKeyModelAvailable('suspended-key','gemini-3.8-flash-tts',T0+86400000),false);
    assert.equal(isKeyModelAvailable('unrelated','gemini-3.8-flash-tts',T0),true);
    await assert.rejects(()=>executeWithProPriorityAcrossKeys(async()=>{calls++;return 'unexpected';},
      {kind:'analysis',purpose:'translate_khmer',preferredModel:'auto'},ctx),
      (e:unknown)=>e instanceof StudioApiError&&e.code==='GEMINI_PROJECT_QUOTA_ZERO');
    assert.equal(calls,1);
  }finally{resetStrictManagedProjectLockForTesting();clearAllKeyModelQuotas();}
});

test('managed project uses a ready credential from the same registered project, never an unrelated key',async()=>{
  clearAllKeyModelQuotas();resetKeyLoadTracker();
  const state:ApiKeyState={activeKeyId:'bad-active',autoRotateOn429:true,systemKeyMeta:{...DEFAULT_SYSTEM_KEY_META},keys:[
    {id:'bad-active',label:'Revoked',key:'bad-key',status:'invalid',addedAt:'2026-01-01'},
    {id:'unrelated',label:'Other project',key:'other-key',status:'ready',addedAt:'2026-01-01'},
    {id:'same-proj-ready',label:'Same verified project',key:'ready-key',status:'ready',addedAt:'2026-01-01'},
  ]};
  const {geminiKeyFingerprint}=await import('./studioApi');
  const readyHash=await geminiKeyFingerprint('ready-key');
  const original=globalThis.fetch;
  setFreeAiProviderAvailability({geminiManagedQuota:true});
  globalThis.fetch=(async(_url:RequestInfo|URL,init?:RequestInit)=>{
    const body=JSON.parse(String(init?.body));
    if(body.task==='gemini-quota-status') {
      assert.equal(body.keySha256,await geminiKeyFingerprint('bad-key'));
      return new Response(JSON.stringify({managed:true,source:'app_budget_estimate',matchingKeySha256:[readyHash],models:[
        {model:'gemini-3.5-flash-lite',rpd:500,rpm:15,remainingDay:498,remainingMinute:14}
      ]}),{status:200});
    }
    assert.equal(body.keySha256,readyHash);
    return new Response(JSON.stringify({allowed:true,remainingDay:497}),{status:200});
  }) as typeof fetch;
  try{
    const chosen=await executeWithProPriorityAcrossKeys(async(c,m)=>{assert.equal(c.id,'same-proj-ready');return m;},
      {kind:'analysis',purpose:'translate_khmer',preferredModel:'auto'},
      {getKeyState:()=>state,canUseServerFreeAi:()=>true,now:()=>T0});
    assert.equal(chosen,'gemini-3.5-flash-lite');
  }finally{globalThis.fetch=original;setFreeAiProviderAvailability(null);clearAllKeyModelQuotas();}
});

test('managed mode does not run an unmapped project or probe alternative projects',async()=>{
  setStrictManagedProjectLock(true);
  const state:ApiKeyState={activeKeyId:'unknown',autoRotateOn429:true,systemKeyMeta:{...DEFAULT_SYSTEM_KEY_META},keys:[
    {id:'unknown',label:'Unknown',key:'test-key',status:'ready',addedAt:'2026-01-01'}
  ]};
  const original=globalThis.fetch;let calls=0;
  setFreeAiProviderAvailability({geminiManagedQuota:true});
  globalThis.fetch=(async()=>new Response(JSON.stringify({managed:false,source:'unknown'}),{status:200})) as typeof fetch;
  try{
    await assert.rejects(()=>executeWithProPriorityAcrossKeys(async()=>{calls++;return 'unexpected';},
      {kind:'analysis',purpose:'translate_khmer',preferredModel:'auto'},
      {getKeyState:()=>state,canUseServerFreeAi:()=>true,now:()=>T0}),
      (e:unknown)=>e instanceof StudioApiError && e.code==='GEMINI_BUDGET_UNKNOWN_PROJECT');
    assert.equal(calls,0);
  }finally{resetStrictManagedProjectLockForTesting();globalThis.fetch=original;setFreeAiProviderAvailability(null);}
});

test('preflight checks both analysis and TTS budgets, project quarantine, and per-user limits',async()=>{
  const {getManagedVideoPreflightFailure}=await import('./studioApi');
  const analysis={model:'gemini-3.5-flash-lite',rpd:500,rpm:15,remainingDay:498,remainingMinute:14};
  const tts={model:'gemini-3.8-flash-tts',rpd:10,rpm:3,remainingDay:9,remainingMinute:2};
  const status={managed:true,source:'app_budget_estimate' as const,models:[analysis,tts]};
  assert.equal(getManagedVideoPreflightFailure(status),undefined);
  assert.match(getManagedVideoPreflightFailure({...status,models:[analysis,{...tts,remainingDay:0}]})??'',/chưa đủ ngân sách/);
  const ops={blocked:true,analysisAttempts:2,ttsAttempts:1,userAnalysisAttempts:2,userTtsAttempts:1,userAnalysisLimit:50,userTtsLimit:100};
  assert.match(getManagedVideoPreflightFailure({...status,ops})??'',/cách ly/);
  assert.match(getManagedVideoPreflightFailure({...status,ops:{...ops,blocked:false,userTtsAttempts:100}})??'',/ngân sách API riêng/);
});

test('initial managed selection uses only the registered key when system is selected, before any model call',async()=>{
  clearAllKeyModelQuotas();resetKeyLoadTracker();
  const state:ApiKeyState={activeKeyId:SYSTEM_KEY_ID,autoRotateOn429:true,systemKeyMeta:{...DEFAULT_SYSTEM_KEY_META},keys:[
    {id:'unregistered',label:'Unknown project',key:'other-key',status:'ready',addedAt:'2026-01-01'},
    {id:'approved-auto',label:'Approved project',key:'ready-key',status:'ready',addedAt:'2026-01-01'},
  ]};
  const {geminiKeyFingerprint}=await import('./studioApi');
  const hash=await geminiKeyFingerprint('ready-key');
  const original=globalThis.fetch;
  const trace:string[]=[];let activated='';
  const status={managed:true,source:'app_budget_estimate',matchingKeySha256:[hash],models:[{model:'gemini-3.5-flash-lite',rpd:500,rpm:15,remainingDay:498,remainingMinute:14}]};
  setFreeAiProviderAvailability({geminiManagedQuota:true});
  globalThis.fetch=(async(_url:RequestInfo|URL,init?:RequestInit)=>{
    const body=JSON.parse(String(init?.body));trace.push(body.task);
    if(body.task==='gemini-quota-status') {
      if(trace.length===1){assert.equal(body.keySha256,undefined);assert.ok(body.candidateHashes.includes(hash));}
      else assert.equal(body.keySha256,hash);
      return jsonResponse(status);
    }
    assert.equal(body.keySha256,hash);return jsonResponse({allowed:true,remainingDay:497});
  }) as typeof fetch;
  try{
    const result=await executeWithProPriorityAcrossKeys(async(c,m)=>{assert.equal(c.id,'approved-auto');trace.push('generate');return m;},
      {kind:'analysis',purpose:'translate_khmer',preferredModel:'auto'},
      {getKeyState:()=>state,canUseServerFreeAi:()=>true,now:()=>T0,onRotateKey:e=>{activated=e.toKeyId;}});
    assert.equal(result,'gemini-3.5-flash-lite');assert.equal(activated,'approved-auto');
    assert.deepEqual(trace,['gemini-quota-status','gemini-quota-status','gemini-reserve','generate']);
  }finally{globalThis.fetch=original;setFreeAiProviderAvailability(null);clearAllKeyModelQuotas();}
});

test('initial managed selection never chooses a project automatically when multiple projects are registered',async()=>{
  setStrictManagedProjectLock(true);
  const state:ApiKeyState={activeKeyId:SYSTEM_KEY_ID,autoRotateOn429:true,systemKeyMeta:{...DEFAULT_SYSTEM_KEY_META},keys:[{id:'one',label:'One',key:'key-one',status:'ready',addedAt:'2026-01-01'}]};
  const original=globalThis.fetch;let calls=0;
  setFreeAiProviderAvailability({geminiManagedQuota:true});
  globalThis.fetch=(async()=>jsonResponse({managed:false,source:'unknown',selectionRequired:true})) as typeof fetch;
  try{
    await assert.rejects(()=>executeWithProPriorityAcrossKeys(async()=>{calls++;return '';},{kind:'analysis',purpose:'translate_khmer'},
      {getKeyState:()=>state,canUseServerFreeAi:()=>true,now:()=>T0}),(e:unknown)=>e instanceof StudioApiError&&e.code==='GEMINI_BUDGET_UNKNOWN_PROJECT');
    assert.equal(calls,0);
  }finally{resetStrictManagedProjectLockForTesting();globalThis.fetch=original;setFreeAiProviderAvailability(null);}
});

test('executeWithProPriorityAcrossKeys jumps straight to a ready key when the first 10 keys are still cooling down, and promotes it to activeKeyId', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetKeyLoadTracker();
  resetRoundRobinKeyCursor();
  setServerHasSystemApiKey(false);

  const coolingKeys = Array.from({ length: 10 }, (_, idx) => ({
    id: `k${idx + 1}`,
    label: `Key #${idx + 1}`,
    key: `AIzaSyCoolingPoolKey${String(idx + 1).padStart(10, '0')}`,
    addedAt: '2026-01-01',
    status: 'cooldown' as const,
    // Still cooling: expires well after T0 (staggered so cooldownUntil ordering is exercised)
    cooldownUntil: T0 + 60_000 + idx * 1_000,
  }));
  const readyKeys = [
    { id: 'k11', label: 'Key #11', key: 'AIzaSyReadyPoolKey0000000011', addedAt: '2026-01-11', status: 'ready' as const },
    { id: 'k12', label: 'Key #12', key: 'AIzaSyReadyPoolKey0000000012', addedAt: '2026-01-12', status: 'ready' as const },
  ];

  let state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [...coolingKeys, ...readyKeys],
  };

  const attempts: string[] = [];
  const rotations: KeyRotationEvent[] = [];

  const out = await executeWithProPriorityAcrossKeys(
    async (candidate, model) => {
      attempts.push(candidate.id);
      return { keyId: candidate.id, model };
    },
    { kind: 'analysis', purpose: 'analyze_short_combined', preferredModel: 'auto' },
    {
      getKeyState: () => state,
      onRotateKey: (ev) => {
        rotations.push(ev);
        state = { ...state, activeKeyId: ev.toKeyId };
      },
      now: () => T0,
      sleep: async () => {},
    }
  );

  // Attempt #1 must already land on a ready key — no cooling key is ever called
  assert.equal(attempts.length, 1);
  assert.ok(['k11', 'k12'].includes(attempts[0]), `attempt #1 used ${attempts[0]}`);
  assert.equal(out.keyId, attempts[0]);

  // activeKeyId is promoted from the cooling k1 to the key that actually succeeded
  assert.equal(state.activeKeyId, attempts[0]);
  const lastRotation = rotations[rotations.length - 1];
  assert.ok(lastRotation, 'expected an onRotateKey event');
  assert.equal(lastRotation.fromKeyId, 'k1');
  assert.equal(lastRotation.toKeyId, attempts[0]);
});

test('translateVietnameseToKhmer serves identical requests from bounded LRU cache with 0 extra Gemini calls', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  clearTranslateScriptCacheForTesting();
  resetPreferGroqLlmOffloadForTesting();
  resetDailyQuotaTracker();
  resetKeyLoadTracker();
  resetRoundRobinKeyCursor();
  setServerHasSystemApiKey(false);

  const state: ApiKeyState = {
    activeKeyId: 'k-cache',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      {
        id: 'k-cache',
        label: 'Cache Key',
        key: 'AIzaSyCacheTestKey00000000001',
        addedAt: '2026-01-01',
        status: 'ready',
      },
    ],
  };

  let geminiCalls = 0;
  const mockFactory: ClientGeminiFactory = () =>
    ({
      models: {
        generateContent: async () => {
          geminiCalls += 1;
          return {
            text: JSON.stringify({
              title: 'Quảng cáo trà',
              contextSummary: 'Bán hàng',
              lines: [
                {
                  characterName: 'Người bán',
                  khmerText: 'សួស្តីបងប្អូន',
                  vietnameseMeaning: 'Xin chào mọi người',
                  emotion: 'vui vẻ',
                },
              ],
            }),
          };
        },
        list: async () => ({ page: [] }),
      },
    }) as unknown as ReturnType<ClientGeminiFactory>;

  setClientGeminiFactoryForTesting(mockFactory);
  registerApiKeyExecutionContext({
    getKeyState: () => state,
    onRotateKey: () => {},
  });

  try {
    const first = await translateVietnameseToKhmer('Xin chào mọi người', 'market_sales', 'single');
    assert.equal(geminiCalls, 1);
    assert.equal(first.lines.length, 1);

    // Mutate caller copy to confirm cached entry is isolated
    first.lines[0].khmerText = 'MUTATED';

    const second = await translateVietnameseToKhmer('Xin chào mọi người', 'market_sales', 'single');
    assert.equal(geminiCalls, 1, 'second identical call must hit LRU cache');
    assert.equal(second.lines[0].khmerText, 'សួស្តីបងប្អូន');

    const quota = getDailyQuotaSnapshot();
    assert.equal(quota.geminiCallsToday, 1);
    assert.equal(quota.cacheSavedToday, 1);
    assert.equal(quota.offloadRatioPct, 50);
  } finally {
    setClientGeminiFactoryForTesting(null);
    registerApiKeyExecutionContext({
      getKeyState: () => ({
        activeKeyId: SYSTEM_KEY_ID,
        autoRotateOn429: true,
        systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
        keys: [],
      }),
    });
    clearTranslateScriptCacheForTesting();
    resetPreferGroqLlmOffloadForTesting();
  }
});

test('translateVietnameseToKhmer offloads to Groq LLM when preferGroqLlmOffload is enabled and rescues Gemini 429 when disabled', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  clearTranslateScriptCacheForTesting();
  resetPreferGroqLlmOffloadForTesting();
  resetDailyQuotaTracker();
  resetKeyLoadTracker();
  resetRoundRobinKeyCursor();
  setServerHasSystemApiKey(false);

  const state: ApiKeyState = {
    activeKeyId: 'k-groq-test',
    autoRotateOn429: true,
    groqApiKey: 'gsk_test_groq_offload_key_1234567890',
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      {
        id: 'k-groq-test',
        label: 'Key 1',
        key: 'AIzaSyGroqOffloadTestKey00001',
        addedAt: '2026-01-01',
        status: 'ready',
      },
    ],
  };

  let geminiCalls = 0;
  let groqCalls = 0;
  const origFetch = globalThis.fetch;

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('api.groq.com/openai/v1/chat/completions')) {
      groqCalls += 1;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  title: 'Groq Khmer',
                  contextSummary: 'Offload',
                  detectedVoiceMode: 'single',
                  characters: [
                    { name: 'MC', role: 'Host', gender: 'female', ageGroup: 'adult', voiceName: 'Kore', actingNote: 'Tự nhiên' },
                  ],
                  lines: [
                    {
                      characterName: 'MC',
                      khmerText: 'សួស្តីមិត្តភក្តិទាំងអស់គ្នា',
                      vietnameseMeaning: 'Xin chào các bạn',
                      emotion: 'vui vẻ',
                      voiceSpeed: 1,
                    },
                  ],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return origFetch(input);
  }) as typeof fetch;

  const mockFactory: ClientGeminiFactory = () =>
    ({
      models: {
        generateContent: async () => {
          geminiCalls += 1;
          const err = new Error('RESOURCE_EXHAUSTED: 429 quota exceeded');
          (err as unknown as { status: number }).status = 429;
          throw err;
        },
        list: async () => ({ page: [] }),
      },
    }) as unknown as ReturnType<ClientGeminiFactory>;

  setClientGeminiFactoryForTesting(mockFactory);
  registerApiKeyExecutionContext({
    getKeyState: () => state,
    onRotateKey: () => {},
    sleep: async () => {},
  });

  try {
    // Mode A: preferGroqLlmOffload ON -> 0 Gemini calls!
    setPreferGroqLlmOffload(true);
    const offloadRes = await translateVietnameseToKhmer('Xin chào các bạn', 'market_sales', 'single');
    assert.equal(geminiCalls, 0, 'proactive Groq LLM offload must spend 0 Gemini RPD');
    assert.equal(groqCalls, 1);
    assert.match(offloadRes.modelUsed || '', /^groq\//);
    assert.equal(offloadRes.lines[0].khmerText, 'សួស្តីមិត្តភក្តិទាំងអស់គ្នា');

    // Mode B: preferGroqLlmOffload OFF -> tries Gemini first, then rescues via Groq LLM on 429!
    clearTranslateScriptCacheForTesting();
    setPreferGroqLlmOffload(false);
    const rescueRes = await translateVietnameseToKhmer('Xin chào lần hai', 'market_sales', 'single');
    assert.ok(geminiCalls >= 1, 'default mode must attempt Gemini first');
    assert.equal(groqCalls, 2, 'Groq LLM must rescue after Gemini 429');
    assert.match(rescueRes.modelUsed || '', /^groq\//);
  } finally {
    globalThis.fetch = origFetch;
    setClientGeminiFactoryForTesting(null);
    registerApiKeyExecutionContext({
      getKeyState: () => ({
        activeKeyId: SYSTEM_KEY_ID,
        autoRotateOn429: true,
        systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
        keys: [],
      }),
    });
    clearTranslateScriptCacheForTesting();
    resetPreferGroqLlmOffloadForTesting();
  }
});

test('translateTranscriptToKhmer keeps Gemini first when inferCharactersFromTranscript is true (protects 1-4 speaker detection), but offloads diarized transcripts when preferGroqLlmOffload is ON', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetPreferGroqLlmOffloadForTesting();
  resetDailyQuotaTracker();
  resetKeyLoadTracker();
  resetRoundRobinKeyCursor();
  setServerHasSystemApiKey(false);

  const state: ApiKeyState = {
    activeKeyId: 'k-trans-guard',
    autoRotateOn429: true,
    groqApiKey: 'gsk_test_groq_transcript_key_1234567890',
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      {
        id: 'k-trans-guard',
        label: 'Key 1',
        key: 'AIzaSyTransGuardTestKey00001',
        addedAt: '2026-01-01',
        status: 'ready',
      },
    ],
  };

  let geminiCalls = 0;
  let groqCalls = 0;
  const origFetch = globalThis.fetch;

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('api.groq.com/openai/v1/chat/completions')) {
      groqCalls += 1;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  title: 'Đã tách vai',
                  contextSummary: 'Hội thoại 2 người',
                  translations: [
                    { i: 0, km: 'សួស្តីបង', vi: 'Chào anh', em: 'vui vẻ' },
                    { i: 1, km: 'បាទ សួស្តីអូន', vi: 'Chào em', em: 'tự nhiên' },
                  ],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return origFetch(input);
  }) as typeof fetch;

  const mockFactory: ClientGeminiFactory = () =>
    ({
      models: {
        generateContent: async () => {
          geminiCalls += 1;
          return {
            text: JSON.stringify({
              detectedMode: 'duo',
              speakerCount: 2,
              title: 'Gemini Detected',
              contextSummary: '2 nhân vật',
              characters: [
                { id: 'spk_1', name: 'A', gender: 'male', ageGroup: 'adult' },
                { id: 'spk_2', name: 'B', gender: 'female', ageGroup: 'adult' },
              ],
              segments: [
                { speakerId: 'spk_1', startTime: '00:00.0', endTime: '00:02.0', khmerText: 'សួស្តីបង', vietnameseText: 'Chào anh' },
                { speakerId: 'spk_2', startTime: '00:02.2', endTime: '00:04.0', khmerText: 'បាទ សួស្តីអូន', vietnameseText: 'Chào em' },
              ],
            }),
          };
        },
        list: async () => ({ page: [] }),
      },
    }) as unknown as ReturnType<ClientGeminiFactory>;

  setClientGeminiFactoryForTesting(mockFactory);
  registerApiKeyExecutionContext({
    getKeyState: () => state,
    onRotateKey: () => {},
  });
  setPreferGroqLlmOffload(true);

  const diarizedTranscript = {
    detectedMode: 'duo' as const,
    speakerCount: 2,
    speakersSummary: '2 người nói',
    detectedLanguage: 'vi',
    title: 'Test',
    contextSummary: 'Test',
    characters: [
      { id: 'spk_1', name: 'Nam', gender: 'male', ageGroup: 'adult' },
      { id: 'spk_2', name: 'Nữ', gender: 'female', ageGroup: 'adult' },
    ],
    segments: [
      { p: 'spk_1', s: '00:00.0', e: '00:02.0', v: 'Chào anh' },
      { p: 'spk_2', s: '00:02.2', e: '00:04.0', v: 'Chào em' },
    ],
    modelUsed: 'gemini-2.5-flash',
  };

  try {
    // 1. Multi-speaker inference needed -> MUST keep Gemini first even when preferGroqLlmOffload=true
    await translateTranscriptToKhmer({
      transcript: diarizedTranscript,
      context: 'market_sales',
      inferCharactersFromTranscript: true,
    });
    assert.equal(geminiCalls, 1, 'multi-speaker inference must still run on Gemini proactively');
    assert.equal(groqCalls, 0);

    // 2. Speakers already diarized -> offloads proactively to Groq LLM (0 extra Gemini calls)
    const offloaded = await translateTranscriptToKhmer({
      transcript: diarizedTranscript,
      context: 'market_sales',
      inferCharactersFromTranscript: false,
    });
    assert.equal(geminiCalls, 1, 'diarized transcript must not burn extra Gemini RPD when Groq offload is ON');
    assert.equal(groqCalls, 1);
    assert.equal(offloaded.segments?.[0].speakerId, 'spk_1');
    assert.equal(offloaded.segments?.[1].speakerId, 'spk_2');
  } finally {
    globalThis.fetch = origFetch;
    setClientGeminiFactoryForTesting(null);
    registerApiKeyExecutionContext({
      getKeyState: () => ({
        activeKeyId: SYSTEM_KEY_ID,
        autoRotateOn429: true,
        systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
        keys: [],
      }),
    });
    resetPreferGroqLlmOffloadForTesting();
  }
});

test('autoCastCharacters & translateVietnameseToKhmer rotate across Groq Key Pool on 429 and rescue Gemini 429', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  clearTranslateScriptCacheForTesting();
  resetPreferGroqLlmOffloadForTesting();
  resetGroqKeyCooldownsForTesting();
  resetDailyQuotaTracker();
  resetKeyLoadTracker();
  resetRoundRobinKeyCursor();
  setServerHasSystemApiKey(false);

  const groqKey1 = 'gsk_StudioPoolGroqKeyOne111111111';
  const groqKey2 = 'gsk_StudioPoolGroqKeyTwo222222222';
  const state: ApiKeyState = {
    activeKeyId: 'k-groq-pool',
    autoRotateOn429: true,
    groqApiKey: groqKey1,
    groqApiKeys: [groqKey1, groqKey2],
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      {
        id: 'k-groq-pool',
        label: 'Gemini 1',
        key: 'AIzaSyGroqPoolGeminiKey00001',
        addedAt: '2026-01-01',
        status: 'ready',
      },
    ],
  };

  let geminiCalls = 0;
  const groqAuthHeaders: string[] = [];
  const origFetch = globalThis.fetch;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('api.groq.com/openai/v1/chat/completions')) {
      const auth = (init?.headers as Record<string, string>)?.Authorization ?? '';
      groqAuthHeaders.push(auth);
      if (auth.includes(groqKey1)) {
        return new Response(JSON.stringify({ error: { message: 'rate limit' } }), { status: 429 });
      }
      const bodyStr = String(init?.body || '');
      if (bodyStr.includes('characterNames') || bodyStr.includes('castingRationale')) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    castingRationale: 'Groq Pool Cast',
                    relationship: 'Bán hàng',
                    characters: [
                      { name: 'Anh A', socialRole: 'MC', gender: 'Nam', ageGroup: 'Trung niên', voiceId: 'Puck', actingDirection: 'Ấm áp' },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  title: 'Pool Rotation OK',
                  contextSummary: 'Test',
                  detectedVoiceMode: 'single',
                  characters: [{ name: 'MC', role: 'MC', gender: 'female', ageGroup: 'adult', voiceName: 'Kore', actingNote: 'Vui' }],
                  lines: [{ characterName: 'MC', khmerText: 'សួស្តីបងប្អូន', vietnameseMeaning: 'Xin chào', emotion: 'vui', voiceSpeed: 1 }],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return origFetch(input, init);
  }) as typeof fetch;

  setClientGeminiFactoryForTesting((() => ({
    models: {
      generateContent: async () => {
        geminiCalls += 1;
        const err = new Error('RESOURCE_EXHAUSTED: 429 quota exceeded');
        (err as unknown as { status: number }).status = 429;
        throw err;
      },
      list: async () => ({ page: [] }),
    },
  })) as unknown as ClientGeminiFactory);

  registerApiKeyExecutionContext({
    getKeyState: () => state,
    onRotateKey: () => {},
    sleep: async () => {},
  });

  try {
    // 1. translateVietnameseToKhmer with preferGroqLlmOffload=true rotates Groq Key #1 (429) -> Key #2 (200) with 0 Gemini calls
    setPreferGroqLlmOffload(true);
    const transRes = await translateVietnameseToKhmer('Xin chào từ pool', 'market_sales', 'single');
    assert.equal(geminiCalls, 0);
    assert.match(transRes.modelUsed || '', /^groq\//);
    assert.ok(groqAuthHeaders.some((h) => h.includes(groqKey1)));
    assert.ok(groqAuthHeaders.some((h) => h.includes(groqKey2)));

    // 2. autoCastCharacters with preferGroqLlmOffload=true uses cooled-aware Groq Key #2 directly (0 Gemini calls)
    const castOffload = await autoCastCharacters(
      [
        {
          id: 'l1',
          characterId: 'c1',
          characterName: 'Anh A',
          khmerText: 'សួស្តីបងប្អូន',
          vietnameseMeaning: 'Xin chào',
          emotion: 'Vui vẻ',
          actingNote: 'Ấm áp',
        },
      ],
      'market_sales',
      'single',
      ['Anh A']
    );
    assert.equal(geminiCalls, 0);
    assert.equal(castOffload.characters[0].voiceId, 'Puck');

    // 3. autoCastCharacters with preferGroqLlmOffload=false tries Gemini first, then rescues via Groq LLM on 429
    setPreferGroqLlmOffload(false);
    const castRescue = await autoCastCharacters(
      [
        {
          id: 'l1',
          characterId: 'c1',
          characterName: 'Anh A',
          khmerText: 'សួស្តីបងប្អូន',
          vietnameseMeaning: 'Xin chào',
          emotion: 'Vui vẻ',
          actingNote: 'Ấm áp',
        },
      ],
      'market_sales',
      'single',
      ['Anh A']
    );
    assert.ok(geminiCalls >= 1);
    assert.equal(castRescue.characters[0].voiceId, 'Puck');
  } finally {
    globalThis.fetch = origFetch;
    setClientGeminiFactoryForTesting(null);
    registerApiKeyExecutionContext({
      getKeyState: () => ({
        activeKeyId: SYSTEM_KEY_ID,
        autoRotateOn429: true,
        systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
        keys: [],
      }),
    });
    clearTranslateScriptCacheForTesting();
    resetPreferGroqLlmOffloadForTesting();
    resetGroqKeyCooldownsForTesting();
  }
});

test('synthesizeSingleLineTts & synthesizeMultiSpeakerTts offload to Personal Azure Speech F0 BYOK when preferred and rescue on Gemini 429 when off', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetPreferPersonalAzureTtsForTesting();
  resetDailyQuotaTracker();
  resetKeyLoadTracker();
  resetRoundRobinKeyCursor();
  setServerHasSystemApiKey(false);
  setFreeAiProviderAvailability({ azureSpeech: false, azureTranslate: false });

  const state: ApiKeyState = {
    activeKeyId: 'k-azure-byok',
    autoRotateOn429: true,
    azureSpeechKey: 'abcdef1234567890abcdef1234567890',
    azureSpeechRegion: 'southeastasia',
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      {
        id: 'k-azure-byok',
        label: 'Gemini Key',
        key: 'AIzaSyAzureByokGeminiKey00001',
        addedAt: '2026-01-01',
        status: 'ready',
      },
    ],
  };

  let geminiCalls = 0;
  let azureCalls = 0;
  const origFetch = globalThis.fetch;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('southeastasia.tts.speech.microsoft.com/cognitiveservices/v1')) {
      azureCalls += 1;
      const headers = init?.headers as Record<string, string>;
      assert.equal(headers['Ocp-Apim-Subscription-Key'], state.azureSpeechKey);
      const fakePcm = new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08]);
      return new Response(fakePcm, { status: 200, headers: { 'Content-Type': 'audio/pcm' } });
    }
    return origFetch(input, init);
  }) as typeof fetch;

  setClientGeminiFactoryForTesting((() => ({
    models: {
      generateContent: async () => {
        geminiCalls += 1;
        const err = new Error('RESOURCE_EXHAUSTED: 429 quota exceeded');
        (err as unknown as { status: number }).status = 429;
        throw err;
      },
      list: async () => ({ page: [] }),
    },
  })) as unknown as ClientGeminiFactory);

  registerApiKeyExecutionContext({
    getKeyState: () => state,
    onRotateKey: () => {},
    sleep: async () => {},
  });

  try {
    // 1. preferPersonalAzureTts=true -> Single-line TTS runs directly on personal Azure (0 Gemini calls)
    setPreferPersonalAzureTts(true);
    const singleOffload = await synthesizeSingleLineTts({
      text: 'សួស្តីបងប្អូនទាំងអស់គ្នា',
      voiceName: 'Kore',
      gender: 'female',
    });
    assert.equal(geminiCalls, 0, 'Proactive personal Azure TTS must spend 0 Gemini TTS RPD');
    assert.equal(azureCalls, 1);
    assert.equal(singleOffload.mimeType, 'audio/pcm;rate=24000');
    assert.match(singleOffload.modelUsed || '', /azure-speech-byok/);

    // 2. preferPersonalAzureTts=true -> Multi-speaker TTS runs directly on personal Azure (0 Gemini calls)
    const multiOffload = await synthesizeMultiSpeakerTts({
      lines: [
        { speaker: 'A', text: 'សួស្តី!' },
        { speaker: 'B', text: 'បាទ សួស្តី!' },
      ],
      speakers: [
        { speaker: 'A', voiceName: 'Kore', gender: 'female' },
        { speaker: 'B', voiceName: 'Puck', gender: 'male' },
      ],
    });
    assert.equal(geminiCalls, 0);
    assert.equal(azureCalls, 2);
    assert.ok(multiOffload.audioBase64.length > 0);

    // 3. preferPersonalAzureTts=false -> Gemini TTS runs first, then personal Azure rescues on Gemini 429!
    setPreferPersonalAzureTts(false);
    const singleRescue = await synthesizeSingleLineTts({
      text: 'អរគុណច្រើនណាស់',
      voiceName: 'Puck',
      gender: 'male',
    });
    assert.ok(geminiCalls >= 1, 'Default mode must attempt Gemini TTS first');
    assert.equal(azureCalls, 3, 'Personal Azure BYOK must rescue after Gemini TTS 429');
    assert.match(singleRescue.modelUsed || '', /azure-speech-byok/);
  } finally {
    globalThis.fetch = origFetch;
    setClientGeminiFactoryForTesting(null);
    registerApiKeyExecutionContext({
      getKeyState: () => ({
        activeKeyId: SYSTEM_KEY_ID,
        autoRotateOn429: true,
        systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
        keys: [],
      }),
    });
    resetPreferPersonalAzureTtsForTesting();
    resetDailyQuotaTracker();
  }
});

test('executeWithProPriorityAcrossKeys jumps past 12 quota-exhausted keys to ready Key #13 on the SAME optimal model and promotes activeKeyId', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetKeyLoadTracker();
  resetRoundRobinKeyCursor();
  setServerHasSystemApiKey(false);

  const keys = Array.from({ length: 15 }, (_, idx) => ({
    id: `k_${idx + 1}`,
    label: `Key #${idx + 1}`,
    key: `AIzaSyLargePoolQuotaKey${String(idx + 1).padStart(4, '0')}`,
    addedAt: '2026-01-01T00:00:00Z',
    status: 'ready' as const,
  }));

  let state: ApiKeyState = {
    activeKeyId: 'k_1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys,
  };
  const rotatedTo: string[] = [];
  const calledPairs: string[] = [];

  try {
    const res = await executeWithProPriorityAcrossKeys(
      async (candidate, model) => {
        calledPairs.push(`${candidate.id}::${model}`);
        const keyNum = Number(candidate.id.split('_')[1]);
        if (keyNum <= 12) {
          throw new StudioApiError({
            message: '429 GenerateRequestsPerDayPerProjectPerModel exhausted',
            status: 429,
            isRateLimit: true,
            rawError: 'RESOURCE_EXHAUSTED: GenerateRequestsPerDayPerProjectPerModel',
            modelAttempted: model,
          });
        }
        return { keyId: candidate.id, model };
      },
      { kind: 'tts', purpose: 'tts_main', preferredModel: 'auto' },
      {
        getKeyState: () => state,
        onRotateKey: (ev) => {
          state = { ...state, activeKeyId: ev.toKeyId };
          rotatedTo.push(ev.toKeyId);
        },
        now: () => T0,
        sleep: async () => {},
      }
    );

    assert.equal(res.keyId, 'k_13', 'Must keep jumping past 12 exhausted keys to reach ready Key #13');
    assert.equal(res.model, 'gemini-3.8-flash-tts', 'Must stay on optimal primary model while ready keys remain');
    assert.equal(calledPairs.length, 13);
    assert.equal(state.activeKeyId, 'k_13', 'activeKeyId must advance to working Key #13');
    assert.equal(rotatedTo[rotatedTo.length - 1], 'k_13');
  } finally {
    clearAllKeyModelQuotas();
  }
});

test('synthesizeMultiSpeakerTts selects gemini-2.5-flash-preview-tts first (no speechMetadata) and falls back to gemini-3.8-flash-tts with per-part speechMetadata.speaker', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetPreferPersonalAzureTtsForTesting();
  resetKeyLoadTracker();
  resetRoundRobinKeyCursor();
  setServerHasSystemApiKey(false);
  setFreeAiProviderAvailability({ azureSpeech: false, azureTranslate: false });

  const state: ApiKeyState = {
    activeKeyId: 'k-ms-1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      {
        id: 'k-ms-1',
        label: 'Key 1',
        key: 'AIzaSyMultiSpeakerKey000001',
        addedAt: '2026-01-01',
        status: 'ready',
      },
    ],
  };

  const capturedCalls: Array<{ model: string; contents: unknown }> = [];
  setClientGeminiFactoryForTesting((() => ({
    models: {
      list: async () => createAsyncIterable([]),
      generateContent: async (args: { model: string; contents: unknown }) => {
        capturedCalls.push({ model: args.model, contents: args.contents });
        if (args.model === 'gemini-2.5-flash-preview-tts') {
          const err = new Error('RESOURCE_EXHAUSTED: 429 quota exceeded');
          (err as unknown as { status: number }).status = 429;
          throw err;
        }
        // Simulate live Google gemini-3.8-* requirement: reject if speechMetadata.speaker is missing!
        const parts = ((args.contents as Array<{ parts?: Array<{ speechMetadata?: { speaker?: string } }> }>)[0]?.parts ?? []);
        assert.ok(
          parts.length === 2 &&
            parts[0].speechMetadata?.speaker === 'Nam' &&
            parts[1].speechMetadata?.speaker === 'Nu',
          `gemini-3.8-* multi-speaker MUST specify speechMetadata.speaker on each part, got: ${JSON.stringify(args.contents)}`
        );
        return {
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [
                  {
                    inlineData: {
                      mimeType: 'audio/wav',
                      data: makeMockWavBase64(64),
                    },
                  },
                ],
              },
            },
          ],
        };
      },
    },
    files: { upload: async () => ({}), get: async () => ({}), delete: async () => ({}) },
  })) as unknown as ClientGeminiFactory);

  registerApiKeyExecutionContext({
    getKeyState: () => state,
    onRotateKey: () => {},
    now: () => T0,
    sleep: async () => {},
  });

  try {
    const out = await synthesizeMultiSpeakerTts({
      lines: [
        { speaker: 'Nam', text: 'សួស្តីបង!' },
        { speaker: 'Nu', text: 'ចាស៎ សួស្តី!' },
      ],
      speakers: [
        { speaker: 'Nam', voiceName: 'Puck', gender: 'male' },
        { speaker: 'Nu', voiceName: 'Kore', gender: 'female' },
      ],
      ttsModel: 'auto',
    });

    assert.equal(capturedCalls[0].model, 'gemini-2.5-flash-preview-tts');
    assert.equal(
      JSON.stringify(capturedCalls[0].contents).includes('speechMetadata'),
      false,
      'gemini-2.5-flash-preview-tts must NOT send speechMetadata'
    );
    assert.equal(out.modelUsed, 'gemini-3.8-flash-tts');
    assert.equal(out.mimeType, 'audio/wav');
  } finally {
    setClientGeminiFactoryForTesting(null);
    registerApiKeyExecutionContext({
      getKeyState: () => ({
        activeKeyId: SYSTEM_KEY_ID,
        autoRotateOn429: true,
        systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
        keys: [],
      }),
    });
    clearAllKeyModelQuotas();
  }
});

test('Batch preflight (beginGeminiManagedVideoJob) rotates to outside ready personal key instead of pausing when registered project exhausts TTS RPD', async () => {
  clearAllKeyModelQuotas();
  resetKeyLoadTracker();
  resetStrictManagedProjectLockForTesting();
  const { geminiKeyFingerprint } = await import('./studioApi');
  const managedHash = await geminiKeyFingerprint('AIzaSyManagedExhausted0001');

  let state: ApiKeyState = {
    activeKeyId: 'managed-1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      { id: 'managed-1', label: 'Project 1 (0/10 TTS)', key: 'AIzaSyManagedExhausted0001', status: 'ready', addedAt: '2026-01-01' },
      { id: 'personal-2', label: 'Personal Key #2', key: 'AIzaSyPersonalBackup000002', status: 'ready', addedAt: '2026-01-02' },
    ],
  };

  const originalFetch = globalThis.fetch;
  setFreeAiProviderAvailability({ geminiManagedQuota: true });
  globalThis.fetch = (async () =>
    jsonResponse({
      managed: true,
      source: 'app_budget_estimate',
      matchingKeySha256: [managedHash],
      models: [
        { model: 'gemini-3.5-flash-lite', rpd: 500, rpm: 15, remainingDay: 499, remainingMinute: 15 },
        { model: 'gemini-3.8-flash-tts', rpd: 10, rpm: 3, remainingDay: 0, remainingMinute: 3 },
        { model: 'gemini-3.8-flash-lite-tts', rpd: 10, rpm: 3, remainingDay: 0, remainingMinute: 3 },
      ],
    })) as typeof fetch;

  const rotatedTo: string[] = [];
  registerApiKeyExecutionContext({
    getKeyState: () => state,
    canUseServerFreeAi: () => true,
    onRotateKey: (ev) => {
      rotatedTo.push(ev.toKeyId);
      state = { ...state, activeKeyId: ev.toKeyId };
    },
    now: () => T0,
    sleep: async () => {},
  });

  try {
    const admission = await beginGeminiManagedVideoJob('batch-job-1');
    assert.equal(admission.pauseReason, undefined, 'Batch must NOT pause when outside ready personal keys exist');
    assert.equal(state.activeKeyId, 'personal-2');
    assert.deepEqual(rotatedTo, ['personal-2']);
  } finally {
    globalThis.fetch = originalFetch;
    setFreeAiProviderAvailability(null);
    resetStrictManagedProjectLockForTesting();
    registerApiKeyExecutionContext({
      getKeyState: () => ({
        activeKeyId: SYSTEM_KEY_ID,
        autoRotateOn429: true,
        systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
        keys: [],
      }),
    });
    clearAllKeyModelQuotas();
  }
});

test('Single video TTS automatically rotates out of exhausted registered project (0/10 TTS) to outside personal key instead of throwing app-side 429', async () => {
  clearAllKeyModelQuotas();
  resetKeyLoadTracker();
  resetStrictManagedProjectLockForTesting();
  const { geminiKeyFingerprint } = await import('./studioApi');
  const managedHash = await geminiKeyFingerprint('AIzaSyManagedExhaustedTts1');

  let state: ApiKeyState = {
    activeKeyId: 'managed-1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      { id: 'managed-1', label: 'Project 1 (0/10 TTS)', key: 'AIzaSyManagedExhaustedTts1', status: 'ready', addedAt: '2026-01-01' },
      { id: 'personal-2', label: 'Personal Key #2', key: 'AIzaSyPersonalTtsBackup002', status: 'ready', addedAt: '2026-01-02' },
      { id: 'personal-3', label: 'Personal Key #3', key: 'AIzaSyPersonalTtsBackup003', status: 'ready', addedAt: '2026-01-03' },
    ],
  };

  const originalFetch = globalThis.fetch;
  setFreeAiProviderAvailability({ geminiManagedQuota: true });
  globalThis.fetch = (async () =>
    jsonResponse({
      managed: true,
      source: 'app_budget_estimate',
      matchingKeySha256: [managedHash],
      models: [
        { model: 'gemini-3.5-flash-lite', rpd: 500, rpm: 15, remainingDay: 499, remainingMinute: 15 },
        { model: 'gemini-3.8-flash-tts', rpd: 10, rpm: 3, remainingDay: 0, remainingMinute: 3 },
        { model: 'gemini-3.8-flash-lite-tts', rpd: 10, rpm: 3, remainingDay: 0, remainingMinute: 3 },
      ],
    })) as typeof fetch;

  const executed: string[] = [];
  try {
    const result = await executeWithProPriorityAcrossKeys(
      async (candidate, model) => {
        executed.push(`${candidate.id}::${model}`);
        return { keyId: candidate.id, model };
      },
      { kind: 'tts', purpose: 'tts_main', preferredModel: 'auto' },
      {
        getKeyState: () => state,
        canUseServerFreeAi: () => true,
        onRotateKey: (ev) => {
          state = { ...state, activeKeyId: ev.toKeyId };
        },
        now: () => T0,
        sleep: async () => {},
      }
    );
    assert.equal(result.keyId, 'personal-2');
    assert.equal(state.activeKeyId, 'personal-2');
    assert.equal(executed.length, 1);
    assert.ok(executed[0].startsWith('personal-2::'));
  } finally {
    globalThis.fetch = originalFetch;
    setFreeAiProviderAvailability(null);
    resetStrictManagedProjectLockForTesting();
    clearAllKeyModelQuotas();
  }
});

test('Unregistered personal BYOK customer runs freely in default flexible mode even when server enables geminiManagedQuota', async () => {
  clearAllKeyModelQuotas();
  resetKeyLoadTracker();
  resetStrictManagedProjectLockForTesting();

  const state: ApiKeyState = {
    activeKeyId: 'customer-byok',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      { id: 'customer-byok', label: 'Customer Key', key: 'AIzaSyCustomerOwnKey000001', status: 'ready', addedAt: '2026-01-01' },
    ],
  };

  const originalFetch = globalThis.fetch;
  setFreeAiProviderAvailability({ geminiManagedQuota: true });
  globalThis.fetch = (async () =>
    jsonResponse({ managed: false, source: 'unknown' })) as typeof fetch;

  setClientGeminiFactoryForTesting((() => ({
    models: {
      get: async () => ({}),
      generateContent: async () => ({ text: 'OK' }),
    },
  })) as unknown as ClientGeminiFactory);
  registerApiKeyExecutionContext({
    getKeyState: () => state,
    canUseServerFreeAi: () => true,
    now: () => T0,
    sleep: async () => {},
  });

  try {
    const out = await executeWithProPriorityAcrossKeys(
      async (candidate, model) => ({ keyId: candidate.id, model }),
      { kind: 'analysis', purpose: 'translate_khmer', preferredModel: 'auto' },
      { getKeyState: () => state, canUseServerFreeAi: () => true, now: () => T0, sleep: async () => {} }
    );
    assert.equal(out.keyId, 'customer-byok');

    // Manual generation probe on an unregistered personal key must also work when strict lock is off
    const probe = await testGeminiApiKey('AIzaSyCustomerOwnKey000001', undefined, 'gemini-3.5-flash-lite');
    assert.equal(probe.ok, true);
  } finally {
    globalThis.fetch = originalFetch;
    setClientGeminiFactoryForTesting(null);
    setFreeAiProviderAvailability(null);
    resetStrictManagedProjectLockForTesting();
    registerApiKeyExecutionContext({
      getKeyState: () => ({
        activeKeyId: SYSTEM_KEY_ID,
        autoRotateOn429: true,
        systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
        keys: [],
      }),
    });
    clearAllKeyModelQuotas();
  }
});

test('Flexible multi-key BYOK rotates past a project-wide regional zero-quota key to a healthy personal key on another project', async () => {
  clearAllKeyModelQuotas();
  resetKeyLoadTracker();
  resetStrictManagedProjectLockForTesting();
  setServerHasSystemApiKey(false);

  let state: ApiKeyState = {
    activeKeyId: 'blocked-proj',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      { id: 'blocked-proj', label: 'Blocked Project Key', key: 'AIzaSyBlockedProjKey000001', status: 'ready', addedAt: '2026-01-01' },
      { id: 'healthy-proj', label: 'Healthy Project Key', key: 'AIzaSyHealthyProjKey000002', status: 'ready', addedAt: '2026-01-02' },
    ],
  };

  const rawZeroProject =
    '{"quota_limit_value":"0","quota_limit":"GenerateContentRequestsPerMinutePerProjectPerRegion","consumer":"projects/414020789593"}';
  const attempts: string[] = [];

  try {
    const out = await executeWithProPriorityAcrossKeys(
      async (candidate, model) => {
        attempts.push(candidate.id);
        if (candidate.id === 'blocked-proj') {
          throw new StudioApiError({
            status: 429,
            isRateLimit: true,
            message: 'Google 429',
            rawError: rawZeroProject,
            modelAttempted: model,
          });
        }
        return { keyId: candidate.id, model };
      },
      { kind: 'tts', purpose: 'tts_main', preferredModel: 'auto' },
      {
        getKeyState: () => state,
        onMarkKeyStatus: (keyId, status, opts) => {
          state = updatePoolKeyStatus(state, keyId, status, opts);
        },
        onRotateKey: (ev) => {
          state = { ...state, activeKeyId: ev.toKeyId };
        },
        now: () => T0,
        sleep: async () => {},
      }
    );

    assert.deepEqual(attempts, ['blocked-proj', 'healthy-proj']);
    assert.equal(out.keyId, 'healthy-proj');
    assert.equal(state.activeKeyId, 'healthy-proj');
    assert.equal(state.keys.find((k) => k.id === 'blocked-proj')?.status, 'cooldown');
  } finally {
    resetStrictManagedProjectLockForTesting();
    clearAllKeyModelQuotas();
  }
});

test('Large 73-key BYOK pool rotates past 55 rate-limited keys on the primary model and succeeds on Key #56', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetKeyLoadTracker();
  resetRoundRobinKeyCursor();
  resetStrictManagedProjectLockForTesting();
  setServerHasSystemApiKey(false);

  let state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: Array.from({ length: 73 }, (_, idx) => ({
      id: `k${idx + 1}`,
      label: `Key #${idx + 1}`,
      key: `AIzaSyLargeVaultPoolKey${String(idx + 1).padStart(6, '0')}`,
      addedAt: '2026-01-01',
      status: 'ready' as const,
    })),
  };

  let callCount = 0;
  try {
    const out = await executeWithProPriorityAcrossKeys(
      async (candidate, model) => {
        callCount += 1;
        const keyNum = Number(candidate.id.slice(1));
        if (keyNum <= 55) {
          throw new StudioApiError({
            status: 429,
            isRateLimit: true,
            message: '429 RESOURCE_EXHAUSTED',
            rawError: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier exceeded',
            modelAttempted: model,
          });
        }
        return { keyId: candidate.id, model };
      },
      { kind: 'tts', purpose: 'tts_main', preferredModel: 'auto' },
      {
        getKeyState: () => state,
        onRotateKey: (ev) => {
          state = { ...state, activeKeyId: ev.toKeyId };
        },
        now: () => T0,
        sleep: async () => {},
      }
    );

    assert.equal(out.keyId, 'k56');
    assert.equal(callCount, 56);
    assert.equal(state.activeKeyId, 'k56');
  } finally {
    resetStrictManagedProjectLockForTesting();
    clearAllKeyModelQuotas();
  }
});

test('Daily RPD 429 rotates seamlessly to Key #2, persists modelCooldowns until 00:00 Pacific Time across reloads, and auto-unlocks right after Pacific midnight', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetKeyLoadTracker();
  resetStrictManagedProjectLockForTesting();
  setServerHasSystemApiKey(false);

  const { updatePoolKeyModelCooldown } = await import('../utils/apiKeyManager');
  const { hydrateKeyModelCooldownsFromVault, CORE_TTS_QUOTA_MODELS, CORE_ANALYSIS_QUOTA_MODELS } =
    await import('../utils/geminiModelSelector');
  const { nextPacificQuotaResetMs } = await import('../utils/quotaReset');

  // 2026-12-25T06:00:00Z = 22:00 PST (2 hours before next Pacific midnight at 08:00:00Z)
  let currentNowMs = Date.parse('2026-12-25T06:00:00Z');
  const expectedResetMs = nextPacificQuotaResetMs(currentNowMs);

  let state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      { id: 'k1', label: 'Key #1', key: 'AIzaSyDailyPersistKey00001', addedAt: '2026-01-01', status: 'ready' },
      { id: 'k2', label: 'Key #2', key: 'AIzaSyDailyPersistKey00002', addedAt: '2026-01-02', status: 'ready' },
    ],
  };

  const calls: string[] = [];
  const ctx: Parameters<typeof executeWithProPriorityAcrossKeys>[2] = {
    getKeyState: () => state,
    onRotateKey: (ev) => {
      state = { ...state, activeKeyId: ev.toKeyId };
    },
    onMarkKeyStatus: (keyId, status, opts) => {
      state = updatePoolKeyStatus(state, keyId, status, opts);
    },
    onMarkKeyModelCooldown: (keyId, model, untilMs) => {
      state = updatePoolKeyModelCooldown(state, keyId, model, untilMs, currentNowMs);
    },
    now: () => currentNowMs,
    sleep: async () => {},
  };

  try {
    // 1. Key #1 hits daily RPD on TTS -> rotates seamlessly to Key #2 and persists modelCooldowns until Pacific midnight
    const first = await executeWithProPriorityAcrossKeys(
      async (candidate, model) => {
        calls.push(`${candidate.id}::${model}`);
        if (candidate.id === 'k1') {
          throw new StudioApiError({
            status: 429,
            isRateLimit: true,
            message: '429 RESOURCE_EXHAUSTED',
            rawError: 'Quota exceeded: GenerateRequestsPerDayPerProjectPerModel-FreeTier (RPD)',
            modelAttempted: model,
          });
        }
        return { keyId: candidate.id, model };
      },
      { kind: 'tts', purpose: 'tts_main', preferredModel: 'auto' },
      ctx
    );
    assert.equal(first.keyId, 'k2');
    const exhaustedModel = calls[0].split('::')[1];
    const storedUntil = state.keys.find((k) => k.id === 'k1')?.modelCooldowns?.[exhaustedModel];
    assert.ok(storedUntil && storedUntil >= expectedResetMs, 'RPD cooldownUntil must reach next Pacific midnight');

    // 2. Simulate full browser reload / login on another computer: clear RAM, re-hydrate from Cloud Vault state
    clearAllKeyModelQuotas();
    state = { ...state, activeKeyId: 'k1' };
    hydrateKeyModelCooldownsFromVault(state.keys, currentNowMs + 60_000);
    currentNowMs += 60_000; // Still before 00:00 Pacific

    const afterReloadCalls: string[] = [];
    const second = await executeWithProPriorityAcrossKeys(
      async (candidate, model) => {
        afterReloadCalls.push(`${candidate.id}::${model}`);
        return { keyId: candidate.id, model };
      },
      { kind: 'tts', purpose: 'tts_main', preferredModel: 'auto' },
      ctx
    );
    assert.equal(second.keyId, 'k2', 'After reload, k1 exhausted TTS model must still be skipped');
    assert.equal(
      afterReloadCalls.includes(`k1::${exhaustedModel}`),
      false,
      'k1 exhausted model must NOT be retried before 00:00 Pacific'
    );

    // 3. Advance clock right past 00:00 Pacific Time (+10s buffer) -> k1 automatically unlocks!
    currentNowMs = storedUntil! + 10_000;
    state = { ...state, activeKeyId: 'k1' };
    const afterResetCalls: string[] = [];
    const third = await executeWithProPriorityAcrossKeys(
      async (candidate, model) => {
        afterResetCalls.push(`${candidate.id}::${model}`);
        return { keyId: candidate.id, model };
      },
      { kind: 'tts', purpose: 'tts_main', preferredModel: 'auto' },
      ctx
    );
    assert.equal(third.keyId, 'k1', 'k1 must automatically unlock after Gemini Pacific midnight reset');
    assert.equal(
      state.keys.find((k) => k.id === 'k1')?.modelCooldowns?.[exhaustedModel],
      undefined,
      'Expired modelCooldowns entry must be cleared once k1 succeeds after reset'
    );

    // 4. When ALL core models (Analysis + TTS) on k1 hit daily RPD, whole k1 is marked cooldown until Pacific midnight
    currentNowMs = Date.parse('2026-12-26T06:00:00Z');
    const nextResetMs = nextPacificQuotaResetMs(currentNowMs);
    const { markKeyModelCooldown } = await import('../utils/geminiModelSelector');
    for (const m of [...CORE_ANALYSIS_QUOTA_MODELS, ...CORE_TTS_QUOTA_MODELS.slice(1)]) {
      markKeyModelCooldown('k1', m, Math.ceil((nextResetMs - currentNowMs) / 1000) + 5, currentNowMs, 'PerDay RPD');
    }
    state = { ...state, activeKeyId: 'k1' };
    const fourth = await executeWithProPriorityAcrossKeys(
      async (candidate, model) => {
        if (candidate.id === 'k1') {
          throw new StudioApiError({
            status: 429,
            isRateLimit: true,
            message: '429 RESOURCE_EXHAUSTED',
            rawError: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier exceeded',
            modelAttempted: model,
          });
        }
        return { keyId: candidate.id, model };
      },
      { kind: 'tts', purpose: 'tts_main', preferredModel: CORE_TTS_QUOTA_MODELS[0] },
      ctx
    );
    assert.equal(fourth.keyId, 'k2');
    const k1AfterAll = state.keys.find((k) => k.id === 'k1');
    assert.equal(k1AfterAll?.status, 'cooldown');
    assert.ok((k1AfterAll?.cooldownUntil ?? 0) >= nextResetMs);
  } finally {
    resetStrictManagedProjectLockForTesting();
    clearAllKeyModelQuotas();
  }
});

test('Flexible default mode NEVER pauses Batch or blocks TTS even when ALL ready keys are in the exhausted registered project, and prioritizes gemini-2.5-flash-preview-tts directly', async () => {
  clearAllKeyModelQuotas();
  resetKeyLoadTracker();
  resetStrictManagedProjectLockForTesting();
  const { geminiKeyFingerprint } = await import('./studioApi');
  const h1 = await geminiKeyFingerprint('AIzaSyAllSameProjectKey001');
  const h2 = await geminiKeyFingerprint('AIzaSyAllSameProjectKey002');

  const state: ApiKeyState = {
    activeKeyId: 'p1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      { id: 'p1', label: 'Registered #1', key: 'AIzaSyAllSameProjectKey001', status: 'ready', addedAt: '2026-01-01' },
      { id: 'p2', label: 'Registered #2', key: 'AIzaSyAllSameProjectKey002', status: 'ready', addedAt: '2026-01-02' },
    ],
  };

  const originalFetch = globalThis.fetch;
  setFreeAiProviderAvailability({ geminiManagedQuota: true });
  globalThis.fetch = (async () =>
    jsonResponse({
      managed: true,
      source: 'app_budget_estimate',
      matchingKeySha256: [h1, h2],
      models: [
        { model: 'gemini-3.5-flash-lite', rpd: 500, rpm: 15, remainingDay: 499, remainingMinute: 15 },
        { model: 'gemini-3.8-flash-tts', rpd: 10, rpm: 3, remainingDay: 0, remainingMinute: 3 },
        { model: 'gemini-3.8-flash-lite-tts', rpd: 10, rpm: 3, remainingDay: 0, remainingMinute: 3 },
      ],
    })) as typeof fetch;

  registerApiKeyExecutionContext({
    getKeyState: () => state,
    canUseServerFreeAi: () => true,
    now: () => T0,
    sleep: async () => {},
  });

  try {
    // 1. Batch preflight must NOT pause even when ZERO outside keys exist
    const admission = await beginGeminiManagedVideoJob('batch-all-same-proj');
    assert.equal(admission.pauseReason, undefined, 'Batch must proceed directly to real Google API when strictLock=false');

    // 2. TTS execution must release app-side gate and try gemini-2.5-flash-preview-tts FIRST (not in the 0/10 list)
    const triedModels: string[] = [];
    const out = await executeWithProPriorityAcrossKeys(
      async (candidate, model) => {
        triedModels.push(`${candidate.id}::${model}`);
        return { keyId: candidate.id, model };
      },
      { kind: 'tts', purpose: 'tts_main', preferredModel: 'auto' },
      { getKeyState: () => state, canUseServerFreeAi: () => true, now: () => T0, sleep: async () => {} }
    );
    assert.equal(out.model, 'gemini-2.5-flash-preview-tts');
    assert.equal(triedModels[0], 'p1::gemini-2.5-flash-preview-tts');
  } finally {
    globalThis.fetch = originalFetch;
    setFreeAiProviderAvailability(null);
    resetStrictManagedProjectLockForTesting();
    registerApiKeyExecutionContext({
      getKeyState: () => ({
        activeKeyId: SYSTEM_KEY_ID,
        autoRotateOn429: true,
        systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
        keys: [],
      }),
    });
    clearAllKeyModelQuotas();
  }
});

test('Bulk metadata testGeminiApiKey falls back to models.list on model-scoped 403 PERMISSION_DENIED instead of falsely marking a valid key invalid', async () => {
  resetBrowserProxyFallbackForTesting();
  let listCalled = 0;
  setClientGeminiFactoryForTesting((() => ({
    models: {
      get: async () => {
        throw Object.assign(new Error('PERMISSION_DENIED: Caller does not have permission for model gemini-3.8-flash'), {
          status: 403,
        });
      },
      list: async () => {
        listCalled += 1;
        return {
          async *[Symbol.asyncIterator]() {
            yield { name: 'models/gemini-2.5-flash' };
          },
        };
      },
    },
  })) as unknown as ClientGeminiFactory);

  try {
    const res = await testGeminiApiKey('AIzaSyValidKeyWithout38Access');
    assert.equal(res.ok, true, 'Valid key must pass via models.list fallback');
    assert.equal(Boolean(res.isInvalidKey), false);
    assert.equal(listCalled, 1);
  } finally {
    setClientGeminiFactoryForTesting(null);
  }
});





