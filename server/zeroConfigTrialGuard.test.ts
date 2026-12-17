import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  ZERO_CONFIG_MAX_DURATION_SEC,
  ZERO_CONFIG_MAX_FOLLOWUP_CALLS,
  ZERO_CONFIG_MAX_MISSING_DURATION_PAYLOAD_BYTES,
  ZERO_CONFIG_MAX_VIDEOS,
  enforceZeroConfigTrialAccess,
  getZeroConfigTrialStatus,
  resetZeroConfigLocalStoreForTesting,
} from './zeroConfigTrialGuard.ts';
import type { ActiveUserAuthSuccess } from './adminAuthGuard.ts';

const LOCAL_USER: ActiveUserAuthSuccess = {
  ok: true,
  userId: 'user-trial-1',
  email: 'newuser@example.com',
  role: 'user',
  plan: 'free',
  mode: 'local',
};

const LOCAL_ADMIN: ActiveUserAuthSuccess = {
  ok: true,
  userId: 'admin-1',
  email: 'admin@example.com',
  role: 'admin',
  plan: 'agency',
  mode: 'local',
};

const SUPA_USER: ActiveUserAuthSuccess = {
  ok: true,
  userId: 'supa-uuid-123',
  email: 'customer@shop.vn',
  role: 'user',
  plan: 'free',
  mode: 'supabase',
};

describe('zeroConfigTrialGuard', () => {
  beforeEach(() => {
    resetZeroConfigLocalStoreForTesting();
  });

  it('disables 0-Config trial when server GEMINI_API_KEY is missing', async () => {
    const status = await getZeroConfigTrialStatus(LOCAL_USER, {});
    assert.equal(status.enabled, false);
    assert.equal(status.remaining, 0);

    const access = await enforceZeroConfigTrialAccess({
      auth: LOCAL_USER,
      customApiKey: null,
      consumeSlot: true,
      videoDurationSec: 30,
      env: {},
    });
    assert.equal(access.allowed, false);
    if (access.allowed === false) {
      assert.equal(access.status, 501);
      assert.equal(access.code, 'ZERO_CONFIG_DISABLED');
    }
  });

  it('bypasses trial limits when caller supplies a personal API key or is admin', async () => {
    const byok = await enforceZeroConfigTrialAccess({
      auth: LOCAL_USER,
      customApiKey: 'AIzaPersonalKey1234567890',
      consumeSlot: true,
      videoDurationSec: 300,
      env: {},
    });
    assert.equal(byok.allowed, true);
    if (byok.allowed) assert.equal(byok.bypassed, true);

    const admin = await enforceZeroConfigTrialAccess({
      auth: LOCAL_ADMIN,
      customApiKey: null,
      consumeSlot: true,
      videoDurationSec: 300,
      env: { GEMINI_API_KEY: 'server-key' },
    });
    assert.equal(admin.allowed, true);
    if (admin.allowed) assert.equal(admin.bypassed, true);
  });

  it('blocks videos longer than 60s without burning a trial slot', async () => {
    const env = { GEMINI_API_KEY: 'server-key' };
    const blocked = await enforceZeroConfigTrialAccess({
      auth: LOCAL_USER,
      customApiKey: null,
      consumeSlot: true,
      jobId: 'job-long-1',
      videoDurationSec: 65,
      env,
    });
    assert.equal(blocked.allowed, false);
    if (blocked.allowed === false) {
      assert.equal(blocked.status, 403);
      assert.equal(blocked.code, 'ZERO_CONFIG_DURATION_EXCEEDED');
      assert.equal(blocked.maxDurationSec, ZERO_CONFIG_MAX_DURATION_SEC);
      assert.equal(blocked.trialUsed, 0);
    }

    const status = await getZeroConfigTrialStatus(LOCAL_USER, env);
    assert.equal(status.used, 0);
    assert.equal(status.remaining, ZERO_CONFIG_MAX_VIDEOS);
  });

  it('enforces exact 3-video limit with same-job idempotency and follow-up TTS grace window', async () => {
    const env = { GEMINI_API_KEY: 'server-key' };
    const t0 = 1_700_000_000_000;

    // Video 1 + same job retry (must count as 1)
    const r1 = await enforceZeroConfigTrialAccess({
      auth: LOCAL_USER,
      customApiKey: null,
      consumeSlot: true,
      jobId: 'vid-1',
      videoDurationSec: 45,
      env,
      nowMs: t0,
    });
    assert.equal(r1.allowed, true);
    if (r1.allowed) assert.equal(r1.used, 1);

    const r1Retry = await enforceZeroConfigTrialAccess({
      auth: LOCAL_USER,
      customApiKey: null,
      consumeSlot: true,
      jobId: 'vid-1',
      videoDurationSec: 45,
      env,
      nowMs: t0 + 1000,
    });
    assert.equal(r1Retry.allowed, true);
    if (r1Retry.allowed) assert.equal(r1Retry.used, 1);

    // Video 2 & Video 3 (60s exact boundary is allowed)
    const r2 = await enforceZeroConfigTrialAccess({
      auth: LOCAL_USER,
      customApiKey: null,
      consumeSlot: true,
      jobId: 'vid-2',
      videoDurationSec: 60,
      env,
      nowMs: t0 + 5000,
    });
    assert.equal(r2.allowed, true);
    if (r2.allowed) assert.equal(r2.used, 2);

    const r3 = await enforceZeroConfigTrialAccess({
      auth: LOCAL_USER,
      customApiKey: null,
      consumeSlot: true,
      jobId: 'vid-3',
      videoDurationSec: 58,
      env,
      nowMs: t0 + 10000,
    });
    assert.equal(r3.allowed, true);
    if (r3.allowed) {
      assert.equal(r3.used, 3);
      assert.equal(r3.remaining, 0);
    }

    // Follow-up TTS for Video 3 within grace window MUST still succeed
    const tts3 = await enforceZeroConfigTrialAccess({
      auth: LOCAL_USER,
      customApiKey: null,
      consumeSlot: false,
      jobId: 'vid-3',
      env,
      nowMs: t0 + 25000,
    });
    assert.equal(tts3.allowed, true);

    // Video 4 MUST be blocked with 403 ZERO_CONFIG_TRIAL_EXHAUSTED
    const r4 = await enforceZeroConfigTrialAccess({
      auth: LOCAL_USER,
      customApiKey: null,
      consumeSlot: true,
      jobId: 'vid-4',
      videoDurationSec: 20,
      env,
      nowMs: t0 + 30000,
    });
    assert.equal(r4.allowed, false);
    if (r4.allowed === false) {
      assert.equal(r4.status, 403);
      assert.equal(r4.code, 'ZERO_CONFIG_TRIAL_EXHAUSTED');
      assert.equal(r4.trialUsed, 3);
      assert.equal(r4.trialLimit, 3);
    }

    // Follow-up TTS after grace window expires MUST also be blocked
    const lateTts = await enforceZeroConfigTrialAccess({
      auth: LOCAL_USER,
      customApiKey: null,
      consumeSlot: false,
      jobId: 'vid-3',
      env,
      nowMs: t0 + 45 * 60 * 1000,
    });
    assert.equal(lateTts.allowed, false);
  });

  it('calls Supabase consume_zero_config_trial RPC with SQL trial_used/trial_limit/trial_remaining fields and enforces exhausted response', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    let rpcAllowed = true;
    let rpcUsed = 1;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/rpc/consume_zero_config_trial')) {
        calls.push({ url, body: JSON.parse(String(init?.body || '{}')) });
        return new Response(
          JSON.stringify({
            allowed: rpcAllowed,
            trial_used: rpcUsed,
            trial_limit: 3,
            trial_remaining: Math.max(0, 3 - rpcUsed),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/rest/v1/profiles')) {
        return new Response(JSON.stringify([{ zero_config_trial_used: rpcUsed }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    };

    const env = {
      GEMINI_API_KEY: 'server-gemini-key',
      SUPABASE_URL: 'https://demo-project-ref.supabase.co',
      SUPABASE_ANON_KEY: 'sb_publishable_demo_key_1234567890abcdef',
      SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_demo_key_1234567890abcdef',
    };

    const okRes = await enforceZeroConfigTrialAccess({
      auth: SUPA_USER,
      customApiKey: null,
      consumeSlot: true,
      jobId: 'job-supa-1',
      videoDurationSec: 32,
      env,
      fetchImpl: mockFetch,
    });
    assert.equal(okRes.allowed, true);
    if (okRes.allowed) {
      assert.equal(okRes.used, 1);
      assert.equal(okRes.remaining, 2);
      assert.equal(okRes.limit, 3);
    }
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.p_user_id, 'supa-uuid-123');
    assert.equal(calls[0].body.p_consume_slot, true);

    rpcAllowed = false;
    rpcUsed = 3;
    const blockedRes = await enforceZeroConfigTrialAccess({
      auth: SUPA_USER,
      customApiKey: null,
      consumeSlot: true,
      jobId: 'job-supa-4',
      videoDurationSec: 32,
      env,
      fetchImpl: mockFetch,
    });
    assert.equal(blockedRes.allowed, false);
    if (blockedRes.allowed === false) {
      assert.equal(blockedRes.code, 'ZERO_CONFIG_TRIAL_EXHAUSTED');
      assert.equal(blockedRes.trialUsed, 3);
      assert.equal(blockedRes.trialLimit, 3);
    }

    const status = await getZeroConfigTrialStatus(SUPA_USER, env, mockFetch);
    assert.equal(status.enabled, true);
    assert.equal(status.used, 3);
    assert.equal(status.remaining, 0);
    assert.equal(status.exhausted, true);
  });

  it('allows up to 60 follow-up TTS/preview calls with used=0, then blocks the 61st with ZERO_CONFIG_TRIAL_EXHAUSTED', async () => {
    const env = { GEMINI_API_KEY: 'server-key' };
    const t0 = 1_700_000_000_000;
    assert.equal(ZERO_CONFIG_MAX_FOLLOWUP_CALLS, 60);

    for (let i = 1; i <= ZERO_CONFIG_MAX_FOLLOWUP_CALLS; i++) {
      const res = await enforceZeroConfigTrialAccess({
        auth: LOCAL_USER,
        customApiKey: null,
        consumeSlot: false,
        env,
        nowMs: t0 + i * 100,
      });
      assert.equal(res.allowed, true, `Expected follow-up call #${i} to be allowed`);
      if (res.allowed) {
        assert.equal(res.used, 0);
      }
    }

    const blocked61 = await enforceZeroConfigTrialAccess({
      auth: LOCAL_USER,
      customApiKey: null,
      consumeSlot: false,
      env,
      nowMs: t0 + 70_000,
    });
    assert.equal(blocked61.allowed, false);
    if (blocked61.allowed === false) {
      assert.equal(blocked61.status, 403);
      assert.equal(blocked61.code, 'ZERO_CONFIG_TRIAL_EXHAUSTED');
    }
  });

  it('rejects oversized (> 4.5 MB) media payloads on 0-Config when videoDurationSec is missing without burning a slot', async () => {
    const env = { GEMINI_API_KEY: 'server-key' };
    const blocked = await enforceZeroConfigTrialAccess({
      auth: LOCAL_USER,
      customApiKey: null,
      consumeSlot: true,
      isMediaRoute: true,
      videoDurationSec: undefined,
      payloadBytes: ZERO_CONFIG_MAX_MISSING_DURATION_PAYLOAD_BYTES + 1024,
      env,
    });
    assert.equal(blocked.allowed, false);
    if (blocked.allowed === false) {
      assert.equal(blocked.status, 403);
      assert.equal(blocked.code, 'ZERO_CONFIG_DURATION_EXCEEDED');
      assert.equal(blocked.trialUsed, 0);
    }

    // Small payload <= 4.5 MB without duration is still allowed cleanly
    const smallAllowed = await enforceZeroConfigTrialAccess({
      auth: LOCAL_USER,
      customApiKey: null,
      consumeSlot: true,
      isMediaRoute: true,
      videoDurationSec: undefined,
      payloadBytes: 2 * 1024 * 1024,
      env,
    });
    assert.equal(smallAllowed.allowed, true);
  });
});

