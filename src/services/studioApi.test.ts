import test from 'node:test';
import assert from 'node:assert/strict';
import type { ApiKeyState } from '../types';
import {
  DEFAULT_COOLDOWN_SEC,
  DEFAULT_SYSTEM_KEY_META,
  updatePoolKeyStatus,
} from '../utils/apiKeyManager';
import {
  buildAllModelsOverloadedMessage,
  executeWithKeyFailover,
  resetRoundRobinKeyCursor,
  StudioApiError,
  TRANSIENT_RETRY_DELAY_MS,
  type KeyRotationEvent,
  type ModelFailoverEvent,
  type TransientStatusEvent,
} from './studioApi';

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
    { kind: 'analysis', initialModel: 'gemini-4-hydrogen' }
  );

  assert.equal(result, 'ok-gemini-4-hydrogen');
  assert.deepEqual(sleepCalls, [TRANSIENT_RETRY_DELAY_MS]);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].model, 'gemini-4-hydrogen');
  assert.equal(calls[1].model, 'gemini-4-hydrogen');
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
      if (modelOverride === 'gemini-4-hydrogen') {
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
    { kind: 'analysis', initialModel: 'gemini-4-hydrogen' }
  );

  assert.equal(analysisResult, 'translated-by-gemini-3.5-flash-lite');
  assert.deepEqual(seenModels, [
    'gemini-4-hydrogen',
    'gemini-4-hydrogen',
    'gemini-3.5-flash-lite',
  ]);
  assert.deepEqual(sleepCalls, [2000]);
  assert.equal(failoverEvents.length, 1);
  assert.equal(
    failoverEvents[0].message,
    'Model gemini-4-hydrogen đang quá tải (503) -> Đã tự chuyển sang gemini-3.5-flash-lite và tiếp tục chạy'
  );
  assert.equal(rotations.length, 0);
  assert.equal(state.keys.find((k) => k.id === 'k1')?.status, 'ready');

  // Verify TTS failover strictly stays within TTS models
  const ttsFailovers: ModelFailoverEvent[] = [];
  const ttsSeen: string[] = [];
  const ttsResult = await executeWithKeyFailover(
    async (_candidate, modelOverride) => {
      ttsSeen.push(modelOverride || '');
      if (modelOverride === 'gemini-3.8-flash-lite-tts') {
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
    { kind: 'tts', initialModel: 'auto', fallbackModel: 'gemini-3.8-flash-lite-tts' }
  );

  assert.equal(ttsResult, 'tts-by-gemini-3.8-flash-tts');
  assert.deepEqual(ttsSeen, [
    'gemini-3.8-flash-lite-tts',
    'gemini-3.8-flash-lite-tts',
    'gemini-3.8-flash-tts',
  ]);
  assert.equal(
    ttsFailovers[0].message,
    'Model gemini-3.8-flash-lite-tts đang quá tải (503) -> Đã tự chuyển sang gemini-3.8-flash-tts và tiếp tục chạy'
  );
});

test('500 and 504 transient errors trigger 2s retry and automatic next-model switch without penalizing API key', async () => {
  let state = makePoolState();
  const failovers: ModelFailoverEvent[] = [];
  const sleepCalls: number[] = [];

  const result = await executeWithKeyFailover(
    async (_candidate, modelOverride) => {
      if (modelOverride === 'gemini-4-hydrogen') {
        throw new StudioApiError({
          message: '504 DEADLINE_EXCEEDED',
          status: 504,
          isTransientOverload: true,
          modelAttempted: modelOverride,
        });
      }
      if (modelOverride === 'gemini-3.5-flash-lite') {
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

  assert.equal(result, 'ok-gemini-2.5-flash');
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
            rawError: `[HTTP 503] [${modelOverride}] The model is overloaded due to high demand`,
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
        'gemini-4-hydrogen',
        'gemini-3.5-flash-lite',
        'gemini-2.5-flash',
      ]);
      assert.ok(err.rawError?.includes('HTTP 503'));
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


