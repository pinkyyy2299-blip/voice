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

import { GoogleGenAI } from '@google/genai';
import {
  cleanEnvString,
  resolveSupabasePublicEnv,
  validateSupabaseConfig,
} from '../src/utils/supabaseEnv.ts';
import { verifyAdminRequest, type HeaderLookupInput } from './adminAuthGuard.ts';
import { ZERO_QUOTA_LIMIT_REGEX } from '../src/utils/geminiModelSelector.ts';
import { buildSupabaseServiceHeaders, redactSupabaseSecrets } from './supabaseServerAuth.ts';
import {
  DEFAULT_TRIAL_KEY_POOL_CONFIG,
  TRIAL_POOL_SETTING_ID,
  clearSystemKeyCooldownsInSupabase,
  decryptUserVaultActiveKeys,
  encryptSystemPoolKeysBundle,
  extractEnvFallbackKeys,
  getLocalTrialPoolConfigOverride,
  getMaskedSystemPoolKeys,
  getResolvedSystemPoolEntriesForAdminProbe,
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

export const ADMIN_TRIAL_POOL_PROBE_MODEL = 'gemini-3.8-flash';
export const ADMIN_TRIAL_POOL_PROBE_FALLBACK_MODEL = 'gemini-3.5-flash-lite';
export const ADMIN_TRIAL_POOL_PROBE_TTS_MODEL = 'gemini-3.8-flash-tts';
export const ADMIN_TRIAL_POOL_PROBE_MODELS = [
  ADMIN_TRIAL_POOL_PROBE_MODEL,
  ADMIN_TRIAL_POOL_PROBE_FALLBACK_MODEL,
  ADMIN_TRIAL_POOL_PROBE_TTS_MODEL,
] as const;
export const ADMIN_TRIAL_POOL_PROBE_MAX_KEYS = 5;
const ADMIN_TRIAL_POOL_PROBE_TIMEOUT_MS = 8_000;

export type AdminPoolProbeQuotaType =
  | 'ok'
  | 'rpm_429'
  | 'rpd_429'
  | 'limit_zero'
  | 'invalid'
  | 'error';

export interface AdminPoolProbeModelStatus {
  model: string;
  httpStatus: number;
  quotaType: AdminPoolProbeQuotaType;
  shortReason: string;
}

export interface AdminPoolProbeResultItem {
  maskedKey: string;
  label: string;
  httpStatus: number;
  quotaType: AdminPoolProbeQuotaType;
  shortReason: string;
  modelUsed?: string;
  fallbackModelResult?: AdminPoolProbeModelStatus;
  ttsModelResult?: AdminPoolProbeModelStatus;
}

export type AdminPoolSingleKeyProbeFn = (
  apiKey: string,
  model: string
) => Promise<{ ok: true; httpStatus?: number } | { ok: false; httpStatus: number; rawMessage: string }>;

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

function sanitizeProbeReason(raw: string, secretsToRedact: readonly string[]): string {
  let clean = (raw || '').replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  for (const secret of secretsToRedact) {
    const trimmed = secret.trim();
    if (trimmed.length >= 8) {
      clean = clean.split(trimmed).join('[REDACTED]');
    }
  }
  clean = clean
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, '[REDACTED]')
    .replace(/AQ\.[0-9A-Za-z._-]{8,}/g, '[REDACTED]')
    .replace(/key=[^&\s"']+/gi, 'key=[REDACTED]');
  return clean.slice(0, 160);
}

function extractProbeHttpStatus(err: unknown, rawMessage: string): number {
  if (err && typeof err === 'object') {
    const rec = err as Record<string, unknown>;
    if (typeof rec.status === 'number' && rec.status >= 100 && rec.status < 600) {
      return rec.status;
    }
    if (typeof rec.code === 'number' && rec.code >= 100 && rec.code < 600) {
      return rec.code;
    }
  }
  const match = rawMessage.match(/"code"\s*:\s*(\d{3})\b|\bHTTP\s+(\d{3})\b|\bstatus\s*[:=]\s*(\d{3})\b/i);
  const num = Number(match?.[1] || match?.[2] || match?.[3]);
  if (Number.isFinite(num) && num >= 400 && num < 600) return num;
  if (/RESOURCE_EXHAUSTED|quota|rate limit/i.test(rawMessage)) return 429;
  if (/API_KEY_INVALID|API key not valid/i.test(rawMessage)) return 400;
  if (/PERMISSION_DENIED/i.test(rawMessage)) return 403;
  return 500;
}

function classifyProbeFailure(
  httpStatus: number,
  rawMessage: string,
  secretsToRedact: readonly string[]
): { httpStatus: number; quotaType: AdminPoolProbeQuotaType; shortReason: string } {
  const safeReason = sanitizeProbeReason(rawMessage, secretsToRedact);
  if (ZERO_QUOTA_LIMIT_REGEX.test(rawMessage)) {
    return {
      httpStatus: httpStatus || 429,
      quotaType: 'limit_zero',
      shortReason: safeReason || 'Model trả về limit: 0 / quota_limit_value: 0 (không cấp hạn mức miễn phí).',
    };
  }
  if (httpStatus === 429 || /RESOURCE_EXHAUSTED|quota|rate limit/i.test(rawMessage)) {
    if (/PerDay|GenerateRequestsPerDay|daily\s*quota|quota.*per\s*day|requests\s*per\s*day/i.test(rawMessage)) {
      return {
        httpStatus: 429,
        quotaType: 'rpd_429',
        shortReason: safeReason || 'Hết hạn mức ngày (RPD 429).',
      };
    }
    return {
      httpStatus: 429,
      quotaType: 'rpm_429',
      shortReason: safeReason || 'Chạm giới hạn phút (RPM/TPM 429).',
    };
  }
  if (
    httpStatus === 401 ||
    httpStatus === 403 ||
    (httpStatus === 400 && /API_KEY_INVALID|API key not valid|INVALID_ARGUMENT.*key/i.test(rawMessage)) ||
    /API_KEY_INVALID|API key not valid|API_KEY_SERVICE_BLOCKED|PERMISSION_DENIED/i.test(rawMessage)
  ) {
    return {
      httpStatus: httpStatus || 403,
      quotaType: 'invalid',
      shortReason: safeReason || 'API Key không hợp lệ hoặc bị từ chối quyền.',
    };
  }
  return {
    httpStatus: httpStatus || 500,
    quotaType: 'error',
    shortReason: safeReason || 'Lỗi phản hồi hoặc quá thời gian chờ.',
  };
}

async function defaultProbeSingleGeminiKey(
  apiKey: string,
  model: string
): Promise<{ ok: true; httpStatus?: number } | { ok: false; httpStatus: number; rawMessage: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ADMIN_TRIAL_POOL_PROBE_TIMEOUT_MS);
  try {
    const ai = new GoogleGenAI({
      apiKey: apiKey.trim(),
      apiVersion: 'v1beta',
      httpOptions: {
        headers: { 'User-Agent': 'aistudio-build' },
      },
    });
    const isTtsProbe = model.toLowerCase().includes('-tts');
    if (isTtsProbe) {
      await ai.models.generateContent({
        model,
        contents: [{ role: 'user', parts: [{ text: 'OK' }] }],
        config: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: {
                voiceName: 'Kore',
              },
            },
          },
          abortSignal: controller.signal,
        },
      });
    } else {
      await ai.models.generateContent({
        model,
        contents: 'OK',
        config: {
          maxOutputTokens: 4,
          abortSignal: controller.signal,
        },
      });
    }
    return { ok: true, httpStatus: 200 };
  } catch (err) {
    if (controller.signal.aborted) {
      return { ok: false, httpStatus: 504, rawMessage: 'Quá thời gian chờ 8 giây khi gọi Gemini.' };
    }
    const rawMessage = err instanceof Error ? err.message : String(err ?? 'Unknown error');
    const httpStatus = extractProbeHttpStatus(err, rawMessage);
    return { ok: false, httpStatus, rawMessage };
  } finally {
    clearTimeout(timer);
  }
}

function pickRandomSample<T>(
  items: readonly T[],
  maxCount: number,
  randomFn: () => number
): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const r = randomFn();
    const safeR = Number.isFinite(r) && r >= 0 ? r % 1 : 0;
    const j = Math.floor(safeR * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.slice(0, Math.max(0, maxCount));
}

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
      guideVideoUrl: config.guideVideoUrl,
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
  probeSingleKey?: AdminPoolSingleKeyProbeFn;
  random?: () => number;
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

  // POST { action: 'reset-cooldowns' }: Clear stale long-term cooldowns in Supabase & server RAM
  if (method === 'POST' && bodyObj.action === 'reset-cooldowns') {
    await clearSystemKeyCooldownsInSupabase(env, fetchImpl);
    const policy = await getTrialPoolPublicPolicy(env, fetchImpl);
    return {
      status: 200,
      headers: ADMIN_TRIAL_POOL_NO_CACHE_HEADERS,
      body: {
        ok: true,
        action: 'reset-cooldowns',
        cleared: true,
        availableKeyCount: policy.availableKeyCount,
        readyKeyCount: policy.readyKeyCount,
      },
    };
  }

  // POST { action: 'probe' }: Live-probe up to 5 random keys from the active shared pool
  // against `gemini-3.8-flash` (Text), immediately fallback to `gemini-3.5-flash-lite` on 429/404,
  // AND check `gemini-3.8-flash-tts` (TTS) on every non-invalid key so Admin sees real Text + TTS health.
  if (method === 'POST' && bodyObj.action === 'probe') {
    const resolved = await getResolvedSystemPoolEntriesForAdminProbe(env, fetchImpl);
    const probeFn = params.probeSingleKey ?? defaultProbeSingleGeminiKey;
    const randomFn = params.random ?? Math.random;
    const sampled = pickRandomSample(
      resolved.entries,
      ADMIN_TRIAL_POOL_PROBE_MAX_KEYS,
      randomFn
    );
    const secretsToRedact = [
      serviceRoleKey,
      masterSecret,
      ...sampled.map((s) => s.apiKey),
    ].filter(Boolean);

    const probeTtsForKey = async (apiKey: string): Promise<AdminPoolProbeModelStatus> => {
      const ttsRes = await probeFn(apiKey, ADMIN_TRIAL_POOL_PROBE_TTS_MODEL);
      if (ttsRes.ok) {
        return {
          model: ADMIN_TRIAL_POOL_PROBE_TTS_MODEL,
          httpStatus: ttsRes.httpStatus ?? 200,
          quotaType: 'ok',
          shortReason: `TTS OK (${ADMIN_TRIAL_POOL_PROBE_TTS_MODEL})`,
        };
      }
      const ttsClassified = classifyProbeFailure(
        ttsRes.httpStatus,
        ttsRes.rawMessage,
        secretsToRedact
      );
      return {
        model: ADMIN_TRIAL_POOL_PROBE_TTS_MODEL,
        httpStatus: ttsClassified.httpStatus,
        quotaType: ttsClassified.quotaType,
        shortReason: ttsClassified.shortReason,
      };
    };

    const formatTtsSuffix = (ttsStatus?: AdminPoolProbeModelStatus): string => {
      if (!ttsStatus) return '';
      return ttsStatus.quotaType === 'ok'
        ? ' | TTS 3.8: OK'
        : ` | TTS 3.8: ${ttsStatus.httpStatus}/${ttsStatus.quotaType}`;
    };

    const results: AdminPoolProbeResultItem[] = await Promise.all(
      sampled.map(async (entry): Promise<AdminPoolProbeResultItem> => {
        const primaryRes = await probeFn(entry.apiKey, ADMIN_TRIAL_POOL_PROBE_MODEL);
        if (primaryRes.ok) {
          const ttsModelResult = await probeTtsForKey(entry.apiKey);
          return {
            maskedKey: entry.maskedKey,
            label: entry.label,
            httpStatus: primaryRes.httpStatus ?? 200,
            quotaType: 'ok',
            modelUsed: ADMIN_TRIAL_POOL_PROBE_MODEL,
            shortReason: sanitizeProbeReason(
              `Text OK (${ADMIN_TRIAL_POOL_PROBE_MODEL})${formatTtsSuffix(ttsModelResult)}`,
              secretsToRedact
            ),
            ttsModelResult,
          };
        }
        const primaryClassified = classifyProbeFailure(
          primaryRes.httpStatus,
          primaryRes.rawMessage,
          secretsToRedact
        );

        const shouldProbeFallbackModel =
          primaryClassified.httpStatus === 429 ||
          primaryClassified.httpStatus === 404 ||
          primaryClassified.quotaType === 'rpm_429' ||
          primaryClassified.quotaType === 'rpd_429' ||
          primaryClassified.quotaType === 'limit_zero';

        if (shouldProbeFallbackModel) {
          const [fallbackRes, ttsModelResult] = await Promise.all([
            probeFn(entry.apiKey, ADMIN_TRIAL_POOL_PROBE_FALLBACK_MODEL),
            probeTtsForKey(entry.apiKey),
          ]);
          if (fallbackRes.ok) {
            const fallbackStatus: AdminPoolProbeModelStatus = {
              model: ADMIN_TRIAL_POOL_PROBE_FALLBACK_MODEL,
              httpStatus: fallbackRes.httpStatus ?? 200,
              quotaType: 'ok',
              shortReason: `Phản hồi tốt (${ADMIN_TRIAL_POOL_PROBE_FALLBACK_MODEL})`,
            };
            return {
              maskedKey: entry.maskedKey,
              label: entry.label,
              httpStatus: fallbackStatus.httpStatus,
              quotaType: 'ok',
              modelUsed: ADMIN_TRIAL_POOL_PROBE_FALLBACK_MODEL,
              shortReason: sanitizeProbeReason(
                `${ADMIN_TRIAL_POOL_PROBE_MODEL} (${primaryClassified.httpStatus}/${primaryClassified.quotaType}) → OK trên ${ADMIN_TRIAL_POOL_PROBE_FALLBACK_MODEL}${formatTtsSuffix(ttsModelResult)}`,
                secretsToRedact
              ),
              fallbackModelResult: fallbackStatus,
              ttsModelResult,
            };
          }
          const fallbackClassified = classifyProbeFailure(
            fallbackRes.httpStatus,
            fallbackRes.rawMessage,
            secretsToRedact
          );
          const fallbackStatus: AdminPoolProbeModelStatus = {
            model: ADMIN_TRIAL_POOL_PROBE_FALLBACK_MODEL,
            httpStatus: fallbackClassified.httpStatus,
            quotaType: fallbackClassified.quotaType,
            shortReason: fallbackClassified.shortReason,
          };
          return {
            maskedKey: entry.maskedKey,
            label: entry.label,
            httpStatus: primaryClassified.httpStatus,
            quotaType: primaryClassified.quotaType,
            modelUsed: ADMIN_TRIAL_POOL_PROBE_MODEL,
            shortReason: sanitizeProbeReason(
              `3.8-flash: ${primaryClassified.shortReason} | 3.5-lite: ${fallbackClassified.httpStatus}/${fallbackClassified.quotaType}${formatTtsSuffix(ttsModelResult)}`,
              secretsToRedact
            ),
            fallbackModelResult: fallbackStatus,
            ttsModelResult,
          };
        }

        const ttsModelResult =
          primaryClassified.quotaType !== 'invalid'
            ? await probeTtsForKey(entry.apiKey)
            : undefined;

        return {
          maskedKey: entry.maskedKey,
          label: entry.label,
          httpStatus: primaryClassified.httpStatus,
          quotaType: primaryClassified.quotaType,
          modelUsed: ADMIN_TRIAL_POOL_PROBE_MODEL,
          shortReason: sanitizeProbeReason(
            `${primaryClassified.shortReason}${formatTtsSuffix(ttsModelResult)}`,
            secretsToRedact
          ),
          ...(ttsModelResult ? { ttsModelResult } : {}),
        };
      })
    );

    const summary: Record<AdminPoolProbeQuotaType, number> = {
      ok: 0,
      rpm_429: 0,
      rpd_429: 0,
      limit_zero: 0,
      invalid: 0,
      error: 0,
    };
    const ttsSummary: Record<AdminPoolProbeQuotaType, number> = {
      ok: 0,
      rpm_429: 0,
      rpd_429: 0,
      limit_zero: 0,
      invalid: 0,
      error: 0,
    };
    const workingByModel: Record<string, number> = {
      [ADMIN_TRIAL_POOL_PROBE_MODEL]: 0,
      [ADMIN_TRIAL_POOL_PROBE_FALLBACK_MODEL]: 0,
      [ADMIN_TRIAL_POOL_PROBE_TTS_MODEL]: 0,
    };
    for (const item of results) {
      summary[item.quotaType] += 1;
      if (item.quotaType === 'ok' && item.modelUsed) {
        workingByModel[item.modelUsed] = (workingByModel[item.modelUsed] ?? 0) + 1;
      }
      if (item.ttsModelResult) {
        ttsSummary[item.ttsModelResult.quotaType] += 1;
        if (item.ttsModelResult.quotaType === 'ok') {
          workingByModel[ADMIN_TRIAL_POOL_PROBE_TTS_MODEL] =
            (workingByModel[ADMIN_TRIAL_POOL_PROBE_TTS_MODEL] ?? 0) + 1;
        }
      } else if (item.quotaType === 'invalid') {
        ttsSummary.invalid += 1;
      }
    }

    return {
      status: 200,
      headers: ADMIN_TRIAL_POOL_NO_CACHE_HEADERS,
      body: {
        ok: true,
        action: 'probe',
        model: ADMIN_TRIAL_POOL_PROBE_MODEL,
        modelsProbed: [...ADMIN_TRIAL_POOL_PROBE_MODELS],
        workingByModel,
        ttsSummary,
        probedAt: new Date().toISOString(),
        enabled: resolved.enabled,
        activeSourceResolved: resolved.activeSourceResolved,
        totalPoolKeys: resolved.totalPoolKeys,
        probedCount: results.length,
        summary,
        results,
      },
    };
  }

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
    guideVideoUrl:
      'guideVideoUrl' in bodyObj
        ? bodyObj.guideVideoUrl
        : currentConfig.guideVideoUrl,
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

  // Immediately clear server RAM pool cache and best-effort purge stale DB cooldowns so new keys/quotas take effect right away
  invalidateSystemKeyPoolCache();
  await clearSystemKeyCooldownsInSupabase(env, fetchImpl);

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
