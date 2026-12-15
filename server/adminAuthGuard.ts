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

export interface HeaderLookupInput {
  authorization?: string | string[] | undefined;
  'x-local-admin-demo'?: string | string[] | undefined;
  [key: string]: string | string[] | undefined;
}

function readHeaderValue(headers: HeaderLookupInput, name: string): string {
  const lower = name.toLowerCase();
  for (const [key, val] of Object.entries(headers)) {
    if (key.toLowerCase() !== lower) continue;
    if (Array.isArray(val)) return (val[0] || '').trim();
    return typeof val === 'string' ? val.trim() : '';
  }
  return '';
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
  const profileApiKey = serviceRoleKey || supaConfig.anonKey;
  const profileAuthToken = serviceRoleKey || accessToken;

  try {
    const profileUrl = `${baseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}&select=role`;
    const profileRes = await fetchJsonWithTimeout(profileUrl, {
      method: 'GET',
      headers: {
        apikey: profileApiKey,
        Authorization: `Bearer ${profileAuthToken}`,
        Accept: 'application/json',
      },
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
