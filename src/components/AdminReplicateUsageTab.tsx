import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Cloud,
  Cpu,
  DollarSign,
  ExternalLink,
  HardDrive,
  Info,
  Loader2,
  RefreshCw,
  Users,
  Wallet,
  XCircle,
} from 'lucide-react';
import type { AuthBackendMode } from '../types';
import { formatDateTimeVN } from '../utils/commercialPlan';
import {
  computeEstimatedRemainingBalance,
  fetchAdminReplicateUsage,
  fetchSyncedReplicateBudgetConfig,
  fetchTopDemucsConsumers,
  loadReplicateBudgetConfig,
  saveReplicateBudgetConfig,
  saveSyncedReplicateBudgetConfig,
  type ReplicateBudgetConfig,
  type ReplicateTimeWindow,
  type ReplicateUsageSummaryPayload,
  type TopDemucsConsumerRow,
} from '../services/replicateAdminService';

interface AdminReplicateUsageTabProps {
  authMode: AuthBackendMode;
  adminEmail?: string;
  onNotify: (
    tone: 'success' | 'error' | 'info' | 'warning',
    title: string,
    description?: string
  ) => void;
}

const REPLICATE_BILLING_URL = 'https://replicate.com/account/billing';

function formatUsd(amount: number): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  const abs = Math.abs(safe);
  const sign = safe < 0 ? '-' : '';
  if (abs === 0) return '$0.0000';
  if (abs < 0.01) return `${sign}$${abs.toFixed(5)}`;
  if (abs < 1) return `${sign}$${abs.toFixed(4)}`;
  return `${sign}$${abs.toFixed(2)}`;
}

function formatVnd(amountUsd: number, vndPerUsd: number): string {
  const vnd = Math.round((Number.isFinite(amountUsd) ? amountUsd : 0) * vndPerUsd);
  return `${new Intl.NumberFormat('vi-VN').format(vnd)}đ`;
}

function formatDurationSec(sec: number): string {
  const safe = Math.max(0, Number.isFinite(sec) ? sec : 0);
  if (safe < 60) return `${safe.toFixed(1)}s`;
  const mins = Math.floor(safe / 60);
  const rem = safe - mins * 60;
  return `${safe.toFixed(1)}s (${mins}p ${rem.toFixed(0)}s)`;
}

function formatCompactAudioDuration(sec: number): string {
  const safe = Math.max(0, Number.isFinite(sec) ? sec : 0);
  if (safe <= 0) return '—';
  if (safe < 60) return `${Math.round(safe)}s`;
  const mins = Math.floor(safe / 60);
  const rem = Math.round(safe - mins * 60);
  return `${mins}p ${rem.toString().padStart(2, '0')}s`;
}

function getStatusBadge(status: string): { label: string; className: string } {
  const s = status.toLowerCase();
  if (s === 'succeeded') {
    return {
      label: 'Thành công',
      className:
        'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30',
    };
  }
  if (s === 'failed') {
    return {
      label: 'Lỗi',
      className: 'bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/30',
    };
  }
  if (s === 'canceled' || s === 'cancelled') {
    return {
      label: 'Đã hủy',
      className: 'bg-slate-500/15 text-slate-600 dark:text-slate-300 border-slate-500/30',
    };
  }
  return {
    label: status || 'Đang xử lý',
    className: 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30',
  };
}

export const AdminReplicateUsageTab: React.FC<AdminReplicateUsageTabProps> = ({
  authMode,
  adminEmail,
  onNotify,
}) => {
  const [timeWindow, setTimeWindow] = useState<ReplicateTimeWindow>('last30Days');
  const [consumerWindow, setConsumerWindow] = useState<'7d' | '30d'>('30d');
  const [isLoading, setIsLoading] = useState(false);
  const [summary, setSummary] = useState<ReplicateUsageSummaryPayload | null>(null);
  const [errorState, setErrorState] = useState<{
    status: number;
    code?: string;
    message: string;
  } | null>(null);

  const [budget, setBudget] = useState<ReplicateBudgetConfig>(() =>
    loadReplicateBudgetConfig()
  );
  const [budgetSyncState, setBudgetSyncState] = useState<'idle' | 'syncing' | 'cloud' | 'local'>(
    authMode === 'supabase' ? 'syncing' : 'local'
  );
  const budgetSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [topConsumers, setTopConsumers] = useState<TopDemucsConsumerRow[]>([]);
  const [isLoadingConsumers, setIsLoadingConsumers] = useState(false);
  const [consumersError, setConsumersError] = useState<string | null>(null);

  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;

  const scheduleCloudBudgetSave = useCallback(
    (nextConfig: ReplicateBudgetConfig) => {
      if (authMode !== 'supabase') {
        setBudgetSyncState('local');
        return;
      }
      if (budgetSaveTimerRef.current) {
        clearTimeout(budgetSaveTimerRef.current);
      }
      setBudgetSyncState('syncing');
      budgetSaveTimerRef.current = setTimeout(() => {
        void saveSyncedReplicateBudgetConfig(authMode, nextConfig, adminEmail).then((res) => {
          setBudgetSyncState(res.source === 'cloud' ? 'cloud' : 'local');
        });
      }, 600);
    },
    [authMode, adminEmail]
  );

  useEffect(() => {
    return () => {
      if (budgetSaveTimerRef.current) {
        clearTimeout(budgetSaveTimerRef.current);
      }
    };
  }, []);

  const updateBudget = (patch: Partial<ReplicateBudgetConfig>) => {
    setBudget((prev) => {
      const next: ReplicateBudgetConfig = {
        topUpUsd:
          patch.topUpUsd !== undefined && Number.isFinite(patch.topUpUsd) && patch.topUpUsd >= 0
            ? patch.topUpUsd
            : prev.topUpUsd,
        startDateYmd:
          patch.startDateYmd !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(patch.startDateYmd)
            ? patch.startDateYmd
            : prev.startDateYmd,
        vndPerUsd:
          patch.vndPerUsd !== undefined && Number.isFinite(patch.vndPerUsd) && patch.vndPerUsd >= 1000
            ? Math.round(patch.vndPerUsd)
            : prev.vndPerUsd,
      };
      saveReplicateBudgetConfig(next);
      scheduleCloudBudgetSave(next);
      return next;
    });
  };

  const loadBudgetFromCloud = useCallback(async () => {
    if (authMode !== 'supabase') {
      setBudgetSyncState('local');
      return;
    }
    setBudgetSyncState('syncing');
    const res = await fetchSyncedReplicateBudgetConfig(authMode);
    setBudget(res.config);
    setBudgetSyncState(res.source === 'cloud' ? 'cloud' : 'local');
  }, [authMode]);

  const loadTopConsumers = useCallback(async () => {
    setIsLoadingConsumers(true);
    setConsumersError(null);
    try {
      const res = await fetchTopDemucsConsumers(authMode);
      if (!res.ok) {
        setTopConsumers([]);
        setConsumersError(res.error || 'Không thể tải danh sách người dùng tiêu thụ Demucs.');
        return;
      }
      setTopConsumers(res.rows);
    } finally {
      setIsLoadingConsumers(false);
    }
  }, [authMode]);

  const loadUsage = useCallback(
    async (isManualRefresh = false) => {
      setIsLoading(true);
      setErrorState(null);
      try {
        const res = await fetchAdminReplicateUsage(authMode);
        if (res.ok === false) {
          setSummary(null);
          setErrorState({
            status: res.status,
            code: res.code,
            message: res.error,
          });
          if (isManualRefresh && res.code !== 'VOCAL_API_NOT_CONFIGURED') {
            onNotifyRef.current('error', 'Không tải được thống kê Replicate', res.error);
          }
          return;
        }
        setSummary(res.data);
        if (isManualRefresh) {
          onNotifyRef.current('success', 'Đã cập nhật số liệu tiêu thụ Replicate.');
        }
      } finally {
        setIsLoading(false);
      }
    },
    [authMode]
  );

  // Lazy-fetch only when Admin opens this tab
  useEffect(() => {
    void loadBudgetFromCloud();
    void loadUsage(false);
    void loadTopConsumers();
  }, [loadBudgetFromCloud, loadUsage, loadTopConsumers]);

  const activeBucket = useMemo(() => {
    if (!summary) {
      return {
        totalRuns: 0,
        succeededRuns: 0,
        failedRuns: 0,
        totalPredictSec: 0,
        estimatedCostUsd: 0,
        avgCostPerRunUsd: 0,
      };
    }
    return summary.buckets[timeWindow];
  }, [summary, timeWindow]);

  const balanceInfo = useMemo(
    () =>
      computeEstimatedRemainingBalance(
        budget,
        summary?.costEntries,
        summary?.buckets.last30Days.estimatedCostUsd ?? 0
      ),
    [budget, summary]
  );

  const displayedConsumers = useMemo(() => {
    const filtered = topConsumers.filter((row) =>
      consumerWindow === '7d' ? row.runs7d > 0 : row.runs30d > 0
    );
    return [...filtered].sort((a, b) => {
      const runsA = consumerWindow === '7d' ? a.runs7d : a.runs30d;
      const runsB = consumerWindow === '7d' ? b.runs7d : b.runs30d;
      if (runsB !== runsA) return runsB - runsA;
      const durA = consumerWindow === '7d' ? a.totalDurationSec7d : a.totalDurationSec30d;
      const durB = consumerWindow === '7d' ? b.totalDurationSec7d : b.totalDurationSec30d;
      return durB - durA;
    });
  }, [topConsumers, consumerWindow]);

  const isNotConfigured = errorState?.code === 'VOCAL_API_NOT_CONFIGURED' || errorState?.status === 501;

  return (
    <div data-testid="admin-replicate-usage-tab" className="space-y-4">
      {/* 1. Top Connection & Action Bar */}
      <div className="rounded-xl border border-slate-200 dark:border-white/10 bg-slate-50/80 dark:bg-slate-950/60 p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5 min-w-0">
          {summary ? (
            <span
              data-testid="replicate-status-badge"
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-xs font-semibold bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30"
            >
              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>
                Đã kết nối @{summary.account?.username || 'replicate'}
              </span>
            </span>
          ) : isNotConfigured ? (
            <span
              data-testid="replicate-status-badge"
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-xs font-semibold bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30"
            >
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>Chưa cấu hình REPLICATE_API_TOKEN</span>
            </span>
          ) : errorState ? (
            <span
              data-testid="replicate-status-badge"
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-xs font-semibold bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/30"
            >
              <XCircle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>Lỗi kết nối Replicate (HTTP {errorState.status || '?'})</span>
            </span>
          ) : (
            <span
              data-testid="replicate-status-badge"
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-xs font-semibold bg-slate-200/70 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-300 dark:border-white/10"
            >
              <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" aria-hidden="true" />
              <span>Đang tải số liệu Replicate...</span>
            </span>
          )}

          {/* Budget Sync Status Indicator */}
          <span
            data-testid="replicate-budget-sync-badge"
            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[11px] font-medium ${
              budgetSyncState === 'cloud'
                ? 'bg-cyan-500/10 text-cyan-700 dark:text-cyan-300 border-cyan-500/25'
                : budgetSyncState === 'syncing'
                  ? 'bg-slate-200/70 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-300 dark:border-white/10'
                  : 'bg-slate-100 dark:bg-slate-800/70 text-slate-600 dark:text-slate-400 border-slate-200 dark:border-white/10'
            }`}
          >
            {budgetSyncState === 'syncing' ? (
              <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
            ) : budgetSyncState === 'cloud' ? (
              <Cloud className="w-3 h-3" aria-hidden="true" />
            ) : (
              <HardDrive className="w-3 h-3" aria-hidden="true" />
            )}
            <span>
              {budgetSyncState === 'cloud'
                ? 'Ngân sách: Đồng bộ Cloud'
                : budgetSyncState === 'syncing'
                  ? 'Đang đồng bộ ngân sách...'
                  : 'Ngân sách: Lưu cục bộ'}
            </span>
          </span>

          {summary?.fetchedAtIso ? (
            <span className="text-[11px] text-slate-500 dark:text-slate-400">
              Cập nhật: {formatDateTimeVN(summary.fetchedAtIso)}
              {summary.pagesScanned > 1 ? ` · Quét ${summary.pagesScanned} trang` : ''}
            </span>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            data-testid="replicate-refresh-button"
            onClick={() => {
              void loadBudgetFromCloud();
              void loadUsage(true);
              void loadTopConsumers();
            }}
            disabled={isLoading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-white/10 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 transition-colors disabled:opacity-60"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} aria-hidden="true" />
            <span>Làm mới số liệu</span>
          </button>

          <a
            href={REPLICATE_BILLING_URL}
            target="_blank"
            rel="noopener noreferrer"
            data-testid="replicate-billing-link"
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-semibold transition-colors"
          >
            <span>Mở trang Billing / Nạp tiền Replicate</span>
            <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
          </a>
        </div>
      </div>

      {/* Error / Not Configured Notice */}
      {errorState ? (
        <div
          className={`rounded-xl border p-4 text-xs space-y-1.5 ${
            isNotConfigured
              ? 'bg-amber-50 dark:bg-amber-500/10 border-amber-300/70 dark:border-amber-500/30 text-amber-800 dark:text-amber-200'
              : 'bg-rose-50 dark:bg-rose-500/10 border-rose-300/70 dark:border-rose-500/30 text-rose-800 dark:text-rose-200'
          }`}
        >
          <p className="font-semibold">
            {isNotConfigured
              ? 'Chưa gắn biến môi trường REPLICATE_API_TOKEN trên máy chủ'
              : 'Không thể lấy dữ liệu tiêu thụ từ Replicate API'}
          </p>
          <p className="opacity-90 leading-relaxed">{errorState.message}</p>
        </div>
      ) : null}

      {/* Low Balance Warning Banner (< $1.00) */}
      {summary && balanceInfo.isLowBalance ? (
        <div
          data-testid="replicate-low-balance-alert"
          className={`rounded-xl border p-3.5 flex flex-wrap items-center justify-between gap-3 text-xs ${
            balanceInfo.isDepleted
              ? 'bg-rose-50 dark:bg-rose-500/15 border-rose-300 dark:border-rose-500/40 text-rose-800 dark:text-rose-200'
              : 'bg-amber-50 dark:bg-amber-500/15 border-amber-300 dark:border-amber-500/40 text-amber-800 dark:text-amber-200'
          }`}
        >
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
            <div>
              <p className="font-bold">
                {balanceInfo.isDepleted
                  ? 'Cảnh báo: Ước tính credit Replicate đã hết (≤ $0.00)'
                  : `Cảnh báo: Số dư Replicate ước tính sắp hết (${formatUsd(balanceInfo.remainingUsd)} < $1.00)`}
              </p>
              <p className="mt-0.5 opacity-90">
                Vui lòng mở trang Billing Replicate để kiểm tra số dư thực tế và nạp thêm credit để tránh gián đoạn tách giọng AI Demucs.
              </p>
            </div>
          </div>
          <a
            href={REPLICATE_BILLING_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-slate-900 dark:bg-white text-white dark:text-slate-900 font-semibold whitespace-nowrap hover:opacity-90 transition-opacity"
          >
            <span>Nạp credit ngay</span>
            <ExternalLink className="w-3 h-3" aria-hidden="true" />
          </a>
        </div>
      ) : null}

      {/* 2. Quick Time Filter + Exchange Rate Control */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex items-center rounded-xl bg-slate-100 dark:bg-slate-800/80 p-1 border border-slate-200 dark:border-white/10">
          {(
            [
              { id: 'today', label: 'Hôm nay', testId: 'replicate-range-today' },
              { id: 'last7Days', label: '7 ngày', testId: 'replicate-range-7d' },
              { id: 'last30Days', label: '30 ngày', testId: 'replicate-range-30d' },
            ] as const
          ).map((opt) => {
            const active = timeWindow === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                data-testid={opt.testId}
                onClick={() => setTimeWindow(opt.id)}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                  active
                    ? 'bg-white dark:bg-slate-900 text-cyan-700 dark:text-amber-300 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-400">
          <label htmlFor="replicate-vnd-rate-input" className="font-medium whitespace-nowrap">
            Tỷ giá quy đổi:
          </label>
          <input
            id="replicate-vnd-rate-input"
            type="number"
            min={10000}
            max={50000}
            step={100}
            value={budget.vndPerUsd}
            onChange={(e) => {
              const val = Number(e.target.value);
              if (Number.isFinite(val) && val >= 1000) {
                updateBudget({ vndPerUsd: val });
              }
            }}
            className="w-24 rounded-lg border border-slate-200 dark:border-white/10 bg-white dark:bg-slate-950 px-2.5 py-1 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100"
          />
          <span className="text-[11px]">đ/USD</span>
        </div>
      </div>

      {/* 3. Four KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        {/* KPI 1: Spend USD & VND */}
        <div
          data-testid="replicate-kpi-cost"
          className="rounded-xl border border-slate-200 dark:border-white/10 bg-white dark:bg-slate-950/60 p-4 space-y-1.5"
        >
          <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
            <span>Chi phí tiêu thụ</span>
            <DollarSign className="w-3.5 h-3.5 text-cyan-600 dark:text-amber-400" aria-hidden="true" />
          </div>
          <div className="text-xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-50">
            {formatUsd(activeBucket.estimatedCostUsd)}
          </div>
          <div className="text-xs font-medium text-cyan-700 dark:text-amber-300 font-mono tabular-nums">
            ≈ {formatVnd(activeBucket.estimatedCostUsd, budget.vndPerUsd)}
          </div>
        </div>

        {/* KPI 2: Total / Succeeded / Failed Runs */}
        <div
          data-testid="replicate-kpi-runs"
          className="rounded-xl border border-slate-200 dark:border-white/10 bg-white dark:bg-slate-950/60 p-4 space-y-1.5"
        >
          <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
            <span>Số lượt tách giọng</span>
            <Cpu className="w-3.5 h-3.5 text-indigo-500" aria-hidden="true" />
          </div>
          <div className="text-xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-50">
            {activeBucket.totalRuns} lượt
          </div>
          <div className="flex items-center gap-2 text-xs">
            <span className="text-emerald-600 dark:text-emerald-400 font-semibold">
              {activeBucket.succeededRuns} thành công
            </span>
            <span className="text-slate-400">·</span>
            <span
              className={
                activeBucket.failedRuns > 0
                  ? 'text-rose-600 dark:text-rose-400 font-semibold'
                  : 'text-slate-500 dark:text-slate-400'
              }
            >
              {activeBucket.failedRuns} lỗi
            </span>
          </div>
        </div>

        {/* KPI 3: Total GPU Time + Avg Cost per Video */}
        <div
          data-testid="replicate-kpi-gpu"
          className="rounded-xl border border-slate-200 dark:border-white/10 bg-white dark:bg-slate-950/60 p-4 space-y-1.5"
        >
          <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
            <span>Tổng thời gian GPU</span>
            <Clock className="w-3.5 h-3.5 text-violet-500" aria-hidden="true" />
          </div>
          <div className="text-lg font-bold font-mono tabular-nums text-slate-900 dark:text-slate-50">
            {formatDurationSec(activeBucket.totalPredictSec)}
          </div>
          <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
            TB/video: {formatUsd(activeBucket.avgCostPerRunUsd)} ({formatVnd(activeBucket.avgCostPerRunUsd, budget.vndPerUsd)})
          </div>
        </div>

        {/* KPI 4: Estimated Remaining Credit Balance */}
        <div
          data-testid="replicate-kpi-balance"
          className={`rounded-xl border p-4 space-y-2 ${
            balanceInfo.isLowBalance && summary
              ? balanceInfo.isDepleted
                ? 'border-rose-300 dark:border-rose-500/40 bg-rose-50/60 dark:bg-rose-500/10'
                : 'border-amber-300 dark:border-amber-500/40 bg-amber-50/60 dark:bg-amber-500/10'
              : 'border-slate-200 dark:border-white/10 bg-white dark:bg-slate-950/60'
          }`}
        >
          <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
            <span>Ước tính số dư còn lại</span>
            <Wallet className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
          </div>
          <div
            className={`text-xl font-bold font-mono tabular-nums ${
              balanceInfo.isDepleted
                ? 'text-rose-700 dark:text-rose-300'
                : balanceInfo.isLowBalance
                  ? 'text-amber-700 dark:text-amber-300'
                  : 'text-emerald-700 dark:text-emerald-300'
            }`}
          >
            {formatUsd(balanceInfo.remainingUsd)}
          </div>
          <div className="grid grid-cols-2 gap-1.5 pt-0.5">
            <div>
              <label
                htmlFor="replicate-topup-usd"
                className="block text-[10px] text-slate-500 dark:text-slate-400 mb-0.5"
              >
                Đã nạp (USD)
              </label>
              <input
                id="replicate-topup-usd"
                data-testid="replicate-topup-input"
                type="number"
                min={0}
                step={0.5}
                value={budget.topUpUsd}
                onChange={(e) => {
                  const val = Number(e.target.value);
                  if (Number.isFinite(val) && val >= 0) {
                    updateBudget({ topUpUsd: val });
                  }
                }}
                className="w-full rounded-md border border-slate-200 dark:border-white/10 bg-white dark:bg-slate-900 px-2 py-1 text-[11px] font-mono tabular-nums text-slate-900 dark:text-slate-100"
              />
            </div>
            <div>
              <label
                htmlFor="replicate-budget-start"
                className="block text-[10px] text-slate-500 dark:text-slate-400 mb-0.5"
              >
                Từ ngày
              </label>
              <input
                id="replicate-budget-start"
                data-testid="replicate-budget-start-input"
                type="date"
                value={budget.startDateYmd}
                onChange={(e) => {
                  if (e.target.value) {
                    updateBudget({ startDateYmd: e.target.value });
                  }
                }}
                className="w-full rounded-md border border-slate-200 dark:border-white/10 bg-white dark:bg-slate-900 px-1.5 py-1 text-[11px] font-mono text-slate-900 dark:text-slate-100"
              />
            </div>
          </div>
        </div>
      </div>

      {/* 4. Transparent 1-line methodology note */}
      <div className="rounded-lg bg-slate-100/80 dark:bg-slate-800/50 border border-slate-200 dark:border-white/10 px-3.5 py-2 flex items-start gap-2 text-[11px] text-slate-600 dark:text-slate-300">
        <Info className="w-3.5 h-3.5 text-cyan-600 dark:text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
        <p className="leading-snug">
          Replicate không cung cấp API đọc số dư trực tiếp; chi phí được tính chuẩn từ thời gian GPU thực chạy (
          <code className="font-mono">predict_time</code>) trên Nvidia T4 ($0.000225/giây). Bấm Mở Billing để đối chiếu số dư chính xác.
        </p>
      </div>

      {/* 5. Top Demucs Consumers (7d / 30d) */}
      <div
        data-testid="replicate-top-consumers-card"
        className="rounded-xl border border-slate-200 dark:border-white/10 overflow-hidden bg-white dark:bg-slate-950/60"
      >
        <div className="px-4 py-2.5 border-b border-slate-200 dark:border-white/10 flex flex-wrap items-center justify-between gap-2 bg-slate-50/70 dark:bg-slate-900/60">
          <div className="flex items-center gap-2">
            <Users className="w-3.5 h-3.5 text-cyan-600 dark:text-amber-400" aria-hidden="true" />
            <h3 className="text-xs font-bold text-slate-800 dark:text-slate-100">
              Top người dùng tiêu thụ Demucs
            </h3>
          </div>
          <div className="inline-flex items-center rounded-lg bg-slate-200/70 dark:bg-slate-800 p-0.5 text-[11px]">
            <button
              type="button"
              data-testid="top-consumers-7d"
              onClick={() => setConsumerWindow('7d')}
              className={`px-2.5 py-0.5 rounded-md font-semibold transition-colors ${
                consumerWindow === '7d'
                  ? 'bg-white dark:bg-slate-900 text-cyan-700 dark:text-amber-300 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              7 ngày
            </button>
            <button
              type="button"
              data-testid="top-consumers-30d"
              onClick={() => setConsumerWindow('30d')}
              className={`px-2.5 py-0.5 rounded-md font-semibold transition-colors ${
                consumerWindow === '30d'
                  ? 'bg-white dark:bg-slate-900 text-cyan-700 dark:text-amber-300 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              30 ngày
            </button>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-white/10 bg-slate-50/60 dark:bg-slate-900/40 text-[11px] text-slate-500 dark:text-slate-400">
                <th className="py-2 px-3.5 font-semibold w-10">#</th>
                <th className="py-2 px-3.5 font-semibold whitespace-nowrap">Tài khoản (Email)</th>
                <th className="py-2 px-3.5 font-semibold text-right whitespace-nowrap">Số lượt</th>
                <th className="py-2 px-3.5 font-semibold text-right whitespace-nowrap">Tổng thời lượng audio</th>
                <th className="py-2 px-3.5 font-semibold text-right whitespace-nowrap">Lần gần nhất</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-white/5">
              {isLoadingConsumers ? (
                <tr>
                  <td colSpan={5} className="py-6 text-center text-slate-500 dark:text-slate-400">
                    <span className="inline-flex items-center gap-2">
                      <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                      Đang tổng hợp thống kê người dùng Demucs...
                    </span>
                  </td>
                </tr>
              ) : consumersError ? (
                <tr>
                  <td colSpan={5} className="py-5 px-4 text-center text-rose-600 dark:text-rose-400">
                    {consumersError}
                  </td>
                </tr>
              ) : authMode !== 'supabase' ? (
                <tr>
                  <td colSpan={5} className="py-5 px-4 text-center text-slate-500 dark:text-slate-400">
                    Thống kê Top người dùng tiêu thụ Demucs hoạt động tự động khi bật Supabase Cloud Mode.
                  </td>
                </tr>
              ) : displayedConsumers.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-5 px-4 text-center text-slate-500 dark:text-slate-400">
                    Chưa có lượt tách giọng Demucs nào trong {consumerWindow === '7d' ? '7' : '30'} ngày gần đây.
                  </td>
                </tr>
              ) : (
                displayedConsumers.map((consumer, idx) => {
                  const runs = consumerWindow === '7d' ? consumer.runs7d : consumer.runs30d;
                  const durationSec =
                    consumerWindow === '7d'
                      ? consumer.totalDurationSec7d
                      : consumer.totalDurationSec30d;
                  return (
                    <tr
                      key={consumer.userId}
                      data-testid="top-consumer-row"
                      className="hover:bg-slate-50/70 dark:hover:bg-white/[0.02]"
                    >
                      <td className="py-2 px-3.5 font-mono text-slate-400">{idx + 1}</td>
                      <td className="py-2 px-3.5">
                        <div className="font-semibold text-slate-900 dark:text-slate-100">
                          {consumer.email}
                        </div>
                        {consumer.fullName ? (
                          <div className="text-[10px] text-slate-500 dark:text-slate-400">
                            {consumer.fullName}
                          </div>
                        ) : null}
                      </td>
                      <td className="py-2 px-3.5 text-right font-mono tabular-nums font-bold text-cyan-700 dark:text-amber-300 whitespace-nowrap">
                        {runs} lượt
                      </td>
                      <td className="py-2 px-3.5 text-right font-mono tabular-nums text-slate-700 dark:text-slate-200 whitespace-nowrap">
                        {formatCompactAudioDuration(durationSec)}
                      </td>
                      <td className="py-2 px-3.5 text-right font-mono tabular-nums text-slate-500 dark:text-slate-400 whitespace-nowrap">
                        {formatDateTimeVN(consumer.lastUsedAt)}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* 6. Recent 30 Predictions Table */}
      <div className="rounded-xl border border-slate-200 dark:border-white/10 overflow-hidden bg-white dark:bg-slate-950/60">
        <div className="px-4 py-2.5 border-b border-slate-200 dark:border-white/10 flex items-center justify-between gap-2 bg-slate-50/70 dark:bg-slate-900/60">
          <h3 className="text-xs font-bold text-slate-800 dark:text-slate-100">
            Lịch sử 30 lượt tách giọng gần nhất
          </h3>
          {summary ? (
            <span className="text-[11px] text-slate-500 dark:text-slate-400">
              Hiển thị {summary.recentPredictions.length} / {summary.buckets.last30Days.totalRuns} lượt trong 30 ngày
            </span>
          ) : null}
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-white/10 bg-slate-50/60 dark:bg-slate-900/40 text-[11px] text-slate-500 dark:text-slate-400">
                <th className="py-2.5 px-3.5 font-semibold whitespace-nowrap">Thời gian</th>
                <th className="py-2.5 px-3.5 font-semibold whitespace-nowrap">Model</th>
                <th className="py-2.5 px-3.5 font-semibold whitespace-nowrap">Trạng thái</th>
                <th className="py-2.5 px-3.5 font-semibold text-right whitespace-nowrap">Giây GPU</th>
                <th className="py-2.5 px-3.5 font-semibold text-right whitespace-nowrap">Chi phí (USD / VNĐ)</th>
                <th className="py-2.5 px-3.5 font-semibold whitespace-nowrap">Chi tiết lỗi</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-white/5">
              {isLoading && !summary ? (
                <tr>
                  <td colSpan={6} className="py-8 text-center text-slate-500 dark:text-slate-400">
                    <span className="inline-flex items-center gap-2">
                      <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                      Đang tải lịch sử tách giọng từ Replicate...
                    </span>
                  </td>
                </tr>
              ) : !summary || summary.recentPredictions.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-8 text-center text-slate-500 dark:text-slate-400">
                    {isNotConfigured
                      ? 'Chưa gắn REPLICATE_API_TOKEN trên máy chủ.'
                      : 'Chưa có lượt tách giọng Demucs nào trong 30 ngày gần đây.'}
                  </td>
                </tr>
              ) : (
                summary.recentPredictions.map((pred) => {
                  const badge = getStatusBadge(pred.status);
                  return (
                    <tr
                      key={pred.id}
                      data-testid="replicate-prediction-row"
                      className="hover:bg-slate-50/70 dark:hover:bg-white/[0.02]"
                    >
                      <td className="py-2.5 px-3.5 font-mono tabular-nums text-slate-600 dark:text-slate-400 whitespace-nowrap">
                        {formatDateTimeVN(pred.createdAt)}
                      </td>
                      <td className="py-2.5 px-3.5 font-medium text-slate-900 dark:text-slate-100 whitespace-nowrap">
                        <div>{pred.model}</div>
                        {pred.hardware ? (
                          <div className="text-[10px] text-slate-500 font-mono">{pred.hardware}</div>
                        ) : null}
                      </td>
                      <td className="py-2.5 px-3.5 whitespace-nowrap">
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded-md border text-[11px] font-semibold ${badge.className}`}
                        >
                          {badge.label}
                        </span>
                      </td>
                      <td className="py-2.5 px-3.5 font-mono tabular-nums text-right text-slate-700 dark:text-slate-200 whitespace-nowrap">
                        {pred.predictTimeSec > 0 ? `${pred.predictTimeSec.toFixed(2)}s` : '—'}
                      </td>
                      <td className="py-2.5 px-3.5 font-mono tabular-nums text-right whitespace-nowrap">
                        <div className="font-semibold text-slate-900 dark:text-slate-100">
                          {formatUsd(pred.estimatedCostUsd)}
                        </div>
                        <div className="text-[10px] text-slate-500 dark:text-slate-400">
                          {formatVnd(pred.estimatedCostUsd, budget.vndPerUsd)}
                        </div>
                      </td>
                      <td className="py-2.5 px-3.5 text-rose-600 dark:text-rose-400 max-w-[260px] truncate" title={pred.error || undefined}>
                        {pred.error || '—'}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
