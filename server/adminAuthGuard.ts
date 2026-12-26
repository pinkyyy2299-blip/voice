/**
 * Shared server-side Admin & Active-User authentication and authorization guard
 * for both Express (`server.ts`) and Vercel Serverless (`api/*.ts`).
 *
 * Security invariants:
 * - When Supabase is configured on the server: strictly verifies the caller's
 *   `Authorization: Bearer <token>` against Supabase Auth (`/auth/v1/user`)
 *   and confirms `public.profiles` role/status/expiration in PostgREST.
 * - Uses shared `buildSupabaseServiceHeaders` (`sb_secret_...` never sent in
 *   `Authorization: Bearer`), and falls back once to the verified user's own
 *   session JWT (`apikey: anonKey`, `Authorization: Bearer <accessToken>`) if
 *   the service-role query returns `!res.ok`.
 * - Admin guard requires BOTH `role === 'admin'` AND `status === 'active'`.
 * - Active-user guard rejects `status === 'locked'` for ALL accounts (including
 *   locked admins); only active admins are exempt from `expires_at` and rate limits.
 * - Local Demo Mode (`x-local-admin-demo` / `x-local-demo-user`) is STRICTLY
 *   disabled whenever `NODE_ENV === 'production'` OR `VERCEL` is set (returns `503`).
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import {
  cleanEnvString,
  resolveSupabasePublicEnv,
  validateSupabaseConfig,
} from '../src/utils/supabaseEnv.ts';
import {
  buildSupabaseServiceHeaders,
  isJwtLikeSupabaseKey,
  redactSupabaseSecrets,
} from './supabaseServerAuth.ts';

export { buildSupabaseServiceHeaders, isJwtLikeSupabaseKey };

export interface AdminAuthSuccess {
  ok: true;
  userId: string;
  email: string;
  mode: 'supabase' | 'local';
}

export interface AdminAuthFailure {
  ok: false;
  status: 401 | 403 | 500 | 502 | 503;
  error: string;
  upstreamStatus?: number;
  upstreamDetail?: string;
}

export type AdminAuthResult = AdminAuthSuccess | AdminAuthFailure;

export type HeaderLookupInput =
  | Headers
  | {
      authorization?: string | string[] | undefined;
      'x-local-admin-demo'?: string | string[] | undefined;
      'x-local-demo-user'?: string | string[] | undefined;
      'x-session-token'?: string | string[] | undefined;
      [key: string]: string | string[] | undefined;
    };

/**
 * Returns true when running in Production or on Vercel (`NODE_ENV === 'production'` or `VERCEL` set).
 * Local Demo Mode bypass headers MUST NEVER be accepted when this returns true.
 */
export function isProductionRuntime(
  env: Record<string, string | undefined> = process.env
): boolean {
  const nodeEnv = cleanEnvString(env.NODE_ENV).toLowerCase();
  const vercelFlag = cleanEnvString(env.VERCEL);
  return nodeEnv === 'production' || vercelFlag.length > 0;
}

function readHeaderValue(headers: HeaderLookupInput, name: string): string {
  if (!headers) return '';
  if (typeof (headers as Headers).get === 'function') {
    const val = (headers as Headers).get(name);
    return typeof val === 'string' ? val.trim() : '';
  }
  const lower = name.toLowerCase();
  for (const [key, val] of Object.entries(headers)) {
    if (key.toLowerCase() !== lower) continue;
    if (Array.isArray(val)) return (val[0] || '').trim();
    return typeof val === 'string' ? val.trim() : '';
  }
  return '';
}

/**
 * Builds PostgREST headers for querying `public.profiles`.
 * - When `SUPABASE_SERVICE_ROLE_KEY` is configured: delegates to `buildSupabaseServiceHeaders`
 *   (always sets `apikey`, attaches `Authorization: Bearer` ONLY for legacy `eyJ...` JWTs).
 * - Otherwise falls back to `apikey: anonKey` + caller's verified session JWT.
 */
export function buildSupabaseProfileRestHeaders(
  serviceRoleKey: string,
  anonKey: string,
  userAccessToken: string
): Record<string, string> {
  const cleanServiceKey = serviceRoleKey.trim();
  if (cleanServiceKey) {
    return buildSupabaseServiceHeaders(cleanServiceKey);
  }
  return buildUserSessionProfileHeaders(anonKey, userAccessToken);
}

function buildUserSessionProfileHeaders(
  anonKey: string,
  userAccessToken: string
): Record<string, string> {
  return {
    apikey: anonKey,
    Authorization: `Bearer ${userAccessToken}`,
    Accept: 'application/json',
  };
}

function extractBearerToken(headers: HeaderLookupInput): string {
  const auth = readHeaderValue(headers, 'authorization');
  const match = auth.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

async function fetchJsonWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = 10_000,
  fetchImpl: typeof fetch = fetch
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function readSanitizedUpstreamError(
  res: Response,
  secrets: string[]
): Promise<string | undefined> {
  try {
    const raw = await res.text();
    if (!raw || !raw.trim()) return undefined;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const msg =
        (typeof parsed?.message === 'string' && parsed.message) ||
        (typeof parsed?.error === 'string' && parsed.error) ||
        (typeof parsed?.hint === 'string' && parsed.hint) ||
        raw;
      return redactSupabaseSecrets(msg.replace(/\s+/g, ' '), secrets);
    } catch {
      return redactSupabaseSecrets(raw.replace(/\s+/g, ' '), secrets);
    }
  } catch {
    return undefined;
  }
}

/**
 * Fetches a user's profile row from PostgREST.
 * Uses `SUPABASE_SERVICE_ROLE_KEY` first (when configured), and automatically falls back
 * ONCE to the caller's verified session JWT (`apikey: anonKey`, `Authorization: Bearer ${accessToken}`)
 * if the service-role query returns `!res.ok`.
 */
async function fetchProfileWithFallback(params: {
  profileUrl: string;
  serviceRoleKey: string;
  anonKey: string;
  accessToken: string;
  fetchImpl?: typeof fetch;
}): Promise<Response> {
  const { profileUrl, serviceRoleKey, anonKey, accessToken, fetchImpl = fetch } = params;
  const cleanServiceKey = serviceRoleKey.trim();

  if (cleanServiceKey) {
    const primaryRes = await fetchJsonWithTimeout(
      profileUrl,
      {
        method: 'GET',
        headers: buildSupabaseServiceHeaders(cleanServiceKey),
      },
      10_000,
      fetchImpl
    );
    if (primaryRes.ok) {
      return primaryRes;
    }

    console.warn('[AUTH] Service role profile query failed, fell back to user JWT', {
      status: primaryRes.status,
    });

    // Automatic single fallback to verified caller session JWT (permitted by RLS "Users read own profile")
    try {
      const fallbackRes = await fetchJsonWithTimeout(
        profileUrl,
        {
          method: 'GET',
          headers: buildUserSessionProfileHeaders(anonKey, accessToken),
        },
        10_000,
        fetchImpl
      );
      return fallbackRes;
    } catch {
      return primaryRes;
    }
  }

  return fetchJsonWithTimeout(
    profileUrl,
    {
      method: 'GET',
      headers: buildUserSessionProfileHeaders(anonKey, accessToken),
    },
    10_000,
    fetchImpl
  );
}

export async function verifyAdminRequest(
  headers: HeaderLookupInput,
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<AdminAuthResult> {
  const { supabaseUrl, supabaseAnonKey } = resolveSupabasePublicEnv(
    env as Record<string, unknown>
  );
  const supaConfig = validateSupabaseConfig(supabaseUrl, supabaseAnonKey);

  // Local Demo Mode — strictly blocked on Production / Vercel
  if (!supaConfig.valid) {
    if (isProductionRuntime(env)) {
      return {
        ok: false,
        status: 503,
        error: 'Hệ thống xác thực Supabase chưa được cấu hình trên môi trường Production.',
      };
    }

    const localDemoFlag = readHeaderValue(headers, 'x-local-admin-demo');
    if (localDemoFlag === '1') {
      return {
        ok: true,
        userId: 'local-admin-demo',
        email: 'admin@local.demo',
        mode: 'local',
      };
    }
    return {
      ok: false,
      status: 401,
      error: 'Yêu cầu đăng nhập tài khoản Quản trị viên hợp lệ.',
    };
  }

  const accessToken = extractBearerToken(headers);
  if (!accessToken) {
    return {
      ok: false,
      status: 401,
      error: 'Thiếu token xác thực Quản trị viên (Authorization: Bearer).',
    };
  }

  const baseUrl = supaConfig.url.replace(/\/+$/, '');

  // Step 1: Verify JWT authenticity via Supabase Auth `/auth/v1/user`
  let userId = '';
  let email = '';
  try {
    const userRes = await fetchJsonWithTimeout(
      `${baseUrl}/auth/v1/user`,
      {
        method: 'GET',
        headers: {
          apikey: supaConfig.anonKey,
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/json',
        },
      },
      10_000,
      fetchImpl
    );
    if (!userRes.ok) {
      return {
        ok: false,
        status: 401,
        error: 'Phiên đăng nhập không hợp lệ hoặc đã hết hạn.',
      };
    }
    const userData = (await userRes.json()) as { id?: unknown; email?: unknown };
    userId = typeof userData?.id === 'string' ? userData.id.trim() : '';
    email = typeof userData?.email === 'string' ? userData.email.trim() : '';
    if (!userId) {
      return {
        ok: false,
        status: 401,
        error: 'Không xác minh được danh tính tài khoản.',
      };
    }
  } catch {
    return {
      ok: false,
      status: 500,
      error: 'Không thể kết nối máy chủ xác thực Supabase.',
    };
  }

  // Step 2: Check `profiles.role === 'admin'` AND `profiles.status === 'active'`
  const serviceRoleKey = cleanEnvString(env.SUPABASE_SERVICE_ROLE_KEY);

  try {
    const profileUrl = `${baseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}&select=role,status`;
    const profileRes = await fetchProfileWithFallback({
      profileUrl,
      serviceRoleKey,
      anonKey: supaConfig.anonKey,
      accessToken,
      fetchImpl,
    });

    if (!profileRes.ok) {
      const upstreamDetail = await readSanitizedUpstreamError(profileRes, [
        serviceRoleKey,
        supaConfig.anonKey,
        accessToken,
      ]);
      const mappedStatus: 403 | 502 =
        profileRes.status === 401 || profileRes.status === 403 ? 403 : 502;
      return {
        ok: false,
        status: mappedStatus,
        upstreamStatus: profileRes.status,
        ...(upstreamDetail ? { upstreamDetail } : {}),
        error: `Không thể xác minh quyền Quản trị viên từ Supabase (HTTP ${profileRes.status}).`,
      };
    }

    const rows = (await profileRes.json()) as
      | Array<{ role?: unknown; status?: unknown }>
      | { role?: unknown; status?: unknown };
    const row = Array.isArray(rows) ? rows[0] : rows;
    if (!row || typeof row !== 'object') {
      return {
        ok: false,
        status: 403,
        error: 'Không tìm thấy hồ sơ Quản trị viên hợp lệ.',
      };
    }

    const role = typeof row.role === 'string' ? row.role.trim().toLowerCase() : '';
    const status = typeof row.status === 'string' ? row.status.trim().toLowerCase() : '';

    if (role !== 'admin') {
      return {
        ok: false,
        status: 403,
        error: 'Chỉ tài khoản Quản trị viên (Admin) mới có quyền truy cập chức năng này.',
      };
    }
    if (status !== 'active') {
      return {
        ok: false,
        status: 403,
        error: 'Tài khoản Quản trị viên đang bị tạm khóa hoặc chưa kích hoạt.',
      };
    }

    return {
      ok: true,
      userId,
      email,
      mode: 'supabase',
    };
  } catch {
    return {
      ok: false,
      status: 500,
      error: 'Không thể kiểm tra quyền Quản trị viên trên Supabase.',
    };
  }
}

export const VOCAL_REMOVAL_RATE_LIMIT_MAX = 8;
export const VOCAL_REMOVAL_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;

export interface ActiveUserAuthSuccess {
  ok: true;
  userId: string;
  email: string;
  role: 'admin' | 'user';
  plan?: 'free' | 'pro' | 'agency';
  isExpired?: boolean;
  mode: 'supabase' | 'local';
}

export interface ActiveUserAuthFailure {
  ok: false;
  status: 401 | 403 | 429 | 500 | 502 | 503;
  code:
    | 'UNAUTHORIZED'
    | 'SESSION_REPLACED'
    | 'ACCOUNT_LOCKED'
    | 'EMAIL_NOT_CONFIRMED'
    | 'PLAN_EXPIRED'
    | 'FORBIDDEN'
    | 'RATE_LIMITED'
    | 'AUTH_UPSTREAM_ERROR'
    | 'AUTH_NOT_CONFIGURED';
  error: string;
  retryAfterSec?: number;
  upstreamStatus?: number;
}

export type ActiveUserAuthResult = ActiveUserAuthSuccess | ActiveUserAuthFailure;

export interface VerifyActiveUserOptions {
  nowMs?: number;
  enforceRateLimit?: boolean;
  requireSessionToken?: boolean;
  /**
   * When true (used exclusively by `test-key`), skips `PLAN_EXPIRED` rejection
   * while STILL strictly enforcing `401` authentication and `403 ACCOUNT_LOCKED`.
   */
  allowExpired?: boolean;
}

const vocalRemovalRequestLog = new Map<string, number[]>();

export function resetVocalRemovalRateLimitForTesting(): void {
  vocalRemovalRequestLog.clear();
}

function pruneStaleRateLimitBuckets(nowMs: number): void {
  if (vocalRemovalRequestLog.size < 2000) return;
  const cutoff = nowMs - VOCAL_REMOVAL_RATE_LIMIT_WINDOW_MS;
  for (const [key, timestamps] of vocalRemovalRequestLog.entries()) {
    const active = timestamps.filter((ts) => ts > cutoff);
    if (active.length === 0) {
      vocalRemovalRequestLog.delete(key);
    } else if (active.length !== timestamps.length) {
      vocalRemovalRequestLog.set(key, active);
    }
  }
}

export function checkUserVocalRemovalRateLimit(
  userId: string,
  role: 'admin' | 'user',
  nowMs: number = Date.now()
): { allowed: true } | { allowed: false; retryAfterSec: number } {
  // Active Admin accounts are exempt from rate limiting
  if (role === 'admin') {
    return { allowed: true };
  }

  pruneStaleRateLimitBuckets(nowMs);
  const cutoff = nowMs - VOCAL_REMOVAL_RATE_LIMIT_WINDOW_MS;
  const existing = vocalRemovalRequestLog.get(userId) ?? [];
  const recent = existing.filter((ts) => ts > cutoff);

  if (recent.length >= VOCAL_REMOVAL_RATE_LIMIT_MAX) {
    vocalRemovalRequestLog.set(userId, recent);
    const oldestInWindow = recent[0] ?? nowMs;
    const retryAfterSec = Math.max(
      1,
      Math.ceil((oldestInWindow + VOCAL_REMOVAL_RATE_LIMIT_WINDOW_MS - nowMs) / 1000)
    );
    return { allowed: false, retryAfterSec };
  }

  recent.push(nowMs);
  vocalRemovalRequestLog.set(userId, recent);
  return { allowed: true };
}

export type VocalRemovalQuotaResult =
  | { ok: true; usageId?: string }
  | ActiveUserAuthFailure;

/**
 * Consumes 1 vocal-removal rate-limit quota unit for an already authenticated active user.
 * Call this AFTER validating request payload and confirming REPLICATE_API_TOKEN is configured
 * so users never lose quota on malformed/oversized uploads or unconfigured servers.
 */
export async function consumeUserVocalRemovalQuota(
  auth: ActiveUserAuthSuccess,
  env: Record<string, string | undefined> = process.env,
  nowMs: number = Date.now(),
  options?: { audioDurationSec?: number }
): Promise<VocalRemovalQuotaResult> {
  if (auth.role === 'admin') {
    if (auth.mode === 'supabase') {
      const { supabaseUrl, supabaseAnonKey } = resolveSupabasePublicEnv(
        env as Record<string, unknown>
      );
      const supaConfig = validateSupabaseConfig(supabaseUrl, supabaseAnonKey);
      const serviceRoleKey = cleanEnvString(env.SUPABASE_SERVICE_ROLE_KEY);
      if (supaConfig.valid && serviceRoleKey) {
        const baseUrl = supaConfig.url.replace(/\/+$/, '');
        const safeAdminDurationSec =
          typeof options?.audioDurationSec === 'number' &&
          Number.isFinite(options.audioDurationSec) &&
          options.audioDurationSec > 0 &&
          options.audioDurationSec <= 86400
            ? Math.round(options.audioDurationSec * 10) / 10
            : undefined;
        try {
          const rpcBody: Record<string, unknown> = {
            p_user_id: auth.userId,
            p_role: 'admin',
            p_plan: auth.plan ?? 'pro',
          };
          if (safeAdminDurationSec !== undefined) {
            rpcBody.p_audio_duration_sec = safeAdminDurationSec;
          }
          const rpcRes = await fetchJsonWithTimeout(
            `${baseUrl}/rest/v1/rpc/check_and_record_vocal_removal`,
            {
              method: 'POST',
              headers: buildSupabaseServiceHeaders(serviceRoleKey, {
                'Content-Type': 'application/json',
              }),
              body: JSON.stringify(rpcBody),
            }
          );
          if (rpcRes.ok) {
            const rpcData = (await rpcRes.json().catch(() => null)) as {
              usage_id?: unknown;
            } | null;
            const usageId =
              typeof rpcData?.usage_id === 'string' && rpcData.usage_id.trim()
                ? rpcData.usage_id.trim()
                : undefined;
            return { ok: true, usageId };
          }
        } catch {
          // Best-effort telemetry only — never block Admin on network/RPC failures
        }
      }
    }
    return { ok: true };
  }

  if (auth.mode === 'local') {
    const rl = checkUserVocalRemovalRateLimit(auth.userId, auth.role, nowMs);
    if (rl.allowed === false) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMITED',
        error: `Bạn đã vượt giới hạn ${VOCAL_REMOVAL_RATE_LIMIT_MAX} lượt tách giọng AI trong 10 phút. Vui lòng thử lại sau.`,
        retryAfterSec: rl.retryAfterSec,
      };
    }
    return { ok: true, usageId: String(nowMs) };
  }

  const { supabaseUrl, supabaseAnonKey } = resolveSupabasePublicEnv(
    env as Record<string, unknown>
  );
  const supaConfig = validateSupabaseConfig(supabaseUrl, supabaseAnonKey);
  if (!supaConfig.valid) {
    return {
      ok: false,
      status: 503,
      code: 'AUTH_NOT_CONFIGURED',
      error: 'Hệ thống xác thực Supabase chưa được cấu hình.',
    };
  }

  const baseUrl = supaConfig.url.replace(/\/+$/, '');
  const serviceRoleKey = cleanEnvString(env.SUPABASE_SERVICE_ROLE_KEY);
  const safeAudioDurationSec =
    typeof options?.audioDurationSec === 'number' &&
    Number.isFinite(options.audioDurationSec) &&
    options.audioDurationSec > 0 &&
    options.audioDurationSec <= 86400
      ? Math.round(options.audioDurationSec * 10) / 10
      : undefined;

  if (serviceRoleKey) {
    try {
      const rpcBody: Record<string, unknown> = {
        p_user_id: auth.userId,
        p_role: auth.role,
        p_plan: auth.plan ?? 'free',
      };
      if (safeAudioDurationSec !== undefined) {
        rpcBody.p_audio_duration_sec = safeAudioDurationSec;
      }

      const rpcRes = await fetchJsonWithTimeout(
        `${baseUrl}/rest/v1/rpc/check_and_record_vocal_removal`,
        {
          method: 'POST',
          headers: buildSupabaseServiceHeaders(serviceRoleKey, {
            'Content-Type': 'application/json',
          }),
          body: JSON.stringify(rpcBody),
        }
      );

      if (rpcRes.ok) {
        const rpcData = (await rpcRes.json().catch(() => null)) as {
          allowed?: unknown;
          retry_after_sec?: unknown;
          reason?: unknown;
          usage_id?: unknown;
        } | null;

        if (rpcData && rpcData.allowed === false) {
          const retryAfterSec =
            typeof rpcData.retry_after_sec === 'number' &&
            Number.isFinite(rpcData.retry_after_sec) &&
            rpcData.retry_after_sec > 0
              ? Math.ceil(rpcData.retry_after_sec)
              : 60;
          const reason =
            typeof rpcData.reason === 'string' && rpcData.reason.trim()
              ? rpcData.reason.trim()
              : 'Bạn đã vượt hạn mức tách giọng AI cho phép. Vui lòng thử lại sau.';
          return {
            ok: false,
            status: 429,
            code: 'RATE_LIMITED',
            error: reason,
            retryAfterSec,
          };
        }

        const usageId =
          typeof rpcData?.usage_id === 'string' && rpcData.usage_id.trim()
            ? rpcData.usage_id.trim()
            : undefined;
        return { ok: true, usageId };
      }

      return {
        ok: false,
        status: 502,
        code: 'AUTH_UPSTREAM_ERROR',
        upstreamStatus: rpcRes.status,
        error: `Không thể kiểm tra hạn mức tách giọng AI trên Supabase (HTTP ${rpcRes.status}).`,
      };
    } catch {
      return {
        ok: false,
        status: 502,
        code: 'AUTH_UPSTREAM_ERROR',
        error: 'Không thể kết nối máy chủ Supabase để kiểm tra hạn mức tách giọng AI.',
      };
    }
  }

  if (!isProductionRuntime(env)) {
    // RAM Map fallback ONLY when service_role key is absent in local development
    const rl = checkUserVocalRemovalRateLimit(auth.userId, auth.role, nowMs);
    if (rl.allowed === false) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMITED',
        error: `Bạn đã vượt giới hạn ${VOCAL_REMOVAL_RATE_LIMIT_MAX} lượt tách giọng AI trong 10 phút. Vui lòng thử lại sau.`,
        retryAfterSec: rl.retryAfterSec,
      };
    }
    return { ok: true, usageId: String(nowMs) };
  }

  return {
    ok: false,
    status: 503,
    code: 'AUTH_NOT_CONFIGURED',
    error: 'Máy chủ Production chưa cấu hình SUPABASE_SERVICE_ROLE_KEY cho bộ giới hạn tách giọng AI.',
  };
}

/**
 * Best-effort rollback of a single vocal-removal quota record when Replicate fails
 * before creating a GPU prediction (e.g. upload network error or Replicate outage).
 */
export async function refundUserVocalRemovalQuota(
  auth: ActiveUserAuthSuccess,
  usageId: string | undefined,
  env: Record<string, string | undefined> = process.env
): Promise<void> {
  if (!usageId) return;

  if (auth.mode === 'local' || !cleanEnvString(env.SUPABASE_SERVICE_ROLE_KEY)) {
    const existing = vocalRemovalRequestLog.get(auth.userId);
    if (!existing || existing.length === 0) return;
    const targetTs = Number(usageId);
    const idx = Number.isFinite(targetTs)
      ? existing.lastIndexOf(targetTs)
      : existing.length - 1;
    if (idx >= 0) {
      existing.splice(idx, 1);
      vocalRemovalRequestLog.set(auth.userId, existing);
    }
    return;
  }

  const { supabaseUrl, supabaseAnonKey } = resolveSupabasePublicEnv(
    env as Record<string, unknown>
  );
  const supaConfig = validateSupabaseConfig(supabaseUrl, supabaseAnonKey);
  const serviceRoleKey = cleanEnvString(env.SUPABASE_SERVICE_ROLE_KEY);
  if (!supaConfig.valid || !serviceRoleKey) return;

  const baseUrl = supaConfig.url.replace(/\/+$/, '');
  try {
    await fetchJsonWithTimeout(
      `${baseUrl}/rest/v1/vocal_removal_usage?id=eq.${encodeURIComponent(
        usageId
      )}&user_id=eq.${encodeURIComponent(auth.userId)}`,
      {
        method: 'DELETE',
        headers: buildSupabaseServiceHeaders(serviceRoleKey),
      }
    );
  } catch {
    // Best-effort cleanup; never throw over the actual Demucs error
  }
}

/**
 * Shared active-user authentication, license/status check, and optional per-user rate limit
 * for protected server endpoints (`/api/remove-vocals` and AI/TTS/Media routes in `server.ts`).
 *
 * - Supabase Mode: validates `Authorization: Bearer <token>` via `/auth/v1/user` and checks
 *   `profiles.role`, `profiles.status`, and `profiles.expires_at`.
 *   Returns 401 if missing/invalid token; 403 if `status === 'locked'` (for ALL accounts including admin)
 *   or if non-admin & expired; 429 if rate-limited (exempt for active admin).
 * - Local Demo Mode (ONLY when `NODE_ENV !== 'production'` AND `!env.VERCEL` AND no Supabase configured):
 *   accepts ONLY when `x-local-demo-user: 1` is sent. On Production/Vercel without Supabase, returns `503`.
 */
export async function verifyActiveUserRequest(
  headers: HeaderLookupInput,
  env: Record<string, string | undefined> = process.env,
  options: VerifyActiveUserOptions = {}
): Promise<ActiveUserAuthResult> {
  const nowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
  const enforceRateLimit = options.enforceRateLimit !== false;

  const { supabaseUrl, supabaseAnonKey } = resolveSupabasePublicEnv(
    env as Record<string, unknown>
  );
  const supaConfig = validateSupabaseConfig(supabaseUrl, supabaseAnonKey);

  // Local Demo Mode — strictly disabled on Production / Vercel
  if (!supaConfig.valid) {
    if (isProductionRuntime(env)) {
      return {
        ok: false,
        status: 503,
        code: 'AUTH_NOT_CONFIGURED',
        error: 'Hệ thống xác thực Supabase chưa được cấu hình trên môi trường Production.',
      };
    }

    const localDemoUser = readHeaderValue(headers, 'x-local-demo-user');
    if (localDemoUser !== '1') {
      return {
        ok: false,
        status: 401,
        code: 'UNAUTHORIZED',
        error: 'Yêu cầu xác thực phiên người dùng hợp lệ để tiếp tục.',
      };
    }

    const isLocalAdmin = readHeaderValue(headers, 'x-local-admin-demo') === '1';
    const role: 'admin' | 'user' = isLocalAdmin ? 'admin' : 'user';
    const userId = isLocalAdmin ? 'local-admin-demo' : 'local-demo-user';

    if (enforceRateLimit) {
      const rl = checkUserVocalRemovalRateLimit(userId, role, nowMs);
      if (rl.allowed === false) {
        return {
          ok: false,
          status: 429,
          code: 'RATE_LIMITED',
          error: `Bạn đã vượt giới hạn ${VOCAL_REMOVAL_RATE_LIMIT_MAX} lượt tách giọng AI trong 10 phút. Vui lòng thử lại sau.`,
          retryAfterSec: rl.retryAfterSec,
        };
      }
    }

    return {
      ok: true,
      userId,
      email: isLocalAdmin ? 'admin@local.demo' : 'user@local.demo',
      role,
      mode: 'local',
    };
  }

  const accessToken = extractBearerToken(headers);
  if (!accessToken) {
    return {
      ok: false,
      status: 401,
      code: 'UNAUTHORIZED',
      error: 'Thiếu token đăng nhập (Authorization: Bearer) để sử dụng dịch vụ.',
    };
  }

  const baseUrl = supaConfig.url.replace(/\/+$/, '');

  // Step 1: Verify JWT authenticity via Supabase Auth `/auth/v1/user`
  let userId = '';
  let email = '';
  let isEmailConfirmed = false;
  try {
    const userRes = await fetchJsonWithTimeout(`${baseUrl}/auth/v1/user`, {
      method: 'GET',
      headers: {
        apikey: supaConfig.anonKey,
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
    });
    if (!userRes.ok) {
      return {
        ok: false,
        status: 401,
        code: 'UNAUTHORIZED',
        error: 'Phiên đăng nhập không hợp lệ hoặc đã hết hạn.',
      };
    }
    const userData = (await userRes.json()) as {
      id?: unknown;
      email?: unknown;
      email_confirmed_at?: unknown;
      confirmed_at?: unknown;
    };
    userId = typeof userData?.id === 'string' ? userData.id.trim() : '';
    email = typeof userData?.email === 'string' ? userData.email.trim() : '';
    const emailConfirmedAt =
      typeof userData?.email_confirmed_at === 'string' ? userData.email_confirmed_at.trim() : '';
    const confirmedAt =
      typeof userData?.confirmed_at === 'string' ? userData.confirmed_at.trim() : '';
    isEmailConfirmed = Boolean(emailConfirmedAt || confirmedAt);
    if (!userId) {
      return {
        ok: false,
        status: 401,
        code: 'UNAUTHORIZED',
        error: 'Không xác minh được danh tính tài khoản.',
      };
    }
  } catch {
    return {
      ok: false,
      status: 500,
      code: 'AUTH_UPSTREAM_ERROR',
      error: 'Không thể kết nối máy chủ xác thực Supabase.',
    };
  }

  // Step 2: Fetch `role, status, expires_at, plan, active_session_token` from `profiles` (with 1-time user JWT fallback)
  const serviceRoleKey = cleanEnvString(env.SUPABASE_SERVICE_ROLE_KEY);

  let role: 'admin' | 'user' = 'user';
  let plan: 'free' | 'pro' | 'agency' = 'free';
  let status = '';
  let expiresAtRaw = '';
  let activeSessionToken = '';

  try {
    const profileUrl = `${baseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}&select=role,status,expires_at,plan,active_session_token`;
    const profileRes = await fetchProfileWithFallback({
      profileUrl,
      serviceRoleKey,
      anonKey: supaConfig.anonKey,
      accessToken,
    });

    if (!profileRes.ok) {
      const mappedStatus: 403 | 502 =
        profileRes.status === 401 || profileRes.status === 403 ? 403 : 502;
      return {
        ok: false,
        status: mappedStatus,
        code: mappedStatus === 403 ? 'FORBIDDEN' : 'AUTH_UPSTREAM_ERROR',
        upstreamStatus: profileRes.status,
        error: `Không thể xác minh trạng thái tài khoản trên hệ thống (HTTP ${profileRes.status}).`,
      };
    }

    const rows = (await profileRes.json()) as
      | Array<{
          role?: unknown;
          status?: unknown;
          expires_at?: unknown;
          plan?: unknown;
          active_session_token?: unknown;
        }>
      | {
          role?: unknown;
          status?: unknown;
          expires_at?: unknown;
          plan?: unknown;
          active_session_token?: unknown;
        };
    const row = Array.isArray(rows) ? rows[0] : rows;
    if (!row || typeof row !== 'object') {
      return {
        ok: false,
        status: 403,
        code: 'FORBIDDEN',
        error: 'Không tìm thấy hồ sơ tài khoản hợp lệ.',
      };
    }

    const rawRole = typeof row.role === 'string' ? row.role.trim().toLowerCase() : '';
    role = rawRole === 'admin' ? 'admin' : 'user';
    const rawPlan = typeof row.plan === 'string' ? row.plan.trim().toLowerCase() : '';
    plan = rawPlan === 'agency' ? 'agency' : rawPlan === 'pro' ? 'pro' : 'free';
    status = typeof row.status === 'string' ? row.status.trim().toLowerCase() : 'active';
    expiresAtRaw = typeof row.expires_at === 'string' ? row.expires_at.trim() : '';
    activeSessionToken =
      typeof row.active_session_token === 'string' ? row.active_session_token.trim() : '';
  } catch {
    return {
      ok: false,
      status: 500,
      code: 'AUTH_UPSTREAM_ERROR',
      error: 'Không thể kiểm tra trạng thái tài khoản trên Supabase.',
    };
  }

  // Step 3: Enforce account lock for ALL accounts (including admin)
  if (status === 'locked') {
    return {
      ok: false,
      status: 403,
      code: 'ACCOUNT_LOCKED',
      error: 'Tài khoản đang bị tạm khóa. Vui lòng liên hệ Quản trị viên.',
    };
  }

  // Step 3A: Reject unconfirmed non-admin accounts to block bypassing email verification
  if (role !== 'admin' && !isEmailConfirmed) {
    return {
      ok: false,
      status: 403,
      code: 'EMAIL_NOT_CONFIRMED',
      error: 'Tài khoản chưa xác minh email. Vui lòng xác minh hộp thư trước khi sử dụng dịch vụ.',
    };
  }

  // Step 3B: Enforce Single Active Session for non-admin & non-agency accounts
  if (role !== 'admin' && plan !== 'agency' && activeSessionToken) {
    const reqSessionToken = readHeaderValue(headers, 'x-session-token');
    if (reqSessionToken) {
      const reqDigest = createHash('sha256').update(reqSessionToken, 'utf8').digest();
      const activeDigest = createHash('sha256').update(activeSessionToken, 'utf8').digest();
      if (!timingSafeEqual(reqDigest, activeDigest)) {
        return {
          ok: false,
          status: 401,
          code: 'SESSION_REPLACED',
          error: 'Tài khoản đã được đăng nhập trên thiết bị khác. Vui lòng đăng nhập lại.',
        };
      }
    } else if (options.requireSessionToken === true) {
      return {
        ok: false,
        status: 401,
        code: 'SESSION_REPLACED',
        error: 'Thiếu mã phiên đăng nhập hợp lệ (x-session-token). Vui lòng đăng nhập lại.',
      };
    }
  }

  // Step 4: Enforce subscription/trial expiration for non-admin accounts
  // (active admins, lifetime Pro/Agency with null expires_at, and explicit `allowExpired` routes like `test-key` are exempt)
  const isLifetimePaidPlan = (plan === 'pro' || plan === 'agency') && !expiresAtRaw;
  const expiresMs = expiresAtRaw ? Date.parse(expiresAtRaw) : NaN;
  const isPlanExpired =
    role !== 'admin' && !isLifetimePaidPlan && (!Number.isFinite(expiresMs) || expiresMs <= nowMs);
  if (isPlanExpired && options.allowExpired !== true) {
    return {
      ok: false,
      status: 403,
      code: 'PLAN_EXPIRED',
      error: 'Tài khoản đã hết hạn sử dụng. Vui lòng gia hạn gói để tiếp tục sử dụng dịch vụ.',
    };
  }

  const verifiedAuth: ActiveUserAuthSuccess = {
    ok: true,
    userId,
    email,
    role,
    plan,
    ...(isPlanExpired ? { isExpired: true } : {}),
    mode: 'supabase',
  };

  // Step 5: Distributed Supabase RPC Rate Limit (exempt for active Admin)
  if (enforceRateLimit && role !== 'admin') {
    const quota = await consumeUserVocalRemovalQuota(verifiedAuth, env, nowMs);
    if (quota.ok === false) {
      return quota;
    }
  }

  return verifiedAuth;
}
