import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  Crown,
  History,
  KeyRound,
  Loader2,
  MessageCircle,
  QrCode,
  Send,
  Sparkles,
  X,
  Zap,
} from 'lucide-react';
import type {
  PaymentOrderRecord,
  PaymentSettings,
  PricingPlanRecord,
  UserProfile,
} from '../types';
import {
  AUTHOR_SUPPORT_NAME,
  AUTHOR_SUPPORT_TELEGRAM_URL,
  AUTHOR_SUPPORT_ZALO_URL,
  buildVietQrImageUrl,
  evaluateCommercialAccess,
  formatDurationLabel,
  formatDateTimeVN,
  formatVnd,
  getEffectiveOrderStatus,
  getVietQrBankLabel,
  LIFETIME_DURATION_DAYS,
  normalizeLicenseCode,
} from '../utils/commercialPlan';
import { redeemLicenseKey } from '../services/commercialService';
import {
  checkOrderPaymentStatus,
  createPaymentOrder,
  fetchPaymentSettings,
  fetchPricingPlans,
  fetchUserPaymentOrders,
  simulateLocalOrderPayment,
  subscribeToPaymentOrderPaid,
} from '../services/paymentService';

type CheckoutTabId = 'vietqr' | 'license';

interface LicenseActivationModalProps {
  open: boolean;
  onClose: () => void;
  profile: UserProfile;
  onActivated: (updatedProfile: UserProfile, message: string) => void;
}

function formatCountdownMMSS(remainingMs: number): string {
  const totalSec = Math.max(0, Math.floor(remainingMs / 1000));
  const mm = String(Math.floor(totalSec / 60)).padStart(2, '0');
  const ss = String(totalSec % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

export const LicenseActivationModal: React.FC<LicenseActivationModalProps> = ({
  open,
  onClose,
  profile,
  onActivated,
}) => {
  const [activeTab, setActiveTab] = useState<CheckoutTabId>('vietqr');

  // VietQR pricing & checkout state
  const [isLoadingCheckout, setIsLoadingCheckout] = useState(false);
  const [plans, setPlans] = useState<PricingPlanRecord[]>([]);
  const [paymentSettings, setPaymentSettings] = useState<PaymentSettings | null>(null);
  const [selectedPlanId, setSelectedPlanId] = useState<string>('pro_180');
  const [activeOrder, setActiveOrder] = useState<PaymentOrderRecord | null>(null);
  const [paidOrder, setPaidOrder] = useState<PaymentOrderRecord | null>(null);
  const [paidMessage, setPaidMessage] = useState<string | null>(null);
  const [isCreatingOrder, setIsCreatingOrder] = useState(false);
  const [isSimulatingPay, setIsSimulatingPay] = useState(false);
  const [qrErrorMsg, setQrErrorMsg] = useState<string | null>(null);
  const [qrImgFailed, setQrImgFailed] = useState(false);
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  // Personal order history state
  const [userOrders, setUserOrders] = useState<PaymentOrderRecord[]>([]);
  const [historyExpanded, setHistoryExpanded] = useState(false);

  // Tab 2: License Key state
  const [codeInput, setCodeInput] = useState('');
  const [isSubmittingKey, setIsSubmittingKey] = useState(false);
  const [keyErrorMsg, setKeyErrorMsg] = useState<string | null>(null);
  const [keySuccessMsg, setKeySuccessMsg] = useState<string | null>(null);
  const [copiedEmail, setCopiedEmail] = useState(false);

  // Refs for stable callbacks inside effects
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onActivatedRef = useRef(onActivated);
  onActivatedRef.current = onActivated;
  const profileRef = useRef(profile);
  profileRef.current = profile;

  const access = evaluateCommercialAccess(profile);

  const loadCheckoutData = useCallback(async () => {
    setIsLoadingCheckout(true);
    try {
      const [fetchedPlans, fetchedSettings, fetchedOrders] = await Promise.all([
        fetchPricingPlans({ includeInactive: false }),
        fetchPaymentSettings(),
        fetchUserPaymentOrders(profileRef.current),
      ]);
      setPlans(fetchedPlans);
      setPaymentSettings(fetchedSettings);
      setUserOrders(fetchedOrders);
      if (fetchedPlans.length > 0) {
        setSelectedPlanId((prev) =>
          fetchedPlans.some((p) => p.id === prev)
            ? prev
            : fetchedPlans.find((p) => p.id === 'pro_180')?.id ?? fetchedPlans[0].id
        );
      }
    } catch (err) {
      setQrErrorMsg(
        err instanceof Error
          ? `Không tải được bảng giá VietQR: ${err.message}`
          : 'Không tải được dữ liệu thanh toán. Vui lòng thử mở lại hộp thoại.'
      );
    } finally {
      setIsLoadingCheckout(false);
    }
  }, []);

  // Reset transient modal UI and load fresh plans/settings/orders when opened
  useEffect(() => {
    if (!open) return;
    setActiveTab('vietqr');
    setActiveOrder(null);
    setPaidOrder(null);
    setPaidMessage(null);
    setQrErrorMsg(null);
    setQrImgFailed(false);
    setKeyErrorMsg(null);
    setKeySuccessMsg(null);
    setCopiedEmail(false);
    setCopiedField(null);
    setNowMs(Date.now());
    void loadCheckoutData();

    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCloseRef.current();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [open, loadCheckoutData]);

  // 1-second countdown ticker while viewing an active pending QR order
  useEffect(() => {
    if (!open || !activeOrder || paidOrder) return;
    const tick = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(tick);
  }, [open, activeOrder, paidOrder]);

  // Realtime + 5-second fallback polling auto-unlock for active VietQR order
  useEffect(() => {
    if (!open || !activeOrder || paidOrder) return;
    let settled = false;
    let isPollingInFlight = false;

    const handleOrderConfirmed = async (confirmedOrder: PaymentOrderRecord, latestProfile?: UserProfile) => {
      if (settled) return;
      settled = true;
      try {
        let resolvedProfile = latestProfile;
        if (!resolvedProfile) {
          const res = await checkOrderPaymentStatus(profileRef.current, confirmedOrder.id);
          resolvedProfile = res.refreshedProfile;
        }
        const isLife = confirmedOrder.durationDays >= LIFETIME_DURATION_DAYS;
        const msg = isLife
          ? `Thanh toán thành công! Đã kích hoạt gói PRO Vĩnh viễn (${confirmedOrder.orderCode}).`
          : `Thanh toán thành công! Đã kích hoạt ${confirmedOrder.planName} (${confirmedOrder.orderCode}).`;

        setPaidOrder({ ...confirmedOrder, status: 'paid' });
        setPaidMessage(msg);
        setActiveOrder(null);
        if (resolvedProfile) {
          onActivatedRef.current(resolvedProfile, msg);
        }
        const refreshedOrders = await fetchUserPaymentOrders(profileRef.current).catch(() => null);
        if (refreshedOrders) {
          setUserOrders(refreshedOrders);
        }
      } catch (err) {
        settled = false;
        setQrErrorMsg(
          err instanceof Error
            ? `Đơn đã thanh toán nhưng chưa đồng bộ kịp hồ sơ: ${err.message}`
            : 'Đơn đã thanh toán, vui lòng tải lại trang để cập nhật gói.'
        );
      }
    };

    const unsubscribe = subscribeToPaymentOrderPaid(
      activeOrder.id,
      profileRef.current.authMode,
      (paidRow) => {
        void handleOrderConfirmed(paidRow);
      }
    );

    const pollInterval = window.setInterval(() => {
      if (settled || isPollingInFlight) return;
      isPollingInFlight = true;
      void (async () => {
        try {
          const check = await checkOrderPaymentStatus(profileRef.current, activeOrder.id);
          if (check.order && check.order.status === 'paid') {
            await handleOrderConfirmed(check.order, check.refreshedProfile);
          }
        } catch {
          // Transient polling error — next 5s tick will retry cleanly
        } finally {
          isPollingInFlight = false;
        }
      })();
    }, 5000);

    return () => {
      settled = true;
      unsubscribe();
      window.clearInterval(pollInterval);
    };
  }, [open, activeOrder, paidOrder]);

  const recurringPlans = useMemo(
    () => plans.filter((p) => p.durationDays < LIFETIME_DURATION_DAYS),
    [plans]
  );
  const lifetimePlan = useMemo(
    () => plans.find((p) => p.durationDays >= LIFETIME_DURATION_DAYS) ?? null,
    [plans]
  );
  const selectedPlan = useMemo(
    () => plans.find((p) => p.id === selectedPlanId) ?? plans[0] ?? null,
    [plans, selectedPlanId]
  );

  const isVietQrConfigured = Boolean(
    paymentSettings && paymentSettings.isEnabled && paymentSettings.accountNumber.trim().length > 0
  );

  const activeQrUrl = useMemo(() => {
    if (!activeOrder || !paymentSettings || !isVietQrConfigured) return null;
    return buildVietQrImageUrl({
      bankCode: paymentSettings.bankCode,
      accountNumber: paymentSettings.accountNumber,
      accountName: paymentSettings.accountName,
      amountVnd: activeOrder.amountVnd,
      orderCode: activeOrder.orderCode,
    });
  }, [activeOrder, paymentSettings, isVietQrConfigured]);

  const activeOrderRemainingMs = activeOrder
    ? Math.max(0, Date.parse(activeOrder.expiresAt) - nowMs)
    : 0;
  const isActiveOrderExpired = Boolean(activeOrder && activeOrderRemainingMs <= 0);

  if (!open) return null;

  const handleCopyText = async (fieldKey: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(fieldKey);
      window.setTimeout(() => {
        setCopiedField((prev) => (prev === fieldKey ? null : prev));
      }, 1800);
    } catch {
      // Clipboard blocked in restricted iframe
    }
  };

  const handleCopyEmail = async () => {
    try {
      await navigator.clipboard.writeText(profile.email);
      setCopiedEmail(true);
      window.setTimeout(() => setCopiedEmail(false), 2000);
    } catch {
      // Ignore clipboard permission errors
    }
  };

  const handleCreateOrder = async () => {
    if (!selectedPlan) return;
    setQrErrorMsg(null);
    setQrImgFailed(false);
    setIsCreatingOrder(true);
    try {
      const res = await createPaymentOrder(profile, selectedPlan.id);
      if (!res.ok || !res.data) {
        setQrErrorMsg(res.error || 'Không thể khởi tạo mã QR thanh toán.');
        return;
      }
      setActiveOrder(res.data);
      setNowMs(Date.now());
      setUserOrders((prev) => [res.data!, ...prev.filter((o) => o.id !== res.data!.id)]);
    } catch (err) {
      setQrErrorMsg(
        err instanceof Error ? err.message : 'Không thể khởi tạo mã QR thanh toán.'
      );
    } finally {
      setIsCreatingOrder(false);
    }
  };

  const handleSimulateLocalPayment = async () => {
    if (!activeOrder) return;
    setQrErrorMsg(null);
    setIsSimulatingPay(true);
    try {
      const res = await simulateLocalOrderPayment(profile, activeOrder.id);
      if (!res.ok || !res.data) {
        setQrErrorMsg(res.error || 'Không thể giả lập thanh toán.');
        return;
      }
      const msg =
        res.message ||
        `Thanh toán thành công gói ${res.data.order.planName} (${res.data.order.orderCode})!`;
      setPaidOrder(res.data.order);
      setPaidMessage(msg);
      setActiveOrder(null);
      if (res.data.updatedProfile) {
        onActivated(res.data.updatedProfile, msg);
      }
      const refreshedOrders = await fetchUserPaymentOrders(profile).catch(() => null);
      if (refreshedOrders) {
        setUserOrders(refreshedOrders);
      }
    } catch (err) {
      setQrErrorMsg(
        err instanceof Error ? err.message : 'Lỗi khi giả lập thanh toán.'
      );
    } finally {
      setIsSimulatingPay(false);
    }
  };

  const handleRedeemKeySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setKeyErrorMsg(null);
    setKeySuccessMsg(null);
    const cleaned = normalizeLicenseCode(codeInput);
    setCodeInput(cleaned);
    if (!cleaned) {
      setKeyErrorMsg('Vui lòng nhập mã kích hoạt (ví dụ: KHMER-PRO-XXXX-XXXX hoặc KHMER-LIFE-XXXX-XXXX).');
      return;
    }

    setIsSubmittingKey(true);
    try {
      const res = await redeemLicenseKey(cleaned, profile);
      if (!res.ok || !res.updatedProfile) {
        setKeyErrorMsg(res.error || 'Không thể kích hoạt mã bản quyền.');
        return;
      }
      const msg = res.message || 'Kích hoạt gói bản quyền thành công!';
      setKeySuccessMsg(msg);
      setCodeInput('');
      onActivated(res.updatedProfile, msg);
    } catch (err) {
      setKeyErrorMsg(
        err instanceof Error ? err.message : 'Lỗi kết nối khi kích hoạt mã bản quyền.'
      );
    } finally {
      setIsSubmittingKey(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="license-modal-title"
      data-testid="license-activation-modal"
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-slate-950/75 backdrop-blur-xs"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-3xl max-h-[90vh] rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-white/10 shadow-2xl flex flex-col overflow-hidden">
        {/* Sticky Header */}
        <div className="px-5 py-3.5 border-b border-slate-200 dark:border-white/10 flex items-center justify-between gap-3 shrink-0 bg-slate-50/70 dark:bg-slate-950/60">
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="w-8 h-8 rounded-xl bg-amber-500/15 text-amber-700 dark:text-amber-400 flex items-center justify-center shrink-0">
              <Crown className="w-4 h-4" aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <h2
                id="license-modal-title"
                className="text-sm sm:text-base font-bold text-slate-900 dark:text-slate-50 truncate"
              >
                Nâng cấp Gói / Gia hạn bản quyền
              </h2>
              <p
                data-testid="license-modal-plan-status"
                className="text-xs text-slate-500 dark:text-slate-400 truncate"
              >
                {access.planDisplayLabel}
                {access.isLifetime
                  ? ' · Thời hạn: Vĩnh viễn'
                  : !access.isAdmin && access.expiresAtFormatted
                    ? ` · HSD: ${access.expiresAtFormatted}`
                    : ''}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Đóng cửa sổ nâng cấp gói"
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors shrink-0"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        {/* 2-Tab Navigation Bar */}
        <div
          role="tablist"
          aria-label="Phương thức nâng cấp gói"
          className="px-5 pt-2 border-b border-slate-200 dark:border-white/10 flex items-center gap-2 shrink-0 bg-white dark:bg-slate-900"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'vietqr'}
            data-testid="checkout-tab-vietqr"
            onClick={() => setActiveTab('vietqr')}
            className={`inline-flex items-center gap-2 px-3.5 py-2.5 text-xs font-semibold border-b-2 transition-colors whitespace-nowrap ${
              activeTab === 'vietqr'
                ? 'border-cyan-600 dark:border-cyan-400 text-cyan-700 dark:text-cyan-300'
                : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
            }`}
          >
            <QrCode className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span>Thanh toán tự động VietQR</span>
            <span className="hidden sm:inline text-[10px] font-medium text-emerald-700 dark:text-emerald-400">
              · Kích hoạt 5 giây
            </span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'license'}
            data-testid="checkout-tab-license"
            onClick={() => setActiveTab('license')}
            className={`inline-flex items-center gap-2 px-3.5 py-2.5 text-xs font-semibold border-b-2 transition-colors whitespace-nowrap ${
              activeTab === 'license'
                ? 'border-cyan-600 dark:border-cyan-400 text-cyan-700 dark:text-cyan-300'
                : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
            }`}
          >
            <KeyRound className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span>Nhập Mã kích hoạt (License Key)</span>
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 min-h-0 overflow-y-auto studio-scroll p-4 sm:p-5 space-y-5">
          {/* ================= TAB 1: VIETQR AUTOMATED CHECKOUT ================= */}
          {activeTab === 'vietqr' ? (
            <div className="space-y-4" data-testid="checkout-panel-vietqr">
              {isLoadingCheckout && plans.length === 0 ? (
                <div className="py-12 flex items-center justify-center gap-2 text-xs text-slate-500">
                  <Loader2 className="w-4 h-4 animate-spin text-cyan-600" aria-hidden="true" />
                  <span>Đang tải bảng giá &amp; cấu hình VietQR...</span>
                </div>
              ) : paidOrder ? (
                /* ---- STEP 3: PAID CELEBRATION ---- */
                <div
                  data-testid="vietqr-paid-celebration"
                  className="rounded-2xl border border-emerald-500/35 bg-emerald-50/70 dark:bg-emerald-500/10 p-6 text-center space-y-4"
                >
                  <div className="w-12 h-12 rounded-2xl bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 mx-auto flex items-center justify-center">
                    <CheckCircle2 className="w-7 h-7" aria-hidden="true" />
                  </div>
                  <div className="space-y-1">
                    <h3 className="text-base font-bold text-slate-900 dark:text-slate-50">
                      Thanh toán thành công!
                    </h3>
                    <p className="text-xs text-slate-700 dark:text-slate-300 max-w-md mx-auto">
                      {paidMessage ||
                        `Tài khoản ${profile.email} đã được kích hoạt gói ${paidOrder.planName}.`}
                    </p>
                  </div>

                  <div className="max-w-sm mx-auto rounded-xl border border-emerald-500/25 bg-white dark:bg-slate-950/70 p-3.5 text-xs space-y-1.5 text-left">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-500 dark:text-slate-400">Mã đơn hàng:</span>
                      <span className="font-mono font-bold text-slate-900 dark:text-slate-100">
                        {paidOrder.orderCode}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-500 dark:text-slate-400">Gói đã kích hoạt:</span>
                      <span className="font-semibold text-slate-900 dark:text-slate-100">
                        {paidOrder.planName} ({formatDurationLabel(paidOrder.durationDays)})
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-500 dark:text-slate-400">Số tiền:</span>
                      <span className="font-mono tabular-nums font-bold text-emerald-700 dark:text-emerald-400">
                        {formatVnd(paidOrder.amountVnd)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-500 dark:text-slate-400">Trạng thái tài khoản:</span>
                      <span className="font-bold text-amber-700 dark:text-amber-300">
                        {access.planDisplayLabel}
                      </span>
                    </div>
                  </div>

                  <button
                    type="button"
                    data-testid="payment-success-continue-button"
                    onClick={onClose}
                    className="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-semibold transition-colors"
                  >
                    <Sparkles className="w-4 h-4" aria-hidden="true" />
                    <span>Bắt đầu sử dụng ngay</span>
                  </button>
                </div>
              ) : activeOrder ? (
                /* ---- STEP 2: VIETQR SCAN SCREEN ---- */
                <div className="space-y-4" data-testid="vietqr-scan-screen">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setActiveOrder(null);
                        setQrErrorMsg(null);
                      }}
                      className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-slate-50 transition-colors"
                    >
                      <ArrowLeft className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>Chọn gói khác</span>
                    </button>

                    <div
                      data-testid="vietqr-countdown"
                      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-xs font-mono tabular-nums font-semibold ${
                        isActiveOrderExpired
                          ? 'bg-red-500/10 border-red-500/30 text-red-700 dark:text-red-300'
                          : activeOrderRemainingMs < 120_000
                            ? 'bg-amber-500/15 border-amber-500/35 text-amber-800 dark:text-amber-300'
                            : 'bg-slate-100 dark:bg-slate-800 border-slate-200 dark:border-white/10 text-slate-800 dark:text-slate-100'
                      }`}
                    >
                      <Clock className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                      <span>
                        {isActiveOrderExpired
                          ? 'Đơn đã hết hạn'
                          : `Hết hạn sau ${formatCountdownMMSS(activeOrderRemainingMs)}`}
                      </span>
                    </div>
                  </div>

                  {qrErrorMsg ? (
                    <div
                      role="alert"
                      className="flex items-start gap-2 rounded-xl bg-red-500/10 border border-red-500/30 px-3 py-2.5 text-xs text-red-700 dark:text-red-300"
                    >
                      <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
                      <span>{qrErrorMsg}</span>
                    </div>
                  ) : null}

                  <div className="grid grid-cols-1 md:grid-cols-12 gap-4 items-start">
                    {/* Left: Dynamic VietQR Image */}
                    <div className="md:col-span-5 rounded-2xl border border-slate-200 dark:border-white/10 bg-slate-50/70 dark:bg-slate-950/60 p-4 flex flex-col items-center text-center space-y-3">
                      <div className="text-xs font-bold text-slate-900 dark:text-slate-100">
                        {activeOrder.planName} ·{' '}
                        <span className="font-mono tabular-nums text-cyan-700 dark:text-cyan-400">
                          {formatVnd(activeOrder.amountVnd)}
                        </span>
                      </div>

                      <div className="w-full max-w-[230px] aspect-square rounded-xl bg-white p-2.5 border border-slate-200 flex items-center justify-center overflow-hidden">
                        {activeQrUrl && !qrImgFailed ? (
                          <img
                            src={activeQrUrl}
                            alt={`Mã QR thanh toán VietQR cho đơn ${activeOrder.orderCode}`}
                            data-testid="vietqr-image"
                            referrerPolicy="no-referrer"
                            onError={() => setQrImgFailed(true)}
                            className="w-full h-full object-contain"
                          />
                        ) : (
                          <div className="p-3 text-center space-y-2 text-slate-600">
                            <QrCode className="w-10 h-10 mx-auto text-slate-400" aria-hidden="true" />
                            <p className="text-[11px] leading-snug">
                              Không tải được ảnh QR tự động. Vui lòng chuyển khoản thủ công theo thông tin bên cạnh.
                            </p>
                          </div>
                        )}
                      </div>

                      <div className="flex items-center justify-center gap-1.5 text-[11px] font-medium text-cyan-700 dark:text-cyan-300">
                        <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" aria-hidden="true" />
                        <span>Đang chờ hệ thống xác nhận giao dịch...</span>
                      </div>
                    </div>

                    {/* Right: Transfer Information Table + 1-Tap Copy */}
                    <div className="md:col-span-7 space-y-3">
                      <div className="rounded-2xl border border-slate-200 dark:border-white/10 bg-white dark:bg-slate-950/50 divide-y divide-slate-200/80 dark:divide-white/10 text-xs">
                        {[
                          {
                            key: 'bank',
                            label: 'Ngân hàng',
                            value: paymentSettings ? getVietQrBankLabel(paymentSettings.bankCode) : '—',
                            copyValue: paymentSettings ? getVietQrBankLabel(paymentSettings.bankCode) : '',
                            highlight: false,
                          },
                          {
                            key: 'accountNumber',
                            label: 'Số tài khoản',
                            value: paymentSettings?.accountNumber || '—',
                            copyValue: paymentSettings?.accountNumber || '',
                            mono: true,
                          },
                          {
                            key: 'accountName',
                            label: 'Chủ tài khoản',
                            value: paymentSettings?.accountName || '—',
                            copyValue: paymentSettings?.accountName || '',
                          },
                          {
                            key: 'amount',
                            label: 'Số tiền chính xác',
                            value: formatVnd(activeOrder.amountVnd),
                            copyValue: String(activeOrder.amountVnd),
                            mono: true,
                            emphasis: 'text-emerald-700 dark:text-emerald-400 font-bold',
                          },
                          {
                            key: 'orderCode',
                            label: 'Nội dung chuyển khoản',
                            value: activeOrder.orderCode,
                            copyValue: activeOrder.orderCode,
                            mono: true,
                            highlight: true,
                            testId: 'vietqr-order-code',
                          },
                        ].map((row) => (
                          <div
                            key={row.key}
                            className={`px-3.5 py-2.5 flex items-center justify-between gap-2 ${
                              row.highlight ? 'bg-amber-50/70 dark:bg-amber-500/10' : ''
                            }`}
                          >
                            <div className="min-w-0">
                              <span className="block text-[11px] text-slate-500 dark:text-slate-400">
                                {row.label}
                              </span>
                              <span
                                data-testid={row.testId}
                                className={`block truncate mt-0.5 ${
                                  row.mono ? 'font-mono tabular-nums tracking-wide' : ''
                                } ${
                                  row.highlight
                                    ? 'text-sm font-extrabold text-amber-800 dark:text-amber-300'
                                    : row.emphasis || 'font-semibold text-slate-900 dark:text-slate-100'
                                }`}
                              >
                                {row.value}
                              </span>
                            </div>

                            {row.copyValue ? (
                              <button
                                type="button"
                                data-testid={`copy-vietqr-${row.key}`}
                                onClick={() => void handleCopyText(row.key, row.copyValue)}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-[11px] font-semibold text-slate-700 dark:text-slate-200 transition-colors shrink-0 whitespace-nowrap"
                              >
                                {copiedField === row.key ? (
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
                            ) : null}
                          </div>
                        ))}
                      </div>

                      <div className="rounded-xl border border-amber-500/30 bg-amber-50/70 dark:bg-amber-500/10 px-3.5 py-2.5 text-[11px] text-amber-900 dark:text-amber-200 leading-relaxed">
                        <strong>Lưu ý quan trọng:</strong> Giữ nguyên chính xác nội dung chuyển khoản{' '}
                        <span className="font-mono font-bold">{activeOrder.orderCode}</span> để hệ thống tự động kích hoạt sau 3–5 giây.
                      </div>

                      {isActiveOrderExpired ? (
                        <button
                          type="button"
                          onClick={() => {
                            setActiveOrder(null);
                            setQrErrorMsg(null);
                          }}
                          className="w-full py-2.5 px-4 rounded-xl bg-gradient-to-r from-[#06B6D4] to-[#22D3EE] hover:from-cyan-500 hover:to-cyan-300 text-slate-950 text-xs font-extrabold transition-all"
                        >
                          Tạo mã QR mới
                        </button>
                      ) : null}

                      {/* Local Demo Mode ONLY: 1-Click Payment Simulation Button */}
                      {profile.authMode === 'local' ? (
                        <button
                          type="button"
                          disabled={isSimulatingPay}
                          data-testid="simulate-local-payment-button"
                          onClick={() => void handleSimulateLocalPayment()}
                          className="w-full py-2.5 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold inline-flex items-center justify-center gap-2 transition-colors disabled:opacity-60"
                        >
                          {isSimulatingPay ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                          ) : (
                            <Zap className="w-3.5 h-3.5" aria-hidden="true" />
                          )}
                          <span>Giả lập đã chuyển khoản thành công (Test Demo)</span>
                        </button>
                      ) : null}
                    </div>
                  </div>
                </div>
              ) : (
                /* ---- STEP 1: 5-PLAN SELECTION GRID ---- */
                <div className="space-y-4" data-testid="vietqr-plan-selection">
                  {!isVietQrConfigured ? (
                    <div
                      data-testid="vietqr-unconfigured-warning"
                      className="rounded-xl border border-amber-500/35 bg-amber-50/80 dark:bg-amber-500/10 p-3.5 text-xs text-amber-900 dark:text-amber-200 space-y-2"
                    >
                      <div className="flex items-start gap-2">
                        <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" aria-hidden="true" />
                        <div className="space-y-1">
                          <div className="font-bold">
                            Admin chưa cấu hình thông tin ngân hàng VietQR
                          </div>
                          <p className="leading-relaxed">
                            Quản trị viên hãy vào <strong>Quản trị (Admin) → Thanh toán VietQR</strong> để nhập Ngân hàng &amp; Số tài khoản nhận tiền, hoặc liên hệ trực tiếp hỗ trợ:
                          </p>
                          <div className="flex flex-wrap items-center gap-2 pt-0.5">
                            <span>
                              Tác giả: <strong>{AUTHOR_SUPPORT_NAME}</strong>
                            </span>
                            <a
                              href={AUTHOR_SUPPORT_ZALO_URL}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 bg-[#0068FF] hover:bg-[#0057D9] text-white font-semibold transition-colors"
                            >
                              <span>Zalo hỗ trợ</span>
                              <ArrowUpRight className="w-3 h-3" aria-hidden="true" />
                            </a>
                            <a
                              href={AUTHOR_SUPPORT_TELEGRAM_URL}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 bg-[#0EA5E9] hover:bg-[#0284C7] text-white font-semibold transition-colors"
                            >
                              <Send className="w-3 h-3" aria-hidden="true" />
                              <span>Telegram hỗ trợ</span>
                              <ArrowUpRight className="w-3 h-3" aria-hidden="true" />
                            </a>
                          </div>
                        </div>
                      </div>
                    </div>
                  ) : null}

                  {/* 4 Recurring Plans Grid */}
                  <div className="grid grid-cols-2 md:grid-cols-4 gap-2.5">
                    {recurringPlans.map((plan) => {
                      const isSelected = selectedPlan?.id === plan.id;
                      const months = Math.max(1, Math.round(plan.durationDays / 30));
                      const perMonth = Math.round(plan.priceVnd / months);
                      return (
                        <button
                          key={plan.id}
                          type="button"
                          data-testid={`plan-card-${plan.id}`}
                          onClick={() => {
                            setSelectedPlanId(plan.id);
                            setQrErrorMsg(null);
                          }}
                          className={`relative text-left rounded-xl border p-3.5 flex flex-col justify-between gap-2 transition-all ${
                            isSelected
                              ? 'border-cyan-600 dark:border-cyan-400 bg-cyan-50/75 dark:bg-cyan-500/12 ring-1 ring-cyan-500/40'
                              : 'border-slate-200 dark:border-white/10 bg-slate-50/60 dark:bg-slate-950/50 hover:border-slate-300 dark:hover:border-white/25'
                          }`}
                        >
                          <div className="space-y-1">
                            <div className="flex items-center justify-between gap-1.5">
                              <span className="text-xs font-bold text-slate-900 dark:text-slate-100">
                                {plan.name}
                              </span>
                              <span
                                className={`w-4 h-4 rounded-full border flex items-center justify-center shrink-0 ${
                                  isSelected
                                    ? 'border-cyan-600 bg-cyan-600 text-white'
                                    : 'border-slate-300 dark:border-slate-600'
                                }`}
                              >
                                {isSelected ? <Check className="w-2.5 h-2.5" aria-hidden="true" /> : null}
                              </span>
                            </div>

                            <div className="min-h-[16px]">
                              {plan.badge ? (
                                <span
                                  className={`text-[10px] font-bold ${
                                    plan.id === 'pro_180'
                                      ? 'text-cyan-700 dark:text-cyan-300'
                                      : 'text-emerald-700 dark:text-emerald-400'
                                  }`}
                                >
                                  {plan.badge}
                                </span>
                              ) : (
                                <span className="text-[10px] text-slate-500 dark:text-slate-400">
                                  Trải nghiệm linh hoạt
                                </span>
                              )}
                            </div>
                          </div>

                          <div className="pt-1 border-t border-slate-200/70 dark:border-white/10">
                            <div className="text-base font-extrabold font-mono tabular-nums text-slate-900 dark:text-slate-50">
                              {formatVnd(plan.priceVnd)}
                            </div>
                            <div className="text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                              {plan.durationDays} ngày
                            </div>
                            <div className="text-[10px] font-mono tabular-nums text-slate-400 dark:text-slate-500">
                              ~{formatVnd(perMonth)}/tháng
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>

                  {/* Full-width Highlighted Lifetime Plan Card */}
                  {lifetimePlan ? (
                    <button
                      type="button"
                      data-testid={`plan-card-${lifetimePlan.id}`}
                      onClick={() => {
                        setSelectedPlanId(lifetimePlan.id);
                        setQrErrorMsg(null);
                      }}
                      className={`w-full text-left rounded-2xl border-2 p-4 transition-all flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                        selectedPlan?.id === lifetimePlan.id
                          ? 'border-amber-500 bg-gradient-to-r from-amber-500/15 via-amber-400/10 to-orange-500/15 ring-1 ring-amber-500/40'
                          : 'border-amber-500/55 bg-gradient-to-r from-amber-500/8 via-amber-400/5 to-orange-500/8 hover:border-amber-500'
                      }`}
                    >
                      <div className="flex items-start gap-3 min-w-0">
                        <span className="w-9 h-9 rounded-xl bg-amber-500 text-slate-950 flex items-center justify-center shrink-0 mt-0.5">
                          <Crown className="w-5 h-5" aria-hidden="true" />
                        </span>
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-extrabold text-slate-900 dark:text-slate-50">
                              {lifetimePlan.name}
                            </span>
                            {lifetimePlan.badge ? (
                              <span className="text-[11px] font-bold text-amber-800 dark:text-amber-300">
                                · {lifetimePlan.badge} · Dùng trọn đời
                              </span>
                            ) : null}
                          </div>
                          <p className="text-xs text-slate-700 dark:text-slate-300 leading-relaxed">
                            {lifetimePlan.description}
                          </p>
                        </div>
                      </div>

                      <div className="flex sm:flex-col items-center sm:items-end justify-between gap-1 shrink-0 pl-12 sm:pl-0">
                        <div className="text-lg font-extrabold font-mono tabular-nums text-amber-800 dark:text-amber-300">
                          {formatVnd(lifetimePlan.priceVnd)}
                        </div>
                        <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                          <span>Thời hạn: Vĩnh viễn</span>
                          <span
                            className={`w-4 h-4 rounded-full border flex items-center justify-center ${
                              selectedPlan?.id === lifetimePlan.id
                                ? 'border-amber-600 bg-amber-500 text-slate-950'
                                : 'border-amber-500/60'
                            }`}
                          >
                            {selectedPlan?.id === lifetimePlan.id ? (
                              <Check className="w-2.5 h-2.5" aria-hidden="true" />
                            ) : null}
                          </span>
                        </div>
                      </div>
                    </button>
                  ) : null}

                  {/* Selected Plan Benefit Summary */}
                  {selectedPlan ? (
                    <div className="rounded-xl border border-slate-200 dark:border-white/10 bg-slate-50/70 dark:bg-slate-950/60 px-3.5 py-2.5 text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                      <strong className="text-slate-900 dark:text-slate-100">
                        Quyền lợi {selectedPlan.name}:
                      </strong>{' '}
                      {selectedPlan.description ||
                        'Mở khóa toàn bộ tính năng, không giới hạn thời lượng video, xuất MP4 & đồng bộ API Key.'}
                    </div>
                  ) : null}

                  {qrErrorMsg ? (
                    <div
                      role="alert"
                      data-testid="vietqr-error-alert"
                      className="flex items-start gap-2 rounded-xl bg-red-500/10 border border-red-500/30 px-3 py-2.5 text-xs text-red-700 dark:text-red-300"
                    >
                      <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
                      <span>{qrErrorMsg}</span>
                    </div>
                  ) : null}

                  <button
                    type="button"
                    disabled={isCreatingOrder || !selectedPlan || !isVietQrConfigured}
                    data-testid="create-vietqr-order-button"
                    onClick={() => void handleCreateOrder()}
                    className="w-full py-3 px-4 rounded-xl bg-gradient-to-r from-[#06B6D4] to-[#22D3EE] hover:from-cyan-500 hover:to-cyan-300 text-slate-950 text-sm font-extrabold inline-flex items-center justify-center gap-2 shadow-md shadow-cyan-500/20 transition-all disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {isCreatingOrder ? (
                      <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                    ) : (
                      <QrCode className="w-4 h-4" aria-hidden="true" />
                    )}
                    <span>
                      {selectedPlan
                        ? `Tạo mã QR thanh toán — ${formatVnd(selectedPlan.priceVnd)}`
                        : 'Tạo mã QR thanh toán'}
                    </span>
                  </button>
                </div>
              )}
            </div>
          ) : null}

          {/* ================= TAB 2: LICENSE KEY REDEMPTION ================= */}
          {activeTab === 'license' ? (
            <div className="space-y-5" data-testid="checkout-panel-license">
              {/* Plan Limits Matrix */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                <div className="rounded-xl border border-slate-200 dark:border-white/10 bg-slate-50/80 dark:bg-slate-950/60 p-3.5 space-y-1.5">
                  <div className="font-bold text-slate-800 dark:text-slate-100">
                    Gói Dùng thử (3 ngày)
                  </div>
                  <p className="text-slate-600 dark:text-slate-400 leading-relaxed">
                    Dùng thử miễn phí 3 ngày — mở khóa 100% tính năng Pro (không giới hạn thời lượng video, xuất MP4, tách lời thoại gốc, lưu tự động). Sau 3 ngày cần nâng cấp gói để tiếp tục sử dụng.
                  </p>
                </div>
                <div className="rounded-xl border border-cyan-500/35 bg-cyan-50/70 dark:bg-cyan-500/10 p-3.5 space-y-1.5">
                  <div className="font-bold text-cyan-900 dark:text-cyan-200">
                    Gói Pro, Key Vĩnh Viễn &amp; Agency
                  </div>
                  <p className="text-cyan-900/85 dark:text-cyan-200/85 leading-relaxed">
                    Không giới hạn thời lượng video · Mở khóa ghép xuất <strong>.MP4</strong>, tự động lưu thư mục &amp; đồng bộ không giới hạn API Key.
                  </p>
                </div>
              </div>

              {/* License Key Form */}
              <form onSubmit={handleRedeemKeySubmit} className="space-y-3" noValidate>
                <div>
                  <label
                    htmlFor="license-code-input"
                    className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Nhập mã kích hoạt (License Key)
                  </label>
                  <div className="relative">
                    <KeyRound
                      className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2"
                      aria-hidden="true"
                    />
                    <input
                      id="license-code-input"
                      data-testid="license-code-input"
                      type="text"
                      value={codeInput}
                      onChange={(e) => {
                        const cleaned = normalizeLicenseCode(e.target.value);
                        setCodeInput(cleaned);
                        if (keyErrorMsg) setKeyErrorMsg(null);
                      }}
                      placeholder="KHMER-PRO-XXXX-XXXX hoặc KHMER-LIFE-XXXX-XXXX"
                      autoComplete="off"
                      spellCheck={false}
                      className="w-full rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-white/15 pl-9 pr-3 py-2.5 text-sm font-mono tracking-wider uppercase text-slate-900 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:border-cyan-500"
                    />
                  </div>
                  <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                    Tự động viết hoa và loại bỏ khoảng trắng thừa. Hỗ trợ{' '}
                    <span className="font-mono">KHMER-PRO-...</span>,{' '}
                    <span className="font-mono">KHMER-LIFE-...</span> và{' '}
                    <span className="font-mono">KHMER-AGENCY-...</span>.
                  </p>
                </div>

                {keyErrorMsg ? (
                  <div
                    role="alert"
                    data-testid="license-error-alert"
                    className="flex items-start gap-2 rounded-xl bg-red-500/10 border border-red-500/30 px-3 py-2.5 text-xs text-red-700 dark:text-red-300"
                  >
                    <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
                    <span>{keyErrorMsg}</span>
                  </div>
                ) : null}

                {keySuccessMsg ? (
                  <div
                    role="status"
                    data-testid="license-success-alert"
                    className="flex items-start gap-2 rounded-xl bg-emerald-500/10 border border-emerald-500/30 px-3 py-2.5 text-xs text-emerald-700 dark:text-emerald-300"
                  >
                    <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
                    <span>{keySuccessMsg}</span>
                  </div>
                ) : null}

                <button
                  type="submit"
                  disabled={isSubmittingKey}
                  data-testid="license-redeem-submit"
                  className="w-full py-2.5 px-4 rounded-xl bg-gradient-to-r from-[#06B6D4] to-[#22D3EE] hover:from-cyan-500 hover:to-cyan-300 text-slate-950 text-sm font-extrabold inline-flex items-center justify-center gap-2 shadow-md shadow-cyan-500/20 transition-all disabled:opacity-60"
                >
                  {isSubmittingKey ? (
                    <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <Crown className="w-4 h-4" aria-hidden="true" />
                  )}
                  <span>Kích hoạt ngay</span>
                </button>
              </form>

              {/* Support Contact Box */}
              <div className="pt-4 border-t border-slate-200 dark:border-white/10 space-y-3">
                <div className="flex items-center gap-2 text-xs font-bold text-slate-800 dark:text-slate-100">
                  <MessageCircle className="w-4 h-4 text-cyan-600 dark:text-cyan-400 shrink-0" aria-hidden="true" />
                  <span>Liên hệ mua mã / Hỗ trợ trực tiếp</span>
                </div>

                <div className="rounded-xl border border-slate-200 dark:border-white/10 bg-slate-50/80 dark:bg-slate-950/60 p-3.5 space-y-2.5 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="text-slate-700 dark:text-slate-300">
                      Tác giả &amp; Hỗ trợ:{' '}
                      <strong className="text-slate-900 dark:text-slate-50">
                        {AUTHOR_SUPPORT_NAME}
                      </strong>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <a
                        href={AUTHOR_SUPPORT_ZALO_URL}
                        target="_blank"
                        rel="noopener noreferrer"
                        data-testid="license-zalo-support-link"
                        className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold bg-[#0068FF] hover:bg-[#0057D9] text-white shadow-sm shadow-blue-500/25 transition-colors"
                      >
                        <span className="w-4 h-4 rounded-full bg-white text-[#0068FF] text-[7px] tracking-tighter font-extrabold inline-flex items-center justify-center shrink-0 leading-none">
                          Zalo
                        </span>
                        <span>Zalo hỗ trợ</span>
                        <ArrowUpRight className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                      </a>

                      <a
                        href={AUTHOR_SUPPORT_TELEGRAM_URL}
                        target="_blank"
                        rel="noopener noreferrer"
                        data-testid="license-telegram-support-link"
                        className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold bg-[#0EA5E9] hover:bg-[#0284C7] text-white shadow-sm shadow-sky-500/25 transition-colors"
                      >
                        <Send className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                        <span>Telegram hỗ trợ</span>
                        <ArrowUpRight className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                      </a>
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-200/80 dark:border-white/10">
                    <div className="min-w-0">
                      <span className="block text-[11px] text-slate-500 dark:text-slate-400">
                        Email tài khoản của bạn:
                      </span>
                      <span
                        data-testid="license-modal-user-email"
                        className="block font-mono text-xs font-semibold text-slate-900 dark:text-slate-100 truncate mt-0.5"
                      >
                        {profile.email}
                      </span>
                    </div>
                    <button
                      type="button"
                      data-testid="license-copy-email-button"
                      onClick={() => void handleCopyEmail()}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 border border-slate-200 dark:border-white/10 text-xs font-semibold text-slate-700 dark:text-slate-200 transition-colors shrink-0 whitespace-nowrap"
                    >
                      {copiedEmail ? (
                        <>
                          <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                          <span>Đã sao chép</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                          <span>Sao chép Email</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          ) : null}

          {/* ================= COLLAPSIBLE PERSONAL ORDER HISTORY ================= */}
          <div className="pt-3 border-t border-slate-200 dark:border-white/10">
            <button
              type="button"
              data-testid="personal-order-history-toggle"
              aria-expanded={historyExpanded}
              onClick={() => setHistoryExpanded((v) => !v)}
              className="w-full flex items-center justify-between gap-2 py-1 text-xs font-semibold text-slate-700 dark:text-slate-300 hover:text-slate-900 dark:hover:text-slate-100 transition-colors"
            >
              <span className="inline-flex items-center gap-2">
                <History className="w-3.5 h-3.5 text-slate-400" aria-hidden="true" />
                <span>Lịch sử giao dịch VietQR của bạn ({userOrders.length})</span>
              </span>
              {historyExpanded ? (
                <ChevronUp className="w-4 h-4 text-slate-400" aria-hidden="true" />
              ) : (
                <ChevronDown className="w-4 h-4 text-slate-400" aria-hidden="true" />
              )}
            </button>

            {historyExpanded ? (
              <div
                data-testid="personal-order-history-table"
                className="mt-2.5 rounded-xl border border-slate-200 dark:border-white/10 overflow-x-auto"
              >
                {userOrders.length === 0 ? (
                  <p className="p-4 text-center text-xs text-slate-500 dark:text-slate-400">
                    Bạn chưa có giao dịch VietQR nào. Chọn gói phía trên để tạo mã QR thanh toán tự động.
                  </p>
                ) : (
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="bg-slate-50 dark:bg-slate-950/70 border-b border-slate-200 dark:border-white/10 text-slate-500 dark:text-slate-400">
                        <th className="py-2 px-3 font-semibold">Mã đơn</th>
                        <th className="py-2 px-3 font-semibold">Gói cước</th>
                        <th className="py-2 px-3 font-semibold text-right">Số tiền</th>
                        <th className="py-2 px-3 font-semibold">Trạng thái</th>
                        <th className="py-2 px-3 font-semibold text-right">Thời gian</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200/70 dark:divide-white/5">
                      {userOrders.map((order) => {
                        const effStatus = getEffectiveOrderStatus(order, nowMs);
                        return (
                          <tr
                            key={order.id}
                            className="hover:bg-slate-50/70 dark:hover:bg-slate-800/35"
                          >
                            <td className="py-2 px-3 font-mono font-semibold text-slate-900 dark:text-slate-100 whitespace-nowrap">
                              {order.orderCode}
                            </td>
                            <td className="py-2 px-3 text-slate-700 dark:text-slate-200 whitespace-nowrap">
                              {order.planName}
                            </td>
                            <td className="py-2 px-3 font-mono tabular-nums text-right font-semibold text-slate-900 dark:text-slate-100 whitespace-nowrap">
                              {formatVnd(order.amountVnd)}
                            </td>
                            <td className="py-2 px-3 whitespace-nowrap">
                              {effStatus === 'paid' ? (
                                <span className="font-semibold text-emerald-700 dark:text-emerald-400">
                                  Đã thanh toán
                                </span>
                              ) : effStatus === 'pending' ? (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setActiveTab('vietqr');
                                    setPaidOrder(null);
                                    setActiveOrder(order);
                                    setQrImgFailed(false);
                                  }}
                                  className="font-semibold text-amber-700 dark:text-amber-300 underline hover:no-underline"
                                >
                                  Chờ thanh toán
                                </button>
                              ) : (
                                <span className="font-medium text-slate-500 dark:text-slate-400">
                                  Hết hạn
                                </span>
                              )}
                            </td>
                            <td className="py-2 px-3 font-mono tabular-nums text-right text-[11px] text-slate-500 dark:text-slate-400 whitespace-nowrap">
                              {formatDateTimeVN(order.paidAt || order.createdAt)}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
};
