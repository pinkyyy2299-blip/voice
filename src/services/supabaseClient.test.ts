import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanEnvString,
  cleanupStaleLocalDemoSessions,
  formatSupabaseDiagnosticLine,
  getAuthBackendMode,
  getSupabaseConnectionDiagnostics,
  initializeSupabaseRuntimeConfig,
  resetSupabaseClientCacheForTests,
  resolveSupabasePublicEnv,
  validateSupabaseConfig,
} from './supabaseClient';
import {
  ACTIVE_SESSION_TOKEN_KEY,
  LOCAL_OTP_STORAGE_KEY,
  LOCAL_SESSION_STORAGE_KEY,
  withAuthTimeout,
} from './authService';
import publicConfigHandler from '../../api/public-config';

function createMemoryStore(initial?: Record<string, string>) {
  const map = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
}

test('cleanEnvString trims whitespace and strips matching quotes', () => {
  assert.equal(cleanEnvString('  "https://abc.supabase.co"  '), 'https://abc.supabase.co');
  assert.equal(cleanEnvString(" 'sb_publishable_1234567890abcdef' "), 'sb_publishable_1234567890abcdef');
  assert.equal(cleanEnvString(''), '');
  assert.equal(cleanEnvString(undefined), '');
});

test('resolveSupabasePublicEnv checks all URL and Public Key aliases in strict priority order', () => {
  // Fallback to SUPABASE_URL + SUPABASE_PUBLISHABLE_KEY
  const r1 = resolveSupabasePublicEnv({
    SUPABASE_URL: '"https://proj1.supabase.co"',
    SUPABASE_PUBLISHABLE_KEY: "'sb_publishable_abcdefghijklmnopqrstuvwxyz'",
  });
  assert.equal(r1.supabaseUrl, 'https://proj1.supabase.co');
  assert.equal(r1.supabaseAnonKey, 'sb_publishable_abcdefghijklmnopqrstuvwxyz');
  assert.equal(r1.urlEnvName, 'SUPABASE_URL');
  assert.equal(r1.keyEnvName, 'SUPABASE_PUBLISHABLE_KEY');

  // Priority: VITE_SUPABASE_URL beats NEXT_PUBLIC_SUPABASE_URL & SUPABASE_URL;
  // VITE_SUPABASE_PUBLISHABLE_KEY beats NEXT_PUBLIC_SUPABASE_ANON_KEY
  const r2 = resolveSupabasePublicEnv({
    SUPABASE_URL: 'https://low.supabase.co',
    NEXT_PUBLIC_SUPABASE_URL: 'https://mid.supabase.co',
    VITE_SUPABASE_URL: 'https://high.supabase.co',
    NEXT_PUBLIC_SUPABASE_ANON_KEY: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9_lower',
    VITE_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_higher_priority_key_12345',
  });
  assert.equal(r2.supabaseUrl, 'https://high.supabase.co');
  assert.equal(r2.supabaseAnonKey, 'sb_publishable_higher_priority_key_12345');

  // Supports VITE_SUPABASE_PUBLISHABLE_DEFAULT_KEY & NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY
  const r3 = resolveSupabasePublicEnv({
    NEXT_PUBLIC_SUPABASE_URL: 'https://next.supabase.co',
    VITE_SUPABASE_PUBLISHABLE_DEFAULT_KEY: 'sb_publishable_default_key_12345678',
  });
  assert.equal(r3.supabaseUrl, 'https://next.supabase.co');
  assert.equal(r3.supabaseAnonKey, 'sb_publishable_default_key_12345678');
});

test('validateSupabaseConfig accepts BOTH legacy JWT (eyJ...) and new sb_publishable_ keys, rejects invalid values', () => {
  assert.equal(validateSupabaseConfig('', '').valid, false);
  assert.equal(validateSupabaseConfig('   ', '   ').valid, false);
  assert.equal(
    validateSupabaseConfig(
      'http://demo.supabase.co',
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9_valid_length_key'
    ).valid,
    false
  );
  assert.equal(
    validateSupabaseConfig(
      'demo.supabase.co',
      'sb_publishable_1234567890abcdefghij'
    ).valid,
    false
  );
  assert.equal(
    validateSupabaseConfig('https://demo.supabase.co', 'short').valid,
    false
  );
  assert.equal(
    validateSupabaseConfig(
      'https://demo.supabase.co',
      'eyJhbGciOiJIUzI1NiI has whitespace inside key'
    ).valid,
    false
  );

  // Legacy JWT anon key accepted
  const jwtRes = validateSupabaseConfig(
    '  "https://abcdefghijk.supabase.co"  ',
    '  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9_valid_key_12345"  '
  );
  assert.equal(jwtRes.valid, true);
  assert.equal(jwtRes.url, 'https://abcdefghijk.supabase.co');
  assert.equal(jwtRes.anonKey, 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9_valid_key_12345');

  // New Supabase publishable key (`sb_publishable_...`) accepted
  const pubRes = validateSupabaseConfig(
    'https://abcdefghijk.supabase.co',
    'sb_publishable_XyZ1234567890AbCdEfGhIjKl'
  );
  assert.equal(pubRes.valid, true);
  assert.equal(pubRes.anonKey, 'sb_publishable_XyZ1234567890AbCdEfGhIjKl');
});

test('initializeSupabaseRuntimeConfig hydrates from /api/public-config and connects Supabase Cloud', async () => {
  resetSupabaseClientCacheForTests();
  try {
    const fakeFetcher = (async () =>
      ({
        ok: true,
        json: async () => ({
          supabaseUrl: 'https://runtime-proj.supabase.co',
          supabaseAnonKey: 'sb_publishable_runtime_key_1234567890abc',
        }),
      }) as unknown as Response) as typeof fetch;

    const diag = await initializeSupabaseRuntimeConfig({
      fetcher: fakeFetcher,
      timeoutMs: 1000,
      forceRefresh: true,
    });
    assert.equal(diag.connected, true);
    assert.equal(diag.mode, 'supabase');
    assert.equal(diag.source, 'runtime_api');
    assert.equal(getAuthBackendMode(), 'supabase');
    assert.equal(formatSupabaseDiagnosticLine(diag), 'Supabase Cloud: Đã kết nối');
  } finally {
    resetSupabaseClientCacheForTests();
  }
});

test('initializeSupabaseRuntimeConfig falls back cleanly when /api/public-config is empty or times out', async () => {
  resetSupabaseClientCacheForTests();
  try {
    const slowFetcher = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      })) as typeof fetch;

    const diag = await initializeSupabaseRuntimeConfig({
      fetcher: slowFetcher,
      timeoutMs: 100,
      forceRefresh: true,
    });
    assert.equal(diag.connected, false);
    assert.equal(diag.mode, 'local');
    assert.equal(
      formatSupabaseDiagnosticLine(diag),
      'Chưa nhận cấu hình Cloud (URL: Thiếu · Key: Thiếu)'
    );

    // Partial config diagnostics clearly pinpoint which env var is missing
    const partialLine = formatSupabaseDiagnosticLine({
      ...getSupabaseConnectionDiagnostics(),
      connected: false,
      mode: 'local',
      hasUrl: true,
      urlValid: true,
      hasKey: false,
      keyValid: false,
      initFailed: false,
    });
    assert.equal(partialLine, 'Chưa nhận cấu hình Cloud (URL: Đã có · Key: Thiếu)');
  } finally {
    resetSupabaseClientCacheForTests();
  }
});

test('cleanupStaleLocalDemoSessions purges old Local Demo session tokens without touching real Cloud token', () => {
  // Case 1: Stale local demo session exists -> remove session, otp, and stale session token
  const local1 = createMemoryStore({
    [LOCAL_SESSION_STORAGE_KEY]: JSON.stringify({ userId: 'local_1' }),
    [LOCAL_OTP_STORAGE_KEY]: 'otp',
  });
  const session1 = createMemoryStore({
    [ACTIVE_SESSION_TOKEN_KEY]: 'stale-demo-token',
  });
  const cleaned1 = cleanupStaleLocalDemoSessions({ local: local1, session: session1 });
  assert.equal(cleaned1, true);
  assert.equal(local1.getItem(LOCAL_SESSION_STORAGE_KEY), null);
  assert.equal(local1.getItem(LOCAL_OTP_STORAGE_KEY), null);
  assert.equal(session1.getItem(ACTIVE_SESSION_TOKEN_KEY), null);

  // Case 2: No local demo session exists -> preserve active Cloud session token across reloads
  const local2 = createMemoryStore({});
  const session2 = createMemoryStore({
    [ACTIVE_SESSION_TOKEN_KEY]: 'real-cloud-token-uuid',
  });
  const cleaned2 = cleanupStaleLocalDemoSessions({ local: local2, session: session2 });
  assert.equal(cleaned2, false);
  assert.equal(session2.getItem(ACTIVE_SESSION_TOKEN_KEY), 'real-cloud-token-uuid');
});

test('withAuthTimeout returns resolved value immediately when fast and falls back when hanging', async () => {
  const fast = await withAuthTimeout(Promise.resolve('ok-profile'), 500, null);
  assert.equal(fast.timedOut, false);
  assert.equal(fast.value, 'ok-profile');

  const rejected = await withAuthTimeout<string | null>(
    Promise.reject(new Error('network error')),
    500,
    null
  );
  assert.equal(rejected.timedOut, false);
  assert.equal(rejected.value, null);

  const neverResolves = new Promise<string | null>(() => {
    // intentionally unresolved
  });
  const start = Date.now();
  const timed = await withAuthTimeout(neverResolves, 40, null);
  const elapsed = Date.now() - start;
  assert.equal(timed.timedOut, true);
  assert.equal(timed.value, null);
  assert.ok(elapsed < 500, `Expected timeout fallback quickly, got ${elapsed}ms`);
});

test('validateSupabaseConfig strictly rejects sb_secret_ and JWT service_role keys with warning', () => {
  const validUrl = 'https://prod-studio.supabase.co';

  // 1. Modern sb_secret_ key MUST be rejected
  const sbSecretRes = validateSupabaseConfig(validUrl, 'sb_secret_live_1234567890abcdef');
  assert.equal(sbSecretRes.valid, false);
  assert.equal(sbSecretRes.keyValid, false);
  assert.equal(sbSecretRes.anonKey, '');
  assert.ok(sbSecretRes.reason?.toLowerCase().includes('secret key'));

  // 2. Legacy JWT with payload role === 'service_role' MUST be rejected
  const serviceRoleJwt =
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJvbGUiOiJzZXJ2aWNlX3JvbGUifQ.fakeSig12345';
  const jwtServiceRes = validateSupabaseConfig(validUrl, serviceRoleJwt);
  assert.equal(jwtServiceRes.valid, false);
  assert.equal(jwtServiceRes.keyValid, false);
  assert.equal(jwtServiceRes.anonKey, '');
  assert.ok(jwtServiceRes.reason?.toLowerCase().includes('secret key'));

  // 3. Legacy JWT with payload role === 'anon' MUST still be accepted
  const anonJwt =
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJvbGUiOiJhbm9uIn0.fakeSig12345';
  const jwtAnonRes = validateSupabaseConfig(validUrl, anonJwt);
  assert.equal(jwtAnonRes.valid, true);
  assert.equal(jwtAnonRes.keyValid, true);
});

test('api/public-config handler enforces GET, Cache-Control: no-store, and never exposes sb_secret_ keys', () => {
  const prevUrl = process.env.VITE_SUPABASE_URL;
  const prevAnon = process.env.VITE_SUPABASE_ANON_KEY;

  const invoke = (method: string) => {
    let statusCode = 200;
    const headers: Record<string, string> = {};
    let payload: unknown = null;
    const res = {
      setHeader: (k: string, v: string) => {
        headers[k.toLowerCase()] = v;
      },
      status(code: number) {
        statusCode = code;
        return this;
      },
      json(data: unknown) {
        payload = data;
      },
      end(data?: string) {
        payload = data ? JSON.parse(data) : null;
      },
    };
    publicConfigHandler(
      { method } as unknown as Parameters<typeof publicConfigHandler>[0],
      res as unknown as Parameters<typeof publicConfigHandler>[1]
    );
    return { statusCode, headers, payload: payload as Record<string, unknown> };
  };

  try {
    // Non-GET rejected with 405
    const postRes = invoke('POST');
    assert.equal(postRes.statusCode, 405);
    assert.equal(postRes.headers['cache-control'], 'no-store');

    // Valid publishable key returned
    process.env.VITE_SUPABASE_URL = 'https://safe-proj.supabase.co';
    process.env.VITE_SUPABASE_ANON_KEY = 'sb_publishable_safe_public_key_123456';
    const okRes = invoke('GET');
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.headers['cache-control'], 'no-store');
    assert.equal(okRes.payload.supabaseUrl, 'https://safe-proj.supabase.co');
    assert.equal(okRes.payload.supabaseAnonKey, 'sb_publishable_safe_public_key_123456');

    // Misconfigured sb_secret_ key MUST NEVER be leaked
    process.env.VITE_SUPABASE_ANON_KEY = 'sb_secret_should_never_leak_99999999';
    const blockedRes = invoke('GET');
    assert.equal(blockedRes.statusCode, 200);
    assert.equal(blockedRes.payload.supabaseUrl, '');
    assert.equal(blockedRes.payload.supabaseAnonKey, '');
  } finally {
    if (prevUrl === undefined) delete process.env.VITE_SUPABASE_URL;
    else process.env.VITE_SUPABASE_URL = prevUrl;
    if (prevAnon === undefined) delete process.env.VITE_SUPABASE_ANON_KEY;
    else process.env.VITE_SUPABASE_ANON_KEY = prevAnon;
  }
});
