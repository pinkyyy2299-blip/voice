import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_TRIAL_KEY_POOL_CONFIG,
  MAX_POOL_KEYS_PER_REQUEST,
  TRIAL_POOL_SETTING_ID,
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
  invalidateSystemKeyPoolCache,
  parseRawSystemKeyLines,
  resetSystemKeyPoolStateForTesting,
} from './systemKeyPool.ts';
import { handleAdminTrialPoolRequest } from './adminTrialPoolEngine.ts';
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

    // 1. source === 'admin_vault' -> loads 2 admin vault keys (without any GEMINI_API_KEY env var)
    const p1 = await getTrialPoolPublicPolicy(SUPA_BASE_ENV, mockFetch);
    assert.equal(p1.activeSourceResolved, 'admin_vault');
    assert.equal(p1.availableKeyCount, 2);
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

    // 2. Switch config to 'system_pool' + invalidateSystemKeyPoolCache() -> picks up dedicated system pool immediately
    settingValue = {
      ...settingValue,
      source: 'system_pool',
    };
    invalidateSystemKeyPoolCache();

    const p2 = await getTrialPoolPublicPolicy(SUPA_BASE_ENV, mockFetch);
    assert.equal(p2.activeSourceResolved, 'system_pool');
    assert.equal(p2.availableKeyCount, 1);

    await executeWithSystemKeyPool(
      async (apiKey) => {
        usedKey = apiKey;
        return 'ok';
      },
      { env: SUPA_BASE_ENV, fetchImpl: mockFetch }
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
});
