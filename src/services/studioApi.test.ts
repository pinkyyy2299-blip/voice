import test from 'node:test';
import assert from 'node:assert/strict';
import type { ApiKeyState } from '../types';
import {
  DEFAULT_COOLDOWN_SEC,
  DEFAULT_SYSTEM_KEY_META,
  updatePoolKeyStatus,
} from '../utils/apiKeyManager';
import {
  analyzeMediaFileUpload,
  buildAllModelsOverloadedMessage,
  executeWithKeyFailover,
  registerApiKeyExecutionContext,
  resetRoundRobinKeyCursor,
  setServerHasSystemApiKey,
  StudioApiError,
  synthesizeSingleLineTts,
  TRANSIENT_RETRY_DELAY_MS,
  type KeyRotationEvent,
  type ModelFailoverEvent,
  type TransientStatusEvent,
} from './studioApi';
import {
  formatClientGeminiError,
  setGeminiClientFactoryForTesting,
} from './geminiClientEngine';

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

  assert.equal(analysisResult, 'translated-by-gemini-2.5-pro');
  assert.deepEqual(seenModels, [
    'gemini-2.5-flash',
    'gemini-2.5-flash',
    'gemini-2.5-pro',
  ]);
  assert.deepEqual(sleepCalls, [2000]);
  assert.equal(failoverEvents.length, 1);
  assert.equal(
    failoverEvents[0].message,
    'Model gemini-2.5-flash đang quá tải (503) -> Đã tự chuyển sang gemini-2.5-pro và tiếp tục chạy'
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
      if (modelOverride === 'gemini-2.5-flash') {
        throw new StudioApiError({
          message: '504 DEADLINE_EXCEEDED',
          status: 504,
          isTransientOverload: true,
          modelAttempted: modelOverride,
        });
      }
      if (modelOverride === 'gemini-2.5-pro') {
        throw new StudioApiError({
          message: '500 INTERNAL',
          status: 500,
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
  assert.equal(failovers[0].status, 504);
  assert.equal(failovers[1].status, 500);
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
        'gemini-2.5-flash',
        'gemini-2.5-pro',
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

test('formatClientGeminiError includes exact status, model, operation, and redacts API keys', () => {
  const err = Object.assign(
    new Error('models/gemini-2.5-flash is not found for API version v1beta using AIzaSySecretKey1234567890'),
    { status: 404, modelAttempted: 'gemini-2.5-flash' }
  );
  const formatted = formatClientGeminiError(err, {
    operation: 'analyzeMediaFileUpload',
    modelAttempted: 'gemini-2.5-flash',
    contextKind: 'analysis',
  });

  assert.equal(formatted.status, 404);
  assert.equal(formatted.modelAttempted, 'gemini-2.5-flash');
  assert.ok(formatted.rawError.includes('[404 - gemini-2.5-flash]'));
  assert.ok(formatted.rawError.includes('(analyzeMediaFileUpload)'));
  assert.equal(formatted.rawError.includes('AIzaSySecretKey'), false);
  assert.ok(formatted.rawError.includes('REDACTED'));
});

test('analyzeMediaFileUpload executes directly via client Gemini File API (upload -> generateContent with 404 fallback -> delete) with ZERO /api/* calls', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalled = false;
  globalThis.fetch = (async () => {
    fetchCalled = true;
    throw new Error('Should NEVER call /api/* when personal API key is active');
  }) as typeof fetch;

  const events: string[] = [];
  const modelsAttempted: string[] = [];
  let deletedFileName: string | null = null;

  let state: ApiKeyState = {
    activeKeyId: 'system', // Even if activeKeyId starts as system on Vercel static deploy, must auto-rotate to k1!
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      {
        id: 'k1',
        label: 'Key cá nhân #1',
        key: 'AIzaSyClientDirectTestKey123456',
        addedAt: '2026-01-01T00:00:00Z',
        status: 'ready',
      },
    ],
  };

  setServerHasSystemApiKey(false);
  registerApiKeyExecutionContext({
    getKeyState: () => state,
    now: () => T0,
    onMarkKeyStatus: (keyId, status, opts) => {
      state = updatePoolKeyStatus(state, keyId, status, opts);
    },
    onRotateKey: (ev) => {
      state = { ...state, activeKeyId: ev.toKeyId };
    },
  });

  setGeminiClientFactoryForTesting((apiKey, mode) => {
    events.push(`client:${mode}:${apiKey.slice(0, 10)}`);
    return {
      files: {
        upload: async ({ config }: { file: Blob; config: { mimeType: string } }) => {
          events.push(`upload:${config.mimeType}`);
          return {
            name: 'files/browser-upload-123',
            uri: 'https://generativelanguage.googleapis.com/v1beta/files/browser-upload-123',
            mimeType: config.mimeType,
            state: 'ACTIVE',
          };
        },
        get: async () => ({
          name: 'files/browser-upload-123',
          uri: 'https://generativelanguage.googleapis.com/v1beta/files/browser-upload-123',
          mimeType: 'video/mp4',
          state: 'ACTIVE',
        }),
        delete: async ({ name }: { name: string }) => {
          deletedFileName = name;
          events.push(`delete:${name}`);
        },
      },
      models: {
        list: async () => ({
          async *[Symbol.asyncIterator]() {
            yield { name: 'models/gemini-2.5-pro', supportedActions: ['generateContent'] };
          },
        }),
        generateContent: async ({ model }: { model: string }) => {
          modelsAttempted.push(model);
          if (model === 'gemini-2.5-flash') {
            throw Object.assign(new Error('models/gemini-2.5-flash is not found'), { status: 404 });
          }
          return {
            text: JSON.stringify({
              detectedMode: 'single',
              speakerCount: 1,
              speakersSummary: 'Nam 25–35 tuổi',
              title: 'Video test trực tiếp',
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
            candidates: [{ finishReason: 'STOP' }],
          };
        },
      },
    } as never;
  });

  try {
    const fakeBlob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'video/mp4' });
    const res = await analyzeMediaFileUpload({
      blob: fakeBlob,
      mimeType: 'video/mp4',
      fileName: 'clip.mp4',
      context: 'daily_family',
      analysisModel: 'auto',
    });

    assert.equal(fetchCalled, false);
    assert.equal(res.modelUsed, 'gemini-2.5-pro');
    assert.equal(res.autoFallbackUsed, true);
    assert.equal(res.segments?.length, 1);
    assert.equal(deletedFileName, 'files/browser-upload-123');
    assert.deepEqual(modelsAttempted, ['gemini-2.5-flash', 'gemini-2.5-pro']);
    assert.ok(events.includes('upload:video/mp4'));
    assert.ok(events.includes('delete:files/browser-upload-123'));
  } finally {
    setGeminiClientFactoryForTesting(null);
    globalThis.fetch = originalFetch;
  }
});

test('synthesizeSingleLineTts calls client Gemini TTS SDK directly using gemini-2.5-flash-preview-tts without /api/*', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalled = false;
  globalThis.fetch = (async () => {
    fetchCalled = true;
    throw new Error('Should NEVER call /api/tts/line when personal API key is active');
  }) as typeof fetch;

  const usedModes: string[] = [];
  const usedModels: string[] = [];

  const state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      {
        id: 'k1',
        label: 'Key cá nhân #1',
        key: 'AIzaSyClientTtsTestKey1234567',
        addedAt: '2026-01-01T00:00:00Z',
        status: 'ready',
      },
    ],
  };

  setServerHasSystemApiKey(false);
  registerApiKeyExecutionContext({
    getKeyState: () => state,
    now: () => T0,
  });

  setGeminiClientFactoryForTesting((_apiKey, mode) => {
    usedModes.push(mode);
    return {
      models: {
        generateContent: async ({ model }: { model: string }) => {
          usedModels.push(model);
          return {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      inlineData: {
                        data: 'UklGRiQAAABXQVZFZm10IBAAAAABAAEA',
                        mimeType: 'audio/L16;codec=pcm;rate=24000',
                      },
                    },
                  ],
                },
              },
            ],
          };
        },
      },
    } as never;
  });

  try {
    const out = await synthesizeSingleLineTts({
      text: 'សួស្តីបងប្អូន!',
      voiceName: 'Zephyr',
      ttsModel: 'auto',
    });

    assert.equal(fetchCalled, false);
    assert.deepEqual(usedModes, ['tts']);
    assert.deepEqual(usedModels, ['gemini-2.5-flash-preview-tts']);
    assert.equal(out.modelUsed, 'gemini-2.5-flash-preview-tts');
    assert.equal(out.sampleRate, 24000);
  } finally {
    setGeminiClientFactoryForTesting(null);
    globalThis.fetch = originalFetch;
  }
});

test('missing API key on static deploy throws clear 401 StudioApiError with rich rawError instead of HTTP 404', async () => {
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
      assert.ok(err.rawError?.includes('[401'));
      assert.ok(err.rawError?.includes('(synthesizeSingleLineTts)'));
      return true;
    }
  );
});

test('synthesizeSingleLineTts enforces strict TTS config (no systemInstruction/long style prompt) and recovers via Tier 2 on finishReason OTHER', async () => {
  const capturedCalls: Array<{ model: string; text: string; configKeys: string[]; voiceName: string }> = [];
  const state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      {
        id: 'k1',
        label: 'Key #1',
        key: 'AIzaSyTtsTier2RecoveryTestKey1',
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

  let callNum = 0;
  setGeminiClientFactoryForTesting(() => ({
    models: {
      generateContent: async (req: {
        model: string;
        contents: Array<{ parts: Array<{ text: string }> }>;
        config: Record<string, unknown>;
      }) => {
        callNum += 1;
        const text = req.contents?.[0]?.parts?.[0]?.text ?? '';
        const speechCfg = req.config?.speechConfig as {
          voiceConfig?: { prebuiltVoiceConfig?: { voiceName?: string } };
        };
        capturedCalls.push({
          model: req.model,
          text,
          configKeys: Object.keys(req.config || {}),
          voiceName: speechCfg?.voiceConfig?.prebuiltVoiceConfig?.voiceName || '',
        });

        // Tier 1 returns finishReason: OTHER with empty parts (reproducing production 502 error)
        if (callNum === 1) {
          return {
            candidates: [
              {
                finishReason: 'OTHER',
                content: { parts: [] },
              },
            ],
          };
        }

        // Tier 2 succeeds on same flash model with ultra-pure Khmer text
        return {
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [
                  {
                    inlineData: {
                      data: 'UklGRiQAAABXQVZFZm10IBAAAAABAAEA',
                      mimeType: 'audio/L16;codec=pcm;rate=24000',
                    },
                  },
                ],
              },
            },
          ],
        };
      },
    },
  }) as never);

  try {
    const out = await synthesizeSingleLineTts({
      text: '**សួស្តី** [nhạc] "បងប្អូន"!',
      voiceName: 'BadVoiceName',
      gender: 'male',
      style: 'Long verbose English/Vietnamese acting paragraph that must NOT be injected into gemini-2.5-flash-preview-tts',
      ttsModel: 'gemini-2.5-flash-preview-tts',
    });

    assert.equal(callNum, 2);
    assert.equal(out.modelUsed, 'gemini-2.5-flash-preview-tts');
    // Strict config check: ONLY responseModalities + speechConfig (no systemInstruction, no responseMimeType)
    assert.deepEqual(capturedCalls[0].configKeys.sort(), ['responseModalities', 'speechConfig']);
    // Male gender fallback voice -> Puck
    assert.equal(capturedCalls[0].voiceName, 'Puck');
    // No verbose acting prompt leaked into text
    assert.equal(capturedCalls[0].text, 'សួស្តី "បងប្អូន"!');
    // Tier 2 strips quotes & punctuation noise
    assert.equal(capturedCalls[1].text, 'សួស្តី បងប្អូន');
  } finally {
    setGeminiClientFactoryForTesting(null);
  }
});

test('synthesizeSingleLineTts Tier 3 rotates API Key and switches to gemini-2.5-pro-preview-tts when flash fails Tier 1 & 2 with OTHER', async () => {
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

  setGeminiClientFactoryForTesting((apiKey) => ({
    models: {
      generateContent: async ({ model }: { model: string }) => {
        attempts.push({ apiKey, model });
        if (model === 'gemini-2.5-flash-preview-tts') {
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
                      data: 'UklGRiQAAABXQVZFZm10IBAAAAABAAEA',
                      mimeType: 'audio/wav',
                    },
                  },
                ],
              },
            },
          ],
        };
      },
    },
  }) as never);

  try {
    const out = await synthesizeSingleLineTts({
      text: 'អរគុណច្រើនណាស់',
      voiceName: 'Kore',
      ttsModel: 'gemini-2.5-flash-preview-tts',
    });

    // Tier 1 + Tier 2 on flash with Key #1, then Tier 3 rotates to Key #2 + gemini-2.5-pro-preview-tts
    assert.equal(out.modelUsed, 'gemini-2.5-pro-preview-tts');
    assert.deepEqual(attempts, [
      { apiKey: 'AIzaSyTtsTier3KeyOne000000001', model: 'gemini-2.5-flash-preview-tts' },
      { apiKey: 'AIzaSyTtsTier3KeyOne000000001', model: 'gemini-2.5-flash-preview-tts' },
      { apiKey: 'AIzaSyTtsTier3KeyTwo000000002', model: 'gemini-2.5-pro-preview-tts' },
    ]);
    assert.deepEqual(rotatedEvents, ['k1->k2:tts_fallback']);
  } finally {
    setGeminiClientFactoryForTesting(null);
  }
});

test('synthesizeSingleLineTts skips API call and returns valid silent WAV for unpronounceable lines', async () => {
  let apiCalled = false;
  const state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      {
        id: 'k1',
        label: 'Key #1',
        key: 'AIzaSyTtsSilenceSkipTestKey01',
        addedAt: '2026-01-01T00:00:00Z',
        status: 'ready',
      },
    ],
  };

  setServerHasSystemApiKey(false);
  registerApiKeyExecutionContext({
    getKeyState: () => state,
    now: () => T0,
  });
  setGeminiClientFactoryForTesting(() => ({
    models: {
      generateContent: async () => {
        apiCalled = true;
        throw new Error('Should not call API for unpronounceable text');
      },
    },
  }) as never);

  try {
    const out = await synthesizeSingleLineTts({
      text: '[nhạc nền] (cười) *** ...',
      voiceName: 'Kore',
    });
    assert.equal(apiCalled, false);
    assert.equal(out.modelUsed, 'silence_skip');
    assert.equal(out.mimeType, 'audio/wav');
    const wavBytes = Buffer.from(out.audioBase64, 'base64');
    assert.equal(wavBytes.subarray(0, 4).toString('ascii'), 'RIFF');
  } finally {
    setGeminiClientFactoryForTesting(null);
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



