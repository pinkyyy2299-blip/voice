import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decryptServerVaultPayload,
  detectVaultEnvelopeVersion,
  encryptServerVaultPayload,
  handleVaultHttpRequest,
} from './vaultEngine';
import { encryptVaultPayload } from '../src/utils/authCrypto';
import { config as vaultRouteConfig } from '../api/vault';

const TEST_MASTER_SECRET = 'test-vault-master-secret-256bit-key-material-001';
const TEST_ENV = {
  VITE_SUPABASE_URL: 'https://demo-vault.supabase.co',
  VITE_SUPABASE_ANON_KEY:
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoiYW5vbiJ9.signature',
  SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_unit_test_service_key_xyz',
  VAULT_MASTER_SECRET: TEST_MASTER_SECRET,
};

test('api/vault.ts exports maxDuration === 15', () => {
  assert.equal(vaultRouteConfig.maxDuration, 15);
});

test('encryptServerVaultPayload / decryptServerVaultPayload uses AES-256-GCM bound to userId + masterSecret', () => {
  const secretPayload = {
    keys: [
      {
        id: 'k1',
        label: 'Primary',
        key: 'AIzaSyTestSecretKeyValue1234567890',
        status: 'ready',
      },
    ],
    activeKeyId: 'k1',
    autoRotateOn429: true,
  };

  const enc1 = encryptServerVaultPayload(TEST_MASTER_SECRET, 'user-alpha', secretPayload);
  const enc2 = encryptServerVaultPayload(TEST_MASTER_SECRET, 'user-alpha', secretPayload);

  // Unique random IV per encryption & plaintext never leaks
  assert.notEqual(enc1, enc2);
  assert.equal(enc1.includes('AIzaSyTestSecretKeyValue'), false);
  assert.equal(detectVaultEnvelopeVersion(enc1), 'v2');

  // Same user + same secret decrypts cleanly
  const dec = decryptServerVaultPayload<typeof secretPayload>(
    TEST_MASTER_SECRET,
    'user-alpha',
    enc1
  );
  assert.deepEqual(dec, secretPayload);

  // Cross-user isolation via HKDF salt + GCM AAD
  assert.equal(
    decryptServerVaultPayload(TEST_MASTER_SECRET, 'user-beta', enc1),
    null
  );

  // Wrong master secret fails cleanly
  assert.equal(
    decryptServerVaultPayload('different-master-secret-999', 'user-alpha', enc1),
    null
  );

  // Tampered ciphertext fails GCM auth tag check
  const parsed = JSON.parse(enc1) as { ct: string };
  const tampered = JSON.stringify({ ...parsed, ct: Buffer.from('tampered').toString('base64') });
  assert.equal(
    decryptServerVaultPayload(TEST_MASTER_SECRET, 'user-alpha', tampered),
    null
  );
});

test('handleVaultHttpRequest rejects missing VAULT_MASTER_SECRET (503) and missing Bearer token (401)', async () => {
  const noSecretRes = await handleVaultHttpRequest({
    method: 'GET',
    headers: { authorization: 'Bearer user_jwt_1' },
    env: {
      VITE_SUPABASE_URL: TEST_ENV.VITE_SUPABASE_URL,
      VITE_SUPABASE_ANON_KEY: TEST_ENV.VITE_SUPABASE_ANON_KEY,
    },
  });
  assert.equal(noSecretRes.status, 503);
  assert.equal(noSecretRes.body.code, 'VAULT_MASTER_SECRET_NOT_CONFIGURED');

  const noAuthRes = await handleVaultHttpRequest({
    method: 'GET',
    headers: {},
    env: TEST_ENV,
  });
  assert.equal(noAuthRes.status, 401);
  assert.equal(noAuthRes.body.code, 'AUTH_REQUIRED');
});

test('handleVaultHttpRequest enforces locked/session guards, upgrades v1 legacy on POST, and decrypts v2 on GET', async () => {
  const prevFetch = globalThis.fetch;
  let storedRow: {
    user_id: string;
    encrypted_keys: string;
    settings: Record<string, unknown>;
    updated_at: string;
  } | null = null;
  let profileRow = {
    role: 'user',
    plan: 'pro',
    status: 'active',
    active_session_token: 'sess_active_1',
  };

  // Seed legacy browser v1 encrypted row first
  const legacyV1 = await encryptVaultPayload('uid-vault-1', {
    keys: [{ id: 'old1', label: 'Legacy', key: 'AIzaSyLegacyKey1234567890' }],
    activeKeyId: 'old1',
    autoRotateOn429: true,
  });
  assert.equal(detectVaultEnvelopeVersion(legacyV1), 'v1');
  storedRow = {
    user_id: 'uid-vault-1',
    encrypted_keys: legacyV1,
    settings: { theme: 'dark' },
    updated_at: '2026-04-01T00:00:00.000Z',
  };

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method || 'GET').toUpperCase();

    if (url.endsWith('/auth/v1/user')) {
      return new Response(
        JSON.stringify({
          id: 'uid-vault-1',
          email: 'vault@khmerstudio.vn',
          email_confirmed_at: '2026-04-01T00:00:00.000Z',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.includes('/rest/v1/profiles')) {
      return new Response(JSON.stringify([profileRow]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.includes('/rest/v1/user_api_vault') && method === 'GET') {
      return new Response(JSON.stringify(storedRow ? [storedRow] : []), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.includes('/rest/v1/user_api_vault') && method === 'POST') {
      const body = JSON.parse(String(init?.body)) as {
        user_id: string;
        encrypted_keys: string;
        settings?: Record<string, unknown>;
        updated_at: string;
      };
      storedRow = {
        user_id: body.user_id,
        encrypted_keys: body.encrypted_keys,
        settings: body.settings ?? {},
        updated_at: body.updated_at,
      };
      return new Response(null, { status: 201 });
    }

    throw new Error(`Unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;

  try {
    // 1. Mismatched session token -> 401 SESSION_REPLACED
    const replacedRes = await handleVaultHttpRequest({
      method: 'GET',
      headers: {
        authorization: 'Bearer user_jwt_1',
        'x-session-token': 'stale_session_token',
      },
      env: TEST_ENV,
    });
    assert.equal(replacedRes.status, 401);
    assert.equal(replacedRes.body.code, 'SESSION_REPLACED');

    // 2. Locked account -> 403 ACCOUNT_LOCKED
    profileRow = { ...profileRow, status: 'locked' };
    const lockedRes = await handleVaultHttpRequest({
      method: 'GET',
      headers: {
        authorization: 'Bearer user_jwt_1',
        'x-session-token': 'sess_active_1',
      },
      env: TEST_ENV,
    });
    assert.equal(lockedRes.status, 403);
    assert.equal(lockedRes.body.code, 'ACCOUNT_LOCKED');

    // Restore active profile
    profileRow = { ...profileRow, status: 'active' };

    // 3. GET legacy v1 row -> returns format: 'v1_legacy' + raw legacy ciphertext for client fallback
    const getLegacy = await handleVaultHttpRequest({
      method: 'GET',
      headers: {
        authorization: 'Bearer user_jwt_1',
        'x-session-token': 'sess_active_1',
      },
      env: TEST_ENV,
    });
    assert.equal(getLegacy.status, 200);
    assert.equal(getLegacy.body.format, 'v1_legacy');
    assert.equal(getLegacy.body.legacyEncryptedKeys, legacyV1);

    // 4. POST saves & upgrades row to v2 AES-256-GCM encrypted with VAULT_MASTER_SECRET
    const postV2 = await handleVaultHttpRequest({
      method: 'POST',
      headers: {
        authorization: 'Bearer user_jwt_1',
        'x-session-token': 'sess_active_1',
      },
      body: {
        apiKeyState: {
          keys: [{ id: 'new2', label: 'Studio Key', key: 'AIzaSyUpgradedKeyV2999999' }],
          activeKeyId: 'new2',
          autoRotateOn429: true,
        },
        settings: { theme: 'dark', autoAnalyzeOnDrop: true },
      },
      env: TEST_ENV,
    });
    assert.equal(postV2.status, 200);
    assert.equal(postV2.body.format, 'v2');
    assert.ok(storedRow);
    assert.equal(detectVaultEnvelopeVersion(storedRow.encrypted_keys), 'v2');
    assert.equal(storedRow.encrypted_keys.includes('AIzaSyUpgradedKeyV2999999'), false);

    // 5. Subsequent GET decrypts v2 transparently on the server
    const getV2 = await handleVaultHttpRequest({
      method: 'GET',
      headers: {
        authorization: 'Bearer user_jwt_1',
        'x-session-token': 'sess_active_1',
      },
      env: TEST_ENV,
    });
    assert.equal(getV2.status, 200);
    assert.equal(getV2.body.format, 'v2');
    assert.deepEqual(getV2.body.apiKeyState, {
      keys: [{ id: 'new2', label: 'Studio Key', key: 'AIzaSyUpgradedKeyV2999999' }],
      activeKeyId: 'new2',
      autoRotateOn429: true,
    });
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('handleVaultHttpRequest fails closed (502) on profile query error and rejects missing x-session-token (401)', async () => {
  const prevFetch = globalThis.fetch;

  // 1. Missing x-session-token when non-admin/non-agency has active_session_token -> 401 SESSION_REPLACED
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith('/auth/v1/user')) {
      return new Response(
        JSON.stringify({
          id: 'uid-vault-strict',
          email: 'strict@khmerstudio.vn',
          email_confirmed_at: '2026-04-01T00:00:00.000Z',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/rest/v1/profiles')) {
      return new Response(
        JSON.stringify([
          {
            role: 'user',
            plan: 'pro',
            status: 'active',
            active_session_token: 'sess_required_xyz',
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;

  try {
    const missingSessionRes = await handleVaultHttpRequest({
      method: 'GET',
      headers: { authorization: 'Bearer user_jwt_strict' },
      env: TEST_ENV,
    });
    assert.equal(missingSessionRes.status, 401);
    assert.equal(missingSessionRes.body.code, 'SESSION_REPLACED');

    // 2. Upstream profile query returns HTTP 500 -> fail-closed 502 PROFILE_VERIFICATION_FAILED
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/auth/v1/user')) {
        return new Response(
          JSON.stringify({
            id: 'uid-vault-strict',
            email: 'strict@khmerstudio.vn',
            email_confirmed_at: '2026-04-01T00:00:00.000Z',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/rest/v1/profiles')) {
        return new Response('Internal DB Error', { status: 500 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    const db500Res = await handleVaultHttpRequest({
      method: 'GET',
      headers: {
        authorization: 'Bearer user_jwt_strict',
        'x-session-token': 'sess_required_xyz',
      },
      env: TEST_ENV,
    });
    assert.equal(db500Res.status, 502);
    assert.equal(db500Res.body.code, 'PROFILE_VERIFICATION_FAILED');

    // 3. Network error during profile query -> fail-closed 502 PROFILE_VERIFICATION_FAILED
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/auth/v1/user')) {
        return new Response(
          JSON.stringify({
            id: 'uid-vault-strict',
            email: 'strict@khmerstudio.vn',
            email_confirmed_at: '2026-04-01T00:00:00.000Z',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/rest/v1/profiles')) {
        throw new Error('ECONNRESET');
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    const networkErrRes = await handleVaultHttpRequest({
      method: 'GET',
      headers: {
        authorization: 'Bearer user_jwt_strict',
        'x-session-token': 'sess_required_xyz',
      },
      env: TEST_ENV,
    });
    assert.equal(networkErrRes.status, 502);
    assert.equal(networkErrRes.body.code, 'PROFILE_VERIFICATION_FAILED');
  } finally {
    globalThis.fetch = prevFetch;
  }
});

