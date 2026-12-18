/**
 * Fire-and-forget Admin Telegram Alert helper.
 *
 * Security & Reliability invariants:
 * - Reads `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` strictly from server `env`.
 *   Never exposes credentials to clients or error messages.
 * - Strictly targets `https://api.telegram.org`.
 * - Enforces a hard 3,000 ms timeout (`AbortController`).
 * - NEVER throws and NEVER blocks or fails the primary HTTP workflow (webhook / Demucs).
 */

export const TELEGRAM_ALERT_TIMEOUT_MS = 2_500;
const REPLICATE_402_ALERT_COOLDOWN_MS = 10 * 60 * 1000; // 10 min dedupe window
export const TRIAL_POOL_LOW_HEALTH_COOLDOWN_MS = 30 * 60 * 1000; // 30 min dedupe window

let lastReplicate402AlertAtMs = 0;
let lastTrialPoolLowHealthAlertAtMs = 0;

export function resetTelegramAlertCooldownsForTesting(): void {
  lastReplicate402AlertAtMs = 0;
  lastTrialPoolLowHealthAlertAtMs = 0;
}

export interface TelegramSendResult {
  sent: boolean;
  skipped?: boolean;
  status?: number;
  error?: string;
}

export interface VietqrOrderTelegramPayload {
  orderCode: string;
  amountVnd: number;
  provider: string;
  referenceId?: string;
}

export interface ReplicateOutOfCreditTelegramPayload {
  source: 'demucs' | 'usage';
  detail?: string;
}

export interface VietqrAnomalyTelegramPayload {
  code: 'INSUFFICIENT_AMOUNT' | 'SUPABASE_RPC_ERROR' | 'SUPABASE_RPC_NETWORK_ERROR' | string;
  orderCode: string;
  paidAmountVnd?: number;
  expectedAmountVnd?: number;
  provider?: string;
  referenceId?: string;
  detail?: string;
}

export interface TrialPoolLowHealthTelegramPayload {
  readyKeys: number;
  totalKeys: number;
  scope: string;
}

function cleanSecret(raw: string | undefined): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/^["']|["']$/g, '');
}

export function isTelegramConfigured(
  env: Record<string, string | undefined> = process.env
): boolean {
  return Boolean(cleanSecret(env.TELEGRAM_BOT_TOKEN) && cleanSecret(env.TELEGRAM_CHAT_ID));
}

function formatVndInteger(amount: number): string {
  const safe = Number.isFinite(amount) ? Math.max(0, Math.round(amount)) : 0;
  return `${safe.toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.')}đ`;
}

function sanitizeTelegramText(text: string): string {
  return text
    .replace(/\br8_[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    .replace(/\bsb_secret_[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .slice(0, 1500);
}

/**
 * Sends a plain-text Telegram message with a strict 3-second timeout.
 * Always resolves safely — never rejects or throws.
 */
export async function sendTelegramAlert(
  text: string,
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = TELEGRAM_ALERT_TIMEOUT_MS
): Promise<TelegramSendResult> {
  const token = cleanSecret(env.TELEGRAM_BOT_TOKEN);
  const chatId = cleanSecret(env.TELEGRAM_CHAT_ID);
  if (!token || !chatId) {
    return { sent: false, skipped: true };
  }

  const safeText = sanitizeTelegramText(text || '').trim();
  if (!safeText) {
    return { sent: false, skipped: true };
  }

  const safeTimeout =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.min(timeoutMs, 10_000)
      : TELEGRAM_ALERT_TIMEOUT_MS;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), safeTimeout);

  try {
    const endpoint = `https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`;
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        chat_id: chatId,
        text: safeText,
        disable_web_page_preview: true,
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      return {
        sent: false,
        status: res.status,
        error: `Telegram API HTTP ${res.status}`,
      };
    }

    return { sent: true, status: res.status };
  } catch (err) {
    const isAbort =
      (err instanceof Error && err.name === 'AbortError') ||
      (typeof DOMException !== 'undefined' &&
        err instanceof DOMException &&
        err.name === 'AbortError');
    return {
      sent: false,
      error: isAbort ? 'Telegram alert timeout' : err instanceof Error ? err.message : 'Network error',
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Dispatches a Telegram alert in the background without blocking or rejecting the caller.
 */
export function fireAndForgetTelegramAlert(
  text: string,
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch
): void {
  if (!isTelegramConfigured(env)) return;
  try {
    void sendTelegramAlert(text, env, fetchImpl, TELEGRAM_ALERT_TIMEOUT_MS).catch(() => {
      // Never propagate background notification errors
    });
  } catch {
    // Ignore synchronous dispatch failures
  }
}

export function buildVietqrOrderConfirmedMessage(payload: VietqrOrderTelegramPayload): string {
  const providerLabel = payload.provider ? payload.provider.toUpperCase() : 'VIETQR';
  const lines = [
    '[Khmer Studio] Đơn VietQR đã thanh toán thành công',
    `• Mã đơn: ${payload.orderCode}`,
    `• Số tiền: ${formatVndInteger(payload.amountVnd)}`,
    `• Cổng webhook: ${providerLabel}`,
  ];
  if (payload.referenceId && payload.referenceId.trim()) {
    lines.push(`• Mã tham chiếu: ${payload.referenceId.trim().slice(0, 64)}`);
  }
  return lines.join('\n');
}

export async function notifyVietqrOrderConfirmed(
  payload: VietqrOrderTelegramPayload,
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = TELEGRAM_ALERT_TIMEOUT_MS
): Promise<void> {
  if (!isTelegramConfigured(env)) return;
  try {
    const message = buildVietqrOrderConfirmedMessage(payload);
    await sendTelegramAlert(message, env, fetchImpl, timeoutMs);
  } catch {
    // Never propagate Telegram notification errors into webhook processing
  }
}

export function buildReplicateOutOfCreditMessage(
  payload: ReplicateOutOfCreditTelegramPayload
): string {
  const sourceLabel = payload.source === 'usage' ? 'Admin Usage API' : 'Demucs AI Vocal Removal';
  const lines = [
    '[CẢNH BÁO] Replicate báo lỗi HTTP 402 (Hết credit)',
    `• Nguồn: ${sourceLabel}`,
    '• Hành động: Nạp thêm credit tại https://replicate.com/account/billing để tránh gián đoạn tách giọng AI.',
  ];
  if (payload.detail && payload.detail.trim()) {
    lines.push(`• Chi tiết: ${sanitizeTelegramText(payload.detail).slice(0, 220)}`);
  }
  return lines.join('\n');
}

export async function notifyReplicateOutOfCredit(
  payload: ReplicateOutOfCreditTelegramPayload,
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
  nowMs: number = Date.now(),
  timeoutMs: number = TELEGRAM_ALERT_TIMEOUT_MS
): Promise<void> {
  if (!isTelegramConfigured(env)) return;
  if (
    lastReplicate402AlertAtMs > 0 &&
    nowMs - lastReplicate402AlertAtMs < REPLICATE_402_ALERT_COOLDOWN_MS
  ) {
    return;
  }
  lastReplicate402AlertAtMs = nowMs;
  try {
    const message = buildReplicateOutOfCreditMessage(payload);
    await sendTelegramAlert(message, env, fetchImpl, timeoutMs);
  } catch {
    // Never propagate Telegram notification errors into Demucs / usage routes
  }
}

export function buildVietqrAnomalyMessage(payload: VietqrAnomalyTelegramPayload): string {
  const providerLabel = payload.provider ? payload.provider.toUpperCase() : 'VIETQR';
  const headline =
    payload.code === 'INSUFFICIENT_AMOUNT'
      ? '[CẢNH BÁO VietQR] Khách chuyển khoản THIẾU TIỀN so với giá gói'
      : payload.code === 'SUPABASE_RPC_NETWORK_ERROR'
        ? '[CẢNH BÁO VietQR] Lỗi mạng khi gọi Supabase RPC xác nhận đơn'
        : '[CẢNH BÁO VietQR] Lỗi hệ thống khi xác nhận đơn thanh toán';

  const lines = [
    headline,
    `• Sự cố: ${sanitizeTelegramText(payload.code || 'UNKNOWN').slice(0, 64)}`,
    `• Mã đơn: ${sanitizeTelegramText(payload.orderCode || 'N/A').slice(0, 32)}`,
    `• Cổng webhook: ${providerLabel}`,
  ];
  if (typeof payload.paidAmountVnd === 'number' && Number.isFinite(payload.paidAmountVnd)) {
    lines.push(`• Số tiền đã nhận: ${formatVndInteger(payload.paidAmountVnd)}`);
  }
  if (typeof payload.expectedAmountVnd === 'number' && Number.isFinite(payload.expectedAmountVnd)) {
    lines.push(`• Giá trị đơn hàng: ${formatVndInteger(payload.expectedAmountVnd)}`);
  }
  if (payload.referenceId && payload.referenceId.trim()) {
    lines.push(`• Mã tham chiếu: ${sanitizeTelegramText(payload.referenceId.trim()).slice(0, 64)}`);
  }
  if (payload.detail && payload.detail.trim()) {
    lines.push(`• Chi tiết: ${sanitizeTelegramText(payload.detail.trim()).slice(0, 220)}`);
  }
  return lines.join('\n');
}

export async function notifyVietqrWebhookAnomaly(
  payload: VietqrAnomalyTelegramPayload,
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = TELEGRAM_ALERT_TIMEOUT_MS
): Promise<void> {
  if (!isTelegramConfigured(env)) return;
  try {
    const message = buildVietqrAnomalyMessage(payload);
    await sendTelegramAlert(message, env, fetchImpl, timeoutMs);
  } catch {
    // Never propagate Telegram notification errors into webhook processing
  }
}

export function buildTrialPoolLowHealthMessage(
  payload: TrialPoolLowHealthTelegramPayload
): string {
  const safeTotal = Number.isFinite(payload.totalKeys) ? Math.max(0, Math.round(payload.totalKeys)) : 0;
  const safeReady = Number.isFinite(payload.readyKeys)
    ? Math.max(0, Math.min(safeTotal || Math.round(payload.readyKeys), Math.round(payload.readyKeys)))
    : 0;
  const healthPct = safeTotal > 0 ? Math.round((safeReady / safeTotal) * 100) : 0;
  const safeScope = sanitizeTelegramText(payload.scope || 'unknown').slice(0, 64);
  return [
    '[CẢNH BÁO] Kho API dùng thử sắp cạn (< 20% Key sẵn sàng)',
    `• Model / Phạm vi: ${safeScope}`,
    `• Key sẵn sàng: ${safeReady}/${safeTotal} (${healthPct}%)`,
    '• Hành động: Mở Admin Dashboard → Kho API dùng thử để kiểm tra, bổ sung Key hoặc bấm "Reset Cooldown Kho".',
  ].join('\n');
}

export async function notifyTrialPoolLowHealth(
  payload: TrialPoolLowHealthTelegramPayload,
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
  nowMs: number = Date.now(),
  timeoutMs: number = TELEGRAM_ALERT_TIMEOUT_MS
): Promise<void> {
  if (!isTelegramConfigured(env)) return;
  if (
    lastTrialPoolLowHealthAlertAtMs > 0 &&
    nowMs - lastTrialPoolLowHealthAlertAtMs < TRIAL_POOL_LOW_HEALTH_COOLDOWN_MS
  ) {
    return;
  }
  lastTrialPoolLowHealthAlertAtMs = nowMs;
  try {
    const message = buildTrialPoolLowHealthMessage(payload);
    await sendTelegramAlert(message, env, fetchImpl, timeoutMs);
  } catch {
    // Never propagate Telegram notification errors into API key pool execution
  }
}
