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
  analyzeMediaInline,
  buildAllModelsOverloadedMessage,
  executeWithKeyFailover,
  executeWithProPriorityAcrossKeys,
  registerApiKeyExecutionContext,
  resetRoundRobinKeyCursor,
  setServerHasSystemApiKey,
  StudioApiError,
  synthesizeSingleLineTts,
  TRANSIENT_RETRY_DELAY_MS,
  type ActiveExecutionEvent,
  type KeyRotationEvent,
  type ModelFailoverEvent,
  type TierDowngradeEvent,
  type TransientStatusEvent,
} from './studioApi';
import { setClientGeminiFactoryForTesting } from './clientGeminiEngine';
import type { GoogleGenAI } from '@google/genai';
import {
  clearAllKeyModelQuotas,
  clearDiscoveredModelsCache,
  isKeyModelAvailable,
} from '../utils/geminiModelSelector';

function makeAsyncModelPager(models: Array<{ name: string; supportedActions?: string[] }>) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const m of models) {
        yield m;
      }
    },
  };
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
  // Pro-first order: gemini-2.5-pro fails with 500 first, then gemini-2.5-flash fails with 504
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
        'gemini-2.5-pro',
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

test('analyzeMediaFileUpload uploads directly from browser via @google/genai Files API, polls ACTIVE, falls back Pro -> Flash on 404, deletes temp file, and makes ZERO fetch calls', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  const originalFetch = globalThis.fetch;
  let fetchCount = 0;
  const modelsAttempted: string[] = [];
  const uploadedFiles: string[] = [];
  const polledFiles: string[] = [];
  const deletedFiles: string[] = [];

  let state: ApiKeyState = {
    activeKeyId: 'k1',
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
    sleep: async () => {},
    onMarkKeyStatus: (keyId, status, opts) => {
      state = updatePoolKeyStatus(state, keyId, status, opts);
    },
    onRotateKey: (ev) => {
      state = { ...state, activeKeyId: ev.toKeyId };
    },
  });

  globalThis.fetch = (async () => {
    fetchCount += 1;
    throw new Error('Must NOT call fetch for backend /api routes!');
  }) as typeof fetch;

  setClientGeminiFactoryForTesting((apiKey) => {
    assert.equal(apiKey, 'AIzaSyClientDirectTestKey123456');
    return {
      models: {
        list: async () =>
          makeAsyncModelPager([
            { name: 'models/gemini-2.5-pro', supportedActions: ['generateContent'] },
            { name: 'models/gemini-2.5-flash', supportedActions: ['generateContent'] },
          ]),
        generateContent: async (req: { model: string; contents: unknown }) => {
          modelsAttempted.push(req.model);
          if (req.model === 'gemini-2.5-pro') {
            const err = new Error('models/gemini-2.5-pro is not found for API version');
            (err as { status?: number }).status = 404;
            throw err;
          }
          return {
            text: JSON.stringify({
              detectedMode: 'single',
              speakerCount: 1,
              speakersSummary: 'Nam 25–35 tuổi',
              title: 'Video test trực tiếp trình duyệt',
              detectedLanguage: 'Tiếng Việt',
              contextSummary: 'Thân thiện',
              characters: [
                { id: 'spk_1', name: 'Người nói 1', gender: 'male', ageGroup: 'young', voiceId: 'Fenrir' },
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
      files: {
        upload: async () => {
          uploadedFiles.push('files/browser-upload-1');
          return {
            name: 'files/browser-upload-1',
            uri: 'https://generativelanguage.googleapis.com/v1beta/files/browser-upload-1',
            mimeType: 'audio/wav',
            state: 'PROCESSING',
          };
        },
        get: async ({ name }: { name: string }) => {
          polledFiles.push(name);
          return {
            name,
            uri: `https://generativelanguage.googleapis.com/v1beta/${name}`,
            mimeType: 'audio/wav',
            state: 'ACTIVE',
          };
        },
        delete: async ({ name }: { name: string }) => {
          deletedFiles.push(name);
          return {};
        },
      },
    } as unknown as GoogleGenAI;
  });

  try {
    const fakeBlob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/wav' });
    const res = await analyzeMediaFileUpload({
      blob: fakeBlob,
      mimeType: 'audio/wav',
      fileName: 'clip.wav',
      context: 'daily_family',
      analysisModel: 'auto',
    });

    assert.equal(fetchCount, 0);
    assert.equal(res.modelUsed, 'gemini-2.5-flash');
    assert.equal(res.autoFallbackUsed, true);
    assert.equal(res.segments?.length, 1);
    assert.deepEqual(modelsAttempted, ['gemini-2.5-pro', 'gemini-2.5-flash']);
    // Same key reuses uploaded fileUri across Pro -> Flash without redundant upload!
    assert.deepEqual(uploadedFiles, ['files/browser-upload-1']);
    assert.deepEqual(polledFiles, ['files/browser-upload-1']);
    assert.deepEqual(deletedFiles, ['files/browser-upload-1']);
  } finally {
    setClientGeminiFactoryForTesting(null);
    globalThis.fetch = originalFetch;
  }
});

test('analyzeMediaInline sends inlineData directly via @google/genai for small payloads with ZERO fetch calls', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  const originalFetch = globalThis.fetch;
  let fetchCount = 0;
  let sawInlineData = false;

  const state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      {
        id: 'k1',
        label: 'Key #1',
        key: 'AIzaSyInlineClientKey00000001',
        addedAt: '2026-01-01T00:00:00Z',
        status: 'ready',
      },
    ],
  };

  registerApiKeyExecutionContext({
    getKeyState: () => state,
    now: () => T0,
    sleep: async () => {},
  });

  globalThis.fetch = (async () => {
    fetchCount += 1;
    throw new Error('Must NOT call backend fetch!');
  }) as typeof fetch;

  setClientGeminiFactoryForTesting(() => ({
    models: {
      list: async () =>
        makeAsyncModelPager([
          { name: 'models/gemini-2.5-pro', supportedActions: ['generateContent'] },
        ]),
      generateContent: async (req: {
        contents: Array<{ parts: Array<{ inlineData?: { mimeType: string; data: string } }> }>;
      }) => {
        const inlinePart = req.contents?.[0]?.parts?.[0]?.inlineData;
        sawInlineData = Boolean(inlinePart?.mimeType === 'audio/wav' && inlinePart?.data);
        return {
          text: JSON.stringify({
            detectedMode: 'single',
            speakerCount: 1,
            speakersSummary: 'Nữ trẻ',
            title: 'Inline Direct Test',
            detectedLanguage: 'Tiếng Việt',
            contextSummary: 'Thân thiện',
            characters: [{ id: 'spk_1', name: 'MC', gender: 'female', ageGroup: 'young', voiceId: 'Zephyr' }],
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
          candidates: [{ finishReason: 'STOP' }],
        };
      },
    },
  } as unknown as GoogleGenAI));

  try {
    const smallBase64 = Buffer.from('RIFF0000WAVEfmt data1234567890').toString('base64');
    const res = await analyzeMediaInline({
      mediaBase64: smallBase64,
      mimeType: 'audio/wav',
      context: 'daily_family',
      analysisModel: 'auto',
    });

    assert.equal(fetchCount, 0);
    assert.equal(sawInlineData, true);
    assert.equal(res.modelUsed, 'gemini-2.5-pro');
    assert.equal(res.segments?.length, 1);
  } finally {
    setClientGeminiFactoryForTesting(null);
    globalThis.fetch = originalFetch;
  }
});

test('missing personal API Key throws clear 401 StudioApiError directly without calling fetch', async () => {
  clearAllKeyModelQuotas();
  const originalFetch = globalThis.fetch;
  let fetchCount = 0;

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

  globalThis.fetch = (async () => {
    fetchCount += 1;
    throw new Error('Should not call fetch when key is missing');
  }) as typeof fetch;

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
        assert.ok(err.rawError?.includes('[401'));
        assert.ok(err.rawError?.includes('(synthesizeSingleLineTts)'));
        return true;
      }
    );
    assert.equal(fetchCount, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('synthesizeSingleLineTts Tier 3 rotates API Key across Flash and recovers via gemini-2.5-pro-preview-tts without systemInstruction', async () => {
  clearAllKeyModelQuotas();
  const attempts: Array<{ apiKey: string; model: string; hasSystemInstruction: boolean }> = [];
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

  setClientGeminiFactoryForTesting((apiKey, mode) => {
    assert.equal(mode, 'tts');
    return {
      models: {
        generateContent: async (req: { model: string; config?: Record<string, unknown> }) => {
          const hasSys = Boolean(req.config && 'systemInstruction' in req.config);
          assert.equal(hasSys, false);
          assert.deepEqual(req.config?.responseModalities, ['AUDIO']);
          if (req.model === 'gemini-2.5-flash-preview-tts') {
            // Only log first attempt per (apiKey, model) since Tier 2 ultraPure retry runs on same call
            if (!attempts.some((a) => a.apiKey === apiKey && a.model === req.model)) {
              attempts.push({ apiKey, model: req.model, hasSystemInstruction: hasSys });
            }
            return { candidates: [{ finishReason: 'OTHER', content: { parts: [] } }] };
          }
          attempts.push({ apiKey, model: req.model, hasSystemInstruction: hasSys });
          return {
            candidates: [
              {
                finishReason: 'STOP',
                content: {
                  parts: [
                    {
                      inlineData: {
                        mimeType: 'audio/L16;codec=pcm;rate=24000',
                        data: Buffer.from(new Uint8Array(64)).toString('base64'),
                      },
                    },
                  ],
                },
              },
            ],
          };
        },
      },
    } as unknown as GoogleGenAI;
  });

  try {
    const out = await synthesizeSingleLineTts({
      text: 'អរគុណច្រើនណាស់',
      voiceName: 'Kore',
      ttsModel: 'gemini-2.5-flash-preview-tts',
    });

    assert.equal(out.modelUsed, 'gemini-2.5-pro-preview-tts');
    assert.equal(out.mimeType, 'audio/wav');
    assert.deepEqual(attempts, [
      { apiKey: 'AIzaSyTtsTier3KeyOne000000001', model: 'gemini-2.5-flash-preview-tts', hasSystemInstruction: false },
      { apiKey: 'AIzaSyTtsTier3KeyTwo000000002', model: 'gemini-2.5-flash-preview-tts', hasSystemInstruction: false },
      { apiKey: 'AIzaSyTtsTier3KeyOne000000001', model: 'gemini-2.5-pro-preview-tts', hasSystemInstruction: false },
    ]);
    assert.deepEqual(rotatedEvents, ['k1->k2:tts_fallback']);
  } finally {
    setClientGeminiFactoryForTesting(null);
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
// Pro-First Outer-Tier / Inner-Key Orchestrator Tests (100% Direct Client-Side)
// =============================================================================

test('executeWithProPriorityAcrossKeys exhausts Pro across ALL Keys before dropping to Flash, keeping Key #1 Flash Ready', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  setServerHasSystemApiKey(false);
  setClientGeminiFactoryForTesting(() => ({
    models: { list: async () => makeAsyncModelPager([]) },
  } as unknown as GoogleGenAI));

  const callTrace: string[] = [];
  const activeEvents: ActiveExecutionEvent[] = [];
  const downgrades: TierDowngradeEvent[] = [];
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
      { kind: 'analysis', preferredModel: 'auto' },
      {
        getKeyState: () => state,
        getModelPriorityMode: () => 'pro_first',
        onActiveExecution: (ev) => activeEvents.push(ev),
        onTierDowngrade: (ev) => downgrades.push(ev),
        onRotateKey: (ev) => rotations.push(ev),
        now: () => T0,
        sleep: async () => {},
      }
    );

    assert.deepEqual(callTrace, [
      'k1::gemini-2.5-pro',
      'k2::gemini-2.5-pro',
      'k1::gemini-2.5-flash',
    ]);
    assert.equal(result.keyId, 'k1');
    assert.equal(result.modelUsed, 'gemini-2.5-flash');
    assert.equal(rotations.length, 1);
    assert.equal(rotations[0].fromKeyId, 'k1');
    assert.equal(rotations[0].toKeyId, 'k2');
    assert.equal(rotations[0].model, 'gemini-2.5-pro');
    assert.equal(downgrades.length, 1);
    assert.equal(downgrades[0].fromTier, 'pro');
    assert.equal(downgrades[0].toTier, 'flash');
    assert.equal(activeEvents[activeEvents.length - 1].model, 'gemini-2.5-flash');
    assert.equal(isKeyModelAvailable('k1', 'gemini-2.5-pro', T0 + 1000), false);
    assert.equal(isKeyModelAvailable('k1', 'gemini-2.5-flash', T0 + 1000), true);
  } finally {
    setClientGeminiFactoryForTesting(null);
  }
});

test('executeWithProPriorityAcrossKeys in pro_only mode NEVER drops to Flash and reports shortest Pro recovery countdown', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  setServerHasSystemApiKey(false);
  setClientGeminiFactoryForTesting(() => ({
    models: { list: async () => makeAsyncModelPager([]) },
  } as unknown as GoogleGenAI));

  const callTrace: string[] = [];
  const state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      { id: 'k1', label: 'Key #1', key: 'AIzaSyProOnlyKeyOne000000001', addedAt: '2026-01-01', status: 'ready' },
      { id: 'k2', label: 'Key #2', key: 'AIzaSyProOnlyKeyTwo000000002', addedAt: '2026-01-02', status: 'ready' },
    ],
  };

  try {
    await assert.rejects(
      async () => {
        await executeWithProPriorityAcrossKeys(
          async (candidate, model) => {
            callTrace.push(`${candidate.id}::${model}`);
            throw new StudioApiError({
              message: '429 Pro limit',
              status: 429,
              isRateLimit: true,
              retryAfterSec: candidate.id === 'k1' ? 90 : 42,
              modelAttempted: model,
            });
          },
          { kind: 'analysis', preferredModel: 'auto' },
          {
            getKeyState: () => state,
            getModelPriorityMode: () => 'pro_only',
            now: () => T0,
            sleep: async () => {},
          }
        );
      },
      (err: unknown) => {
        assert.ok(err instanceof StudioApiError);
        assert.equal(err.status, 429);
        assert.equal(err.exhaustedPool, true);
        assert.equal(err.retryAfterSec, 42);
        assert.ok(err.message.includes('Tất cả 2 API Key đã hết hạn mức Pro'));
        assert.ok(err.message.includes('42 giây'));
        return true;
      }
    );

    assert.deepEqual(callTrace, ['k1::gemini-2.5-pro', 'k2::gemini-2.5-pro']);
  } finally {
    setClientGeminiFactoryForTesting(null);
  }
});

test('executeWithProPriorityAcrossKeys in flash_first mode starts directly on Flash for analysis and TTS', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  setServerHasSystemApiKey(false);
  setClientGeminiFactoryForTesting(() => ({
    models: { list: async () => makeAsyncModelPager([]) },
  } as unknown as GoogleGenAI));

  const state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      { id: 'k1', label: 'Key #1', key: 'AIzaSyFlashFirstKey000000001', addedAt: '2026-01-01', status: 'ready' },
    ],
  };

  try {
    const analysisRes = await executeWithProPriorityAcrossKeys(
      async (_candidate, model) => ({ model }),
      { kind: 'analysis', preferredModel: 'auto' },
      { getKeyState: () => state, getModelPriorityMode: () => 'flash_first', now: () => T0 }
    );
    assert.equal(analysisRes.model, 'gemini-2.5-flash');

    const ttsRes = await executeWithProPriorityAcrossKeys(
      async (_candidate, model) => ({ model }),
      { kind: 'tts', preferredModel: 'auto' },
      { getKeyState: () => state, getModelPriorityMode: () => 'flash_first', now: () => T0 }
    );
    assert.equal(ttsRes.model, 'gemini-2.5-flash-preview-tts');
  } finally {
    setClientGeminiFactoryForTesting(null);
  }
});

test('404 and model-scoped 403 on Pro mark ONLY key1::pro unavailable without invalidating Key #1 globally and immediately rotate to Key #2 Pro', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  setServerHasSystemApiKey(false);
  setClientGeminiFactoryForTesting(() => ({
    models: { list: async () => makeAsyncModelPager([]) },
  } as unknown as GoogleGenAI));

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
        if (candidate.id === 'k1' && model === 'gemini-2.5-pro') {
          throw new StudioApiError({
            message: 'API Key chưa có quyền truy cập model gemini-2.5-pro (403).',
            status: 403,
            isInvalidKey: false,
            modelAttempted: model,
          });
        }
        return { keyId: candidate.id, model };
      },
      { kind: 'analysis', preferredModel: 'auto' },
      {
        getKeyState: () => state,
        getModelPriorityMode: () => 'pro_first',
        onMarkKeyStatus: (keyId, status) => markedStatuses.push({ keyId, status }),
        now: () => T0,
      }
    );

    assert.deepEqual(callTrace, ['k1::gemini-2.5-pro', 'k2::gemini-2.5-pro']);
    assert.equal(out.keyId, 'k2');
    assert.equal(out.model, 'gemini-2.5-pro');
    assert.equal(markedStatuses.some((m) => m.keyId === 'k1' && m.status === 'invalid'), false);
    assert.equal(isKeyModelAvailable('k1', 'gemini-2.5-pro', T0 + 1000), false);
    assert.equal(isKeyModelAvailable('k1', 'gemini-2.5-flash', T0 + 1000), true);
  } finally {
    setClientGeminiFactoryForTesting(null);
  }
});

test('analyzeMediaFileUpload re-uploads file fresh under Key #2 when Key #1 hits 429 on Pro and deletes BOTH temp files in finally', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  setServerHasSystemApiKey(false);

  const uploadByKey: string[] = [];
  const generateCalls: Array<{ keyTag: string; model: string; fileUri: string }> = [];
  const deletedRefs: Array<{ keyTag: string; name: string }> = [];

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
    getModelPriorityMode: () => 'pro_first',
    now: () => T0,
    sleep: async () => {},
  });

  setClientGeminiFactoryForTesting((apiKey) => {
    const keyTag = apiKey.endsWith('1') ? 'k1' : 'k2';
    return {
      models: {
        list: async () => makeAsyncModelPager([]),
        generateContent: async (req: {
          model: string;
          contents: Array<{ parts: Array<{ fileData?: { fileUri: string } }> }>;
        }) => {
          const fileUri = req.contents?.[0]?.parts?.[0]?.fileData?.fileUri || '';
          generateCalls.push({ keyTag, model: req.model, fileUri });

          // Ensure Key #2 NEVER receives Key #1's fileUri (would trigger 403 ownership mismatch)
          assert.ok(fileUri.includes(`files/${keyTag}-upload`));

          if (keyTag === 'k1') {
            const err = new Error('RESOURCE_EXHAUSTED quota exceeded');
            (err as { status?: number }).status = 429;
            throw err;
          }

          return {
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
            candidates: [{ finishReason: 'STOP' }],
          };
        },
      },
      files: {
        upload: async () => {
          uploadByKey.push(keyTag);
          return {
            name: `files/${keyTag}-upload`,
            uri: `https://generativelanguage.googleapis.com/v1beta/files/${keyTag}-upload`,
            mimeType: 'audio/wav',
            state: 'ACTIVE',
          };
        },
        get: async ({ name }: { name: string }) => ({
          name,
          uri: `https://generativelanguage.googleapis.com/v1beta/${name}`,
          mimeType: 'audio/wav',
          state: 'ACTIVE',
        }),
        delete: async ({ name }: { name: string }) => {
          deletedRefs.push({ keyTag, name });
          return {};
        },
      },
    } as unknown as GoogleGenAI;
  });

  try {
    const blob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/wav' });
    const res = await analyzeMediaFileUpload({
      blob,
      mimeType: 'audio/wav',
      fileName: 'sample.wav',
      context: 'daily_family',
      analysisModel: 'auto',
    });

    assert.equal(res.modelUsed, 'gemini-2.5-pro');
    assert.deepEqual(uploadByKey, ['k1', 'k2']);
    assert.deepEqual(generateCalls, [
      {
        keyTag: 'k1',
        model: 'gemini-2.5-pro',
        fileUri: 'https://generativelanguage.googleapis.com/v1beta/files/k1-upload',
      },
      {
        keyTag: 'k2',
        model: 'gemini-2.5-pro',
        fileUri: 'https://generativelanguage.googleapis.com/v1beta/files/k2-upload',
      },
    ]);
    assert.deepEqual(deletedRefs, [
      { keyTag: 'k1', name: 'files/k1-upload' },
      { keyTag: 'k2', name: 'files/k2-upload' },
    ]);
  } finally {
    setClientGeminiFactoryForTesting(null);
  }
});

test('synthesizeSingleLineTts with auto exhausts gemini-2.5-pro-preview-tts across ALL Keys before dropping to gemini-2.5-flash-preview-tts', async () => {
  clearAllKeyModelQuotas();
  setServerHasSystemApiKey(false);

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
    getModelPriorityMode: () => 'pro_first',
    now: () => T0,
    sleep: async () => {},
  });

  setClientGeminiFactoryForTesting((apiKey) => {
    const tag = apiKey.endsWith('1') ? 'k1' : 'k2';
    return {
      models: {
        generateContent: async (req: { model: string; config?: Record<string, unknown> }) => {
          assert.equal('systemInstruction' in (req.config || {}), false);
          assert.deepEqual(req.config?.responseModalities, ['AUDIO']);
          trace.push(`${tag}::${req.model}`);
          if (req.model === 'gemini-2.5-pro-preview-tts') {
            const err = new Error('RESOURCE_EXHAUSTED');
            (err as { status?: number }).status = 429;
            throw err;
          }
          return {
            candidates: [
              {
                finishReason: 'STOP',
                content: {
                  parts: [
                    {
                      inlineData: {
                        mimeType: 'audio/L16;codec=pcm;rate=24000',
                        data: Buffer.from(new Uint8Array(64)).toString('base64'),
                      },
                    },
                  ],
                },
              },
            ],
          };
        },
      },
    } as unknown as GoogleGenAI;
  });

  try {
    const out = await synthesizeSingleLineTts({
      text: 'សួស្តីបងប្អូន!',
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
  }
});



