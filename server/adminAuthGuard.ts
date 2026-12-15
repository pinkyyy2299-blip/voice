/**
 * Shared server-side Admin authentication & authorization guard for both
 * Express (`server.ts`) and Vercel Serverless (`api/*.ts`).
 *
 * - When Supabase is configured on the server: strictly verifies the caller's
 *   `Authorization: Bearer <token>` against Supabase Auth (`/auth/v1/user`)
 *   and confirms `profiles.role === 'admin'` in PostgREST.
 * - When running in Local Demo Mode (no Supabase env configured on server):
 *   permits access only when header `x-local-admin-demo: 1` is explicitly sent.
 */

import {
  cleanEnvString,
  resolveSupabasePublicEnv,
  validateSupabaseConfig,
} from '../src/utils/supabaseEnv.ts';

export interface AdminAuthSuccess {
  ok: true;
  userId: string;
  email: string;
  mode: 'supabase' | 'local';
}

export interface AdminAuthFailure {
  ok: false;
  status: 401 | 403 | 500;
  error: string;
}

export type AdminAuthResult = AdminAuthSuccess | AdminAuthFailure;

export type HeaderLookupInput =
  | Headers
  | {
      authorization?: string | string[] | undefined;
      'x-local-admin-demo'?: string | string[] | undefined;
      [key: string]: string | string[] | undefined;
    };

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
 * Returns true only for legacy JWT-formatted Supabase keys (starting with `eyJ`
 * and having 3 non-empty dot-separated segments). Modern opaque secret keys
 * (`sb_secret_...`) return false and MUST NOT be placed in `Authorization: Bearer`.
 */
export function isJwtLikeSupabaseKey(key: string): boolean {
  const trimmed = key.trim();
  if (!trimmed || trimmed.startsWith('sb_secret_')) return false;
  if (!trimmed.startsWith('eyJ')) return false;
  const parts = trimmed.split('.');
  return parts.length === 3 && parts.every((part) => part.trim().length > 0);
}

/**
 * Builds PostgREST headers for querying `public.profiles`.
 * - When `SUPABASE_SERVICE_ROLE_KEY` is configured: always sets `apikey: serviceRoleKey`,
 *   and ONLY attaches `Authorization: Bearer ${serviceRoleKey}` if the key is a legacy JWT (`eyJ...`).
 *   For modern `sb_secret_...` keys, `Authorization` is omitted so Supabase API Gateway does not reject with HTTP 400.
 * - When `SUPABASE_SERVICE_ROLE_KEY` is not configured: falls back to `apikey: anonKey`
 *   with the verified caller's session JWT (`Authorization: Bearer ${userAccessToken}`).
 */
export function buildSupabaseProfileRestHeaders(
  serviceRoleKey: string,
  anonKey: string,
  userAccessToken: string
): Record<string, string> {
  const cleanServiceKey = serviceRoleKey.trim();
  if (cleanServiceKey) {
    const headers: Record<string, string> = {
      apikey: cleanServiceKey,
      Accept: 'application/json',
    };
    if (isJwtLikeSupabaseKey(cleanServiceKey)) {
      headers.Authorization = `Bearer ${cleanServiceKey}`;
    }
    return headers;
  }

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
  timeoutMs = 10_000
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function verifyAdminRequest(
  headers: HeaderLookupInput,
  env: Record<string, string | undefined> = process.env
): Promise<AdminAuthResult> {
  const { supabaseUrl, supabaseAnonKey } = resolveSupabasePublicEnv(
    env as Record<string, unknown>
  );
  const supaConfig = validateSupabaseConfig(supabaseUrl, supabaseAnonKey);

  // Local Demo Mode (only when server has no Supabase project configured)
  if (!supaConfig.valid) {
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

  // Step 2: Check `profiles.role === 'admin'` using service_role key (if configured) or caller's Bearer JWT
  const serviceRoleKey = cleanEnvString(env.SUPABASE_SERVICE_ROLE_KEY);
  const profileHeaders = buildSupabaseProfileRestHeaders(
    serviceRoleKey,
    supaConfig.anonKey,
    accessToken
  );

  try {
    const profileUrl = `${baseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}&select=role`;
    const profileRes = await fetchJsonWithTimeout(profileUrl, {
      method: 'GET',
      headers: profileHeaders,
    });
    if (!profileRes.ok) {
      return {
        ok: false,
        status: 403,
        error: 'Không có quyền truy cập dữ liệu Quản trị viên.',
      };
    }

    const rows = (await profileRes.json()) as Array<{ role?: unknown }> | { role?: unknown };
    const row = Array.isArray(rows) ? rows[0] : rows;
    const role = typeof row?.role === 'string' ? row.role.trim().toLowerCase() : '';
    if (role !== 'admin') {
      return {
        ok: false,
        status: 403,
        error: 'Chỉ tài khoản Quản trị viên (Admin) mới được xem thống kê Replicate.',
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
  mode: 'supabase' | 'local';
}

export interface ActiveUserAuthFailure {
  ok: false;
  status: 401 | 403 | 429 | 500;
  code:
    | 'UNAUTHORIZED'
    | 'ACCOUNT_LOCKED'
    | 'PLAN_EXPIRED'
    | 'FORBIDDEN'
    | 'RATE_LIMITED'
    | 'AUTH_UPSTREAM_ERROR';
  error: string;
  retryAfterSec?: number;
}

export type ActiveUserAuthResult = ActiveUserAuthSuccess | ActiveUserAuthFailure;

export interface VerifyActiveUserOptions {
  nowMs?: number;
  enforceRateLimit?: boolean;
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
  // Admin accounts are exempt from rate limiting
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

/**
 * Shared active-user authentication, license/status check, and per-user rate limit
 * for paid server endpoints such as `POST /api/remove-vocals` (Express + Vercel).
 *
 * - Supabase Mode: validates `Authorization: Bearer <token>` via `/auth/v1/user` and checks
 *   `profiles.role`, `profiles.status`, and `profiles.expires_at`.
 *   Returns 401 if missing/invalid token, 403 if non-admin & (locked or expired), 429 if rate-limited.
 * - Local Demo Mode (no Supabase env on server): accepts ONLY when `x-local-demo-user: 1` is sent.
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

  // Local Demo Mode (only when server has no Supabase project configured)
  if (!supaConfig.valid) {
    const localDemoUser = readHeaderValue(headers, 'x-local-demo-user');
    if (localDemoUser !== '1') {
      return {
        ok: false,
        status: 401,
        code: 'UNAUTHORIZED',
        error: 'Yêu cầu xác thực phiên người dùng hợp lệ để tách giọng AI.',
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
      error: 'Thiếu token đăng nhập (Authorization: Bearer) để sử dụng tách giọng AI.',
    };
  }

  const baseUrl = supaConfig.url.replace(/\/+$/, '');

  // Step 1: Verify JWT authenticity via Supabase Auth `/auth/v1/user`
  let userId = '';
  let email = '';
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
    const userData = (await userRes.json()) as { id?: unknown; email?: unknown };
    userId = typeof userData?.id === 'string' ? userData.id.trim() : '';
    email = typeof userData?.email === 'string' ? userData.email.trim() : '';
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

  // Step 2: Fetch `role, status, expires_at` from `profiles`
  const serviceRoleKey = cleanEnvString(env.SUPABASE_SERVICE_ROLE_KEY);
  const profileHeaders = buildSupabaseProfileRestHeaders(
    serviceRoleKey,
    supaConfig.anonKey,
    accessToken
  );

  let role: 'admin' | 'user' = 'user';
  let status = '';
  let expiresAtRaw = '';

  try {
    const profileUrl = `${baseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}&select=role,status,expires_at`;
    const profileRes = await fetchJsonWithTimeout(profileUrl, {
      method: 'GET',
      headers: profileHeaders,
    });
    if (!profileRes.ok) {
      return {
        ok: false,
        status: 403,
        code: 'FORBIDDEN',
        error: 'Không thể xác minh trạng thái tài khoản trên hệ thống.',
      };
    }

    const rows = (await profileRes.json()) as
      | Array<{ role?: unknown; status?: unknown; expires_at?: unknown }>
      | { role?: unknown; status?: unknown; expires_at?: unknown };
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
    status = typeof row.status === 'string' ? row.status.trim().toLowerCase() : 'active';
    expiresAtRaw = typeof row.expires_at === 'string' ? row.expires_at.trim() : '';
  } catch {
    return {
      ok: false,
      status: 500,
      code: 'AUTH_UPSTREAM_ERROR',
      error: 'Không thể kiểm tra trạng thái tài khoản trên Supabase.',
    };
  }

  // Step 3: Enforce account lock & subscription/trial expiration for non-admin accounts
  if (role !== 'admin') {
    if (status === 'locked') {
      return {
        ok: false,
        status: 403,
        code: 'ACCOUNT_LOCKED',
        error: 'Tài khoản đang bị tạm khóa. Vui lòng liên hệ Quản trị viên.',
      };
    }

    const expiresMs = expiresAtRaw ? Date.parse(expiresAtRaw) : NaN;
    if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
      return {
        ok: false,
        status: 403,
        code: 'PLAN_EXPIRED',
        error: 'Tài khoản đã hết hạn sử dụng. Vui lòng gia hạn gói để tiếp tục tách giọng AI.',
      };
    }
  }

  // Step 4: Sliding-window rate limit per userId (max 8 req / 10 min; unlimited for Admin)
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
    email,
    role,
    mode: 'supabase',
  };
}

