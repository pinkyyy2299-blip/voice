import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSupabaseProfileRestHeaders,
  isJwtLikeSupabaseKey,
  isProductionRuntime,
  refundUserVocalRemovalQuota,
  resetVocalRemovalRateLimitForTesting,
  verifyActiveUserRequest,
  verifyAdminRequest,
  VOCAL_REMOVAL_RATE_LIMIT_MAX,
  VOCAL_REMOVAL_RATE_LIMIT_WINDOW_MS,
} from './adminAuthGuard.ts';
import healthHandler from '../api/health.ts';

const SUPA_ENV = {
  VITE_SUPABASE_URL: 'https://demo-project.supabase.co',
  VITE_SUPABASE_ANON_KEY: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoiYW5vbiJ9.signature',
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-secret-key',
};

const T_BASE = Date.parse('2026-06-01T10:00:00.000Z');

test('verifyActiveUserRequest in Local Demo Mode requires x-local-demo-user: 1 and enforces 8 req / 10 min rate limit', async () => {
  resetVocalRemovalRateLimitForTesting();

  const missingHeader = await verifyActiveUserRequest({}, {}, { nowMs: T_BASE });
  assert.equal(missingHeader.ok, false);
  if (!missingHeader.ok) {
    assert.equal(missingHeader.status, 401);
  }

  // First 8 requests succeed
  for (let i = 0; i < VOCAL_REMOVAL_RATE_LIMIT_MAX; i++) {
    const okRes = await verifyActiveUserRequest(
      { 'x-local-demo-user': '1' },
      {},
      { nowMs: T_BASE + i * 1000 }
    );
    assert.equal(okRes.ok, true);
    if (okRes.ok) {
      assert.equal(okRes.mode, 'local');
      assert.equal(okRes.role, 'user');
    }
  }

  // 9th request within 10 minutes is rejected with 429
  const limited = await verifyActiveUserRequest(
    { 'x-local-demo-user': '1' },
    {},
    { nowMs: T_BASE + 30_000 }
  );
  assert.equal(limited.ok, false);
  if (!limited.ok) {
    assert.equal(limited.status, 429);
    assert.equal(limited.code, 'RATE_LIMITED');
    assert.ok((limited.retryAfterSec ?? 0) > 0);
  }

  // After 10-minute sliding window expires, caller is permitted again
  const recovered = await verifyActiveUserRequest(
    { 'x-local-demo-user': '1' },
    {},
    { nowMs: T_BASE + VOCAL_REMOVAL_RATE_LIMIT_WINDOW_MS + 1000 }
  );
  assert.equal(recovered.ok, true);
  resetVocalRemovalRateLimitForTesting();
});

test('verifyActiveUserRequest in Supabase Mode enforces 401 token, 403 locked/expired, 429 user rate limit, and unlimited Admin', async () => {
  resetVocalRemovalRateLimitForTesting();
  const prevFetch = globalThis.fetch;

  const mockProfiles: Record<string, { role: string; status: string; expires_at: string | null }> = {
    'user-active': {
      role: 'user',
      status: 'active',
      expires_at: '2026-07-01T00:00:00.000Z',
    },
    'user-locked': {
      role: 'user',
      status: 'locked',
      expires_at: '2026-07-01T00:00:00.000Z',
    },
    'user-expired': {
      role: 'user',
      status: 'active',
      expires_at: '2026-05-01T00:00:00.000Z',
    },
    'admin-1': {
      role: 'admin',
      status: 'active',
      expires_at: null,
    },
  };

  const rpcUsageCounts = new Map<string, number>();

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers || {}) as Record<string, string>;
    if (url.endsWith('/auth/v1/user')) {
      const token = (headers.Authorization || '').replace(/^Bearer\s+/i, '');
      if (token === 'bad-token') {
        return new Response(JSON.stringify({ msg: 'Invalid JWT' }), { status: 401 });
      }
      if (token in mockProfiles) {
        return new Response(
          JSON.stringify({
            id: token,
            email: `${token}@example.com`,
            email_confirmed_at: '2026-01-01T00:00:00.000Z',
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }
        );
      }
      return new Response(JSON.stringify({ msg: 'Not found' }), { status: 401 });
    }

    if (url.includes('/rest/v1/profiles')) {
      const m = url.match(/id=eq\.([^&]+)/);
      const uid = m ? decodeURIComponent(m[1]) : '';
      const row = mockProfiles[uid];
      return new Response(JSON.stringify(row ? [row] : []), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.endsWith('/rest/v1/rpc/check_and_record_vocal_removal')) {
      const body = JSON.parse(String(init?.body || '{}')) as {
        p_user_id?: string;
        p_role?: string;
      };
      if (body.p_role === 'admin') {
        return new Response(JSON.stringify({ allowed: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const uid = body.p_user_id || '';
      const count = rpcUsageCounts.get(uid) ?? 0;
      if (count >= VOCAL_REMOVAL_RATE_LIMIT_MAX) {
        return new Response(
          JSON.stringify({
            allowed: false,
            retry_after_sec: 120,
            reason: 'Bạn đã vượt giới hạn 8 lượt tách giọng AI trong 10 phút.',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      rpcUsageCounts.set(uid, count + 1);
      return new Response(JSON.stringify({ allowed: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response('Not Found', { status: 404 });
  }) as typeof fetch;

  try {
    // Missing Bearer -> 401
    const noToken = await verifyActiveUserRequest({}, SUPA_ENV, { nowMs: T_BASE });
    assert.equal(noToken.ok, false);
    if (!noToken.ok) assert.equal(noToken.status, 401);

    // Invalid Bearer -> 401
    const badToken = await verifyActiveUserRequest(
      { authorization: 'Bearer bad-token' },
      SUPA_ENV,
      { nowMs: T_BASE }
    );
    assert.equal(badToken.ok, false);
    if (!badToken.ok) assert.equal(badToken.status, 401);

    // Locked non-admin -> 403
    const locked = await verifyActiveUserRequest(
      { authorization: 'Bearer user-locked' },
      SUPA_ENV,
      { nowMs: T_BASE }
    );
    assert.equal(locked.ok, false);
    if (!locked.ok) {
      assert.equal(locked.status, 403);
      assert.equal(locked.code, 'ACCOUNT_LOCKED');
    }

    // Expired non-admin -> 403
    const expired = await verifyActiveUserRequest(
      { authorization: 'Bearer user-expired' },
      SUPA_ENV,
      { nowMs: T_BASE }
    );
    assert.equal(expired.ok, false);
    if (!expired.ok) {
      assert.equal(expired.status, 403);
      assert.equal(expired.code, 'PLAN_EXPIRED');
    }

    // Active non-admin: 8 requests allowed, 9th rejected with 429
    for (let i = 0; i < VOCAL_REMOVAL_RATE_LIMIT_MAX; i++) {
      const ok = await verifyActiveUserRequest(
        { authorization: 'Bearer user-active' },
        SUPA_ENV,
        { nowMs: T_BASE + i * 1000 }
      );
      assert.equal(ok.ok, true);
    }
    const ninth = await verifyActiveUserRequest(
      { authorization: 'Bearer user-active' },
      SUPA_ENV,
      { nowMs: T_BASE + 20_000 }
    );
    assert.equal(ninth.ok, false);
    if (!ninth.ok) {
      assert.equal(ninth.status, 429);
      assert.equal(ninth.code, 'RATE_LIMITED');
    }

    // Admin: unlimited even beyond 8 requests and even with expires_at = null
    for (let i = 0; i < 12; i++) {
      const adminOk = await verifyActiveUserRequest(
        { authorization: 'Bearer admin-1' },
        SUPA_ENV,
        { nowMs: T_BASE + i * 500 }
      );
      assert.equal(adminOk.ok, true);
      if (adminOk.ok) {
        assert.equal(adminOk.role, 'admin');
      }
    }
  } finally {
    globalThis.fetch = prevFetch;
    resetVocalRemovalRateLimitForTesting();
  }
});

test('isJwtLikeSupabaseKey and buildSupabaseProfileRestHeaders handle modern sb_secret_ vs legacy eyJ keys accurately', () => {
  const legacyJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.sig123';
  const modernSecret = 'sb_secret_abcDEF1234567890_xyz';
  const anonKey = 'sb_publishable_demo123';
  const userJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1MSJ9.usersig';

  assert.equal(isJwtLikeSupabaseKey(legacyJwt), true);
  assert.equal(isJwtLikeSupabaseKey(modernSecret), false);
  assert.equal(isJwtLikeSupabaseKey(''), false);

  // Modern sb_secret_ key: MUST set apikey and MUST NOT set Authorization
  const modernHeaders = buildSupabaseProfileRestHeaders(modernSecret, anonKey, userJwt);
  assert.equal(modernHeaders.apikey, modernSecret);
  assert.equal('Authorization' in modernHeaders, false);

  // Legacy eyJ JWT service role key: sets both apikey and Authorization: Bearer
  const legacyHeaders = buildSupabaseProfileRestHeaders(legacyJwt, anonKey, userJwt);
  assert.equal(legacyHeaders.apikey, legacyJwt);
  assert.equal(legacyHeaders.Authorization, `Bearer ${legacyJwt}`);

  // No service role key: falls back to anonKey + caller's session JWT
  const fallbackHeaders = buildSupabaseProfileRestHeaders('', anonKey, userJwt);
  assert.equal(fallbackHeaders.apikey, anonKey);
  assert.equal(fallbackHeaders.Authorization, `Bearer ${userJwt}`);
});

test('verifyAdminRequest and verifyActiveUserRequest omit Authorization header on /rest/v1/profiles when SUPABASE_SERVICE_ROLE_KEY is sb_secret_...', async () => {
  resetVocalRemovalRateLimitForTesting();
  const prevFetch = globalThis.fetch;

  const modernSecret = 'sb_secret_live_example_key_999';
  const legacyJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.legacySig';
  const capturedProfileHeaders: Array<Record<string, string>> = [];

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers || {}) as Record<string, string>;

    if (url.endsWith('/auth/v1/user')) {
      const token = (headers.Authorization || '').replace(/^Bearer\s+/i, '');
      if (token === 'admin-jwt') {
        return new Response(
          JSON.stringify({
            id: 'admin-uid',
            email: 'admin@studio.vn',
            email_confirmed_at: '2026-01-01T00:00:00.000Z',
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }
        );
      }
      if (token === 'user-jwt') {
        return new Response(
          JSON.stringify({
            id: 'user-uid',
            email: 'user@studio.vn',
            email_confirmed_at: '2026-01-01T00:00:00.000Z',
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }
        );
      }
      return new Response(JSON.stringify({ msg: 'Invalid JWT' }), { status: 401 });
    }

    if (url.includes('/rest/v1/profiles')) {
      capturedProfileHeaders.push({ ...headers });
      // Simulate real Supabase Gateway behavior: reject `Authorization: Bearer sb_secret_...` with HTTP 400!
      if (headers.Authorization && headers.Authorization.includes('sb_secret_')) {
        return new Response(JSON.stringify({ message: 'Invalid JWT' }), { status: 400 });
      }
      const isAdmin = url.includes('id=eq.admin-uid');
      return new Response(
        JSON.stringify([
          {
            role: isAdmin ? 'admin' : 'user',
            status: 'active',
            plan: isAdmin ? 'agency' : 'pro',
            expires_at: '2027-01-01T00:00:00.000Z',
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.endsWith('/rest/v1/rpc/check_and_record_vocal_removal')) {
      return new Response(JSON.stringify({ allowed: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response('Not Found', { status: 404 });
  }) as typeof fetch;

  try {
    const modernEnv = {
      VITE_SUPABASE_URL: 'https://demo-project.supabase.co',
      VITE_SUPABASE_ANON_KEY: 'sb_publishable_demo_key',
      SUPABASE_SERVICE_ROLE_KEY: modernSecret,
    };

    // 1. Admin with modern sb_secret_ key and Fetch Headers succeeds (200 ok)
    const adminModern = await verifyAdminRequest(
      new Headers({ Authorization: 'Bearer admin-jwt' }),
      modernEnv
    );
    assert.equal(adminModern.ok, true);
    if (adminModern.ok) {
      assert.equal(adminModern.userId, 'admin-uid');
      assert.equal(adminModern.email, 'admin@studio.vn');
    }
    assert.equal(capturedProfileHeaders[0]?.apikey, modernSecret);
    assert.equal('Authorization' in (capturedProfileHeaders[0] || {}), false);

    // 2. Non-admin with modern sb_secret_ key is strictly rejected with 403
    const nonAdminModern = await verifyAdminRequest(
      { authorization: 'Bearer user-jwt' },
      modernEnv
    );
    assert.equal(nonAdminModern.ok, false);
    if (!nonAdminModern.ok) {
      assert.equal(nonAdminModern.status, 403);
    }

    // 3. Active user check with modern sb_secret_ key omits Authorization on /rest/v1/profiles
    const activeModern = await verifyActiveUserRequest(
      { authorization: 'Bearer user-jwt' },
      modernEnv,
      { nowMs: T_BASE }
    );
    assert.equal(activeModern.ok, true);
    const activeProfileReq = capturedProfileHeaders[2] || {};
    assert.equal(activeProfileReq.apikey, modernSecret);
    assert.equal('Authorization' in activeProfileReq, false);

    // 4. Legacy eyJ JWT service_role key attaches both apikey and Authorization: Bearer
    const legacyEnv = {
      VITE_SUPABASE_URL: 'https://demo-project.supabase.co',
      VITE_SUPABASE_ANON_KEY: SUPA_ENV.VITE_SUPABASE_ANON_KEY,
      SUPABASE_SERVICE_ROLE_KEY: legacyJwt,
    };
    const adminLegacy = await verifyAdminRequest(
      { authorization: 'Bearer admin-jwt' },
      legacyEnv
    );
    assert.equal(adminLegacy.ok, true);
    const legacyProfileReq = capturedProfileHeaders[3] || {};
    assert.equal(legacyProfileReq.apikey, legacyJwt);
    assert.equal(legacyProfileReq.Authorization, `Bearer ${legacyJwt}`);
  } finally {
    globalThis.fetch = prevFetch;
    resetVocalRemovalRateLimitForTesting();
  }
});

test('verifyAdminRequest falls back once to caller session JWT when service_role query fails, and surfaces upstreamStatus if both fail', async () => {
  const prevFetch = globalThis.fetch;
  const profileCalls: Array<Record<string, string>> = [];
  let mode: 'fallback_succeeds' | 'both_fail' = 'fallback_succeeds';

  const modernSecret = 'sb_secret_broken_or_rotated_key_123';
  const anonKey = 'sb_publishable_valid_anon_key_123456';
  const userJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJhZG1pbiJ9.sig';

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers || {}) as Record<string, string>;

    if (url.endsWith('/auth/v1/user')) {
      return new Response(JSON.stringify({ id: 'admin-uid', email: 'boss@studio.vn' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.includes('/rest/v1/profiles')) {
      profileCalls.push({ ...headers });
      if (headers.apikey === modernSecret) {
        return new Response(
          JSON.stringify({ message: `Invalid key ${modernSecret}` }),
          { status: 401, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (mode === 'fallback_succeeds' && headers.apikey === anonKey && headers.Authorization === `Bearer ${userJwt}`) {
        return new Response(JSON.stringify([{ role: 'admin', status: 'active' }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ message: `Upstream error with ${userJwt}` }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response('Not Found', { status: 404 });
  }) as typeof fetch;

  try {
    const env = {
      VITE_SUPABASE_URL: 'https://demo-project.supabase.co',
      VITE_SUPABASE_ANON_KEY: anonKey,
      SUPABASE_SERVICE_ROLE_KEY: modernSecret,
    };

    // 1. Primary service-role query fails -> single fallback to user JWT succeeds
    mode = 'fallback_succeeds';
    const recovered = await verifyAdminRequest({ authorization: `Bearer ${userJwt}` }, env);
    assert.equal(recovered.ok, true);
    assert.equal(profileCalls.length, 2);
    assert.equal(profileCalls[0].apikey, modernSecret);
    assert.equal(profileCalls[1].apikey, anonKey);
    assert.equal(profileCalls[1].Authorization, `Bearer ${userJwt}`);

    // 2. Both fail -> returns 502 with upstreamStatus=500 and redacted detail (no secret leaked)
    mode = 'both_fail';
    const failed = await verifyAdminRequest({ authorization: `Bearer ${userJwt}` }, env);
    assert.equal(failed.ok, false);
    if (!failed.ok) {
      assert.equal(failed.status, 502);
      assert.equal(failed.upstreamStatus, 500);
      assert.equal(failed.upstreamDetail?.includes(userJwt), false);
    }
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('verifyAdminRequest and verifyActiveUserRequest strictly reject locked admins and block Local Demo Mode on Production/Vercel', async () => {
  resetVocalRemovalRateLimitForTesting();
  const prevFetch = globalThis.fetch;

  // 1. Local Demo Mode MUST return 503 when VERCEL=1 or NODE_ENV=production
  assert.equal(isProductionRuntime({ VERCEL: '1' }), true);
  assert.equal(isProductionRuntime({ NODE_ENV: 'production' }), true);
  assert.equal(isProductionRuntime({ NODE_ENV: 'development' }), false);

  const vercelAdminBlocked = await verifyAdminRequest(
    { 'x-local-admin-demo': '1' },
    { VERCEL: '1' }
  );
  assert.equal(vercelAdminBlocked.ok, false);
  if (!vercelAdminBlocked.ok) {
    assert.equal(vercelAdminBlocked.status, 503);
  }

  const prodUserBlocked = await verifyActiveUserRequest(
    { 'x-local-demo-user': '1', 'x-local-admin-demo': '1' },
    { NODE_ENV: 'production' }
  );
  assert.equal(prodUserBlocked.ok, false);
  if (!prodUserBlocked.ok) {
    assert.equal(prodUserBlocked.status, 503);
    assert.equal(prodUserBlocked.code, 'AUTH_NOT_CONFIGURED');
  }

  // 2. Locked admin MUST be rejected by BOTH verifyAdminRequest AND verifyActiveUserRequest
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith('/auth/v1/user')) {
      return new Response(JSON.stringify({ id: 'locked-admin', email: 'locked@studio.vn' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/rest/v1/profiles')) {
      return new Response(
        JSON.stringify([{ role: 'admin', status: 'locked', expires_at: null }]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response('Not Found', { status: 404 });
  }) as typeof fetch;

  try {
    const lockedAdminRes = await verifyAdminRequest(
      { authorization: 'Bearer locked-admin-jwt' },
      SUPA_ENV
    );
    assert.equal(lockedAdminRes.ok, false);
    if (!lockedAdminRes.ok) {
      assert.equal(lockedAdminRes.status, 403);
    }

    const lockedActiveRes = await verifyActiveUserRequest(
      { authorization: 'Bearer locked-admin-jwt' },
      SUPA_ENV,
      { nowMs: T_BASE }
    );
    assert.equal(lockedActiveRes.ok, false);
    if (!lockedActiveRes.ok) {
      assert.equal(lockedActiveRes.status, 403);
      assert.equal(lockedActiveRes.code, 'ACCOUNT_LOCKED');
    }
  } finally {
    globalThis.fetch = prevFetch;
    resetVocalRemovalRateLimitForTesting();
  }
});

test('api/health HEAD responds with 200, Cache-Control: no-store, and empty body', () => {
  const headers: Record<string, string> = {};
  let endedBody: unknown = '__UNSET__';
  const res = {
    statusCode: 0,
    setHeader: (k: string, v: string) => {
      headers[k.toLowerCase()] = v;
    },
    end: (chunk?: unknown) => {
      endedBody = chunk;
    },
  };

  healthHandler(
    { method: 'HEAD' } as unknown as Parameters<typeof healthHandler>[0],
    res as unknown as Parameters<typeof healthHandler>[1]
  );

  assert.equal(res.statusCode, 200);
  assert.equal(headers['cache-control'], 'no-store');
  assert.equal(endedBody, undefined);
});

test('verifyActiveUserRequest enforces Single Active Session (x-session-token) and distributed free/pro Supabase RPC rate limits', async () => {
  resetVocalRemovalRateLimitForTesting();
  const prevFetch = globalThis.fetch;

  const rpcPayloads: Array<Record<string, unknown>> = [];
  let rpcAllow = true;

  const profiles: Record<
    string,
    { role: string; status: string; plan: string; expires_at: string | null; active_session_token: string }
  > = {
    'free-user': {
      role: 'user',
      status: 'active',
      plan: 'free',
      expires_at: '2027-01-01T00:00:00.000Z',
      active_session_token: 'sess-active-device-A',
    },
    'agency-user': {
      role: 'user',
      status: 'active',
      plan: 'agency',
      expires_at: '2027-01-01T00:00:00.000Z',
      active_session_token: 'sess-agency-1',
    },
  };

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers || {}) as Record<string, string>;

    if (url.endsWith('/auth/v1/user')) {
      const uid = (headers.Authorization || '').replace(/^Bearer\s+/i, '');
      if (uid in profiles) {
        return new Response(
          JSON.stringify({
            id: uid,
            email: `${uid}@studio.vn`,
            email_confirmed_at: '2026-01-01T00:00:00.000Z',
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }
        );
      }
      return new Response(JSON.stringify({ msg: 'Invalid' }), { status: 401 });
    }

    if (url.includes('/rest/v1/profiles')) {
      const m = url.match(/id=eq\.([^&]+)/);
      const uid = m ? decodeURIComponent(m[1]) : '';
      return new Response(JSON.stringify(profiles[uid] ? [profiles[uid]] : []), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.endsWith('/rest/v1/rpc/check_and_record_vocal_removal')) {
      const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      rpcPayloads.push(body);
      if (!rpcAllow) {
        return new Response(
          JSON.stringify({
            allowed: false,
            retry_after_sec: 300,
            reason: 'Bạn đã đạt hạn mức 5 lượt tách giọng AI trong 24 giờ cho gói Dùng thử.',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ allowed: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response('Not Found', { status: 404 });
  }) as typeof fetch;

  try {
    // 1. Mismatched x-session-token for free/pro user -> 401 SESSION_REPLACED
    const replaced = await verifyActiveUserRequest(
      { authorization: 'Bearer free-user', 'x-session-token': 'sess-old-device-B' },
      SUPA_ENV,
      { nowMs: T_BASE, enforceRateLimit: false }
    );
    assert.equal(replaced.ok, false);
    if (!replaced.ok) {
      assert.equal(replaced.status, 401);
      assert.equal(replaced.code, 'SESSION_REPLACED');
    }

    // 2. Missing x-session-token when requireSessionToken: true (/api/remove-vocals) -> 401 SESSION_REPLACED
    const missingToken = await verifyActiveUserRequest(
      { authorization: 'Bearer free-user' },
      SUPA_ENV,
      { nowMs: T_BASE, requireSessionToken: true }
    );
    assert.equal(missingToken.ok, false);
    if (!missingToken.ok) {
      assert.equal(missingToken.status, 401);
      assert.equal(missingToken.code, 'SESSION_REPLACED');
    }

    // 3. Matching x-session-token -> calls distributed RPC with plan='free' and succeeds
    rpcAllow = true;
    const validSession = await verifyActiveUserRequest(
      { authorization: 'Bearer free-user', 'x-session-token': 'sess-active-device-A' },
      SUPA_ENV,
      { nowMs: T_BASE, requireSessionToken: true }
    );
    assert.equal(validSession.ok, true);
    assert.equal(rpcPayloads.length, 1);
    assert.deepEqual(rpcPayloads[0], {
      p_user_id: 'free-user',
      p_role: 'user',
      p_plan: 'free',
    });

    // 4. Distributed RPC returns allowed=false -> 429 RATE_LIMITED with retryAfterSec
    rpcAllow = false;
    const trialLimited = await verifyActiveUserRequest(
      { authorization: 'Bearer free-user', 'x-session-token': 'sess-active-device-A' },
      SUPA_ENV,
      { nowMs: T_BASE, requireSessionToken: true }
    );
    assert.equal(trialLimited.ok, false);
    if (!trialLimited.ok) {
      assert.equal(trialLimited.status, 429);
      assert.equal(trialLimited.code, 'RATE_LIMITED');
      assert.equal(trialLimited.retryAfterSec, 300);
    }

    // 5. Agency user is exempt from Single Active Session lock even with different session token
    rpcAllow = true;
    const agencyMultiDevice = await verifyActiveUserRequest(
      { authorization: 'Bearer agency-user', 'x-session-token': 'sess-agency-2' },
      SUPA_ENV,
      { nowMs: T_BASE, requireSessionToken: true }
    );
    assert.equal(agencyMultiDevice.ok, true);

    // 6. Production without SUPABASE_SERVICE_ROLE_KEY returns 503 for distributed vocal rate limit
    const prodNoServiceKey = await verifyActiveUserRequest(
      { authorization: 'Bearer free-user', 'x-session-token': 'sess-active-device-A' },
      {
        VITE_SUPABASE_URL: SUPA_ENV.VITE_SUPABASE_URL,
        VITE_SUPABASE_ANON_KEY: SUPA_ENV.VITE_SUPABASE_ANON_KEY,
        VERCEL: '1',
      },
      { nowMs: T_BASE, requireSessionToken: true, enforceRateLimit: true }
    );
    assert.equal(prodNoServiceKey.ok, false);
    if (!prodNoServiceKey.ok) {
      assert.equal(prodNoServiceKey.status, 503);
      assert.equal(prodNoServiceKey.code, 'AUTH_NOT_CONFIGURED');
    }
  } finally {
    globalThis.fetch = prevFetch;
    resetVocalRemovalRateLimitForTesting();
  }
});

test('verifyActiveUserRequest allows lifetime pro/agency accounts with expires_at=null while rejecting free accounts with expires_at=null', async () => {
  resetVocalRemovalRateLimitForTesting();
  const prevFetch = globalThis.fetch;

  const mockProfiles: Record<
    string,
    { role: string; status: string; plan: string; expires_at: string | null }
  > = {
    'pro-lifetime': {
      role: 'user',
      status: 'active',
      plan: 'pro',
      expires_at: null,
    },
    'agency-lifetime': {
      role: 'user',
      status: 'active',
      plan: 'agency',
      expires_at: null,
    },
    'free-null-expiry': {
      role: 'user',
      status: 'active',
      plan: 'free',
      expires_at: null,
    },
  };

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers || {}) as Record<string, string>;

    if (url.endsWith('/auth/v1/user')) {
      const uid = (headers.Authorization || '').replace(/^Bearer\s+/i, '');
      if (uid in mockProfiles) {
        return new Response(
          JSON.stringify({
            id: uid,
            email: `${uid}@studio.vn`,
            email_confirmed_at: '2026-01-01T00:00:00.000Z',
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }
        );
      }
      return new Response(JSON.stringify({ msg: 'Invalid' }), { status: 401 });
    }

    if (url.includes('/rest/v1/profiles')) {
      const m = url.match(/id=eq\.([^&]+)/);
      const uid = m ? decodeURIComponent(m[1]) : '';
      return new Response(JSON.stringify(mockProfiles[uid] ? [mockProfiles[uid]] : []), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response('Not Found', { status: 404 });
  }) as typeof fetch;

  try {
    const proRes = await verifyActiveUserRequest(
      { authorization: 'Bearer pro-lifetime' },
      SUPA_ENV,
      { nowMs: T_BASE, enforceRateLimit: false }
    );
    assert.equal(proRes.ok, true);
    if (proRes.ok) {
      assert.equal(proRes.plan, 'pro');
    }

    const agencyRes = await verifyActiveUserRequest(
      { authorization: 'Bearer agency-lifetime' },
      SUPA_ENV,
      { nowMs: T_BASE, enforceRateLimit: false }
    );
    assert.equal(agencyRes.ok, true);
    if (agencyRes.ok) {
      assert.equal(agencyRes.plan, 'agency');
    }

    const freeRes = await verifyActiveUserRequest(
      { authorization: 'Bearer free-null-expiry' },
      SUPA_ENV,
      { nowMs: T_BASE, enforceRateLimit: false }
    );
    assert.equal(freeRes.ok, false);
    if (!freeRes.ok) {
      assert.equal(freeRes.status, 403);
      assert.equal(freeRes.code, 'PLAN_EXPIRED');
    }
  } finally {
    globalThis.fetch = prevFetch;
    resetVocalRemovalRateLimitForTesting();
  }
});

test('verifyActiveUserRequest with allowExpired: true allows expired users (for test-key) while still blocking locked and unauthenticated callers', async () => {
  resetVocalRemovalRateLimitForTesting();
  const prevFetch = globalThis.fetch;

  const mockProfiles: Record<
    string,
    { role: string; status: string; plan: string; expires_at: string | null }
  > = {
    'expired-user': {
      role: 'user',
      status: 'active',
      plan: 'free',
      expires_at: '2026-01-01T00:00:00.000Z',
    },
    'locked-user': {
      role: 'user',
      status: 'locked',
      plan: 'pro',
      expires_at: '2027-01-01T00:00:00.000Z',
    },
  };

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers || {}) as Record<string, string>;
    if (url.endsWith('/auth/v1/user')) {
      const uid = (headers.Authorization || '').replace(/^Bearer\s+/i, '');
      if (uid in mockProfiles) {
        return new Response(
          JSON.stringify({
            id: uid,
            email: `${uid}@studio.vn`,
            email_confirmed_at: '2026-01-01T00:00:00.000Z',
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }
        );
      }
      return new Response(JSON.stringify({ msg: 'Invalid' }), { status: 401 });
    }
    if (url.includes('/rest/v1/profiles')) {
      const m = url.match(/id=eq\.([^&]+)/);
      const uid = m ? decodeURIComponent(m[1]) : '';
      return new Response(JSON.stringify(mockProfiles[uid] ? [mockProfiles[uid]] : []), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response('Not Found', { status: 404 });
  }) as typeof fetch;

  try {
    // 1. Expired user allowed when allowExpired: true
    const allowedExpired = await verifyActiveUserRequest(
      { authorization: 'Bearer expired-user' },
      SUPA_ENV,
      { nowMs: T_BASE, enforceRateLimit: false, allowExpired: true }
    );
    assert.equal(allowedExpired.ok, true);

    // 2. Expired user still rejected when allowExpired is false/omitted
    const blockedExpired = await verifyActiveUserRequest(
      { authorization: 'Bearer expired-user' },
      SUPA_ENV,
      { nowMs: T_BASE, enforceRateLimit: false }
    );
    assert.equal(blockedExpired.ok, false);
    if (!blockedExpired.ok) {
      assert.equal(blockedExpired.status, 403);
      assert.equal(blockedExpired.code, 'PLAN_EXPIRED');
    }

    // 3. Locked user STILL rejected even when allowExpired: true
    const blockedLocked = await verifyActiveUserRequest(
      { authorization: 'Bearer locked-user' },
      SUPA_ENV,
      { nowMs: T_BASE, enforceRateLimit: false, allowExpired: true }
    );
    assert.equal(blockedLocked.ok, false);
    if (!blockedLocked.ok) {
      assert.equal(blockedLocked.status, 403);
      assert.equal(blockedLocked.code, 'ACCOUNT_LOCKED');
    }

    // 4. Unauthenticated STILL rejected with 401
    const unauth = await verifyActiveUserRequest({}, SUPA_ENV, {
      nowMs: T_BASE,
      enforceRateLimit: false,
      allowExpired: true,
    });
    assert.equal(unauth.ok, false);
    if (!unauth.ok) {
      assert.equal(unauth.status, 401);
    }
  } finally {
    globalThis.fetch = prevFetch;
    resetVocalRemovalRateLimitForTesting();
  }
});

test('verifyActiveUserRequest rejects unconfirmed non-admin users with 403 EMAIL_NOT_CONFIRMED while exempting active Admins', async () => {
  resetVocalRemovalRateLimitForTesting();
  const prevFetch = globalThis.fetch;

  const users: Record<string, Record<string, unknown>> = {
    'unconfirmed-null': {
      id: 'unconfirmed-null',
      email: 'new@gmail.com',
      email_confirmed_at: null,
      confirmed_at: null,
    },
    'unconfirmed-missing': {
      id: 'unconfirmed-missing',
      email: 'missing@gmail.com',
    },
    'confirmed-legacy': {
      id: 'confirmed-legacy',
      email: 'legacy@gmail.com',
      confirmed_at: '2025-12-01T00:00:00.000Z',
    },
    'admin-unconfirmed': {
      id: 'admin-unconfirmed',
      email: 'boss@studio.vn',
      email_confirmed_at: null,
      confirmed_at: null,
    },
  };

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers || {}) as Record<string, string>;
    if (url.endsWith('/auth/v1/user')) {
      const uid = (headers.Authorization || '').replace(/^Bearer\s+/i, '');
      const u = users[uid];
      return u
        ? new Response(JSON.stringify(u), { status: 200, headers: { 'Content-Type': 'application/json' } })
        : new Response(JSON.stringify({ msg: 'Invalid' }), { status: 401 });
    }
    if (url.includes('/rest/v1/profiles')) {
      const isAdmin = url.includes('id=eq.admin-unconfirmed');
      return new Response(
        JSON.stringify([
          {
            role: isAdmin ? 'admin' : 'user',
            status: 'active',
            plan: isAdmin ? 'agency' : 'free',
            expires_at: '2027-01-01T00:00:00.000Z',
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response('Not Found', { status: 404 });
  }) as typeof fetch;

  try {
    for (const uid of ['unconfirmed-null', 'unconfirmed-missing']) {
      const res = await verifyActiveUserRequest(
        { authorization: `Bearer ${uid}` },
        SUPA_ENV,
        { nowMs: T_BASE, enforceRateLimit: false }
      );
      assert.equal(res.ok, false, `Expected ${uid} blocked`);
      if (!res.ok) {
        assert.equal(res.status, 403);
        assert.equal(res.code, 'EMAIL_NOT_CONFIRMED');
      }
    }

    // Legacy `confirmed_at` field alone counts as confirmed
    const legacyOk = await verifyActiveUserRequest(
      { authorization: 'Bearer confirmed-legacy' },
      SUPA_ENV,
      { nowMs: T_BASE, enforceRateLimit: false }
    );
    assert.equal(legacyOk.ok, true);

    // Active Admin without confirmation timestamp is never locked out
    const adminOk = await verifyActiveUserRequest(
      { authorization: 'Bearer admin-unconfirmed' },
      SUPA_ENV,
      { nowMs: T_BASE, enforceRateLimit: false }
    );
    assert.equal(adminOk.ok, true);
  } finally {
    globalThis.fetch = prevFetch;
    resetVocalRemovalRateLimitForTesting();
  }
});

test('refundUserVocalRemovalQuota deletes admin usage row when usageId is provided', async () => {
  const prevFetch = globalThis.fetch;
  const calls: Array<{ url: string; method: string }> = [];

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), method: (init?.method || 'GET').toUpperCase() });
    return new Response('', { status: 204 });
  }) as typeof fetch;

  try {
    const adminAuth = {
      ok: true as const,
      userId: 'admin-123',
      email: 'admin@example.com',
      role: 'admin' as const,
      plan: 'agency' as const,
      mode: 'supabase' as const,
    };

    await refundUserVocalRemovalQuota(adminAuth, undefined, SUPA_ENV);
    assert.equal(calls.length, 0);

    await refundUserVocalRemovalQuota(adminAuth, 'usage-row-99', SUPA_ENV);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'DELETE');
    assert.equal(
      calls[0].url,
      `${SUPA_ENV.VITE_SUPABASE_URL}/rest/v1/vocal_removal_usage?id=eq.usage-row-99&user_id=eq.admin-123`
    );
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('fetchProfileWithFallback logs console.warn with status before falling back to user JWT', async () => {
  const prevFetch = globalThis.fetch;
  const prevWarn = console.warn;
  const warnings: unknown[][] = [];

  console.warn = (...args: unknown[]) => {
    warnings.push(args);
  };

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers || {}) as Record<string, string>;
    if (url.endsWith('/auth/v1/user')) {
      return new Response(
        JSON.stringify({ id: 'u-warn', email: 'u@example.com', email_confirmed_at: '2026-01-01T00:00:00Z' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/rest/v1/profiles')) {
      if (headers.apikey === SUPA_ENV.SUPABASE_SERVICE_ROLE_KEY) {
        return new Response(JSON.stringify({ message: 'Forbidden' }), { status: 403 });
      }
      return new Response(
        JSON.stringify([{ role: 'user', status: 'active', plan: 'pro', expires_at: null }]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response('Not Found', { status: 404 });
  }) as typeof fetch;

  try {
    const res = await verifyActiveUserRequest(
      { authorization: 'Bearer user-jwt-ok' },
      SUPA_ENV,
      { nowMs: T_BASE, enforceRateLimit: false }
    );
    assert.equal(res.ok, true);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0][0], '[AUTH] Service role profile query failed, fell back to user JWT');
    assert.deepEqual(warnings[0][1], { status: 403 });
  } finally {
    globalThis.fetch = prevFetch;
    console.warn = prevWarn;
  }
});


