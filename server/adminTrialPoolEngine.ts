/**
 * Server-side Admin Trial Key Pool Configuration Engine (`/api/admin-trial-pool`).
 *
 * Shared identically by Vercel Serverless (`api/admin-trial-pool.ts`) and Express (`server.ts`).
 *
 * Security invariants:
 * - Strictly protected by `verifyAdminRequest` (401/403 for non-admins or invalid sessions).
 * - Plaintext API keys are NEVER returned in any GET or POST/PUT response — only masked previews
 *   (`AIzaSy...8x9Q`) and key counts.
 * - Custom system pool keys (`rawSystemKeys`) are validated, deduplicated, and encrypted server-side
 *   using AES-256-GCM + HKDF-SHA256 (`VAULT_MASTER_SECRET`, scope `'system_trial_pool'`) before
 *   persisting into `public.admin_settings` (`id = 'trial_key_pool'`).
 * - Immediately calls `invalidateSystemKeyPoolCache()` on every save.
 */

import {
  cleanEnvString,
  resolveSupabasePublicEnv,
  validateSupabaseConfig,
} from '../src/utils/supabaseEnv.ts';
import { verifyAdminRequest, type HeaderLookupInput } from './adminAuthGuard.ts';
import { buildSupabaseServiceHeaders, redactSupabaseSecrets } from './supabaseServerAuth.ts';
import {
  DEFAULT_TRIAL_KEY_POOL_CONFIG,
  TRIAL_POOL_SETTING_ID,
  decryptUserVaultActiveKeys,
  encryptSystemPoolKeysBundle,
  extractEnvFallbackKeys,
  getLocalTrialPoolConfigOverride,
  getMaskedSystemPoolKeys,
  getTrialPoolPublicPolicy,
  invalidateSystemKeyPoolCache,
  normalizeTrialKeyPoolConfig,
  parseRawSystemKeyLines,
  setLocalTrialPoolConfigOverride,
  type MaskedSystemPoolKey,
  type ResolvedTrialPoolSource,
  type TrialKeyPoolConfig,
} from './systemKeyPool.ts';

export const ADMIN_TRIAL_POOL_NO_CACHE_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store, no-cache, must-revalidate, private',
  Pragma: 'no-cache',
};

export interface AdminPoolCandidateSummary {
  id: string;
  email: string;
  fullName: string;
  vaultKeyCount: number;
}

export interface AdminTrialPoolHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs = 8_000
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function readStoredConfigFromSupabase(
  baseUrl: string,
  serviceRoleKey: string,
  fetchImpl: typeof fetch
): Promise<TrialKeyPoolConfig> {
  try {
    const res = await fetchWithTimeout(
      fetchImpl,
      `${baseUrl}/rest/v1/admin_settings?id=eq.${encodeURIComponent(
        TRIAL_POOL_SETTING_ID
      )}&select=value&limit=1`,
      {
        method: 'GET',
        headers: buildSupabaseServiceHeaders(serviceRoleKey),
      }
    );
    if (!res.ok) return { ...DEFAULT_TRIAL_KEY_POOL_CONFIG };
    const rows = (await res.json().catch(() => [])) as Array<{ value?: unknown }>;
    if (!Array.isArray(rows) || !rows[0] || rows[0].value === undefined) {
      return { ...DEFAULT_TRIAL_KEY_POOL_CONFIG };
    }
    return normalizeTrialKeyPoolConfig(rows[0].value);
  } catch {
    return { ...DEFAULT_TRIAL_KEY_POOL_CONFIG };
  }
}

async function fetchActiveAdminVaultSummaries(params: {
  baseUrl: string;
  serviceRoleKey: string;
  masterSecret: string;
  fetchImpl: typeof fetch;
}): Promise<AdminPoolCandidateSummary[]> {
  const { baseUrl, serviceRoleKey, masterSecret, fetchImpl } = params;
  const headers = buildSupabaseServiceHeaders(serviceRoleKey);

  try {
    const res = await fetchWithTimeout(
      fetchImpl,
      `${baseUrl}/rest/v1/profiles?role=eq.admin&status=eq.active&select=id,email,full_name&order=created_at.asc`,
      { method: 'GET', headers }
    );
    if (!res.ok) return [];
    const rows = (await res.json().catch(() => [])) as Array<{
      id?: unknown;
      email?: unknown;
      full_name?: unknown;
    }>;
    if (!Array.isArray(rows) || rows.length === 0) return [];

    const summaries = await Promise.all(
      rows
        .filter((r) => typeof r.id === 'string' && r.id.trim().length > 0)
        .map(async (r) => {
          const adminId = String(r.id).trim();
          const email = typeof r.email === 'string' ? r.email.trim() : '';
          const fullName =
            typeof r.full_name === 'string' && r.full_name.trim()
              ? r.full_name.trim()
              : email || 'Admin';
          let vaultKeyCount = 0;

          try {
            const vRes = await fetchWithTimeout(
              fetchImpl,
              `${baseUrl}/rest/v1/user_api_vault?user_id=eq.${encodeURIComponent(
                adminId
              )}&select=encrypted_keys&limit=1`,
              { method: 'GET', headers }
            );
            if (vRes.ok) {
              const vRows = (await vRes.json().catch(() => [])) as Array<{
                encrypted_keys?: unknown;
              }>;
              const enc =
                Array.isArray(vRows) && typeof vRows[0]?.encrypted_keys === 'string'
                  ? vRows[0].encrypted_keys.trim()
                  : '';
              if (enc) {
                const activeKeys = await decryptUserVaultActiveKeys({
                  userId: adminId,
                  encryptedKeys: enc,
                  masterSecret,
                });
                vaultKeyCount = activeKeys.length;
              }
            }
          } catch {
            vaultKeyCount = 0;
          }

          return { id: adminId, email, fullName, vaultKeyCount };
        })
    );

    return summaries;
  } catch {
    return [];
  }
}

function buildPublicConfigResponse(params: {
  config: TrialKeyPoolConfig;
  systemPoolMaskedKeys: MaskedSystemPoolKey[];
  admins: AdminPoolCandidateSummary[];
  activeSourceResolved: ResolvedTrialPoolSource;
  activeSourceKeyCount: number;
  envFallbackKeyCount: number;
  hasVaultMasterSecret: boolean;
  mode: 'supabase' | 'local';
  savedMeta?: {
    keysImported?: number;
    invalidLinesIgnored?: number;
    duplicateKeysIgnored?: number;
    clearedSystemKeys?: boolean;
  };
}): Record<string, unknown> {
  const { config, systemPoolMaskedKeys } = params;
  // Strictly strip `encryptedSystemKeys` ciphertext & never return plaintext keys
  return {
    ok: true,
    config: {
      enabled: config.enabled,
      source: config.source,
      adminUserId: config.adminUserId,
      hasEncryptedSystemKeys: Boolean(config.encryptedSystemKeys),
      systemPoolKeyCount: systemPoolMaskedKeys.length,
      maxVideosPerDay: config.maxVideosPerDay,
      maxFollowupCallsPerDay: config.maxFollowupCallsPerDay,
      maxVideoDurationSec: config.maxVideoDurationSec,
      maxDemucsPerDay: config.maxDemucsPerDay,
    },
    admins: params.admins,
    activeSourceResolved: params.activeSourceResolved,
    activeSourceKeyCount: params.activeSourceKeyCount,
    envFallbackKeyCount: params.envFallbackKeyCount,
    systemPoolMaskedKeys,
    hasVaultMasterSecret: params.hasVaultMasterSecret,
    mode: params.mode,
    ...(params.savedMeta ? { savedMeta: params.savedMeta } : {}),
  };
}

/**
 * Main HTTP handler for `/api/admin-trial-pool` (GET & POST/PUT).
 */
export async function handleAdminTrialPoolRequest(params: {
  method?: string;
  headers: HeaderLookupInput;
  body?: unknown;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
}): Promise<AdminTrialPoolHttpResponse> {
  const env = params.env ?? process.env;
  const fetchImpl = params.fetchImpl ?? fetch;
  const method = (params.method || 'GET').toUpperCase();

  if (method !== 'GET' && method !== 'POST' && method !== 'PUT') {
    return {
      status: 405,
      headers: { ...ADMIN_TRIAL_POOL_NO_CACHE_HEADERS, Allow: 'GET, POST, PUT' },
      body: { ok: false, code: 'METHOD_NOT_ALLOWED', error: 'Method Not Allowed' },
    };
  }

  const auth = await verifyAdminRequest(params.headers, env);
  if (auth.ok === false) {
    return {
      status: auth.status,
      headers: ADMIN_TRIAL_POOL_NO_CACHE_HEADERS,
      body: {
        ok: false,
        code:
          auth.status === 401
            ? 'UNAUTHORIZED'
            : auth.status === 403
              ? 'FORBIDDEN'
              : 'ADMIN_AUTH_ERROR',
        error: auth.error,
        ...(auth.upstreamStatus ? { upstreamStatus: auth.upstreamStatus } : {}),
      },
    };
  }

  const resolvedSupa = resolveSupabasePublicEnv(env as Record<string, unknown>);
  const supaValidation = validateSupabaseConfig(
    resolvedSupa.supabaseUrl,
    resolvedSupa.supabaseAnonKey
  );
  const serviceRoleKey = cleanEnvString(env.SUPABASE_SERVICE_ROLE_KEY);
  const masterSecret = cleanEnvString(env.VAULT_MASTER_SECRET);
  const hasSupabaseBackend = Boolean(
    auth.mode === 'supabase' && supaValidation.valid && serviceRoleKey
  );
  const baseUrl = hasSupabaseBackend ? supaValidation.url.replace(/\/+$/, '') : '';
  const envFallbackKeyCount = extractEnvFallbackKeys(env).length;

  const currentConfig: TrialKeyPoolConfig = hasSupabaseBackend
    ? await readStoredConfigFromSupabase(baseUrl, serviceRoleKey, fetchImpl)
    : getLocalTrialPoolConfigOverride() ?? { ...DEFAULT_TRIAL_KEY_POOL_CONFIG };

  if (method === 'GET') {
    const admins: AdminPoolCandidateSummary[] = hasSupabaseBackend
      ? await fetchActiveAdminVaultSummaries({
          baseUrl,
          serviceRoleKey,
          masterSecret,
          fetchImpl,
        })
      : [
          {
            id: 'local-admin',
            email: auth.email || 'admin@local.dev',
            fullName: 'Local Admin',
            vaultKeyCount: 0,
          },
        ];

    const systemPoolMaskedKeys = getMaskedSystemPoolKeys(
      masterSecret,
      currentConfig.encryptedSystemKeys
    );
    const policy = await getTrialPoolPublicPolicy(env, fetchImpl);

    return {
      status: 200,
      headers: ADMIN_TRIAL_POOL_NO_CACHE_HEADERS,
      body: buildPublicConfigResponse({
        config: currentConfig,
        systemPoolMaskedKeys,
        admins,
        activeSourceResolved: policy.activeSourceResolved,
        activeSourceKeyCount: policy.availableKeyCount,
        envFallbackKeyCount,
        hasVaultMasterSecret: Boolean(masterSecret),
        mode: hasSupabaseBackend ? 'supabase' : 'local',
      }),
    };
  }

  // POST / PUT: validate & update `trial_key_pool` config
  const rawBody = params.body;
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return {
      status: 400,
      headers: ADMIN_TRIAL_POOL_NO_CACHE_HEADERS,
      body: {
        ok: false,
        code: 'INVALID_PAYLOAD',
        error: 'Dữ liệu cấu hình Kho API dùng thử không hợp lệ.',
      },
    };
  }

  const bodyObj = rawBody as Record<string, unknown>;
  const nextSource =
    bodyObj.source === 'system_pool'
      ? 'system_pool'
      : bodyObj.source === 'admin_vault'
        ? 'admin_vault'
        : currentConfig.source;

  let nextAdminUserId = currentConfig.adminUserId;
  if ('adminUserId' in bodyObj) {
    if (bodyObj.adminUserId === null || bodyObj.adminUserId === '') {
      nextAdminUserId = null;
    } else if (typeof bodyObj.adminUserId === 'string') {
      const cleanId = bodyObj.adminUserId.trim();
      if (hasSupabaseBackend && cleanId && !UUID_REGEX.test(cleanId)) {
        return {
          status: 400,
          headers: ADMIN_TRIAL_POOL_NO_CACHE_HEADERS,
          body: {
            ok: false,
            code: 'INVALID_ADMIN_ID',
            error: 'Mã tài khoản Admin nguồn (adminUserId) không đúng định dạng UUID.',
          },
        };
      }
      nextAdminUserId = cleanId || null;
    }
  }

  let nextEncryptedSystemKeys = currentConfig.encryptedSystemKeys;
  const savedMeta: {
    keysImported?: number;
    invalidLinesIgnored?: number;
    duplicateKeysIgnored?: number;
    clearedSystemKeys?: boolean;
  } = {};

  if (bodyObj.clearSystemKeys === true) {
    nextEncryptedSystemKeys = null;
    savedMeta.clearedSystemKeys = true;
  } else if (
    bodyObj.rawSystemKeys !== undefined &&
    bodyObj.rawSystemKeys !== null &&
    (typeof bodyObj.rawSystemKeys === 'string'
      ? bodyObj.rawSystemKeys.trim().length > 0
      : Array.isArray(bodyObj.rawSystemKeys) && bodyObj.rawSystemKeys.length > 0)
  ) {
    if (!masterSecret) {
      return {
        status: 503,
        headers: ADMIN_TRIAL_POOL_NO_CACHE_HEADERS,
        body: {
          ok: false,
          code: 'VAULT_MASTER_SECRET_NOT_CONFIGURED',
          error:
            'Máy chủ chưa thiết lập biến môi trường VAULT_MASTER_SECRET để mã hóa Kho Key Hệ thống.',
        },
      };
    }

    const parsed = parseRawSystemKeyLines(
      bodyObj.rawSystemKeys as string | readonly string[]
    );
    if (parsed.keys.length === 0) {
      return {
        status: 400,
        headers: ADMIN_TRIAL_POOL_NO_CACHE_HEADERS,
        body: {
          ok: false,
          code: 'INVALID_SYSTEM_KEYS',
          error:
            'Không tìm thấy Gemini API Key hợp lệ nào (mỗi Key cần ít nhất 10 ký tự, không chứa khoảng trắng).',
        },
      };
    }

    nextEncryptedSystemKeys = encryptSystemPoolKeysBundle(masterSecret, parsed.keys);
    savedMeta.keysImported = parsed.keys.length;
    savedMeta.invalidLinesIgnored = parsed.invalidCount;
    savedMeta.duplicateKeysIgnored = parsed.duplicateCount;
  }

  const nextConfig = normalizeTrialKeyPoolConfig({
    enabled: typeof bodyObj.enabled === 'boolean' ? bodyObj.enabled : currentConfig.enabled,
    source: nextSource,
    adminUserId: nextAdminUserId,
    encryptedSystemKeys: nextEncryptedSystemKeys,
    maxVideosPerDay:
      bodyObj.maxVideosPerDay !== undefined
        ? bodyObj.maxVideosPerDay
        : currentConfig.maxVideosPerDay,
    maxFollowupCallsPerDay:
      bodyObj.maxFollowupCallsPerDay !== undefined
        ? bodyObj.maxFollowupCallsPerDay
        : currentConfig.maxFollowupCallsPerDay,
    maxVideoDurationSec:
      bodyObj.maxVideoDurationSec !== undefined
        ? bodyObj.maxVideoDurationSec
        : currentConfig.maxVideoDurationSec,
    maxDemucsPerDay:
      bodyObj.maxDemucsPerDay !== undefined
        ? bodyObj.maxDemucsPerDay
        : currentConfig.maxDemucsPerDay,
  });

  if (hasSupabaseBackend) {
    const nowIso = new Date().toISOString();
    try {
      const upsertRes = await fetchWithTimeout(
        fetchImpl,
        `${baseUrl}/rest/v1/admin_settings?on_conflict=id`,
        {
          method: 'POST',
          headers: buildSupabaseServiceHeaders(serviceRoleKey, {
            'Content-Type': 'application/json',
            Prefer: 'resolution=merge-duplicates,return=minimal',
          }),
          body: JSON.stringify({
            id: TRIAL_POOL_SETTING_ID,
            value: nextConfig,
            updated_by: auth.email || 'admin',
            updated_at: nowIso,
          }),
        }
      );

      if (!upsertRes.ok) {
        const errText = redactSupabaseSecrets(
          await upsertRes.text().catch(() => `HTTP ${upsertRes.status}`),
          [serviceRoleKey, masterSecret]
        );
        return {
          status: 502,
          headers: ADMIN_TRIAL_POOL_NO_CACHE_HEADERS,
          body: {
            ok: false,
            code: 'SETTINGS_WRITE_FAILED',
            error: errText || `Không thể lưu cấu hình Kho API dùng thử (HTTP ${upsertRes.status}).`,
          },
        };
      }
    } catch {
      return {
        status: 502,
        headers: ADMIN_TRIAL_POOL_NO_CACHE_HEADERS,
        body: {
          ok: false,
          code: 'SETTINGS_WRITE_UNAVAILABLE',
          error: 'Không thể kết nối Supabase để lưu cấu hình Kho API dùng thử.',
        },
      };
    }
  } else {
    setLocalTrialPoolConfigOverride(nextConfig);
  }

  // Immediately clear server RAM pool cache so new keys/quotas take effect right away
  invalidateSystemKeyPoolCache();

  const admins: AdminPoolCandidateSummary[] = hasSupabaseBackend
    ? await fetchActiveAdminVaultSummaries({
        baseUrl,
        serviceRoleKey,
        masterSecret,
        fetchImpl,
      })
    : [
        {
          id: 'local-admin',
          email: auth.email || 'admin@local.dev',
          fullName: 'Local Admin',
          vaultKeyCount: 0,
        },
      ];

  const systemPoolMaskedKeys = getMaskedSystemPoolKeys(
    masterSecret,
    nextConfig.encryptedSystemKeys
  );
  const policy = await getTrialPoolPublicPolicy(env, fetchImpl);

  return {
    status: 200,
    headers: ADMIN_TRIAL_POOL_NO_CACHE_HEADERS,
    body: buildPublicConfigResponse({
      config: nextConfig,
      systemPoolMaskedKeys,
      admins,
      activeSourceResolved: policy.activeSourceResolved,
      activeSourceKeyCount: policy.availableKeyCount,
      envFallbackKeyCount,
      hasVaultMasterSecret: Boolean(masterSecret),
      mode: hasSupabaseBackend ? 'supabase' : 'local',
      savedMeta,
    }),
  };
}
