/**
 * Server-side 0-Config Trial Guard (Shared System / Admin API Key Pool for 3-Day Trial).
 *
 * Default daily quotas (reset automatically at 00:00 Asia/Ho_Chi_Minh Vietnam time):
 * - 5 videos / day (`ZERO_CONFIG_MAX_VIDEOS = 5`)
 * - 150 follow-up calls / day (`ZERO_CONFIG_MAX_FOLLOWUP_CALLS = 150`) for TTS / Auto-cast / Speaker Detect
 * - No hard duration lock by default (`ZERO_CONFIG_MAX_DURATION_SEC = 0`), customizable by Admin
 * - 0 AI Demucs vocal-removal runs / day (`ZERO_CONFIG_MAX_DEMUCS_PER_DAY = 0`, customizable by Admin)
 *
 * Security invariants:
 * - Activates whenever the server has >= 1 active key in the enabled System/Admin/Env pool
 *   (no longer requires `GEMINI_API_KEY` env var if Admin Vault or System Pool has keys).
 * - Never trusts client `localStorage` or client-supplied counters.
 * - Enforces daily video & follow-up limits strictly on the backend:
 *   - Supabase Mode: atomic RPC `public.consume_zero_config_trial` (Vietnam calendar day reset).
 *   - Local Dev Mode (no Supabase): server-side RAM Map keyed by `userId` with daily reset.
 * - Personal BYOK keys (`x-gemini-api-key`) and active Admin accounts bypass trial limits.
 */

import {
  cleanEnvString,
  resolveSupabasePublicEnv,
  validateSupabaseConfig,
} from '../src/utils/supabaseEnv.ts';
import type { ActiveUserAuthSuccess } from './adminAuthGuard.ts';
import { buildSupabaseServiceHeaders } from './supabaseServerAuth.ts';
import {
  DEFAULT_TRIAL_MAX_DEMUCS_PER_DAY,
  DEFAULT_TRIAL_MAX_FOLLOWUP_CALLS_PER_DAY,
  DEFAULT_TRIAL_MAX_VIDEO_DURATION_SEC,
  DEFAULT_TRIAL_MAX_VIDEOS_PER_DAY,
  getTrialPoolPublicPolicy,
  getVietnamDateString,
  getVietnamDayStartIso,
  type ResolvedTrialPoolSource,
} from './systemKeyPool.ts';

export const ZERO_CONFIG_MAX_VIDEOS = DEFAULT_TRIAL_MAX_VIDEOS_PER_DAY;
export const ZERO_CONFIG_MAX_DURATION_SEC = DEFAULT_TRIAL_MAX_VIDEO_DURATION_SEC;
export const ZERO_CONFIG_GRACE_MINUTES = 30;
export const ZERO_CONFIG_MAX_FOLLOWUP_CALLS = DEFAULT_TRIAL_MAX_FOLLOWUP_CALLS_PER_DAY;
export const ZERO_CONFIG_MAX_DEMUCS_PER_DAY = DEFAULT_TRIAL_MAX_DEMUCS_PER_DAY;
export const ZERO_CONFIG_MAX_MISSING_DURATION_PAYLOAD_BYTES = Math.round(4.5 * 1024 * 1024);

export interface ZeroConfigTrialStatus {
  enabled: boolean;
  requiresByok?: boolean;
  guideVideoUrl?: string | null;
  limit: number;
  maxDurationSec: number;
  used: number;
  remaining: number;
  exhausted: boolean;
  exempt: boolean;
  dailyUsed: number;
  dailyLimit: number;
  demucsUsedToday: number;
  demucsDailyLimit: number;
  poolSource: ResolvedTrialPoolSource;
  poolKeyCount: number;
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
        | 'PAID_USER_BYOK_REQUIRED'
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
  /** Raw media payload size in bytes (used as fallback ceiling when maxDurationSec > 0 and duration is missing). */
  payloadBytes?: number | null;
  /** True for media-consuming routes (`analyze-media`, `transcribe-media`). */
  isMediaRoute?: boolean;
  env?: Record<string, string | undefined>;
  nowMs?: number;
  fetchImpl?: typeof fetch;
}

interface LocalTrialRecord {
  dailyDate: string;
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
  return Boolean(cleanEnvString(env.GEMINI_API_KEY) || cleanEnvString(env.GEMINI_API_KEYS));
}

function sanitizeJobId(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/[^a-zA-Z0-9._:-]/g, '');
  if (!trimmed) return null;
  return trimmed.slice(0, 80);
}

const MAX_LOCAL_ZERO_CONFIG_ENTRIES = 500;

function getOrResetLocalRecord(userId: string, todayVn: string): LocalTrialRecord {
  if (localZeroConfigStore.size > MAX_LOCAL_ZERO_CONFIG_ENTRIES) {
    for (const [key, rec] of localZeroConfigStore.entries()) {
      if (rec.dailyDate !== todayVn) {
        localZeroConfigStore.delete(key);
      }
    }
  }
  const existing = localZeroConfigStore.get(userId);
  if (existing && existing.dailyDate === todayVn) {
    return existing;
  }
  const fresh: LocalTrialRecord = {
    dailyDate: todayVn,
    used: 0,
    followupCalls: 0,
    activeJobId: null,
    activeJobExpiresAtMs: 0,
  };
  localZeroConfigStore.set(userId, fresh);
  return fresh;
}

function consumeLocalTrialSlot(params: {
  userId: string;
  jobId: string | null;
  consumeSlot: boolean;
  nowMs: number;
  maxVideos: number;
  maxFollowups: number;
}): { allowed: boolean; used: number; remaining: number } {
  const { userId, jobId, consumeSlot, nowMs, maxVideos, maxFollowups } = params;
  const todayVn = getVietnamDateString(nowMs);
  const graceMs = ZERO_CONFIG_GRACE_MINUTES * 60 * 1000;
  const rec = getOrResetLocalRecord(userId, todayVn);

  const withinGrace = rec.activeJobExpiresAtMs > nowMs;
  const matchesActiveJob = Boolean(
    jobId && rec.activeJobId && rec.activeJobId === jobId && withinGrace
  );

  if (consumeSlot) {
    if (matchesActiveJob) {
      rec.activeJobExpiresAtMs = nowMs + graceMs;
      localZeroConfigStore.set(userId, rec);
      return {
        allowed: true,
        used: rec.used,
        remaining: Math.max(0, maxVideos - rec.used),
      };
    }

    if (rec.used >= maxVideos) {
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
      remaining: Math.max(0, maxVideos - rec.used),
    };
  }

  // Follow-up stage (TTS / Auto-Cast / Speaker Detect):
  // Enforce hard daily follow-up ceiling so 0-Config cannot be abused to burn shared pool keys.
  if (rec.followupCalls >= maxFollowups) {
    return {
      allowed: false,
      used: rec.used,
      remaining: 0,
    };
  }

  // Allow if user still has remaining quota OR is finishing their active video within grace window.
  if (rec.used < maxVideos || matchesActiveJob || withinGrace) {
    rec.followupCalls += 1;
    localZeroConfigStore.set(userId, rec);
    return {
      allowed: true,
      used: rec.used,
      remaining: Math.max(0, maxVideos - rec.used),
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

async function fetchTodayDemucsUsageCount(params: {
  baseUrl: string;
  serviceRoleKey: string;
  userId: string;
  vnDayStartIso: string;
  fetchImpl: typeof fetch;
}): Promise<number> {
  const { baseUrl, serviceRoleKey, userId, vnDayStartIso, fetchImpl } = params;
  try {
    const url = `${baseUrl}/rest/v1/vocal_removal_usage?user_id=eq.${encodeURIComponent(
      userId
    )}&created_at=gte.${encodeURIComponent(vnDayStartIso)}&select=id`;
    const res = await fetchWithTimeout(fetchImpl, url, {
      method: 'GET',
      headers: buildSupabaseServiceHeaders(serviceRoleKey),
    });
    if (!res.ok) return 0;
    const rows = (await res.json().catch(() => [])) as unknown[];
    return Array.isArray(rows) ? rows.length : 0;
  } catch {
    return 0;
  }
}

/**
 * Returns the authenticated user's current 0-Config daily trial & Demucs balance directly from backend storage.
 */
export async function getZeroConfigTrialStatus(
  auth: ActiveUserAuthSuccess,
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
  nowMs: number = Date.now()
): Promise<ZeroConfigTrialStatus> {
  const policy = await getTrialPoolPublicPolicy(env, fetchImpl, nowMs);
  const limit = policy.maxVideosPerDay;
  const maxDurationSec = policy.maxVideoDurationSec;
  const demucsDailyLimit = policy.maxDemucsPerDay;
  const enabled = policy.enabled && policy.availableKeyCount > 0;
  const exempt = auth.role === 'admin';
  const todayVn = getVietnamDateString(nowMs);
  const vnDayStartIso = getVietnamDayStartIso(nowMs);

  // Paid accounts (Pro / Agency, non-admin) MUST bring their own Gemini API Key (BYOK)
  if (auth.role !== 'admin' && (auth.plan === 'pro' || auth.plan === 'agency')) {
    return {
      enabled: false,
      requiresByok: true,
      limit: 0,
      maxDurationSec: 0,
      used: 0,
      remaining: 0,
      exhausted: false,
      exempt: false,
      dailyUsed: 0,
      dailyLimit: 0,
      demucsUsedToday: 0,
      demucsDailyLimit: 0,
      poolSource: 'none',
      poolKeyCount: 0,
      guideVideoUrl: policy.guideVideoUrl,
    };
  }

  if (!enabled) {
    return {
      enabled: false,
      requiresByok: false,
      guideVideoUrl: policy.guideVideoUrl,
      limit,
      maxDurationSec,
      used: 0,
      remaining: 0,
      exhausted: true,
      exempt,
      dailyUsed: 0,
      dailyLimit: limit,
      demucsUsedToday: 0,
      demucsDailyLimit,
      poolSource: policy.activeSourceResolved,
      poolKeyCount: policy.readyKeyCount,
    };
  }

  if (exempt) {
    return {
      enabled: true,
      requiresByok: false,
      guideVideoUrl: policy.guideVideoUrl,
      limit,
      maxDurationSec,
      used: 0,
      remaining: limit,
      exhausted: false,
      exempt: true,
      dailyUsed: 0,
      dailyLimit: limit,
      demucsUsedToday: 0,
      demucsDailyLimit,
      poolSource: policy.activeSourceResolved,
      poolKeyCount: policy.readyKeyCount,
    };
  }

  if (auth.mode === 'local') {
    const rec = localZeroConfigStore.get(auth.userId);
    const used = rec && rec.dailyDate === todayVn ? Math.max(0, rec.used) : 0;
    const remaining = Math.max(0, limit - used);
    return {
      enabled: true,
      requiresByok: false,
      guideVideoUrl: policy.guideVideoUrl,
      limit,
      maxDurationSec,
      used,
      remaining,
      exhausted: remaining <= 0,
      exempt: false,
      dailyUsed: used,
      dailyLimit: limit,
      demucsUsedToday: 0,
      demucsDailyLimit,
      poolSource: policy.activeSourceResolved,
      poolKeyCount: policy.readyKeyCount,
    };
  }

  const { supabaseUrl, supabaseAnonKey } = resolveSupabasePublicEnv(
    env as Record<string, unknown>
  );
  const supaConfig = validateSupabaseConfig(supabaseUrl, supabaseAnonKey);
  const serviceRoleKey = cleanEnvString(env.SUPABASE_SERVICE_ROLE_KEY);

  if (!supaConfig.valid || !serviceRoleKey) {
    const rec = localZeroConfigStore.get(auth.userId);
    const used = rec && rec.dailyDate === todayVn ? Math.max(0, rec.used) : 0;
    const remaining = Math.max(0, limit - used);
    return {
      enabled: true,
      requiresByok: false,
      guideVideoUrl: policy.guideVideoUrl,
      limit,
      maxDurationSec,
      used,
      remaining,
      exhausted: remaining <= 0,
      exempt: false,
      dailyUsed: used,
      dailyLimit: limit,
      demucsUsedToday: 0,
      demucsDailyLimit,
      poolSource: policy.activeSourceResolved,
      poolKeyCount: policy.readyKeyCount,
    };
  }

  const baseUrl = supaConfig.url.replace(/\/+$/, '');
  const demucsUsedPromise = fetchTodayDemucsUsageCount({
    baseUrl,
    serviceRoleKey,
    userId: auth.userId,
    vnDayStartIso,
    fetchImpl,
  });

  try {
    let res = await fetchWithTimeout(
      fetchImpl,
      `${baseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(
        auth.userId
      )}&select=zero_config_daily_date,zero_config_daily_videos,zero_config_trial_used`,
      {
        method: 'GET',
        headers: buildSupabaseServiceHeaders(serviceRoleKey),
      }
    );

    if (!res.ok) {
      // Backward compatibility if DB migration hasn't added zero_config_daily_* columns yet
      res = await fetchWithTimeout(
        fetchImpl,
        `${baseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(
          auth.userId
        )}&select=zero_config_trial_used`,
        {
          method: 'GET',
          headers: buildSupabaseServiceHeaders(serviceRoleKey),
        }
      );
    }

    const demucsUsedToday = await demucsUsedPromise;

    if (res.ok) {
      const rows = (await res.json().catch(() => [])) as
        | Array<{
            zero_config_daily_date?: unknown;
            zero_config_daily_videos?: unknown;
            zero_config_trial_used?: unknown;
          }>
        | {
            zero_config_daily_date?: unknown;
            zero_config_daily_videos?: unknown;
            zero_config_trial_used?: unknown;
          };
      const row = Array.isArray(rows) ? rows[0] : rows;

      let rawUsed = 0;
      const hasDailyCols =
        row !== null &&
        row !== undefined &&
        ('zero_config_daily_date' in row || 'zero_config_daily_videos' in row);

      if (hasDailyCols) {
        const storedDate =
          typeof row?.zero_config_daily_date === 'string'
            ? row.zero_config_daily_date.slice(0, 10)
            : '';
        if (storedDate === todayVn) {
          rawUsed =
            typeof row?.zero_config_daily_videos === 'number' &&
            Number.isFinite(row.zero_config_daily_videos)
              ? Math.max(0, Math.floor(row.zero_config_daily_videos))
              : 0;
        } else {
          rawUsed = 0;
        }
      } else if (
        typeof row?.zero_config_trial_used === 'number' &&
        Number.isFinite(row.zero_config_trial_used)
      ) {
        rawUsed = Math.max(0, Math.floor(row.zero_config_trial_used));
      }

      const remaining = Math.max(0, limit - rawUsed);
      return {
        enabled: true,
        requiresByok: false,
        guideVideoUrl: policy.guideVideoUrl,
        limit,
        maxDurationSec,
        used: rawUsed,
        remaining,
        exhausted: remaining <= 0,
        exempt: false,
        dailyUsed: rawUsed,
        dailyLimit: limit,
        demucsUsedToday,
        demucsDailyLimit,
        poolSource: policy.activeSourceResolved,
        poolKeyCount: policy.readyKeyCount,
      };
    }
  } catch {
    // Fall back to server RAM store if Supabase query temporarily fails
  }

  const demucsUsedToday = await demucsUsedPromise.catch(() => 0);
  const fallbackRec = localZeroConfigStore.get(auth.userId);
  const used = fallbackRec && fallbackRec.dailyDate === todayVn ? Math.max(0, fallbackRec.used) : 0;
  const remaining = Math.max(0, limit - used);
  return {
    enabled: true,
    requiresByok: false,
    guideVideoUrl: policy.guideVideoUrl,
    limit,
    maxDurationSec,
    used,
    remaining,
    exhausted: remaining <= 0,
    exempt: false,
    dailyUsed: used,
    dailyLimit: limit,
    demucsUsedToday,
    demucsDailyLimit,
    poolSource: policy.activeSourceResolved,
    poolKeyCount: policy.readyKeyCount,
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

  // 1b. Paid accounts (Pro / Agency, non-admin) MUST provide a personal Gemini API key (BYOK)
  if (auth.plan === 'pro' || auth.plan === 'agency') {
    return {
      allowed: false,
      status: 403,
      code: 'PAID_USER_BYOK_REQUIRED',
      error:
        'Tài khoản trả phí (Pro/Agency) bắt buộc sử dụng Gemini API Key cá nhân. Vui lòng mở Kho API Key và dán Key miễn phí của bạn trong 60 giây.',
      trialUsed: 0,
      trialLimit: 0,
      maxDurationSec: 0,
    };
  }

  const policy = await getTrialPoolPublicPolicy(env, fetchImpl, nowMs);
  const maxVideos = policy.maxVideosPerDay;
  const maxFollowups = policy.maxFollowupCallsPerDay;
  const maxDurationSec = policy.maxVideoDurationSec;

  // 2. 0-Config trial requires an enabled pool with >= 1 available key (System Pool / Admin Vault / Env)
  if (!policy.enabled || policy.availableKeyCount <= 0) {
    return {
      allowed: false,
      status: 501,
      code: 'ZERO_CONFIG_DISABLED',
      error:
        'Máy chủ chưa bật chế độ dùng thử không cần Key hoặc Kho API dùng chung đang trống. Vui lòng thêm Gemini API Key miễn phí của bạn trong 60 giây.',
      trialUsed: maxVideos,
      trialLimit: maxVideos,
      maxDurationSec,
    };
  }

  // 3. Enforce optional video duration ceiling ONLY when Admin configures `maxVideoDurationSec > 0`
  const hasValidDuration =
    typeof videoDurationSec === 'number' &&
    Number.isFinite(videoDurationSec) &&
    videoDurationSec > 0;

  if (maxDurationSec > 0 && consumeSlot && hasValidDuration && videoDurationSec > maxDurationSec) {
    const statusNow = await getZeroConfigTrialStatus(auth, env, fetchImpl, nowMs);
    return {
      allowed: false,
      status: 403,
      code: 'ZERO_CONFIG_DURATION_EXCEEDED',
      error: `Chế độ dùng thử miễn phí (Kho API hệ thống) đang giới hạn video tối đa ${maxDurationSec} giây (video này dài ${Math.round(videoDurationSec)} giây). Hãy thêm Gemini API Key cá nhân miễn phí để chạy video dài không giới hạn.`,
      trialUsed: statusNow.used,
      trialLimit: maxVideos,
      maxDurationSec,
    };
  }

  if (
    maxDurationSec > 0 &&
    consumeSlot &&
    isMediaRoute &&
    !hasValidDuration &&
    typeof payloadBytes === 'number' &&
    Number.isFinite(payloadBytes) &&
    payloadBytes > ZERO_CONFIG_MAX_MISSING_DURATION_PAYLOAD_BYTES
  ) {
    const statusNow = await getZeroConfigTrialStatus(auth, env, fetchImpl, nowMs);
    const sizeMb = (payloadBytes / (1024 * 1024)).toFixed(1);
    return {
      allowed: false,
      status: 403,
      code: 'ZERO_CONFIG_DURATION_EXCEEDED',
      error: `Chế độ dùng thử miễn phí đang giới hạn tệp tối đa ${maxDurationSec} giây (tệp ${sizeMb} MB vượt ngưỡng an toàn 4.5 MB khi thiếu thông tin thời lượng). Hãy thêm Gemini API Key cá nhân miễn phí để chạy không giới hạn.`,
      trialUsed: statusNow.used,
      trialLimit: maxVideos,
      maxDurationSec,
    };
  }

  const buildExhaustedError = (used: number, limit: number): ZeroConfigAccessResult => ({
    allowed: false,
    status: 403,
    code: 'ZERO_CONFIG_TRIAL_EXHAUSTED',
    error: `Bạn đã dùng hết ${used}/${limit} video dùng thử hôm nay (tự động làm mới lúc 00:00 giờ Việt Nam). Vui lòng thêm Gemini API Key cá nhân miễn phí để tiếp tục ngay không giới hạn.`,
    trialUsed: used,
    trialLimit: limit,
    maxDurationSec,
  });

  // 4. Local Dev Mode -> server-side RAM Map with Vietnam daily reset (never localStorage)
  if (auth.mode === 'local') {
    const localResult = consumeLocalTrialSlot({
      userId: auth.userId,
      jobId: safeJobId,
      consumeSlot,
      nowMs,
      maxVideos,
      maxFollowups,
    });
    if (!localResult.allowed) {
      return buildExhaustedError(localResult.used, maxVideos);
    }
    return {
      allowed: true,
      bypassed: false,
      used: localResult.used,
      remaining: localResult.remaining,
      limit: maxVideos,
      maxDurationSec,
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
            p_max_runs: maxVideos,
            p_consume_slot: consumeSlot,
            p_grace_minutes: ZERO_CONFIG_GRACE_MINUTES,
            p_max_followups: maxFollowups,
          }),
        }
      );

      if (rpcRes.ok) {
        const rpcData = (await rpcRes.json().catch(() => null)) as {
          allowed?: unknown;
          trial_used?: unknown;
          trial_limit?: unknown;
          trial_remaining?: unknown;
          daily_used?: unknown;
          daily_limit?: unknown;
          used?: unknown;
          remaining?: unknown;
          limit?: unknown;
          reason?: unknown;
        } | null;

        const rawUsed = rpcData?.daily_used ?? rpcData?.trial_used ?? rpcData?.used;
        const rawLimit = rpcData?.daily_limit ?? rpcData?.trial_limit ?? rpcData?.limit;
        const rawRemaining = rpcData?.trial_remaining ?? rpcData?.remaining;

        const used =
          typeof rawUsed === 'number' && Number.isFinite(rawUsed)
            ? Math.max(0, Math.floor(rawUsed))
            : 0;
        const limit =
          typeof rawLimit === 'number' && Number.isFinite(rawLimit)
            ? Math.max(1, Math.floor(rawLimit))
            : maxVideos;
        const remaining =
          typeof rawRemaining === 'number' && Number.isFinite(rawRemaining)
            ? Math.max(0, Math.floor(rawRemaining))
            : Math.max(0, limit - used);

        if (rpcData && rpcData.allowed === false) {
          return buildExhaustedError(used, limit);
        }

        return {
          allowed: true,
          bypassed: false,
          used,
          remaining,
          limit,
          maxDurationSec,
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
          maxVideos,
          maxFollowups,
        });
        if (!localFallback.allowed) {
          return buildExhaustedError(localFallback.used, maxVideos);
        }
        return {
          allowed: true,
          bypassed: false,
          used: localFallback.used,
          remaining: localFallback.remaining,
          limit: maxVideos,
          maxDurationSec,
        };
      }

      return {
        allowed: false,
        status: 502,
        code: 'ZERO_CONFIG_UPSTREAM_ERROR',
        error: `Không thể xác minh lượt dùng thử 0-Config trên máy chủ Supabase (HTTP ${rpcRes.status}).`,
        trialUsed: 0,
        trialLimit: maxVideos,
        maxDurationSec,
      };
    } catch {
      return {
        allowed: false,
        status: 502,
        code: 'ZERO_CONFIG_UPSTREAM_ERROR',
        error: 'Không thể kết nối Supabase để kiểm tra lượt dùng thử 0-Config.',
        trialUsed: 0,
        trialLimit: maxVideos,
        maxDurationSec,
      };
    }
  }

  // Fallback when SUPABASE_SERVICE_ROLE_KEY is absent: enforce in backend server RAM (never localStorage)
  const ramResult = consumeLocalTrialSlot({
    userId: auth.userId,
    jobId: safeJobId,
    consumeSlot,
    nowMs,
    maxVideos,
    maxFollowups,
  });
  if (!ramResult.allowed) {
    return buildExhaustedError(ramResult.used, maxVideos);
  }
  return {
    allowed: true,
    bypassed: false,
    used: ramResult.used,
    remaining: ramResult.remaining,
    limit: maxVideos,
    maxDurationSec,
  };
}
