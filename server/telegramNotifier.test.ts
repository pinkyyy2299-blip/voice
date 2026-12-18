import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildReplicateOutOfCreditMessage,
  buildTrialPoolLowHealthMessage,
  buildVietqrAnomalyMessage,
  buildVietqrOrderConfirmedMessage,
  isTelegramConfigured,
  notifyReplicateOutOfCredit,
  notifyTrialPoolLowHealth,
  notifyVietqrOrderConfirmed,
  notifyVietqrWebhookAnomaly,
  resetTelegramAlertCooldownsForTesting,
  sendTelegramAlert,
  TRIAL_POOL_LOW_HEALTH_COOLDOWN_MS,
} from './telegramNotifier.ts';
import {
  processVietqrWebhookRequest,
  TELEGRAM_WEBHOOK_ALERT_TIMEOUT_MS,
} from './vietqrWebhookEngine.ts';

describe('telegramNotifier', () => {
  beforeEach(() => {
    resetTelegramAlertCooldownsForTesting();
  });

  it('skips cleanly without calling fetch when env variables are missing', async () => {
    let fetchCalled = false;
    const mockFetch: typeof fetch = async () => {
      fetchCalled = true;
      return new Response('ok', { status: 200 });
    };

    assert.equal(isTelegramConfigured({}), false);
    assert.equal(isTelegramConfigured({ TELEGRAM_BOT_TOKEN: 'bot123' }), false);

    const res = await sendTelegramAlert('hello', {}, mockFetch);
    assert.equal(res.sent, false);
    assert.equal(res.skipped, true);
    assert.equal(fetchCalled, false);
  });

  it('sends POST to Telegram sendMessage API with chat_id and text', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      calls.push({ url, body });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const res = await sendTelegramAlert(
      'Test alert message',
      { TELEGRAM_BOT_TOKEN: '12345:ABC_TOKEN', TELEGRAM_CHAT_ID: '-100999' },
      mockFetch
    );

    assert.equal(res.sent, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.telegram.org/bot12345%3AABC_TOKEN/sendMessage');
    assert.equal(calls[0].body.chat_id, '-100999');
    assert.equal(calls[0].body.text, 'Test alert message');
  });

  it('never throws when Telegram fetch rejects or times out', async () => {
    const failingFetch: typeof fetch = async () => {
      throw new Error('ECONNREFUSED');
    };
    const res1 = await sendTelegramAlert(
      'Network down',
      { TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: 'chat' },
      failingFetch
    );
    assert.equal(res1.sent, false);
    assert.match(res1.error || '', /ECONNREFUSED/);

    const hangingFetch: typeof fetch = async (_input, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const abortErr = new Error('aborted');
          abortErr.name = 'AbortError';
          reject(abortErr);
        });
      });
    };
    const res2 = await sendTelegramAlert(
      'Slow telegram',
      { TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: 'chat' },
      hangingFetch,
      30
    );
    assert.equal(res2.sent, false);
    assert.equal(res2.error, 'Telegram alert timeout');
  });

  it('redacts Replicate tokens from alert messages and deduplicates 402 alerts within cooldown', async () => {
    const msg = buildReplicateOutOfCreditMessage({
      source: 'demucs',
      detail: 'Payment required for key r8_secretToken12345678',
    });
    assert.equal(msg.includes('r8_secretToken12345678'), false);
    assert.equal(msg.includes('[REDACTED]'), true);

    let callCount = 0;
    const mockFetch: typeof fetch = async () => {
      callCount += 1;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };
    const env = { TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: 'chat' };
    const t0 = 1_700_000_000_000;

    await notifyReplicateOutOfCredit({ source: 'demucs', detail: 'HTTP 402' }, env, mockFetch, t0);
    await notifyReplicateOutOfCredit(
      { source: 'demucs', detail: 'HTTP 402 again' },
      env,
      mockFetch,
      t0 + 5_000
    );
    assert.equal(callCount, 1);

    // After 10+ minutes cooldown, alerts fire again
    await notifyReplicateOutOfCredit(
      { source: 'demucs', detail: 'HTTP 402 later' },
      env,
      mockFetch,
      t0 + 11 * 60 * 1000
    );
    assert.equal(callCount, 2);
  });

  it('does not break VietQR webhook main flow even when Telegram endpoint fails', async () => {
    const telegramPayloads: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('api.telegram.org')) {
        telegramPayloads.push(String(init?.body || ''));
        throw new Error('Telegram API unreachable');
      }
      return new Response(JSON.stringify({ ok: true, already_paid: false }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const env = {
      VIETQR_WEBHOOK_SECRET: 'super-secret-webhook',
      SUPABASE_URL: 'https://demo.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_test_key',
      TELEGRAM_BOT_TOKEN: '123:bot_token',
      TELEGRAM_CHAT_ID: '999888',
    };

    const response = await processVietqrWebhookRequest(
      { authorization: 'Apikey super-secret-webhook' },
      {
        transferType: 'in',
        transferAmount: 199000,
        content: 'Thanh toan KVSAB12345 cam on',
        referenceCode: 'FT2026001',
      },
      env,
      mockFetch
    );

    assert.equal(response.status, 200);
    assert.equal(response.payload.ok, true);
    assert.equal(response.payload.confirmedCount, 1);
    assert.equal(telegramPayloads.length, 1);
    assert.match(telegramPayloads[0], /KVSAB12345/);
    assert.match(telegramPayloads[0], /199\.000đ/);

    const formatted = buildVietqrOrderConfirmedMessage({
      orderCode: 'KVSAB12345',
      amountVnd: 199000,
      provider: 'sepay',
    });
    assert.match(formatted, /SEPAY/);
  });

  it(`still returns HTTP 200 from VietQR webhook when Telegram times out after ${TELEGRAM_WEBHOOK_ALERT_TIMEOUT_MS}ms`, async () => {
    let aborted = false;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('api.telegram.org')) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            aborted = true;
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }
      return new Response(JSON.stringify({ ok: true, already_paid: false }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const env = {
      VIETQR_WEBHOOK_SECRET: 'super-secret-webhook',
      SUPABASE_URL: 'https://demo.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_test_key',
      TELEGRAM_BOT_TOKEN: '123:bot_token',
      TELEGRAM_CHAT_ID: '999888',
    };

    const startedAt = Date.now();
    const response = await processVietqrWebhookRequest(
      { authorization: 'Apikey super-secret-webhook' },
      {
        transferType: 'in',
        transferAmount: 299000,
        content: 'Thanh toan KVSZZ98765',
      },
      env,
      mockFetch
    );
    const elapsed = Date.now() - startedAt;

    assert.equal(response.status, 200);
    assert.equal(response.payload.ok, true);
    assert.equal(response.payload.confirmedCount, 1);
    assert.equal(aborted, true);
    assert.ok(
      elapsed >= Math.floor(TELEGRAM_WEBHOOK_ALERT_TIMEOUT_MS * 0.8) &&
        elapsed < TELEGRAM_WEBHOOK_ALERT_TIMEOUT_MS + 2_500,
      `Expected ~${TELEGRAM_WEBHOOK_ALERT_TIMEOUT_MS}ms timeout, got ${elapsed}ms`
    );
  });

  it('skips VietQR Telegram alert when order was already paid', async () => {
    let telegramCalled = false;
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('api.telegram.org')) {
        telegramCalled = true;
      }
      return new Response(JSON.stringify({ ok: true, already_paid: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const env = {
      VIETQR_WEBHOOK_SECRET: 'super-secret-webhook',
      SUPABASE_URL: 'https://demo.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_test_key',
      TELEGRAM_BOT_TOKEN: '123:bot_token',
      TELEGRAM_CHAT_ID: '999888',
    };

    const response = await processVietqrWebhookRequest(
      { authorization: 'Apikey super-secret-webhook' },
      {
        transferType: 'in',
        transferAmount: 199000,
        content: 'Thanh toan KVSAB12345',
      },
      env,
      mockFetch
    );

    assert.equal(response.status, 200);
    assert.equal(response.payload.alreadyPaidCount, 1);
    assert.equal(telegramCalled, false);

    // Also verify direct helper no-op without config
    await notifyVietqrOrderConfirmed(
      { orderCode: 'KVS0000001', amountVnd: 50000, provider: 'casso' },
      {}
    );
  });

  it('sends Telegram anomaly alert on INSUFFICIENT_AMOUNT and still returns HTTP 200 safely when Telegram fails', async () => {
    const telegramPayloads: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('api.telegram.org')) {
        telegramPayloads.push(String(init?.body || ''));
        throw new Error('Telegram unreachable during anomaly alert');
      }
      return new Response(
        JSON.stringify({
          ok: false,
          code: 'INSUFFICIENT_AMOUNT',
          error: 'Số tiền chuyển khoản thấp hơn giá trị đơn hàng.',
          expected_amount: 159000,
          paid_amount: 50000,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const env = {
      VIETQR_WEBHOOK_SECRET: 'super-secret-webhook',
      SUPABASE_URL: 'https://demo.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_test_key',
      TELEGRAM_BOT_TOKEN: '123:bot_token',
      TELEGRAM_CHAT_ID: '999888',
    };

    const response = await processVietqrWebhookRequest(
      { authorization: 'Apikey super-secret-webhook' },
      {
        transferType: 'in',
        transferAmount: 50000,
        content: 'Thanh toan KVSLOW1234',
        referenceCode: 'FT_UNDERPAID_1',
      },
      env,
      mockFetch
    );

    assert.equal(response.status, 200);
    assert.equal(response.payload.ok, true);
    assert.equal(response.payload.confirmedCount, 0);
    assert.equal(telegramPayloads.length, 1);
    assert.match(telegramPayloads[0], /INSUFFICIENT_AMOUNT/);
    assert.match(telegramPayloads[0], /KVSLOW1234/);
    assert.match(telegramPayloads[0], /50\.000đ/);
    assert.match(telegramPayloads[0], /159\.000đ/);

    // Ignored transaction without KVS order code MUST NOT trigger any Telegram alert
    let ignoredTelegramCalled = false;
    const ignoredRes = await processVietqrWebhookRequest(
      { authorization: 'Apikey super-secret-webhook' },
      {
        transferType: 'in',
        transferAmount: 100000,
        content: 'Chuyen tien an trua',
      },
      env,
      async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('api.telegram.org')) ignoredTelegramCalled = true;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
    );
    assert.equal(ignoredRes.status, 200);
    assert.equal(ignoredRes.payload.ignoredCount, 1);
    assert.equal(ignoredTelegramCalled, false);

    // Direct message builder redacts secrets safely & helper no-ops without config
    const formatted = buildVietqrAnomalyMessage({
      code: 'SUPABASE_RPC_ERROR',
      orderCode: 'KVSRPC9999',
      paidAmountVnd: 59000,
      provider: 'sepay',
      detail: 'HTTP 500 sb_secret_leaked12345678',
    });
    assert.equal(formatted.includes('sb_secret_leaked12345678'), false);
    assert.equal(formatted.includes('[REDACTED]'), true);
    await notifyVietqrWebhookAnomaly(
      { code: 'SUPABASE_RPC_NETWORK_ERROR', orderCode: 'KVS0000002' },
      {}
    );
  });

  it('notifyTrialPoolLowHealth formats low-health alert without exposing API keys, enforces 30-min cooldown, and fails open', async () => {
    const sentTexts: string[] = [];
    const env = {
      TELEGRAM_BOT_TOKEN: '123:bot_token',
      TELEGRAM_CHAT_ID: '999888',
    };
    const mockFetch: typeof fetch = async (_input, init) => {
      const parsed = JSON.parse(String(init?.body || '{}')) as { text?: string };
      sentTexts.push(parsed.text || '');
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const t0 = 1_700_000_000_000;
    await notifyTrialPoolLowHealth(
      { readyKeys: 1, totalKeys: 10, scope: 'gemini-3.8-flash' },
      env,
      mockFetch,
      t0
    );
    assert.equal(sentTexts.length, 1);
    assert.match(sentTexts[0], /< 20%/);
    assert.match(sentTexts[0], /1\/10 \(10%\)/);
    assert.match(sentTexts[0], /gemini-3\.8-flash/);

    // Duplicate call within 30-minute cooldown window MUST be deduplicated
    await notifyTrialPoolLowHealth(
      { readyKeys: 0, totalKeys: 10, scope: 'gemini-3.8-flash' },
      env,
      mockFetch,
      t0 + 10 * 60 * 1000
    );
    assert.equal(sentTexts.length, 1);

    // Call after 30-minute cooldown window sends again cleanly
    await notifyTrialPoolLowHealth(
      { readyKeys: 1, totalKeys: 12, scope: 'gemini-3.8-flash-tts' },
      env,
      mockFetch,
      t0 + TRIAL_POOL_LOW_HEALTH_COOLDOWN_MS + 1_000
    );
    assert.equal(sentTexts.length, 2);
    assert.match(sentTexts[1], /1\/12 \(8%\)/);
    assert.match(sentTexts[1], /gemini-3\.8-flash-tts/);

    // Message builder never leaks raw API keys even if injected into scope
    const sanitized = buildTrialPoolLowHealthMessage({
      readyKeys: 1,
      totalKeys: 10,
      scope: 'scope AIzaSySecretTrialPoolKey1234567890',
    });
    assert.equal(sanitized.includes('AIzaSySecretTrialPoolKey1234567890'), false);
    assert.equal(sanitized.includes('[REDACTED]'), true);

    // Fail-open when fetch throws or env is unconfigured
    resetTelegramAlertCooldownsForTesting();
    await notifyTrialPoolLowHealth(
      { readyKeys: 0, totalKeys: 10, scope: 'gemini-3.8-flash' },
      env,
      async () => {
        throw new Error('ECONNREFUSED');
      },
      t0 + 60_000
    );
    await notifyTrialPoolLowHealth(
      { readyKeys: 0, totalKeys: 10, scope: 'gemini-3.8-flash' },
      {}
    );
  });
});
