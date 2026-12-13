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
import {
  clearAllKeyModelQuotas,
  clearDiscoveredModelsCache,
  isKeyModelAvailable,
} from '../utils/geminiModelSelector';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function getHeaderCaseInsensitive(
  headers: HeadersInit | undefined,
  name: string
): string | null {
  if (!headers) return null;
  if (headers instanceof Headers) return headers.get(name);
  const lower = name.toLowerCase();
  if (Array.isArray(headers)) {
    const found = headers.find(([k]) => k.toLowerCase() === lower);
    return found ? found[1] : null;
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return null;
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

test('analyzeMediaFileUpload routes exclusively through Express /api/analyze-media/upload with Pro-first -> 404 fallback to Flash', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  const originalFetch = globalThis.fetch;
  const fetchUrls: string[] = [];
  const modelsAttempted: string[] = [];
  const sentKeys: Array<string | null> = [];

  let state: ApiKeyState = {
    activeKeyId: 'k1',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [
      {
        id: 'k1',
        label: 'Key cá nhân #1',
        key: 'AIzaSyServerRoutedTestKey123456',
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

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    fetchUrls.push(url);
    if (url === '/api/models/list') {
      return jsonResponse({
        models: ['gemini-2.5-pro', 'gemini-2.5-flash'],
        rawModels: [
          { name: 'models/gemini-2.5-pro', supportedActions: ['generateContent'] },
          { name: 'models/gemini-2.5-flash', supportedActions: ['generateContent'] },
        ],
      });
    }
    if (url === '/api/analyze-media/upload') {
      const model = getHeaderCaseInsensitive(init?.headers, 'X-Analysis-Model') || 'auto';
      const strict = getHeaderCaseInsensitive(init?.headers, 'X-Strict-Model');
      assert.equal(strict, '1');
      modelsAttempted.push(model);
      sentKeys.push(getHeaderCaseInsensitive(init?.headers, 'X-Gemini-Api-Key'));

      if (model === 'gemini-2.5-pro') {
        return jsonResponse(
          {
            error: 'Model Gemini (gemini-2.5-pro) không khả dụng với API Key này (404).',
            isInvalidKey: false,
            modelAttempted: 'gemini-2.5-pro',
          },
          404
        );
      }

      return jsonResponse({
        detectedMode: 'single',
        speakerCount: 1,
        speakersSummary: 'Nam 25–35 tuổi',
        title: 'Video test qua server',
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
        modelUsed: 'gemini-2.5-flash',
      });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  }) as typeof fetch;

  try {
    const fakeBlob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'video/mp4' });
    const res = await analyzeMediaFileUpload({
      blob: fakeBlob,
      mimeType: 'video/mp4',
      fileName: 'clip.mp4',
      context: 'daily_family',
      analysisModel: 'auto',
    });

    assert.ok(fetchUrls.includes('/api/models/list'));
    assert.ok(fetchUrls.includes('/api/analyze-media/upload'));
    assert.equal(res.modelUsed, 'gemini-2.5-flash');
    assert.equal(res.autoFallbackUsed, true);
    assert.equal(res.segments?.length, 1);
    assert.deepEqual(modelsAttempted, ['gemini-2.5-pro', 'gemini-2.5-flash']);
    assert.deepEqual(sentKeys, ['AIzaSyServerRoutedTestKey123456', 'AIzaSyServerRoutedTestKey123456']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('synthesizeSingleLineTts routes through Express /api/tts/line using default server key when no personal key is configured', async () => {
  clearAllKeyModelQuotas();
  const originalFetch = globalThis.fetch;
  const capturedCalls: Array<{
    url: string;
    customKey: string | null;
    model?: string;
    strictModel?: boolean;
  }> = [];

  const emptyState: ApiKeyState = {
    activeKeyId: 'system',
    autoRotateOn429: true,
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    keys: [],
  };

  // Even before /api/health flips serverHasSystemApiKey, system candidate must still call /api/tts/line!
  setServerHasSystemApiKey(false);
  registerApiKeyExecutionContext({
    getKeyState: () => emptyState,
    now: () => T0,
  });

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body || '{}')) as {
      ttsModel?: string;
      strictModel?: boolean;
    };
    capturedCalls.push({
      url,
      customKey: getHeaderCaseInsensitive(init?.headers, 'X-Gemini-Api-Key'),
      model: body.ttsModel,
      strictModel: body.strictModel,
    });
    return jsonResponse({
      audioBase64: 'UklGRiQAAABXQVZFZm10IBAAAAABAAEA',
      mimeType: 'audio/L16;codec=pcm;rate=24000',
      sampleRate: 24000,
      modelUsed: body.ttsModel || 'gemini-2.5-pro-preview-tts',
    });
  }) as typeof fetch;

  try {
    const out = await synthesizeSingleLineTts({
      text: 'សួស្តីបងប្អូន!',
      voiceName: 'Zephyr',
      ttsModel: 'auto',
    });

    assert.deepEqual(capturedCalls, [
      {
        url: '/api/tts/line',
        customKey: null,
        model: 'gemini-2.5-pro-preview-tts',
        strictModel: true,
      },
    ]);
    assert.equal(out.modelUsed, 'gemini-2.5-pro-preview-tts');
    assert.equal(out.sampleRate, 24000);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('server 401 missing key response throws clear 401 StudioApiError with rawError', async () => {
  clearAllKeyModelQuotas();
  const originalFetch = globalThis.fetch;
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

  globalThis.fetch = (async () =>
    jsonResponse(
      {
        error: 'Thiếu khóa API Gemini trên máy chủ.',
        detail: 'Vui lòng cấu hình GEMINI_API_KEY trong Settings > Secrets.',
        rawError: '[401] (synthesizeSingleLineTts) Missing server GEMINI_API_KEY',
        isInvalidKey: true,
      },
      401
    )) as typeof fetch;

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
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('synthesizeSingleLineTts Tier 3 rotates API Key across Flash and recovers via gemini-2.5-pro-preview-tts when server returns isTtsEmptyAudio', async () => {
  clearAllKeyModelQuotas();
  const originalFetch = globalThis.fetch;
  const attempts: Array<{ apiKey: string | null; model: string; pureTextOnly?: boolean }> = [];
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

  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const apiKey = getHeaderCaseInsensitive(init?.headers, 'X-Gemini-Api-Key');
    const body = JSON.parse(String(init?.body || '{}')) as {
      ttsModel?: string;
      pureTextOnly?: boolean;
    };
    const model = body.ttsModel || 'auto';
    attempts.push({ apiKey, model, pureTextOnly: body.pureTextOnly });

    if (model === 'gemini-2.5-flash-preview-tts') {
      return jsonResponse(
        {
          error: 'Gemini TTS không trả về dữ liệu âm thanh cho câu thoại này.',
          isTtsEmptyAudio: true,
          modelAttempted: model,
          apiFinishReason: 'OTHER',
        },
        502
      );
    }

    return jsonResponse({
      audioBase64: 'UklGRiQAAABXQVZFZm10IBAAAAABAAEA',
      mimeType: 'audio/wav',
      sampleRate: 24000,
      modelUsed: model,
    });
  }) as typeof fetch;

  try {
    const out = await synthesizeSingleLineTts({
      text: 'អរគុណច្រើនណាស់',
      voiceName: 'Kore',
      ttsModel: 'gemini-2.5-flash-preview-tts',
    });

    assert.equal(out.modelUsed, 'gemini-2.5-pro-preview-tts');
    assert.deepEqual(attempts, [
      { apiKey: 'AIzaSyTtsTier3KeyOne000000001', model: 'gemini-2.5-flash-preview-tts', pureTextOnly: false },
      { apiKey: 'AIzaSyTtsTier3KeyTwo000000002', model: 'gemini-2.5-flash-preview-tts', pureTextOnly: true },
      { apiKey: 'AIzaSyTtsTier3KeyOne000000001', model: 'gemini-2.5-pro-preview-tts', pureTextOnly: true },
    ]);
    assert.deepEqual(rotatedEvents, ['k1->k2:tts_fallback']);
  } finally {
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
// Pro-First Outer-Tier / Inner-Key Orchestrator Tests (100% Server-Routed)
// =============================================================================

test('executeWithProPriorityAcrossKeys exhausts Pro across ALL Keys before dropping to Flash, keeping Key #1 Flash Ready', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  setServerHasSystemApiKey(false);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => jsonResponse({ models: [], rawModels: [] })) as typeof fetch;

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
    globalThis.fetch = originalFetch;
  }
});

test('executeWithProPriorityAcrossKeys in pro_only mode NEVER drops to Flash and reports shortest Pro recovery countdown', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  setServerHasSystemApiKey(false);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => jsonResponse({ models: [], rawModels: [] })) as typeof fetch;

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
    globalThis.fetch = originalFetch;
  }
});

test('executeWithProPriorityAcrossKeys in flash_first mode starts directly on Flash for analysis and TTS', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  setServerHasSystemApiKey(false);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => jsonResponse({ models: [], rawModels: [] })) as typeof fetch;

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
    globalThis.fetch = originalFetch;
  }
});

test('404 and model-scoped 403 on Pro mark ONLY key1::pro unavailable without invalidating Key #1 globally and immediately rotate to Key #2 Pro', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  setServerHasSystemApiKey(false);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => jsonResponse({ models: [], rawModels: [] })) as typeof fetch;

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
    globalThis.fetch = originalFetch;
  }
});

test('analyzeMediaFileUpload re-sends upload with Key #2 to /api/analyze-media/upload when Key #1 hits 429 on Pro', async () => {
  clearAllKeyModelQuotas();
  clearDiscoveredModelsCache();
  setServerHasSystemApiKey(false);
  const originalFetch = globalThis.fetch;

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
    getModelPriorityMode: () => 'pro_first',
    now: () => T0,
  });

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/models/list') {
      return jsonResponse({ models: [], rawModels: [] });
    }
    const apiKey = getHeaderCaseInsensitive(init?.headers, 'X-Gemini-Api-Key') || '';
    const keyTag = apiKey.endsWith('1') ? 'k1' : 'k2';
    const model = getHeaderCaseInsensitive(init?.headers, 'X-Analysis-Model') || 'auto';
    uploadCalls.push({ keyTag, model });

    if (keyTag === 'k1') {
      return jsonResponse(
        {
          error: 'API Key đã chạm giới hạn lượt gọi (Lỗi 429).',
          isRateLimit: true,
          modelAttempted: model,
        },
        429
      );
    }

    return jsonResponse({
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
      modelUsed: 'gemini-2.5-pro',
    });
  }) as typeof fetch;

  try {
    const blob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'video/mp4' });
    const res = await analyzeMediaFileUpload({
      blob,
      mimeType: 'video/mp4',
      fileName: 'sample.mp4',
      context: 'daily_family',
      analysisModel: 'auto',
    });

    assert.equal(res.modelUsed, 'gemini-2.5-pro');
    assert.deepEqual(uploadCalls, [
      { keyTag: 'k1', model: 'gemini-2.5-pro' },
      { keyTag: 'k2', model: 'gemini-2.5-pro' },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('synthesizeSingleLineTts with auto exhausts gemini-2.5-pro-preview-tts across ALL Keys before dropping to gemini-2.5-flash-preview-tts', async () => {
  clearAllKeyModelQuotas();
  setServerHasSystemApiKey(false);
  const originalFetch = globalThis.fetch;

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

  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const apiKey = getHeaderCaseInsensitive(init?.headers, 'X-Gemini-Api-Key') || '';
    const tag = apiKey.endsWith('1') ? 'k1' : 'k2';
    const body = JSON.parse(String(init?.body || '{}')) as { ttsModel?: string };
    const model = body.ttsModel || 'auto';
    trace.push(`${tag}::${model}`);
    if (model === 'gemini-2.5-pro-preview-tts') {
      return jsonResponse(
        {
          error: 'RESOURCE_EXHAUSTED',
          isRateLimit: true,
          modelAttempted: model,
        },
        429
      );
    }
    return jsonResponse({
      audioBase64: 'UklGRiQAAABXQVZFZm10IBAAAAABAAEA',
      mimeType: 'audio/wav',
      sampleRate: 24000,
      modelUsed: model,
    });
  }) as typeof fetch;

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
    globalThis.fetch = originalFetch;
  }
});



