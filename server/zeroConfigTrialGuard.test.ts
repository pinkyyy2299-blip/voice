import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  ZERO_CONFIG_MAX_DEMUCS_PER_DAY,
  ZERO_CONFIG_MAX_DURATION_SEC,
  ZERO_CONFIG_MAX_FOLLOWUP_CALLS,
  ZERO_CONFIG_MAX_MISSING_DURATION_PAYLOAD_BYTES,
  ZERO_CONFIG_MAX_VIDEOS,
  enforceZeroConfigTrialAccess,
  getZeroConfigTrialStatus,
  resetZeroConfigLocalStoreForTesting,
} from './zeroConfigTrialGuard.ts';
import {
  DEFAULT_TRIAL_KEY_POOL_CONFIG,
  TRIAL_POOL_SETTING_ID,
  resetSystemKeyPoolStateForTesting,
  setLocalTrialPoolConfigOverride,
} from './systemKeyPool.ts';
import { encryptServerVaultPayload } from './vaultEngine.ts';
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
    resetSystemKeyPoolStateForTesting();
  });

  afterEach(() => {
    resetZeroConfigLocalStoreForTesting();
    resetSystemKeyPoolStateForTesting();
  });

  it('uses updated commercial 3-day trial daily defaults (5 videos/day, 150 followups/day, 0 Demucs/day, 0s default duration cap)', () => {
    assert.equal(ZERO_CONFIG_MAX_VIDEOS, 5);
    assert.equal(ZERO_CONFIG_MAX_FOLLOWUP_CALLS, 150);
    assert.equal(ZERO_CONFIG_MAX_DURATION_SEC, 0);
    assert.equal(ZERO_CONFIG_MAX_DEMUCS_PER_DAY, 0);
  });

  it('disables 0-Config trial when server pool & GEMINI_API_KEY are empty', async () => {
    const status = await getZeroConfigTrialStatus(LOCAL_USER, {});
    assert.equal(status.enabled, false);
    assert.equal(status.remaining, 0);
    assert.equal(status.poolKeyCount, 0);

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

  it('allows long videos by default (maxVideoDurationSec = 0) and enforces Admin custom duration cap without burning a slot', async () => {
    const env = { GEMINI_API_KEY: 'server-key' };

    // Default maxVideoDurationSec === 0 -> 180s video is allowed
    const allowedLong = await enforceZeroConfigTrialAccess({
      auth: LOCAL_USER,
      customApiKey: null,
      consumeSlot: true,
      jobId: 'job-long-default',
      videoDurationSec: 180,
      env,
    });
    assert.equal(allowedLong.allowed, true);
    if (allowedLong.allowed) {
      assert.equal(allowedLong.maxDurationSec, 0);
      assert.equal(allowedLong.used, 1);
    }

    // Reset and configure Admin cap = 60s -> 65s video is blocked without burning a slot
    resetZeroConfigLocalStoreForTesting();
    setLocalTrialPoolConfigOverride({
      ...DEFAULT_TRIAL_KEY_POOL_CONFIG,
      maxVideoDurationSec: 60,
    });

    const blocked = await enforceZeroConfigTrialAccess({
      auth: LOCAL_USER,
      customApiKey: null,
      consumeSlot: true,
      jobId: 'job-long-capped',
      videoDurationSec: 65,
      env,
    });
    assert.equal(blocked.allowed, false);
    if (blocked.allowed === false) {
      assert.equal(blocked.status, 403);
      assert.equal(blocked.code, 'ZERO_CONFIG_DURATION_EXCEEDED');
      assert.equal(blocked.maxDurationSec, 60);
      assert.equal(blocked.trialUsed, 0);
    }

    const status = await getZeroConfigTrialStatus(LOCAL_USER, env);
    assert.equal(status.used, 0);
    assert.equal(status.remaining, ZERO_CONFIG_MAX_VIDEOS);
    assert.equal(status.maxDurationSec, 60);
  });

  it('enforces exact 5-video daily limit with same-job idempotency, grace window, and automatic Vietnam midnight reset', async () => {
    const env = { GEMINI_API_KEY: 'server-key' };
    // 2026-04-15T15:00:00Z = 2026-04-15 22:00:00 VN
    const day1Ms = Date.parse('2026-04-15T15:00:00.000Z');

    // Video 1 + same job retry (must count as 1)
    const r1 = await enforceZeroConfigTrialAccess({
      auth: LOCAL_USER,
      customApiKey: null,
      consumeSlot: true,
      jobId: 'vid-1',
      videoDurationSec: 45,
      env,
      nowMs: day1Ms,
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
      nowMs: day1Ms + 1000,
    });
    assert.equal(r1Retry.allowed, true);
    if (r1Retry.allowed) assert.equal(r1Retry.used, 1);

    // Videos 2..5
    for (let i = 2; i <= ZERO_CONFIG_MAX_VIDEOS; i++) {
      const r = await enforceZeroConfigTrialAccess({
        auth: LOCAL_USER,
        customApiKey: null,
        consumeSlot: true,
        jobId: `vid-${i}`,
        videoDurationSec: 55,
        env,
        nowMs: day1Ms + i * 5000,
      });
      assert.equal(r.allowed, true, `Expected video #${i} to be allowed`);
      if (r.allowed) {
        assert.equal(r.used, i);
        assert.equal(r.remaining, ZERO_CONFIG_MAX_VIDEOS - i);
      }
    }

    // Follow-up TTS for Video 5 within grace window MUST still succeed
    const tts5 = await enforceZeroConfigTrialAccess({
      auth: LOCAL_USER,
      customApiKey: null,
      consumeSlot: false,
      jobId: 'vid-5',
      env,
      nowMs: day1Ms + 90_000,
    });
    assert.equal(tts5.allowed, true);

    // Video 6 on same VN day MUST be blocked with 403 ZERO_CONFIG_TRIAL_EXHAUSTED
    const r6 = await enforceZeroConfigTrialAccess({
      auth: LOCAL_USER,
      customApiKey: null,
      consumeSlot: true,
      jobId: 'vid-6',
      videoDurationSec: 20,
      env,
      nowMs: day1Ms + 100_000,
    });
    assert.equal(r6.allowed, false);
    if (r6.allowed === false) {
      assert.equal(r6.status, 403);
      assert.equal(r6.code, 'ZERO_CONFIG_TRIAL_EXHAUSTED');
      assert.equal(r6.trialUsed, 5);
      assert.equal(r6.trialLimit, 5);
    }

    // Follow-up TTS after grace window expires on same day MUST also be blocked
    const lateTts = await enforceZeroConfigTrialAccess({
      auth: LOCAL_USER,
      customApiKey: null,
      consumeSlot: false,
      jobId: 'vid-5',
      env,
      nowMs: day1Ms + 45 * 60 * 1000,
    });
    assert.equal(lateTts.allowed, false);

    // Next Vietnam calendar day (2026-04-15T17:05:00Z = 2026-04-16 00:05:00 VN) resets automatically!
    const day2Ms = Date.parse('2026-04-15T17:05:00.000Z');
    const day2Status = await getZeroConfigTrialStatus(LOCAL_USER, env, fetch, day2Ms);
    assert.equal(day2Status.dailyUsed, 0);
    assert.equal(day2Status.dailyLimit, 5);
    assert.equal(day2Status.remaining, 5);

    const day2First = await enforceZeroConfigTrialAccess({
      auth: LOCAL_USER,
      customApiKey: null,
      consumeSlot: true,
      jobId: 'vid-day2-1',
      videoDurationSec: 30,
      env,
      nowMs: day2Ms,
    });
    assert.equal(day2First.allowed, true);
    if (day2First.allowed) {
      assert.equal(day2First.used, 1);
      assert.equal(day2First.remaining, 4);
    }
  });

  it('activates 0-Config purely via Admin Vault (no GEMINI_API_KEY env), calls consume_zero_config_trial RPC, and reports daily & Demucs counts', async () => {
    const masterSecret = 'supa-trial-guard-master-secret-32-chars';
    const adminId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const adminVaultCipher = encryptServerVaultPayload(masterSecret, adminId, {
      keys: [
        { id: 'k1', label: 'Admin Key 1', key: 'AIzaSyAdminPoolGuardKey1111111', status: 'active' },
      ],
    });

    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    let rpcAllowed = true;
    let rpcUsed = 1;
    const nowMs = Date.parse('2026-04-15T10:00:00.000Z'); // 2026-04-15 17:00 VN

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes(`/rest/v1/admin_settings?id=eq.${TRIAL_POOL_SETTING_ID}`)) {
        return new Response(
          JSON.stringify([
            {
              value: {
                ...DEFAULT_TRIAL_KEY_POOL_CONFIG,
                enabled: true,
                source: 'admin_vault',
                adminUserId: adminId,
                maxVideosPerDay: 10,
                maxFollowupCallsPerDay: 250,
                maxVideoDurationSec: 0,
                maxDemucsPerDay: 3,
              },
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes(`/rest/v1/user_api_vault?user_id=eq.${adminId}`)) {
        return new Response(JSON.stringify([{ encrypted_keys: adminVaultCipher }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/rpc/consume_zero_config_trial')) {
        calls.push({ url, body: JSON.parse(String(init?.body || '{}')) });
        return new Response(
          JSON.stringify({
            allowed: rpcAllowed,
            daily_used: rpcUsed,
            daily_limit: 10,
            trial_used: rpcUsed,
            trial_limit: 10,
            trial_remaining: Math.max(0, 10 - rpcUsed),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/rest/v1/profiles')) {
        return new Response(
          JSON.stringify([
            {
              zero_config_daily_date: '2026-04-15',
              zero_config_daily_videos: rpcUsed,
              zero_config_trial_used: rpcUsed,
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/rest/v1/vocal_removal_usage')) {
        return new Response(JSON.stringify([{ id: 'u1' }, { id: 'u2' }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    };

    // Notice: NO GEMINI_API_KEY in env! Pool activates strictly from Admin Vault.
    const env = {
      SUPABASE_URL: 'https://demo-project-ref.supabase.co',
      SUPABASE_ANON_KEY: 'sb_publishable_demo_key_1234567890abcdef',
      SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_demo_key_1234567890abcdef',
      VAULT_MASTER_SECRET: masterSecret,
    };

    const okRes = await enforceZeroConfigTrialAccess({
      auth: SUPA_USER,
      customApiKey: null,
      consumeSlot: true,
      jobId: 'job-supa-1',
      videoDurationSec: 95,
      env,
      nowMs,
      fetchImpl: mockFetch,
    });
    assert.equal(okRes.allowed, true);
    if (okRes.allowed) {
      assert.equal(okRes.used, 1);
      assert.equal(okRes.remaining, 9);
      assert.equal(okRes.limit, 10);
    }
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.p_user_id, 'supa-uuid-123');
    assert.equal(calls[0].body.p_max_runs, 10);
    assert.equal(calls[0].body.p_max_followups, 250);
    assert.equal(calls[0].body.p_consume_slot, true);

    rpcAllowed = false;
    rpcUsed = 10;
    const blockedRes = await enforceZeroConfigTrialAccess({
      auth: SUPA_USER,
      customApiKey: null,
      consumeSlot: true,
      jobId: 'job-supa-11',
      videoDurationSec: 32,
      env,
      nowMs,
      fetchImpl: mockFetch,
    });
    assert.equal(blockedRes.allowed, false);
    if (blockedRes.allowed === false) {
      assert.equal(blockedRes.code, 'ZERO_CONFIG_TRIAL_EXHAUSTED');
      assert.equal(blockedRes.trialUsed, 10);
      assert.equal(blockedRes.trialLimit, 10);
    }

    const status = await getZeroConfigTrialStatus(SUPA_USER, env, mockFetch, nowMs);
    assert.equal(status.enabled, true);
    assert.equal(status.used, 10);
    assert.equal(status.dailyUsed, 10);
    assert.equal(status.dailyLimit, 10);
    assert.equal(status.remaining, 0);
    assert.equal(status.exhausted, true);
    assert.equal(status.demucsUsedToday, 2);
    assert.equal(status.demucsDailyLimit, 3);
    assert.equal(status.poolSource, 'admin_vault');
    assert.equal(status.poolKeyCount, 1);
  });

  it('allows up to 150 follow-up TTS/preview calls per day with used=0, then blocks the 151st with ZERO_CONFIG_TRIAL_EXHAUSTED', async () => {
    const env = { GEMINI_API_KEY: 'server-key' };
    const t0 = Date.parse('2026-04-15T05:00:00.000Z');
    assert.equal(ZERO_CONFIG_MAX_FOLLOWUP_CALLS, 150);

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

    const blocked151 = await enforceZeroConfigTrialAccess({
      auth: LOCAL_USER,
      customApiKey: null,
      consumeSlot: false,
      env,
      nowMs: t0 + 300_000,
    });
    assert.equal(blocked151.allowed, false);
    if (blocked151.allowed === false) {
      assert.equal(blocked151.status, 403);
      assert.equal(blocked151.code, 'ZERO_CONFIG_TRIAL_EXHAUSTED');
    }
  });

  it('rejects oversized (> 4.5 MB) media payloads when Admin enables maxVideoDurationSec > 0 and videoDurationSec is missing', async () => {
    const env = { GEMINI_API_KEY: 'server-key' };
    setLocalTrialPoolConfigOverride({
      ...DEFAULT_TRIAL_KEY_POOL_CONFIG,
      maxVideoDurationSec: 60,
    });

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

  it('reports exact ready poolKeyCount and env_fallback poolSource in zero-config status without leaking plaintext keys', async () => {
    const env = {
      GEMINI_API_KEYS:
        'AIzaSyDiagEnvKey1111111111,AIzaSyDiagEnvKey2222222222,AIzaSyDiagEnvKey3333333333',
    };
    const status = await getZeroConfigTrialStatus(LOCAL_USER, env);
    assert.equal(status.enabled, true);
    assert.equal(status.poolSource, 'env_fallback');
    assert.equal(status.poolKeyCount, 3);
    assert.equal(JSON.stringify(status).includes('AIzaSyDiagEnvKey'), false);
  });

  it('strictly locks paid non-admin accounts (pro/agency) to BYOK: 403 PAID_USER_BYOK_REQUIRED without calling pool, and status returns requiresByok=true + guideVideoUrl', async () => {
    const proUser: ActiveUserAuthSuccess = {
      ok: true,
      userId: 'pro-user-1',
      email: 'pro@customer.vn',
      role: 'user',
      plan: 'pro',
      mode: 'local',
    };
    const agencyUser: ActiveUserAuthSuccess = {
      ok: true,
      userId: 'agency-user-1',
      email: 'agency@customer.vn',
      role: 'user',
      plan: 'agency',
      mode: 'local',
    };
    const guideUrl = 'https://drive.google.com/file/d/1ABCdemoGuideVideo/view';
    setLocalTrialPoolConfigOverride({
      ...DEFAULT_TRIAL_KEY_POOL_CONFIG,
      guideVideoUrl: guideUrl,
    });
    const env = { GEMINI_API_KEY: 'server-key-must-never-be-used-by-paid' };

    let fetchCalls = 0;
    const spyFetch: typeof fetch = async () => {
      fetchCalls += 1;
      throw new Error('fetch should not be called when blocking paid user without BYOK');
    };

    for (const paidAuth of [proUser, agencyUser]) {
      const blocked = await enforceZeroConfigTrialAccess({
        auth: paidAuth,
        customApiKey: null,
        consumeSlot: true,
        videoDurationSec: 30,
        env,
        fetchImpl: spyFetch,
      });
      assert.equal(blocked.allowed, false);
      if (blocked.allowed === false) {
        assert.equal(blocked.status, 403);
        assert.equal(blocked.code, 'PAID_USER_BYOK_REQUIRED');
        assert.equal(blocked.trialLimit, 0);
      }
      assert.equal(fetchCalls, 0);

      // Supplying personal BYOK immediately bypasses cleanly
      const allowedWithKey = await enforceZeroConfigTrialAccess({
        auth: paidAuth,
        customApiKey: 'AIzaSyPersonalPaidKey1234567890',
        consumeSlot: true,
        videoDurationSec: 180,
        env,
        fetchImpl: spyFetch,
      });
      assert.equal(allowedWithKey.allowed, true);
      if (allowedWithKey.allowed) {
        assert.equal(allowedWithKey.bypassed, true);
      }

      const status = await getZeroConfigTrialStatus(paidAuth, env);
      assert.equal(status.enabled, false);
      assert.equal(status.requiresByok, true);
      assert.equal(status.limit, 0);
      assert.equal(status.dailyLimit, 0);
      assert.equal(status.remaining, 0);
      assert.equal(status.poolSource, 'none');
      assert.equal(status.poolKeyCount, 0);
      assert.equal(status.guideVideoUrl, guideUrl);
    }

    // Admin with agency plan MUST still be exempt and allowed cleanly
    const adminAccess = await enforceZeroConfigTrialAccess({
      auth: LOCAL_ADMIN,
      customApiKey: null,
      consumeSlot: true,
      videoDurationSec: 180,
      env,
    });
    assert.equal(adminAccess.allowed, true);
    if (adminAccess.allowed) assert.equal(adminAccess.bypassed, true);
  });
});
