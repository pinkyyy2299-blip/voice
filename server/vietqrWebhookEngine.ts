/**
 * Shared Automated VietQR Payment Webhook Engine (SePay + Casso)
 * used by both Express (`server.ts`) and Vercel Serverless (`api/vietqr-webhook.ts`).
 *
 * Security invariants:
 * - Authenticates caller secret from `process.env.VIETQR_WEBHOOK_SECRET` using
 *   constant-time `crypto.timingSafeEqual` on SHA-256 digests (immune to length/timing leaks).
 * - Accepts SePay (`Authorization: Apikey <secret>`) and Casso (`secure-token: <secret>`).
 * - Extracts order code strictly via `/\bKVS[A-Z0-9]{7}\b/i` and confirms orders atomically
 *   through Supabase PostgREST RPC `system_confirm_payment_order` authenticated ONLY with
 *   `SUPABASE_SERVICE_ROLE_KEY`.
 */

import crypto from 'crypto';
import { cleanEnvString, resolveSupabasePublicEnv } from '../src/utils/supabaseEnv.ts';

export type VietqrProvider = 'sepay' | 'casso';

export interface WebhookHeaderInput {
  authorization?: string | string[] | undefined;
  'secure-token'?: string | string[] | undefined;
  [key: string]: string | string[] | undefined;
}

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

export interface VietqrWebhookResponse {
  status: number;
  payload: {
    success: boolean;
    ok: boolean;
    code?: string;
    error?: string;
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

function readHeaderValue(headers: WebhookHeaderInput, name: string): string {
  const lower = name.toLowerCase();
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

  // 1. SePay format: Authorization: Apikey <secret>
  const authHeader = readHeaderValue(headers, 'authorization');
  const sepayMatch = authHeader.match(/^Apikey\s+(.+)$/i);
  if (sepayMatch) {
    const provided = sepayMatch[1].trim();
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

  // 2. Casso format: secure-token: <secret>
  const cassoToken = readHeaderValue(headers, 'secure-token');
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

  return {
    ok: false,
    status: 401,
    code: 'UNAUTHORIZED',
    error: 'Thiếu header xác thực Webhook (Authorization: Apikey hoặc secure-token).',
  };
}

export function extractOrderCodeFromText(text: string | null | undefined): string | null {
  if (typeof text !== 'string' || !text.trim()) return null;
  const match = text.match(VIETQR_ORDER_CODE_REGEX);
  return match ? match[0].toUpperCase() : null;
}

function parsePositiveIntegerAmount(raw: unknown): number {
  const num =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string'
        ? Number(raw.replace(/[\s,]/g, ''))
        : NaN;
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.floor(num);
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

  for (const tx of matched) {
    const orderCode = tx.orderCode as string;
    const rpcUrl = `${cleanBaseUrl}/rest/v1/rpc/system_confirm_payment_order`;
    let rpcRes: Response;
    try {
      rpcRes = await fetchImpl(rpcUrl, {
        method: 'POST',
        headers: {
          apikey: serviceRoleKey,
          Authorization: `Bearer ${serviceRoleKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          p_order_code: orderCode,
          p_paid_amount: tx.amount,
          p_provider: tx.provider,
        }),
      });
    } catch {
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
      return {
        status: 502,
        payload: {
          success: false,
          ok: false,
          code: 'SUPABASE_RPC_ERROR',
          error: `Supabase RPC trả về lỗi HTTP ${rpcRes.status}.`,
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
      }
      details.push({
        orderCode,
        amount: tx.amount,
        provider: tx.provider,
        confirmed: true,
        alreadyPaid,
      });
    } else {
      details.push({
        orderCode,
        amount: tx.amount,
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
