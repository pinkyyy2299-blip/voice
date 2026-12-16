import test from 'node:test';
import assert from 'node:assert/strict';
import aiHandler, { type VercelLikeRequest, type VercelLikeResponse } from '../api/ai.ts';
import { resetZeroConfigLocalStoreForTesting } from './zeroConfigTrialGuard.ts';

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

test('api/ai enforces 0-Config 60s video duration ceiling on ?op=analyze-media when no custom key is provided', async () => {
  resetZeroConfigLocalStoreForTesting();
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
