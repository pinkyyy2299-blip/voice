/**
 * Admin-only User Details Engine (Videos Exported, AI Cost & Decrypted BYOK Vault).
 *
 * Shared identically by Vercel Serverless (`api/admin-user-details.ts`) and Express (`server.ts`).
 *
 * Security invariants:
 * - Strictly requires `verifyAdminRequest(headers, env)` (`role === 'admin' && status === 'active'`).
 * - Rejects 401/403 for unauthenticated, non-admin, or locked admin callers.
 * - Validates `targetUserId` format before constructing PostgREST queries (always URL-encoded).
 * - Uses `SUPABASE_SERVICE_ROLE_KEY` via `buildSupabaseServiceHeaders` (supports `sb_secret_` & JWT).
 * - Temporarily decrypts `user_api_vault` on the server (supporting both `v2` AES-256-GCM and `v1` legacy)
 *   only to compute masked previews — never returns plaintext API keys in responses, persists them to DB,
 *   or writes them to logs.
 * - Strictly sets `Cache-Control: no-store, no-cache, must-revalidate` and `Pragma: no-cache`.
 * - Redacts `VAULT_MASTER_SECRET`, `SUPABASE_SERVICE_ROLE_KEY`, and caller tokens from any error output.
 */

import {
  cleanEnvString,
  resolveSupabasePublicEnv,
  validateSupabaseConfig,
} from '../src/utils/supabaseEnv.ts';
import { decryptVaultPayload } from '../src/utils/authCrypto.ts';
import { maskApiKey } from '../src/utils/apiKeyManager.ts';
import { verifyAdminRequest, type HeaderLookupInput } from './adminAuthGuard.ts';
import { buildSupabaseServiceHeaders, redactSupabaseSecrets } from './supabaseServerAuth.ts';
import {
  decryptServerVaultPayload,
  detectVaultEnvelopeVersion,
} from './vaultEngine.ts';
import { DEMUCS_DEFAULT_GPU_RATE_USD_PER_SEC } from './vocalRemovalEngine.ts';

export const ADMIN_DETAILS_DEFAULT_VND_PER_USD = 25_500;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOCAL_USER_ID_REGEX = /^[a-zA-Z0-9._:@-]{1,128}$/;

export const ADMIN_USER_DETAILS_NO_CACHE_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store, no-cache, must-revalidate',
  Pragma: 'no-cache',
};

export interface AdminUserProfileSnapshot {
  id: string;
  email: string;
  fullName: string;
  role: 'admin' | 'user';
  plan: 'free' | 'pro' | 'agency';
  status: 'active' | 'locked';
  expiresAt: string | null;
  createdAt: string;
  lastActiveAt: string | null;
  zeroConfigTrialUsed: number;
  zeroConfigFollowupCalls: number;
}

export interface AdminUserRecentActivityItem {
  id: string;
  action: string;
  videoDurationSec: number;
  details: string;
  createdAt: string;
}

export interface AdminUserUsageSummary {
  exportVideoCount: number;
  analyzeVideoCount: number;
  translateScriptCount: number;
  generateTtsCount: number;
  totalAiRuns: number;
  totalActions: number;
  totalVideoDurationSec: number;
  recentActivities: AdminUserRecentActivityItem[];
}

export interface AdminUserDemucsSummary {
  runs7d: number;
  runs30d: number;
  runsAll: number;
  totalAudioDurationSec: number;
  estimatedGpuSec: number;
  rateUsdPerSec: number;
  vndPerUsd: number;
  estimatedCostUsd: number;
  estimatedCostVnd: number;
}

export interface AdminUserVaultKeyItem {
  maskedKey: string;
  label: string;
  status: 'ready' | 'cooldown' | 'invalid';
  addedAt: string;
}

export interface AdminUserVaultSummary {
  vaultFormat: 'v2' | 'v1_legacy' | 'empty';
  encryptedAtRest: true;
  updatedAt: string | null;
  activeKeyId: string | null;
  autoRotateOn429: boolean;
  keys: AdminUserVaultKeyItem[];
  decryptWarning?: string;
}

export interface AdminUserDetailsPayload {
  ok: true;
  mode: 'supabase' | 'local';
  fetchedAtIso: string;
  profile: AdminUserProfileSnapshot;
  usage: AdminUserUsageSummary;
  demucs: AdminUserDemucsSummary;
  vault: AdminUserVaultSummary;
}

export interface AdminUserDetailsHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: AdminUserDetailsPayload | { ok: false; code: string; error: string };
}

export interface RawUsageLogRow {
  id?: unknown;
  action?: unknown;
  video_duration_sec?: unknown;
  detail?: unknown;
  details?: unknown;
  created_at?: unknown;
}

export interface RawVocalRemovalUsageRow {
  id?: unknown;
  created_at?: unknown;
  audio_duration_sec?: unknown;
}

/**
 * Validates `targetUserId` strictly against UUID v4/standard format in Supabase mode,
 * or safe identifier format in Local Demo Mode.
 */
export function isValidAdminTargetUserId(
  targetUserId: string,
  mode: 'supabase' | 'local'
): boolean {
  const trimmed = targetUserId.trim();
  if (!trimmed) return false;
  return mode === 'supabase' ? UUID_REGEX.test(trimmed) : LOCAL_USER_ID_REGEX.test(trimmed);
}

/**
 * Estimates T4 GPU seconds for a single Demucs vocal removal run:
 * `max(4, audioDurationSec * 0.18)` seconds.
 */
export function estimateDemucsGpuSecForAudio(audioDurationSec: number): number {
  const safeAudio =
    Number.isFinite(audioDurationSec) && audioDurationSec > 0 ? audioDurationSec : 0;
  return Math.max(4, safeAudio * 0.18);
}

/**
 * Aggregates up to 20 recent `usage_logs` rows for a single user.
 */
export function aggregateAdminUserUsageLogs(
  rows: readonly RawUsageLogRow[]
): AdminUserUsageSummary {
  let exportVideoCount = 0;
  let analyzeVideoCount = 0;
  let translateScriptCount = 0;
  let generateTtsCount = 0;
  let totalVideoDurationSec = 0;
  const recentActivities: AdminUserRecentActivityItem[] = [];

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (!row || typeof row !== 'object') continue;
    const action = typeof row.action === 'string' ? row.action.trim() : '';
    const durRaw = Number(row.video_duration_sec);
    const durationSec = Number.isFinite(durRaw) && durRaw > 0 ? Math.round(durRaw * 10) / 10 : 0;

    if (action === 'export_video') exportVideoCount += 1;
    else if (action === 'analyze_video') analyzeVideoCount += 1;
    else if (action === 'translate_script') translateScriptCount += 1;
    else if (action === 'generate_tts') generateTtsCount += 1;

    totalVideoDurationSec += durationSec;

    if (recentActivities.length < 20) {
      recentActivities.push({
        id: typeof row.id === 'string' && row.id.trim() ? row.id.trim() : `act-${i}`,
        action: action || 'unknown',
        videoDurationSec: durationSec,
        details:
          typeof row.detail === 'string'
            ? row.detail
            : typeof row.details === 'string'
              ? row.details
              : '',
        createdAt: typeof row.created_at === 'string' ? row.created_at : '',
      });
    }
  }

  return {
    exportVideoCount,
    analyzeVideoCount,
    translateScriptCount,
    generateTtsCount,
    totalAiRuns: analyzeVideoCount + translateScriptCount + generateTtsCount,
    totalActions: rows.length,
    totalVideoDurationSec: Math.round(totalVideoDurationSec * 10) / 10,
    recentActivities,
  };
}

/**
 * Aggregates `vocal_removal_usage` rows into 7d/30d/all counts, audio duration, and estimated T4 GPU cost.
 */
export function aggregateAdminUserDemucsUsage(
  rows: readonly RawVocalRemovalUsageRow[],
  nowMs: number = Date.now(),
  vndPerUsd: number = ADMIN_DETAILS_DEFAULT_VND_PER_USD
): AdminUserDemucsSummary {
  const cutoff7dMs = nowMs - 7 * 24 * 60 * 60 * 1000;
  const cutoff30dMs = nowMs - 30 * 24 * 60 * 60 * 1000;
  const safeVndRate = Number.isFinite(vndPerUsd) && vndPerUsd > 0 ? vndPerUsd : ADMIN_DETAILS_DEFAULT_VND_PER_USD;

  let runs7d = 0;
  let runs30d = 0;
  let runsAll = 0;
  let totalAudioDurationSec = 0;
  let estimatedGpuSec = 0;

  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    runsAll += 1;
    const createdAt = typeof row.created_at === 'string' ? row.created_at.trim() : '';
    const createdMs = createdAt ? Date.parse(createdAt) : NaN;
    if (Number.isFinite(createdMs)) {
      if (createdMs >= cutoff30dMs) runs30d += 1;
      if (createdMs >= cutoff7dMs) runs7d += 1;
    }

    const durRaw = Number(row.audio_duration_sec);
    const audioSec = Number.isFinite(durRaw) && durRaw > 0 ? durRaw : 0;
    totalAudioDurationSec += audioSec;
    estimatedGpuSec += estimateDemucsGpuSecForAudio(audioSec);
  }

  const roundedAudio = Math.round(totalAudioDurationSec * 10) / 10;
  const roundedGpu = Math.round(estimatedGpuSec * 100) / 100;
  const estimatedCostUsd =
    Math.round(roundedGpu * DEMUCS_DEFAULT_GPU_RATE_USD_PER_SEC * 1_000_000) / 1_000_000;
  const estimatedCostVnd = Math.round(estimatedCostUsd * safeVndRate);

  return {
    runs7d,
    runs30d,
    runsAll,
    totalAudioDurationSec: roundedAudio,
    estimatedGpuSec: roundedGpu,
    rateUsdPerSec: DEMUCS_DEFAULT_GPU_RATE_USD_PER_SEC,
    vndPerUsd: safeVndRate,
    estimatedCostUsd,
    estimatedCostVnd,
  };
}

/**
 * Normalizes a decrypted `ApiKeyState` payload into a consistent admin-ready key list.
 */
export function normalizeDecryptedVaultForAdmin(decrypted: unknown): {
  keys: AdminUserVaultKeyItem[];
  activeKeyId: string | null;
  autoRotateOn429: boolean;
} {
  if (!decrypted || typeof decrypted !== 'object' || Array.isArray(decrypted)) {
    return { keys: [], activeKeyId: null, autoRotateOn429: true };
  }
  const state = decrypted as {
    keys?: unknown;
    activeKeyId?: unknown;
    autoRotateOn429?: unknown;
  };
  const rawKeys = Array.isArray(state.keys) ? state.keys : [];
  const keys: AdminUserVaultKeyItem[] = [];
  let firstKeyId: string | null = null;

  for (let i = 0; i < rawKeys.length; i += 1) {
    const item = rawKeys[i];
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const rawKey = typeof rec.key === 'string' ? rec.key.trim() : '';
    if (!rawKey) continue;
    if (firstKeyId === null) {
      firstKeyId = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : `key-${i + 1}`;
    }
    const rawStatus = typeof rec.status === 'string' ? rec.status.trim() : '';
    const status: AdminUserVaultKeyItem['status'] =
      rawStatus === 'invalid'
        ? 'invalid'
        : rawStatus === 'cooldown' || rawStatus === 'rate_limited'
          ? 'cooldown'
          : 'ready';
    keys.push({
      maskedKey: maskApiKey(rawKey),
      label:
        typeof rec.label === 'string' && rec.label.trim()
          ? rec.label.trim()
          : `API Key #${i + 1}`,
      status,
      addedAt: typeof rec.addedAt === 'string' ? rec.addedAt : '',
    });
  }

  const activeKeyId =
    typeof state.activeKeyId === 'string' && state.activeKeyId.trim()
      ? state.activeKeyId.trim()
      : firstKeyId;

  return {
    keys,
    activeKeyId,
    autoRotateOn429: state.autoRotateOn429 !== false,
  };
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

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  fetchImpl: typeof fetch,
  timeoutMs = 12_000
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function handleAdminUserDetailsRequest(params: {
  headers: HeaderLookupInput;
  targetUserId: string;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  nowMs?: number;
}): Promise<AdminUserDetailsHttpResponse> {
  const env = params.env ?? process.env;
  const fetchImpl = params.fetchImpl ?? fetch;
  const nowMs = typeof params.nowMs === 'number' ? params.nowMs : Date.now();

  // Step 1: Strictly verify Admin caller (`role === 'admin' && status === 'active'`)
  const auth = await verifyAdminRequest(params.headers, env, fetchImpl);
  if (auth.ok === false) {
    const code =
      auth.status === 403
        ? 'FORBIDDEN'
        : auth.status === 503
          ? 'AUTH_NOT_CONFIGURED'
          : auth.status >= 500
            ? 'AUTH_UPSTREAM_ERROR'
            : 'UNAUTHORIZED';
    return {
      status: auth.status,
      headers: ADMIN_USER_DETAILS_NO_CACHE_HEADERS,
      body: {
        ok: false,
        code,
        error: auth.error,
      },
    };
  }

  // Step 2: Validate targetUserId
  const targetUserId = typeof params.targetUserId === 'string' ? params.targetUserId.trim() : '';
  if (!isValidAdminTargetUserId(targetUserId, auth.mode)) {
    return {
      status: 400,
      headers: ADMIN_USER_DETAILS_NO_CACHE_HEADERS,
      body: {
        ok: false,
        code: 'INVALID_USER_ID',
        error:
          auth.mode === 'supabase'
            ? 'Mã tài khoản (userId) không đúng định dạng UUID hợp lệ.'
            : 'Mã tài khoản (userId) không hợp lệ.',
      },
    };
  }

  // Local Dev Mode (only reachable when non-prod & Supabase unconfigured & x-local-admin-demo: 1)
  if (auth.mode === 'local') {
    return {
      status: 200,
      headers: ADMIN_USER_DETAILS_NO_CACHE_HEADERS,
      body: {
        ok: true,
        mode: 'local',
        fetchedAtIso: new Date(nowMs).toISOString(),
        profile: {
          id: targetUserId,
          email: 'local@demo.local',
          fullName: 'Local Demo Account',
          role: 'user',
          plan: 'free',
          status: 'active',
          expiresAt: null,
          createdAt: new Date(nowMs).toISOString(),
          lastActiveAt: null,
          zeroConfigTrialUsed: 0,
          zeroConfigFollowupCalls: 0,
        },
        usage: aggregateAdminUserUsageLogs([]),
        demucs: aggregateAdminUserDemucsUsage([], nowMs),
        vault: {
          vaultFormat: 'empty',
          encryptedAtRest: true,
          updatedAt: null,
          activeKeyId: null,
          autoRotateOn429: true,
          keys: [],
        },
      },
    };
  }

  // Step 3: Supabase Service-Role parallel queries for exact targetUserId
  const { supabaseUrl, supabaseAnonKey } = resolveSupabasePublicEnv(
    env as Record<string, unknown>
  );
  const supaConfig = validateSupabaseConfig(supabaseUrl, supabaseAnonKey);
  const serviceRoleKey = cleanEnvString(env.SUPABASE_SERVICE_ROLE_KEY);
  const masterSecret = cleanEnvString(env.VAULT_MASTER_SECRET);
  const callerBearer = readHeaderValue(params.headers, 'authorization').replace(/^Bearer\s+/i, '');
  const secretsToRedact = [serviceRoleKey, masterSecret, callerBearer, supaConfig.anonKey];

  if (!supaConfig.valid || !serviceRoleKey) {
    return {
      status: 503,
      headers: ADMIN_USER_DETAILS_NO_CACHE_HEADERS,
      body: {
        ok: false,
        code: 'SERVICE_ROLE_NOT_CONFIGURED',
        error: 'Máy chủ chưa cấu hình SUPABASE_SERVICE_ROLE_KEY để tra cứu chi tiết tài khoản.',
      },
    };
  }

  const baseUrl = supaConfig.url.replace(/\/+$/, '');
  const serviceHeaders = buildSupabaseServiceHeaders(serviceRoleKey);
  const encodedUserId = encodeURIComponent(targetUserId);

  const profileSelectFull =
    'id,email,full_name,role,plan,status,expires_at,created_at,last_active_at,zero_config_trial_used,zero_config_followup_calls';
  const profileSelectFallback =
    'id,email,full_name,role,plan,status,expires_at,created_at';

  const fetchProfileRow = async (): Promise<
    { ok: true; row: Record<string, unknown> | null } | { ok: false; status: number; error: string }
  > => {
    let res = await fetchWithTimeout(
      `${baseUrl}/rest/v1/profiles?id=eq.${encodedUserId}&select=${profileSelectFull}&limit=1`,
      { method: 'GET', headers: serviceHeaders },
      fetchImpl
    );
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      if (/42703|PGRST204|column|zero_config|last_active_at/i.test(errText)) {
        res = await fetchWithTimeout(
          `${baseUrl}/rest/v1/profiles?id=eq.${encodedUserId}&select=${profileSelectFallback}&limit=1`,
          { method: 'GET', headers: serviceHeaders },
          fetchImpl
        );
      } else {
        return {
          ok: false,
          status: res.status,
          error: redactSupabaseSecrets(errText || `HTTP ${res.status}`, secretsToRedact),
        };
      }
    }
    if (!res.ok) {
      const errText2 = await res.text().catch(() => '');
      return {
        ok: false,
        status: res.status,
        error: redactSupabaseSecrets(errText2 || `HTTP ${res.status}`, secretsToRedact),
      };
    }
    const rows = (await res.json().catch(() => [])) as Array<Record<string, unknown>>;
    const row = Array.isArray(rows) ? rows[0] ?? null : null;
    return { ok: true, row };
  };

  const fetchUsageRows = async (): Promise<RawUsageLogRow[]> => {
    try {
      let res = await fetchWithTimeout(
        `${baseUrl}/rest/v1/usage_logs?user_id=eq.${encodedUserId}&select=id,action,video_duration_sec,detail,created_at&order=created_at.desc&limit=20`,
        { method: 'GET', headers: serviceHeaders },
        fetchImpl
      );
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        if (/42703|PGRST204|column|detail/i.test(errText)) {
          res = await fetchWithTimeout(
            `${baseUrl}/rest/v1/usage_logs?user_id=eq.${encodedUserId}&select=id,action,video_duration_sec,created_at&order=created_at.desc&limit=20`,
            { method: 'GET', headers: serviceHeaders },
            fetchImpl
          );
        } else {
          return [];
        }
      }
      if (!res.ok) return [];
      const data = await res.json().catch(() => []);
      return Array.isArray(data) ? (data as RawUsageLogRow[]) : [];
    } catch {
      return [];
    }
  };

  const fetchDemucsRows = async (): Promise<RawVocalRemovalUsageRow[]> => {
    try {
      let res = await fetchWithTimeout(
        `${baseUrl}/rest/v1/vocal_removal_usage?user_id=eq.${encodedUserId}&select=id,created_at,audio_duration_sec&order=created_at.desc&limit=20`,
        { method: 'GET', headers: serviceHeaders },
        fetchImpl
      );
      if (!res.ok) {
        res = await fetchWithTimeout(
          `${baseUrl}/rest/v1/vocal_removal_usage?user_id=eq.${encodedUserId}&select=id,created_at&order=created_at.desc&limit=20`,
          { method: 'GET', headers: serviceHeaders },
          fetchImpl
        );
      }
      if (!res.ok) return [];
      const data = await res.json().catch(() => []);
      return Array.isArray(data) ? (data as RawVocalRemovalUsageRow[]) : [];
    } catch {
      return [];
    }
  };

  const parseNonNegativeInt = (raw: unknown): number | null => {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
      return Math.floor(raw);
    }
    if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
      const parsed = Number(raw.trim());
      return Number.isSafeInteger(parsed) ? parsed : null;
    }
    return null;
  };

  const parseNonNegativeNumber = (raw: unknown): number | null => {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
      return raw;
    }
    if (typeof raw === 'string' && /^\d+(?:\.\d+)?$/.test(raw.trim())) {
      const parsed = Number(raw.trim());
      return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
    }
    return null;
  };

  const fetchUsageSummaryRpc = async (): Promise<{
    totalExports: number | null;
    analyzeVideoCount: number | null;
    translateScriptCount: number | null;
    generateTtsCount: number | null;
    totalActions: number | null;
    totalVideoDurationSec: number | null;
    totalVocalRemovals: number | null;
    demucsRuns7d: number | null;
    demucsRuns30d: number | null;
    demucsTotalAudioDurationSec: number | null;
    demucsEstimatedGpuSec: number | null;
  } | null> => {
    try {
      const res = await fetchWithTimeout(
        `${baseUrl}/rest/v1/rpc/admin_get_user_usage_summary`,
        {
          method: 'POST',
          headers: buildSupabaseServiceHeaders(serviceRoleKey, {
            'Content-Type': 'application/json',
          }),
          body: JSON.stringify({ target_user_id: targetUserId }),
        },
        fetchImpl
      );
      if (!res.ok) {
        console.warn('[ADMIN_USER_DETAILS] admin_get_user_usage_summary RPC failed, using fallback counts', {
          status: res.status,
        });
        return null;
      }
      const data = (await res.json().catch(() => null)) as unknown;
      const row = Array.isArray(data) ? data[0] : data;
      if (!row || typeof row !== 'object') {
        console.warn('[ADMIN_USER_DETAILS] admin_get_user_usage_summary RPC returned empty payload, using fallback counts');
        return null;
      }
      const rec = row as Record<string, unknown>;
      const summary = {
        totalExports: parseNonNegativeInt(rec.total_exports),
        analyzeVideoCount: parseNonNegativeInt(rec.analyze_video_count),
        translateScriptCount: parseNonNegativeInt(rec.translate_script_count),
        generateTtsCount: parseNonNegativeInt(rec.generate_tts_count),
        totalActions: parseNonNegativeInt(rec.total_actions),
        totalVideoDurationSec: parseNonNegativeNumber(rec.total_video_duration_sec),
        totalVocalRemovals: parseNonNegativeInt(rec.total_vocal_removals),
        demucsRuns7d: parseNonNegativeInt(rec.demucs_runs_7d),
        demucsRuns30d: parseNonNegativeInt(rec.demucs_runs_30d),
        demucsTotalAudioDurationSec: parseNonNegativeNumber(rec.demucs_total_audio_duration_sec),
        demucsEstimatedGpuSec: parseNonNegativeNumber(rec.demucs_estimated_gpu_sec),
      };
      const hasAnyValue = Object.values(summary).some((v) => v !== null);
      if (!hasAnyValue) {
        console.warn('[ADMIN_USER_DETAILS] admin_get_user_usage_summary RPC missing expected counts, using fallback counts');
        return null;
      }
      return summary;
    } catch (err) {
      console.warn('[ADMIN_USER_DETAILS] admin_get_user_usage_summary RPC error, using fallback counts', {
        reason: err instanceof Error ? err.name : 'UnknownError',
      });
      return null;
    }
  };

  const fetchVaultRow = async (): Promise<{
    encrypted_keys?: unknown;
    updated_at?: unknown;
  } | null> => {
    try {
      const res = await fetchWithTimeout(
        `${baseUrl}/rest/v1/user_api_vault?user_id=eq.${encodedUserId}&select=encrypted_keys,updated_at&limit=1`,
        { method: 'GET', headers: serviceHeaders },
        fetchImpl
      );
      if (!res.ok) return null;
      const rows = (await res.json().catch(() => [])) as Array<{
        encrypted_keys?: unknown;
        updated_at?: unknown;
      }>;
      return Array.isArray(rows) ? rows[0] ?? null : null;
    } catch {
      return null;
    }
  };

  try {
    const [profileResult, usageRows, demucsRows, usageSummaryRpc, vaultRow] = await Promise.all([
      fetchProfileRow(),
      fetchUsageRows(),
      fetchDemucsRows(),
      fetchUsageSummaryRpc(),
      fetchVaultRow(),
    ]);

    if (profileResult.ok === false) {
      return {
        status: 502,
        headers: ADMIN_USER_DETAILS_NO_CACHE_HEADERS,
        body: {
          ok: false,
          code: 'PROFILE_FETCH_FAILED',
          error:
            redactSupabaseSecrets(profileResult.error, secretsToRedact) ||
            `Không thể tải hồ sơ người dùng từ Supabase (HTTP ${profileResult.status}).`,
        },
      };
    }

    if (!profileResult.row) {
      return {
        status: 404,
        headers: ADMIN_USER_DETAILS_NO_CACHE_HEADERS,
        body: {
          ok: false,
          code: 'USER_NOT_FOUND',
          error: 'Không tìm thấy tài khoản tương ứng trên hệ thống.',
        },
      };
    }

    const p = profileResult.row;
    const rawRole = typeof p.role === 'string' ? p.role.trim().toLowerCase() : '';
    const rawPlan = typeof p.plan === 'string' ? p.plan.trim().toLowerCase() : '';
    const rawStatus = typeof p.status === 'string' ? p.status.trim().toLowerCase() : '';
    const profile: AdminUserProfileSnapshot = {
      id: typeof p.id === 'string' ? p.id : targetUserId,
      email: typeof p.email === 'string' ? p.email : '',
      fullName:
        typeof p.full_name === 'string' && p.full_name.trim()
          ? p.full_name.trim()
          : (typeof p.email === 'string' ? p.email.split('@')[0] : '') || 'Người dùng',
      role: rawRole === 'admin' ? 'admin' : 'user',
      plan: rawPlan === 'agency' ? 'agency' : rawPlan === 'pro' ? 'pro' : 'free',
      status: rawStatus === 'locked' ? 'locked' : 'active',
      expiresAt:
        typeof p.expires_at === 'string' && p.expires_at.trim() ? p.expires_at.trim() : null,
      createdAt:
        typeof p.created_at === 'string' && p.created_at.trim()
          ? p.created_at.trim()
          : new Date(nowMs).toISOString(),
      lastActiveAt:
        typeof p.last_active_at === 'string' && p.last_active_at.trim()
          ? p.last_active_at.trim()
          : null,
      zeroConfigTrialUsed: Math.max(0, Number(p.zero_config_trial_used) || 0),
      zeroConfigFollowupCalls: Math.max(0, Number(p.zero_config_followup_calls) || 0),
    };

    // Decrypt vault strictly in-memory on server (v2 AES-256-GCM or v1 legacy)
    let vault: AdminUserVaultSummary = {
      vaultFormat: 'empty',
      encryptedAtRest: true,
      updatedAt:
        vaultRow && typeof vaultRow.updated_at === 'string' ? vaultRow.updated_at : null,
      activeKeyId: null,
      autoRotateOn429: true,
      keys: [],
    };

    const rawEncrypted =
      vaultRow && typeof vaultRow.encrypted_keys === 'string'
        ? vaultRow.encrypted_keys.trim()
        : '';

    if (rawEncrypted) {
      const version = detectVaultEnvelopeVersion(rawEncrypted);
      if (version === 'v2') {
        if (!masterSecret) {
          vault = {
            ...vault,
            vaultFormat: 'v2',
            decryptWarning:
              'Máy chủ chưa cấu hình VAULT_MASTER_SECRET nên chưa thể giải mã Kho API Key v2.',
          };
        } else {
          const decryptedV2 = decryptServerVaultPayload<Record<string, unknown>>(
            masterSecret,
            targetUserId,
            rawEncrypted
          );
          if (!decryptedV2) {
            vault = {
              ...vault,
              vaultFormat: 'v2',
              decryptWarning:
                'Không thể giải mã Kho API Key v2 (VAULT_MASTER_SECRET không khớp hoặc dữ liệu bị lỗi).',
            };
          } else {
            const normalized = normalizeDecryptedVaultForAdmin(decryptedV2);
            vault = {
              vaultFormat: 'v2',
              encryptedAtRest: true,
              updatedAt: vault.updatedAt,
              ...normalized,
            };
          }
        }
      } else if (version === 'v1') {
        const decryptedV1 = await decryptVaultPayload<Record<string, unknown>>(
          targetUserId,
          rawEncrypted
        );
        if (!decryptedV1) {
          vault = {
            ...vault,
            vaultFormat: 'v1_legacy',
            decryptWarning: 'Không thể giải mã Kho API Key định dạng v1 cũ của tài khoản này.',
          };
        } else {
          const normalized = normalizeDecryptedVaultForAdmin(decryptedV1);
          vault = {
            vaultFormat: 'v1_legacy',
            encryptedAtRest: true,
            updatedAt: vault.updatedAt,
            ...normalized,
          };
        }
      } else {
        vault = {
          ...vault,
          vaultFormat: 'empty',
          decryptWarning: 'Định dạng dữ liệu mã hóa trong user_api_vault không hợp lệ.',
        };
      }
    }

    const usage = aggregateAdminUserUsageLogs(usageRows);
    const demucs = aggregateAdminUserDemucsUsage(demucsRows, nowMs);
    if (usageSummaryRpc) {
      if (usageSummaryRpc.totalExports !== null) {
        usage.exportVideoCount = usageSummaryRpc.totalExports;
      }
      if (usageSummaryRpc.analyzeVideoCount !== null) {
        usage.analyzeVideoCount = usageSummaryRpc.analyzeVideoCount;
      }
      if (usageSummaryRpc.translateScriptCount !== null) {
        usage.translateScriptCount = usageSummaryRpc.translateScriptCount;
      }
      if (usageSummaryRpc.generateTtsCount !== null) {
        usage.generateTtsCount = usageSummaryRpc.generateTtsCount;
      }
      usage.totalAiRuns =
        usage.analyzeVideoCount + usage.translateScriptCount + usage.generateTtsCount;
      if (usageSummaryRpc.totalActions !== null) {
        usage.totalActions = usageSummaryRpc.totalActions;
      }
      if (usageSummaryRpc.totalVideoDurationSec !== null) {
        usage.totalVideoDurationSec = Math.round(usageSummaryRpc.totalVideoDurationSec * 10) / 10;
      }

      if (usageSummaryRpc.totalVocalRemovals !== null) {
        demucs.runsAll = usageSummaryRpc.totalVocalRemovals;
      }
      if (usageSummaryRpc.demucsRuns7d !== null) {
        demucs.runs7d = usageSummaryRpc.demucsRuns7d;
      }
      if (usageSummaryRpc.demucsRuns30d !== null) {
        demucs.runs30d = usageSummaryRpc.demucsRuns30d;
      }
      if (usageSummaryRpc.demucsTotalAudioDurationSec !== null) {
        demucs.totalAudioDurationSec =
          Math.round(usageSummaryRpc.demucsTotalAudioDurationSec * 10) / 10;
      }
      if (usageSummaryRpc.demucsEstimatedGpuSec !== null) {
        demucs.estimatedGpuSec = Math.round(usageSummaryRpc.demucsEstimatedGpuSec * 100) / 100;
        demucs.estimatedCostUsd =
          Math.round(demucs.estimatedGpuSec * demucs.rateUsdPerSec * 1_000_000) / 1_000_000;
        demucs.estimatedCostVnd = Math.round(demucs.estimatedCostUsd * demucs.vndPerUsd);
      }
    }

    return {
      status: 200,
      headers: ADMIN_USER_DETAILS_NO_CACHE_HEADERS,
      body: {
        ok: true,
        mode: 'supabase',
        fetchedAtIso: new Date(nowMs).toISOString(),
        profile,
        usage,
        demucs,
        vault,
      },
    };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    return {
      status: 502,
      headers: ADMIN_USER_DETAILS_NO_CACHE_HEADERS,
      body: {
        ok: false,
        code: 'ADMIN_USER_DETAILS_ERROR',
        error:
          redactSupabaseSecrets(rawMsg, secretsToRedact) ||
          'Lỗi kết nối khi tổng hợp chi tiết tài khoản.',
      },
    };
  }
}
