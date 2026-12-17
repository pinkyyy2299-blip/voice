import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Check,
  Copy,
  Cpu,
  Download,
  Eye,
  EyeOff,
  FileJson,
  Film,
  KeyRound,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import type { UsageLogEntry, UserProfile } from '../types';
import {
  evaluateCommercialAccess,
  formatDateDDMMYYYY,
  formatDateTimeVN,
} from '../utils/commercialPlan';
import {
  buildAdminUserAuditReportFilename,
  buildAdminUserAuditReportJson,
  buildAdminUserKeysBackupFilename,
  buildAdminUserKeysBackupJson,
  fetchAdminUserDetails,
  type AdminUserDetailsData,
  type AdminUserVaultKeyRecord,
} from '../services/adminUserDetailsService';

interface AdminUserDetailDrawerProps {
  open: boolean;
  onClose: () => void;
  adminUser: UserProfile;
  targetUser: UserProfile | null;
  localUsageLogs?: UsageLogEntry[];
  onNotify: (
    tone: 'success' | 'error' | 'info' | 'warning',
    title: string,
    description?: string
  ) => void;
}

const ACTIVITY_ACTION_LABELS: Record<string, string> = {
  export_video: 'Xuất Video MP4',
  analyze_video: 'Phân tích Video',
  translate_script: 'Dịch kịch bản',
  generate_tts: 'Tạo giọng TTS',
};

const KEY_STATUS_META: Record<
  AdminUserVaultKeyRecord['status'],
  { label: string; className: string }
> = {
  ready: {
    label: 'Sẵn sàng',
    className: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30',
  },
  cooldown: {
    label: 'Hết lượt tạm (429)',
    className: 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30',
  },
  invalid: {
    label: 'Lỗi / Hết hạn',
    className: 'bg-red-500/15 text-red-700 dark:text-red-300 border-red-500/30',
  },
};

function formatDurationCompact(totalSec: number): string {
  if (!Number.isFinite(totalSec) || totalSec <= 0) return '0s';
  const rounded = Math.round(totalSec);
  if (rounded < 60) return `${rounded}s`;
  const mins = Math.floor(rounded / 60);
  const secs = rounded % 60;
  if (mins < 60) return secs > 0 ? `${mins}p ${secs}s` : `${mins}p`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}g ${remMins}p`;
}

function formatVnd(amount: number): string {
  return `${Math.round(amount).toLocaleString('vi-VN')}đ`;
}

function triggerJsonDownload(filename: string, content: string): void {
  const blob = new Blob([content], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export const AdminUserDetailDrawer: React.FC<AdminUserDetailDrawerProps> = ({
  open,
  onClose,
  adminUser,
  targetUser,
  localUsageLogs,
  onNotify,
}) => {
  const [details, setDetails] = useState<AdminUserDetailsData | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [revealedKeyIds, setRevealedKeyIds] = useState<Set<string>>(() => new Set());
  const [copiedKeyId, setCopiedKeyId] = useState<string | null>(null);
  const [includeRawKeysInReport, setIncludeRawKeysInReport] = useState(false);

  const requestSeqRef = useRef(0);
  const adminUserRef = useRef(adminUser);
  adminUserRef.current = adminUser;
  const targetUserRef = useRef(targetUser);
  targetUserRef.current = targetUser;
  const localUsageLogsRef = useRef(localUsageLogs);
  localUsageLogsRef.current = localUsageLogs;

  const wipeSensitiveRamState = useCallback(() => {
    setDetails(null);
    setRevealedKeyIds(new Set());
    setCopiedKeyId(null);
    setIncludeRawKeysInReport(false);
    setError(null);
  }, []);

  const loadDetails = useCallback(async (userId: string) => {
    const seq = ++requestSeqRef.current;
    setIsLoading(true);
    setError(null);
    setRevealedKeyIds(new Set());
    try {
      const res = await fetchAdminUserDetails(adminUserRef.current, userId, {
        targetProfileHint: targetUserRef.current ?? undefined,
        localUsageLogs: localUsageLogsRef.current,
      });
      if (seq !== requestSeqRef.current) return;
      if (res.ok === false) {
        setDetails(null);
        setError(res.error);
        return;
      }
      setDetails(res.data);
    } catch (err) {
      if (seq !== requestSeqRef.current) return;
      setDetails(null);
      setError(err instanceof Error ? err.message : 'Lỗi không xác định khi tải chi tiết.');
    } finally {
      if (seq === requestSeqRef.current) {
        setIsLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!open || !targetUser || adminUser.role !== 'admin') {
      requestSeqRef.current += 1;
      wipeSensitiveRamState();
      return;
    }
    wipeSensitiveRamState();
    void loadDetails(targetUser.id);
    return () => {
      requestSeqRef.current += 1;
      wipeSensitiveRamState();
    };
  }, [open, targetUser?.id, adminUser.role, loadDetails, wipeSensitiveRamState]);

  // Strict security guard: NEVER render for non-admin accounts
  if (!open || !targetUser || adminUser.role !== 'admin') {
    return null;
  }

  const effectiveProfile: UserProfile = details
    ? {
        id: details.profile.id,
        email: details.profile.email,
        fullName: details.profile.fullName,
        role: details.profile.role,
        plan: details.profile.plan,
        status: details.profile.status,
        expiresAt: details.profile.expiresAt,
        createdAt: details.profile.createdAt,
        authMode: adminUser.authMode,
      }
    : targetUser;

  const accessEval = evaluateCommercialAccess(effectiveProfile);

  const toggleRevealKey = (keyId: string) => {
    setRevealedKeyIds((prev) => {
      const next = new Set(prev);
      if (next.has(keyId)) next.delete(keyId);
      else next.add(keyId);
      return next;
    });
  };

  const handleCopyKey = async (item: AdminUserVaultKeyRecord) => {
    try {
      await navigator.clipboard.writeText(item.key);
      setCopiedKeyId(item.id);
      window.setTimeout(() => {
        setCopiedKeyId((prev) => (prev === item.id ? null : prev));
      }, 1800);
      onNotify('success', `Đã sao chép API Key "${item.label}"`);
    } catch {
      onNotify('warning', 'Không thể truy cập Clipboard của trình duyệt.');
    }
  };

  const handleDownloadKeysBackup = () => {
    if (!details || details.vault.keys.length === 0) {
      onNotify('warning', 'Tài khoản này chưa lưu API Key Google AI Studio nào để sao lưu.');
      return;
    }
    const json = buildAdminUserKeysBackupJson(details);
    const filename = buildAdminUserKeysBackupFilename(details.profile.email);
    triggerJsonDownload(filename, json);
    onNotify(
      'success',
      `Đã xuất sao lưu ${details.vault.keys.length} Key (.JSON)`,
      `File ${filename} có thể nạp lại trực tiếp bằng nút Khôi phục trong Kho API Key.`
    );
  };

  const handleDownloadAuditReport = () => {
    if (!details) return;
    const json = buildAdminUserAuditReportJson(details, {
      includeRawKeys: includeRawKeysInReport,
    });
    const filename = buildAdminUserAuditReportFilename(details.profile.email);
    triggerJsonDownload(filename, json);
    onNotify(
      'success',
      `Đã xuất báo cáo chi tiết (${includeRawKeysInReport ? 'kèm Key gốc' : 'đã ẩn Key'})`,
      filename
    );
  };

  const handleDrawerClose = () => {
    wipeSensitiveRamState();
    onClose();
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="admin-user-detail-title"
      data-testid="admin-user-detail-drawer"
      className="fixed inset-0 z-[60] flex justify-end bg-slate-950/70 backdrop-blur-xs"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) handleDrawerClose();
      }}
    >
      <div className="w-full max-w-[760px] h-full bg-white dark:bg-[#0B1221] border-l border-slate-200 dark:border-white/10 shadow-2xl flex flex-col overflow-hidden">
        {/* Drawer Header */}
        <div className="px-5 py-4 border-b border-slate-200 dark:border-white/10 bg-slate-50/90 dark:bg-slate-950/80 shrink-0">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h3
                  id="admin-user-detail-title"
                  className="text-base font-bold text-slate-900 dark:text-slate-50 truncate"
                >
                  {effectiveProfile.email}
                </h3>
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-500/15 border border-emerald-500/30 text-[10px] font-bold text-emerald-700 dark:text-emerald-300">
                  <ShieldCheck className="w-3 h-3" aria-hidden="true" />
                  <span>Mã hóa AES-256-GCM · Chỉ Admin</span>
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600 dark:text-slate-400">
                <span className="font-semibold text-slate-800 dark:text-slate-200">
                  {effectiveProfile.fullName}
                </span>
                <span>·</span>
                <span className="px-1.5 py-0.5 rounded bg-cyan-500/15 text-cyan-800 dark:text-cyan-300 font-bold text-[11px]">
                  {accessEval.planDisplayLabel}
                </span>
                <span>·</span>
                <span className="font-mono tabular-nums">
                  {effectiveProfile.role === 'admin' || accessEval.isLifetime
                    ? 'Hạn: Vĩnh viễn'
                    : effectiveProfile.expiresAt
                      ? `Hạn: ${formatDateDDMMYYYY(effectiveProfile.expiresAt)}`
                      : 'Không giới hạn'}
                </span>
                <span>·</span>
                <span
                  className={`font-semibold ${
                    effectiveProfile.status === 'locked'
                      ? 'text-red-600 dark:text-red-400'
                      : accessEval.isExpired
                        ? 'text-amber-700 dark:text-amber-300'
                        : 'text-emerald-700 dark:text-emerald-400'
                  }`}
                >
                  {effectiveProfile.status === 'locked'
                    ? 'Bị khóa'
                    : accessEval.isExpired
                      ? 'Hết hạn'
                      : 'Hoạt động'}
                </span>
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => void loadDetails(targetUser.id)}
                disabled={isLoading}
                aria-label="Làm mới chi tiết tài khoản"
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-white/10 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 transition-colors"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} aria-hidden="true" />
                <span>Làm mới</span>
              </button>
              <button
                type="button"
                data-testid="admin-user-detail-close"
                onClick={handleDrawerClose}
                aria-label="Đóng chi tiết tài khoản"
                className="p-2 rounded-lg text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-200/70 dark:hover:bg-slate-800 transition-colors"
              >
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>
          </div>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 overflow-y-auto studio-scroll p-5 space-y-5">
          {isLoading && !details ? (
            <div className="h-56 flex flex-col items-center justify-center gap-2.5 text-xs text-slate-500 dark:text-slate-400">
              <Loader2 className="w-5 h-5 animate-spin text-cyan-500" aria-hidden="true" />
              <span>Đang tổng hợp số liệu Video, chi phí AI và giải mã Kho API Key...</span>
            </div>
          ) : error ? (
            <div className="rounded-xl border border-red-500/35 bg-red-500/10 p-4 flex items-start gap-3 text-xs text-red-700 dark:text-red-300">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
              <div className="space-y-2">
                <div className="font-bold">Không thể tải chi tiết tài khoản</div>
                <div>{error}</div>
                <button
                  type="button"
                  onClick={() => void loadDetails(targetUser.id)}
                  className="px-3 py-1.5 rounded-lg bg-red-600 hover:bg-red-500 text-white font-semibold"
                >
                  Thử tải lại
                </button>
              </div>
            </div>
          ) : details ? (
            <>
              {/* 1. 4 KPI Cards */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div className="rounded-xl border border-slate-200 dark:border-white/10 bg-slate-50/80 dark:bg-slate-900/70 p-3.5 space-y-1">
                  <div className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                    <Film className="w-3.5 h-3.5 text-cyan-500" aria-hidden="true" />
                    <span>Video đã xuất</span>
                  </div>
                  <div
                    data-testid="admin-detail-kpi-videos"
                    className="text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-white"
                  >
                    {details.usage.exportVideoCount}
                  </div>
                  <div className="text-[10px] text-slate-500 dark:text-slate-400">
                    Tổng thời lượng: {formatDurationCompact(details.usage.totalVideoDurationSec)}
                  </div>
                </div>

                <div className="rounded-xl border border-slate-200 dark:border-white/10 bg-slate-50/80 dark:bg-slate-900/70 p-3.5 space-y-1">
                  <div className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                    <Sparkles className="w-3.5 h-3.5 text-violet-500" aria-hidden="true" />
                    <span>Lượt AI (Phân tích + TTS)</span>
                  </div>
                  <div
                    data-testid="admin-detail-kpi-ai-runs"
                    className="text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-white"
                  >
                    {details.usage.totalAiRuns}
                  </div>
                  <div className="text-[10px] text-slate-500 dark:text-slate-400">
                    PT: {details.usage.analyzeVideoCount} · Dịch: {details.usage.translateScriptCount} · TTS:{' '}
                    {details.usage.generateTtsCount}
                  </div>
                </div>

                <div className="rounded-xl border border-slate-200 dark:border-white/10 bg-slate-50/80 dark:bg-slate-900/70 p-3.5 space-y-1">
                  <div className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                    <Cpu className="w-3.5 h-3.5 text-amber-500" aria-hidden="true" />
                    <span>Chi phí Demucs ước tính</span>
                  </div>
                  <div
                    data-testid="admin-detail-kpi-demucs-cost"
                    className="text-xl font-bold font-mono tabular-nums text-amber-700 dark:text-amber-300"
                  >
                    ${details.demucs.estimatedCostUsd.toFixed(4)}
                  </div>
                  <div className="text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                    ≈ {formatVnd(details.demucs.estimatedCostVnd)} ({details.demucs.runsAll} lượt)
                  </div>
                </div>

                <div className="rounded-xl border border-slate-200 dark:border-white/10 bg-slate-50/80 dark:bg-slate-900/70 p-3.5 space-y-1">
                  <div className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                    <KeyRound className="w-3.5 h-3.5 text-emerald-500" aria-hidden="true" />
                    <span>Key Google AI Studio</span>
                  </div>
                  <div
                    data-testid="admin-detail-kpi-keys"
                    className="text-2xl font-bold font-mono tabular-nums text-emerald-700 dark:text-emerald-400"
                  >
                    {details.vault.keys.length}
                  </div>
                  <div className="text-[10px] text-slate-500 dark:text-slate-400">
                    {details.vault.vaultFormat === 'v2'
                      ? 'Vault v2 (AES-256-GCM)'
                      : details.vault.vaultFormat === 'v1_legacy'
                        ? 'Vault v1 cũ'
                        : 'Chưa lưu Key'}
                  </div>
                </div>
              </div>

              {/* 2. AI Cost & Quota Breakdown */}
              <div className="rounded-xl border border-slate-200 dark:border-white/10 bg-slate-50/60 dark:bg-slate-900/50 p-4 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <h4 className="text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-200 flex items-center gap-1.5">
                    <Cpu className="w-3.5 h-3.5 text-cyan-500" aria-hidden="true" />
                    <span>Chi phí & Hạn mức AI</span>
                  </h4>
                  <span className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                    T4 GPU: ${details.demucs.rateUsdPerSec}/s · {details.demucs.vndPerUsd.toLocaleString('vi-VN')}đ/USD
                  </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  <div className="rounded-lg border border-slate-200 dark:border-white/10 bg-white dark:bg-slate-950/60 p-3 space-y-1.5">
                    <div className="font-bold text-slate-800 dark:text-slate-100">
                      Tách giọng Demucs (GPU Replicate)
                    </div>
                    <div className="flex items-center justify-between text-slate-600 dark:text-slate-400">
                      <span>7 ngày / 30 ngày / Toàn bộ:</span>
                      <span className="font-mono font-bold text-slate-900 dark:text-slate-100 tabular-nums">
                        {details.demucs.runs7d} / {details.demucs.runs30d} / {details.demucs.runsAll} lượt
                      </span>
                    </div>
                    <div className="flex items-center justify-between text-slate-600 dark:text-slate-400">
                      <span>Tổng thời lượng audio:</span>
                      <span className="font-mono font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                        {formatDurationCompact(details.demucs.totalAudioDurationSec)} (GPU ~
                        {details.demucs.estimatedGpuSec.toFixed(1)}s)
                      </span>
                    </div>
                    <div className="flex items-center justify-between text-slate-600 dark:text-slate-400">
                      <span>Chi phí ước tính:</span>
                      <span className="font-mono font-bold text-amber-700 dark:text-amber-300 tabular-nums">
                        ${details.demucs.estimatedCostUsd.toFixed(4)} (≈ {formatVnd(details.demucs.estimatedCostVnd)})
                      </span>
                    </div>
                  </div>

                  <div className="rounded-lg border border-slate-200 dark:border-white/10 bg-white dark:bg-slate-950/60 p-3 space-y-1.5">
                    <div className="font-bold text-slate-800 dark:text-slate-100">
                      Dùng thử 0-Config vs BYOK (Key cá nhân)
                    </div>
                    <div className="flex items-center justify-between text-slate-600 dark:text-slate-400">
                      <span>Video 0-Config đã dùng:</span>
                      <span className="font-mono font-bold text-cyan-700 dark:text-cyan-300 tabular-nums">
                        {details.profile.zeroConfigTrialUsed} / 3 video
                      </span>
                    </div>
                    <div className="flex items-center justify-between text-slate-600 dark:text-slate-400">
                      <span>Lượt gọi phụ (TTS/dịch 0-Config):</span>
                      <span className="font-mono font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                        {details.profile.zeroConfigFollowupCalls} lượt
                      </span>
                    </div>
                    <div className="flex items-center justify-between text-slate-600 dark:text-slate-400">
                      <span>Chi phí máy chủ khi dùng BYOK:</span>
                      <span className="font-mono font-bold text-emerald-700 dark:text-emerald-400">
                        $0 (Key khách tự trả)
                      </span>
                    </div>
                  </div>
                </div>
              </div>

              {/* 3. Account Google AI Studio API Key Vault */}
              <div className="rounded-xl border border-slate-200 dark:border-white/10 bg-slate-50/60 dark:bg-slate-900/50 p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h4 className="text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-200 flex items-center gap-1.5">
                      <KeyRound className="w-3.5 h-3.5 text-emerald-500" aria-hidden="true" />
                      <span>Kho API Key Google AI Studio của tài khoản ({details.vault.keys.length})</span>
                    </h4>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                      Mặc định ẩn ký tự giữa. Giải mã tạm thời trong bộ nhớ RAM và tự xóa sạch ngay khi đóng.
                    </p>
                  </div>

                  {details.vault.updatedAt ? (
                    <span className="text-[10px] font-mono text-slate-500 dark:text-slate-400">
                      Đồng bộ: {formatDateTimeVN(details.vault.updatedAt)}
                    </span>
                  ) : null}
                </div>

                {details.vault.decryptWarning ? (
                  <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300 flex items-center gap-2">
                    <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
                    <span>{details.vault.decryptWarning}</span>
                  </div>
                ) : null}

                {/* Key List */}
                {details.vault.keys.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-slate-300 dark:border-white/10 py-6 text-center text-xs text-slate-500 dark:text-slate-400">
                    Tài khoản này chưa lưu Google AI Studio API Key nào trong Kho.
                  </div>
                ) : (
                  <div className="space-y-2" data-testid="admin-detail-vault-list">
                    {details.vault.keys.map((item) => {
                      const isRevealed = revealedKeyIds.has(item.id);
                      const isCopied = copiedKeyId === item.id;
                      const isActive = details.vault.activeKeyId === item.id;
                      const statusMeta = KEY_STATUS_META[item.status] || KEY_STATUS_META.ready;

                      return (
                        <div
                          key={item.id}
                          data-testid={`admin-vault-key-row-${item.id}`}
                          className="rounded-lg border border-slate-200 dark:border-white/10 bg-white dark:bg-slate-950/70 px-3 py-2.5 flex flex-wrap items-center justify-between gap-2"
                        >
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="text-xs font-bold text-slate-900 dark:text-slate-100">
                                {item.label}
                              </span>
                              {isActive ? (
                                <span className="px-1.5 py-0.5 rounded bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 text-[10px] font-bold">
                                  Đang ưu tiên
                                </span>
                              ) : null}
                              <span
                                className={`px-1.5 py-0.5 rounded border text-[10px] font-semibold ${statusMeta.className}`}
                              >
                                {statusMeta.label}
                              </span>
                            </div>

                            <div
                              data-testid={`admin-vault-key-value-${item.id}`}
                              className="font-mono text-xs text-slate-700 dark:text-slate-300 break-all select-all"
                            >
                              {isRevealed ? item.key : item.maskedKey}
                            </div>

                            {item.lastError ? (
                              <div className="text-[10px] text-red-600 dark:text-red-400 truncate">
                                Lỗi gần nhất: {item.lastError}
                              </div>
                            ) : null}
                          </div>

                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              data-testid={`admin-toggle-reveal-key-${item.id}`}
                              onClick={() => toggleRevealKey(item.id)}
                              aria-label={isRevealed ? `Ẩn key ${item.label}` : `Hiện key ${item.label}`}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-white/10 bg-slate-50 dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-[11px] font-semibold text-slate-700 dark:text-slate-200 transition-colors"
                            >
                              {isRevealed ? (
                                <>
                                  <EyeOff className="w-3.5 h-3.5" aria-hidden="true" />
                                  <span>Ẩn</span>
                                </>
                              ) : (
                                <>
                                  <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                                  <span>Hiện</span>
                                </>
                              )}
                            </button>

                            <button
                              type="button"
                              data-testid={`admin-copy-key-${item.id}`}
                              onClick={() => void handleCopyKey(item)}
                              aria-label={`Sao chép key ${item.label}`}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-cyan-500/30 bg-cyan-500/10 hover:bg-cyan-500/20 text-[11px] font-semibold text-cyan-800 dark:text-cyan-300 transition-colors"
                            >
                              {isCopied ? (
                                <>
                                  <Check className="w-3.5 h-3.5 text-emerald-500" aria-hidden="true" />
                                  <span>Đã chép</span>
                                </>
                              ) : (
                                <>
                                  <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                                  <span>Sao chép</span>
                                </>
                              )}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                {/* Export Backup & Audit Report Bar */}
                <div className="pt-2 border-t border-slate-200 dark:border-white/10 flex flex-wrap items-center justify-between gap-2.5">
                  <button
                    type="button"
                    data-testid="admin-export-user-keys-json"
                    disabled={details.vault.keys.length === 0}
                    onClick={handleDownloadKeysBackup}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-45 text-white text-xs font-semibold transition-colors"
                  >
                    <Download className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Sao lưu & Xuất Key (.JSON)</span>
                  </button>

                  <div className="flex flex-wrap items-center gap-2.5">
                    <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        data-testid="admin-audit-include-raw-keys"
                        checked={includeRawKeysInReport}
                        onChange={(e) => setIncludeRawKeysInReport(e.target.checked)}
                        className="rounded border-slate-300 dark:border-slate-600 accent-cyan-600"
                      />
                      <span>Kèm Key gốc trong báo cáo</span>
                    </label>
                    <button
                      type="button"
                      data-testid="admin-export-user-audit-json"
                      onClick={handleDownloadAuditReport}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-cyan-500/40 bg-cyan-500/10 hover:bg-cyan-500/20 text-cyan-800 dark:text-cyan-300 text-xs font-semibold transition-colors"
                    >
                      <FileJson className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>Xuất báo cáo chi tiết (.JSON)</span>
                    </button>
                  </div>
                </div>
              </div>

              {/* 4. 20 Recent Activities */}
              <div className="rounded-xl border border-slate-200 dark:border-white/10 bg-white dark:bg-slate-900/50 overflow-hidden">
                <div className="px-4 py-3 border-b border-slate-200 dark:border-white/10 flex items-center justify-between">
                  <h4 className="text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-200 flex items-center gap-1.5">
                    <Activity className="w-3.5 h-3.5 text-cyan-500" aria-hidden="true" />
                    <span>20 hoạt động gần nhất của tài khoản</span>
                  </h4>
                  <span className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                    {details.usage.recentActivities.length} / {details.usage.totalActions} thao tác
                  </span>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="bg-slate-50 dark:bg-slate-950/70 border-b border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-400">
                        <th className="py-2 px-3 font-semibold">Thời gian</th>
                        <th className="py-2 px-3 font-semibold">Hành động</th>
                        <th className="py-2 px-3 font-semibold text-right">Thời lượng</th>
                        <th className="py-2 px-3 font-semibold">Chi tiết</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200/70 dark:divide-white/5">
                      {details.usage.recentActivities.length === 0 ? (
                        <tr>
                          <td
                            colSpan={4}
                            className="py-6 text-center text-slate-500 dark:text-slate-400"
                          >
                            Chưa ghi nhận hoạt động nào của tài khoản này.
                          </td>
                        </tr>
                      ) : (
                        details.usage.recentActivities.map((act) => (
                          <tr
                            key={act.id}
                            className="hover:bg-slate-50/70 dark:hover:bg-slate-800/35"
                          >
                            <td className="py-2 px-3 font-mono tabular-nums text-slate-600 dark:text-slate-400 whitespace-nowrap">
                              {act.createdAt ? formatDateTimeVN(act.createdAt) : '—'}
                            </td>
                            <td className="py-2 px-3 font-semibold text-slate-800 dark:text-slate-200 whitespace-nowrap">
                              {ACTIVITY_ACTION_LABELS[act.action] || act.action}
                            </td>
                            <td className="py-2 px-3 font-mono tabular-nums text-right text-slate-700 dark:text-slate-300 whitespace-nowrap">
                              {act.videoDurationSec > 0 ? `${act.videoDurationSec.toFixed(1)}s` : '—'}
                            </td>
                            <td className="py-2 px-3 text-slate-500 dark:text-slate-400 max-w-[220px] truncate">
                              {act.details || '—'}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
};
