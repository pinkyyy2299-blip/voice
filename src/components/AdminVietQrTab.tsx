import React, { useEffect, useMemo, useState } from 'react';
import {
  Building2,
  Check,
  CheckCircle2,
  CreditCard,
  Loader2,
  QrCode,
  Search,
  Tag,
} from 'lucide-react';
import type {
  PaymentOrderRecord,
  PaymentOrderStatus,
  PaymentSettings,
  PricingPlanRecord,
  UserProfile,
  VietQrBankCode,
} from '../types';
import {
  buildVietQrImageUrl,
  computeRevenueSummary,
  formatDateTimeVN,
  formatDurationLabel,
  formatVnd,
  getEffectiveOrderStatus,
  LIFETIME_DURATION_DAYS,
  normalizeBankAccountName,
  sanitizeBankAccountNumber,
  VIETQR_BANKS,
} from '../utils/commercialPlan';
import {
  adminApprovePaymentOrder,
  savePaymentSettings,
  savePricingPlans,
} from '../services/paymentService';

type OrderFilterId = 'all' | PaymentOrderStatus;

interface AdminVietQrTabProps {
  adminUser: UserProfile;
  paymentSettings: PaymentSettings;
  pricingPlans: PricingPlanRecord[];
  orders: PaymentOrderRecord[];
  onSettingsSaved: (next: PaymentSettings) => void;
  onPlansSaved: (next: PricingPlanRecord[]) => void;
  onOrderApproved: (order: PaymentOrderRecord, updatedProfile?: UserProfile) => void;
  onNotify: (
    tone: 'success' | 'error' | 'info' | 'warning',
    title: string,
    description?: string
  ) => void;
}

const ORDER_FILTER_OPTIONS: Array<{ id: OrderFilterId; label: string }> = [
  { id: 'all', label: 'Tất cả' },
  { id: 'pending', label: 'Chờ thanh toán' },
  { id: 'paid', label: 'Đã thanh toán' },
  { id: 'expired', label: 'Hết hạn' },
];

export const AdminVietQrTab: React.FC<AdminVietQrTabProps> = ({
  adminUser,
  paymentSettings,
  pricingPlans,
  orders,
  onSettingsSaved,
  onPlansSaved,
  onOrderApproved,
  onNotify,
}) => {
  // Bank settings form state
  const [bankCode, setBankCode] = useState<VietQrBankCode>(paymentSettings.bankCode);
  const [accountNumber, setAccountNumber] = useState(paymentSettings.accountNumber);
  const [accountName, setAccountName] = useState(paymentSettings.accountName);
  const [isEnabled, setIsEnabled] = useState(paymentSettings.isEnabled);
  const [isSavingBank, setIsSavingBank] = useState(false);
  const [sampleQrFailed, setSampleQrFailed] = useState(false);

  // Editable 5-plan table state
  const [draftPlans, setDraftPlans] = useState<PricingPlanRecord[]>(pricingPlans);
  const [isSavingPlans, setIsSavingPlans] = useState(false);

  // Orders search & filter
  const [orderQuery, setOrderQuery] = useState('');
  const [orderFilter, setOrderFilter] = useState<OrderFilterId>('all');
  const [approvingOrderId, setApprovingOrderId] = useState<string | null>(null);

  const [debouncedPreviewInput, setDebouncedPreviewInput] = useState(() => ({
    bankCode: paymentSettings.bankCode,
    accountNumber: paymentSettings.accountNumber,
    accountName: paymentSettings.accountName,
  }));

  useEffect(() => {
    setBankCode(paymentSettings.bankCode);
    setAccountNumber(paymentSettings.accountNumber);
    setAccountName(paymentSettings.accountName);
    setIsEnabled(paymentSettings.isEnabled);
    setDebouncedPreviewInput({
      bankCode: paymentSettings.bankCode,
      accountNumber: paymentSettings.accountNumber,
      accountName: paymentSettings.accountName,
    });
    setSampleQrFailed(false);
  }, [paymentSettings]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedPreviewInput({ bankCode, accountNumber, accountName });
    }, 350);
    return () => window.clearTimeout(timer);
  }, [bankCode, accountNumber, accountName]);

  useEffect(() => {
    setDraftPlans(pricingPlans);
  }, [pricingPlans]);

  const revenue = useMemo(() => computeRevenueSummary(orders), [orders]);

  const sampleQrUrl = useMemo(() => {
    const cleanAcc = sanitizeBankAccountNumber(debouncedPreviewInput.accountNumber);
    if (!cleanAcc) return null;
    return buildVietQrImageUrl({
      bankCode: debouncedPreviewInput.bankCode,
      accountNumber: cleanAcc,
      accountName: normalizeBankAccountName(
        debouncedPreviewInput.accountName || 'KHMER AI STUDIO'
      ),
      amountVnd: 59_000,
      orderCode: 'KVSDEMO234',
    });
  }, [debouncedPreviewInput]);

  useEffect(() => {
    setSampleQrFailed(false);
  }, [sampleQrUrl]);

  const filteredOrders = useMemo(() => {
    const q = orderQuery.trim().toLowerCase();
    const nowMs = Date.now();
    return orders.filter((order) => {
      const effStatus = getEffectiveOrderStatus(order, nowMs);
      if (orderFilter !== 'all' && effStatus !== orderFilter) return false;
      if (!q) return true;
      return (
        order.orderCode.toLowerCase().includes(q) ||
        order.userEmail.toLowerCase().includes(q) ||
        order.planName.toLowerCase().includes(q)
      );
    });
  }, [orders, orderFilter, orderQuery]);

  const handleSaveBankSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSavingBank(true);
    try {
      const normalizedName = normalizeBankAccountName(accountName);
      const cleanAcc = sanitizeBankAccountNumber(accountNumber);
      setAccountName(normalizedName);
      setAccountNumber(cleanAcc);
      setDebouncedPreviewInput({
        bankCode,
        accountNumber: cleanAcc,
        accountName: normalizedName,
      });

      const res = await savePaymentSettings(adminUser, {
        bankCode,
        accountNumber: cleanAcc,
        accountName: normalizedName,
        isEnabled,
      });
      if (!res.ok || !res.data) {
        onNotify('error', 'Lưu cấu hình VietQR thất bại', res.error);
        return;
      }
      setAccountName(res.data.accountName);
      setAccountNumber(res.data.accountNumber);
      onSettingsSaved(res.data);
      onNotify('success', res.message || 'Đã lưu cấu hình VietQR.');
    } catch (err) {
      onNotify(
        'error',
        'Lưu cấu hình VietQR thất bại',
        err instanceof Error ? err.message : 'Lỗi kết nối bất ngờ.'
      );
    } finally {
      setIsSavingBank(false);
    }
  };

  const handleDraftPlanChange = (
    planId: string,
    patch: Partial<Pick<PricingPlanRecord, 'priceVnd' | 'durationDays' | 'isActive'>>
  ) => {
    setDraftPlans((prev) =>
      prev.map((p) => (p.id === planId ? { ...p, ...patch } : p))
    );
  };

  const handleSavePlans = async () => {
    setIsSavingPlans(true);
    try {
      const res = await savePricingPlans(adminUser, draftPlans);
      if (!res.ok || !res.data) {
        onNotify('error', 'Lưu bảng giá thất bại', res.error);
        return;
      }
      onPlansSaved(res.data);
      onNotify('success', res.message || 'Đã cập nhật bảng giá 5 gói cước.');
    } catch (err) {
      onNotify(
        'error',
        'Lưu bảng giá thất bại',
        err instanceof Error ? err.message : 'Lỗi kết nối bất ngờ.'
      );
    } finally {
      setIsSavingPlans(false);
    }
  };

  const handleApproveOrder = async (order: PaymentOrderRecord) => {
    setApprovingOrderId(order.id);
    try {
      const res = await adminApprovePaymentOrder(adminUser, order.id);
      if (!res.ok || !res.data) {
        onNotify('error', 'Duyệt đơn hàng thất bại', res.error);
        return;
      }
      onOrderApproved(res.data.order, res.data.updatedProfile);
      onNotify(
        'success',
        res.message || `Đã duyệt tay đơn ${order.orderCode} thành công.`
      );
    } catch (err) {
      onNotify(
        'error',
        'Duyệt đơn hàng thất bại',
        err instanceof Error ? err.message : 'Lỗi kết nối bất ngờ.'
      );
    } finally {
      setApprovingOrderId(null);
    }
  };

  return (
    <div className="space-y-6" data-testid="admin-panel-payments">
      {/* 1. Revenue KPI Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3.5">
        <div className="rounded-xl border border-slate-200 dark:border-white/10 bg-slate-50/70 dark:bg-slate-950/60 p-4 space-y-1">
          <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
            Doanh thu tháng này
          </span>
          <div
            data-testid="admin-kpi-month-revenue"
            className="text-xl sm:text-2xl font-bold font-mono tabular-nums text-emerald-700 dark:text-emerald-400"
          >
            {formatVnd(revenue.monthRevenueVnd)}
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-white/10 bg-slate-50/70 dark:bg-slate-950/60 p-4 space-y-1">
          <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
            Tổng doanh thu toàn thời gian
          </span>
          <div
            data-testid="admin-kpi-total-revenue"
            className="text-xl sm:text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-50"
          >
            {formatVnd(revenue.totalRevenueVnd)}
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-white/10 bg-slate-50/70 dark:bg-slate-950/60 p-4 space-y-1">
          <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
            Đơn đã thanh toán
          </span>
          <div
            data-testid="admin-kpi-paid-orders"
            className="text-xl sm:text-2xl font-bold font-mono tabular-nums text-cyan-700 dark:text-cyan-400"
          >
            {revenue.paidOrdersCount}
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-white/10 bg-slate-50/70 dark:bg-slate-950/60 p-4 space-y-1">
          <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
            Đơn đang chờ xử lý
          </span>
          <div
            data-testid="admin-kpi-pending-orders"
            className="text-xl sm:text-2xl font-bold font-mono tabular-nums text-amber-700 dark:text-amber-400"
          >
            {revenue.pendingOrdersCount}
          </div>
        </div>
      </div>

      {/* 2. Bank Settings & Live VietQR Preview */}
      <form
        onSubmit={handleSaveBankSubmit}
        className="rounded-xl border border-slate-200 dark:border-white/10 bg-white dark:bg-slate-950/50 p-5 space-y-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Building2 className="w-4 h-4 text-cyan-600 dark:text-cyan-400 shrink-0" aria-hidden="true" />
            <div>
              <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                Cấu hình tài khoản nhận tiền VietQR
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Thông tin này dùng để tạo mã QR động cho khách hàng quét thanh toán tự động.
              </p>
            </div>
          </div>

          <label className="inline-flex items-center gap-2.5 cursor-pointer select-none text-xs font-semibold text-slate-800 dark:text-slate-100">
            <span>{isEnabled ? 'Cổng VietQR: Đang bật' : 'Cổng VietQR: Đang tắt'}</span>
            <button
              type="button"
              role="switch"
              aria-checked={isEnabled}
              data-testid="admin-vietqr-enabled-toggle"
              onClick={() => setIsEnabled((v) => !v)}
              className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors ${
                isEnabled
                  ? 'bg-emerald-600 border-emerald-600'
                  : 'bg-slate-300 dark:bg-slate-700 border-slate-300 dark:border-slate-600'
              }`}
            >
              <span
                aria-hidden="true"
                className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform ${
                  isEnabled ? 'translate-x-4' : 'translate-x-0.5'
                }`}
              />
            </button>
          </label>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          {/* Form Fields */}
          <div className="lg:col-span-8 space-y-3.5">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
              <div>
                <label
                  htmlFor="admin-bank-code"
                  className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1"
                >
                  Ngân hàng nhận tiền (VietQR)
                </label>
                <select
                  id="admin-bank-code"
                  data-testid="admin-bank-code"
                  value={bankCode}
                  onChange={(e) => setBankCode(e.target.value as VietQrBankCode)}
                  className="w-full rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-300 dark:border-white/10 px-3 py-2 text-xs font-semibold text-slate-900 dark:text-slate-100 focus:outline-none focus:border-cyan-500"
                >
                  {VIETQR_BANKS.map((bank) => (
                    <option key={bank.code} value={bank.code}>
                      {bank.label}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label
                  htmlFor="admin-bank-account-number"
                  className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1"
                >
                  Số tài khoản ngân hàng
                </label>
                <input
                  id="admin-bank-account-number"
                  data-testid="admin-bank-account-number"
                  type="text"
                  value={accountNumber}
                  onChange={(e) => setAccountNumber(e.target.value)}
                  placeholder="VD: 0988123456"
                  className="w-full rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-300 dark:border-white/10 px-3 py-2 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100 focus:outline-none focus:border-cyan-500"
                />
              </div>
            </div>

            <div>
              <label
                htmlFor="admin-bank-account-name"
                className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1"
              >
                Tên chủ tài khoản (Tự động viết HOA không dấu)
              </label>
              <input
                id="admin-bank-account-name"
                data-testid="admin-bank-account-name"
                type="text"
                value={accountName}
                onChange={(e) => setAccountName(e.target.value)}
                onBlur={() => setAccountName((prev) => normalizeBankAccountName(prev))}
                placeholder="VD: HA MANH TUNG"
                className="w-full rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-300 dark:border-white/10 px-3 py-2 text-xs uppercase text-slate-900 dark:text-slate-100 focus:outline-none focus:border-cyan-500"
              />
              {accountName.trim() ? (
                <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                  Hiển thị trên QR:{' '}
                  <span className="font-mono font-semibold text-slate-700 dark:text-slate-200">
                    {normalizeBankAccountName(accountName)}
                  </span>
                </p>
              ) : null}
            </div>

            <div className="flex items-center justify-end pt-1">
              <button
                type="submit"
                disabled={isSavingBank}
                data-testid="admin-save-bank-button"
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-semibold transition-colors disabled:opacity-60 whitespace-nowrap"
              >
                {isSavingBank ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Check className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                <span>Lưu cấu hình ngân hàng</span>
              </button>
            </div>
          </div>

          {/* Live Sample VietQR Preview */}
          <div className="lg:col-span-4 rounded-xl border border-slate-200 dark:border-white/10 bg-slate-50/70 dark:bg-slate-900/60 p-3.5 flex flex-col items-center text-center space-y-2">
            <span className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">
              Xem trước mã VietQR mẫu (59.000đ)
            </span>
            <div className="w-36 h-36 rounded-lg bg-white border border-slate-200 p-1.5 flex items-center justify-center overflow-hidden">
              {sampleQrUrl && !sampleQrFailed ? (
                <img
                  src={sampleQrUrl}
                  alt="Xem trước mã VietQR mẫu"
                  data-testid="admin-sample-vietqr-image"
                  referrerPolicy="no-referrer"
                  onError={() => setSampleQrFailed(true)}
                  className="w-full h-full object-contain"
                />
              ) : (
                <div className="text-center space-y-1 text-slate-400 px-2">
                  <QrCode className="w-8 h-8 mx-auto" aria-hidden="true" />
                  <span className="block text-[10px] leading-tight">
                    {sampleQrUrl
                      ? 'Ảnh QR tạm không tải được'
                      : 'Nhập Số tài khoản để xem QR mẫu'}
                  </span>
                </div>
              )}
            </div>
            <span className="text-[10px] font-mono text-slate-500 dark:text-slate-400">
              {bankCode} · {sanitizeBankAccountNumber(accountNumber) || 'Chưa nhập STK'}
            </span>
          </div>
        </div>
      </form>

      {/* 3. Quick-Edit 5 Official Pricing Plans */}
      <div className="rounded-xl border border-slate-200 dark:border-white/10 bg-white dark:bg-slate-950/50 p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Tag className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" aria-hidden="true" />
            <div>
              <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                Bảng giá 5 Gói cước (Chỉnh nhanh)
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Điều chỉnh giá bán (VNĐ), số ngày hoặc bật/tắt hiển thị gói trên màn hình thanh toán VietQR.
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={isSavingPlans}
            data-testid="admin-save-pricing-button"
            onClick={() => void handleSavePlans()}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-semibold transition-colors disabled:opacity-60 whitespace-nowrap"
          >
            {isSavingPlans ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Check className="w-3.5 h-3.5" aria-hidden="true" />
            )}
            <span>Lưu bảng giá 5 gói</span>
          </button>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-white/10 overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-slate-50 dark:bg-slate-950/70 border-b border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-400">
                <th className="py-2.5 px-3 font-semibold">Gói cước</th>
                <th className="py-2.5 px-3 font-semibold">Giá bán (VNĐ)</th>
                <th className="py-2.5 px-3 font-semibold">Thời hạn (Ngày)</th>
                <th className="py-2.5 px-3 font-semibold text-right">Hiển thị</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200/80 dark:divide-white/5">
              {draftPlans.map((plan) => {
                const isLife = plan.durationDays >= LIFETIME_DURATION_DAYS;
                return (
                  <tr
                    key={plan.id}
                    data-testid={`admin-pricing-row-${plan.id}`}
                    className="hover:bg-slate-50/70 dark:hover:bg-slate-800/35"
                  >
                    <td className="py-2.5 px-3 whitespace-nowrap">
                      <div className="font-bold text-slate-900 dark:text-slate-100">
                        {plan.name}
                        {plan.badge ? (
                          <span className="ml-1.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300">
                            · {plan.badge}
                          </span>
                        ) : null}
                      </div>
                      <span className="text-[10px] font-mono text-slate-500 dark:text-slate-400">
                        {plan.id}
                      </span>
                    </td>
                    <td className="py-2.5 px-3 whitespace-nowrap">
                      <div className="flex items-center gap-2">
                        <input
                          type="number"
                          min={1000}
                          step={1000}
                          aria-label={`Giá bán VNĐ cho ${plan.name}`}
                          value={plan.priceVnd}
                          onChange={(e) =>
                            handleDraftPlanChange(plan.id, {
                              priceVnd: Math.max(1000, Number(e.target.value) || 1000),
                            })
                          }
                          className="w-28 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-300 dark:border-white/10 px-2.5 py-1.5 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100 focus:outline-none focus:border-cyan-500"
                        />
                        <span className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                          {formatVnd(plan.priceVnd)}
                        </span>
                      </div>
                    </td>
                    <td className="py-2.5 px-3 whitespace-nowrap">
                      <div className="flex items-center gap-2">
                        <input
                          type="number"
                          min={1}
                          max={LIFETIME_DURATION_DAYS}
                          aria-label={`Số ngày cho ${plan.name}`}
                          value={plan.durationDays}
                          onChange={(e) =>
                            handleDraftPlanChange(plan.id, {
                              durationDays: Math.min(
                                LIFETIME_DURATION_DAYS,
                                Math.max(1, Number(e.target.value) || 30)
                              ),
                            })
                          }
                          className="w-24 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-300 dark:border-white/10 px-2.5 py-1.5 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100 focus:outline-none focus:border-cyan-500"
                        />
                        <span
                          className={`text-[11px] font-semibold ${
                            isLife
                              ? 'text-amber-700 dark:text-amber-300'
                              : 'text-slate-500 dark:text-slate-400'
                          }`}
                        >
                          {formatDurationLabel(plan.durationDays)}
                        </span>
                      </div>
                    </td>
                    <td className="py-2.5 px-3 text-right whitespace-nowrap">
                      <button
                        type="button"
                        role="switch"
                        aria-checked={plan.isActive}
                        aria-label={`Bật tắt gói ${plan.name}`}
                        onClick={() =>
                          handleDraftPlanChange(plan.id, { isActive: !plan.isActive })
                        }
                        className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors ${
                          plan.isActive
                            ? 'bg-emerald-600 border-emerald-600'
                            : 'bg-slate-300 dark:bg-slate-700 border-slate-300 dark:border-slate-600'
                        }`}
                      >
                        <span
                          aria-hidden="true"
                          className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform ${
                            plan.isActive ? 'translate-x-4' : 'translate-x-0.5'
                          }`}
                        />
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* 4. Payment Orders Management Table */}
      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <CreditCard className="w-4 h-4 text-cyan-600 dark:text-cyan-400 shrink-0" aria-hidden="true" />
          <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
            Quản lý Đơn thanh toán VietQR ({orders.length})
          </h3>
        </div>

        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div className="relative flex-1 max-w-md">
            <Search
              className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2"
              aria-hidden="true"
            />
            <input
              type="search"
              data-testid="admin-orders-search"
              value={orderQuery}
              onChange={(e) => setOrderQuery(e.target.value)}
              placeholder="Tìm theo Mã đơn (KVS...) hoặc Email khách..."
              className="w-full rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-white/10 pl-9 pr-3 py-2 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:border-cyan-500"
            />
          </div>

          <div className="flex flex-wrap items-center gap-1 p-1 rounded-xl bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-white/10">
            {ORDER_FILTER_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                data-testid={`admin-order-filter-${opt.id}`}
                onClick={() => setOrderFilter(opt.id)}
                className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap ${
                  orderFilter === opt.id
                    ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-50 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-white/10 overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-slate-50 dark:bg-slate-950/70 border-b border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-400">
                <th className="py-2.5 px-3.5 font-semibold">Mã đơn</th>
                <th className="py-2.5 px-3.5 font-semibold">Khách hàng</th>
                <th className="py-2.5 px-3.5 font-semibold">Gói cước</th>
                <th className="py-2.5 px-3.5 font-semibold text-right">Số tiền</th>
                <th className="py-2.5 px-3.5 font-semibold">Trạng thái</th>
                <th className="py-2.5 px-3.5 font-semibold text-right">Thao tác</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200/80 dark:divide-white/5">
              {filteredOrders.length === 0 ? (
                <tr>
                  <td
                    colSpan={6}
                    className="py-10 text-center text-slate-500 dark:text-slate-400"
                  >
                    Chưa có đơn thanh toán VietQR nào khớp bộ lọc hiện tại.
                  </td>
                </tr>
              ) : (
                filteredOrders.map((order) => {
                  const effStatus = getEffectiveOrderStatus(order);
                  const isBusy = approvingOrderId === order.id;
                  return (
                    <tr
                      key={order.id}
                      data-testid={`admin-order-row-${order.orderCode}`}
                      className="hover:bg-slate-50/70 dark:hover:bg-slate-800/35 transition-colors"
                    >
                      <td className="py-2.5 px-3.5 whitespace-nowrap">
                        <div className="font-mono font-bold text-slate-900 dark:text-slate-100">
                          {order.orderCode}
                        </div>
                        <div className="text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                          {formatDateTimeVN(order.createdAt)}
                        </div>
                      </td>

                      <td className="py-2.5 px-3.5 font-medium text-slate-800 dark:text-slate-200 whitespace-nowrap">
                        {order.userEmail}
                      </td>

                      <td className="py-2.5 px-3.5 whitespace-nowrap">
                        <span className="font-semibold text-slate-900 dark:text-slate-100">
                          {order.planName}
                        </span>
                        <span className="block text-[10px] text-slate-500 dark:text-slate-400">
                          {formatDurationLabel(order.durationDays)}
                        </span>
                      </td>

                      <td className="py-2.5 px-3.5 text-right font-mono tabular-nums font-bold text-slate-900 dark:text-slate-100 whitespace-nowrap">
                        {formatVnd(order.amountVnd)}
                      </td>

                      <td className="py-2.5 px-3.5 whitespace-nowrap">
                        {effStatus === 'paid' ? (
                          <div>
                            <span className="font-semibold text-emerald-700 dark:text-emerald-400">
                              Đã thanh toán
                            </span>
                            {order.approvedBy ? (
                              <span className="block text-[10px] text-slate-500 dark:text-slate-400">
                                {order.approvedBy === 'demo_auto_webhook'
                                  ? 'Tự động (Demo)'
                                  : `Duyệt: ${order.approvedBy}`}
                              </span>
                            ) : null}
                          </div>
                        ) : effStatus === 'pending' ? (
                          <span className="font-semibold text-amber-700 dark:text-amber-300">
                            Chờ thanh toán
                          </span>
                        ) : (
                          <span className="font-medium text-slate-500 dark:text-slate-400">
                            Hết hạn
                          </span>
                        )}
                      </td>

                      <td className="py-2.5 px-3.5 text-right whitespace-nowrap">
                        {effStatus !== 'paid' ? (
                          <button
                            type="button"
                            disabled={isBusy}
                            data-testid={`admin-approve-order-${order.orderCode}`}
                            onClick={() => void handleApproveOrder(order)}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-semibold transition-colors disabled:opacity-60 whitespace-nowrap"
                          >
                            {isBusy ? (
                              <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                            ) : (
                              <CheckCircle2 className="w-3 h-3" aria-hidden="true" />
                            )}
                            <span>Duyệt tay</span>
                          </button>
                        ) : (
                          <span className="text-[11px] font-mono tabular-nums text-slate-400">
                            {formatDateTimeVN(order.paidAt)}
                          </span>
                        )}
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
