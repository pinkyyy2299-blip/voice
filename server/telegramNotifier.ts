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

let lastReplicate402AlertAtMs = 0;

export function resetTelegramAlertCooldownsForTesting(): void {
  lastReplicate402AlertAtMs = 0;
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
