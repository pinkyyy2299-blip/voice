import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_429_COOLDOWN_MS,
  DEFAULT_TRIAL_KEY_POOL_CONFIG,
  DEFAULT_TRIAL_MAX_DEMUCS_PER_DAY,
  DEFAULT_TRIAL_MAX_FOLLOWUP_CALLS_PER_DAY,
  DEFAULT_TRIAL_MAX_VIDEOS_PER_DAY,
  LARGE_POOL_MAX_ATTEMPTS,
  MAX_POOL_KEYS_PER_REQUEST,
  PER_DAY_OR_LIMIT_ZERO_429_COOLDOWN_MS,
  TRIAL_POOL_SETTING_ID,
  countReadySystemPoolKeys,
  decryptSystemPoolKeysBundle,
  decryptUserVaultActiveKeys,
  encryptSystemPoolKeysBundle,
  executeWithSystemKeyPool,
  extractEnvFallbackKeys,
  getMaskedSystemPoolKeys,
  getTrialPoolPublicPolicy,
  getVietnamDateString,
  getVietnamDayStartIso,
  hasAvailableSystemPoolKey,
  hashKeySha256,
  invalidateSystemKeyPoolCache,
  normalizeTrialKeyPoolConfig,
  parseRawSystemKeyLines,
  resetSystemKeyPoolStateForTesting,
  resolveEffectivePoolMaxAttempts,
  type PoolExecutionDiagnostics,
} from './systemKeyPool.ts';
import { handleAdminTrialPoolRequest } from './adminTrialPoolEngine.ts';
import { redactServerErrorText } from './errorRedaction.ts';
import { encryptServerVaultPayload } from './vaultEngine.ts';
import { encryptVaultPayload } from '../src/utils/authCrypto.ts';

const MASTER_SECRET = 'test-vault-master-secret-32-chars-minimum-999';
const ADMIN_UUID = '11111111-2222-4333-8444-555555555555';

const SUPA_BASE_ENV = {
  SUPABASE_URL: 'https://pool-test-ref.supabase.co',
  SUPABASE_ANON_KEY: 'sb_publishable_pool_test_key_1234567890abcdef',
  SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_pool_test_service_1234567890abcdef',
  VAULT_MASTER_SECRET: MASTER_SECRET,
};

describe('systemKeyPool & adminTrialPoolEngine', () => {
  beforeEach(() => {
    resetSystemKeyPoolStateForTesting();
  });

  afterEach(() => {
    resetSystemKeyPoolStateForTesting();
  });

  it('computes Vietnam calendar date & day start in Asia/Ho_Chi_Minh (UTC+7)', () => {
    // 2026-04-15T16:59:59Z = 2026-04-15 23:59:59 VN
    const beforeMidnight = Date.parse('2026-04-15T16:59:59.000Z');
    // 2026-04-15T17:00:00Z = 2026-04-16 00:00:00 VN
    const afterMidnight = Date.parse('2026-04-15T17:00:00.000Z');

    assert.equal(getVietnamDateString(beforeMidnight), '2026-04-15');
    assert.equal(getVietnamDateString(afterMidnight), '2026-04-16');
    assert.equal(getVietnamDayStartIso(afterMidnight), '2026-04-15T17:00:00.000Z');
  });

  it('parses, encrypts, decrypts, and masks system pool keys without exposing plaintext', () => {
    const rawInput = [
      'Key Chính | AIzaSyPoolKeyAlpha1111111111',
      'AIzaSyPoolKeyBeta2222222222, AIzaSyPoolKeyGamma3333333333',
      'AIzaSyPoolKeyAlpha1111111111', // duplicate
      'short', // invalid
    ].join('\n');

    const parsed = parseRawSystemKeyLines(rawInput);
    assert.equal(parsed.keys.length, 3);
    assert.equal(parsed.duplicateCount, 1);
    assert.equal(parsed.invalidCount, 1);
    assert.equal(parsed.keys[0].label, 'Key Chính');
    assert.equal(parsed.keys[0].key, 'AIzaSyPoolKeyAlpha1111111111');

    const encrypted = encryptSystemPoolKeysBundle(MASTER_SECRET, parsed.keys);
    assert.equal(encrypted.includes('AIzaSyPoolKeyAlpha1111111111'), false);

    const decrypted = decryptSystemPoolKeysBundle(MASTER_SECRET, encrypted);
    assert.equal(decrypted.length, 3);
    assert.equal(decrypted[1].key, 'AIzaSyPoolKeyBeta2222222222');

    // Wrong master secret fails closed
    assert.deepEqual(decryptSystemPoolKeysBundle('wrong-secret-0000000000000000', encrypted), []);

    // Masked keys never contain full plaintext key
    const masked = getMaskedSystemPoolKeys(MASTER_SECRET, encrypted);
    assert.equal(masked.length, 3);
    for (let i = 0; i < masked.length; i++) {
      assert.equal(masked[i].maskedKey.includes(parsed.keys[i].key), false);
      assert.ok(masked[i].maskedKey.includes('...'));
    }
  });

  it('decrypts both v2 server-encrypted and legacy v1 user_api_vault envelopes and filters out invalid keys', async () => {
    const v2Cipher = encryptServerVaultPayload(MASTER_SECRET, ADMIN_UUID, {
      keys: [
        { id: 'k1', label: 'Good V2', key: 'AIzaSyAdminV2GoodKey11111111', status: 'active' },
        { id: 'k2', label: 'Revoked', key: 'AIzaSyAdminV2BadKey222222222', status: 'invalid' },
        { id: 'k3', label: 'Cooling', key: 'AIzaSyAdminV2CoolKey33333333', status: 'cooldown' },
      ],
    });
    const v2Keys = await decryptUserVaultActiveKeys({
      userId: ADMIN_UUID,
      encryptedKeys: v2Cipher,
      masterSecret: MASTER_SECRET,
    });
    assert.equal(v2Keys.length, 2);
    assert.deepEqual(
      v2Keys.map((k) => k.key),
      ['AIzaSyAdminV2GoodKey11111111', 'AIzaSyAdminV2CoolKey33333333']
    );

    const v1Cipher = await encryptVaultPayload(ADMIN_UUID, {
      keys: [
        { id: 'v1a', label: 'Legacy V1', key: 'AIzaSyLegacyV1Key11111111111', status: 'active' },
        { id: 'v1b', label: 'Legacy Bad', key: 'AIzaSyLegacyV1BadKey22222222', status: 'invalid' },
      ],
    });
    const v1Keys = await decryptUserVaultActiveKeys({
      userId: ADMIN_UUID,
      encryptedKeys: v1Cipher,
    });
    assert.equal(v1Keys.length, 1);
    assert.equal(v1Keys[0].key, 'AIzaSyLegacyV1Key11111111111');
  });

  it('resolves key sources in priority order: system_pool > admin_vault > env fallback, and refreshes on invalidateSystemKeyPoolCache', async () => {
    const adminVaultCipher = encryptServerVaultPayload(MASTER_SECRET, ADMIN_UUID, {
      keys: [
        { id: 'a1', label: 'Admin Vault 1', key: 'AIzaSyAdminVaultKey111111111', status: 'active' },
        { id: 'a2', label: 'Admin Vault 2', key: 'AIzaSyAdminVaultKey222222222', status: 'active' },
      ],
    });
    const sysPoolCipher = encryptSystemPoolKeysBundle(MASTER_SECRET, [
      { label: 'Sys 1', key: 'AIzaSyDedicatedSysKey1111111' },
    ]);

    let settingValue: Record<string, unknown> = {
      ...DEFAULT_TRIAL_KEY_POOL_CONFIG,
      enabled: true,
      source: 'admin_vault',
      adminUserId: null,
      encryptedSystemKeys: sysPoolCipher,
    };

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes(`/rest/v1/admin_settings?id=eq.${TRIAL_POOL_SETTING_ID}`)) {
        return new Response(JSON.stringify([{ value: settingValue }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/rest/v1/profiles?role=eq.admin')) {
        return new Response(JSON.stringify([{ id: ADMIN_UUID }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes(`/rest/v1/user_api_vault?user_id=eq.${ADMIN_UUID}`)) {
        return new Response(JSON.stringify([{ encrypted_keys: adminVaultCipher }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    };

    // 1. source === 'admin_vault' -> loads 2 primary admin vault keys + appends 1 backup system_pool key (total 3)
    const p1 = await getTrialPoolPublicPolicy(SUPA_BASE_ENV, mockFetch);
    assert.equal(p1.activeSourceResolved, 'admin_vault');
    assert.equal(p1.availableKeyCount, 3);
    assert.equal('encryptedSystemKeys' in p1, false);
    assert.equal(await hasAvailableSystemPoolKey(SUPA_BASE_ENV, mockFetch), true);

    let usedKey = '';
    await executeWithSystemKeyPool(
      async (apiKey) => {
        usedKey = apiKey;
        return 'ok';
      },
      { env: SUPA_BASE_ENV, fetchImpl: mockFetch, random: () => 0 }
    );
    assert.equal(usedKey, 'AIzaSyAdminVaultKey111111111');

    // 2. Switch config to 'system_pool' + invalidateSystemKeyPoolCache() -> primary system_pool key first + 2 backup admin_vault keys merged (total 3)
    settingValue = {
      ...settingValue,
      source: 'system_pool',
    };
    invalidateSystemKeyPoolCache();

    const p2 = await getTrialPoolPublicPolicy(SUPA_BASE_ENV, mockFetch);
    assert.equal(p2.activeSourceResolved, 'system_pool');
    assert.equal(p2.availableKeyCount, 3);

    await executeWithSystemKeyPool(
      async (apiKey) => {
        usedKey = apiKey;
        return 'ok';
      },
      { env: SUPA_BASE_ENV, fetchImpl: mockFetch, random: () => 0 }
    );
    assert.equal(usedKey, 'AIzaSyDedicatedSysKey1111111');

    // 3. Disable pool -> availableKeyCount = 0 and executeWithSystemKeyPool throws SYSTEM_POOL_UNAVAILABLE
    settingValue = { ...settingValue, enabled: false };
    invalidateSystemKeyPoolCache();
    assert.equal(await hasAvailableSystemPoolKey(SUPA_BASE_ENV, mockFetch), false);
    await assert.rejects(
      () =>
        executeWithSystemKeyPool(async () => 'never', {
          env: SUPA_BASE_ENV,
          fetchImpl: mockFetch,
        }),
      (err: unknown) => {
        const rec = err as { code?: string; status?: number };
        assert.equal(rec.code, 'SYSTEM_POOL_UNAVAILABLE');
        assert.equal(rec.status, 401);
        return true;
      }
    );
  });

  it('extracts deduplicated env fallback keys from GEMINI_API_KEYS + GEMINI_API_KEY', () => {
    const envKeys = extractEnvFallbackKeys({
      GEMINI_API_KEYS: 'AIzaSyEnvKey11111111111, AIzaSyEnvKey22222222222\nAIzaSyEnvKey11111111111',
      GEMINI_API_KEY: 'AIzaSyEnvKey33333333333',
    });
    assert.deepEqual(
      envKeys.map((k) => k.apiKey),
      ['AIzaSyEnvKey11111111111', 'AIzaSyEnvKey22222222222', 'AIzaSyEnvKey33333333333']
    );
  });

  it('rotates across healthy keys, cools down 429 and blocks invalid keys, caps attempts at 6, and does not rotate on non-key errors', async () => {
    const env = {
      GEMINI_API_KEYS: [
        'AIzaSyRotKey111111111111',
        'AIzaSyRotKey222222222222',
        'AIzaSyRotKey333333333333',
        'AIzaSyRotKey444444444444',
        'AIzaSyRotKey555555555555',
        'AIzaSyRotKey666666666666',
        'AIzaSyRotKey777777777777',
      ].join(','),
    };
    const t0 = 1_750_000_000_000;
    assert.equal(MAX_POOL_KEYS_PER_REQUEST, 6);

    // 1. Key #1 hits 429, Key #2 hits 400 API_KEY_INVALID, Key #3 succeeds
    const attempted: string[] = [];
    const result = await executeWithSystemKeyPool(
      async (apiKey) => {
        attempted.push(apiKey);
        if (apiKey === 'AIzaSyRotKey111111111111') {
          const e = new Error('RESOURCE_EXHAUSTED 429') as Error & { status?: number };
          e.status = 429;
          throw e;
        }
        if (apiKey === 'AIzaSyRotKey222222222222') {
          const e = new Error('API_KEY_INVALID') as Error & { status?: number };
          e.status = 400;
          throw e;
        }
        return `served-by:${apiKey}`;
      },
      { env, nowMs: t0, random: () => 0 }
    );
    assert.equal(result, 'served-by:AIzaSyRotKey333333333333');
    assert.deepEqual(attempted, [
      'AIzaSyRotKey111111111111',
      'AIzaSyRotKey222222222222',
      'AIzaSyRotKey333333333333',
    ]);

    // 2. Subsequent call skips cooled #1 and invalid #2 automatically
    const nextUsed: string[] = [];
    await executeWithSystemKeyPool(
      async (apiKey) => {
        nextUsed.push(apiKey);
        return 'ok';
      },
      { env, nowMs: t0 + 10_000 }
    );
    assert.equal(nextUsed.length, 1);
    assert.notEqual(nextUsed[0], 'AIzaSyRotKey111111111111');
    assert.notEqual(nextUsed[0], 'AIzaSyRotKey222222222222');

    // 3. Non-key error (e.g. 404 model not found) propagates immediately after 1 attempt
    let nonKeyAttempts = 0;
    await assert.rejects(
      () =>
        executeWithSystemKeyPool(
          async () => {
            nonKeyAttempts += 1;
            const e = new Error('Model not found') as Error & { status?: number };
            e.status = 404;
            throw e;
          },
          { env, nowMs: t0 + 20_000 }
        ),
      /Model not found/
    );
    assert.equal(nonKeyAttempts, 1);

    // 4. Fresh 7-key pool where all fail with 429 (long retryAfter > 8s) -> capped strictly at MAX_POOL_KEYS_PER_REQUEST (6)
    resetSystemKeyPoolStateForTesting();
    let maxAttemptsHit = 0;
    await assert.rejects(() =>
      executeWithSystemKeyPool(
        async () => {
          maxAttemptsHit += 1;
          const e = new Error('429 RESOURCE_EXHAUSTED retry in 30s') as Error & {
            status?: number;
            retryAfterSec?: number;
          };
          e.status = 429;
          e.retryAfterSec = 30;
          throw e;
        },
        { env, nowMs: t0 + 30_000, random: () => 0, sleep: async () => {} }
      )
    );
    assert.equal(maxAttemptsHit, MAX_POOL_KEYS_PER_REQUEST);

    // 5. After cooling the 7th key too, next call immediately returns 429 SYSTEM_POOL_RATE_LIMITED
    await assert.rejects(() =>
      executeWithSystemKeyPool(
        async () => {
          const e = new Error('429 RESOURCE_EXHAUSTED retry in 30s') as Error & {
            status?: number;
            retryAfterSec?: number;
          };
          e.status = 429;
          e.retryAfterSec = 30;
          throw e;
        },
        { env, nowMs: t0 + 31_000, random: () => 0, sleep: async () => {} }
      )
    );
    await assert.rejects(
      () =>
        executeWithSystemKeyPool(async () => 'never', {
          env,
          nowMs: t0 + 32_000,
        }),
      (err: unknown) => {
        const rec = err as { code?: string; status?: number };
        assert.equal(rec.code, 'SYSTEM_POOL_RATE_LIMITED');
        assert.equal(rec.status, 429);
        return true;
      }
    );
  });

  it('randomizes starting key per request, rotates on 403, and performs 1.5-3s backoff retry on short RPM 429 (<=8s)', async () => {
    const env = {
      GEMINI_API_KEYS: [
        'AIzaSyRandKey11111111111',
        'AIzaSyRandKey22222222222',
        'AIzaSyRandKey33333333333',
        'AIzaSyRandKey44444444444',
      ].join(','),
    };
    const t0 = 1_760_000_000_000;

    // 1. Policy reports env_fallback & exact readyKeyCount
    const policy = await getTrialPoolPublicPolicy(env);
    assert.equal(policy.activeSourceResolved, 'env_fallback');
    assert.equal(policy.availableKeyCount, 4);
    assert.equal(policy.readyKeyCount, 4);

    // 2. Random start index 0.5 picks key index 2 (not always index 0!)
    let firstPicked = '';
    await executeWithSystemKeyPool(
      async (apiKey) => {
        firstPicked = apiKey;
        return 'ok';
      },
      { env, nowMs: t0, random: () => 0.5 }
    );
    assert.equal(firstPicked, 'AIzaSyRandKey33333333333');

    // 3. 403 permission error rotates cleanly to the next key in the same request
    const seen403: string[] = [];
    const recovered403 = await executeWithSystemKeyPool(
      async (apiKey) => {
        seen403.push(apiKey);
        if (seen403.length === 1) {
          const e = new Error('PERMISSION_DENIED 403') as Error & { status?: number };
          e.status = 403;
          throw e;
        }
        return `ok-after-403:${apiKey}`;
      },
      { env, nowMs: t0 + 1000, random: () => 0 }
    );
    assert.equal(seen403.length, 2);
    assert.equal(recovered403, 'ok-after-403:AIzaSyRandKey22222222222');

    // 4. All tried keys hit short RPM 429 (retryAfterSec <= 8) -> sleeps 1.5-3s and retries 1 more key
    resetSystemKeyPoolStateForTesting();
    const sleeps: number[] = [];
    let shortRpmCalls = 0;
    const recoveredAfterBackoff = await executeWithSystemKeyPool(
      async (apiKey) => {
        shortRpmCalls += 1;
        if (shortRpmCalls <= 4) {
          const e = new Error('429 RESOURCE_EXHAUSTED retry in 5s') as Error & {
            status?: number;
            retryAfterSec?: number;
          };
          e.status = 429;
          e.retryAfterSec = 5;
          throw e;
        }
        return `recovered-after-backoff:${apiKey}`;
      },
      {
        env,
        nowMs: t0 + 5000,
        random: () => 0.25,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      }
    );
    assert.equal(shortRpmCalls, 5);
    assert.equal(sleeps.length, 1);
    assert.ok(sleeps[0] >= 1500 && sleeps[0] <= 3000, `Expected 1500-3000ms sleep, got ${sleeps[0]}`);
    assert.ok(recoveredAfterBackoff.startsWith('recovered-after-backoff:AIzaSyRandKey'));
  });

  it('handleAdminTrialPoolRequest rejects non-admins and NEVER leaks plaintext or encrypted keys on GET/POST', async () => {
    // 1. Unauthenticated in local mode -> 401
    const unauth = await handleAdminTrialPoolRequest({
      method: 'GET',
      headers: {},
      env: {},
    });
    assert.equal(unauth.status, 401);

    // 2. Non-admin in Supabase mode -> 403
    const prevFetch = globalThis.fetch;
    let storedSettingRow: Record<string, unknown> = { ...DEFAULT_TRIAL_KEY_POOL_CONFIG };
    let callerRole = 'user';

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method || 'GET').toUpperCase();

      if (url.endsWith('/auth/v1/user')) {
        return new Response(
          JSON.stringify({
            id: ADMIN_UUID,
            email: callerRole === 'admin' ? 'boss@khmerstudio.vn' : 'customer@shop.vn',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes(`/rest/v1/profiles?id=eq.${ADMIN_UUID}`)) {
        return new Response(JSON.stringify([{ role: callerRole, status: 'active' }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/rest/v1/profiles?role=eq.admin')) {
        return new Response(
          JSON.stringify([{ id: ADMIN_UUID, email: 'boss@khmerstudio.vn', full_name: 'Super Admin' }]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/rest/v1/user_api_vault')) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/rest/v1/admin_settings') && method === 'GET') {
        return new Response(JSON.stringify([{ value: storedSettingRow }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/rest/v1/admin_settings') && method === 'POST') {
        const payload = JSON.parse(String(init?.body || '{}')) as { value: Record<string, unknown> };
        storedSettingRow = payload.value;
        return new Response('', { status: 201 });
      }
      return new Response('not found', { status: 404 });
    };

    globalThis.fetch = mockFetch;
    try {
      const userRes = await handleAdminTrialPoolRequest({
        method: 'GET',
        headers: { authorization: 'Bearer user-jwt' },
        env: SUPA_BASE_ENV,
        fetchImpl: mockFetch,
      });
      assert.equal(userRes.status, 403);

      // 3. Admin POST saves encrypted system pool keys + custom quotas
      callerRole = 'admin';
      const secretKey1 = 'AIzaSySuperSecretTrialKey11111111';
      const secretKey2 = 'AIzaSySuperSecretTrialKey22222222';
      const postRes = await handleAdminTrialPoolRequest({
        method: 'POST',
        headers: { authorization: 'Bearer admin-jwt' },
        body: {
          enabled: true,
          source: 'system_pool',
          rawSystemKeys: `Key 1 | ${secretKey1}\nKey 2 | ${secretKey2}`,
          maxVideosPerDay: 12,
          maxFollowupCallsPerDay: 300,
          maxVideoDurationSec: 90,
          maxDemucsPerDay: 4,
        },
        env: SUPA_BASE_ENV,
        fetchImpl: mockFetch,
      });

      assert.equal(postRes.status, 200);
      assert.equal(postRes.headers['Cache-Control'], 'no-store, no-cache, must-revalidate, private');
      const serializedPost = JSON.stringify(postRes.body);
      assert.equal(serializedPost.includes(secretKey1), false, 'Plaintext key 1 leaked in POST response!');
      assert.equal(serializedPost.includes(secretKey2), false, 'Plaintext key 2 leaked in POST response!');
      assert.equal(serializedPost.includes('encryptedSystemKeys'), false, 'Ciphertext field leaked in POST response!');

      const cfg = postRes.body.config as Record<string, unknown>;
      assert.equal(cfg.source, 'system_pool');
      assert.equal(cfg.systemPoolKeyCount, 2);
      assert.equal(cfg.maxVideosPerDay, 12);
      assert.equal(cfg.maxFollowupCallsPerDay, 300);
      assert.equal(cfg.maxVideoDurationSec, 90);
      assert.equal(cfg.maxDemucsPerDay, 4);
      assert.equal(postRes.body.activeSourceResolved, 'system_pool');
      assert.equal(postRes.body.activeSourceKeyCount, 2);

      // 4. Subsequent GET also never leaks plaintext keys or ciphertext
      const getRes = await handleAdminTrialPoolRequest({
        method: 'GET',
        headers: { authorization: 'Bearer admin-jwt' },
        env: SUPA_BASE_ENV,
        fetchImpl: mockFetch,
      });
      assert.equal(getRes.status, 200);
      const serializedGet = JSON.stringify(getRes.body);
      assert.equal(serializedGet.includes(secretKey1), false, 'Plaintext key 1 leaked in GET response!');
      assert.equal(serializedGet.includes(secretKey2), false, 'Plaintext key 2 leaked in GET response!');
      assert.equal(serializedGet.includes('encryptedSystemKeys'), false, 'Ciphertext field leaked in GET response!');
      const masked = getRes.body.systemPoolMaskedKeys as Array<{ label: string; maskedKey: string }>;
      assert.equal(masked.length, 2);
      assert.equal(masked[0].label, 'Key 1');

      // 5. Invalid non-UUID adminUserId in Supabase mode -> 400
      const badUuid = await handleAdminTrialPoolRequest({
        method: 'POST',
        headers: { authorization: 'Bearer admin-jwt' },
        body: { adminUserId: 'not-a-uuid' },
        env: SUPA_BASE_ENV,
        fetchImpl: mockFetch,
      });
      assert.equal(badUuid.status, 400);
      assert.equal(badUuid.body.code, 'INVALID_ADMIN_ID');
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it('isolates text vs tts cooldown buckets, uses 60s default cooldown (not 15m), auto-waits when earliestWaitMs <= 8s, and attaches retryAfterSec on SYSTEM_POOL_RATE_LIMITED', async () => {
    assert.equal(DEFAULT_429_COOLDOWN_MS, 60_000);
    const key1 = 'AIzaSyBucketKey111111111111';
    const env = { GEMINI_API_KEYS: key1 };
    const t0 = 1_770_000_000_000;

    // 1. 429 without retryAfterSec on 'tts' bucket cools ONLY 'tts' for 60s, NOT 'text'!
    await assert.rejects(() =>
      executeWithSystemKeyPool(
        async () => {
          throw Object.assign(new Error('429 RESOURCE_EXHAUSTED'), { status: 429 });
        },
        { env, nowMs: t0, bucket: 'tts', random: () => 0, sleep: async () => {} }
      )
    );

    assert.equal(countReadySystemPoolKeys([{ key: key1 }], t0 + 10_000, 'tts').ready, 0);
    assert.equal(countReadySystemPoolKeys([{ key: key1 }], t0 + 10_000, 'text').ready, 1);

    // 'text' bucket still executes immediately on the exact same key!
    const textRes = await executeWithSystemKeyPool(async (k) => `text:${k}`, {
      env,
      nowMs: t0 + 10_000,
      bucket: 'text',
      random: () => 0,
    });
    assert.equal(textRes, `text:${key1}`);

    // 'tts' bucket recovers automatically after 60s (NOT locked for 15 minutes!)
    assert.equal(countReadySystemPoolKeys([{ key: key1 }], t0 + 61_000, 'tts').ready, 1);
    const ttsRecovered = await executeWithSystemKeyPool(async (k) => `tts:${k}`, {
      env,
      nowMs: t0 + 61_000,
      bucket: 'tts',
      random: () => 0,
    });
    assert.equal(ttsRecovered, `tts:${key1}`);

    // 2. When all keys are cooling with earliestWaitMs > 8s -> throws SYSTEM_POOL_RATE_LIMITED with clamped retryAfterSec
    resetSystemKeyPoolStateForTesting();
    await assert.rejects(() =>
      executeWithSystemKeyPool(
        async () => {
          throw Object.assign(new Error('429 retry in 35s'), { status: 429, retryAfterSec: 35 });
        },
        { env, nowMs: t0, bucket: 'tts', random: () => 0, sleep: async () => {} }
      )
    );

    await assert.rejects(
      () =>
        executeWithSystemKeyPool(async () => 'never', {
          env,
          nowMs: t0 + 5_000, // 30s remaining (> 8s)
          bucket: 'tts',
          sleep: async () => {},
        }),
      (err: unknown) => {
        const rec = err as { code?: string; status?: number; retryAfterSec?: number };
        assert.equal(rec.code, 'SYSTEM_POOL_RATE_LIMITED');
        assert.equal(rec.status, 429);
        assert.equal(rec.retryAfterSec, 30);
        return true;
      }
    );

    // 3. When earliestWaitMs <= 8s (e.g. 5s left) -> server auto-sleeps earliestWaitMs + 300ms and retries the recovered key!
    const autoWaitSleeps: number[] = [];
    const recoveredAfterAutoWait = await executeWithSystemKeyPool(
      async (k) => `recovered-short-wait:${k}`,
      {
        env,
        nowMs: t0 + 30_000, // 5s remaining <= 8s
        bucket: 'tts',
        sleep: async (ms) => {
          autoWaitSleeps.push(ms);
        },
      }
    );
    assert.equal(recoveredAfterAutoWait, `recovered-short-wait:${key1}`);
    assert.deepEqual(autoWaitSleeps, [5300]);
  });

  it('scans ALL active admin vaults (skipping empty Admin #1 to collect Admin #2 keys) and merges deduplicated backup sources', async () => {
    const admin1Id = 'aaaaaaaa-1111-4111-8111-111111111111';
    const admin2Id = 'bbbbbbbb-2222-4222-8222-222222222222';
    const sharedKey = 'AIzaSySharedAcrossSources11111';
    const admin2Key = 'AIzaSyAdminTwoUniqueKey2222222';
    const sysBackupKey = 'AIzaSySystemBackupKey333333333';
    const envBackupKey = 'AIzaSyEnvBackupKey444444444444';

    const admin2VaultCipher = encryptServerVaultPayload(MASTER_SECRET, admin2Id, {
      keys: [
        { id: 'k1', label: 'Shared', key: sharedKey, status: 'active' },
        { id: 'k2', label: 'Admin2 Unique', key: admin2Key, status: 'active' },
      ],
    });
    const sysPoolCipher = encryptSystemPoolKeysBundle(MASTER_SECRET, [
      { label: 'Dup Shared', key: sharedKey },
      { label: 'Sys Backup', key: sysBackupKey },
    ]);

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes(`/rest/v1/admin_settings?id=eq.${TRIAL_POOL_SETTING_ID}`)) {
        return new Response(
          JSON.stringify([
            {
              value: {
                ...DEFAULT_TRIAL_KEY_POOL_CONFIG,
                enabled: true,
                source: 'admin_vault',
                adminUserId: null,
                encryptedSystemKeys: sysPoolCipher,
              },
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/rest/v1/profiles?role=eq.admin&status=eq.active')) {
        // Must NOT have &limit=1 so both admins are scanned!
        assert.equal(url.includes('limit=1'), false);
        return new Response(JSON.stringify([{ id: admin1Id }, { id: admin2Id }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes(`/rest/v1/user_api_vault?user_id=eq.${admin1Id}`)) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes(`/rest/v1/user_api_vault?user_id=eq.${admin2Id}`)) {
        return new Response(JSON.stringify([{ encrypted_keys: admin2VaultCipher }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    };

    const envWithBackup = {
      ...SUPA_BASE_ENV,
      GEMINI_API_KEY: envBackupKey,
    };

    const policy = await getTrialPoolPublicPolicy(envWithBackup, mockFetch);
    assert.equal(policy.activeSourceResolved, 'admin_vault');
    // 2 unique from Admin #2 + 1 unique from system_pool + 1 unique from env = 4 deduplicated keys
    assert.equal(policy.availableKeyCount, 4);

    // Exhaust all 4 keys via 429 to confirm exact merged order (primary admin_vault -> system_pool -> env_fallback)
    const triedKeys: string[] = [];
    await assert.rejects(() =>
      executeWithSystemKeyPool(
        async (apiKey) => {
          triedKeys.push(apiKey);
          throw Object.assign(new Error('429 retry in 30s'), { status: 429, retryAfterSec: 30 });
        },
        {
          env: envWithBackup,
          fetchImpl: mockFetch,
          random: () => 0,
          sleep: async () => {},
        }
      )
    );
    assert.deepEqual(triedKeys, [sharedKey, admin2Key, sysBackupKey, envBackupKey]);
  });

  it('scales max attempts for large pools (>10 keys -> up to 15), isolates per-model healthScope with 2h RPD/limit:0 cooldown, prioritizes vaultStatus ready before cooldown, and enforces deadlineMs', async () => {
    // 1. Constant and attempt scaling check
    assert.equal(MAX_POOL_KEYS_PER_REQUEST, 6);
    assert.equal(LARGE_POOL_MAX_ATTEMPTS, 15);
    assert.equal(PER_DAY_OR_LIMIT_ZERO_429_COOLDOWN_MS, 2 * 60 * 60 * 1000);
    assert.equal(resolveEffectivePoolMaxAttempts(4), 4);
    assert.equal(resolveEffectivePoolMaxAttempts(7), 6);
    assert.equal(resolveEffectivePoolMaxAttempts(10), 6);
    assert.equal(resolveEffectivePoolMaxAttempts(12), 12);
    assert.equal(resolveEffectivePoolMaxAttempts(60), 15);
    assert.equal(resolveEffectivePoolMaxAttempts(60, 4), 4);

    // 2. Large pool (18 keys) tries up to 15 keys and attaches redacted poolDiag (zero plaintext AIza...)
    const largeKeys = Array.from({ length: 18 }, (_, i) =>
      `AIzaSyLargePoolKey${String(i + 1).padStart(2, '0')}AAAAAAAA`
    );
    const largeEnv = { GEMINI_API_KEYS: largeKeys.join(',') };
    const t0 = 1_780_000_000_000;
    let largeAttempts = 0;
    let largeError: unknown;
    await assert.rejects(
      () =>
        executeWithSystemKeyPool(
          async () => {
            largeAttempts += 1;
            throw Object.assign(
              new Error('429 RESOURCE_EXHAUSTED quota exceeded GenerateRequestsPerDayPerProjectPerModel'),
              { status: 429 }
            );
          },
          {
            env: largeEnv,
            nowMs: t0,
            healthScope: 'gemini-2.5-flash-lite',
            random: () => 0,
            sleep: async () => {},
          }
        ),
      (err: unknown) => {
        largeError = err;
        return true;
      }
    );
    assert.equal(largeAttempts, 15);
    const largeRec = largeError as {
      poolDiag?: PoolExecutionDiagnostics;
      retryAfterSec?: number;
      message?: string;
    };
    assert.ok(largeRec.poolDiag);
    assert.equal(largeRec.poolDiag.totalKeys, 18);
    assert.equal(largeRec.poolDiag.attemptedKeys, 15);
    assert.equal(largeRec.poolDiag.rateLimitPerDayCount, 15);
    assert.equal(largeRec.poolDiag.rateLimitPerMinuteCount, 0);
    assert.equal(largeRec.poolDiag.scope, 'gemini-2.5-flash-lite');
    // Pure per-day 429 MUST NOT attach a fake short retryAfterSec
    assert.equal(largeRec.retryAfterSec, undefined);
    // Zero plaintext keys leaked in error or diagnostics
    const serializedDiag = JSON.stringify(largeRec.poolDiag);
    assert.equal(serializedDiag.includes('AIzaSy'), false);

    // 3. Per-model healthScope isolation + 2-hour cooldown for RPD/limit:0
    // Keys 1..15 are cooled on 'gemini-2.5-flash-lite' for 2 hours, but ALL 18 remain ready on 'gemini-2.5-flash'!
    assert.equal(
      countReadySystemPoolKeys(
        largeKeys.map((key) => ({ key })),
        t0 + 60 * 60 * 1000, // +1 hour (< 2h)
        'gemini-2.5-flash-lite'
      ).ready,
      3
    );
    assert.equal(
      countReadySystemPoolKeys(
        largeKeys.map((key) => ({ key })),
        t0 + 60 * 60 * 1000,
        'gemini-2.5-flash'
      ).ready,
      18
    );
    // After 2 hours + 1s, all 18 recover on 'gemini-2.5-flash-lite'
    assert.equal(
      countReadySystemPoolKeys(
        largeKeys.map((key) => ({ key })),
        t0 + PER_DAY_OR_LIMIT_ZERO_429_COOLDOWN_MS + 1000,
        'gemini-2.5-flash-lite'
      ).ready,
      18
    );

    // 4. vaultStatus === 'ready' keys are ALWAYS tried before vaultStatus === 'cooldown' keys
    resetSystemKeyPoolStateForTesting();
    const coolVaultKey = 'AIzaSyVaultCoolFirst111111111';
    const readyVaultKey = 'AIzaSyVaultReadySecond2222222';
    const vaultCipher = encryptServerVaultPayload(MASTER_SECRET, ADMIN_UUID, {
      keys: [
        { id: 'c1', label: 'Cooling Key', key: coolVaultKey, status: 'cooldown' },
        { id: 'r1', label: 'Ready Key', key: readyVaultKey, status: 'active' },
      ],
    });
    const decryptedBoth = await decryptUserVaultActiveKeys({
      userId: ADMIN_UUID,
      encryptedKeys: vaultCipher,
      masterSecret: MASTER_SECRET,
    });
    // Non-regression: decryptUserVaultActiveKeys MUST still return both keys!
    assert.equal(decryptedBoth.length, 2);
    assert.equal(decryptedBoth[0].vaultStatus, 'cooldown');
    assert.equal(decryptedBoth[1].vaultStatus, 'ready');

    const vaultFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes(`/rest/v1/admin_settings?id=eq.${TRIAL_POOL_SETTING_ID}`)) {
        return new Response(
          JSON.stringify([
            {
              value: {
                ...DEFAULT_TRIAL_KEY_POOL_CONFIG,
                enabled: true,
                source: 'admin_vault',
                adminUserId: ADMIN_UUID,
              },
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes(`/rest/v1/user_api_vault?user_id=eq.${ADMIN_UUID}`)) {
        return new Response(JSON.stringify([{ encrypted_keys: vaultCipher }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    };

    const orderSeen: string[] = [];
    await assert.rejects(() =>
      executeWithSystemKeyPool(
        async (apiKey) => {
          orderSeen.push(apiKey);
          throw Object.assign(new Error('429 retry in 30s'), { status: 429, retryAfterSec: 30 });
        },
        {
          env: SUPA_BASE_ENV,
          fetchImpl: vaultFetch,
          random: () => 0,
          sleep: async () => {},
        }
      )
    );
    assert.deepEqual(orderSeen, [readyVaultKey, coolVaultKey]);

    // 5. Wall-clock deadlineMs stops rotation cleanly before hitting Vercel 60s timeout
    resetSystemKeyPoolStateForTesting();
    let virtualClock = t0;
    let deadlineAttempts = 0;
    let deadlineErr: unknown;
    await assert.rejects(
      () =>
        executeWithSystemKeyPool(
          async () => {
            deadlineAttempts += 1;
            virtualClock += 15_000; // Each call takes 15s -> after 2 calls (30s) >= deadlineMs 25s
            throw Object.assign(new Error('429 RESOURCE_EXHAUSTED retry in 30s'), {
              status: 429,
              retryAfterSec: 30,
            });
          },
          {
            env: largeEnv,
            nowMs: t0,
            clockNowMs: () => virtualClock,
            deadlineMs: 25_000,
            random: () => 0,
            sleep: async () => {},
          }
        ),
      (err: unknown) => {
        deadlineErr = err;
        return true;
      }
    );
    assert.equal(deadlineAttempts, 2);
    const dRec = deadlineErr as { poolDiag?: PoolExecutionDiagnostics };
    assert.equal(dRec.poolDiag?.attemptedKeys, 2);
    assert.equal(dRec.poolDiag?.rateLimitPerMinuteCount, 2);
  });

  it('handleAdminTrialPoolRequest POST action=probe enforces admin auth, samples up to 5 keys, classifies quota types, and strictly redacts AIza/AQ keys', async () => {
    const prevFetch = globalThis.fetch;
    let callerRole = 'user';
    const rawKeys = [
      'AIzaSyProbeKeyOne111111111111',
      'AIzaSyProbeKeyTwo222222222222',
      'AIzaSyProbeKeyThree3333333333',
      'AQ.Ab8RN6ProbeKeyFour444444444',
      'AIzaSyProbeKeyFive55555555555',
      'AIzaSyProbeKeySix666666666666',
      'AIzaSyProbeKeySeven7777777777',
    ];
    const sysCipher = encryptSystemPoolKeysBundle(
      MASTER_SECRET,
      rawKeys.map((key, idx) => ({ label: `Probe #${idx + 1}`, key }))
    );

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/v1/user')) {
        return new Response(
          JSON.stringify({ id: ADMIN_UUID, email: 'boss@khmerstudio.vn' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes(`/rest/v1/profiles?id=eq.${ADMIN_UUID}`)) {
        return new Response(JSON.stringify([{ role: callerRole, status: 'active' }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes(`/rest/v1/admin_settings?id=eq.${TRIAL_POOL_SETTING_ID}`)) {
        return new Response(
          JSON.stringify([
            {
              value: {
                ...DEFAULT_TRIAL_KEY_POOL_CONFIG,
                enabled: true,
                source: 'system_pool',
                encryptedSystemKeys: sysCipher,
              },
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    globalThis.fetch = mockFetch;
    try {
      // Non-admin -> 403 Forbidden
      const forbidden = await handleAdminTrialPoolRequest({
        method: 'POST',
        headers: { authorization: 'Bearer user-jwt' },
        body: { action: 'probe' },
        env: SUPA_BASE_ENV,
        fetchImpl: mockFetch,
      });
      assert.equal(forbidden.status, 403);

      // Admin -> probes at most 5 keys against gemini-3.8-flash (+ gemini-3.5-flash-lite fallback on 429/404)
      // AND probes gemini-3.8-flash-tts on every non-invalid key, strictly redacting embedded plaintext keys
      callerRole = 'admin';
      const keyOrder = new Map<string, number>();
      const probeCalls: Array<{ apiKey: string; model: string }> = [];
      const probeRes = await handleAdminTrialPoolRequest({
        method: 'POST',
        headers: { authorization: 'Bearer admin-jwt' },
        body: { action: 'probe' },
        env: SUPA_BASE_ENV,
        fetchImpl: mockFetch,
        random: () => 0.1,
        probeSingleKey: async (apiKey, model) => {
          probeCalls.push({ apiKey, model });
          if (!keyOrder.has(apiKey)) {
            keyOrder.set(apiKey, keyOrder.size);
          }
          const idx = keyOrder.get(apiKey)!;
          if (idx === 0) return { ok: true, httpStatus: 200 };
          if (idx === 1) {
            // Key #2 hits RPM 429 on 3.8-flash -> verified OK on 3.5-flash-lite AND OK on 3.8-flash-tts!
            if (model === 'gemini-3.5-flash-lite' || model === 'gemini-3.8-flash-tts') {
              return { ok: true, httpStatus: 200 };
            }
            return {
              ok: false,
              httpStatus: 429,
              rawMessage: `RESOURCE_EXHAUSTED for ${apiKey} retry in 6s`,
            };
          }
          if (idx === 2) {
            // Key #3 hits RPD 429 on Text models, and RPM 429 on TTS
            if (model === 'gemini-3.8-flash-tts') {
              return {
                ok: false,
                httpStatus: 429,
                rawMessage: `RESOURCE_EXHAUSTED TTS retry in 10s for ${apiKey}`,
              };
            }
            return {
              ok: false,
              httpStatus: 429,
              rawMessage: `GenerateRequestsPerDayPerProjectPerModel exceeded for ${apiKey}`,
            };
          }
          if (idx === 3) {
            return {
              ok: false,
              httpStatus: 429,
              rawMessage: `Quota exceeded with limit: 0 using key AQ.Ab8RN6ProbeKeyFour444444444`,
            };
          }
          return {
            ok: false,
            httpStatus: 400,
            rawMessage: `API_KEY_INVALID: key ${apiKey} is revoked`,
          };
        },
      });

      assert.equal(probeRes.status, 200);
      assert.equal(probeRes.headers['Cache-Control'], 'no-store, no-cache, must-revalidate, private');
      assert.equal(probeRes.body.action, 'probe');
      assert.deepEqual(probeRes.body.modelsProbed, [
        'gemini-3.8-flash',
        'gemini-3.5-flash-lite',
        'gemini-3.8-flash-tts',
      ]);
      assert.equal(probeRes.body.totalPoolKeys, 7);
      assert.equal(probeRes.body.probedCount, 5);
      assert.equal(keyOrder.size, 5);
      // 3 keys hit 429 on 3.8-flash (idx 1, 2, 3) -> each must also probe gemini-3.5-flash-lite
      assert.equal(
        probeCalls.filter((c) => c.model === 'gemini-3.5-flash-lite').length,
        3
      );
      // 4 non-invalid keys (idx 0, 1, 2, 3) must probe gemini-3.8-flash-tts; invalid key (idx 4) must be skipped
      assert.equal(
        probeCalls.filter((c) => c.model === 'gemini-3.8-flash-tts').length,
        4
      );

      const summary = probeRes.body.summary as Record<string, number>;
      assert.equal(summary.ok, 2); // idx 0 on 3.8-flash + idx 1 recovered on 3.5-flash-lite
      assert.equal(summary.rpd_429, 1);
      assert.equal(summary.limit_zero, 1);
      assert.equal(summary.invalid, 1);
      const ttsSummary = probeRes.body.ttsSummary as Record<string, number>;
      assert.equal(ttsSummary.ok, 2); // idx 0 + idx 1 OK on 3.8-flash-tts
      assert.equal(ttsSummary.rpm_429, 1); // idx 2 RPM 429 on TTS
      assert.equal(ttsSummary.limit_zero, 1); // idx 3 limit:0 on TTS
      assert.equal(ttsSummary.invalid, 1); // idx 4 skipped as invalid
      const workingByModel = probeRes.body.workingByModel as Record<string, number>;
      assert.equal(workingByModel['gemini-3.8-flash'], 1);
      assert.equal(workingByModel['gemini-3.5-flash-lite'], 1);
      assert.equal(workingByModel['gemini-3.8-flash-tts'], 2);

      const serialized = JSON.stringify(probeRes.body);
      for (const secret of rawKeys) {
        assert.equal(serialized.includes(secret), false, `Plaintext key ${secret} leaked in probe output!`);
      }
      assert.equal(serialized.includes('AQ.Ab8RN6'), false, 'AQ. key leaked in probe output!');
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it('executeWithSystemKeyPool on >10-key pool keeps deterministic order with options.random and shuffles healthy keys diversely (ready before cooldown) by default', async () => {
    resetSystemKeyPoolStateForTesting();
    const prevMaster = process.env.VAULT_MASTER_SECRET;
    process.env.VAULT_MASTER_SECRET = MASTER_SECRET;

    const healthyKeys = Array.from(
      { length: 14 },
      (_, i) => `AIzaSyLargePoolHealthyKey${String(i).padStart(4, '0')}`
    );
    const cooldownKeys = [
      'AIzaSyLargePoolCooldownKey0001',
      'AIzaSyLargePoolCooldownKey0002',
    ];
    const vaultPayload = [
      ...healthyKeys.map((k, i) => ({
        id: `h_${i}`,
        label: `Healthy ${i}`,
        key: k,
        status: 'active',
      })),
      ...cooldownKeys.map((k, i) => ({
        id: `c_${i}`,
        label: `Cooldown ${i}`,
        key: k,
        status: 'cooldown',
        cooldownUntil: Date.now() + 300_000,
      })),
    ];

    const adminId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const encryptedVault = encryptServerVaultPayload(MASTER_SECRET, adminId, {
      keys: vaultPayload,
    });

    const mockFetch: typeof fetch = (async (input) => {
      const url = String(input);
      if (url.includes('/rest/v1/admin_settings')) {
        return new Response(
          JSON.stringify([
            {
              value: {
                enabled: true,
                source: 'admin_vault',
                adminUserId: adminId,
                encryptedSystemKeys: null,
              },
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/rest/v1/user_api_vault')) {
        return new Response(
          JSON.stringify([{ encrypted_keys: encryptedVault }]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('[]', { status: 200 });
    }) as typeof fetch;

    try {
      // 1. With explicit options.random -> strictly deterministic circular order starting at index 3
      const deterministicTried: string[] = [];
      await assert.rejects(() =>
        executeWithSystemKeyPool(
          async (apiKey) => {
            deterministicTried.push(apiKey);
            throw Object.assign(new Error('429 RESOURCE_EXHAUSTED'), { status: 429 });
          },
          {
            operation: 'deterministic-large-pool-test',
            bucket: 'text',
            env: SUPA_BASE_ENV,
            fetchImpl: mockFetch,
            random: () => 3 / 14 + 0.001,
            maxAttempts: 5,
            skipRateLimitCooldownRecord: true,
          }
        )
      );
      assert.deepEqual(deterministicTried, healthyKeys.slice(3, 8));

      // 2. Without options.random (real production default) -> Fisher-Yates shuffles healthy keys diversely
      //    and strictly keeps healthy keys ahead of vault-cooldown keys!
      resetSystemKeyPoolStateForTesting();
      const firstKeysSeen = new Set<string>();
      let sawNonSequentialOrder = false;
      for (let run = 0; run < 12; run++) {
        const attempted: string[] = [];
        await assert.rejects(() =>
          executeWithSystemKeyPool(
            async (apiKey) => {
              attempted.push(apiKey);
              throw Object.assign(new Error('429 RESOURCE_EXHAUSTED'), { status: 429 });
            },
            {
              operation: 'production-shuffle-large-pool-test',
              bucket: 'text',
              env: SUPA_BASE_ENV,
              fetchImpl: mockFetch,
              maxAttempts: 16,
              skipRateLimitCooldownRecord: true,
            }
          )
        );
        assert.equal(attempted.length, 16);
        // First 14 MUST all be healthyKeys (ready strictly before vault-cooldown)
        const first14 = attempted.slice(0, 14);
        const last2 = attempted.slice(14);
        assert.equal(
          first14.every((k) => healthyKeys.includes(k)),
          true,
          'Healthy keys must always precede vault-cooldown keys after Fisher-Yates shuffle'
        );
        assert.deepEqual(last2, cooldownKeys);
        firstKeysSeen.add(first14[0]);

        // Check whether this ordering is NOT a pure circular shift of healthyKeys
        const idx0 = healthyKeys.indexOf(first14[0]);
        const expectedCircular = [...healthyKeys.slice(idx0), ...healthyKeys.slice(0, idx0)];
        if (first14.some((k, i) => k !== expectedCircular[i])) {
          sawNonSequentialOrder = true;
        }
      }
      assert.equal(
        sawNonSequentialOrder,
        true,
        'Production >10-key pool without options.random must Fisher-Yates shuffle instead of purely circular stepping'
      );
      assert.ok(
        firstKeysSeen.size >= 3,
        `Expected diverse starting keys across 12 runs, got ${firstKeysSeen.size}`
      );
    } finally {
      resetSystemKeyPoolStateForTesting();
      if (prevMaster === undefined) delete process.env.VAULT_MASTER_SECRET;
      else process.env.VAULT_MASTER_SECRET = prevMaster;
    }
  });

  it('persists SHA-256 key_hash to system_key_cooldowns on RPD/limit:0 429 (never plaintext) and skips DB writes for short 60s RPM 429', async () => {
    resetSystemKeyPoolStateForTesting();
    const keyRpd = 'AIzaSyPersistRpdKey111111111111111';
    const keyAqLimitZero = 'AQ.Ab8RN6LimitZeroKey222222222222';
    const keyHealthy = 'AIzaSyPersistHealthyKey33333333333';

    const encryptedSystemKeys = encryptSystemPoolKeysBundle(MASTER_SECRET, [
      { label: 'RPD Key', key: keyRpd },
      { label: 'AQ Limit0 Key', key: keyAqLimitZero },
      { label: 'Healthy Key', key: keyHealthy },
    ]);

    const cooldownPosts: Array<{ url: string; rawBody: string; body: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = (async (input, init) => {
      const url = String(input);
      const method = (init?.method || 'GET').toUpperCase();
      if (url.includes('/rest/v1/admin_settings')) {
        return new Response(
          JSON.stringify([
            {
              value: {
                ...DEFAULT_TRIAL_KEY_POOL_CONFIG,
                enabled: true,
                source: 'system_pool',
                encryptedSystemKeys,
              },
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/rest/v1/system_key_cooldowns') && method === 'POST') {
        const rawBody = typeof init?.body === 'string' ? init.body : '';
        cooldownPosts.push({
          url,
          rawBody,
          body: JSON.parse(rawBody || '{}') as Record<string, unknown>,
        });
        return new Response('', { status: 201 });
      }
      if (url.includes('/rest/v1/system_key_cooldowns') && method === 'GET') {
        return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    const nowMs = Date.parse('2026-06-01T10:00:00.000Z');

    // 1. Short 60s RPM 429 must NOT write to system_key_cooldowns
    const rpmRes = await executeWithSystemKeyPool(
      async (apiKey) => {
        if (apiKey === keyRpd) {
          throw Object.assign(
            new Error('429 RESOURCE_EXHAUSTED: GenerateRequestsPerMinute exceeded, retry in 25s'),
            { status: 429, isRateLimit: true, retryAfterSec: 25 }
          );
        }
        return `ok:${apiKey}`;
      },
      {
        operation: 'rpm-no-db-write',
        healthScope: 'gemini-3.8-flash',
        env: SUPA_BASE_ENV,
        fetchImpl: mockFetch,
        nowMs,
        random: () => 0,
      }
    );
    assert.equal(rpmRes, `ok:${keyAqLimitZero}`);
    assert.equal(cooldownPosts.length, 0, 'Short RPM 429 must NEVER trigger a DB write to system_key_cooldowns');

    // 2. RPD 429 and limit: 0 MUST write SHA-256 key_hash (never plaintext AIza/AQ.)
    resetSystemKeyPoolStateForTesting();
    const rpdRes = await executeWithSystemKeyPool(
      async (apiKey) => {
        if (apiKey === keyRpd) {
          throw Object.assign(
            new Error('429 RESOURCE_EXHAUSTED: GenerateRequestsPerDayPerProjectPerModel exceeded'),
            { status: 429, isRateLimit: true }
          );
        }
        if (apiKey === keyAqLimitZero) {
          throw Object.assign(
            new Error('429 RESOURCE_EXHAUSTED: quota exceeded, limit: 0 for free tier'),
            { status: 429, isRateLimit: true }
          );
        }
        return `ok:${apiKey}`;
      },
      {
        operation: 'rpd-db-write',
        healthScope: 'gemini-3.8-flash',
        env: SUPA_BASE_ENV,
        fetchImpl: mockFetch,
        nowMs,
        random: () => 0,
      }
    );
    assert.equal(rpdRes, `ok:${keyHealthy}`);
    assert.equal(cooldownPosts.length, 2, 'Expected 2 long-term cooldown upserts (RPD + limit: 0)');
    for (const post of cooldownPosts) {
      assert.ok(post.url.includes('on_conflict=key_hash,model_scope'));
      assert.equal(post.rawBody.includes('AIza'), false, 'Plaintext AIza key must NEVER be written to DB');
      assert.equal(post.rawBody.includes('AQ.'), false, 'Plaintext AQ. key must NEVER be written to DB');
      assert.equal(typeof post.body.key_hash, 'string');
      assert.equal((post.body.key_hash as string).length, 64, 'key_hash must be full 64-char SHA-256 hex');
      assert.equal(post.body.model_scope, 'gemini-3.8-flash');
    }
    assert.equal(cooldownPosts[0].body.key_hash, hashKeySha256(keyRpd));
    assert.equal(cooldownPosts[0].body.reason, 'rpd_429');
    assert.equal(cooldownPosts[1].body.key_hash, hashKeySha256(keyAqLimitZero));
    assert.equal(cooldownPosts[1].body.reason, 'limit_zero');
  });

  it('cold-start container hydrates system_key_cooldowns to skip RPD-exhausted keys, fails open on 404/timeout, and Admin reset-cooldowns clears them', async () => {
    resetSystemKeyPoolStateForTesting();
    const keyExhausted = 'AIzaSyColdStartExhaustedKey111111';
    const keyFresh = 'AIzaSyColdStartFreshKey2222222222';
    const encryptedSystemKeys = encryptSystemPoolKeysBundle(MASTER_SECRET, [
      { label: 'Exhausted', key: keyExhausted },
      { label: 'Fresh', key: keyFresh },
    ]);

    const nowMs = Date.parse('2026-06-01T12:00:00.000Z');
    const futureIso = new Date(nowMs + 90 * 60 * 1000).toISOString();
    let cooldownMode: 'active' | 'not_found' | 'throw' = 'active';
    let deleteCooldownCalls = 0;

    const mockFetch: typeof fetch = (async (input, init) => {
      const url = String(input);
      const method = (init?.method || 'GET').toUpperCase();
      if (url.includes('/rest/v1/admin_settings')) {
        return new Response(
          JSON.stringify([
            {
              value: {
                ...DEFAULT_TRIAL_KEY_POOL_CONFIG,
                enabled: true,
                source: 'system_pool',
                encryptedSystemKeys,
              },
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/rest/v1/system_key_cooldowns') && method === 'DELETE') {
        deleteCooldownCalls += 1;
        return new Response('', { status: 204 });
      }
      if (url.includes('/rest/v1/system_key_cooldowns') && method === 'GET') {
        if (cooldownMode === 'not_found') {
          return new Response('relation "public.system_key_cooldowns" does not exist', { status: 404 });
        }
        if (cooldownMode === 'throw') {
          throw new Error('AbortError: timeout');
        }
        return new Response(
          JSON.stringify([
            {
              key_hash: hashKeySha256(keyExhausted),
              model_scope: 'gemini-3.8-flash-tts',
              cooldown_until: futureIso,
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    // 1. Fresh cold-start container skips keyExhausted immediately without wasting an API call
    const triedActive: string[] = [];
    const activeRes = await executeWithSystemKeyPool(
      async (apiKey) => {
        triedActive.push(apiKey);
        return `used:${apiKey}`;
      },
      {
        operation: 'cold-start-hydrate',
        healthScope: 'gemini-3.8-flash-tts',
        env: SUPA_BASE_ENV,
        fetchImpl: mockFetch,
        nowMs,
        random: () => 0,
      }
    );
    assert.equal(activeRes, `used:${keyFresh}`);
    assert.deepEqual(triedActive, [keyFresh]);

    // 2. Fail-open when system_key_cooldowns table returns 404
    resetSystemKeyPoolStateForTesting();
    cooldownMode = 'not_found';
    const failOpen404 = await executeWithSystemKeyPool(
      async (apiKey) => `used:${apiKey}`,
      {
        operation: 'fail-open-404',
        healthScope: 'gemini-3.8-flash-tts',
        env: SUPA_BASE_ENV,
        fetchImpl: mockFetch,
        nowMs,
        random: () => 0,
      }
    );
    assert.equal(failOpen404, `used:${keyExhausted}`);

    // 3. Fail-open when system_key_cooldowns fetch throws/times out
    resetSystemKeyPoolStateForTesting();
    cooldownMode = 'throw';
    const failOpenTimeout = await executeWithSystemKeyPool(
      async (apiKey) => `used:${apiKey}`,
      {
        operation: 'fail-open-timeout',
        healthScope: 'gemini-3.8-flash-tts',
        env: SUPA_BASE_ENV,
        fetchImpl: mockFetch,
        nowMs,
        random: () => 0,
      }
    );
    assert.equal(failOpenTimeout, `used:${keyExhausted}`);

    // 4. Admin POST { action: 'reset-cooldowns' } deletes remote cooldowns & clears RAM
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      if (url.includes('/auth/v1/user')) {
        return new Response(JSON.stringify({ id: ADMIN_UUID, email: 'admin@test.dev' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/rest/v1/profiles')) {
        return new Response(JSON.stringify([{ role: 'admin', status: 'active' }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return mockFetch(input, init);
    }) as typeof fetch;

    try {
      const resetRes = await handleAdminTrialPoolRequest({
        method: 'POST',
        headers: { authorization: 'Bearer valid-admin-jwt' },
        body: { action: 'reset-cooldowns' },
        env: SUPA_BASE_ENV,
        fetchImpl: mockFetch,
      });
      assert.equal(resetRes.status, 200);
      assert.equal(resetRes.body.ok, true);
      assert.equal(resetRes.body.action, 'reset-cooldowns');
      assert.equal(resetRes.body.cleared, true);
      assert.equal(deleteCooldownCalls, 1, 'Expected DELETE on system_key_cooldowns');
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it('keeps 429 containing PerMinute or retry in 18s (even with generic daily wording) as RPM without DB write and preserves retryAfterSec', async () => {
    resetSystemKeyPoolStateForTesting();
    const keyOnly = 'AIzaSyRpmGuardSingleKey00000001';
    const encryptedSystemKeys = encryptSystemPoolKeysBundle(MASTER_SECRET, [
      { label: 'Single RPM Key', key: keyOnly },
    ]);

    const cooldownPosts: Array<{ url: string; body: string }> = [];
    const mockFetch: typeof fetch = (async (input, init) => {
      const url = String(input);
      const method = (init?.method || 'GET').toUpperCase();
      if (url.includes('/rest/v1/admin_settings')) {
        return new Response(
          JSON.stringify([
            {
              value: {
                ...DEFAULT_TRIAL_KEY_POOL_CONFIG,
                enabled: true,
                source: 'system_pool',
                encryptedSystemKeys,
              },
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/rest/v1/system_key_cooldowns') && method === 'POST') {
        cooldownPosts.push({ url, body: typeof init?.body === 'string' ? init.body : '' });
        return new Response('', { status: 201 });
      }
      return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    const nowMs = Date.parse('2026-06-02T09:00:00.000Z');

    // Case 1: 429 message mentions generic "daily quota" doc link alongside PerMinute & retry in 18s
    let errPerMinute: unknown;
    await assert.rejects(
      () =>
        executeWithSystemKeyPool(
          async () => {
            throw Object.assign(
              new Error(
                '429 RESOURCE_EXHAUSTED: GenerateRequestsPerMinute exceeded. See daily quota guidelines. Please retry in 18s.'
              ),
              { status: 429, isRateLimit: true }
            );
          },
          {
            operation: 'rpm-per-minute-guard',
            healthScope: 'gemini-3.8-flash-tts',
            env: SUPA_BASE_ENV,
            fetchImpl: mockFetch,
            nowMs,
            random: () => 0,
            sleep: async () => {},
          }
        ),
      (err: unknown) => {
        errPerMinute = err;
        return true;
      }
    );
    const rec1 = errPerMinute as {
      retryAfterSec?: number;
      poolDiag?: PoolExecutionDiagnostics;
    };
    assert.equal(rec1.retryAfterSec, 18);
    assert.equal(rec1.poolDiag?.rateLimitPerMinuteCount, 1);
    assert.equal(rec1.poolDiag?.rateLimitPerDayCount, 0);
    assert.equal(cooldownPosts.length, 0, 'PerMinute 429 must NEVER persist to system_key_cooldowns');
    // Key recovers after 19s (not locked for 2 hours!)
    assert.equal(
      countReadySystemPoolKeys([{ key: keyOnly }], nowMs + 19_000, 'gemini-3.8-flash-tts').ready,
      1
    );

    // Case 2: 429 with short retry in 18s + generic "daily quota" text (no PerDay/RPD/limit:0) -> still RPM!
    resetSystemKeyPoolStateForTesting();
    let errShortRetry: unknown;
    await assert.rejects(
      () =>
        executeWithSystemKeyPool(
          async () => {
            throw Object.assign(
              new Error('429 RESOURCE_EXHAUSTED: daily quota info, retry in 18s'),
              { status: 429, isRateLimit: true }
            );
          },
          {
            operation: 'rpm-short-retry-guard',
            healthScope: 'gemini-3.8-flash',
            env: SUPA_BASE_ENV,
            fetchImpl: mockFetch,
            nowMs,
            random: () => 0,
            sleep: async () => {},
          }
        ),
      (err: unknown) => {
        errShortRetry = err;
        return true;
      }
    );
    const rec2 = errShortRetry as {
      retryAfterSec?: number;
      poolDiag?: PoolExecutionDiagnostics;
    };
    assert.equal(rec2.retryAfterSec, 18);
    assert.equal(rec2.poolDiag?.rateLimitPerMinuteCount, 1);
    assert.equal(rec2.poolDiag?.rateLimitPerDayCount, 0);
    assert.equal(cooldownPosts.length, 0, 'Short retry-in-18s 429 must NEVER persist to system_key_cooldowns');
  });

  it('deducts a key from getTrialPoolPublicPolicy().readyKeyCount when all 3 TTS scopes are RPD-locked', async () => {
    resetSystemKeyPoolStateForTesting();
    const keyExhaustedTts = 'AIzaSyAllThreeTtsRpdKey000001';
    const keyHealthy = 'AIzaSyHealthyRemainingKey0002';
    const env = {
      GEMINI_API_KEYS: `${keyExhaustedTts},${keyHealthy}`,
    };
    const nowMs = Date.parse('2026-06-02T11:00:00.000Z');

    // Initially both keys are ready
    const initialPolicy = await getTrialPoolPublicPolicy(env, fetch, nowMs);
    assert.equal(initialPolicy.availableKeyCount, 2);
    assert.equal(initialPolicy.readyKeyCount, 2);

    // Lock keyExhaustedTts on all 3 TTS scopes with RPD 429 (keyHealthy succeeds so rotation completes cleanly)
    const ttsScopes = [
      'gemini-3.8-flash-tts',
      'gemini-3.8-flash-lite-tts',
      'gemini-2.5-flash-preview-tts',
    ] as const;

    for (let i = 0; i < ttsScopes.length; i++) {
      const scope = ttsScopes[i];
      const res = await executeWithSystemKeyPool(
        async (apiKey) => {
          if (apiKey === keyExhaustedTts) {
            throw Object.assign(
              new Error('429 RESOURCE_EXHAUSTED: GenerateRequestsPerDayPerProjectPerModel exceeded'),
              { status: 429, isRateLimit: true }
            );
          }
          return `ok:${scope}:${apiKey}`;
        },
        {
          operation: `lock-${scope}`,
          healthScope: scope,
          env,
          nowMs,
          random: () => 0,
        }
      );
      assert.equal(res, `ok:${scope}:${keyHealthy}`);

      // While at least 1 TTS scope remains unlocked (after 1st and 2nd locks), key is still counted as ready
      if (i < ttsScopes.length - 1) {
        const midPolicy = await getTrialPoolPublicPolicy(env, fetch, nowMs + 1000);
        assert.equal(midPolicy.readyKeyCount, 2);
      }
    }

    // Once ALL 3 TTS scopes are RPD-locked, getTrialPoolPublicPolicy().readyKeyCount MUST drop from 2 to 1
    const afterAllTtsLocked = await getTrialPoolPublicPolicy(env, fetch, nowMs + 1000);
    assert.equal(afterAllTtsLocked.availableKeyCount, 2);
    assert.equal(afterAllTtsLocked.readyKeyCount, 1);

    // After the 2-hour RPD cooldown expires, keyExhaustedTts becomes ready again
    const afterRecovery = await getTrialPoolPublicPolicy(
      env,
      fetch,
      nowMs + PER_DAY_OR_LIMIT_ZERO_429_COOLDOWN_MS + 1000
    );
    assert.equal(afterRecovery.readyKeyCount, 2);
  });

  it('uses updated commercial defaults (5 videos/day, 150 followups/day, 0 Demucs/day), validates guideVideoUrl strictly, and redacts gsk_ secrets in server error text', async () => {
    assert.equal(DEFAULT_TRIAL_MAX_VIDEOS_PER_DAY, 5);
    assert.equal(DEFAULT_TRIAL_MAX_FOLLOWUP_CALLS_PER_DAY, 150);
    assert.equal(DEFAULT_TRIAL_MAX_DEMUCS_PER_DAY, 0);
    assert.equal(DEFAULT_TRIAL_KEY_POOL_CONFIG.guideVideoUrl, null);

    // Valid http/https guideVideoUrl accepted
    const validDrive = 'https://drive.google.com/file/d/1AbCdEfGhIjK/view?usp=sharing';
    assert.equal(
      normalizeTrialKeyPoolConfig({ guideVideoUrl: `  ${validDrive}  ` }).guideVideoUrl,
      validDrive
    );

    // Unsafe protocols, whitespace, and oversized (>500 chars) URLs rejected to null
    assert.equal(normalizeTrialKeyPoolConfig({ guideVideoUrl: 'javascript:alert(1)' }).guideVideoUrl, null);
    assert.equal(normalizeTrialKeyPoolConfig({ guideVideoUrl: 'data:text/html,<h1>x</h1>' }).guideVideoUrl, null);
    assert.equal(normalizeTrialKeyPoolConfig({ guideVideoUrl: 'https://drive.google.com/bad url' }).guideVideoUrl, null);
    assert.equal(
      normalizeTrialKeyPoolConfig({ guideVideoUrl: `https://drive.google.com/${'a'.repeat(500)}` }).guideVideoUrl,
      null
    );

    // Local Admin POST/GET persists & clears guideVideoUrl cleanly
    const postValid = await handleAdminTrialPoolRequest({
      method: 'POST',
      headers: { 'x-local-admin-demo': '1' },
      body: { guideVideoUrl: validDrive },
      env: {},
    });
    assert.equal(postValid.status, 200);
    assert.equal((postValid.body.config as Record<string, unknown>).guideVideoUrl, validDrive);

    const postClear = await handleAdminTrialPoolRequest({
      method: 'POST',
      headers: { 'x-local-admin-demo': '1' },
      body: { guideVideoUrl: null },
      env: {},
    });
    assert.equal(postClear.status, 200);
    assert.equal((postClear.body.config as Record<string, unknown>).guideVideoUrl, null);

    // Server log redaction scrubs Groq gsk_ API keys cleanly
    const redacted = redactServerErrorText(
      'Groq Whisper failed with Authorization: Bearer gsk_SuperSecretGroqKey9876543210 and AIzaSyDemoGemini123456'
    );
    assert.equal(redacted.includes('gsk_SuperSecret'), false);
    assert.equal(redacted.includes('AIzaSyDemoGemini'), false);
    assert.equal(redacted.includes('[REDACTED]'), true);
  });

  it('classifies JSON quota_limit_value:"0" (even alongside PerMinute metric) as per-day/limit_zero with 2h cooldown on model_scope and skips immediately to next key', async () => {
    const keyZeroQuota = 'AIzaSyZeroQuotaJsonKey000001';
    const keyHealthy = 'AIzaSyZeroQuotaHealthy000002';
    const env = { GEMINI_API_KEYS: `${keyZeroQuota}\n${keyHealthy}` };
    const nowMs = Date.parse('2026-06-15T10:00:00.000Z');
    const triedKeys: string[] = [];

    const realJson429 =
      '{"error":{"code":429,"message":"You exceeded your current quota.","status":"RESOURCE_EXHAUSTED","details":[{"metadata":{"quota_limit":"GenerateContentRequestsPerMinutePerProjectPerRegion","quota_limit_value":"0"}}]}}';

    // 1) When key #1 returns 429 with quota_limit_value:"0" and key #2 succeeds -> fails over cleanly to key #2
    const res = await executeWithSystemKeyPool(
      async (apiKey) => {
        triedKeys.push(apiKey);
        if (apiKey === keyZeroQuota) {
          throw Object.assign(new Error(realJson429), { status: 429, isRateLimit: true });
        }
        return `ok:${apiKey}`;
      },
      {
        operation: 'zero-quota-json-failover',
        healthScope: 'gemini-2.5-flash',
        env,
        nowMs,
        random: () => 0,
      }
    );
    assert.equal(res, `ok:${keyHealthy}`);
    assert.deepEqual(triedKeys, [keyZeroQuota, keyHealthy]);

    // Key #1 is cooled down for the full 2h PER_DAY_OR_LIMIT_ZERO_429_COOLDOWN_MS on gemini-2.5-flash,
    // while remaining READY on gemini-3.8-flash!
    assert.equal(
      countReadySystemPoolKeys(
        [{ key: keyZeroQuota }, { key: keyHealthy }],
        nowMs + 5 * 60 * 1000,
        'gemini-2.5-flash'
      ).ready,
      1
    );
    assert.equal(
      countReadySystemPoolKeys(
        [{ key: keyZeroQuota }, { key: keyHealthy }],
        nowMs + 5 * 60 * 1000,
        'gemini-3.8-flash'
      ).ready,
      2
    );
    assert.equal(
      countReadySystemPoolKeys(
        [{ key: keyZeroQuota }, { key: keyHealthy }],
        nowMs + PER_DAY_OR_LIMIT_ZERO_429_COOLDOWN_MS + 1000,
        'gemini-2.5-flash'
      ).ready,
      2
    );

    // 2) When ALL keys hit quota_limit_value:"0" on the scope, poolDiag MUST report rateLimitPerDayCount > 0 & rateLimitPerMinuteCount === 0
    resetSystemKeyPoolStateForTesting();
    let capturedDiag: PoolExecutionDiagnostics | undefined;
    await assert.rejects(
      () =>
        executeWithSystemKeyPool(
          async () => {
            throw Object.assign(new Error(realJson429), { status: 429, isRateLimit: true });
          },
          {
            operation: 'zero-quota-all-keys',
            healthScope: 'gemini-2.5-flash',
            env,
            nowMs,
            random: () => 0,
          }
        ),
      (err: unknown) => {
        const e = err as { status?: number; poolDiag?: PoolExecutionDiagnostics };
        capturedDiag = e.poolDiag;
        assert.equal(e.status, 429);
        return true;
      }
    );
    assert.ok(capturedDiag);
    assert.equal(capturedDiag.rateLimitPerDayCount, 2);
    assert.equal(capturedDiag.rateLimitPerMinuteCount, 0);
  });
});



