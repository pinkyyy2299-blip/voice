import test from 'node:test';
import assert from 'node:assert/strict';
import type { ApiKeyState } from '../types';
import {
  DEFAULT_COOLDOWN_SEC,
  DEFAULT_SYSTEM_KEY_META,
  acquireKeyLease,
  releaseKeyLease,
  resetKeyLoadTracker,
  updatePoolKeyStatus,
} from '../utils/apiKeyManager';
import {
  analyzeMediaFileUpload,
  analyzeMediaInline,
  buildAllModelsOverloadedMessage,
  createStudioAbortError,
  executeWithKeyFailover,
  executeWithProPriorityAcrossKeys,
  extractModelText,
  FAST_OVERLOAD_RETRY_DELAY_MS,
  isAbortError,
  isBrowserProxyFallbackActive,
  MAX_NETWORK_FAILURES_PER_MODEL,
  MAX_OVERLOAD_KEYS_PER_MODEL,
  registerApiKeyExecutionContext,
  resetBrowserProxyFallbackForTesting,
  resetRoundRobinKeyCursor,
  setServerHasSystemApiKey,
  StudioApiError,
  synthesizeSingleLineTts,
  TIMEOUT_LIST_TEST_MS,
  TIMEOUT_MEDIA_ANALYSIS_MS,
  TIMEOUT_MEDIA_CHUNK_MS,
  TIMEOUT_TEXT_MS,
  TIMEOUT_TTS_MS,
  TRANSIENT_RETRY_DELAY_MS,
  transcribeMediaAudioInline,
  translateTranscriptToKhmer,
  withTimeout,
  type ActiveExecutionEvent,
  type KeyRotationEvent,
  type ModelFailoverEvent,
  type TierDowngradeEvent,
  type TransientStatusEvent,
} from './studioApi';
import {
  setClientGeminiFactoryForTesting,
  type ClientGeminiFactory,
} from './clientGeminiEngine';
import {
  clearAllKeyModelQuotas,
  clearDiscoveredModelsCache,
  clearSessionZeroQuotaDeprioritizedModels,
  isKeyModelAvailable,
  isModelDeprioritizedForZeroQuotaSession,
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

test('executeWithKeyFailover applies 15-minute default cooldown when 429 has no retryDelay and handles 403 invalid key failover', async () => {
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
  assert.equal(state.keys.find((k) => k.id === 'k1')?.cooldownUntil, T0 + DEFAULT_COOLDOWN_SEC * 1000);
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

  assert.equal(analysisResult, 'translated-by-gemini-3.0-flash');
  assert.deepEqual(seenModels, [
    'gemini-2.5-flash',
    'gemini-2.5-flash',
    'gemini-3.0-flash',
  ]);
  assert.deepEqual(sleepCalls, [2000]);
  assert.equal(failoverEvents.length, 1);
  assert.equal(
    failoverEvents[0].message,
    'Model gemini-2.5-flash đang quá tải (503) -> Đã tự chuyển sang gemini-3.0-flash và tiếp tục chạy'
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

  assert.equal(ttsResult, 'tts-by-gemini-2.5-pro-preview-tts');
  assert.deepEqual(ttsSeen, [
    'gemini-2.5-flash-preview-tts',
    'gemini-2.5-flash-preview-tts',
    'gemini-2.5-pro-preview-tts',
  ]);
  assert.equal(
    ttsFailovers[0].message,
    'Model gemini-2.5-flash-preview-tts đang quá tải (503) -> Đã tự chuyển sang gemini-2.5-pro-preview-tts và tiếp tục chạy'
  );
});

test('500 and 504 transient errors trigger 2s retry and automatic next-model switch without penalizing API key', async () => {
  let state = makePoolState();
  const failovers: ModelFailoverEvent[] = [];
  const sleepCalls: number[] = [];

  const result = await executeWithKeyFailover(
    async (_candidate, modelOverride) => {
      if (modelOverride === 'gemini-3.0-flash') {
        throw new StudioApiError({
          message: '500 INTERNAL',
          status: 500,
          isTransientOverload: true,
          modelAttempted: modelOverride,
        });
      }
      if (modelOverride === 'gemini-2.5-flash') {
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

  assert.equal(result, 'ok-gemini-2.0-flash');
  assert.deepEqual(sleepCalls, [2000, 2000]);
  assert.equal(failovers.length, 2);
  // Safe default order: gemini-3.0-flash fails with 500 first, then gemini-2.5-flash fails with 504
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
        'gemini-3.0-flash',
        'gemini-2.5-flash',
        'gemini-2.0-flash',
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
          if (args.model === 'gemini-2.5-pro') {
            const err = new Error('models/gemini-2.5-pro is not found for API version') as Error & {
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

    assert.equal(res.modelUsed, 'gemini-2.5-flash');
    assert.equal(res.autoFallbackUsed, true);
    assert.equal(res.segments?.length, 1);
    assert.deepEqual(modelsAttempted, ['gemini-2.5-pro', 'gemini-2.5-flash']);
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

    assert.equal(res.modelUsed, 'gemini-2.5-flash');
    assert.equal(res.segments?.length, 1);
    assert.equal(res.segments?.[0].khmerText, 'សួស្តីចាស៎!');
    assert.deepEqual(capturedModels, ['gemini-2.5-flash']);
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

test('synthesizeSingleLineTts rotates API Key on empty audio via direct client SDK (zero /api/* fetch) and recovers via gemini-2.5-pro-preview-tts', async () => {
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

    assert.equal(out.modelUsed, 'gemini-2.5-pro-preview-tts');
    assert.equal(out.mimeType, 'audio/wav');
    // Direct client SDK runs Tier 1 (styled) -> Tier 2 (plain text) rescue on k1 flash before rotating to k2 flash, then recovers on k1 pro
    const uniqueKeyModelSequence = attempts.filter(
      (item, idx) =>
        idx === 0 ||
        attempts[idx - 1].apiKey !== item.apiKey ||
        attempts[idx - 1].model !== item.model
    );
    assert.deepEqual(uniqueKeyModelSequence, [
      { apiKey: 'AIzaSyTtsTier3KeyOne000000001', model: 'gemini-2.5-flash-preview-tts' },
      { apiKey: 'AIzaSyTtsTier3KeyTwo000000002', model: 'gemini-2.5-flash-preview-tts' },
      { apiKey: 'AIzaSyTtsTier3KeyOne000000001', model: 'gemini-2.5-pro-preview-tts' },
    ]);
    assert.deepEqual(rotatedEvents, ['k1->k2:tts_fallback']);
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

test('executeWithProPriorityAcrossKeys exhausts Pro across ALL Keys before dropping to Flash without fake 503 failover, keeping Key #1 Flash Ready', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetKeyLoadTracker();
  setServerHasSystemApiKey(false);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = assertFetchNeverCalled();
  setClientGeminiFactoryForTesting(
    makeMockModelListFactory(['gemini-3.1-pro-preview', 'gemini-3.0-flash'])
  );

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
        if (model === 'gemini-3.1-pro-preview') {
          throw new StudioApiError({
            message: 'RESOURCE_EXHAUSTED RPM',
            status: 429,
            isRateLimit: true,
            modelAttempted: model,
          });
        }
        return { keyId: candidate.id, modelUsed: model };
      },
      { kind: 'analysis', purpose: 'translate_khmer', preferredModel: 'auto' },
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
      'k1::gemini-3.1-pro-preview',
      'k2::gemini-3.1-pro-preview',
      'k1::gemini-3.0-flash',
    ]);
    assert.equal(result.keyId, 'k1');
    assert.equal(result.modelUsed, 'gemini-3.0-flash');
    assert.equal(rotations.length, 1);
    assert.equal(rotations[0].fromKeyId, 'k1');
    assert.equal(rotations[0].toKeyId, 'k2');
    assert.equal(rotations[0].model, 'gemini-3.1-pro-preview');
    assert.equal(downgrades.length, 1);
    assert.equal(downgrades[0].fromTier, 'pro');
    assert.equal(downgrades[0].toTier, 'flash');
    // Must NEVER emit fake status: 503 failover toast on silent Pro -> Flash tier downgrade
    assert.equal(failovers.length, 0);
    assert.equal(activeEvents[activeEvents.length - 1].model, 'gemini-3.0-flash');
    assert.equal(isKeyModelAvailable('k1', 'gemini-3.1-pro-preview', T0 + 1000), false);
    assert.equal(isKeyModelAvailable('k1', 'gemini-3.0-flash', T0 + 1000), true);
  } finally {
    setClientGeminiFactoryForTesting(null);
    globalThis.fetch = originalFetch;
  }
});

test('executeWithProPriorityAcrossKeys immediately skips HTTP 400 PROXY_GENERATION_DISABLED across ALL keys and jumps straight to gemini-3.0-flash', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetKeyLoadTracker();
  setServerHasSystemApiKey(false);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = assertFetchNeverCalled();
  setClientGeminiFactoryForTesting(
    makeMockModelListFactory(['gemini-3.1-pro-preview', 'gemini-3.0-flash', 'gemini-2.5-flash'])
  );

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
        if (model === 'gemini-3.1-pro-preview') {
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

    // Must NOT waste calls on k2/k3 for the unsupported model — jumps immediately to gemini-3.0-flash on k1!
    assert.deepEqual(callTrace, ['k1::gemini-3.1-pro-preview', 'k1::gemini-3.0-flash']);
    assert.equal(result.keyId, 'k1');
    assert.equal(result.modelUsed, 'gemini-3.0-flash');
    // Marked unavailable on ALL keys in the pool
    assert.equal(isKeyModelAvailable('k1', 'gemini-3.1-pro-preview', T0 + 1000), false);
    assert.equal(isKeyModelAvailable('k2', 'gemini-3.1-pro-preview', T0 + 1000), false);
    assert.equal(isKeyModelAvailable('k3', 'gemini-3.1-pro-preview', T0 + 1000), false);
    assert.equal(isKeyModelAvailable('k1', 'gemini-3.0-flash', T0 + 1000), true);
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

    assert.equal(res.modelUsed, 'gemini-3.0-flash');
    assert.deepEqual(attemptedModels, ['gemini-3.0-flash']);
    assert.equal(attemptedModels.includes('gemini-4-hydrogen'), false);
  } finally {
    setClientGeminiFactoryForTesting(null);
    globalThis.fetch = originalFetch;
  }
});

test('404 and model-scoped 403 on Pro mark ONLY key1::pro unavailable without invalidating Key #1 globally and immediately rotate to Key #2 Pro', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetKeyLoadTracker();
  setServerHasSystemApiKey(false);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = assertFetchNeverCalled();
  setClientGeminiFactoryForTesting(
    makeMockModelListFactory(['gemini-3.1-pro-preview', 'gemini-3.0-flash'])
  );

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
        if (candidate.id === 'k1' && model === 'gemini-3.1-pro-preview') {
          throw new StudioApiError({
            message: 'API Key chưa có quyền truy cập model gemini-3.1-pro-preview (403).',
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

    assert.deepEqual(callTrace, ['k1::gemini-3.1-pro-preview', 'k2::gemini-3.1-pro-preview']);
    assert.equal(out.keyId, 'k2');
    assert.equal(out.model, 'gemini-3.1-pro-preview');
    assert.equal(markedStatuses.some((m) => m.keyId === 'k1' && m.status === 'invalid'), false);
    assert.equal(isKeyModelAvailable('k1', 'gemini-3.1-pro-preview', T0 + 1000), false);
    assert.equal(isKeyModelAvailable('k1', 'gemini-3.0-flash', T0 + 1000), true);
  } finally {
    setClientGeminiFactoryForTesting(null);
    globalThis.fetch = originalFetch;
  }
});

test('shared live discovery scans only the first key once and reuses its model list across remaining keys without extra models.list() spam', async () => {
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
    // 1) When k1 succeeds immediately, ONLY k1 is scanned with models.list()
    const quickOk = await executeWithProPriorityAcrossKeys(
      async (candidate, model) => ({ keyId: candidate.id, model }),
      { kind: 'analysis', purpose: 'translate_khmer', preferredModel: 'auto' },
      { getKeyState: () => state, now: () => T0 }
    );
    assert.equal(quickOk.keyId, 'k1');
    assert.equal(quickOk.model, 'gemini-3.1-pro-preview');
    assert.deepEqual(listCalls, ['AIzaSyLazyKeyOne000000000001']);

    // 2) When k1 hits 429 on Pro, k2 reuses the shared discovery cache (ZERO extra models.list() calls).
    //    If k2 returns unexpected 404 on Pro, k2 marks that model unavailable and rotates cleanly to k3!
    const rotated = await executeWithProPriorityAcrossKeys(
      async (candidate, model) => {
        callTrace.push(`${candidate.id}::${model}`);
        if (candidate.id === 'k1' && model === 'gemini-3.1-pro-preview') {
          throw new StudioApiError({
            message: '429 RPM',
            status: 429,
            isRateLimit: true,
            modelAttempted: model,
          });
        }
        if (candidate.id === 'k2' && model === 'gemini-3.1-pro-preview') {
          throw new StudioApiError({
            message: 'models/gemini-3.1-pro-preview is not found for API version v1beta',
            status: 404,
            modelAttempted: model,
          });
        }
        return { keyId: candidate.id, model };
      },
      { kind: 'analysis', purpose: 'translate_khmer', preferredModel: 'auto' },
      { getKeyState: () => state, now: () => T0 }
    );
    assert.equal(rotated.keyId, 'k3');
    assert.equal(rotated.model, 'gemini-3.1-pro-preview');
    // Shared cache avoided calling models.list() on k2 and k3!
    assert.deepEqual(listCalls, ['AIzaSyLazyKeyOne000000000001']);
    assert.deepEqual(callTrace, [
      'k1::gemini-3.1-pro-preview',
      'k2::gemini-3.1-pro-preview',
      'k3::gemini-3.1-pro-preview',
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

    assert.equal(res.modelUsed, 'gemini-3.1-pro-preview');
    assert.deepEqual(uploadCalls, [
      { keyTag: 'k1', model: 'gemini-3.1-pro-preview' },
      { keyTag: 'k2', model: 'gemini-3.1-pro-preview' },
    ]);
  } finally {
    setClientGeminiFactoryForTesting(null);
    globalThis.fetch = originalFetch;
  }
});

test('synthesizeSingleLineTts with auto exhausts gemini-2.5-pro-preview-tts across ALL Keys before dropping to gemini-2.5-flash-preview-tts (direct client SDK)', async () => {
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
          if (args.model === 'gemini-2.5-pro-preview-tts') {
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
      'k1::gemini-2.5-pro-preview-tts',
      'k2::gemini-2.5-pro-preview-tts',
      'k1::gemini-2.5-flash-preview-tts',
    ]);
    assert.equal(out.modelUsed, 'gemini-2.5-flash-preview-tts');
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
      generateContent: async (args: { model: string }) => {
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
        if (args.model === 'gemini-2.5-flash') {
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
    assert.equal(transcript.modelUsed, 'gemini-2.5-flash');
    assert.equal(transcript.segments.length, 1);

    const translated = await translateTranscriptToKhmer({
      transcript,
      context: 'daily_family',
    });
    assert.equal(translated.modelUsed, 'gemini-2.5-pro');
    assert.equal(translated.segments?.length, 1);

    const shortTts = await synthesizeSingleLineTts({
      text: 'ចាស៎ បង',
      voiceName: 'Zephyr',
      ttsModel: 'auto',
    });
    assert.equal(shortTts.modelUsed, 'gemini-2.5-flash-preview-tts');

    assert.deepEqual(recorded, [
      { mode: 'text', model: 'gemini-2.5-flash' },
      { mode: 'text', model: 'gemini-2.5-pro' },
      { mode: 'tts', model: 'gemini-2.5-flash-preview-tts' },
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
        if (args.model === 'gemini-3.0-flash') {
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

    // Direct client SDK runs JSON -> plain-text rescue on gemini-3.0-flash, then immediately switches to gemini-3.1-pro-preview
    const uniqueModelSequence = modelsCalled.filter(
      (model, idx) => idx === 0 || modelsCalled[idx - 1] !== model
    );
    assert.deepEqual(uniqueModelSequence, ['gemini-3.0-flash', 'gemini-3.1-pro-preview']);
    assert.equal(res.modelUsed, 'gemini-3.1-pro-preview');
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

test('withTimeout aborts hung promises with StudioApiError(504, isTransientOverload=true, isTimeout=true) and distinguishes external AbortSignal cleanly', async () => {
  assert.equal(TIMEOUT_LIST_TEST_MS, 10_000);
  assert.equal(TIMEOUT_MEDIA_CHUNK_MS, 35_000);
  assert.equal(TIMEOUT_MEDIA_ANALYSIS_MS, 55_000);
  assert.equal(TIMEOUT_TEXT_MS, 35_000);
  assert.equal(TIMEOUT_TTS_MS, 30_000);
  assert.equal(FAST_OVERLOAD_RETRY_DELAY_MS, 300);
  assert.equal(MAX_OVERLOAD_KEYS_PER_MODEL, 2);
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
        'Phân tích media'
      ),
    (err: unknown) =>
      err instanceof StudioApiError &&
      err.status === 504 &&
      err.isTransientOverload === true &&
      err.isTimeout === true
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

test('executeWithProPriorityAcrossKeys caps 503/504 overload attempts at 2 distinct keys per model on large pools before failing over to next model', async () => {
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
        if (model === 'gemini-3.0-flash') {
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

    const flash30Calls = trace.filter((t) => t.endsWith('::gemini-3.0-flash'));
    // Must try at most 2 distinct keys on overloaded gemini-3.0-flash (NOT all 12 keys, and no duplicate retries on same key!)
    assert.equal(flash30Calls.length, 2);
    assert.equal(new Set(flash30Calls).size, 2);
    // Uses fast 300ms delay between the 2 overload keys
    assert.ok(sleepDelays.every((ms) => ms === FAST_OVERLOAD_RETRY_DELAY_MS));
    // Immediately jumps to gemini-2.5-flash and succeeds!
    assert.equal(out.model, 'gemini-2.5-flash');
  } finally {
    setClientGeminiFactoryForTesting(null);
  }
});

test('executeWithProPriorityAcrossKeys jumps immediately to next model on isTimeout, but allows 1 retry on another key for the LAST model', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  resetKeyLoadTracker();
  setServerHasSystemApiKey(false);
  setClientGeminiFactoryForTesting(
    makeMockModelListFactory(['gemini-3.6-flash', 'gemini-2.5-flash'])
  );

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
    const out = await executeWithProPriorityAcrossKeys(
      async (candidate, model) => {
        trace.push(`${candidate.id}::${model}`);
        // Primary model times out on k1 -> must jump straight to next model (NO k2 retry on gemini-3.6-flash!)
        if (model === 'gemini-3.6-flash') {
          throw new StudioApiError({
            message: 'Timeout 35s',
            status: 504,
            isTransientOverload: true,
            isTimeout: true,
            modelAttempted: model,
          });
        }
        // Last model (gemini-2.5-flash) times out on k1 -> allowed 1 retry on k2 and succeeds!
        if (model === 'gemini-2.5-flash' && candidate.id === 'k1') {
          throw new StudioApiError({
            message: 'Timeout 35s on last model k1',
            status: 504,
            isTransientOverload: true,
            isTimeout: true,
            modelAttempted: model,
          });
        }
        return { keyId: candidate.id, model };
      },
      { kind: 'analysis', purpose: 'analyze_short_combined', preferredModel: 'auto' },
      {
        getKeyState: () => state,
        now: () => T0,
        sleep: async () => {},
      }
    );

    assert.deepEqual(trace, [
      'k1::gemini-3.6-flash',
      'k1::gemini-2.5-flash',
      'k2::gemini-2.5-flash',
    ]);
    assert.equal(out.keyId, 'k2');
    assert.equal(out.model, 'gemini-2.5-flash');
  } finally {
    setClientGeminiFactoryForTesting(null);
  }
});

test('executeWithProPriorityAcrossKeys fast-skips 429 limit:0 Free-Tier model after 3 distinct keys for the rest of the RAM session without locking untested keys', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  clearSessionZeroQuotaDeprioritizedModels();
  resetKeyLoadTracker();
  setServerHasSystemApiKey(false);
  setClientGeminiFactoryForTesting(
    makeMockModelListFactory([], ['gemini-2.5-pro-preview-tts', 'gemini-3.8-flash-tts'])
  );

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
    // Call 1: hits `429 limit: 0` on k1, k2, k3 -> immediately deprioritizes gemini-2.5-pro-preview-tts for session
    // and jumps straight to gemini-3.8-flash-tts (saving 7 wasted 429 calls!)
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
      { kind: 'tts', purpose: 'tts_main', preferredModel: 'auto' },
      { getKeyState: () => state, now: () => T0 }
    );

    assert.equal(res1.model, 'gemini-3.8-flash-tts');
    const proCallsFirst = firstTrace.filter((t) => t.endsWith('::gemini-2.5-pro-preview-tts'));
    assert.equal(proCallsFirst.length, 3);
    assert.equal(isModelDeprioritizedForZeroQuotaSession('gemini-2.5-pro-preview-tts'), true);
    // Untested key k4 must NOT be marked unavailable in quota store!
    assert.equal(isKeyModelAvailable('k4', 'gemini-2.5-pro-preview-tts', T0 + 1000), true);

    // Call 2 in same session: skips gemini-2.5-pro-preview-tts with ZERO API calls straight to gemini-3.8-flash-tts!
    const res2 = await executeWithProPriorityAcrossKeys(
      async (candidate, model) => {
        secondTrace.push(`${candidate.id}::${model}`);
        return { keyId: candidate.id, model };
      },
      { kind: 'tts', purpose: 'tts_main', preferredModel: 'auto' },
      { getKeyState: () => state, now: () => T0 + 5000 }
    );

    assert.equal(res2.model, 'gemini-3.8-flash-tts');
    assert.deepEqual(secondTrace, ['k1::gemini-3.8-flash-tts']);
  } finally {
    clearSessionZeroQuotaDeprioritizedModels();
    setClientGeminiFactoryForTesting(null);
  }
});



