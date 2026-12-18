/**
 * Shared Automated VietQR Payment Webhook Engine (SePay + Casso)
 * used by both Express (`server.ts`) and Vercel Serverless (`api/vietqr-webhook.ts`).
 *
 * Security invariants:
 * - Authenticates caller secret from `process.env.VIETQR_WEBHOOK_SECRET` using
 *   constant-time `crypto.timingSafeEqual` on SHA-256 digests (immune to length/timing leaks).
 * - Accepts case-insensitive headers from both Node `IncomingHttpHeaders` and Fetch `Headers`:
 *   - `Authorization: Apikey <secret>` (plus `api_key`, `api-key`, `Bearer`, optional `:`)
 *   - `secure-token`, `x-secure-token`, `x-api-key`
 * - Supports both legacy JWT (`eyJ...`) and modern opaque (`sb_secret_...`) Supabase secret keys:
 *   always sends `apikey: serviceRoleKey`, and attaches `Authorization: Bearer ${serviceRoleKey}`
 *   ONLY when the key is a JWT (never for `sb_secret_...`, preventing Supabase Gateway HTTP 400).
 * - Extracts order code strictly via `/\bKVS[A-Z0-9]{7}\b/i` and confirms orders atomically
 *   through Supabase PostgREST RPC `system_confirm_payment_order(p_order_code, p_paid_amount, p_provider)`.
 */

import crypto from 'crypto';
import { cleanEnvString, resolveSupabasePublicEnv } from '../src/utils/supabaseEnv.ts';
import {
  buildSupabaseServiceHeaders,
  isJwtLikeSupabaseKey,
  redactSupabaseSecrets,
} from './supabaseServerAuth.ts';
import {
  notifyVietqrOrderConfirmed,
  notifyVietqrWebhookAnomaly,
} from './telegramNotifier.ts';

export { buildSupabaseServiceHeaders, isJwtLikeSupabaseKey };

export type VietqrProvider = 'sepay' | 'casso';

export type WebhookHeaderMap = {
  authorization?: string | string[] | undefined;
  'secure-token'?: string | string[] | undefined;
  'x-secure-token'?: string | string[] | undefined;
  'x-api-key'?: string | string[] | undefined;
  [key: string]: string | string[] | undefined;
};

export type WebhookHeaderInput = WebhookHeaderMap | Headers;

export type WebhookSecretVerifyResult =
  | { ok: true; providerHint: VietqrProvider }
  | {
      ok: false;
      status: 401 | 501;
      code: 'WEBHOOK_NOT_CONFIGURED' | 'UNAUTHORIZED';
      error: string;
    };

export interface ParsedVietqrTransaction {
  provider: VietqrProvider;
  amount: number;
  content: string;
  orderCode: string | null;
  referenceId?: string;
}

export interface VietqrOrderConfirmationDetail {
  orderCode: string;
  amount: number;
  provider: VietqrProvider;
  confirmed: boolean;
  alreadyPaid?: boolean;
  reason?: string;
}

export interface SanitizedSupabaseErrorDetail {
  code?: string;
  message?: string;
  details?: string;
  hint?: string;
}

export interface VietqrWebhookResponse {
  status: number;
  payload: {
    success: boolean;
    ok: boolean;
    code?: string;
    error?: string;
    supabaseDetail?: SanitizedSupabaseErrorDetail;
    provider?: VietqrProvider;
    receivedTransactions?: number;
    matchedOrders?: number;
    confirmedCount?: number;
    alreadyPaidCount?: number;
    ignoredCount?: number;
    details?: VietqrOrderConfirmationDetail[];
  };
}

export const VIETQR_ORDER_CODE_REGEX = /\bKVS[A-Z0-9]{7}\b/i;
export const VIETQR_ORDER_CODE_FALLBACK_REGEX = /KVS[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{7}/i;

const AUTHORIZATION_SECRET_REGEX = /^(?:apikey|api[_-]?key|bearer)\s*:?\s+(.+)$/i;
const SUPABASE_RPC_TIMEOUT_MS = 7_000;
export const TELEGRAM_WEBHOOK_ALERT_TIMEOUT_MS = 1_500;

function isFetchHeadersLike(headers: WebhookHeaderInput): headers is Headers {
  return (
    typeof headers === 'object' &&
    headers !== null &&
    typeof (headers as Headers).get === 'function' &&
    typeof (headers as Headers).forEach === 'function'
  );
}

/**
 * Reads a header case-insensitively from either Node `IncomingHttpHeaders` or Fetch `Headers`.
 */
export function readWebhookHeaderValue(
  headers: WebhookHeaderInput | null | undefined,
  name: string
): string {
  if (!headers || typeof headers !== 'object') return '';
  const lower = name.toLowerCase();

  if (isFetchHeadersLike(headers)) {
    const direct = headers.get(lower) ?? headers.get(name);
    if (typeof direct === 'string' && direct.trim()) {
      return direct.trim();
    }
    let found = '';
    headers.forEach((value, key) => {
      if (!found && key.toLowerCase() === lower && typeof value === 'string') {
        found = value.trim();
      }
    });
    return found;
  }

  for (const [key, val] of Object.entries(headers)) {
    if (key.toLowerCase() !== lower) continue;
    if (Array.isArray(val)) return (val[0] || '').trim();
    return typeof val === 'string' ? val.trim() : '';
  }
  return '';
}

function timingSafeEqualStrings(a: string, b: string): boolean {
  if (!a || !b) return false;
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

/**
 * Builds Supabase PostgREST RPC headers compatible with both `sb_secret_...` and legacy JWT keys.
 */
export function buildSupabaseRpcHeaders(serviceRoleKey: string): Record<string, string> {
  return buildSupabaseServiceHeaders(serviceRoleKey, {
    'Content-Type': 'application/json',
  });
}

function redactSecretStrings(text: string, secrets: string[]): string {
  return redactSupabaseSecrets(text, secrets);
}

async function readSanitizedSupabaseErrorDetail(
  res: Response,
  secretsToRedact: string[]
): Promise<SanitizedSupabaseErrorDetail | undefined> {
  let rawText = '';
  try {
    rawText = await res.text();
  } catch {
    return undefined;
  }
  if (!rawText || !rawText.trim()) return undefined;

  try {
    const parsed = JSON.parse(rawText) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      const detail: SanitizedSupabaseErrorDetail = {};
      if (typeof rec.code === 'string' && rec.code.trim()) {
        detail.code = redactSecretStrings(rec.code, secretsToRedact);
      }
      if (typeof rec.message === 'string' && rec.message.trim()) {
        detail.message = redactSecretStrings(rec.message, secretsToRedact);
      }
      if (typeof rec.details === 'string' && rec.details.trim()) {
        detail.details = redactSecretStrings(rec.details, secretsToRedact);
      }
      if (typeof rec.hint === 'string' && rec.hint.trim()) {
        detail.hint = redactSecretStrings(rec.hint, secretsToRedact);
      }
      if (Object.keys(detail).length > 0) {
        return detail;
      }
    }
  } catch {
    // Non-JSON upstream error body -> fall through to sanitized plain message
  }

  return {
    message: redactSecretStrings(rawText.replace(/\s+/g, ' '), secretsToRedact),
  };
}

export function verifyVietqrWebhookSecret(
  headers: WebhookHeaderInput,
  env: Record<string, string | undefined> = process.env
): WebhookSecretVerifyResult {
  const expectedSecret = cleanEnvString(env.VIETQR_WEBHOOK_SECRET);
  if (!expectedSecret) {
    return {
      ok: false,
      status: 501,
      code: 'WEBHOOK_NOT_CONFIGURED',
      error: 'VIETQR_WEBHOOK_SECRET chưa được cấu hình trên máy chủ.',
    };
  }

  // 1. SePay / HTTP Authorization header: Apikey <secret>, api_key <secret>, api-key <secret>, Bearer <secret>
  const authHeader = readWebhookHeaderValue(headers, 'authorization');
  if (authHeader) {
    const authMatch = authHeader.match(AUTHORIZATION_SECRET_REGEX);
    if (authMatch) {
      const provided = authMatch[1].trim();
      if (timingSafeEqualStrings(provided, expectedSecret)) {
        return { ok: true, providerHint: 'sepay' };
      }
      return {
        ok: false,
        status: 401,
        code: 'UNAUTHORIZED',
        error: 'Xác thực Webhook SePay không hợp lệ.',
      };
    }
  }

  // 2. Casso & custom secret headers: secure-token, x-secure-token, x-api-key
  const cassoToken =
    readWebhookHeaderValue(headers, 'secure-token') ||
    readWebhookHeaderValue(headers, 'x-secure-token');
  if (cassoToken) {
    if (timingSafeEqualStrings(cassoToken, expectedSecret)) {
      return { ok: true, providerHint: 'casso' };
    }
    return {
      ok: false,
      status: 401,
      code: 'UNAUTHORIZED',
      error: 'Xác thực Webhook Casso không hợp lệ.',
    };
  }

  const xApiKey = readWebhookHeaderValue(headers, 'x-api-key');
  if (xApiKey) {
    if (timingSafeEqualStrings(xApiKey, expectedSecret)) {
      return { ok: true, providerHint: 'sepay' };
    }
    return {
      ok: false,
      status: 401,
      code: 'UNAUTHORIZED',
      error: 'Xác thực Webhook không hợp lệ (x-api-key).',
    };
  }

  return {
    ok: false,
    status: 401,
    code: 'UNAUTHORIZED',
    error: 'Thiếu header xác thực Webhook (Authorization: Apikey, secure-token hoặc x-api-key).',
  };
}

export function extractOrderCodeFromText(text: string | null | undefined): string | null {
  if (typeof text !== 'string' || !text.trim()) return null;
  const match = text.match(VIETQR_ORDER_CODE_REGEX);
  if (match) return match[0].toUpperCase();
  const gluedMatch = text.match(VIETQR_ORDER_CODE_FALLBACK_REGEX);
  return gluedMatch ? gluedMatch[0].toUpperCase() : null;
}

function parsePositiveIntegerAmount(raw: unknown): number {
  const num =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string'
        ? Number(raw.replace(/[\s,]/g, ''))
        : NaN;
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.round(num);
}

/**
 * Parses both SePay single-object payloads (`{ transferType: 'in', transferAmount, content }`)
 * and Casso batch payloads (`{ data: [{ amount, description }] }`).
 * Outgoing transfers (`transferType !== 'in'` or non-positive amounts) are safely ignored.
 */
export function extractVietqrTransactions(
  body: unknown,
  providerHint: VietqrProvider = 'sepay'
): ParsedVietqrTransaction[] {
  if (!body || typeof body !== 'object') return [];
  const obj = body as Record<string, unknown>;

  // Casso format: { error?: 0, data: [{ id?, amount, description, ... }] }
  if (Array.isArray(obj.data)) {
    const results: ParsedVietqrTransaction[] = [];
    for (const item of obj.data) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      if (rec.transferType !== undefined && rec.transferType !== null) {
        const itemTransferType = String(rec.transferType).trim().toLowerCase();
        if (itemTransferType && itemTransferType !== 'in') {
          continue;
        }
      }
      const amount = parsePositiveIntegerAmount(rec.amount ?? rec.transferAmount);
      if (amount <= 0) continue;
      const content =
        typeof rec.description === 'string'
          ? rec.description
          : typeof rec.content === 'string'
            ? rec.content
            : '';
      results.push({
        provider: 'casso',
        amount,
        content,
        orderCode: extractOrderCodeFromText(content),
        referenceId:
          typeof rec.tid === 'string'
            ? rec.tid
            : rec.id !== undefined && rec.id !== null
              ? String(rec.id)
              : undefined,
      });
    }
    return results;
  }

  // SePay format: { transferType: 'in', transferAmount, content, ... }
  const transferType =
    typeof obj.transferType === 'string' ? obj.transferType.trim().toLowerCase() : '';
  if (transferType && transferType !== 'in') {
    // Ignore outgoing transfers
    return [];
  }

  const amount = parsePositiveIntegerAmount(obj.transferAmount ?? obj.amount);
  if (amount <= 0) return [];

  const content =
    typeof obj.content === 'string'
      ? obj.content
      : typeof obj.description === 'string'
        ? obj.description
        : '';

  return [
    {
      provider: transferType === 'in' || obj.transferAmount !== undefined ? 'sepay' : providerHint,
      amount,
      content,
      orderCode: extractOrderCodeFromText(content),
      referenceId:
        typeof obj.referenceCode === 'string'
          ? obj.referenceCode
          : obj.id !== undefined && obj.id !== null
            ? String(obj.id)
            : undefined,
    },
  ];
}

export async function processVietqrWebhookRequest(
  headers: WebhookHeaderInput,
  body: unknown,
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<VietqrWebhookResponse> {
  const auth = verifyVietqrWebhookSecret(headers, env);
  if (auth.ok === false) {
    return {
      status: auth.status,
      payload: {
        success: false,
        ok: false,
        code: auth.code,
        error: auth.error,
      },
    };
  }

  const { supabaseUrl } = resolveSupabasePublicEnv(env as Record<string, unknown>);
  const serviceRoleKey = cleanEnvString(env.SUPABASE_SERVICE_ROLE_KEY);
  const webhookSecret = cleanEnvString(env.VIETQR_WEBHOOK_SECRET);
  const cleanBaseUrl = cleanEnvString(supabaseUrl).replace(/\/+$/, '');

  if (!cleanBaseUrl || !serviceRoleKey) {
    return {
      status: 501,
      payload: {
        success: false,
        ok: false,
        code: 'SUPABASE_SERVICE_ROLE_NOT_CONFIGURED',
        error: 'Máy chủ chưa cấu hình SUPABASE_URL hoặc SUPABASE_SERVICE_ROLE_KEY.',
      },
    };
  }

  const transactions = extractVietqrTransactions(body, auth.providerHint);
  const matched = transactions.filter((tx) => Boolean(tx.orderCode));
  const ignoredCount = transactions.length - matched.length;

  const details: VietqrOrderConfirmationDetail[] = [];
  let confirmedCount = 0;
  let alreadyPaidCount = 0;
  const rpcHeaders = buildSupabaseRpcHeaders(serviceRoleKey);
  const pendingTelegramAlerts: Array<Promise<void>> = [];

  for (const tx of matched) {
    const orderCode = tx.orderCode as string;
    const rpcUrl = `${cleanBaseUrl}/rest/v1/rpc/system_confirm_payment_order`;
    let rpcRes: Response;
    try {
      const rpcController = new AbortController();
      const rpcTimer = setTimeout(() => rpcController.abort(), SUPABASE_RPC_TIMEOUT_MS);
      try {
        rpcRes = await fetchImpl(rpcUrl, {
          method: 'POST',
          headers: rpcHeaders,
          body: JSON.stringify({
            p_order_code: orderCode,
            p_paid_amount: Math.round(tx.amount),
            p_provider: tx.provider,
            p_gateway_tx_id:
              tx.referenceId && tx.referenceId.trim()
                ? `${tx.provider}:${tx.referenceId.trim()}`
                : null,
          }),
          signal: rpcController.signal,
        });
      } finally {
        clearTimeout(rpcTimer);
      }
    } catch {
      await notifyVietqrWebhookAnomaly(
        {
          code: 'SUPABASE_RPC_NETWORK_ERROR',
          orderCode,
          paidAmountVnd: Math.round(tx.amount),
          provider: tx.provider,
          referenceId: tx.referenceId,
          detail: 'Không thể kết nối Supabase để xác nhận đơn thanh toán.',
        },
        env,
        fetchImpl,
        TELEGRAM_WEBHOOK_ALERT_TIMEOUT_MS
      );
      if (pendingTelegramAlerts.length > 0) {
        await Promise.allSettled(pendingTelegramAlerts);
      }
      return {
        status: 502,
        payload: {
          success: false,
          ok: false,
          code: 'SUPABASE_RPC_NETWORK_ERROR',
          error: 'Không thể kết nối Supabase để xác nhận đơn thanh toán.',
        },
      };
    }

    if (!rpcRes.ok) {
      const supabaseDetail = await readSanitizedSupabaseErrorDetail(rpcRes, [
        serviceRoleKey,
        webhookSecret,
      ]);
      await notifyVietqrWebhookAnomaly(
        {
          code: 'SUPABASE_RPC_ERROR',
          orderCode,
          paidAmountVnd: Math.round(tx.amount),
          provider: tx.provider,
          referenceId: tx.referenceId,
          detail: `Supabase RPC HTTP ${rpcRes.status}${supabaseDetail?.message ? ` — ${supabaseDetail.message}` : ''}`,
        },
        env,
        fetchImpl,
        TELEGRAM_WEBHOOK_ALERT_TIMEOUT_MS
      );
      if (pendingTelegramAlerts.length > 0) {
        await Promise.allSettled(pendingTelegramAlerts);
      }
      return {
        status: 502,
        payload: {
          success: false,
          ok: false,
          code: 'SUPABASE_RPC_ERROR',
          error: `Supabase RPC trả về lỗi HTTP ${rpcRes.status}.`,
          ...(supabaseDetail ? { supabaseDetail } : {}),
        },
      };
    }

    let rpcPayload: Record<string, unknown> = {};
    try {
      const parsed = (await rpcRes.json()) as unknown;
      if (parsed && typeof parsed === 'object') {
        rpcPayload = parsed as Record<string, unknown>;
      }
    } catch {
      rpcPayload = {};
    }

    const ok = rpcPayload.ok === true;
    const alreadyPaid = rpcPayload.already_paid === true;
    if (ok) {
      if (alreadyPaid) {
        alreadyPaidCount++;
      } else {
        confirmedCount++;
        pendingTelegramAlerts.push(
          notifyVietqrOrderConfirmed(
            {
              orderCode,
              amountVnd: Math.round(tx.amount),
              provider: tx.provider,
              referenceId: tx.referenceId,
            },
            env,
            fetchImpl,
            TELEGRAM_WEBHOOK_ALERT_TIMEOUT_MS
          ).catch(() => {
            console.warn('[VIETQR] Telegram confirmation alert failed', { orderCode });
          })
        );
      }
      details.push({
        orderCode,
        amount: Math.round(tx.amount),
        provider: tx.provider,
        confirmed: true,
        alreadyPaid,
      });
    } else {
      if (rpcPayload.code === 'INSUFFICIENT_AMOUNT') {
        const expectedAmount =
          typeof rpcPayload.expected_amount === 'number' && Number.isFinite(rpcPayload.expected_amount)
            ? Math.round(rpcPayload.expected_amount)
            : undefined;
        await notifyVietqrWebhookAnomaly(
          {
            code: 'INSUFFICIENT_AMOUNT',
            orderCode,
            paidAmountVnd: Math.round(tx.amount),
            expectedAmountVnd: expectedAmount,
            provider: tx.provider,
            referenceId: tx.referenceId,
            detail:
              typeof rpcPayload.error === 'string'
                ? rpcPayload.error
                : 'Số tiền chuyển khoản thấp hơn giá trị đơn hàng.',
          },
          env,
          fetchImpl,
          TELEGRAM_WEBHOOK_ALERT_TIMEOUT_MS
        );
      }
      details.push({
        orderCode,
        amount: Math.round(tx.amount),
        provider: tx.provider,
        confirmed: false,
        reason:
          typeof rpcPayload.error === 'string'
            ? rpcPayload.error
            : typeof rpcPayload.code === 'string'
              ? rpcPayload.code
              : 'ORDER_CONFIRM_REJECTED',
      });
    }
  }

  if (pendingTelegramAlerts.length > 0) {
    await Promise.allSettled(pendingTelegramAlerts);
  }

  return {
    status: 200,
    payload: {
      success: true,
      ok: true,
      provider: matched[0]?.provider ?? transactions[0]?.provider ?? auth.providerHint,
      receivedTransactions: transactions.length,
      matchedOrders: matched.length,
      confirmedCount,
      alreadyPaidCount,
      ignoredCount,
      details,
    },
  };
}
