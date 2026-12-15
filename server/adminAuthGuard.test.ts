import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resetVocalRemovalRateLimitForTesting,
  verifyActiveUserRequest,
  VOCAL_REMOVAL_RATE_LIMIT_MAX,
  VOCAL_REMOVAL_RATE_LIMIT_WINDOW_MS,
} from './adminAuthGuard.ts';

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

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers || {}) as Record<string, string>;
    if (url.endsWith('/auth/v1/user')) {
      const token = (headers.Authorization || '').replace(/^Bearer\s+/i, '');
      if (token === 'bad-token') {
        return new Response(JSON.stringify({ msg: 'Invalid JWT' }), { status: 401 });
      }
      if (token in mockProfiles) {
        return new Response(JSON.stringify({ id: token, email: `${token}@example.com` }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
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
