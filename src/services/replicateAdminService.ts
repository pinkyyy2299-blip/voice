import type { AuthBackendMode } from '../types';
import { getSupabaseClient } from './supabaseClient';

export const REPLICATE_BUDGET_STORAGE_KEY = 'khmer_admin_replicate_budget_v1';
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
    const parsed = JSON.parse(raw) as Partial<ReplicateBudgetConfig> | null;
    if (!parsed || typeof parsed !== 'object') return fallback;
    const topUpUsd =
      typeof parsed.topUpUsd === 'number' && Number.isFinite(parsed.topUpUsd) && parsed.topUpUsd >= 0
        ? parsed.topUpUsd
        : fallback.topUpUsd;
    const vndPerUsd =
      typeof parsed.vndPerUsd === 'number' &&
      Number.isFinite(parsed.vndPerUsd) &&
      parsed.vndPerUsd >= 1000
        ? Math.round(parsed.vndPerUsd)
        : fallback.vndPerUsd;
    const startDateYmd =
      typeof parsed.startDateYmd === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed.startDateYmd)
        ? parsed.startDateYmd
        : fallback.startDateYmd;
    return { topUpUsd, startDateYmd, vndPerUsd };
  } catch {
    return fallback;
  }
}

export function saveReplicateBudgetConfig(config: ReplicateBudgetConfig): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(REPLICATE_BUDGET_STORAGE_KEY, JSON.stringify(config));
  } catch {
    // Ignore restricted iframe storage errors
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
