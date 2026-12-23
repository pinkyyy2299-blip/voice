import test from 'node:test';
import assert from 'node:assert/strict';
import aiHandler, {
  resetKeyCheckRateLimitForTesting,
  type VercelLikeRequest,
  type VercelLikeResponse,
} from '../api/ai.ts';
import { resetZeroConfigLocalStoreForTesting } from './zeroConfigTrialGuard.ts';
import {
  DEFAULT_TRIAL_KEY_POOL_CONFIG,
  resetSystemKeyPoolStateForTesting,
  setLocalTrialPoolConfigOverride,
} from './systemKeyPool.ts';

function createMockRes() {
  const headers: Record<string, string> = {};
  let statusCode = 200;
  let body: unknown = null;

  const res = {
    get statusCode() {
      return statusCode;
    },
    set statusCode(val: number) {
      statusCode = val;
    },
    setHeader(name: string, value: string) {
      headers[name.toLowerCase()] = value;
    },
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(payload: unknown) {
      body = payload;
    },
    end(chunk?: unknown) {
      if (typeof chunk === 'string') {
        try {
          body = JSON.parse(chunk);
        } catch {
          body = chunk;
        }
      }
    },
  } as unknown as VercelLikeResponse;

  return {
    res,
    getStatus: () => statusCode,
    getHeaders: () => headers,
    getBody: () => body as Record<string, unknown>,
  };
}

test('api/ai rejects non-POST with 405, invalid ?op= with 400, and unauthenticated requests with 401', async () => {
  resetSystemKeyPoolStateForTesting();
  const prevSupaUrl = process.env.VITE_SUPABASE_URL;
  const prevSupaAnon = process.env.VITE_SUPABASE_ANON_KEY;
  const prevVercel = process.env.VERCEL;
  const prevNodeEnv = process.env.NODE_ENV;

  delete process.env.VITE_SUPABASE_URL;
  delete process.env.VITE_SUPABASE_ANON_KEY;
  delete process.env.VERCEL;
  process.env.NODE_ENV = 'development';

  try {
    // 1. GET -> 405
    const getRes = createMockRes();
    await aiHandler(
      { method: 'GET', url: '/api/ai?op=translate', headers: {} } as unknown as VercelLikeRequest,
      getRes.res
    );
    assert.equal(getRes.getStatus(), 405);
    assert.equal(getRes.getHeaders()['allow'], 'POST');

    // 2. Invalid ?op= -> 400 INVALID_OPERATION
    const badOpRes = createMockRes();
    await aiHandler(
      {
        method: 'POST',
        url: '/api/ai?op=unknown-op',
        headers: { 'x-local-demo-user': '1' },
        body: {},
      } as unknown as VercelLikeRequest,
      badOpRes.res
    );
    assert.equal(badOpRes.getStatus(), 400);
    assert.equal(badOpRes.getBody().code, 'INVALID_OPERATION');

    // 3. Valid ?op= without auth headers -> 401
    const unauthRes = createMockRes();
    await aiHandler(
      {
        method: 'POST',
        url: '/api/ai?op=translate',
        headers: {},
        body: { inputText: 'Xin chào' },
      } as unknown as VercelLikeRequest,
      unauthRes.res
    );
    assert.equal(unauthRes.getStatus(), 401);
  } finally {
    if (prevSupaUrl === undefined) delete process.env.VITE_SUPABASE_URL;
    else process.env.VITE_SUPABASE_URL = prevSupaUrl;
    if (prevSupaAnon === undefined) delete process.env.VITE_SUPABASE_ANON_KEY;
    else process.env.VITE_SUPABASE_ANON_KEY = prevSupaAnon;
    if (prevVercel === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = prevVercel;
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
  }
});

test('api/ai enforces Admin-configured 0-Config 60s video duration ceiling on ?op=analyze-media when no custom key is provided', async () => {
  resetZeroConfigLocalStoreForTesting();
  resetSystemKeyPoolStateForTesting();
  setLocalTrialPoolConfigOverride({
    ...DEFAULT_TRIAL_KEY_POOL_CONFIG,
    maxVideoDurationSec: 60,
  });

  const prevSupaUrl = process.env.VITE_SUPABASE_URL;
  const prevSupaAnon = process.env.VITE_SUPABASE_ANON_KEY;
  const prevVercel = process.env.VERCEL;
  const prevNodeEnv = process.env.NODE_ENV;
  const prevGeminiKey = process.env.GEMINI_API_KEY;

  delete process.env.VITE_SUPABASE_URL;
  delete process.env.VITE_SUPABASE_ANON_KEY;
  delete process.env.VERCEL;
  process.env.NODE_ENV = 'development';
  process.env.GEMINI_API_KEY = 'AIzaSyTestSystemServerKey1234567890';

  try {
    const resMock = createMockRes();
    await aiHandler(
      {
        method: 'POST',
        url: '/api/ai?op=analyze-media',
        headers: { 'x-local-demo-user': '1' },
        body: {
          mediaBase64: 'AAAA',
          mimeType: 'audio/wav',
          mediaDurationSec: 75,
        },
      } as unknown as VercelLikeRequest,
      resMock.res
    );

    assert.equal(resMock.getStatus(), 403);
    assert.equal(resMock.getBody().code, 'ZERO_CONFIG_DURATION_EXCEEDED');
    assert.equal(resMock.getBody().maxDurationSec, 60);
  } finally {
    resetZeroConfigLocalStoreForTesting();
    resetSystemKeyPoolStateForTesting();
    if (prevSupaUrl === undefined) delete process.env.VITE_SUPABASE_URL;
    else process.env.VITE_SUPABASE_URL = prevSupaUrl;
    if (prevSupaAnon === undefined) delete process.env.VITE_SUPABASE_ANON_KEY;
    else process.env.VITE_SUPABASE_ANON_KEY = prevSupaAnon;
    if (prevVercel === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = prevVercel;
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGeminiKey;
  }
});

test('api/ai enforces x-session-token (401 SESSION_REPLACED) in Supabase Mode on ?op=translate and allows matching session token', async () => {
  const prevSupaUrl = process.env.VITE_SUPABASE_URL;
  const prevSupaAnon = process.env.VITE_SUPABASE_ANON_KEY;
  const prevServiceRole = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const prevGeminiKey = process.env.GEMINI_API_KEY;
  const prevFetch = globalThis.fetch;

  process.env.VITE_SUPABASE_URL = 'https://demo-session-check.supabase.co';
  process.env.VITE_SUPABASE_ANON_KEY = 'sb_publishable_demo_anon_key_1234567890';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'sb_secret_demo_service_key_1234567890';
  delete process.env.GEMINI_API_KEY;

  const futureExpiry = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.includes('/auth/v1/user')) {
      return new Response(
        JSON.stringify({
          id: 'supa-user-session-1',
          email: 'pro@studio.vn',
          email_confirmed_at: '2026-01-01T00:00:00.000Z',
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
            expires_at: futureExpiry,
            active_session_token: 'sess_token_active_12345',
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  try {
    // 1. Missing x-session-token -> 401 SESSION_REPLACED
    const missingTokRes = createMockRes();
    await aiHandler(
      {
        method: 'POST',
        url: '/api/ai?op=translate',
        headers: {
          authorization: 'Bearer fake-supa-jwt',
        },
        body: { inputText: 'Xin chào' },
      } as unknown as VercelLikeRequest,
      missingTokRes.res
    );
    assert.equal(missingTokRes.getStatus(), 401);
    assert.equal(missingTokRes.getBody().code, 'SESSION_REPLACED');

    // 2. Wrong x-session-token -> 401 SESSION_REPLACED
    const wrongTokRes = createMockRes();
    await aiHandler(
      {
        method: 'POST',
        url: '/api/ai?op=translate',
        headers: {
          authorization: 'Bearer fake-supa-jwt',
          'x-session-token': 'sess_token_old_device_999',
        },
        body: { inputText: 'Xin chào' },
      } as unknown as VercelLikeRequest,
      wrongTokRes.res
    );
    assert.equal(wrongTokRes.getStatus(), 401);
    assert.equal(wrongTokRes.getBody().code, 'SESSION_REPLACED');

    // 3. Matching x-session-token -> passes session guard (reaches strict paid BYOK guard 403 PAID_USER_BYOK_REQUIRED, NOT 401)
    const validTokRes = createMockRes();
    await aiHandler(
      {
        method: 'POST',
        url: '/api/ai?op=translate',
        headers: {
          authorization: 'Bearer fake-supa-jwt',
          'x-session-token': 'sess_token_active_12345',
        },
        body: { inputText: 'Xin chào' },
      } as unknown as VercelLikeRequest,
      validTokRes.res
    );
    assert.notEqual(validTokRes.getStatus(), 401);
    assert.equal(validTokRes.getStatus(), 403);
    assert.equal(validTokRes.getBody().code, 'PAID_USER_BYOK_REQUIRED');
  } finally {
    globalThis.fetch = prevFetch;
    if (prevSupaUrl === undefined) delete process.env.VITE_SUPABASE_URL;
    else process.env.VITE_SUPABASE_URL = prevSupaUrl;
    if (prevSupaAnon === undefined) delete process.env.VITE_SUPABASE_ANON_KEY;
    else process.env.VITE_SUPABASE_ANON_KEY = prevSupaAnon;
    if (prevServiceRole === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = prevServiceRole;
    if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGeminiKey;
  }
});

test('api/ai exempts admin, allows 120 req/min for active users, and enforces 30 req/min for expired users on ?op=test-key', async () => {
  resetKeyCheckRateLimitForTesting();
  const prevSupaUrl = process.env.VITE_SUPABASE_URL;
  const prevSupaAnon = process.env.VITE_SUPABASE_ANON_KEY;
  const prevServiceRole = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const prevVercel = process.env.VERCEL;
  const prevNodeEnv = process.env.NODE_ENV;
  const prevFetch = globalThis.fetch;

  delete process.env.VITE_SUPABASE_URL;
  delete process.env.VITE_SUPABASE_ANON_KEY;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.VERCEL;
  process.env.NODE_ENV = 'development';

  try {
    // 1. Active non-admin user: 120 requests allowed, 121st returns 429 KEY_CHECK_RATE_LIMITED with Retry-After
    for (let i = 0; i < 120; i++) {
      const r = createMockRes();
      await aiHandler(
        {
          method: 'POST',
          url: '/api/ai?op=test-key',
          headers: { 'x-local-demo-user': '1' },
          body: {},
        } as unknown as VercelLikeRequest,
        r.res
      );
      assert.equal(r.getStatus(), 400, `Expected 400 on active user request #${i + 1}`);
    }

    const blockedActive = createMockRes();
    await aiHandler(
      {
        method: 'POST',
        url: '/api/ai?op=test-key',
        headers: { 'x-local-demo-user': '1' },
        body: {},
      } as unknown as VercelLikeRequest,
      blockedActive.res
    );
    assert.equal(blockedActive.getStatus(), 429);
    assert.equal(blockedActive.getBody().code, 'KEY_CHECK_RATE_LIMITED');
    assert.ok(Number(blockedActive.getHeaders()['retry-after']) >= 1);

    // 2. Admin account: completely exempt from KEY_CHECK_RATE_LIMITED (even > 125 requests)
    resetKeyCheckRateLimitForTesting();
    process.env.VITE_SUPABASE_URL = 'https://demo-proj.supabase.co';
    process.env.VITE_SUPABASE_ANON_KEY = 'sb_publishable_demo_key_1234567890abcdef';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'sb_secret_demo_key_1234567890abcdef';

    let currentRole: 'admin' | 'user' = 'admin';
    let currentExpiresAt = new Date(Date.now() - 86_400_000).toISOString(); // expired in past
    let currentUserId = '11111111-1111-4111-8111-111111111111';

    globalThis.fetch = (async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/auth/v1/user')) {
        return new Response(
          JSON.stringify({ id: currentUserId, email: `${currentRole}@example.com`, email_confirmed_at: '2026-01-01T00:00:00Z' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/rest/v1/profiles')) {
        return new Response(
          JSON.stringify([
            {
              id: currentUserId,
              email: `${currentRole}@example.com`,
              role: currentRole,
              status: 'active',
              plan: currentRole === 'admin' ? 'agency' : 'free',
              expires_at: currentRole === 'admin' ? null : currentExpiresAt,
              active_session_token: null,
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    for (let i = 0; i < 130; i++) {
      const r = createMockRes();
      await aiHandler(
        {
          method: 'POST',
          url: '/api/ai?op=test-key',
          headers: { authorization: 'Bearer admin-tok' },
          body: {},
        } as unknown as VercelLikeRequest,
        r.res
      );
      assert.notEqual(r.getStatus(), 429, `Admin must NEVER receive 429 (call #${i + 1})`);
      assert.notEqual(r.getBody().code, 'UNAUTHORIZED', `Admin auth must succeed (call #${i + 1})`);
      assert.notEqual(
        r.getBody().code,
        'KEY_CHECK_RATE_LIMITED',
        `Admin must NEVER hit KEY_CHECK_RATE_LIMITED (call #${i + 1})`
      );
    }

    // 3. Expired non-admin user: still capped at 30 req/min on ?op=test-key
    currentRole = 'user';
    currentUserId = '22222222-2222-4222-8222-222222222222';
    currentExpiresAt = new Date(Date.now() - 86_400_000).toISOString();
    for (let i = 0; i < 30; i++) {
      const r = createMockRes();
      await aiHandler(
        {
          method: 'POST',
          url: '/api/ai?op=test-key',
          headers: { authorization: 'Bearer expired-user-tok' },
          body: {},
        } as unknown as VercelLikeRequest,
        r.res
      );
      assert.equal(r.getStatus(), 400, `Expected 400 on expired user request #${i + 1}`);
    }

    const blockedExpired = createMockRes();
    await aiHandler(
      {
        method: 'POST',
        url: '/api/ai?op=test-key',
        headers: { authorization: 'Bearer expired-user-tok' },
        body: {},
      } as unknown as VercelLikeRequest,
      blockedExpired.res
    );
    assert.equal(blockedExpired.getStatus(), 429);
    assert.equal(blockedExpired.getBody().code, 'KEY_CHECK_RATE_LIMITED');
    assert.ok(Number(blockedExpired.getHeaders()['retry-after']) >= 1);
  } finally {
    resetKeyCheckRateLimitForTesting();
    globalThis.fetch = prevFetch;
    if (prevSupaUrl === undefined) delete process.env.VITE_SUPABASE_URL;
    else process.env.VITE_SUPABASE_URL = prevSupaUrl;
    if (prevSupaAnon === undefined) delete process.env.VITE_SUPABASE_ANON_KEY;
    else process.env.VITE_SUPABASE_ANON_KEY = prevSupaAnon;
    if (prevServiceRole === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = prevServiceRole;
    if (prevVercel === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = prevVercel;
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
  }
});

