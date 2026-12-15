import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractOrderCodeFromText,
  extractVietqrTransactions,
  processVietqrWebhookRequest,
  verifyVietqrWebhookSecret,
} from './vietqrWebhookEngine.ts';

const WEBHOOK_ENV = {
  VIETQR_WEBHOOK_SECRET: 'whsec_test_khmer_voice_studio_9988',
  VITE_SUPABASE_URL: 'https://demo-project.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-key-secret-xyz',
};

test('verifyVietqrWebhookSecret enforces constant-time secret matching for SePay and Casso headers', () => {
  const unconfigured = verifyVietqrWebhookSecret({ authorization: 'Apikey abc' }, {});
  assert.equal(unconfigured.ok, false);
  if (!unconfigured.ok) {
    assert.equal(unconfigured.status, 501);
  }

  const missingHeader = verifyVietqrWebhookSecret({}, WEBHOOK_ENV);
  assert.equal(missingHeader.ok, false);
  if (!missingHeader.ok) {
    assert.equal(missingHeader.status, 401);
  }

  const wrongSepay = verifyVietqrWebhookSecret(
    { authorization: 'Apikey wrong-secret' },
    WEBHOOK_ENV
  );
  assert.equal(wrongSepay.ok, false);
  if (!wrongSepay.ok) assert.equal(wrongSepay.status, 401);

  const wrongCasso = verifyVietqrWebhookSecret(
    { 'secure-token': 'short' },
    WEBHOOK_ENV
  );
  assert.equal(wrongCasso.ok, false);
  if (!wrongCasso.ok) assert.equal(wrongCasso.status, 401);

  const okSepay = verifyVietqrWebhookSecret(
    { authorization: `Apikey ${WEBHOOK_ENV.VIETQR_WEBHOOK_SECRET}` },
    WEBHOOK_ENV
  );
  assert.equal(okSepay.ok, true);
  if (okSepay.ok) assert.equal(okSepay.providerHint, 'sepay');

  const okCasso = verifyVietqrWebhookSecret(
    { 'secure-token': WEBHOOK_ENV.VIETQR_WEBHOOK_SECRET },
    WEBHOOK_ENV
  );
  assert.equal(okCasso.ok, true);
  if (okCasso.ok) assert.equal(okCasso.providerHint, 'casso');
});

test('extractOrderCodeFromText and extractVietqrTransactions parse SePay incoming and Casso batch payloads accurately', () => {
  assert.equal(extractOrderCodeFromText('Thanh toan goi pro kvsab12cd3 cam on'), 'KVSAB12CD3');
  assert.equal(extractOrderCodeFromText('MBVCB.12345.KVS9X8Y7Z6.CT tu 012345'), 'KVS9X8Y7Z6');
  assert.equal(extractOrderCodeFromText('KVS123 too short'), null);
  assert.equal(extractOrderCodeFromText('Chuyen tien an trua'), null);

  // SePay incoming transfer
  const sepayIn = extractVietqrTransactions({
    transferType: 'in',
    transferAmount: 299000,
    content: 'KHMER STUDIO KVS2345ABC',
  });
  assert.equal(sepayIn.length, 1);
  assert.equal(sepayIn[0].provider, 'sepay');
  assert.equal(sepayIn[0].amount, 299000);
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

test('processVietqrWebhookRequest calls Supabase system_confirm_payment_order RPC with service_role key', async () => {
  const rpcCalls: Array<{ url: string; auth: string; apikey: string; body: Record<string, unknown> }> = [];

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const hdrs = (init?.headers || {}) as Record<string, string>;
    const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
    rpcCalls.push({
      url: String(input),
      auth: hdrs.Authorization || '',
      apikey: hdrs.apikey || '',
      body,
    });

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
    { authorization: `Apikey ${WEBHOOK_ENV.VIETQR_WEBHOOK_SECRET}` },
    { transferType: 'in', transferAmount: 299000, content: 'KVSNEW0001' },
    { VIETQR_WEBHOOK_SECRET: WEBHOOK_ENV.VIETQR_WEBHOOK_SECRET },
    mockFetch
  );
  assert.equal(missingRole.status, 501);

  // SePay valid order confirmation
  const sepayRes = await processVietqrWebhookRequest(
    { authorization: `Apikey ${WEBHOOK_ENV.VIETQR_WEBHOOK_SECRET}` },
    { transferType: 'in', transferAmount: 299000, content: 'CT VietQR kvsnew0001' },
    WEBHOOK_ENV,
    mockFetch
  );
  assert.equal(sepayRes.status, 200);
  assert.equal(sepayRes.payload.success, true);
  assert.equal(sepayRes.payload.confirmedCount, 1);
  assert.equal(rpcCalls.length, 1);
  assert.equal(
    rpcCalls[0].url,
    'https://demo-project.supabase.co/rest/v1/rpc/system_confirm_payment_order'
  );
  assert.equal(rpcCalls[0].apikey, WEBHOOK_ENV.SUPABASE_SERVICE_ROLE_KEY);
  assert.equal(rpcCalls[0].auth, `Bearer ${WEBHOOK_ENV.SUPABASE_SERVICE_ROLE_KEY}`);
  assert.deepEqual(rpcCalls[0].body, {
    p_order_code: 'KVSNEW0001',
    p_paid_amount: 299000,
    p_provider: 'sepay',
  });

  // Casso batch with 1 idempotent already_paid + 1 unmatched transfer
  const cassoRes = await processVietqrWebhookRequest(
    { 'secure-token': WEBHOOK_ENV.VIETQR_WEBHOOK_SECRET },
    {
      error: 0,
      data: [
        { amount: 599000, description: 'Casso KVSPAID001' },
        { amount: 25000, description: 'Khong co ma don' },
      ],
    },
    WEBHOOK_ENV,
    mockFetch
  );
  assert.equal(cassoRes.status, 200);
  assert.equal(cassoRes.payload.success, true);
  assert.equal(cassoRes.payload.alreadyPaidCount, 1);
  assert.equal(cassoRes.payload.ignoredCount, 1);
  assert.equal(rpcCalls.length, 2);
});
