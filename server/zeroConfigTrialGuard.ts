/**
 * Server-side 0-Config Trial Guard (3 free short videos <= 60s without personal API key).
 *
 * Security invariants:
 * - Only activates when server has `GEMINI_API_KEY` configured.
 * - Never trusts client `localStorage` or client-supplied counters.
 * - Enforces the 3-video limit strictly on the backend:
 *   - Supabase Mode: atomic RPC `public.consume_zero_config_trial` backed by
 *     `public.profiles.zero_config_trial_used` (with service-role REST fallback).
 *   - Local Dev Mode (no Supabase): server-side RAM Map keyed by `userId`.
 * - Personal BYOK keys (`x-gemini-api-key`) and active Admin accounts bypass trial limits.
 */

import {
  cleanEnvString,
  resolveSupabasePublicEnv,
  validateSupabaseConfig,
} from '../src/utils/supabaseEnv.ts';
import type { ActiveUserAuthSuccess } from './adminAuthGuard.ts';
import { buildSupabaseServiceHeaders } from './supabaseServerAuth.ts';

export const ZERO_CONFIG_MAX_VIDEOS = 3;
export const ZERO_CONFIG_MAX_DURATION_SEC = 60;
export const ZERO_CONFIG_GRACE_MINUTES = 30;
export const ZERO_CONFIG_MAX_FOLLOWUP_CALLS = 60;
export const ZERO_CONFIG_MAX_MISSING_DURATION_PAYLOAD_BYTES = Math.round(4.5 * 1024 * 1024);

export interface ZeroConfigTrialStatus {
  enabled: boolean;
  limit: number;
  maxDurationSec: number;
  used: number;
  remaining: number;
  exhausted: boolean;
  exempt: boolean;
}

export type ZeroConfigAccessResult =
  | {
      allowed: true;
      bypassed: boolean;
      used: number;
      remaining: number;
      limit: number;
      maxDurationSec: number;
    }
  | {
      allowed: false;
      status: 403 | 501 | 502;
      code:
        | 'ZERO_CONFIG_DISABLED'
        | 'ZERO_CONFIG_TRIAL_EXHAUSTED'
        | 'ZERO_CONFIG_DURATION_EXCEEDED'
        | 'ZERO_CONFIG_UPSTREAM_ERROR';
      error: string;
      trialUsed: number;
      trialLimit: number;
      maxDurationSec: number;
    };

export interface EnforceZeroConfigParams {
  auth: ActiveUserAuthSuccess;
  customApiKey: string | null;
  consumeSlot: boolean;
  jobId?: string | null;
  videoDurationSec?: number | null;
  /** Raw media payload size in bytes (used as fallback ceiling when media duration is missing/invalid). */
  payloadBytes?: number | null;
  /** True for media-consuming routes (`analyze-media`, `transcribe-media`). */
  isMediaRoute?: boolean;
  env?: Record<string, string | undefined>;
  nowMs?: number;
  fetchImpl?: typeof fetch;
}

interface LocalTrialRecord {
  used: number;
  followupCalls: number;
  activeJobId: string | null;
  activeJobExpiresAtMs: number;
}

const localZeroConfigStore = new Map<string, LocalTrialRecord>();

export function resetZeroConfigLocalStoreForTesting(): void {
  localZeroConfigStore.clear();
}

export function hasServerGeminiKey(
  env: Record<string, string | undefined> = process.env
): boolean {
  return Boolean(cleanEnvString(env.GEMINI_API_KEY));
}

function sanitizeJobId(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/[^a-zA-Z0-9._:-]/g, '');
  if (!trimmed) return null;
  return trimmed.slice(0, 80);
}

function consumeLocalTrialSlot(params: {
  userId: string;
  jobId: string | null;
  consumeSlot: boolean;
  nowMs: number;
}): { allowed: boolean; used: number; remaining: number } {
  const { userId, jobId, consumeSlot, nowMs } = params;
  const graceMs = ZERO_CONFIG_GRACE_MINUTES * 60 * 1000;
  const rec: LocalTrialRecord = localZeroConfigStore.get(userId) ?? {
    used: 0,
    followupCalls: 0,
    activeJobId: null,
    activeJobExpiresAtMs: 0,
  };

  const withinGrace = rec.activeJobExpiresAtMs > nowMs;
  const matchesActiveJob = Boolean(jobId && rec.activeJobId && rec.activeJobId === jobId && withinGrace);

  if (consumeSlot) {
    if (matchesActiveJob) {
      rec.activeJobExpiresAtMs = nowMs + graceMs;
      localZeroConfigStore.set(userId, rec);
      return {
        allowed: true,
        used: rec.used,
        remaining: Math.max(0, ZERO_CONFIG_MAX_VIDEOS - rec.used),
      };
    }

    if (rec.used >= ZERO_CONFIG_MAX_VIDEOS) {
      return {
        allowed: false,
        used: rec.used,
        remaining: 0,
      };
    }

    rec.used += 1;
    rec.activeJobId = jobId ?? `job_${nowMs}`;
    rec.activeJobExpiresAtMs = nowMs + graceMs;
    localZeroConfigStore.set(userId, rec);
    return {
      allowed: true,
      used: rec.used,
      remaining: Math.max(0, ZERO_CONFIG_MAX_VIDEOS - rec.used),
    };
  }

  // Follow-up stage (TTS / Auto-Cast / Speaker Detect):
  // Enforce hard follow-up ceiling first so 0-Config cannot be abused to burn server GEMINI_API_KEY.
  if (rec.followupCalls >= ZERO_CONFIG_MAX_FOLLOWUP_CALLS) {
    return {
      allowed: false,
      used: rec.used,
      remaining: 0,
    };
  }

  // Allow if user still has remaining quota OR is finishing their active video within grace window.
  if (rec.used < ZERO_CONFIG_MAX_VIDEOS || matchesActiveJob || withinGrace) {
    rec.followupCalls += 1;
    localZeroConfigStore.set(userId, rec);
    return {
      allowed: true,
      used: rec.used,
      remaining: Math.max(0, ZERO_CONFIG_MAX_VIDEOS - rec.used),
    };
  }

  return {
    allowed: false,
    used: rec.used,
    remaining: 0,
  };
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

/**
 * Returns the authenticated user's current 0-Config trial balance directly from backend storage.
 */
export async function getZeroConfigTrialStatus(
  auth: ActiveUserAuthSuccess,
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<ZeroConfigTrialStatus> {
  const enabled = hasServerGeminiKey(env);
  const exempt = auth.role === 'admin';

  if (!enabled) {
    return {
      enabled: false,
      limit: ZERO_CONFIG_MAX_VIDEOS,
      maxDurationSec: ZERO_CONFIG_MAX_DURATION_SEC,
      used: 0,
      remaining: 0,
      exhausted: true,
      exempt,
    };
  }

  if (exempt) {
    return {
      enabled: true,
      limit: ZERO_CONFIG_MAX_VIDEOS,
      maxDurationSec: ZERO_CONFIG_MAX_DURATION_SEC,
      used: 0,
      remaining: ZERO_CONFIG_MAX_VIDEOS,
      exhausted: false,
      exempt: true,
    };
  }

  if (auth.mode === 'local') {
    const rec = localZeroConfigStore.get(auth.userId);
    const used = rec ? Math.max(0, rec.used) : 0;
    const remaining = Math.max(0, ZERO_CONFIG_MAX_VIDEOS - used);
    return {
      enabled: true,
      limit: ZERO_CONFIG_MAX_VIDEOS,
      maxDurationSec: ZERO_CONFIG_MAX_DURATION_SEC,
      used,
      remaining,
      exhausted: remaining <= 0,
      exempt: false,
    };
  }

  const { supabaseUrl, supabaseAnonKey } = resolveSupabasePublicEnv(
    env as Record<string, unknown>
  );
  const supaConfig = validateSupabaseConfig(supabaseUrl, supabaseAnonKey);
  const serviceRoleKey = cleanEnvString(env.SUPABASE_SERVICE_ROLE_KEY);

  if (!supaConfig.valid || !serviceRoleKey) {
    const rec = localZeroConfigStore.get(auth.userId);
    const used = rec ? Math.max(0, rec.used) : 0;
    const remaining = Math.max(0, ZERO_CONFIG_MAX_VIDEOS - used);
    return {
      enabled: true,
      limit: ZERO_CONFIG_MAX_VIDEOS,
      maxDurationSec: ZERO_CONFIG_MAX_DURATION_SEC,
      used,
      remaining,
      exhausted: remaining <= 0,
      exempt: false,
    };
  }

  const baseUrl = supaConfig.url.replace(/\/+$/, '');
  try {
    const res = await fetchWithTimeout(
      fetchImpl,
      `${baseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(auth.userId)}&select=zero_config_trial_used`,
      {
        method: 'GET',
        headers: buildSupabaseServiceHeaders(serviceRoleKey),
      }
    );

    if (res.ok) {
      const rows = (await res.json().catch(() => [])) as
        | Array<{ zero_config_trial_used?: unknown }>
        | { zero_config_trial_used?: unknown };
      const row = Array.isArray(rows) ? rows[0] : rows;
      const rawUsed =
        typeof row?.zero_config_trial_used === 'number' &&
        Number.isFinite(row.zero_config_trial_used)
          ? Math.max(0, Math.floor(row.zero_config_trial_used))
          : 0;
      const remaining = Math.max(0, ZERO_CONFIG_MAX_VIDEOS - rawUsed);
      return {
        enabled: true,
        limit: ZERO_CONFIG_MAX_VIDEOS,
        maxDurationSec: ZERO_CONFIG_MAX_DURATION_SEC,
        used: rawUsed,
        remaining,
        exhausted: remaining <= 0,
        exempt: false,
      };
    }
  } catch {
    // Fall back to server RAM store if Supabase query temporarily fails
  }

  const fallbackRec = localZeroConfigStore.get(auth.userId);
  const used = fallbackRec ? Math.max(0, fallbackRec.used) : 0;
  const remaining = Math.max(0, ZERO_CONFIG_MAX_VIDEOS - used);
  return {
    enabled: true,
    limit: ZERO_CONFIG_MAX_VIDEOS,
    maxDurationSec: ZERO_CONFIG_MAX_DURATION_SEC,
    used,
    remaining,
    exhausted: remaining <= 0,
    exempt: false,
  };
}

/**
 * Enforces backend 0-Config trial limits for requests that do NOT provide a personal `x-gemini-api-key`.
 */
export async function enforceZeroConfigTrialAccess(
  params: EnforceZeroConfigParams
): Promise<ZeroConfigAccessResult> {
  const {
    auth,
    customApiKey,
    consumeSlot,
    videoDurationSec,
    payloadBytes,
    isMediaRoute,
    env = process.env,
    nowMs = Date.now(),
    fetchImpl = fetch,
  } = params;
  const safeJobId = sanitizeJobId(params.jobId);

  // 1. Personal BYOK key or active Admin always bypasses 0-Config trial caps
  if (customApiKey?.trim() || auth.role === 'admin') {
    return {
      allowed: true,
      bypassed: true,
      used: 0,
      remaining: ZERO_CONFIG_MAX_VIDEOS,
      limit: ZERO_CONFIG_MAX_VIDEOS,
      maxDurationSec: ZERO_CONFIG_MAX_DURATION_SEC,
    };
  }

  // 2. 0-Config trial is ONLY enabled when server has GEMINI_API_KEY
  if (!hasServerGeminiKey(env)) {
    return {
      allowed: false,
      status: 501,
      code: 'ZERO_CONFIG_DISABLED',
      error:
        'Máy chủ chưa bật chế độ dùng thử không cần Key. Vui lòng thêm Gemini API Key miễn phí của bạn trong 60 giây.',
      trialUsed: ZERO_CONFIG_MAX_VIDEOS,
      trialLimit: ZERO_CONFIG_MAX_VIDEOS,
      maxDurationSec: ZERO_CONFIG_MAX_DURATION_SEC,
    };
  }

  // 3. Enforce <= 60s duration ceiling (or <= 4.5 MB payload fallback on media routes when duration is missing/invalid) BEFORE burning any trial slot
  const hasValidDuration =
    typeof videoDurationSec === 'number' &&
    Number.isFinite(videoDurationSec) &&
    videoDurationSec > 0;

  if (consumeSlot && hasValidDuration && videoDurationSec > ZERO_CONFIG_MAX_DURATION_SEC) {
    const statusNow = await getZeroConfigTrialStatus(auth, env, fetchImpl);
    return {
      allowed: false,
      status: 403,
      code: 'ZERO_CONFIG_DURATION_EXCEEDED',
      error: `Chế độ dùng thử miễn phí (0-Config) chỉ hỗ trợ video tối đa ${ZERO_CONFIG_MAX_DURATION_SEC} giây (video này dài ${Math.round(videoDurationSec)} giây). Hãy thêm Gemini API Key cá nhân miễn phí trong 60 giây để chạy video dài không giới hạn.`,
      trialUsed: statusNow.used,
      trialLimit: ZERO_CONFIG_MAX_VIDEOS,
      maxDurationSec: ZERO_CONFIG_MAX_DURATION_SEC,
    };
  }

  if (
    consumeSlot &&
    isMediaRoute &&
    !hasValidDuration &&
    typeof payloadBytes === 'number' &&
    Number.isFinite(payloadBytes) &&
    payloadBytes > ZERO_CONFIG_MAX_MISSING_DURATION_PAYLOAD_BYTES
  ) {
    const statusNow = await getZeroConfigTrialStatus(auth, env, fetchImpl);
    const sizeMb = (payloadBytes / (1024 * 1024)).toFixed(1);
    return {
      allowed: false,
      status: 403,
      code: 'ZERO_CONFIG_DURATION_EXCEEDED',
      error: `Chế độ dùng thử miễn phí (0-Config) chỉ hỗ trợ tệp ngắn tối đa ${ZERO_CONFIG_MAX_DURATION_SEC} giây (tệp ${sizeMb} MB vượt ngưỡng an toàn 4.5 MB khi thiếu thông tin thời lượng). Hãy thêm Gemini API Key cá nhân miễn phí trong 60 giây để chạy không giới hạn.`,
      trialUsed: statusNow.used,
      trialLimit: ZERO_CONFIG_MAX_VIDEOS,
      maxDurationSec: ZERO_CONFIG_MAX_DURATION_SEC,
    };
  }

  // 4. Local Dev Mode -> server-side RAM Map (never localStorage)
  if (auth.mode === 'local') {
    const localResult = consumeLocalTrialSlot({
      userId: auth.userId,
      jobId: safeJobId,
      consumeSlot,
      nowMs,
    });
    if (!localResult.allowed) {
      return {
        allowed: false,
        status: 403,
        code: 'ZERO_CONFIG_TRIAL_EXHAUSTED',
        error: `Bạn đã sử dụng hết ${ZERO_CONFIG_MAX_VIDEOS}/${ZERO_CONFIG_MAX_VIDEOS} lượt dùng thử không cần API Key. Vui lòng thêm Gemini API Key cá nhân miễn phí trong 60 giây để tiếp tục.`,
        trialUsed: localResult.used,
        trialLimit: ZERO_CONFIG_MAX_VIDEOS,
        maxDurationSec: ZERO_CONFIG_MAX_DURATION_SEC,
      };
    }
    return {
      allowed: true,
      bypassed: false,
      used: localResult.used,
      remaining: localResult.remaining,
      limit: ZERO_CONFIG_MAX_VIDEOS,
      maxDurationSec: ZERO_CONFIG_MAX_DURATION_SEC,
    };
  }

  // 5. Supabase Mode -> Atomic RPC `public.consume_zero_config_trial`
  const { supabaseUrl, supabaseAnonKey } = resolveSupabasePublicEnv(
    env as Record<string, unknown>
  );
  const supaConfig = validateSupabaseConfig(supabaseUrl, supabaseAnonKey);
  const serviceRoleKey = cleanEnvString(env.SUPABASE_SERVICE_ROLE_KEY);

  if (supaConfig.valid && serviceRoleKey) {
    const baseUrl = supaConfig.url.replace(/\/+$/, '');
    try {
      const rpcRes = await fetchWithTimeout(
        fetchImpl,
        `${baseUrl}/rest/v1/rpc/consume_zero_config_trial`,
        {
          method: 'POST',
          headers: buildSupabaseServiceHeaders(serviceRoleKey, {
            'Content-Type': 'application/json',
          }),
          body: JSON.stringify({
            p_user_id: auth.userId,
            p_job_id: safeJobId,
            p_max_runs: ZERO_CONFIG_MAX_VIDEOS,
            p_consume_slot: consumeSlot,
            p_grace_minutes: ZERO_CONFIG_GRACE_MINUTES,
            p_max_followups: ZERO_CONFIG_MAX_FOLLOWUP_CALLS,
          }),
        }
      );

      if (rpcRes.ok) {
        const rpcData = (await rpcRes.json().catch(() => null)) as {
          allowed?: unknown;
          trial_used?: unknown;
          trial_limit?: unknown;
          trial_remaining?: unknown;
          used?: unknown;
          remaining?: unknown;
          limit?: unknown;
          reason?: unknown;
        } | null;

        const rawUsed = rpcData?.trial_used ?? rpcData?.used;
        const rawLimit = rpcData?.trial_limit ?? rpcData?.limit;
        const rawRemaining = rpcData?.trial_remaining ?? rpcData?.remaining;

        const used =
          typeof rawUsed === 'number' && Number.isFinite(rawUsed)
            ? Math.max(0, Math.floor(rawUsed))
            : 0;
        const limit =
          typeof rawLimit === 'number' && Number.isFinite(rawLimit)
            ? Math.max(1, Math.floor(rawLimit))
            : ZERO_CONFIG_MAX_VIDEOS;
        const remaining =
          typeof rawRemaining === 'number' && Number.isFinite(rawRemaining)
            ? Math.max(0, Math.floor(rawRemaining))
            : Math.max(0, limit - used);

        if (rpcData && rpcData.allowed === false) {
          return {
            allowed: false,
            status: 403,
            code: 'ZERO_CONFIG_TRIAL_EXHAUSTED',
            error: `Bạn đã sử dụng hết ${used}/${limit} lượt dùng thử không cần API Key. Vui lòng thêm Gemini API Key cá nhân miễn phí trong 60 giây để tiếp tục.`,
            trialUsed: used,
            trialLimit: limit,
            maxDurationSec: ZERO_CONFIG_MAX_DURATION_SEC,
          };
        }

        return {
          allowed: true,
          bypassed: false,
          used,
          remaining,
          limit,
          maxDurationSec: ZERO_CONFIG_MAX_DURATION_SEC,
        };
      }

      // If RPC function does not exist yet (HTTP 404 before user runs updated SQL),
      // enforce cleanly in backend server RAM so trial limits are still protected on backend.
      if (rpcRes.status === 404) {
        const localFallback = consumeLocalTrialSlot({
          userId: auth.userId,
          jobId: safeJobId,
          consumeSlot,
          nowMs,
        });
        if (!localFallback.allowed) {
          return {
            allowed: false,
            status: 403,
            code: 'ZERO_CONFIG_TRIAL_EXHAUSTED',
            error: `Bạn đã sử dụng hết ${ZERO_CONFIG_MAX_VIDEOS}/${ZERO_CONFIG_MAX_VIDEOS} lượt dùng thử không cần API Key. Vui lòng thêm Gemini API Key cá nhân miễn phí trong 60 giây để tiếp tục.`,
            trialUsed: localFallback.used,
            trialLimit: ZERO_CONFIG_MAX_VIDEOS,
            maxDurationSec: ZERO_CONFIG_MAX_DURATION_SEC,
          };
        }
        return {
          allowed: true,
          bypassed: false,
          used: localFallback.used,
          remaining: localFallback.remaining,
          limit: ZERO_CONFIG_MAX_VIDEOS,
          maxDurationSec: ZERO_CONFIG_MAX_DURATION_SEC,
        };
      }

      return {
        allowed: false,
        status: 502,
        code: 'ZERO_CONFIG_UPSTREAM_ERROR',
        error: `Không thể xác minh lượt dùng thử 0-Config trên máy chủ Supabase (HTTP ${rpcRes.status}).`,
        trialUsed: 0,
        trialLimit: ZERO_CONFIG_MAX_VIDEOS,
        maxDurationSec: ZERO_CONFIG_MAX_DURATION_SEC,
      };
    } catch {
      return {
        allowed: false,
        status: 502,
        code: 'ZERO_CONFIG_UPSTREAM_ERROR',
        error: 'Không thể kết nối Supabase để kiểm tra lượt dùng thử 0-Config.',
        trialUsed: 0,
        trialLimit: ZERO_CONFIG_MAX_VIDEOS,
        maxDurationSec: ZERO_CONFIG_MAX_DURATION_SEC,
      };
    }
  }

  // Fallback when SUPABASE_SERVICE_ROLE_KEY is absent: enforce in backend server RAM (never localStorage)
  const ramResult = consumeLocalTrialSlot({
    userId: auth.userId,
    jobId: safeJobId,
    consumeSlot,
    nowMs,
  });
  if (!ramResult.allowed) {
    return {
      allowed: false,
      status: 403,
      code: 'ZERO_CONFIG_TRIAL_EXHAUSTED',
      error: `Bạn đã sử dụng hết ${ZERO_CONFIG_MAX_VIDEOS}/${ZERO_CONFIG_MAX_VIDEOS} lượt dùng thử không cần API Key. Vui lòng thêm Gemini API Key cá nhân miễn phí trong 60 giây để tiếp tục.`,
      trialUsed: ramResult.used,
      trialLimit: ZERO_CONFIG_MAX_VIDEOS,
      maxDurationSec: ZERO_CONFIG_MAX_DURATION_SEC,
    };
  }
  return {
    allowed: true,
    bypassed: false,
    used: ramResult.used,
    remaining: ramResult.remaining,
    limit: ZERO_CONFIG_MAX_VIDEOS,
    maxDurationSec: ZERO_CONFIG_MAX_DURATION_SEC,
  };
}
