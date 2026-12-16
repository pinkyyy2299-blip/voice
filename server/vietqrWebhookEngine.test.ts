import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSupabaseRpcHeaders,
  extractOrderCodeFromText,
  extractVietqrTransactions,
  isJwtLikeSupabaseKey,
  processVietqrWebhookRequest,
  readWebhookHeaderValue,
  verifyVietqrWebhookSecret,
} from './vietqrWebhookEngine.ts';
import vietqrWebhookHandler, { config as webhookConfig } from '../api/vietqr-webhook.ts';

const LEGACY_JWT_SERVICE_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.signature123';
const MODERN_SB_SECRET_KEY = 'sb_secret_live_example_key_998877665544332211';

const WEBHOOK_ENV_JWT = {
  VIETQR_WEBHOOK_SECRET: 'whsec_test_khmer_voice_studio_9988',
  VITE_SUPABASE_URL: 'https://demo-project.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: LEGACY_JWT_SERVICE_KEY,
};

const WEBHOOK_ENV_SB_SECRET = {
  VIETQR_WEBHOOK_SECRET: 'whsec_test_khmer_voice_studio_9988',
  VITE_SUPABASE_URL: 'https://demo-project.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: MODERN_SB_SECRET_KEY,
};

test('verifyVietqrWebhookSecret supports Node IncomingHttpHeaders and Fetch Headers across all SePay/Casso auth variants', () => {
  const unconfigured = verifyVietqrWebhookSecret({ authorization: 'Apikey abc' }, {});
  assert.equal(unconfigured.ok, false);
  if (!unconfigured.ok) {
    assert.equal(unconfigured.status, 501);
  }

  const missingHeader = verifyVietqrWebhookSecret({}, WEBHOOK_ENV_JWT);
  assert.equal(missingHeader.ok, false);
  if (!missingHeader.ok) {
    assert.equal(missingHeader.status, 401);
  }

  const wrongSepay = verifyVietqrWebhookSecret(
    { Authorization: 'Apikey wrong-secret' },
    WEBHOOK_ENV_JWT
  );
  assert.equal(wrongSepay.ok, false);
  if (!wrongSepay.ok) assert.equal(wrongSepay.status, 401);

  const wrongCasso = verifyVietqrWebhookSecret(
    { 'secure-token': 'short' },
    WEBHOOK_ENV_JWT
  );
  assert.equal(wrongCasso.ok, false);
  if (!wrongCasso.ok) assert.equal(wrongCasso.status, 401);

  const secret = WEBHOOK_ENV_JWT.VIETQR_WEBHOOK_SECRET;

  // All Authorization header variants (Node plain object, mixed case)
  for (const authVal of [
    `Apikey ${secret}`,
    `apikey ${secret}`,
    `Apikey: ${secret}`,
    `api_key ${secret}`,
    `api-key: ${secret}`,
    `Bearer ${secret}`,
  ]) {
    const res = verifyVietqrWebhookSecret({ Authorization: authVal }, WEBHOOK_ENV_JWT);
    assert.equal(res.ok, true, `Expected ${authVal} to authenticate`);
    if (res.ok) assert.equal(res.providerHint, 'sepay');
  }

  // Fetch Headers instance (e.g. Web Request / Vercel runtime adapters)
  const fetchHeadersSepay = new Headers({ Authorization: `Apikey ${secret}` });
  assert.equal(readWebhookHeaderValue(fetchHeadersSepay, 'authorization'), `Apikey ${secret}`);
  const okFetchSepay = verifyVietqrWebhookSecret(fetchHeadersSepay, WEBHOOK_ENV_JWT);
  assert.equal(okFetchSepay.ok, true);
  if (okFetchSepay.ok) assert.equal(okFetchSepay.providerHint, 'sepay');

  const fetchHeadersCasso = new Headers({ 'Secure-Token': secret });
  const okFetchCasso = verifyVietqrWebhookSecret(fetchHeadersCasso, WEBHOOK_ENV_JWT);
  assert.equal(okFetchCasso.ok, true);
  if (okFetchCasso.ok) assert.equal(okFetchCasso.providerHint, 'casso');

  // Alternative custom headers: x-secure-token and x-api-key
  const okXSecure = verifyVietqrWebhookSecret({ 'X-Secure-Token': secret }, WEBHOOK_ENV_JWT);
  assert.equal(okXSecure.ok, true);
  if (okXSecure.ok) assert.equal(okXSecure.providerHint, 'casso');

  const okXApiKey = verifyVietqrWebhookSecret({ 'X-API-Key': secret }, WEBHOOK_ENV_JWT);
  assert.equal(okXApiKey.ok, true);
  if (okXApiKey.ok) assert.equal(okXApiKey.providerHint, 'sepay');
});

test('isJwtLikeSupabaseKey and buildSupabaseRpcHeaders handle both sb_secret_... and legacy eyJ... JWT keys accurately', () => {
  assert.equal(isJwtLikeSupabaseKey(LEGACY_JWT_SERVICE_KEY), true);
  assert.equal(isJwtLikeSupabaseKey('part1.part2.part3'), false);
  assert.equal(isJwtLikeSupabaseKey('eyJOnlyTwo.parts'), false);
  assert.equal(isJwtLikeSupabaseKey(MODERN_SB_SECRET_KEY), false);
  assert.equal(isJwtLikeSupabaseKey('sb_secret_a.b.c'), false);

  const jwtHeaders = buildSupabaseRpcHeaders(LEGACY_JWT_SERVICE_KEY);
  assert.equal(jwtHeaders.apikey, LEGACY_JWT_SERVICE_KEY);
  assert.equal(jwtHeaders.Authorization, `Bearer ${LEGACY_JWT_SERVICE_KEY}`);
  assert.equal(jwtHeaders['Content-Type'], 'application/json');

  const modernHeaders = buildSupabaseRpcHeaders(MODERN_SB_SECRET_KEY);
  assert.equal(modernHeaders.apikey, MODERN_SB_SECRET_KEY);
  assert.equal('Authorization' in modernHeaders, false);
  assert.equal(modernHeaders['Content-Type'], 'application/json');
});

test('extractOrderCodeFromText and extractVietqrTransactions parse SePay incoming and Casso batch payloads with glued KVS fallback and rounded integer amounts', () => {
  assert.equal(extractOrderCodeFromText('Thanh toan goi pro kvsab12cd3 cam on'), 'KVSAB12CD3');
  assert.equal(extractOrderCodeFromText('MBVCB.12345.KVS9X8Y7Z6.CT tu 012345'), 'KVS9X8Y7Z6');
  // Bank memos without spaces around the order code (glued prefix/suffix)
  assert.equal(extractOrderCodeFromText('MBVCB998877KVS2A3B4C5NGUYENVANA'), 'KVS2A3B4C5');
  assert.equal(extractOrderCodeFromText('CTKVS7H8J9K2'), 'KVS7H8J9K2');
  assert.equal(extractOrderCodeFromText('KVS123 too short'), null);
  assert.equal(extractOrderCodeFromText('Chuyen tien an trua'), null);

  // SePay incoming transfer (including decimal rounding via Math.round)
  const sepayIn = extractVietqrTransactions({
    transferType: 'in',
    transferAmount: 299000.6,
    content: 'KHMER STUDIO KVS2345ABC',
  });
  assert.equal(sepayIn.length, 1);
  assert.equal(sepayIn[0].provider, 'sepay');
  assert.equal(sepayIn[0].amount, 299001);
  assert.equal(sepayIn[0].orderCode, 'KVS2345ABC');

  // SePay outgoing transfer MUST be ignored
  const sepayOut = extractVietqrTransactions({
    transferType: 'out',
    transferAmount: 299000,
    content: 'KVS2345ABC',
  });
  assert.equal(sepayOut.length, 0);

  // Casso batch payload
  const cassoBatch = extractVietqrTransactions({
    error: 0,
    data: [
      { id: 1, amount: 199000, description: 'Thanh toan kvs777aaaa' },
      { id: 2, amount: 50000, description: 'Tien cafe khong co ma don' },
      { id: 3, amount: -100000, description: 'Rut tien' },
    ],
  });
  assert.equal(cassoBatch.length, 2);
  assert.equal(cassoBatch[0].provider, 'casso');
  assert.equal(cassoBatch[0].orderCode, 'KVS777AAAA');
  assert.equal(cassoBatch[1].orderCode, null);
});

test('processVietqrWebhookRequest sends proper Supabase headers for both legacy eyJ... JWT and modern sb_secret_... keys and returns sanitized supabaseDetail on RPC error', async () => {
  const rpcCalls: Array<{
    url: string;
    headers: Record<string, string>;
    body: Record<string, unknown>;
  }> = [];

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const hdrs = (init?.headers || {}) as Record<string, string>;
    const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
    rpcCalls.push({
      url: String(input),
      headers: hdrs,
      body,
    });

    if (body.p_order_code === 'KVSFAIL400') {
      return new Response(
        JSON.stringify({
          code: 'PGRST202',
          message: `Could not find function with key ${MODERN_SB_SECRET_KEY}`,
          details: 'Searched for public.system_confirm_payment_order',
          hint: 'Verify schema cache reload',
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (body.p_order_code === 'KVSPAID001') {
      return new Response(JSON.stringify({ ok: true, already_paid: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ ok: true, already_paid: false }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  // Missing service_role key -> 501
  const missingRole = await processVietqrWebhookRequest(
    { authorization: `Apikey ${WEBHOOK_ENV_JWT.VIETQR_WEBHOOK_SECRET}` },
    { transferType: 'in', transferAmount: 299000, content: 'KVSNEW0001' },
    { VIETQR_WEBHOOK_SECRET: WEBHOOK_ENV_JWT.VIETQR_WEBHOOK_SECRET },
    mockFetch
  );
  assert.equal(missingRole.status, 501);

  // 1. Legacy eyJ... JWT key -> includes BOTH apikey AND Authorization: Bearer + p_gateway_tx_id
  const sepayJwtRes = await processVietqrWebhookRequest(
    { authorization: `Apikey ${WEBHOOK_ENV_JWT.VIETQR_WEBHOOK_SECRET}` },
    {
      transferType: 'in',
      transferAmount: 299000,
      content: 'CT VietQR kvsnew0001',
      referenceCode: 'FT2606019999',
    },
    WEBHOOK_ENV_JWT,
    mockFetch
  );
  assert.equal(sepayJwtRes.status, 200);
  assert.equal(sepayJwtRes.payload.success, true);
  assert.equal(sepayJwtRes.payload.confirmedCount, 1);
  assert.equal(rpcCalls.length, 1);
  assert.equal(
    rpcCalls[0].url,
    'https://demo-project.supabase.co/rest/v1/rpc/system_confirm_payment_order'
  );
  assert.equal(rpcCalls[0].headers.apikey, LEGACY_JWT_SERVICE_KEY);
  assert.equal(rpcCalls[0].headers.Authorization, `Bearer ${LEGACY_JWT_SERVICE_KEY}`);
  assert.deepEqual(rpcCalls[0].body, {
    p_order_code: 'KVSNEW0001',
    p_paid_amount: 299000,
    p_provider: 'sepay',
    p_gateway_tx_id: 'sepay:FT2606019999',
  });

  // 2. Modern sb_secret_... key -> sends ONLY apikey, NEVER Authorization: Bearer
  const cassoModernRes = await processVietqrWebhookRequest(
    { 'secure-token': WEBHOOK_ENV_SB_SECRET.VIETQR_WEBHOOK_SECRET },
    {
      error: 0,
      data: [
        { amount: 599000, description: 'Casso KVSPAID001' },
        { amount: 25000, description: 'Khong co ma don' },
      ],
    },
    WEBHOOK_ENV_SB_SECRET,
    mockFetch
  );
  assert.equal(cassoModernRes.status, 200);
  assert.equal(cassoModernRes.payload.success, true);
  assert.equal(cassoModernRes.payload.alreadyPaidCount, 1);
  assert.equal(cassoModernRes.payload.ignoredCount, 1);
  assert.equal(rpcCalls.length, 2);
  assert.equal(rpcCalls[1].headers.apikey, MODERN_SB_SECRET_KEY);
  assert.equal('Authorization' in rpcCalls[1].headers, false);

  // 3. Supabase HTTP 400 error returns sanitized supabaseDetail without leaking secrets
  const errRes = await processVietqrWebhookRequest(
    { authorization: `Apikey ${WEBHOOK_ENV_SB_SECRET.VIETQR_WEBHOOK_SECRET}` },
    { transferType: 'in', transferAmount: 299000, content: 'KVSFAIL400' },
    WEBHOOK_ENV_SB_SECRET,
    mockFetch
  );
  assert.equal(errRes.status, 502);
  assert.equal(errRes.payload.code, 'SUPABASE_RPC_ERROR');
  assert.equal(errRes.payload.supabaseDetail?.code, 'PGRST202');
  assert.equal(errRes.payload.supabaseDetail?.hint, 'Verify schema cache reload');
  assert.ok(
    errRes.payload.supabaseDetail?.message?.includes('[REDACTED]'),
    'Expected secret key to be redacted from supabaseDetail'
  );
  assert.equal(
    errRes.payload.supabaseDetail?.message?.includes(MODERN_SB_SECRET_KEY),
    false
  );
});

test('api/vietqr-webhook Vercel handler accepts Authorization: Apikey <secret> and secure-token cleanly', async () => {
  const prevSecret = process.env.VIETQR_WEBHOOK_SECRET;
  const prevUrl = process.env.VITE_SUPABASE_URL;
  const prevRole = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const prevFetch = globalThis.fetch;

  process.env.VIETQR_WEBHOOK_SECRET = WEBHOOK_ENV_SB_SECRET.VIETQR_WEBHOOK_SECRET;
  process.env.VITE_SUPABASE_URL = WEBHOOK_ENV_SB_SECRET.VITE_SUPABASE_URL;
  process.env.SUPABASE_SERVICE_ROLE_KEY = MODERN_SB_SECRET_KEY;

  let capturedRpcHeaders: Record<string, string> = {};
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    capturedRpcHeaders = (init?.headers || {}) as Record<string, string>;
    return new Response(JSON.stringify({ ok: true, already_paid: false }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  const invokeHandler = async (
    headers: Headers | Record<string, string>,
    body: unknown
  ) => {
    let statusCode = 200;
    let payload: unknown = null;
    const res = {
      setHeader: () => {},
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
    await vietqrWebhookHandler(
      { method: 'POST', headers, body } as unknown as Parameters<typeof vietqrWebhookHandler>[0],
      res as unknown as Parameters<typeof vietqrWebhookHandler>[1]
    );
    return { statusCode, payload: payload as Record<string, unknown> };
  };

  try {
    const sepayResult = await invokeHandler(
      { authorization: `Apikey ${WEBHOOK_ENV_SB_SECRET.VIETQR_WEBHOOK_SECRET}` },
      { transferType: 'in', transferAmount: 299000, content: 'SEPAY KVS1234ABC' }
    );
    assert.equal(sepayResult.statusCode, 200);
    assert.equal(sepayResult.payload.success, true);
    assert.equal(capturedRpcHeaders.apikey, MODERN_SB_SECRET_KEY);
    assert.equal('Authorization' in capturedRpcHeaders, false);

    const cassoResult = await invokeHandler(
      new Headers({ 'secure-token': WEBHOOK_ENV_SB_SECRET.VIETQR_WEBHOOK_SECRET }),
      { data: [{ amount: 199000, description: 'CASSO KVS9999XYZ' }] }
    );
    assert.equal(cassoResult.statusCode, 200);
    assert.equal(cassoResult.payload.success, true);
    assert.equal(webhookConfig.maxDuration, 15);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevSecret === undefined) delete process.env.VIETQR_WEBHOOK_SECRET;
    else process.env.VIETQR_WEBHOOK_SECRET = prevSecret;
    if (prevUrl === undefined) delete process.env.VITE_SUPABASE_URL;
    else process.env.VITE_SUPABASE_URL = prevUrl;
    if (prevRole === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = prevRole;
  }
});
