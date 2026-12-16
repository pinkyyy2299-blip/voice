import type { AuthBackendMode } from '../types';
import { getSupabaseClient } from './supabaseClient';

export const REPLICATE_BUDGET_STORAGE_KEY = 'khmer_admin_replicate_budget_v1';
export const ADMIN_REPLICATE_BUDGET_SETTING_ID = 'replicate_budget';
export const DEFAULT_VND_PER_USD = 25500;
export const DEFAULT_REPLICATE_TOPUP_USD = 5;

export type ReplicateTimeWindow = 'today' | 'last7Days' | 'last30Days';

export interface ReplicateAccountInfo {
  username: string;
  name: string;
  type: string;
}

export interface ReplicateUsageBucketData {
  totalRuns: number;
  succeededRuns: number;
  failedRuns: number;
  totalPredictSec: number;
  estimatedCostUsd: number;
  avgCostPerRunUsd: number;
}

export interface ReplicatePredictionRow {
  id: string;
  model: string;
  version: string;
  hardware: string | null;
  status: string;
  createdAt: string;
  completedAt: string | null;
  predictTimeSec: number;
  rateUsdPerSec: number;
  estimatedCostUsd: number;
  error: string | null;
}

export interface ReplicateUsageCostEntry {
  createdAt: string;
  estimatedCostUsd: number;
  predictTimeSec: number;
  status: string;
}

export interface ReplicateUsageSummaryPayload {
  ok: true;
  account: ReplicateAccountInfo | null;
  pricePerSecUsd: number;
  fetchedAtIso: string;
  pagesScanned: number;
  hasMorePages: boolean;
  note: string;
  buckets: {
    today: ReplicateUsageBucketData;
    last7Days: ReplicateUsageBucketData;
    last30Days: ReplicateUsageBucketData;
  };
  recentPredictions: ReplicatePredictionRow[];
  costEntries?: ReplicateUsageCostEntry[];
}

export interface ReplicateBudgetConfig {
  topUpUsd: number;
  startDateYmd: string; // YYYY-MM-DD (Vietnam date)
  vndPerUsd: number;
}

export interface SyncedReplicateBudgetResult {
  config: ReplicateBudgetConfig;
  source: 'cloud' | 'local';
  updatedAt?: string;
  updatedBy?: string;
  warning?: string;
}

export interface RawDemucsUsageRow {
  user_id?: string | null;
  created_at?: string | null;
  audio_duration_sec?: number | null;
  profiles?:
    | {
        email?: string | null;
        full_name?: string | null;
      }
    | Array<{
        email?: string | null;
        full_name?: string | null;
      }>
    | null;
}

export interface TopDemucsConsumerRow {
  userId: string;
  email: string;
  fullName: string;
  runs7d: number;
  runs30d: number;
  totalDurationSec7d: number;
  totalDurationSec30d: number;
  lastUsedAt: string;
}

export interface FetchTopDemucsConsumersResult {
  ok: boolean;
  mode: AuthBackendMode;
  rows: TopDemucsConsumerRow[];
  totalRuns30d: number;
  error?: string;
}

export type FetchAdminReplicateUsageResult =
  | { ok: true; data: ReplicateUsageSummaryPayload }
  | { ok: false; status: number; code?: string; error: string };

export function getDefaultBudgetStartDateYmd(nowMs = Date.now()): string {
  const VN_OFFSET_MS = 7 * 60 * 60 * 1000;
  const shifted = new Date(nowMs + VN_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}-01`;
}

export function sanitizeReplicateBudgetConfig(
  raw: unknown,
  fallback?: ReplicateBudgetConfig
): ReplicateBudgetConfig {
  const base: ReplicateBudgetConfig = fallback ?? {
    topUpUsd: DEFAULT_REPLICATE_TOPUP_USD,
    startDateYmd: getDefaultBudgetStartDateYmd(),
    vndPerUsd: DEFAULT_VND_PER_USD,
  };
  if (!raw || typeof raw !== 'object') return base;
  const rec = raw as Partial<ReplicateBudgetConfig>;
  const topUpUsd =
    typeof rec.topUpUsd === 'number' && Number.isFinite(rec.topUpUsd) && rec.topUpUsd >= 0
      ? Math.round(rec.topUpUsd * 100) / 100
      : base.topUpUsd;
  const vndPerUsd =
    typeof rec.vndPerUsd === 'number' && Number.isFinite(rec.vndPerUsd) && rec.vndPerUsd >= 1000
      ? Math.round(rec.vndPerUsd)
      : base.vndPerUsd;
  const startDateYmd =
    typeof rec.startDateYmd === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(rec.startDateYmd)
      ? rec.startDateYmd
      : base.startDateYmd;
  return { topUpUsd, startDateYmd, vndPerUsd };
}

export function loadReplicateBudgetConfig(): ReplicateBudgetConfig {
  const fallback: ReplicateBudgetConfig = {
    topUpUsd: DEFAULT_REPLICATE_TOPUP_USD,
    startDateYmd: getDefaultBudgetStartDateYmd(),
    vndPerUsd: DEFAULT_VND_PER_USD,
  };
  try {
    if (typeof window === 'undefined' || !window.localStorage) return fallback;
    const raw = window.localStorage.getItem(REPLICATE_BUDGET_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as unknown;
    return sanitizeReplicateBudgetConfig(parsed, fallback);
  } catch {
    return fallback;
  }
}

export function saveReplicateBudgetConfig(config: ReplicateBudgetConfig): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(
      REPLICATE_BUDGET_STORAGE_KEY,
      JSON.stringify(sanitizeReplicateBudgetConfig(config))
    );
  } catch {
    // Ignore restricted iframe storage errors
  }
}

/**
 * Reads Replicate budget configuration from `public.admin_settings` (`id = 'replicate_budget'`)
 * in Supabase mode, falling back to `localStorage` in Local mode or if the table is not yet migrated.
 */
export async function fetchSyncedReplicateBudgetConfig(
  authMode: AuthBackendMode
): Promise<SyncedReplicateBudgetResult> {
  const localConfig = loadReplicateBudgetConfig();
  if (authMode !== 'supabase') {
    return { config: localConfig, source: 'local' };
  }

  const client = getSupabaseClient();
  if (!client) {
    return { config: localConfig, source: 'local' };
  }

  try {
    const { data, error } = await client
      .from('admin_settings')
      .select('value, updated_by, updated_at')
      .eq('id', ADMIN_REPLICATE_BUDGET_SETTING_ID)
      .maybeSingle();

    if (error) {
      return {
        config: localConfig,
        source: 'local',
        warning: error.message,
      };
    }

    if (data && data.value && typeof data.value === 'object') {
      const synced = sanitizeReplicateBudgetConfig(data.value, localConfig);
      saveReplicateBudgetConfig(synced);
      return {
        config: synced,
        source: 'cloud',
        updatedAt: typeof data.updated_at === 'string' ? data.updated_at : undefined,
        updatedBy: typeof data.updated_by === 'string' ? data.updated_by : undefined,
      };
    }

    return { config: localConfig, source: 'cloud' };
  } catch (err) {
    return {
      config: localConfig,
      source: 'local',
      warning: err instanceof Error ? err.message : 'Không đọc được admin_settings.',
    };
  }
}

/**
 * Saves Replicate budget configuration to `localStorage` and upserts `public.admin_settings`
 * (`id = 'replicate_budget'`) when running in Supabase mode.
 */
export async function saveSyncedReplicateBudgetConfig(
  authMode: AuthBackendMode,
  config: ReplicateBudgetConfig,
  updatedBy?: string
): Promise<SyncedReplicateBudgetResult> {
  const sanitized = sanitizeReplicateBudgetConfig(config);
  saveReplicateBudgetConfig(sanitized);

  if (authMode !== 'supabase') {
    return { config: sanitized, source: 'local' };
  }

  const client = getSupabaseClient();
  if (!client) {
    return { config: sanitized, source: 'local' };
  }

  const nowIso = new Date().toISOString();
  try {
    const { error } = await client.from('admin_settings').upsert(
      {
        id: ADMIN_REPLICATE_BUDGET_SETTING_ID,
        value: sanitized,
        updated_by: updatedBy?.trim() || null,
        updated_at: nowIso,
      },
      { onConflict: 'id' }
    );

    if (error) {
      return {
        config: sanitized,
        source: 'local',
        warning: error.message,
      };
    }

    return {
      config: sanitized,
      source: 'cloud',
      updatedAt: nowIso,
      updatedBy: updatedBy?.trim() || undefined,
    };
  } catch (err) {
    return {
      config: sanitized,
      source: 'local',
      warning: err instanceof Error ? err.message : 'Không lưu được admin_settings.',
    };
  }
}

/**
 * Pure aggregator for Top Demucs Consumers over the last 7 and 30 days.
 */
export function aggregateTopDemucsConsumers(
  rows: RawDemucsUsageRow[],
  nowMs: number = Date.now(),
  limit: number = 15
): { rows: TopDemucsConsumerRow[]; totalRuns30d: number } {
  const cutoff7dMs = nowMs - 7 * 24 * 60 * 60 * 1000;
  const cutoff30dMs = nowMs - 30 * 24 * 60 * 60 * 1000;

  const map = new Map<string, TopDemucsConsumerRow>();
  let totalRuns30d = 0;

  for (const row of rows) {
    const userId = typeof row.user_id === 'string' ? row.user_id.trim() : '';
    const createdAt = typeof row.created_at === 'string' ? row.created_at.trim() : '';
    const createdMs = createdAt ? Date.parse(createdAt) : NaN;
    if (!userId || !Number.isFinite(createdMs) || createdMs < cutoff30dMs) {
      continue;
    }

    const durationSec =
      typeof row.audio_duration_sec === 'number' &&
      Number.isFinite(row.audio_duration_sec) &&
      row.audio_duration_sec > 0
        ? row.audio_duration_sec
        : 0;

    const profileObj = Array.isArray(row.profiles) ? row.profiles[0] : row.profiles;
    const email =
      typeof profileObj?.email === 'string' && profileObj.email.trim()
        ? profileObj.email.trim()
        : `user:${userId.slice(0, 8)}`;
    const fullName =
      typeof profileObj?.full_name === 'string' ? profileObj.full_name.trim() : '';

    let entry = map.get(userId);
    if (!entry) {
      entry = {
        userId,
        email,
        fullName,
        runs7d: 0,
        runs30d: 0,
        totalDurationSec7d: 0,
        totalDurationSec30d: 0,
        lastUsedAt: createdAt,
      };
      map.set(userId, entry);
    }

    totalRuns30d += 1;
    entry.runs30d += 1;
    entry.totalDurationSec30d += durationSec;
    if (createdMs >= cutoff7dMs) {
      entry.runs7d += 1;
      entry.totalDurationSec7d += durationSec;
    }
    if (Date.parse(createdAt) > (Date.parse(entry.lastUsedAt) || 0)) {
      entry.lastUsedAt = createdAt;
    }
  }

  const aggregated = Array.from(map.values()).map((item) => ({
    ...item,
    totalDurationSec7d: Math.round(item.totalDurationSec7d * 10) / 10,
    totalDurationSec30d: Math.round(item.totalDurationSec30d * 10) / 10,
  }));

  aggregated.sort((a, b) => {
    if (b.runs30d !== a.runs30d) return b.runs30d - a.runs30d;
    if (b.totalDurationSec30d !== a.totalDurationSec30d) {
      return b.totalDurationSec30d - a.totalDurationSec30d;
    }
    return (Date.parse(b.lastUsedAt) || 0) - (Date.parse(a.lastUsedAt) || 0);
  });

  const safeLimit = Math.max(1, Math.min(50, Math.round(limit)));
  return {
    rows: aggregated.slice(0, safeLimit),
    totalRuns30d,
  };
}

/**
 * Fetches Top Demucs Consumers over the last 7d & 30d from Supabase `vocal_removal_usage` joined with `profiles`.
 * Gracefully falls back if `audio_duration_sec` column hasn't been added yet.
 */
export async function fetchTopDemucsConsumers(
  authMode: AuthBackendMode,
  nowMs: number = Date.now()
): Promise<FetchTopDemucsConsumersResult> {
  if (authMode !== 'supabase') {
    return {
      ok: true,
      mode: 'local',
      rows: [],
      totalRuns30d: 0,
    };
  }

  const client = getSupabaseClient();
  if (!client) {
    return {
      ok: false,
      mode: 'supabase',
      rows: [],
      totalRuns30d: 0,
      error: 'Không tìm thấy phiên Supabase đang hoạt động.',
    };
  }

  const cutoff30dIso = new Date(nowMs - 30 * 24 * 60 * 60 * 1000).toISOString();

  try {
    let usageRows: RawDemucsUsageRow[] | null = null;

    const primaryRes = await client
      .from('vocal_removal_usage')
      .select('user_id, created_at, audio_duration_sec, profiles(email, full_name)')
      .gte('created_at', cutoff30dIso)
      .order('created_at', { ascending: false })
      .limit(2000);

    if (!primaryRes.error && Array.isArray(primaryRes.data)) {
      usageRows = primaryRes.data as unknown as RawDemucsUsageRow[];
    } else {
      // Fallback 1: Schema without `audio_duration_sec` yet, or FK join alias mismatch
      const fallbackRes = await client
        .from('vocal_removal_usage')
        .select('user_id, created_at')
        .gte('created_at', cutoff30dIso)
        .order('created_at', { ascending: false })
        .limit(2000);

      if (fallbackRes.error) {
        return {
          ok: false,
          mode: 'supabase',
          rows: [],
          totalRuns30d: 0,
          error: fallbackRes.error.message,
        };
      }

      const plainRows = (fallbackRes.data ?? []) as Array<{
        user_id?: string | null;
        created_at?: string | null;
      }>;
      const distinctIds = Array.from(
        new Set(
          plainRows
            .map((r) => (typeof r.user_id === 'string' ? r.user_id.trim() : ''))
            .filter(Boolean)
        )
      );

      const profileMap = new Map<string, { email?: string | null; full_name?: string | null }>();
      if (distinctIds.length > 0) {
        const profRes = await client
          .from('profiles')
          .select('id, email, full_name')
          .in('id', distinctIds);
        if (!profRes.error && Array.isArray(profRes.data)) {
          for (const p of profRes.data as Array<{
            id?: string;
            email?: string | null;
            full_name?: string | null;
          }>) {
            if (typeof p.id === 'string') {
              profileMap.set(p.id, { email: p.email, full_name: p.full_name });
            }
          }
        }
      }

      usageRows = plainRows.map((r) => ({
        user_id: r.user_id,
        created_at: r.created_at,
        audio_duration_sec: null,
        profiles: r.user_id ? (profileMap.get(r.user_id) ?? null) : null,
      }));
    }

    const aggregated = aggregateTopDemucsConsumers(usageRows ?? [], nowMs, 15);
    return {
      ok: true,
      mode: 'supabase',
      rows: aggregated.rows,
      totalRuns30d: aggregated.totalRuns30d,
    };
  } catch (err) {
    return {
      ok: false,
      mode: 'supabase',
      rows: [],
      totalRuns30d: 0,
      error:
        err instanceof Error
          ? err.message
          : 'Không thể tải danh sách Top người dùng tiêu thụ Demucs.',
    };
  }
}

/**
 * Computes spent USD from `budget.startDateYmd` (00:00 Vietnam time) across scanned prediction entries
 * and returns estimated remaining balance + low-balance warning flag (`< $1.00`).
 */
export function computeEstimatedRemainingBalance(
  budget: ReplicateBudgetConfig,
  costEntries: ReplicateUsageCostEntry[] | undefined,
  fallback30dCostUsd: number
): {
  spentSinceStartUsd: number;
  remainingUsd: number;
  isLowBalance: boolean;
  isDepleted: boolean;
} {
  let spentSinceStartUsd = fallback30dCostUsd;
  const match = budget.startDateYmd.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (match && Array.isArray(costEntries)) {
    const VN_OFFSET_MS = 7 * 60 * 60 * 1000;
    const startUtcMs =
      Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 0, 0, 0, 0) -
      VN_OFFSET_MS;
    spentSinceStartUsd = costEntries.reduce((sum, entry) => {
      const ts = Date.parse(entry.createdAt);
      if (Number.isFinite(ts) && ts >= startUtcMs) {
        return sum + (Number.isFinite(entry.estimatedCostUsd) ? entry.estimatedCostUsd : 0);
      }
      return sum;
    }, 0);
  }
  const roundedSpent = Math.round(spentSinceStartUsd * 1_000_000) / 1_000_000;
  const remainingUsd = Math.round((budget.topUpUsd - roundedSpent) * 1_000_000) / 1_000_000;
  return {
    spentSinceStartUsd: roundedSpent,
    remainingUsd,
    isLowBalance: remainingUsd < 1.0,
    isDepleted: remainingUsd <= 0,
  };
}

/**
 * Calls Admin-protected `GET /api/replicate-usage` with Supabase Bearer JWT or local demo admin header.
 */
export async function fetchAdminReplicateUsage(
  authMode: AuthBackendMode
): Promise<FetchAdminReplicateUsageResult> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };

  if (authMode === 'supabase') {
    const client = getSupabaseClient();
    if (!client) {
      return {
        ok: false,
        status: 401,
        code: 'UNAUTHORIZED',
        error: 'Không tìm thấy phiên Supabase đang hoạt động.',
      };
    }
    const { data, error } = await client.auth.getSession();
    const accessToken = data?.session?.access_token?.trim() || '';
    if (error || !accessToken) {
      return {
        ok: false,
        status: 401,
        code: 'UNAUTHORIZED',
        error: 'Phiên đăng nhập Quản trị viên đã hết hạn. Vui lòng đăng nhập lại.',
      };
    }
    headers.Authorization = `Bearer ${accessToken}`;
  } else {
    headers['x-local-admin-demo'] = '1';
  }

  try {
    const res = await fetch('/api/replicate-usage', {
      method: 'GET',
      headers,
      cache: 'no-store',
    });

    const payload = (await res.json().catch(() => null)) as
      | ReplicateUsageSummaryPayload
      | { ok?: false; code?: string; error?: string }
      | null;

    if (!res.ok || !payload || payload.ok !== true) {
      const errObj = payload as { code?: string; error?: string } | null;
      return {
        ok: false,
        status: res.status,
        code: errObj?.code,
        error:
          errObj?.error ||
          (res.status === 501
            ? 'REPLICATE_API_TOKEN chưa được cấu hình trên máy chủ.'
            : res.status === 401 || res.status === 403
              ? 'Không có quyền truy cập thống kê Replicate.'
              : `Không thể tải thống kê Replicate (HTTP ${res.status}).`),
      };
    }

    return { ok: true, data: payload };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error:
        err instanceof Error
          ? err.message
          : 'Lỗi kết nối máy chủ khi tải thống kê Replicate.',
    };
  }
}
