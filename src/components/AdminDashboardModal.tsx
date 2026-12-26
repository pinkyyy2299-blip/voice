import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Check,
  Copy,
  Cpu,
  Download,
  Eye,
  KeyRound,
  LayoutDashboard,
  Loader2,
  Lock,
  LogOut,
  Megaphone,
  Plus,
  QrCode,
  RefreshCw,
  RotateCcw,
  Search,
  Shield,
  Trash2,
  Unlock,
  Users,
  X,
} from 'lucide-react';
import type {
  AccountPlan,
  AdminAuditLogEntry,
  AnnouncementTone,
  LicenseKeyRecord,
  LicensePlanType,
  PaymentOrderRecord,
  PaymentSettings,
  PricingPlanRecord,
  SystemAnnouncement,
  UsageActionType,
  UsageLogEntry,
  UserProfile,
} from '../types';
import {
  buildUnusedLicenseKeysCsv,
  computeAdminOverviewStats,
  evaluateCommercialAccess,
  formatDateDDMMYYYY,
  formatDateTimeVN,
  LIFETIME_DURATION_DAYS,
  matchesAdminAccountFilter,
  type AdminAccountFilter,
} from '../utils/commercialPlan';
import {
  adminChangeUserPlan,
  adminDeleteUnusedLicenseKey,
  adminExtendUserPlan,
  adminForceLogoutUser,
  adminGenerateLicenseKeys,
  adminToggleUserLock,
  fetchAdminAuditLogs,
  fetchAdminDashboardData,
  fetchAdminProfilesPage,
  saveSystemAnnouncement,
} from '../services/commercialService';
import {
  fetchAdminPaymentOrders,
  fetchPaymentSettings,
  fetchPricingPlans,
  getDefaultPaymentSettings,
} from '../services/paymentService';
import { AdminVietQrTab } from './AdminVietQrTab';
import { AdminReplicateUsageTab } from './AdminReplicateUsageTab';
import { AdminUserDetailDrawer } from './AdminUserDetailDrawer';
import {
  fetchAdminTrialPoolConfig,
  probeAdminTrialPoolKeys,
  resetAdminTrialPoolCooldowns,
  saveAdminTrialPoolConfig,
  type AdminPoolProbeQuotaType,
  type AdminTrialPoolCandidate,
  type AdminTrialPoolMaskedKey,
  type AdminTrialPoolProbeResponse,
  type AdminTrialPoolSource,
} from '../services/adminTrialPoolService';

type AdminTabId = 'overview' | 'accounts' | 'licenses' | 'logs' | 'payments' | 'replicate';

interface AdminDashboardModalProps {
  open: boolean;
  onClose: () => void;
  adminUser: UserProfile;
  onAnnouncementUpdated: (announcement: SystemAnnouncement) => void;
  onSelfProfileUpdated: (updated: UserProfile) => void;
  onNotify: (
    tone: 'success' | 'error' | 'info' | 'warning',
    title: string,
    description?: string
  ) => void;
}

const ACTION_LABELS: Record<UsageActionType, string> = {
  analyze_video: 'Phân tích Video',
  translate_script: 'Dịch kịch bản',
  generate_tts: 'Tạo giọng TTS',
  export_video: 'Xuất Video',
};

const ACCOUNT_FILTER_OPTIONS: Array<{ id: AdminAccountFilter; label: string }> = [
  { id: 'all', label: 'Tất cả' },
  { id: 'paid_active', label: 'Pro / Agency' },
  { id: 'expiring_soon', label: 'Sắp hết hạn (≤ 3 ngày)' },
  { id: 'expired', label: 'Đã hết hạn' },
  { id: 'locked', label: 'Bị khóa' },
];

export const AdminDashboardModal: React.FC<AdminDashboardModalProps> = ({
  open,
  onClose,
  adminUser,
  onAnnouncementUpdated,
  onSelfProfileUpdated,
  onNotify,
}) => {
  const [activeTab, setActiveTab] = useState<AdminTabId>('overview');
  const [isLoading, setIsLoading] = useState(false);
  const [busyRowId, setBusyRowId] = useState<string | null>(null);

  // Dashboard data
  const [profiles, setProfiles] = useState<UserProfile[]>([]);
  const [totalProfiles, setTotalProfiles] = useState<number>(0);
  const [usedPaginatedRpc, setUsedPaginatedRpc] = useState<boolean>(false);
  const [accountPageOffset, setAccountPageOffset] = useState<number>(0);
  const [isLoadingAccountPage, setIsLoadingAccountPage] = useState<boolean>(false);
  const [licenseKeys, setLicenseKeys] = useState<LicenseKeyRecord[]>([]);
  const [usageLogs, setUsageLogs] = useState<UsageLogEntry[]>([]);
  const [auditLogs, setAuditLogs] = useState<AdminAuditLogEntry[]>([]);
  const [logsSubTab, setLogsSubTab] = useState<'usage' | 'audit'>('usage');
  const [paymentSettings, setPaymentSettings] = useState<PaymentSettings>(() =>
    getDefaultPaymentSettings()
  );
  const [pricingPlans, setPricingPlans] = useState<PricingPlanRecord[]>([]);
  const [paymentOrders, setPaymentOrders] = useState<PaymentOrderRecord[]>([]);

  // Tab 1: System Announcement Editor state
  const [annMessage, setAnnMessage] = useState('');
  const [annTone, setAnnTone] = useState<AnnouncementTone>('info');
  const [annActive, setAnnActive] = useState(false);
  const [isSavingAnn, setIsSavingAnn] = useState(false);

  // Tab 1: 3-Day Trial Shared API Key Pool state
  const [trialPoolEnabled, setTrialPoolEnabled] = useState(true);
  const [trialPoolSource, setTrialPoolSource] = useState<AdminTrialPoolSource>('admin_vault');
  const [trialPoolAdminId, setTrialPoolAdminId] = useState<string>('');
  const [trialPoolMaxVideos, setTrialPoolMaxVideos] = useState<number>(5);
  const [trialPoolMaxFollowups, setTrialPoolMaxFollowups] = useState<number>(150);
  const [trialPoolMaxDemucs, setTrialPoolMaxDemucs] = useState<number>(0);
  const [trialPoolMaxDuration, setTrialPoolMaxDuration] = useState<number>(0);
  const [trialPoolGuideVideoUrl, setTrialPoolGuideVideoUrl] = useState<string>('');
  const [trialPoolRawKeysInput, setTrialPoolRawKeysInput] = useState('');
  const [trialPoolAdmins, setTrialPoolAdmins] = useState<AdminTrialPoolCandidate[]>([]);
  const [trialPoolMaskedKeys, setTrialPoolMaskedKeys] = useState<AdminTrialPoolMaskedKey[]>([]);
  const [trialPoolActiveResolved, setTrialPoolActiveResolved] = useState<
    'system_pool' | 'admin_vault' | 'env_fallback' | 'none'
  >('none');
  const [trialPoolActiveKeyCount, setTrialPoolActiveKeyCount] = useState<number>(0);
  const [trialPoolEnvKeyCount, setTrialPoolEnvKeyCount] = useState<number>(0);
  const [trialPoolHasMasterSecret, setTrialPoolHasMasterSecret] = useState<boolean>(true);
  const [isSavingTrialPool, setIsSavingTrialPool] = useState(false);
  const [isProbingTrialPool, setIsProbingTrialPool] = useState(false);
  const [isResettingTrialPoolCooldowns, setIsResettingTrialPoolCooldowns] = useState(false);
  const [trialPoolProbeResult, setTrialPoolProbeResult] =
    useState<AdminTrialPoolProbeResponse | null>(null);

  // Tab 2: Accounts search, filter & per-account detail drawer
  const [accountQuery, setAccountQuery] = useState('');
  const [accountFilter, setAccountFilter] = useState<AdminAccountFilter>('all');
  const [detailTargetUser, setDetailTargetUser] = useState<UserProfile | null>(null);

  // Tab 3: License Key generator & filter
  const [genPlan, setGenPlan] = useState<LicensePlanType>('pro');
  const [genDays, setGenDays] = useState<number>(30);
  const [genQuantity, setGenQuantity] = useState<number>(5);
  const [genNote, setGenNote] = useState('');
  const [isGeneratingKeys, setIsGeneratingKeys] = useState(false);
  const [licenseFilter, setLicenseFilter] = useState<'all' | 'unused' | 'used'>('unused');
  const [copiedKeyId, setCopiedKeyId] = useState<string | null>(null);

  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const adminUserRef = useRef(adminUser);
  adminUserRef.current = adminUser;
  const detailTargetUserRef = useRef(detailTargetUser);
  detailTargetUserRef.current = detailTargetUser;

  const ADMIN_ACCOUNTS_PAGE_SIZE = 100;

  const loadAccountPage = useCallback(
    async (opts: { offset: number; search?: string; filter?: AdminAccountFilter }) => {
      setIsLoadingAccountPage(true);
      try {
        const statusParam = opts.filter === 'locked' ? ('locked' as const) : null;
        const res = await fetchAdminProfilesPage(adminUserRef.current, {
          search: opts.search?.trim() || undefined,
          status: statusParam,
          limit: ADMIN_ACCOUNTS_PAGE_SIZE,
          offset: opts.offset,
        });
        if (!res.ok || !res.data) {
          onNotifyRef.current('error', 'Không tải được trang tài khoản', res.error);
          return;
        }
        setProfiles(res.data.profiles);
        setTotalProfiles(res.data.total);
        setUsedPaginatedRpc(res.data.usedPaginatedRpc);
        setAccountPageOffset(res.data.offset);
      } finally {
        setIsLoadingAccountPage(false);
      }
    },
    []
  );

  const loadData = useCallback(async () => {
    setIsLoading(true);
    try {
      const [res, settings, plans, ordersRes, trialPoolRes] = await Promise.all([
        fetchAdminDashboardData(adminUserRef.current),
        fetchPaymentSettings(),
        fetchPricingPlans({ includeInactive: true }),
        fetchAdminPaymentOrders(adminUserRef.current),
        fetchAdminTrialPoolConfig(adminUserRef.current),
      ]);
      if (!res.ok || !res.data) {
        onNotifyRef.current('error', 'Không tải được dữ liệu Quản trị', res.error);
        return;
      }
      setProfiles(res.data.profiles);
      setTotalProfiles(res.data.totalProfiles ?? res.data.profiles.length);
      setUsedPaginatedRpc(Boolean(res.data.usedPaginatedRpc));
      setAccountPageOffset(0);
      setLicenseKeys(res.data.licenseKeys);
      setUsageLogs(res.data.usageLogs);
      setAuditLogs(res.data.auditLogs ?? []);
      setAnnMessage(res.data.announcement.message);
      setAnnTone(res.data.announcement.tone);
      setAnnActive(res.data.announcement.isActive);
      setPaymentSettings(settings);
      setPricingPlans(plans);
      if (ordersRes.ok && ordersRes.data) {
        setPaymentOrders(ordersRes.data);
      }
      if (trialPoolRes.ok && trialPoolRes.data) {
        const tp = trialPoolRes.data;
        setTrialPoolEnabled(tp.config.enabled);
        setTrialPoolSource(tp.config.source);
        setTrialPoolAdminId(tp.config.adminUserId ?? '');
        setTrialPoolMaxVideos(tp.config.maxVideosPerDay);
        setTrialPoolMaxFollowups(tp.config.maxFollowupCallsPerDay);
        setTrialPoolMaxDemucs(tp.config.maxDemucsPerDay);
        setTrialPoolMaxDuration(tp.config.maxVideoDurationSec);
        setTrialPoolGuideVideoUrl(tp.config.guideVideoUrl ?? '');
        setTrialPoolAdmins(tp.admins);
        setTrialPoolMaskedKeys(tp.systemPoolMaskedKeys);
        setTrialPoolActiveResolved(tp.activeSourceResolved);
        setTrialPoolActiveKeyCount(tp.activeSourceKeyCount);
        setTrialPoolEnvKeyCount(tp.envFallbackKeyCount);
        setTrialPoolHasMasterSecret(tp.hasVaultMasterSecret);
      }
    } catch (err) {
      onNotifyRef.current(
        'error',
        'Không tải được dữ liệu Quản trị',
        err instanceof Error ? err.message : 'Lỗi kết nối bất ngờ.'
      );
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) {
      setDetailTargetUser(null);
      return;
    }
    void loadData();
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (detailTargetUserRef.current) {
          setDetailTargetUser(null);
        } else {
          onCloseRef.current();
        }
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [open, loadData]);

  const overviewStats = useMemo(
    () => computeAdminOverviewStats(profiles, licenseKeys),
    [profiles, licenseKeys]
  );

  const filteredProfiles = useMemo(() => {
    const q = accountQuery.trim().toLowerCase();
    return profiles.filter((p) => {
      if (!matchesAdminAccountFilter(p, accountFilter)) return false;
      if (!q) return true;
      return (
        p.email.toLowerCase().includes(q) ||
        p.fullName.toLowerCase().includes(q)
      );
    });
  }, [profiles, accountFilter, accountQuery]);

  const filteredLicenseKeys = useMemo(() => {
    return licenseKeys.filter((k) => {
      if (licenseFilter === 'unused') return !k.isUsed;
      if (licenseFilter === 'used') return k.isUsed;
      return true;
    });
  }, [licenseKeys, licenseFilter]);

  if (!open || adminUser.role !== 'admin') return null;

  const syncProfileRow = (updated: UserProfile) => {
    setProfiles((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
    if (updated.id === adminUser.id) {
      onSelfProfileUpdated(updated);
    }
  };

  // Tab 1: Save Global Announcement
  const handleSaveAnnouncement = async (e: React.FormEvent) => {
    e.preventDefault();
    if (annActive && !annMessage.trim()) {
      onNotify('warning', 'Vui lòng nhập nội dung thông báo trước khi bật.');
      return;
    }
    setIsSavingAnn(true);
    try {
      const res = await saveSystemAnnouncement(
        { message: annMessage, tone: annTone, isActive: annActive },
        adminUser
      );
      if (!res.ok || !res.data) {
        onNotify('error', 'Lưu thông báo thất bại', res.error);
        return;
      }
      setAnnActive(res.data.isActive);
      setAnnMessage(res.data.message);
      onAnnouncementUpdated(res.data);
      onNotify('success', res.message || 'Đã cập nhật thông báo hệ thống.');
    } catch (err) {
      onNotify(
        'error',
        'Lưu thông báo thất bại',
        err instanceof Error ? err.message : 'Lỗi kết nối bất ngờ.'
      );
    } finally {
      setIsSavingAnn(false);
    }
  };

  // Tab 1: Save 3-Day Trial Shared API Key Pool config
  const handleSaveTrialPool = async (
    e: React.FormEvent,
    options?: { clearSystemKeys?: boolean }
  ) => {
    e.preventDefault();
    setIsSavingTrialPool(true);
    try {
      const res = await saveAdminTrialPoolConfig(adminUser, {
        enabled: trialPoolEnabled,
        source: trialPoolSource,
        adminUserId: trialPoolAdminId.trim() ? trialPoolAdminId.trim() : null,
        maxVideosPerDay: Math.max(1, Math.min(500, Math.floor(Number(trialPoolMaxVideos) || 5))),
        maxFollowupCallsPerDay: Math.max(
          1,
          Math.min(5000, Math.floor(Number(trialPoolMaxFollowups) || 150))
        ),
        maxDemucsPerDay: Math.max(0, Math.min(50, Math.floor(Number(trialPoolMaxDemucs) || 0))),
        maxVideoDurationSec: Math.max(
          0,
          Math.min(3600, Math.floor(Number(trialPoolMaxDuration) || 0))
        ),
        guideVideoUrl: trialPoolGuideVideoUrl.trim() || null,
        ...(options?.clearSystemKeys
          ? { clearSystemKeys: true }
          : trialPoolRawKeysInput.trim()
            ? { rawSystemKeys: trialPoolRawKeysInput }
            : {}),
      });
      if (!res.ok || !res.data) {
        onNotify('error', 'Lưu cấu hình Kho API dùng thử thất bại', res.error);
        return;
      }
      const tp = res.data;
      setTrialPoolEnabled(tp.config.enabled);
      setTrialPoolSource(tp.config.source);
      setTrialPoolAdminId(tp.config.adminUserId ?? '');
      setTrialPoolMaxVideos(tp.config.maxVideosPerDay);
      setTrialPoolMaxFollowups(tp.config.maxFollowupCallsPerDay);
      setTrialPoolMaxDemucs(tp.config.maxDemucsPerDay);
      setTrialPoolMaxDuration(tp.config.maxVideoDurationSec);
      setTrialPoolGuideVideoUrl(tp.config.guideVideoUrl ?? '');
      setTrialPoolAdmins(tp.admins);
      setTrialPoolMaskedKeys(tp.systemPoolMaskedKeys);
      setTrialPoolActiveResolved(tp.activeSourceResolved);
      setTrialPoolActiveKeyCount(tp.activeSourceKeyCount);
      setTrialPoolEnvKeyCount(tp.envFallbackKeyCount);
      setTrialPoolHasMasterSecret(tp.hasVaultMasterSecret);
      setTrialPoolRawKeysInput('');

      const importNote = tp.savedMeta?.keysImported
        ? ` Đã mã hóa & lưu ${tp.savedMeta.keysImported} Key vào Kho Hệ thống.`
        : tp.savedMeta?.clearedSystemKeys
          ? ' Đã xóa danh sách Key Hệ thống riêng.'
          : '';
      onNotify(
        'success',
        'Đã lưu cấu hình Kho API dùng thử 3 ngày',
        `Nguồn hiện chạy: ${tp.activeSourceKeyCount} Key sẵn sàng.${importNote}`
      );
    } catch (err) {
      onNotify(
        'error',
        'Lưu cấu hình Kho API dùng thử thất bại',
        err instanceof Error ? err.message : 'Lỗi kết nối bất ngờ.'
      );
    } finally {
      setIsSavingTrialPool(false);
    }
  };

  // Tab 1: Live-probe up to 5 random keys from the active trial shared pool
  const handleProbeTrialPool = async () => {
    setIsProbingTrialPool(true);
    try {
      const res = await probeAdminTrialPoolKeys(adminUser);
      if (!res.ok || !res.data) {
        onNotify('error', 'Chẩn đoán Kho API thất bại', res.error);
        return;
      }
      setTrialPoolProbeResult(res.data);
      const s = res.data.summary;
      onNotify(
        s.ok > 0 ? 'success' : 'warning',
        `Đã chẩn đoán ${res.data.probedCount}/${res.data.totalPoolKeys} Key thật`,
        `OK: ${s.ok} · RPM 429: ${s.rpm_429} · RPD 429: ${s.rpd_429} · Limit 0: ${s.limit_zero} · Hỏng: ${s.invalid}`
      );
    } catch (err) {
      onNotify(
        'error',
        'Chẩn đoán Kho API thất bại',
        err instanceof Error ? err.message : 'Lỗi kết nối bất ngờ.'
      );
    } finally {
      setIsProbingTrialPool(false);
    }
  };

  // Tab 1: Clear all RAM + Supabase cooldown locks for the Trial API Key Pool
  const handleResetTrialPoolCooldowns = async () => {
    setIsResettingTrialPoolCooldowns(true);
    try {
      const res = await resetAdminTrialPoolCooldowns(adminUser);
      if (!res.ok || !res.data) {
        onNotify('error', 'Reset Cooldown Kho thất bại', res.error);
        return;
      }
      if (typeof res.data.availableKeyCount === 'number') {
        setTrialPoolActiveKeyCount(res.data.availableKeyCount);
      }
      onNotify(
        'success',
        'Đã xóa toàn bộ Cooldown Kho dùng thử',
        `Sẵn sàng ${res.data.readyKeyCount}/${res.data.availableKeyCount} Key (đã giải phóng cả bộ nhớ RAM & bảng Supabase).`
      );
    } catch (err) {
      onNotify(
        'error',
        'Reset Cooldown Kho thất bại',
        err instanceof Error ? err.message : 'Lỗi kết nối bất ngờ.'
      );
    } finally {
      setIsResettingTrialPoolCooldowns(false);
    }
  };

  // Tab 2: Account 1-click actions
  const handleExtendDays = async (target: UserProfile, days: number) => {
    setBusyRowId(target.id);
    try {
      const res = await adminExtendUserPlan(adminUser, target, days);
      if (!res.ok || !res.data) {
        onNotify('error', 'Gia hạn thất bại', res.error);
        return;
      }
      syncProfileRow(res.data);
      onNotify('success', res.message || `Đã cộng +${days} ngày.`);
    } catch (err) {
      onNotify(
        'error',
        'Gia hạn thất bại',
        err instanceof Error ? err.message : 'Lỗi kết nối bất ngờ.'
      );
    } finally {
      setBusyRowId(null);
    }
  };

  const handlePlanChange = async (target: UserProfile, nextPlan: AccountPlan) => {
    if (target.plan === nextPlan) return;
    setBusyRowId(target.id);
    try {
      const res = await adminChangeUserPlan(adminUser, target.id, nextPlan);
      if (!res.ok || !res.data) {
        onNotify('error', 'Đổi gói thất bại', res.error);
        return;
      }
      syncProfileRow(res.data);
      onNotify('success', res.message || `Đã đổi sang gói ${nextPlan.toUpperCase()}.`);
    } catch (err) {
      onNotify(
        'error',
        'Đổi gói thất bại',
        err instanceof Error ? err.message : 'Lỗi kết nối bất ngờ.'
      );
    } finally {
      setBusyRowId(null);
    }
  };

  const handleToggleLock = async (target: UserProfile) => {
    const nextStatus = target.status === 'locked' ? 'active' : 'locked';
    setBusyRowId(target.id);
    try {
      const res = await adminToggleUserLock(adminUser, target.id, nextStatus);
      if (!res.ok || !res.data) {
        onNotify('error', 'Không thể thay đổi trạng thái khóa', res.error);
        return;
      }
      syncProfileRow(res.data);
      onNotify('info', res.message || 'Đã cập nhật trạng thái tài khoản.');
    } catch (err) {
      onNotify(
        'error',
        'Không thể thay đổi trạng thái khóa',
        err instanceof Error ? err.message : 'Lỗi kết nối bất ngờ.'
      );
    } finally {
      setBusyRowId(null);
    }
  };

  const handleForceLogout = async (target: UserProfile) => {
    setBusyRowId(target.id);
    try {
      const res = await adminForceLogoutUser(adminUser, target.id);
      if (!res.ok || !res.data) {
        onNotify('error', 'Ép đăng xuất thất bại', res.error);
        return;
      }
      syncProfileRow(res.data);
      onNotify(
        'warning',
        `Đã ép đăng xuất ${target.email}`,
        'Thiết bị đang đăng nhập sẽ bị đăng xuất ở lần kiểm tra tiếp theo.'
      );
    } catch (err) {
      onNotify(
        'error',
        'Ép đăng xuất thất bại',
        err instanceof Error ? err.message : 'Lỗi kết nối bất ngờ.'
      );
    } finally {
      setBusyRowId(null);
    }
  };

  // Tab 3: Generate, Copy, Export CSV & Delete License Keys
  const handleGenerateKeys = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsGeneratingKeys(true);
    try {
      const res = await adminGenerateLicenseKeys(adminUser, {
        plan: genPlan,
        durationDays: genDays,
        quantity: genQuantity,
        note: genNote,
      });
      if (!res.ok || !res.data) {
        onNotify('error', 'Tạo mã kích hoạt thất bại', res.error);
        return;
      }
      setLicenseKeys((prev) => [...res.data!, ...prev]);
      setGenNote('');
      setLicenseFilter('unused');
      onNotify('success', res.message || `Đã tạo ${res.data.length} mã kích hoạt mới.`);
    } catch (err) {
      onNotify(
        'error',
        'Tạo mã kích hoạt thất bại',
        err instanceof Error ? err.message : 'Lỗi kết nối bất ngờ.'
      );
    } finally {
      setIsGeneratingKeys(false);
    }
  };

  const handleCopyLicenseCode = async (item: LicenseKeyRecord) => {
    try {
      await navigator.clipboard.writeText(item.code);
      setCopiedKeyId(item.id);
      window.setTimeout(() => setCopiedKeyId((prev) => (prev === item.id ? null : prev)), 1800);
    } catch {
      onNotify('info', 'Mã kích hoạt', item.code);
    }
  };

  const handleExportUnusedCsv = () => {
    const unusedCount = licenseKeys.filter((k) => !k.isUsed).length;
    if (unusedCount === 0) {
      onNotify('warning', 'Không có mã chưa sử dụng để xuất CSV.');
      return;
    }
    const csv = buildUnusedLicenseKeysCsv(licenseKeys);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `khmer-license-keys-unused-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    onNotify('success', `Đã xuất ${unusedCount} mã chưa dùng ra file .CSV`);
  };

  const handleDeleteUnusedKey = async (item: LicenseKeyRecord) => {
    if (busyRowId === item.id) return;
    setBusyRowId(item.id);
    try {
      const res = await adminDeleteUnusedLicenseKey(adminUser, item.id);
      if (!res.ok) {
        onNotify('error', 'Xóa mã thất bại', res.error);
        return;
      }
      setLicenseKeys((prev) => prev.filter((k) => k.id !== item.id));
      onNotify('info', res.message || `Đã xóa mã ${item.code}`);
    } catch (err) {
      onNotify(
        'error',
        'Xóa mã thất bại',
        err instanceof Error ? err.message : 'Lỗi kết nối bất ngờ.'
      );
    } finally {
      setBusyRowId(null);
    }
  };

  const tabs: Array<{
    id: AdminTabId;
    label: string;
    Icon: React.ComponentType<{ className?: string; 'aria-hidden'?: boolean }>;
  }> = [
    { id: 'overview', label: 'Tổng quan & Thông báo', Icon: LayoutDashboard },
    { id: 'accounts', label: `Tài khoản (${totalProfiles || profiles.length})`, Icon: Users },
    { id: 'licenses', label: `Mã kích hoạt (${overviewStats.unusedLicenseKeys})`, Icon: KeyRound },
    { id: 'logs', label: `Nhật ký (${usageLogs.length + auditLogs.length})`, Icon: Activity },
    { id: 'payments', label: `Thanh toán VietQR (${paymentOrders.length})`, Icon: QrCode },
    { id: 'replicate', label: 'Chi phí Replicate', Icon: Cpu },
  ];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="admin-dashboard-title"
      data-testid="admin-dashboard-modal"
      className="fixed inset-0 z-50 flex items-center justify-center p-2 sm:p-5 bg-slate-950/75 backdrop-blur-xs"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-[1220px] h-[92vh] sm:h-[88vh] rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-white/10 shadow-2xl flex flex-col overflow-hidden">
        {/* Top Bar */}
        <div className="px-5 py-3.5 border-b border-slate-200 dark:border-white/10 flex flex-wrap items-center justify-between gap-3 shrink-0 bg-slate-50/70 dark:bg-slate-950/60">
          <div className="flex items-center gap-3 min-w-0">
            <span className="w-9 h-9 rounded-xl bg-cyan-600 text-white flex items-center justify-center shrink-0">
              <Shield className="w-4 h-4" aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2
                  id="admin-dashboard-title"
                  className="text-sm sm:text-base font-bold text-slate-900 dark:text-slate-50"
                >
                  Bảng điều khiển Quản trị viên
                </h2>
                {adminUser.authMode === 'local' ? (
                  <span
                    data-testid="local-demo-admin-label"
                    className="text-[11px] font-medium text-amber-700 dark:text-amber-300"
                  >
                    · Chế độ Demo Cục bộ — Đã cấp quyền Admin để test
                  </span>
                ) : (
                  <span className="text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                    · Kết nối Supabase Cloud
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                Quản trị viên: {adminUser.email}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void loadData()}
              disabled={isLoading}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-white/10 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 transition-colors whitespace-nowrap"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} aria-hidden="true" />
              <span>Làm mới</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Đóng bảng điều khiển Quản trị"
              className="p-2 rounded-lg text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-200/70 dark:hover:bg-slate-800 transition-colors"
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* 4-Tab Navigation Bar */}
        <div
          role="tablist"
          aria-label="Các mục quản trị hệ thống"
          className="px-5 pt-2.5 border-b border-slate-200 dark:border-white/10 flex items-center gap-1 overflow-x-auto shrink-0 bg-white dark:bg-slate-900"
        >
          {tabs.map((tab) => {
            const active = activeTab === tab.id;
            const TabIcon = tab.Icon;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`admin-tab-${tab.id}`}
                onClick={() => setActiveTab(tab.id)}
                className={`inline-flex items-center gap-2 px-3.5 py-2.5 text-xs font-semibold border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                  active
                    ? 'border-cyan-600 dark:border-cyan-400 text-cyan-700 dark:text-cyan-300'
                    : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                <TabIcon className="w-3.5 h-3.5 shrink-0" aria-hidden={true} />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>

        {/* Scrollable Content Viewport */}
        <div className="flex-1 overflow-y-auto studio-scroll p-5 space-y-6">
          {isLoading && profiles.length === 0 ? (
            <div className="h-48 flex items-center justify-center gap-2 text-xs text-slate-500">
              <Loader2 className="w-4 h-4 animate-spin text-cyan-600" aria-hidden="true" />
              <span>Đang tải dữ liệu hệ thống...</span>
            </div>
          ) : null}

          {/* ================= TAB 1: OVERVIEW & SYSTEM ANNOUNCEMENTS ================= */}
          {activeTab === 'overview' ? (
            <div className="space-y-6" data-testid="admin-panel-overview">
              {/* 4 KPI Stat Cells */}
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-3.5">
                <div className="rounded-xl border border-slate-200 dark:border-white/10 bg-slate-50/70 dark:bg-slate-950/60 p-4 space-y-1">
                  <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
                    Tổng số tài khoản
                  </span>
                  <div
                    data-testid="admin-kpi-total-accounts"
                    className="text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-50"
                  >
                    {overviewStats.totalAccounts}
                  </div>
                </div>

                <div className="rounded-xl border border-slate-200 dark:border-white/10 bg-slate-50/70 dark:bg-slate-950/60 p-4 space-y-1">
                  <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
                    Pro / Agency đang hoạt động
                  </span>
                  <div
                    data-testid="admin-kpi-paid-accounts"
                    className="text-2xl font-bold font-mono tabular-nums text-emerald-700 dark:text-emerald-400"
                  >
                    {overviewStats.activePaidAccounts}
                  </div>
                </div>

                <div className="rounded-xl border border-slate-200 dark:border-white/10 bg-slate-50/70 dark:bg-slate-950/60 p-4 space-y-1">
                  <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
                    Sắp hết hạn (≤ 3 ngày)
                  </span>
                  <div
                    data-testid="admin-kpi-expiring-accounts"
                    className="text-2xl font-bold font-mono tabular-nums text-amber-700 dark:text-amber-400"
                  >
                    {overviewStats.expiringSoonAccounts}
                  </div>
                </div>

                <div className="rounded-xl border border-slate-200 dark:border-white/10 bg-slate-50/70 dark:bg-slate-950/60 p-4 space-y-1">
                  <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
                    Mã kích hoạt chưa dùng
                  </span>
                  <div
                    data-testid="admin-kpi-unused-keys"
                    className="text-2xl font-bold font-mono tabular-nums text-cyan-700 dark:text-cyan-400"
                  >
                    {overviewStats.unusedLicenseKeys}
                  </div>
                </div>
              </div>

              {/* System Announcement Editor */}
              <form
                onSubmit={handleSaveAnnouncement}
                className="rounded-xl border border-slate-200 dark:border-white/10 bg-white dark:bg-slate-950/50 p-5 space-y-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2">
                    <Megaphone className="w-4 h-4 text-cyan-600 dark:text-cyan-400 shrink-0" aria-hidden="true" />
                    <div>
                      <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                        Thông báo toàn hệ thống
                      </h3>
                      <p className="text-xs text-slate-500 dark:text-slate-400">
                        Khi bật, toàn bộ người dùng sẽ thấy 1 thanh banner thông báo gọn ngay đầu trang.
                      </p>
                    </div>
                  </div>

                  <label className="inline-flex items-center gap-2.5 cursor-pointer select-none text-xs font-semibold text-slate-800 dark:text-slate-100">
                    <span>{annActive ? 'Đang hiển thị' : 'Đang tắt'}</span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={annActive}
                      data-testid="admin-announcement-toggle"
                      onClick={() => setAnnActive((v) => !v)}
                      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors ${
                        annActive
                          ? 'bg-emerald-600 border-emerald-600'
                          : 'bg-slate-300 dark:bg-slate-700 border-slate-300 dark:border-slate-600'
                      }`}
                    >
                      <span
                        aria-hidden="true"
                        className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform ${
                          annActive ? 'translate-x-4' : 'translate-x-0.5'
                        }`}
                      />
                    </button>
                  </label>
                </div>

                <div>
                  <label
                    htmlFor="admin-announcement-text"
                    className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Nội dung thông báo
                  </label>
                  <textarea
                    id="admin-announcement-text"
                    data-testid="admin-announcement-input"
                    rows={3}
                    maxLength={500}
                    value={annMessage}
                    onChange={(e) => setAnnMessage(e.target.value)}
                    placeholder="Ví dụ: Đã cập nhật giọng đọc Khmer bản xứ mới và tối ưu tốc độ xuất MP4."
                    className="w-full rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-300 dark:border-white/10 px-3.5 py-2.5 text-sm text-slate-900 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:border-cyan-500"
                  />
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-medium text-slate-600 dark:text-slate-400">
                      Kiểu màu:
                    </span>
                    {(
                      [
                        { id: 'info', label: 'Thông tin (Xanh)' },
                        { id: 'warning', label: 'Cảnh báo (Vàng)' },
                        { id: 'success', label: 'Cập nhật (Xanh lá)' },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        data-testid={`admin-announcement-tone-${opt.id}`}
                        onClick={() => setAnnTone(opt.id)}
                        className={`px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors whitespace-nowrap ${
                          annTone === opt.id
                            ? opt.id === 'warning'
                              ? 'bg-amber-500/15 border-amber-500 text-amber-800 dark:text-amber-200'
                              : opt.id === 'success'
                                ? 'bg-emerald-500/15 border-emerald-500 text-emerald-800 dark:text-emerald-200'
                                : 'bg-cyan-500/15 border-cyan-500 text-cyan-800 dark:text-cyan-200'
                            : 'bg-slate-50 dark:bg-slate-900 border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>

                  <button
                    type="submit"
                    disabled={isSavingAnn}
                    data-testid="admin-announcement-save"
                    className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-semibold transition-colors disabled:opacity-60 whitespace-nowrap"
                  >
                    {isSavingAnn ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <Check className="w-3.5 h-3.5" aria-hidden="true" />
                    )}
                    <span>Lưu thông báo hệ thống</span>
                  </button>
                </div>
              </form>

              {/* 3-Day Trial Shared API Key Pool Configuration Card */}
              <form
                onSubmit={(e) => void handleSaveTrialPool(e)}
                data-testid="admin-trial-pool-card"
                className="rounded-xl border border-slate-200 dark:border-white/10 bg-white dark:bg-slate-950/50 p-5 space-y-4"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="flex items-start gap-2.5">
                    <KeyRound
                      className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5"
                      aria-hidden="true"
                    />
                    <div>
                      <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                        Kho API dùng thử 3 ngày
                      </h3>
                      <p className="text-xs text-slate-500 dark:text-slate-400">
                        Tài khoản dùng thử (Free còn hạn) dùng chung Kho Key ngay trên máy chủ, không cần tự tạo API Key và không bao giờ lộ Key ra trình duyệt.
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-3">
                    <span
                      data-testid="admin-trial-pool-status-badge"
                      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] font-semibold border ${
                        trialPoolEnabled && trialPoolActiveKeyCount > 0
                          ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-700 dark:text-emerald-300'
                          : 'bg-amber-500/10 border-amber-500/30 text-amber-700 dark:text-amber-300'
                      }`}
                    >
                      <span>
                        {!trialPoolEnabled
                          ? 'Đang tắt'
                          : trialPoolActiveKeyCount > 0
                            ? `${
                                trialPoolActiveResolved === 'system_pool'
                                  ? 'Kho Hệ thống'
                                  : trialPoolActiveResolved === 'admin_vault'
                                    ? 'Kho Admin'
                                    : 'Env Server'
                              }: ${trialPoolActiveKeyCount} Key sẵn sàng`
                            : 'Chưa có Key sẵn sàng'}
                      </span>
                    </span>

                    <label className="inline-flex items-center gap-2 cursor-pointer select-none text-xs font-semibold text-slate-800 dark:text-slate-100">
                      <span>{trialPoolEnabled ? 'Đang bật' : 'Tắt'}</span>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={trialPoolEnabled}
                        data-testid="admin-trial-pool-toggle"
                        onClick={() => setTrialPoolEnabled((v) => !v)}
                        className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors ${
                          trialPoolEnabled
                            ? 'bg-emerald-600 border-emerald-600'
                            : 'bg-slate-300 dark:bg-slate-700 border-slate-300 dark:border-slate-600'
                        }`}
                      >
                        <span
                          aria-hidden="true"
                          className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform ${
                            trialPoolEnabled ? 'translate-x-4' : 'translate-x-0.5'
                          }`}
                        />
                      </button>
                    </label>
                  </div>
                </div>

                {/* Source selector */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <button
                    type="button"
                    data-testid="admin-trial-pool-source-admin"
                    onClick={() => setTrialPoolSource('admin_vault')}
                    className={`text-left rounded-xl border p-3.5 transition-colors ${
                      trialPoolSource === 'admin_vault'
                        ? 'border-cyan-500 bg-cyan-50/70 dark:bg-cyan-500/10'
                        : 'border-slate-200 dark:border-white/10 bg-slate-50/60 dark:bg-slate-900/60 hover:border-slate-300 dark:hover:border-white/20'
                    }`}
                  >
                    <div className="text-xs font-bold text-slate-900 dark:text-slate-100">
                      Dùng chung Kho Key tài khoản Admin
                    </div>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                      Tự động đọc và xoay vòng các Key hợp lệ trong Kho API Key của tài khoản Admin đã chọn (tự fallback Env nếu trống).
                    </p>
                  </button>

                  <button
                    type="button"
                    data-testid="admin-trial-pool-source-system"
                    onClick={() => setTrialPoolSource('system_pool')}
                    className={`text-left rounded-xl border p-3.5 transition-colors ${
                      trialPoolSource === 'system_pool'
                        ? 'border-cyan-500 bg-cyan-50/70 dark:bg-cyan-500/10'
                        : 'border-slate-200 dark:border-white/10 bg-slate-50/60 dark:bg-slate-900/60 hover:border-slate-300 dark:hover:border-white/20'
                    }`}
                  >
                    <div className="text-xs font-bold text-slate-900 dark:text-slate-100">
                      Kho Key Hệ thống riêng (Mã hóa trên máy chủ)
                    </div>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                      Tách riêng danh sách Key dùng thử (mã hóa AES-256-GCM bằng VAULT_MASTER_SECRET), độc lập với Key cá nhân của Admin.
                    </p>
                  </button>
                </div>

                {/* Conditional Source Details */}
                {trialPoolSource === 'admin_vault' ? (
                  <div className="rounded-xl border border-slate-200 dark:border-white/10 bg-slate-50/60 dark:bg-slate-900/50 p-3.5 space-y-2">
                    <label
                      htmlFor="admin-trial-pool-admin-select"
                      className="block text-xs font-semibold text-slate-700 dark:text-slate-300"
                    >
                      Tài khoản Admin cung cấp Kho Key
                    </label>
                    <select
                      id="admin-trial-pool-admin-select"
                      data-testid="admin-trial-pool-admin-select"
                      value={trialPoolAdminId}
                      onChange={(e) => setTrialPoolAdminId(e.target.value)}
                      className="w-full rounded-lg bg-white dark:bg-slate-950 border border-slate-300 dark:border-white/10 px-3 py-2 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:border-cyan-500"
                    >
                      <option value="">Tự động chọn Admin mặc định (tài khoản Admin đầu tiên)</option>
                      {trialPoolAdmins.map((adm) => (
                        <option key={adm.id} value={adm.id}>
                          {adm.fullName} ({adm.email}) — {adm.vaultKeyCount} Key hợp lệ trong Kho
                        </option>
                      ))}
                    </select>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">
                      Key dự phòng từ biến môi trường máy chủ (GEMINI_API_KEYS / GEMINI_API_KEY):{' '}
                      <span className="font-mono font-semibold">{trialPoolEnvKeyCount}</span> Key.
                    </p>
                  </div>
                ) : (
                  <div className="rounded-xl border border-slate-200 dark:border-white/10 bg-slate-50/60 dark:bg-slate-900/50 p-3.5 space-y-3">
                    {!trialPoolHasMasterSecret ? (
                      <div className="text-[11px] text-amber-700 dark:text-amber-300 font-medium">
                        Lưu ý: Cần thiết lập biến môi trường <span className="font-mono">VAULT_MASTER_SECRET</span> trên máy chủ để mã hóa Kho Key Hệ thống riêng.
                      </div>
                    ) : null}

                    {trialPoolMaskedKeys.length > 0 ? (
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                            Key đang lưu ({trialPoolMaskedKeys.length} Key — chỉ hiển thị dạng che):
                          </span>
                          <button
                            type="button"
                            disabled={isSavingTrialPool}
                            onClick={(e) => void handleSaveTrialPool(e, { clearSystemKeys: true })}
                            className="text-[11px] font-semibold text-rose-600 dark:text-rose-400 hover:underline disabled:opacity-50"
                          >
                            Xóa toàn bộ Key riêng
                          </button>
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {trialPoolMaskedKeys.map((k, idx) => (
                            <span
                              key={`${k.maskedKey}-${idx}`}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-white dark:bg-slate-950 border border-slate-200 dark:border-white/10 text-[11px] font-mono text-slate-700 dark:text-slate-300"
                            >
                              <span className="text-slate-400">{k.label}:</span> {k.maskedKey}
                            </span>
                          ))}
                        </div>
                      </div>
                    ) : (
                      <p className="text-[11px] text-slate-500 dark:text-slate-400">
                        Chưa có Key Hệ thống riêng nào được lưu (đang dự phòng {trialPoolEnvKeyCount} Key từ biến môi trường).
                      </p>
                    )}

                    <div>
                      <label
                        htmlFor="admin-trial-pool-raw-keys"
                        className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1"
                      >
                        Dán danh sách Gemini API Key mới (thay thế danh sách cũ khi bấm Lưu)
                      </label>
                      <textarea
                        id="admin-trial-pool-raw-keys"
                        data-testid="admin-trial-pool-raw-keys"
                        rows={3}
                        value={trialPoolRawKeysInput}
                        onChange={(e) => setTrialPoolRawKeysInput(e.target.value)}
                        placeholder={'Mỗi dòng 1 Key (hỗ trợ định dạng: Nhãn | AIzaSy...)\nAIzaSy...\nKey dự phòng | AIzaSy...'}
                        className="w-full rounded-lg bg-white dark:bg-slate-950 border border-slate-300 dark:border-white/10 px-3 py-2 text-xs font-mono text-slate-900 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:border-cyan-500"
                      />
                    </div>
                  </div>
                )}

                {/* Daily Quotas Grid */}
                <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                  <div>
                    <label
                      htmlFor="trial-pool-max-videos"
                      className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1"
                    >
                      Video / ngày
                    </label>
                    <input
                      id="trial-pool-max-videos"
                      data-testid="trial-pool-max-videos"
                      type="number"
                      min={1}
                      max={500}
                      value={trialPoolMaxVideos}
                      onChange={(e) => setTrialPoolMaxVideos(Number(e.target.value))}
                      className="w-full rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-300 dark:border-white/10 px-3 py-2 text-xs font-mono text-slate-900 dark:text-slate-100 focus:outline-none focus:border-cyan-500"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="trial-pool-max-followups"
                      className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1"
                    >
                      Lượt gọi phụ / ngày
                    </label>
                    <input
                      id="trial-pool-max-followups"
                      data-testid="trial-pool-max-followups"
                      type="number"
                      min={1}
                      max={5000}
                      value={trialPoolMaxFollowups}
                      onChange={(e) => setTrialPoolMaxFollowups(Number(e.target.value))}
                      className="w-full rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-300 dark:border-white/10 px-3 py-2 text-xs font-mono text-slate-900 dark:text-slate-100 focus:outline-none focus:border-cyan-500"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="trial-pool-max-demucs"
                      className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1"
                    >
                      AI Demucs / ngày
                    </label>
                    <input
                      id="trial-pool-max-demucs"
                      data-testid="trial-pool-max-demucs"
                      type="number"
                      min={0}
                      max={50}
                      value={trialPoolMaxDemucs}
                      onChange={(e) => setTrialPoolMaxDemucs(Number(e.target.value))}
                      className="w-full rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-300 dark:border-white/10 px-3 py-2 text-xs font-mono text-slate-900 dark:text-slate-100 focus:outline-none focus:border-cyan-500"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="trial-pool-max-duration"
                      className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1"
                    >
                      Trần thời lượng (giây, 0 = KGH)
                    </label>
                    <input
                      id="trial-pool-max-duration"
                      data-testid="trial-pool-max-duration"
                      type="number"
                      min={0}
                      max={3600}
                      value={trialPoolMaxDuration}
                      onChange={(e) => setTrialPoolMaxDuration(Number(e.target.value))}
                      className="w-full rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-300 dark:border-white/10 px-3 py-2 text-xs font-mono text-slate-900 dark:text-slate-100 focus:outline-none focus:border-cyan-500"
                    />
                  </div>
                </div>

                {/* Guide Video URL for BYOK 60s Onboarding */}
                <div>
                  <label
                    htmlFor="trial-pool-guide-video-url"
                    className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1"
                  >
                    Link Video hướng dẫn lấy API Key (Google Drive / YouTube)
                  </label>
                  <input
                    id="trial-pool-guide-video-url"
                    data-testid="trial-pool-guide-video-url"
                    type="url"
                    maxLength={500}
                    value={trialPoolGuideVideoUrl}
                    onChange={(e) => setTrialPoolGuideVideoUrl(e.target.value)}
                    placeholder="https://drive.google.com/file/d/..."
                    className="w-full rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-300 dark:border-white/10 px-3 py-2 text-xs text-slate-900 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:border-cyan-500"
                  />
                  <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                    Hiển thị nút &quot;Xem Video hướng dẫn&quot; trong Kho API Key và màn hình Bước 1 cho khách hàng Pro/Agency (để trống nếu chưa gắn).
                  </p>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    Hạn mức ngày tự động đặt lại lúc 00:00 giờ Việt Nam (Asia/Ho_Chi_Minh).
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={
                        isProbingTrialPool ||
                        isResettingTrialPoolCooldowns ||
                        isSavingTrialPool ||
                        trialPoolActiveKeyCount === 0
                      }
                      data-testid="admin-trial-pool-probe-btn"
                      onClick={() => void handleProbeTrialPool()}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-cyan-500/40 bg-cyan-500/10 hover:bg-cyan-500/20 text-cyan-800 dark:text-cyan-300 text-xs font-semibold transition-colors disabled:opacity-50 whitespace-nowrap"
                    >
                      {isProbingTrialPool ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                      ) : (
                        <Activity className="w-3.5 h-3.5" aria-hidden="true" />
                      )}
                      <span>
                        {isProbingTrialPool ? 'Đang chẩn đoán...' : 'Chẩn đoán 5 Key thật'}
                      </span>
                    </button>

                    <button
                      type="button"
                      disabled={
                        isResettingTrialPoolCooldowns ||
                        isProbingTrialPool ||
                        isSavingTrialPool ||
                        trialPoolActiveKeyCount === 0
                      }
                      data-testid="admin-trial-pool-reset-cooldowns-btn"
                      onClick={() => void handleResetTrialPoolCooldowns()}
                      title="Xóa toàn bộ trạng thái khóa tạm (429/RPD) của Kho dùng thử trong RAM và Supabase để tái sử dụng ngay"
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-amber-500/40 bg-amber-500/10 hover:bg-amber-500/20 text-amber-800 dark:text-amber-300 text-xs font-semibold transition-colors disabled:opacity-50 whitespace-nowrap"
                    >
                      {isResettingTrialPoolCooldowns ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                      ) : (
                        <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                      )}
                      <span>
                        {isResettingTrialPoolCooldowns ? 'Đang reset...' : 'Reset Cooldown Kho'}
                      </span>
                    </button>

                    <button
                      type="submit"
                      disabled={isSavingTrialPool}
                      data-testid="admin-trial-pool-save"
                      className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold transition-colors disabled:opacity-60 whitespace-nowrap"
                    >
                      {isSavingTrialPool ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                      ) : (
                        <Check className="w-3.5 h-3.5" aria-hidden="true" />
                      )}
                      <span>Lưu cấu hình Kho dùng thử</span>
                    </button>
                  </div>
                </div>

                {trialPoolProbeResult ? (
                  <div
                    data-testid="admin-trial-pool-probe-results"
                    className="rounded-xl border border-slate-200 dark:border-white/10 bg-slate-50/80 dark:bg-slate-900/70 p-3 space-y-2"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                      <span className="font-bold text-slate-800 dark:text-slate-100">
                        Kết quả chẩn đoán ({trialPoolProbeResult.probedCount}/{trialPoolProbeResult.totalPoolKeys} Key ·{' '}
                        {trialPoolProbeResult.modelsProbed && trialPoolProbeResult.modelsProbed.length > 0
                          ? trialPoolProbeResult.modelsProbed.join(' / ')
                          : trialPoolProbeResult.model}
                        )
                      </span>
                      <div className="flex flex-wrap items-center gap-2 font-mono tabular-nums">
                        <span className="text-emerald-700 dark:text-emerald-400">
                          OK: {trialPoolProbeResult.summary.ok}
                          {trialPoolProbeResult.workingByModel
                            ? ` (3.8: ${trialPoolProbeResult.workingByModel['gemini-3.8-flash'] ?? 0} · 3.5-lite: ${trialPoolProbeResult.workingByModel['gemini-3.5-flash-lite'] ?? 0} · TTS 3.8: ${trialPoolProbeResult.workingByModel['gemini-3.8-flash-tts'] ?? 0})`
                            : ''}
                        </span>
                        <span className="text-amber-700 dark:text-amber-400">
                          RPM 429: {trialPoolProbeResult.summary.rpm_429}
                        </span>
                        <span className="text-orange-700 dark:text-orange-400">
                          RPD 429: {trialPoolProbeResult.summary.rpd_429}
                        </span>
                        <span className="text-rose-700 dark:text-rose-400">
                          Limit 0: {trialPoolProbeResult.summary.limit_zero}
                        </span>
                        <span className="text-rose-700 dark:text-rose-400">
                          Hỏng: {trialPoolProbeResult.summary.invalid}
                        </span>
                      </div>
                    </div>

                    {trialPoolProbeResult.results.length === 0 ? (
                      <p className="text-[11px] text-slate-500 dark:text-slate-400">
                        Không có Key hoạt động nào trong Kho để kiểm tra.
                      </p>
                    ) : (
                      <div className="overflow-x-auto">
                        <table className="w-full text-left border-collapse text-[11px]">
                          <thead>
                            <tr className="border-b border-slate-200 dark:border-white/10 text-slate-500 dark:text-slate-400">
                              <th className="py-1.5 pr-2 font-semibold">Key (che)</th>
                              <th className="py-1.5 pr-2 font-semibold">Nhãn</th>
                              <th className="py-1.5 pr-2 font-semibold">Model</th>
                              <th className="py-1.5 pr-2 font-semibold">HTTP</th>
                              <th className="py-1.5 pr-2 font-semibold">Phân loại</th>
                              <th className="py-1.5 font-semibold">Chi tiết</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-200/70 dark:divide-white/5">
                            {trialPoolProbeResult.results.map((row, idx) => {
                              const badgeByQuota: Record<
                                AdminPoolProbeQuotaType,
                                { label: string; cls: string }
                              > = {
                                ok: {
                                  label: 'OK',
                                  cls: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30',
                                },
                                rpm_429: {
                                  label: 'RPM 429',
                                  cls: 'bg-amber-500/15 text-amber-800 dark:text-amber-300 border-amber-500/30',
                                },
                                rpd_429: {
                                  label: 'RPD 429',
                                  cls: 'bg-orange-500/15 text-orange-800 dark:text-orange-300 border-orange-500/30',
                                },
                                limit_zero: {
                                  label: 'Limit 0',
                                  cls: 'bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/30',
                                },
                                invalid: {
                                  label: 'Hỏng',
                                  cls: 'bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/30',
                                },
                                error: {
                                  label: 'Lỗi khác',
                                  cls: 'bg-slate-500/15 text-slate-700 dark:text-slate-300 border-slate-500/30',
                                },
                              };
                              const badge = badgeByQuota[row.quotaType] ?? badgeByQuota.error;
                              return (
                                <tr key={`${row.maskedKey}-${idx}`}>
                                  <td className="py-1.5 pr-2 font-mono text-slate-800 dark:text-slate-200 whitespace-nowrap">
                                    {row.maskedKey}
                                  </td>
                                  <td className="py-1.5 pr-2 text-slate-700 dark:text-slate-300 whitespace-nowrap max-w-[140px] truncate">
                                    {row.label}
                                  </td>
                                  <td className="py-1.5 pr-2 font-mono text-[10px] text-cyan-700 dark:text-cyan-300 whitespace-nowrap">
                                    {row.modelUsed || trialPoolProbeResult.model}
                                  </td>
                                  <td className="py-1.5 pr-2 font-mono text-slate-700 dark:text-slate-300 whitespace-nowrap">
                                    {row.httpStatus}
                                  </td>
                                  <td className="py-1.5 pr-2 whitespace-nowrap">
                                    <span
                                      className={`inline-flex items-center px-1.5 py-0.5 rounded border text-[10px] font-semibold ${badge.cls}`}
                                    >
                                      {badge.label}
                                    </span>
                                  </td>
                                  <td className="py-1.5 text-slate-600 dark:text-slate-300 max-w-[260px] truncate" title={row.shortReason}>
                                    {row.shortReason}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                ) : null}
              </form>
            </div>
          ) : null}

          {/* ================= TAB 2: CUSTOMER ACCOUNTS MANAGEMENT ================= */}
          {activeTab === 'accounts' ? (
            <div className="space-y-4" data-testid="admin-panel-accounts">
              <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (adminUser.authMode === 'supabase') {
                      void loadAccountPage({
                        offset: 0,
                        search: accountQuery,
                        filter: accountFilter,
                      });
                    }
                  }}
                  className="flex items-center gap-1.5 flex-1 max-w-md"
                >
                  <div className="relative flex-1">
                    <Search
                      className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2"
                      aria-hidden="true"
                    />
                    <input
                      type="search"
                      data-testid="admin-account-search"
                      value={accountQuery}
                      onChange={(e) => setAccountQuery(e.target.value)}
                      placeholder="Tìm theo Email hoặc tên tài khoản..."
                      className="w-full rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-white/10 pl-9 pr-3 py-2 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:border-cyan-500"
                    />
                  </div>
                  {adminUser.authMode === 'supabase' ? (
                    <button
                      type="submit"
                      disabled={isLoadingAccountPage}
                      data-testid="admin-account-server-search-button"
                      title="Tìm kiếm trực tiếp trên toàn bộ cơ sở dữ liệu (hỗ trợ > 1.000 tài khoản)"
                      className="px-3 py-2 rounded-xl bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-semibold transition-colors disabled:opacity-50 whitespace-nowrap"
                    >
                      {isLoadingAccountPage ? 'Đang tìm...' : 'Tìm DB'}
                    </button>
                  ) : null}
                </form>

                <div className="flex flex-wrap items-center gap-1 p-1 rounded-xl bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-white/10">
                  {ACCOUNT_FILTER_OPTIONS.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      data-testid={`admin-account-filter-${opt.id}`}
                      onClick={() => setAccountFilter(opt.id)}
                      className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap ${
                        accountFilter === opt.id
                          ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-50 shadow-xs'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              {adminUser.authMode === 'supabase' && totalProfiles > 0 ? (
                <div
                  data-testid="admin-accounts-pagination-bar"
                  className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-xl bg-slate-50/80 dark:bg-slate-950/60 border border-slate-200/80 dark:border-white/10 text-[11px] text-slate-600 dark:text-slate-300"
                >
                  <span className="font-mono tabular-nums">
                    Hiển thị {profiles.length > 0 ? accountPageOffset + 1 : 0}–
                    {Math.min(totalProfiles, accountPageOffset + profiles.length)} /{' '}
                    <strong>{totalProfiles.toLocaleString('vi-VN')}</strong> tài khoản
                    {usedPaginatedRpc ? ' · RPC phân trang an toàn (ẩn token phiên)' : ''}
                  </span>
                  {totalProfiles > ADMIN_ACCOUNTS_PAGE_SIZE ? (
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={isLoadingAccountPage || accountPageOffset <= 0}
                        onClick={() =>
                          void loadAccountPage({
                            offset: Math.max(0, accountPageOffset - ADMIN_ACCOUNTS_PAGE_SIZE),
                            search: accountQuery,
                            filter: accountFilter,
                          })
                        }
                        className="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-white/10 hover:bg-slate-200/70 dark:hover:bg-white/10 font-semibold disabled:opacity-40"
                      >
                        ← Trang trước
                      </button>
                      <button
                        type="button"
                        disabled={
                          isLoadingAccountPage ||
                          accountPageOffset + ADMIN_ACCOUNTS_PAGE_SIZE >= totalProfiles
                        }
                        onClick={() =>
                          void loadAccountPage({
                            offset: accountPageOffset + ADMIN_ACCOUNTS_PAGE_SIZE,
                            search: accountQuery,
                            filter: accountFilter,
                          })
                        }
                        className="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-white/10 hover:bg-slate-200/70 dark:hover:bg-white/10 font-semibold disabled:opacity-40"
                      >
                        Trang sau →
                      </button>
                    </div>
                  ) : null}
                </div>
              ) : null}

              <div className="rounded-xl border border-slate-200 dark:border-white/10 overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="bg-slate-50 dark:bg-slate-950/70 border-b border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-400">
                      <th className="py-2.5 px-3.5 font-semibold">Khách hàng</th>
                      <th className="py-2.5 px-3.5 font-semibold">Gói dịch vụ</th>
                      <th className="py-2.5 px-3.5 font-semibold">Hạn sử dụng</th>
                      <th className="py-2.5 px-3.5 font-semibold">Trạng thái</th>
                      <th className="py-2.5 px-3.5 font-semibold text-right">Thao tác nhanh</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200/80 dark:divide-white/5">
                    {filteredProfiles.length === 0 ? (
                      <tr>
                        <td colSpan={5} className="py-10 text-center text-slate-500 dark:text-slate-400">
                          Không tìm thấy tài khoản nào khớp bộ lọc hiện tại.
                        </td>
                      </tr>
                    ) : (
                      filteredProfiles.map((user) => {
                        const evalAccess = evaluateCommercialAccess(user);
                        const isSelf = user.id === adminUser.id;
                        const rowBusy = busyRowId === user.id;

                        return (
                          <tr
                            key={user.id}
                            data-testid={`admin-account-row-${user.email}`}
                            className="hover:bg-slate-50/70 dark:hover:bg-slate-800/35 transition-colors"
                          >
                            <td className="py-3 px-3.5">
                              <button
                                type="button"
                                onClick={() => setDetailTargetUser(user)}
                                className="text-left group focus:outline-none"
                              >
                                <div className="font-semibold text-slate-900 dark:text-slate-100 group-hover:text-cyan-600 dark:group-hover:text-cyan-400 transition-colors">
                                  {user.email}
                                  {user.role === 'admin' ? (
                                    <span className="ml-1.5 text-[11px] font-semibold text-cyan-700 dark:text-cyan-400">
                                      · Admin
                                    </span>
                                  ) : null}
                                </div>
                                <div className="text-[11px] text-slate-500 dark:text-slate-400">
                                  {user.fullName} · Tạo {formatDateDDMMYYYY(user.createdAt) || '—'}
                                </div>
                              </button>
                            </td>

                            <td className="py-3 px-3.5">
                              <select
                                aria-label={`Đổi gói cho ${user.email}`}
                                value={user.plan}
                                disabled={rowBusy}
                                onChange={(e) =>
                                  void handlePlanChange(user, e.target.value as AccountPlan)
                                }
                                className="rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-white/10 px-2 py-1 text-xs font-semibold text-slate-800 dark:text-slate-100 focus:outline-none focus:border-cyan-500"
                              >
                                <option value="free">Free</option>
                                <option value="pro">Pro</option>
                                <option value="agency">Agency</option>
                              </select>
                            </td>

                            <td className="py-3 px-3.5 font-mono tabular-nums whitespace-nowrap">
                              {user.role === 'admin' ? (
                                <span className="text-cyan-700 dark:text-cyan-400 font-semibold">
                                  Vĩnh viễn
                                </span>
                              ) : evalAccess.isLifetime ? (
                                <div>
                                  <span className="text-amber-700 dark:text-amber-300 font-bold">
                                    {evalAccess.planDisplayLabel}
                                  </span>
                                  <span className="block text-[10px] text-slate-500 dark:text-slate-400">
                                    Thời hạn: Vĩnh viễn
                                  </span>
                                </div>
                              ) : user.expiresAt ? (
                                <div>
                                  <span
                                    className={
                                      evalAccess.isExpired
                                        ? 'text-red-600 dark:text-red-400 font-semibold'
                                        : evalAccess.isExpiringSoon
                                          ? 'text-amber-700 dark:text-amber-300 font-semibold'
                                          : 'text-slate-800 dark:text-slate-200'
                                    }
                                  >
                                    {formatDateDDMMYYYY(user.expiresAt)}
                                  </span>
                                  <span className="block text-[10px] text-slate-500 dark:text-slate-400">
                                    {evalAccess.isExpired
                                      ? 'Đã hết hạn'
                                      : `Còn ${evalAccess.daysRemaining ?? 0} ngày`}
                                  </span>
                                </div>
                              ) : (
                                <span className="text-slate-500">Không giới hạn</span>
                              )}
                            </td>

                            <td className="py-3 px-3.5 whitespace-nowrap">
                              {user.status === 'locked' ? (
                                <span className="font-semibold text-red-600 dark:text-red-400">
                                  Bị khóa
                                </span>
                              ) : evalAccess.isExpired ? (
                                <span className="font-semibold text-amber-700 dark:text-amber-300">
                                  Hết hạn
                                </span>
                              ) : (
                                <span className="font-semibold text-emerald-700 dark:text-emerald-400">
                                  Hoạt động
                                </span>
                              )}
                            </td>

                            <td className="py-3 px-3.5">
                              <div className="flex flex-wrap items-center justify-end gap-1.5">
                                <button
                                  type="button"
                                  data-testid={`admin-view-user-details-${user.email}`}
                                  onClick={() => setDetailTargetUser(user)}
                                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-violet-500/15 hover:bg-violet-500/25 text-violet-800 dark:text-violet-300 font-bold whitespace-nowrap transition-colors"
                                >
                                  <Eye className="w-3 h-3" aria-hidden="true" />
                                  <span>Chi tiết</span>
                                </button>
                                <button
                                  type="button"
                                  disabled={rowBusy}
                                  onClick={() => void handleExtendDays(user, 30)}
                                  className="px-2 py-1 rounded-md bg-cyan-500/10 hover:bg-cyan-500/20 text-cyan-800 dark:text-cyan-300 font-semibold whitespace-nowrap transition-colors"
                                >
                                  +1 tháng
                                </button>
                                <button
                                  type="button"
                                  disabled={rowBusy}
                                  onClick={() => void handleExtendDays(user, 90)}
                                  className="px-2 py-1 rounded-md bg-cyan-500/10 hover:bg-cyan-500/20 text-cyan-800 dark:text-cyan-300 font-semibold whitespace-nowrap transition-colors"
                                >
                                  +3 tháng
                                </button>
                                <button
                                  type="button"
                                  disabled={rowBusy}
                                  onClick={() => void handleExtendDays(user, 180)}
                                  className="px-2 py-1 rounded-md bg-cyan-500/10 hover:bg-cyan-500/20 text-cyan-800 dark:text-cyan-300 font-semibold whitespace-nowrap transition-colors"
                                >
                                  +6 tháng
                                </button>
                                <button
                                  type="button"
                                  disabled={rowBusy}
                                  onClick={() => void handleExtendDays(user, 365)}
                                  className="px-2 py-1 rounded-md bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-800 dark:text-emerald-300 font-semibold whitespace-nowrap transition-colors"
                                >
                                  +1 năm
                                </button>
                                <button
                                  type="button"
                                  disabled={rowBusy}
                                  data-testid={`admin-grant-lifetime-${user.email}`}
                                  onClick={() => void handleExtendDays(user, LIFETIME_DURATION_DAYS)}
                                  className="px-2 py-1 rounded-md bg-amber-500/15 hover:bg-amber-500/25 text-amber-800 dark:text-amber-300 font-bold whitespace-nowrap transition-colors"
                                >
                                  Cấp Vĩnh viễn
                                </button>
                                <button
                                  type="button"
                                  disabled={rowBusy || isSelf}
                                  onClick={() => void handleToggleLock(user)}
                                  title={
                                    isSelf
                                      ? 'Không thể tự khóa tài khoản đang đăng nhập'
                                      : user.status === 'locked'
                                        ? 'Mở khóa tài khoản'
                                        : 'Khóa tài khoản'
                                  }
                                  className={`inline-flex items-center gap-1 px-2 py-1 rounded-md font-semibold whitespace-nowrap transition-colors disabled:opacity-40 ${
                                    user.status === 'locked'
                                      ? 'bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-800 dark:text-emerald-300'
                                      : 'bg-red-500/10 hover:bg-red-500/20 text-red-700 dark:text-red-400'
                                  }`}
                                >
                                  {user.status === 'locked' ? (
                                    <>
                                      <Unlock className="w-3 h-3" aria-hidden="true" />
                                      <span>Mở khóa</span>
                                    </>
                                  ) : (
                                    <>
                                      <Lock className="w-3 h-3" aria-hidden="true" />
                                      <span>Khóa</span>
                                    </>
                                  )}
                                </button>
                                <button
                                  type="button"
                                  disabled={rowBusy || isSelf}
                                  data-testid={`admin-force-logout-${user.email}`}
                                  onClick={() => void handleForceLogout(user)}
                                  title="Đổi mã phiên ngay để ép thiết bị đang dùng đăng xuất"
                                  className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-amber-500/12 hover:bg-amber-500/22 text-amber-800 dark:text-amber-300 font-semibold whitespace-nowrap transition-colors disabled:opacity-40"
                                >
                                  <LogOut className="w-3 h-3" aria-hidden="true" />
                                  <span>Ép đăng xuất</span>
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          ) : null}

          {/* ================= TAB 3: LICENSE KEY GENERATOR & MANAGEMENT ================= */}
          {activeTab === 'licenses' ? (
            <div className="space-y-5" data-testid="admin-panel-licenses">
              {/* Batch Generation Form */}
              <form
                onSubmit={handleGenerateKeys}
                className="rounded-xl border border-slate-200 dark:border-white/10 bg-slate-50/70 dark:bg-slate-950/60 p-4 space-y-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                    Tạo hàng loạt Mã kích hoạt (License Keys)
                  </h3>
                  <span className="text-xs font-mono text-slate-500 dark:text-slate-400">
                    Định dạng:{' '}
                    {genDays >= LIFETIME_DURATION_DAYS
                      ? 'KHMER-LIFE-XXXX-XXXX'
                      : genPlan === 'agency'
                        ? 'KHMER-AGENCY-XXXX-XXXX'
                        : 'KHMER-PRO-XXXX-XXXX'}
                  </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                  <div>
                    <label
                      htmlFor="gen-license-plan"
                      className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1"
                    >
                      Gói áp dụng
                    </label>
                    <select
                      id="gen-license-plan"
                      data-testid="gen-license-plan"
                      value={genPlan}
                      onChange={(e) => setGenPlan(e.target.value as LicensePlanType)}
                      className="w-full rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-white/10 px-3 py-2 text-xs font-semibold text-slate-900 dark:text-slate-100 focus:outline-none focus:border-cyan-500"
                    >
                      <option value="pro">Pro (KHMER-PRO- / KHMER-LIFE-)</option>
                      <option value="agency">Agency (KHMER-AGENCY-)</option>
                    </select>
                  </div>

                  <div className="sm:col-span-2 lg:col-span-1">
                    <label
                      htmlFor="gen-license-days"
                      className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1"
                    >
                      Thời hạn (ngày)
                    </label>
                    <input
                      id="gen-license-days"
                      data-testid="gen-license-days"
                      type="number"
                      min={1}
                      max={LIFETIME_DURATION_DAYS}
                      value={genDays}
                      onChange={(e) =>
                        setGenDays(
                          Math.min(LIFETIME_DURATION_DAYS, Math.max(1, Number(e.target.value) || 30))
                        )
                      }
                      className="w-full rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-white/10 px-3 py-2 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100 focus:outline-none focus:border-cyan-500"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="gen-license-qty"
                      className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1"
                    >
                      Số lượng (1–50)
                    </label>
                    <input
                      id="gen-license-qty"
                      data-testid="gen-license-qty"
                      type="number"
                      min={1}
                      max={50}
                      value={genQuantity}
                      onChange={(e) =>
                        setGenQuantity(Math.min(50, Math.max(1, Number(e.target.value) || 1)))
                      }
                      className="w-full rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-white/10 px-3 py-2 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100 focus:outline-none focus:border-cyan-500"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="gen-license-note"
                      className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1"
                    >
                      Ghi chú (Khách / Đại lý)
                    </label>
                    <input
                      id="gen-license-note"
                      data-testid="gen-license-note"
                      type="text"
                      maxLength={120}
                      value={genNote}
                      onChange={(e) => setGenNote(e.target.value)}
                      placeholder="VD: Khách Minh / Đại lý HN"
                      className="w-full rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-white/10 px-3 py-2 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:border-cyan-500"
                    />
                  </div>
                </div>

                {/* 5 Quick-Duration Presets including Lifetime */}
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400 mr-1">
                    Chọn nhanh thời hạn:
                  </span>
                  {(
                    [
                      { days: 30, label: '30 ngày (1 tháng)' },
                      { days: 90, label: '90 ngày (3 tháng)' },
                      { days: 180, label: '180 ngày (6 tháng)' },
                      { days: 365, label: '365 ngày (1 năm)' },
                      { days: LIFETIME_DURATION_DAYS, label: 'Vĩnh viễn (36500 ngày)', isLife: true },
                    ] as Array<{ days: number; label: string; isLife?: boolean }>
                  ).map((preset) => (
                    <button
                      key={preset.days}
                      type="button"
                      data-testid={
                        preset.isLife
                          ? 'gen-license-preset-lifetime'
                          : `gen-license-preset-${preset.days}`
                      }
                      onClick={() => setGenDays(preset.days)}
                      className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold transition-colors whitespace-nowrap ${
                        genDays === preset.days
                          ? preset.isLife
                            ? 'bg-amber-500 text-slate-950'
                            : 'bg-cyan-600 text-white'
                          : preset.isLife
                            ? 'bg-amber-500/12 border border-amber-500/40 text-amber-800 dark:text-amber-300 hover:bg-amber-500/20'
                            : 'bg-white dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-300 hover:border-cyan-500'
                      }`}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11px] text-slate-500 dark:text-slate-400">
                    Mã ngẫu nhiên an toàn, tự động loại trừ ký tự dễ nhầm (<span className="font-mono">0/O, 1/I/L</span>). Chọn Vĩnh viễn sẽ tự sinh tiền tố <span className="font-mono font-semibold">KHMER-LIFE-</span>.
                  </span>
                  <button
                    type="submit"
                    disabled={isGeneratingKeys}
                    data-testid="gen-license-submit"
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-semibold transition-colors disabled:opacity-60 whitespace-nowrap"
                  >
                    {isGeneratingKeys ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                    )}
                    <span>Tạo {genQuantity} mã kích hoạt</span>
                  </button>
                </div>
              </form>

              {/* Filter & CSV Export Toolbar */}
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-1 p-1 rounded-xl bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-white/10">
                  {(
                    [
                      { id: 'unused', label: `Chưa dùng (${licenseKeys.filter((k) => !k.isUsed).length})` },
                      { id: 'used', label: `Đã dùng (${licenseKeys.filter((k) => k.isUsed).length})` },
                      { id: 'all', label: `Tất cả (${licenseKeys.length})` },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setLicenseFilter(opt.id)}
                      className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap ${
                        licenseFilter === opt.id
                          ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-50 shadow-xs'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>

                <button
                  type="button"
                  data-testid="export-unused-csv-button"
                  onClick={handleExportUnusedCsv}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-slate-200 dark:border-white/10 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 transition-colors whitespace-nowrap"
                >
                  <Download className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Xuất mã chưa dùng (.CSV)</span>
                </button>
              </div>

              {/* License Keys Table */}
              <div className="rounded-xl border border-slate-200 dark:border-white/10 overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="bg-slate-50 dark:bg-slate-950/70 border-b border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-400">
                      <th className="py-2.5 px-3.5 font-semibold">Mã kích hoạt</th>
                      <th className="py-2.5 px-3.5 font-semibold">Gói &amp; Thời hạn</th>
                      <th className="py-2.5 px-3.5 font-semibold">Ghi chú</th>
                      <th className="py-2.5 px-3.5 font-semibold">Trạng thái</th>
                      <th className="py-2.5 px-3.5 font-semibold text-right">Thao tác</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200/80 dark:divide-white/5">
                    {filteredLicenseKeys.length === 0 ? (
                      <tr>
                        <td colSpan={5} className="py-10 text-center text-slate-500 dark:text-slate-400">
                          Chưa có mã kích hoạt nào trong mục này. Hãy dùng biểu mẫu phía trên để tạo mã mới.
                        </td>
                      </tr>
                    ) : (
                      filteredLicenseKeys.map((item) => (
                        <tr
                          key={item.id}
                          data-testid="admin-license-row"
                          className="hover:bg-slate-50/70 dark:hover:bg-slate-800/35 transition-colors"
                        >
                          <td className="py-2.5 px-3.5 font-mono font-semibold tracking-wider text-slate-900 dark:text-slate-100 whitespace-nowrap">
                            {item.code}
                          </td>
                          <td className="py-2.5 px-3.5 whitespace-nowrap">
                            <span className="font-semibold text-slate-800 dark:text-slate-200">
                              {item.plan.toUpperCase()}
                            </span>
                            {item.durationDays >= LIFETIME_DURATION_DAYS ? (
                              <span className="text-amber-700 dark:text-amber-300 font-bold">
                                {' '}· Vĩnh viễn
                              </span>
                            ) : (
                              <span className="text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                                {' '}· {item.durationDays} ngày
                              </span>
                            )}
                          </td>
                          <td className="py-2.5 px-3.5 text-slate-600 dark:text-slate-300 max-w-[220px] truncate">
                            {item.note || '—'}
                          </td>
                          <td className="py-2.5 px-3.5 whitespace-nowrap">
                            {item.isUsed ? (
                              <div>
                                <span className="font-semibold text-slate-500 dark:text-slate-400">
                                  Đã dùng
                                </span>
                                <span className="block text-[11px] text-slate-500 dark:text-slate-400">
                                  {item.usedByEmail || '—'} · {formatDateTimeVN(item.usedAt)}
                                </span>
                              </div>
                            ) : (
                              <span className="font-semibold text-emerald-700 dark:text-emerald-400">
                                Chưa dùng
                              </span>
                            )}
                          </td>
                          <td className="py-2.5 px-3.5">
                            <div className="flex items-center justify-end gap-1.5">
                              <button
                                type="button"
                                onClick={() => void handleCopyLicenseCode(item)}
                                aria-label={`Sao chép mã ${item.code}`}
                                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 font-semibold whitespace-nowrap transition-colors"
                              >
                                {copiedKeyId === item.id ? (
                                  <>
                                    <Check className="w-3 h-3 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                                    <span>Đã chép</span>
                                  </>
                                ) : (
                                  <>
                                    <Copy className="w-3 h-3" aria-hidden="true" />
                                    <span>Sao chép</span>
                                  </>
                                )}
                              </button>
                              {!item.isUsed ? (
                                <button
                                  type="button"
                                  onClick={() => void handleDeleteUnusedKey(item)}
                                  aria-label={`Xóa mã ${item.code}`}
                                  className="p-1.5 rounded-md text-red-600 dark:text-red-400 hover:bg-red-500/10 transition-colors"
                                >
                                  <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                                </button>
                              ) : null}
                            </div>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          ) : null}

          {/* ================= TAB 4: RECENT USAGE LOGS & ADMIN AUDIT LOGS ================= */}
          {activeTab === 'logs' ? (
            <div className="space-y-3" data-testid="admin-panel-logs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="inline-flex items-center gap-1 p-1 rounded-xl bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-white/10">
                  <button
                    type="button"
                    data-testid="admin-logs-subtab-usage"
                    onClick={() => setLogsSubTab('usage')}
                    className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                      logsSubTab === 'usage'
                        ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-50 shadow-xs'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                    }`}
                  >
                    Nhật ký sử dụng ({usageLogs.length})
                  </button>
                  <button
                    type="button"
                    data-testid="admin-logs-subtab-audit"
                    onClick={() => setLogsSubTab('audit')}
                    className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                      logsSubTab === 'audit'
                        ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-50 shadow-xs'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                    }`}
                  >
                    Nhật ký Quản trị ({auditLogs.length})
                  </button>
                </div>

                <div className="flex items-center gap-2">
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    {logsSubTab === 'usage'
                      ? 'Hiển thị tối đa 50 thao tác người dùng gần nhất toàn hệ thống.'
                      : 'Nhật ký bất biến các thao tác gia hạn, đổi gói, khóa tài khoản, tạo/xóa License Key.'}
                  </p>
                  {logsSubTab === 'audit' && adminUser.authMode === 'supabase' ? (
                    <button
                      type="button"
                      onClick={async () => {
                        const fresh = await fetchAdminAuditLogs(adminUserRef.current, 80);
                        setAuditLogs(fresh);
                        onNotify('info', `Đã làm mới ${fresh.length} bản ghi nhật ký quản trị`);
                      }}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-slate-200 dark:border-white/10 hover:bg-slate-100 dark:hover:bg-white/10 text-xs font-semibold text-slate-600 dark:text-slate-300 whitespace-nowrap"
                    >
                      <RefreshCw className="w-3 h-3" aria-hidden="true" />
                      Làm mới
                    </button>
                  ) : null}
                </div>
              </div>

              {logsSubTab === 'usage' ? (
                <div className="rounded-xl border border-slate-200 dark:border-white/10 overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="bg-slate-50 dark:bg-slate-950/70 border-b border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-400">
                        <th className="py-2.5 px-3.5 font-semibold">Thời gian</th>
                        <th className="py-2.5 px-3.5 font-semibold">Người dùng</th>
                        <th className="py-2.5 px-3.5 font-semibold">Hành động</th>
                        <th className="py-2.5 px-3.5 font-semibold text-right">Thời lượng Video</th>
                        <th className="py-2.5 px-3.5 font-semibold">Chi tiết</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200/80 dark:divide-white/5">
                      {usageLogs.length === 0 ? (
                        <tr>
                          <td colSpan={5} className="py-10 text-center text-slate-500 dark:text-slate-400">
                            Chưa ghi nhận thao tác nào. Khi người dùng dịch kịch bản, phân tích video, tạo giọng TTS hoặc xuất video, nhật ký sẽ tự động xuất hiện tại đây.
                          </td>
                        </tr>
                      ) : (
                        usageLogs.map((entry) => (
                          <tr
                            key={entry.id}
                            className="hover:bg-slate-50/70 dark:hover:bg-slate-800/35 transition-colors"
                          >
                            <td className="py-2.5 px-3.5 font-mono tabular-nums text-slate-600 dark:text-slate-400 whitespace-nowrap">
                              {formatDateTimeVN(entry.createdAt)}
                            </td>
                            <td className="py-2.5 px-3.5 font-medium text-slate-900 dark:text-slate-100 whitespace-nowrap">
                              {entry.userEmail}
                            </td>
                            <td className="py-2.5 px-3.5 font-semibold text-slate-800 dark:text-slate-200 whitespace-nowrap">
                              {ACTION_LABELS[entry.action] || entry.action}
                            </td>
                            <td className="py-2.5 px-3.5 font-mono tabular-nums text-right text-slate-700 dark:text-slate-300 whitespace-nowrap">
                              {typeof entry.videoDurationSec === 'number'
                                ? `${entry.videoDurationSec.toFixed(1)}s`
                                : '—'}
                            </td>
                            <td className="py-2.5 px-3.5 text-slate-500 dark:text-slate-400 max-w-[260px] truncate">
                              {entry.detail || '—'}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div
                  data-testid="admin-audit-logs-table"
                  className="rounded-xl border border-slate-200 dark:border-white/10 overflow-x-auto"
                >
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="bg-slate-50 dark:bg-slate-950/70 border-b border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-400">
                        <th className="py-2.5 px-3.5 font-semibold">Thời gian</th>
                        <th className="py-2.5 px-3.5 font-semibold">Quản trị viên</th>
                        <th className="py-2.5 px-3.5 font-semibold">Hành động</th>
                        <th className="py-2.5 px-3.5 font-semibold">Đối tượng</th>
                        <th className="py-2.5 px-3.5 font-semibold">Thông tin chi tiết</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200/80 dark:divide-white/5">
                      {auditLogs.length === 0 ? (
                        <tr>
                          <td colSpan={5} className="py-10 text-center text-slate-500 dark:text-slate-400">
                            Chưa có bản ghi Nhật ký Quản trị nào (hoặc chưa chạy migration <code className="font-mono">20261226_commercial_hardening.sql</code> trên Supabase).
                          </td>
                        </tr>
                      ) : (
                        auditLogs.map((entry) => (
                          <tr
                            key={entry.id}
                            className="hover:bg-slate-50/70 dark:hover:bg-slate-800/35 transition-colors"
                          >
                            <td className="py-2.5 px-3.5 font-mono tabular-nums text-slate-600 dark:text-slate-400 whitespace-nowrap">
                              {formatDateTimeVN(entry.createdAt)}
                            </td>
                            <td className="py-2.5 px-3.5 font-medium text-slate-900 dark:text-slate-100 whitespace-nowrap">
                              {entry.adminEmail}
                            </td>
                            <td className="py-2.5 px-3.5 whitespace-nowrap">
                              <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-cyan-500/12 border border-cyan-500/25 text-cyan-800 dark:text-[#22D3EE] font-mono text-[11px] font-semibold">
                                {entry.action}
                              </span>
                            </td>
                            <td className="py-2.5 px-3.5 font-mono text-slate-600 dark:text-slate-300 whitespace-nowrap">
                              {entry.targetType}
                              {entry.targetId ? `:${entry.targetId.slice(0, 12)}` : ''}
                            </td>
                            <td className="py-2.5 px-3.5 font-mono text-[11px] text-slate-500 dark:text-slate-400 max-w-[300px] truncate">
                              {Object.keys(entry.metadata).length > 0
                                ? JSON.stringify(entry.metadata)
                                : '—'}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          ) : null}

          {/* ================= TAB 5: VIETQR PAYMENTS & PRICING ================= */}
          {activeTab === 'payments' ? (
            <AdminVietQrTab
              adminUser={adminUser}
              paymentSettings={paymentSettings}
              pricingPlans={pricingPlans}
              orders={paymentOrders}
              onSettingsSaved={(next) => setPaymentSettings(next)}
              onPlansSaved={(next) => setPricingPlans(next)}
              onOrderApproved={(approvedOrder, updatedProfile) => {
                setPaymentOrders((prev) =>
                  prev.map((o) => (o.id === approvedOrder.id ? approvedOrder : o))
                );
                if (updatedProfile) {
                  syncProfileRow(updatedProfile);
                }
              }}
              onNotify={onNotify}
            />
          ) : null}

          {/* ================= TAB 6: REPLICATE DEMUCS CREDIT USAGE ================= */}
          {activeTab === 'replicate' ? (
            <AdminReplicateUsageTab
              authMode={adminUser.authMode}
              adminEmail={adminUser.email}
              onNotify={onNotify}
            />
          ) : null}
        </div>
      </div>

      <AdminUserDetailDrawer
        open={Boolean(detailTargetUser)}
        onClose={() => setDetailTargetUser(null)}
        adminUser={adminUser}
        targetUser={detailTargetUser}
        localUsageLogs={usageLogs}
        onNotify={onNotify}
      />
    </div>
  );
};
