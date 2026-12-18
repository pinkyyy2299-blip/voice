/**
 * Server-side BYOK API Key Vault Engine (AES-256-GCM + HKDF-SHA256).
 *
 * Shared identically by Vercel Serverless (`api/vault.ts`) and Express (`server.ts`).
 *
 * Security invariants:
 * - Encryption key is derived per-user on the server using `VAULT_MASTER_SECRET` + `userId`
 *   via HKDF-SHA256 (`khmer-studio-byok-vault-v2`) — never derived from `userId` alone in the browser.
 * - Authenticated with AES-256-GCM (random 12-byte IV, 16-byte tag, AAD bound to `v2:${userId}`).
 * - Caller identity (`userId`) is ALWAYS resolved from Supabase Auth (`/auth/v1/user`) via
 *   `Authorization: Bearer <token>`, never trusted from request body/query.
 * - Rejects locked accounts (`403`) and mismatched single-session tokens (`401 SESSION_REPLACED`)
 *   for non-admin/non-agency plans; allows expired accounts to manage their own BYOK keys.
 * - Legacy v1 browser-encrypted envelopes are returned transparently as `format: 'v1_legacy'`
 *   so the client can decrypt old data and automatically upgrade to `v2` upon next save.
 */

import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import {
  cleanEnvString,
  resolveSupabasePublicEnv,
  validateSupabaseConfig,
} from '../src/utils/supabaseEnv.ts';
import {
  buildSupabaseProfileRestHeaders,
  type HeaderLookupInput,
} from './adminAuthGuard.ts';
import { redactSupabaseSecrets } from './supabaseServerAuth.ts';
import { invalidateSystemKeyPoolCache } from './systemKeyPool.ts';

const VAULT_V2_HKDF_INFO = 'khmer-studio-byok-vault-v2';
const AES_GCM_IV_BYTES = 12;
const AES_GCM_TAG_BYTES = 16;
const MAX_VAULT_PAYLOAD_BYTES = 256 * 1024; // 256 KB ceiling for API key pool + settings

export interface ServerVaultEnvelopeV2 {
  v: 2;
  alg: 'AES-256-GCM';
  kdf: 'HKDF-SHA256-SERVER';
  iv: string; // base64 (12 bytes)
  tag: string; // base64 (16 bytes)
  ct: string; // base64
}

export interface VaultHttpResponse {
  status: number;
  body: Record<string, unknown>;
}

/**
 * Derives a unique 256-bit AES key per user from `VAULT_MASTER_SECRET` + `userId` via HKDF-SHA256.
 */
function deriveServerVaultKey(masterSecret: string, userId: string): Buffer {
  const cleanSecret = masterSecret.trim();
  const cleanUserId = userId.trim();
  if (!cleanSecret) {
    throw new Error('VAULT_MASTER_SECRET is required.');
  }
  if (!cleanUserId) {
    throw new Error('userId is required.');
  }
  const derived = hkdfSync(
    'sha256',
    Buffer.from(cleanSecret, 'utf8'),
    Buffer.from(cleanUserId, 'utf8'),
    Buffer.from(VAULT_V2_HKDF_INFO, 'utf8'),
    32
  );
  return Buffer.from(derived);
}

/**
 * Encrypts a JSON-serializable vault payload on the server using AES-256-GCM with AAD bound to `userId`.
 */
export function encryptServerVaultPayload<T>(
  masterSecret: string,
  userId: string,
  payload: T
): string {
  const key = deriveServerVaultKey(masterSecret, userId);
  const iv = randomBytes(AES_GCM_IV_BYTES);
  const aad = Buffer.from(`v2:${userId.trim()}`, 'utf8');
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');

  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  const envelope: ServerVaultEnvelopeV2 = {
    v: 2,
    alg: 'AES-256-GCM',
    kdf: 'HKDF-SHA256-SERVER',
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ct: encrypted.toString('base64'),
  };
  return JSON.stringify(envelope);
}

/**
 * Decrypts a v2 server-encrypted AES-256-GCM vault envelope strictly for the owning `userId`.
 * Returns null if tampered, wrong secret, wrong userId, or malformed.
 */
export function decryptServerVaultPayload<T>(
  masterSecret: string,
  userId: string,
  serializedEnvelope: string
): T | null {
  if (!masterSecret?.trim() || !userId?.trim() || !serializedEnvelope) {
    return null;
  }
  try {
    const parsed = JSON.parse(serializedEnvelope) as Partial<ServerVaultEnvelopeV2>;
    if (
      !parsed ||
      parsed.v !== 2 ||
      parsed.alg !== 'AES-256-GCM' ||
      typeof parsed.iv !== 'string' ||
      typeof parsed.tag !== 'string' ||
      typeof parsed.ct !== 'string'
    ) {
      return null;
    }

    const iv = Buffer.from(parsed.iv, 'base64');
    const tag = Buffer.from(parsed.tag, 'base64');
    const ct = Buffer.from(parsed.ct, 'base64');
    if (iv.length !== AES_GCM_IV_BYTES || tag.length !== AES_GCM_TAG_BYTES) {
      return null;
    }

    const key = deriveServerVaultKey(masterSecret, userId);
    const aad = Buffer.from(`v2:${userId.trim()}`, 'utf8');
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);

    const decrypted = Buffer.concat([decipher.update(ct), decipher.final()]);
    return JSON.parse(decrypted.toString('utf8')) as T;
  } catch {
    return null;
  }
}

/**
 * Inspects a stored `encrypted_keys` JSON envelope to distinguish server v2 vs legacy client v1.
 */
export function detectVaultEnvelopeVersion(
  serializedEnvelope: string
): 'v2' | 'v1' | 'unknown' {
  if (!serializedEnvelope || typeof serializedEnvelope !== 'string') {
    return 'unknown';
  }
  try {
    const parsed = JSON.parse(serializedEnvelope) as { v?: unknown; alg?: unknown };
    if (parsed && parsed.v === 2 && parsed.alg === 'AES-256-GCM') {
      return 'v2';
    }
    if (parsed && parsed.v === 1 && parsed.alg === 'AES-GCM') {
      return 'v1';
    }
  } catch {
    // Non-JSON / unknown format
  }
  return 'unknown';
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

function extractBearerToken(headers: HeaderLookupInput): string {
  const auth = readHeaderValue(headers, 'authorization');
  const match = auth.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

function safeEqualToken(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

async function fetchWithTimeout(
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

function buildUserJwtHeaders(
  anonKey: string,
  userAccessToken: string,
  extra?: Record<string, string>
): Record<string, string> {
  return {
    apikey: anonKey,
    Authorization: `Bearer ${userAccessToken}`,
    Accept: 'application/json',
    ...(extra ?? {}),
  };
}

function buildRestHeaders(
  serviceRoleKey: string,
  anonKey: string,
  userAccessToken: string,
  extra?: Record<string, string>
): Record<string, string> {
  const base = buildSupabaseProfileRestHeaders(serviceRoleKey, anonKey, userAccessToken);
  return extra ? { ...base, ...extra } : base;
}

async function verifyVaultCaller(
  headers: HeaderLookupInput,
  supabaseUrl: string,
  supabaseAnonKey: string,
  serviceRoleKey: string
): Promise<
  | { ok: true; userId: string; accessToken: string }
  | { ok: false; response: VaultHttpResponse }
> {
  const accessToken = extractBearerToken(headers);
  if (!accessToken) {
    return {
      ok: false,
      response: {
        status: 401,
        body: {
          ok: false,
          code: 'AUTH_REQUIRED',
          error: 'Vui lòng đăng nhập để truy cập Kho API Key.',
        },
      },
    };
  }

  let userRes: Response;
  try {
    userRes = await fetchWithTimeout(`${supabaseUrl}/auth/v1/user`, {
      method: 'GET',
      headers: {
        apikey: supabaseAnonKey,
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
    });
  } catch {
    return {
      ok: false,
      response: {
        status: 502,
        body: {
          ok: false,
          code: 'AUTH_UPSTREAM_UNAVAILABLE',
          error: 'Không thể kết nối máy chủ xác thực Supabase.',
        },
      },
    };
  }

  if (!userRes.ok) {
    return {
      ok: false,
      response: {
        status: 401,
        body: {
          ok: false,
          code: 'INVALID_SESSION',
          error: 'Phiên đăng nhập không hợp lệ hoặc đã hết hạn.',
        },
      },
    };
  }

  const userJson = (await userRes.json().catch(() => null)) as {
    id?: string;
    email_confirmed_at?: string | null;
    confirmed_at?: string | null;
  } | null;
  const userId = typeof userJson?.id === 'string' ? userJson.id.trim() : '';
  const isEmailConfirmed = Boolean(
    (typeof userJson?.email_confirmed_at === 'string' && userJson.email_confirmed_at.trim()) ||
      (typeof userJson?.confirmed_at === 'string' && userJson.confirmed_at.trim())
  );
  if (!userId) {
    return {
      ok: false,
      response: {
        status: 401,
        body: {
          ok: false,
          code: 'INVALID_SESSION',
          error: 'Không xác định được tài khoản từ phiên đăng nhập.',
        },
      },
    };
  }

  // Verify account is not locked and enforce Single Active Session when x-session-token is provided
  const profileUrl = `${supabaseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(
    userId
  )}&select=role,plan,status,active_session_token&limit=1`;

  try {
    let profileRes = await fetchWithTimeout(profileUrl, {
      method: 'GET',
      headers: buildRestHeaders(serviceRoleKey, supabaseAnonKey, accessToken),
    });
    if (!profileRes.ok && serviceRoleKey) {
      profileRes = await fetchWithTimeout(profileUrl, {
        method: 'GET',
        headers: buildUserJwtHeaders(supabaseAnonKey, accessToken),
      });
    }
    if (!profileRes.ok) {
      return {
        ok: false,
        response: {
          status: 502,
          body: {
            ok: false,
            code: 'PROFILE_VERIFICATION_FAILED',
            error: `Không thể xác minh trạng thái tài khoản trên Supabase (HTTP ${profileRes.status}).`,
          },
        },
      };
    }

    const rows = (await profileRes.json().catch(() => [])) as Array<{
      role?: string;
      plan?: string;
      status?: string;
      active_session_token?: string | null;
    }>;
    const profile = Array.isArray(rows) ? rows[0] : null;
    if (!profile) {
      return {
        ok: false,
        response: {
          status: 403,
          body: {
            ok: false,
            code: 'FORBIDDEN',
            error: 'Không tìm thấy hồ sơ tài khoản hợp lệ.',
          },
        },
      };
    }

    if (profile.status === 'locked') {
      return {
        ok: false,
        response: {
          status: 403,
          body: {
            ok: false,
            code: 'ACCOUNT_LOCKED',
            error: 'Tài khoản của bạn đang bị khóa.',
          },
        },
      };
    }

    if (profile.role !== 'admin' && !isEmailConfirmed) {
      return {
        ok: false,
        response: {
          status: 403,
          body: {
            ok: false,
            code: 'EMAIL_NOT_CONFIRMED',
            error: 'Vui lòng xác minh email trước khi sử dụng Kho API Key.',
          },
        },
      };
    }

    const isSessionExempt = profile.role === 'admin' || profile.plan === 'agency';
    const activeDbToken =
      typeof profile.active_session_token === 'string'
        ? profile.active_session_token.trim()
        : '';
    const clientSessionToken = readHeaderValue(headers, 'x-session-token');
    if (
      !isSessionExempt &&
      activeDbToken &&
      (!clientSessionToken || !safeEqualToken(clientSessionToken, activeDbToken))
    ) {
      return {
        ok: false,
        response: {
          status: 401,
          body: {
            ok: false,
            code: 'SESSION_REPLACED',
            error: clientSessionToken
              ? 'Tài khoản đã được đăng nhập trên thiết bị khác. Vui lòng đăng nhập lại.'
              : 'Thiếu mã phiên đăng nhập hợp lệ (x-session-token). Vui lòng đăng nhập lại.',
          },
        },
      };
    }
  } catch {
    return {
      ok: false,
      response: {
        status: 502,
        body: {
          ok: false,
          code: 'PROFILE_VERIFICATION_FAILED',
          error: 'Không thể kết nối máy chủ xác minh trạng thái tài khoản. Vui lòng thử lại sau.',
        },
      },
    };
  }

  return { ok: true, userId, accessToken };
}

/**
 * Main HTTP handler for `/api/vault` (GET & POST/PUT), shared across Vercel & Express.
 */
export async function handleVaultHttpRequest(params: {
  method?: string;
  headers: HeaderLookupInput;
  body?: unknown;
  env?: Record<string, string | undefined>;
}): Promise<VaultHttpResponse> {
  const env = params.env ?? process.env;
  const method = (params.method || 'GET').toUpperCase();

  if (method !== 'GET' && method !== 'POST' && method !== 'PUT') {
    return {
      status: 405,
      body: { ok: false, code: 'METHOD_NOT_ALLOWED', error: 'Method Not Allowed' },
    };
  }

  const resolvedSupa = resolveSupabasePublicEnv(env);
  const supaValidation = validateSupabaseConfig(
    resolvedSupa.supabaseUrl,
    resolvedSupa.supabaseAnonKey
  );
  if (!supaValidation.valid) {
    return {
      status: 503,
      body: {
        ok: false,
        code: 'SUPABASE_NOT_CONFIGURED',
        error: 'Supabase chưa được cấu hình trên máy chủ.',
      },
    };
  }

  const masterSecret = cleanEnvString(env.VAULT_MASTER_SECRET);
  if (!masterSecret) {
    return {
      status: 503,
      body: {
        ok: false,
        code: 'VAULT_MASTER_SECRET_NOT_CONFIGURED',
        error: 'VAULT_MASTER_SECRET chưa được cấu hình trên máy chủ.',
      },
    };
  }

  const supabaseUrl = resolvedSupa.supabaseUrl.replace(/\/+$/, '');
  const supabaseAnonKey = resolvedSupa.supabaseAnonKey;
  const serviceRoleKey = cleanEnvString(env.SUPABASE_SERVICE_ROLE_KEY);

  const auth = await verifyVaultCaller(
    params.headers,
    supabaseUrl,
    supabaseAnonKey,
    serviceRoleKey
  );
  if (auth.ok === false) {
    return auth.response;
  }

  const { userId, accessToken } = auth;
  const secretsToRedact = [masterSecret, serviceRoleKey, accessToken];

  if (method === 'GET') {
    const queryUrl = `${supabaseUrl}/rest/v1/user_api_vault?user_id=eq.${encodeURIComponent(
      userId
    )}&select=encrypted_keys,settings,updated_at&limit=1`;

    let res: Response;
    try {
      res = await fetchWithTimeout(queryUrl, {
        method: 'GET',
        headers: buildRestHeaders(serviceRoleKey, supabaseAnonKey, accessToken),
      });
      if (!res.ok && serviceRoleKey) {
        res = await fetchWithTimeout(queryUrl, {
          method: 'GET',
          headers: buildUserJwtHeaders(supabaseAnonKey, accessToken),
        });
      }
    } catch {
      return {
        status: 502,
        body: {
          ok: false,
          code: 'VAULT_READ_UNAVAILABLE',
          error: 'Không thể kết nối cơ sở dữ liệu Kho API Key.',
        },
      };
    }

    if (!res.ok) {
      const detail = redactSupabaseSecrets(
        await res.text().catch(() => `HTTP ${res.status}`),
        secretsToRedact
      );
      return {
        status: 502,
        body: {
          ok: false,
          code: 'VAULT_READ_FAILED',
          error: detail || `Không thể đọc Kho API Key (HTTP ${res.status}).`,
        },
      };
    }

    const rows = (await res.json().catch(() => [])) as Array<{
      encrypted_keys?: unknown;
      settings?: unknown;
      updated_at?: unknown;
    }>;
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row || typeof row.encrypted_keys !== 'string' || !row.encrypted_keys.trim()) {
      return {
        status: 200,
        body: {
          ok: true,
          found: false,
          format: 'empty',
          apiKeyState: null,
          settings: {},
          updatedAt: null,
        },
      };
    }

    const settings =
      row.settings && typeof row.settings === 'object' && !Array.isArray(row.settings)
        ? row.settings
        : {};
    const updatedAt =
      typeof row.updated_at === 'string' ? row.updated_at : new Date().toISOString();
    const version = detectVaultEnvelopeVersion(row.encrypted_keys);

    if (version === 'v2') {
      const decrypted = decryptServerVaultPayload<Record<string, unknown>>(
        masterSecret,
        userId,
        row.encrypted_keys
      );
      if (!decrypted) {
        return {
          status: 422,
          body: {
            ok: false,
            code: 'VAULT_DECRYPT_FAILED',
            error: 'Không thể giải mã Kho API Key v2 (khóa VAULT_MASTER_SECRET có thể đã thay đổi).',
          },
        };
      }
      return {
        status: 200,
        body: {
          ok: true,
          found: true,
          format: 'v2',
          apiKeyState: decrypted,
          settings,
          updatedAt,
        },
      };
    }

    // Legacy v1 client-encrypted envelope -> return raw ciphertext for browser fallback decryption
    return {
      status: 200,
      body: {
        ok: true,
        found: true,
        format: 'v1_legacy',
        legacyEncryptedKeys: row.encrypted_keys,
        settings,
        updatedAt,
      },
    };
  }

  // POST / PUT: encrypt with VAULT_MASTER_SECRET in v2 format and upsert into user_api_vault
  const rawBody = params.body;
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return {
      status: 400,
      body: {
        ok: false,
        code: 'INVALID_VAULT_PAYLOAD',
        error: 'Dữ liệu đồng bộ Kho API Key không hợp lệ.',
      },
    };
  }

  const bodyObj = rawBody as {
    apiKeyState?: unknown;
    settings?: unknown;
  };
  if (
    !bodyObj.apiKeyState ||
    typeof bodyObj.apiKeyState !== 'object' ||
    Array.isArray(bodyObj.apiKeyState)
  ) {
    return {
      status: 400,
      body: {
        ok: false,
        code: 'INVALID_VAULT_PAYLOAD',
        error: 'Thiếu dữ liệu apiKeyState hợp lệ.',
      },
    };
  }

  const serializedCheck = JSON.stringify(bodyObj);
  if (Buffer.byteLength(serializedCheck, 'utf8') > MAX_VAULT_PAYLOAD_BYTES) {
    return {
      status: 413,
      body: {
        ok: false,
        code: 'PAYLOAD_TOO_LARGE',
        error: 'Dữ liệu Kho API Key vượt quá giới hạn cho phép.',
      },
    };
  }

  const cleanSettings =
    bodyObj.settings && typeof bodyObj.settings === 'object' && !Array.isArray(bodyObj.settings)
      ? bodyObj.settings
      : {};
  const keysArray = (bodyObj.apiKeyState as { keys?: unknown }).keys;
  const keyCount = Array.isArray(keysArray) ? keysArray.length : 0;
  const nowIso = new Date().toISOString();

  const encryptedV2 = encryptServerVaultPayload(masterSecret, userId, bodyObj.apiKeyState);
  const upsertUrl = `${supabaseUrl}/rest/v1/user_api_vault?on_conflict=user_id`;

  const attemptUpsert = async (payload: Record<string, unknown>): Promise<Response> => {
    const extraHeaders = {
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates,return=minimal',
    };
    let res = await fetchWithTimeout(upsertUrl, {
      method: 'POST',
      headers: buildRestHeaders(serviceRoleKey, supabaseAnonKey, accessToken, extraHeaders),
      body: JSON.stringify(payload),
    });
    if (!res.ok && serviceRoleKey) {
      res = await fetchWithTimeout(upsertUrl, {
        method: 'POST',
        headers: buildUserJwtHeaders(supabaseAnonKey, accessToken, extraHeaders),
        body: JSON.stringify(payload),
      });
    }
    return res;
  };

  try {
    const basePayload: Record<string, unknown> = {
      user_id: userId,
      encrypted_keys: encryptedV2,
      settings: cleanSettings,
      updated_at: nowIso,
    };

    let upsertRes = await attemptUpsert({
      ...basePayload,
      key_count: keyCount,
    });

    if (!upsertRes.ok) {
      const errText = await upsertRes.text().catch(() => '');
      if (/PGRST204|42703|key_count/i.test(errText)) {
        upsertRes = await attemptUpsert(basePayload);
      } else {
        return {
          status: 502,
          body: {
            ok: false,
            code: 'VAULT_WRITE_FAILED',
            error:
              redactSupabaseSecrets(errText, secretsToRedact) ||
              `Không thể lưu Kho API Key (HTTP ${upsertRes.status}).`,
          },
        };
      }
    }

    if (!upsertRes.ok) {
      const errText2 = await upsertRes.text().catch(() => '');
      if (/PGRST204|42703|settings/i.test(errText2)) {
        upsertRes = await attemptUpsert({
          user_id: userId,
          encrypted_keys: encryptedV2,
          updated_at: nowIso,
        });
      } else {
        return {
          status: 502,
          body: {
            ok: false,
            code: 'VAULT_WRITE_FAILED',
            error:
              redactSupabaseSecrets(errText2, secretsToRedact) ||
              `Không thể lưu Kho API Key (HTTP ${upsertRes.status}).`,
          },
        };
      }
    }

    if (!upsertRes.ok) {
      const errText3 = await upsertRes.text().catch(() => '');
      return {
        status: 502,
        body: {
          ok: false,
          code: 'VAULT_WRITE_FAILED',
          error:
            redactSupabaseSecrets(errText3, secretsToRedact) ||
            `Không thể lưu Kho API Key (HTTP ${upsertRes.status}).`,
        },
      };
    }

    invalidateSystemKeyPoolCache();

    return {
      status: 200,
      body: {
        ok: true,
        format: 'v2',
        syncedAtIso: nowIso,
      },
    };
  } catch {
    return {
      status: 502,
      body: {
        ok: false,
        code: 'VAULT_WRITE_UNAVAILABLE',
        error: 'Không thể kết nối cơ sở dữ liệu khi lưu Kho API Key.',
      },
    };
  }
}
