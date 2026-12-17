import type {
  AccountPlan,
  LicenseKeyRecord,
  LicensePlanType,
  PaymentOrderRecord,
  PaymentOrderStatus,
  PricingPlanRecord,
  RevenueSummary,
  UserProfile,
  VietQrBankCode,
} from '../types';

export const FREE_TRIAL_DAYS = 3;
export const FREE_TRIAL_MAX_VIDEO_SEC = 60;
export const SESSION_HEARTBEAT_INTERVAL_MS = 60_000;
export const EXPIRING_SOON_DAYS = 3;

export const LIFETIME_DURATION_DAYS = 36_500;
export const LIFETIME_THRESHOLD_YEARS = 50;
export const PRICING_SEED_VERSION = 3;
export const PAYMENT_ORDER_TTL_MS = 15 * 60 * 1000; // 15 minutes

export const AUTHOR_SUPPORT_NAME = 'Hà Mạnh Tùng';
export const AUTHOR_SUPPORT_ZALO_URL = 'https://zalo.me/0373567823';
export const AUTHOR_SUPPORT_TELEGRAM_URL = 'https://t.me/hmt2299';

export const FORCED_LOGOUT_MESSAGE =
  'Tài khoản đã được đăng nhập trên một thiết bị khác (hoặc vừa bị khóa). Vui lòng đăng nhập lại.';

/**
 * Unambiguous uppercase alphanumeric alphabet strictly excluding 0/O and 1/I/L.
 */
export const LICENSE_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/**
 * Unambiguous uppercase alphanumeric alphabet for VietQR order codes (excluding 0/O and 1/I).
 */
export const PAYMENT_ORDER_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export interface VietQrBankOption {
  code: VietQrBankCode;
  shortName: string;
  label: string;
}

export const VIETQR_BANKS: readonly VietQrBankOption[] = [
  { code: 'MB', shortName: 'MBBank', label: 'MB - MBBank' },
  { code: 'VCB', shortName: 'Vietcombank', label: 'VCB - Vietcombank' },
  { code: 'ACB', shortName: 'ACB', label: 'ACB - Ngân hàng Á Châu' },
  { code: 'TCB', shortName: 'Techcombank', label: 'TCB - Techcombank' },
  { code: 'TPB', shortName: 'TPBank', label: 'TPB - TPBank' },
  { code: 'BIDV', shortName: 'BIDV', label: 'BIDV - Đầu tư & Phát triển VN' },
  { code: 'ICB', shortName: 'VietinBank', label: 'ICB - VietinBank' },
  { code: 'VPB', shortName: 'VPBank', label: 'VPB - VPBank' },
  { code: 'VIB', shortName: 'VIB', label: 'VIB - Ngân hàng Quốc tế' },
  { code: 'OCB', shortName: 'OCB', label: 'OCB - Phương Đông' },
] as const;

export const OFFICIAL_PRICING_PLANS: readonly PricingPlanRecord[] = [
  {
    id: 'pro_30',
    name: 'Pro 1 Tháng',
    plan: 'pro',
    durationDays: 30,
    priceVnd: 69_000,
    badge: '',
    description:
      'Mở khóa toàn bộ tính năng, không giới hạn thời lượng video, xuất MP4 & đồng bộ API Key',
    isActive: true,
    sortOrder: 1,
  },
  {
    id: 'pro_90',
    name: 'Pro 3 Tháng',
    plan: 'pro',
    durationDays: 90,
    priceVnd: 179_000,
    badge: 'Tiết kiệm 13%',
    description:
      'Tối ưu cho người sản xuất nội dung đều đặn mỗi tuần, đầy đủ xuất MP4 & đồng bộ API Key',
    isActive: true,
    sortOrder: 2,
  },
  {
    id: 'pro_180',
    name: 'Pro 6 Tháng',
    plan: 'pro',
    durationDays: 180,
    priceVnd: 299_000,
    badge: 'Bán chạy · -28%',
    description:
      'Lựa chọn được ưa chuộng nhất: 6 tháng ổn định, không giới hạn video & tự động lưu thư mục',
    isActive: true,
    sortOrder: 3,
  },
  {
    id: 'pro_365',
    name: 'Pro 1 Năm',
    plan: 'pro',
    durationDays: 365,
    priceVnd: 499_000,
    badge: 'Tiết kiệm 40%',
    description:
      'Chi phí tối ưu cho cả năm làm việc liên tục, mở khóa trọn bộ công cụ lồng tiếng & ghép MP4',
    isActive: true,
    sortOrder: 4,
  },
  {
    id: 'pro_lifetime',
    name: 'Key Vĩnh Viễn',
    plan: 'pro',
    durationDays: LIFETIME_DURATION_DAYS,
    priceVnd: 1_499_000,
    badge: 'Mua 1 lần',
    description:
      'Thanh toán 1 lần duy nhất, sử dụng trọn đời không cần gia hạn — mở khóa toàn bộ tính năng Pro',
    isActive: true,
    sortOrder: 5,
  },
] as const;

export interface CommercialAccessSummary {
  isAdmin: boolean;
  isLocked: boolean;
  isExpired: boolean;
  isLifetime: boolean;
  isTrialActive: boolean;
  isPaidActive: boolean;
  isExpiringSoon: boolean;
  daysRemaining: number | null;
  expiresAtFormatted: string | null;
  maxVideoDurationSec: number | null; // null = unlimited (unlocked for active 3-day trial & paid plans)
  canCreateNewContent: boolean; // false when expired or locked
  canExportMp4: boolean; // true for active 3-day trial, Pro, Agency, Admin
  canUseAutoSaveFolder: boolean; // true for active 3-day trial, Pro, Agency, Admin
  requiresSingleSession: boolean; // true for Free & Pro (non-admin); false for Agency & Admin
  planDisplayLabel: string;
}

/**
 * Checks whether an expiry timestamp or duration represents a Lifetime license
 * (remaining time > 50 years or durationDays >= 36,500).
 */
export function isLifetimeExpiry(
  expiresAt: string | null | undefined,
  durationDays?: number | null,
  nowMs: number = Date.now()
): boolean {
  if (typeof durationDays === 'number' && Number.isFinite(durationDays) && durationDays >= LIFETIME_DURATION_DAYS) {
    return true;
  }
  if (!expiresAt) return false;
  const expiryMs = Date.parse(expiresAt);
  if (!Number.isFinite(expiryMs)) return false;
  const thresholdMs = LIFETIME_THRESHOLD_YEARS * 365 * 86_400_000;
  return expiryMs - nowMs > thresholdMs;
}

export function isValidVietQrBankCode(code: unknown): code is VietQrBankCode {
  return typeof code === 'string' && VIETQR_BANKS.some((b) => b.code === code);
}

export function getVietQrBankLabel(code: string): string {
  const matched = VIETQR_BANKS.find((b) => b.code === code);
  return matched ? matched.label : code;
}

export function getVietQrBankShortName(code: string): string {
  const matched = VIETQR_BANKS.find((b) => b.code === code);
  return matched ? matched.shortName : code;
}

/**
 * Formats an integer VNĐ amount consistently using dot thousand separators, e.g. 59.000đ.
 */
export function formatVnd(amount: number | null | undefined): string {
  const safe = typeof amount === 'number' && Number.isFinite(amount) ? Math.max(0, Math.round(amount)) : 0;
  const formatted = safe.toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${formatted}đ`;
}

/**
 * Formats a duration in days into clean Vietnamese human-readable text.
 */
export function formatDurationLabel(days: number): string {
  if (days >= LIFETIME_DURATION_DAYS) return 'Vĩnh viễn';
  if (days === 365) return '1 năm (365 ngày)';
  if (days === 180) return '6 tháng (180 ngày)';
  if (days === 90) return '3 tháng (90 ngày)';
  if (days === 30) return '1 tháng (30 ngày)';
  return `${days} ngày`;
}

/**
 * Normalizes a Vietnamese bank account holder name to uppercase ASCII without diacritics
 * for reliable VietQR rendering.
 */
export function normalizeBankAccountName(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toUpperCase()
    .replace(/[^A-Z0-9\s]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

/**
 * Sanitizes bank account numbers to alphanumeric characters only (up to 32 chars).
 */
export function sanitizeBankAccountNumber(raw: string): string {
  return raw.replace(/[^A-Za-z0-9]/g, '').trim().slice(0, 32);
}

/**
 * Generates a unique VietQR payment order code: `KVS` + 7 unambiguous uppercase chars
 * strictly excluding 0/O and 1/I.
 */
export function generatePaymentOrderCode(): string {
  const len = PAYMENT_ORDER_ALPHABET.length;
  const randomBytes = new Uint8Array(7);
  globalThis.crypto.getRandomValues(randomBytes);
  let suffix = '';
  for (let i = 0; i < 7; i++) {
    suffix += PAYMENT_ORDER_ALPHABET[randomBytes[i] % len];
  }
  return `KVS${suffix}`;
}

/**
 * Builds the official img.vietqr.io compact2 dynamic QR URL with properly encoded transfer memo & account name.
 */
export function buildVietQrImageUrl(params: {
  bankCode: string;
  accountNumber: string;
  accountName: string;
  amountVnd: number;
  orderCode: string;
}): string | null {
  if (!isValidVietQrBankCode(params.bankCode)) return null;
  const cleanAccount = sanitizeBankAccountNumber(params.accountNumber);
  if (!cleanAccount) return null;
  const cleanAmount = Math.max(0, Math.round(params.amountVnd || 0));
  const cleanInfo = params.orderCode.trim().replace(/[^A-Za-z0-9]/g, '').slice(0, 25);
  const cleanName = normalizeBankAccountName(params.accountName || '');
  const query = new URLSearchParams();
  if (cleanAmount > 0) query.set('amount', String(cleanAmount));
  if (cleanInfo) query.set('addInfo', cleanInfo);
  if (cleanName) query.set('accountName', cleanName);
  return `https://img.vietqr.io/image/${params.bankCode}-${cleanAccount}-compact2.png?${query.toString()}`;
}

/**
 * Resolves the effective live status of a payment order, treating overdue pending orders as `expired`.
 */
export function getEffectiveOrderStatus(
  order: Pick<PaymentOrderRecord, 'status' | 'expiresAt'>,
  nowMs: number = Date.now()
): PaymentOrderStatus {
  if (order.status === 'paid') return 'paid';
  if (order.status === 'expired') return 'expired';
  const expMs = Date.parse(order.expiresAt);
  if (Number.isFinite(expMs) && expMs <= nowMs) return 'expired';
  return 'pending';
}

/**
 * Computes Admin Dashboard VietQR revenue KPIs from payment orders.
 */
export function computeRevenueSummary(
  orders: PaymentOrderRecord[],
  nowMs: number = Date.now()
): RevenueSummary {
  const nowDate = new Date(nowMs);
  const currentYear = nowDate.getFullYear();
  const currentMonth = nowDate.getMonth();

  let monthRevenueVnd = 0;
  let totalRevenueVnd = 0;
  let paidOrdersCount = 0;
  let pendingOrdersCount = 0;

  for (const order of orders) {
    const effectiveStatus = getEffectiveOrderStatus(order, nowMs);
    if (effectiveStatus === 'paid') {
      const amount = Number.isFinite(order.amountVnd) ? Math.max(0, Math.round(order.amountVnd)) : 0;
      totalRevenueVnd += amount;
      paidOrdersCount++;
      const refIso = order.paidAt || order.createdAt;
      const refMs = Date.parse(refIso);
      if (Number.isFinite(refMs)) {
        const refDate = new Date(refMs);
        if (refDate.getFullYear() === currentYear && refDate.getMonth() === currentMonth) {
          monthRevenueVnd += amount;
        }
      }
    } else if (effectiveStatus === 'pending') {
      pendingOrdersCount++;
    }
  }

  return {
    monthRevenueVnd,
    totalRevenueVnd,
    paidOrdersCount,
    pendingOrdersCount,
  };
}

/**
 * Formats an ISO date string into crisp Vietnamese DD/MM/YYYY format.
 */
export function formatDateDDMMYYYY(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yyyy = d.getFullYear();
  return `${dd}/${mm}/${yyyy}`;
}

/**
 * Formats an ISO timestamp into HH:mm · DD/MM/YYYY.
 */
export function formatDateTimeVN(iso: string | null | undefined): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '—';
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yyyy = d.getFullYear();
  return `${hh}:${min} · ${dd}/${mm}/${yyyy}`;
}

/**
 * Computes default 3-day Free Trial expiration timestamp from a reference epoch.
 */
export function computeTrialExpiryIso(nowMs: number = Date.now()): string {
  return new Date(nowMs + FREE_TRIAL_DAYS * 86_400_000).toISOString();
}

/**
 * Computes the next expiry ISO string when adding `addDays` to an account.
 * Supports up to `LIFETIME_DURATION_DAYS` (36,500 days = 100 years).
 * If Lifetime is being granted (or already held), caps cleanly at `nowMs + 36,500 days`.
 */
export function computeExtendedExpiryIso(
  currentExpiresAt: string | null | undefined,
  addDays: number,
  nowMs: number = Date.now()
): string {
  const safeDays = Math.max(1, Math.min(LIFETIME_DURATION_DAYS, Math.floor(addDays)));
  if (safeDays >= LIFETIME_DURATION_DAYS || isLifetimeExpiry(currentExpiresAt, undefined, nowMs)) {
    return new Date(nowMs + LIFETIME_DURATION_DAYS * 86_400_000).toISOString();
  }
  const currentMs = currentExpiresAt ? Date.parse(currentExpiresAt) : Number.NaN;
  const baseMs = Number.isFinite(currentMs) && currentMs > nowMs ? currentMs : nowMs;
  return new Date(baseMs + safeDays * 86_400_000).toISOString();
}

/**
 * Single Active Session enforcement applies to `free` and `pro` accounts.
 * `agency` and `admin` accounts are permitted to stay signed in on multiple devices.
 */
export function requiresSingleActiveSession(profile: Pick<UserProfile, 'role' | 'plan'>): boolean {
  if (profile.role === 'admin') return false;
  return profile.plan === 'free' || profile.plan === 'pro';
}

/**
 * Evaluates full commercial BYOK (Model A) permissions, trial limits, Lifetime status, and expiration rules.
 */
export function evaluateCommercialAccess(
  profile: UserProfile,
  nowMs: number = Date.now()
): CommercialAccessSummary {
  const isAdmin = profile.role === 'admin';
  const isLocked = !isAdmin && profile.status === 'locked';

  const expiryMs = profile.expiresAt ? Date.parse(profile.expiresAt) : Number.NaN;
  const hasFiniteExpiry = Number.isFinite(expiryMs);
  const isExpired = !isAdmin && hasFiniteExpiry && expiryMs < nowMs;
  const isLifetime =
    !isAdmin &&
    !isLocked &&
    !isExpired &&
    (profile.plan === 'pro' || profile.plan === 'agency') &&
    (profile.expiresAt === null || isLifetimeExpiry(profile.expiresAt, undefined, nowMs));

  const daysRemaining =
    hasFiniteExpiry && !isAdmin && !isLifetime
      ? Math.max(0, Math.ceil((expiryMs - nowMs) / 86_400_000))
      : null;

  const isExpiringSoon =
    !isAdmin &&
    !isLocked &&
    !isExpired &&
    !isLifetime &&
    daysRemaining !== null &&
    daysRemaining <= EXPIRING_SOON_DAYS;

  const isTrialActive = !isAdmin && !isLocked && !isExpired && profile.plan === 'free';
  const isPaidActive =
    isAdmin || (!isLocked && !isExpired && (profile.plan === 'pro' || profile.plan === 'agency'));

  const canCreateNewContent = isAdmin || (!isLocked && !isExpired);
  const canExportMp4 = isAdmin || (!isLocked && !isExpired && (isPaidActive || isTrialActive));
  const canUseAutoSaveFolder =
    isAdmin || (!isLocked && !isExpired && (isPaidActive || isTrialActive));
  const maxVideoDurationSec = null;

  let planDisplayLabel: string;
  if (isAdmin) {
    planDisplayLabel = 'Quản trị viên (Admin)';
  } else if (isLocked) {
    planDisplayLabel = 'Đã bị khóa';
  } else if (isExpired) {
    planDisplayLabel = `${profile.plan.toUpperCase()} (Hết hạn)`;
  } else if (isLifetime) {
    planDisplayLabel = profile.plan === 'agency' ? 'AGENCY Vĩnh viễn' : 'PRO Vĩnh viễn';
  } else if (profile.plan === 'free') {
    const daysText = daysRemaining !== null ? Math.max(1, daysRemaining) : FREE_TRIAL_DAYS;
    planDisplayLabel = `Gói Dùng thử (còn ${daysText} ngày)`;
  } else if (profile.plan === 'pro') {
    planDisplayLabel =
      daysRemaining !== null ? `Pro (còn ${daysRemaining} ngày)` : 'Pro';
  } else {
    planDisplayLabel =
      daysRemaining !== null ? `Agency (còn ${daysRemaining} ngày)` : 'Agency';
  }

  return {
    isAdmin,
    isLocked,
    isExpired,
    isLifetime,
    isTrialActive,
    isPaidActive,
    isExpiringSoon,
    daysRemaining,
    expiresAtFormatted:
      isAdmin || isLifetime ? 'Vĩnh viễn' : formatDateDDMMYYYY(profile.expiresAt),
    maxVideoDurationSec,
    canCreateNewContent,
    canExportMp4,
    canUseAutoSaveFolder,
    requiresSingleSession: requiresSingleActiveSession(profile),
    planDisplayLabel,
  };
}

/**
 * Checks whether a video duration violates the user's current plan limit (60s for Free trial).
 */
export function checkVideoDurationAllowance(
  durationSec: number | null | undefined,
  access: CommercialAccessSummary
): { allowed: boolean; reason?: string } {
  if (access.isLocked) {
    return { allowed: false, reason: 'Tài khoản của bạn đang bị khóa.' };
  }
  if (access.isExpired) {
    return {
      allowed: false,
      reason: 'Gói dịch vụ đã hết hạn. Vui lòng thanh toán VietQR hoặc nhập mã kích hoạt để tiếp tục.',
    };
  }
  if (
    access.maxVideoDurationSec !== null &&
    typeof durationSec === 'number' &&
    Number.isFinite(durationSec) &&
    durationSec > access.maxVideoDurationSec + 0.5
  ) {
    const roundedSec = Math.ceil(durationSec);
    return {
      allowed: false,
      reason: `Video dài ${roundedSec} giây vượt quá giới hạn ${access.maxVideoDurationSec} giây của Gói Dùng thử. Nâng cấp lên Pro để xử lý video không giới hạn thời lượng.`,
    };
  }
  return { allowed: true };
}

/**
 * Normalizes a license key entered by user: uppercase, strips whitespace, keeps A-Z, 0-9, and hyphens.
 */
export function normalizeLicenseCode(raw: string): string {
  return raw
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '')
    .replace(/[^A-Z0-9-]/g, '');
}

/**
 * Validates standard Khmer AI Voice Studio Pro license key format:
 * KHMER-PRO-XXXX-XXXX, KHMER-AGENCY-XXXX-XXXX, or KHMER-LIFE-XXXX-XXXX
 */
export function isValidLicenseCodeFormat(code: string): boolean {
  const normalized = normalizeLicenseCode(code);
  return /^KHMER-(PRO|AGENCY|LIFE)-[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(normalized);
}

/**
 * Generates a single cryptographically random license code without visually ambiguous characters (0/O, 1/I/L).
 * Automatically emits `KHMER-LIFE-` when durationDays >= 36,500 (Lifetime).
 */
export function generateLicenseCode(plan: LicensePlanType, durationDays?: number): string {
  const isLifetime = typeof durationDays === 'number' && durationDays >= LIFETIME_DURATION_DAYS;
  const prefix = isLifetime
    ? 'KHMER-LIFE'
    : plan === 'agency'
      ? 'KHMER-AGENCY'
      : 'KHMER-PRO';
  const alphabetLen = LICENSE_CODE_ALPHABET.length;
  const randomBytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(randomBytes);

  let block1 = '';
  let block2 = '';
  for (let i = 0; i < 4; i++) {
    block1 += LICENSE_CODE_ALPHABET[randomBytes[i] % alphabetLen];
  }
  for (let i = 4; i < 8; i++) {
    block2 += LICENSE_CODE_ALPHABET[randomBytes[i] % alphabetLen];
  }
  return `${prefix}-${block1}-${block2}`;
}

/**
 * Escapes a single CSV field and mitigates spreadsheet formula injection (=, +, -, @, tab, CR).
 */
export function escapeCsvCell(value: string | number | null | undefined): string {
  const raw = value === null || value === undefined ? '' : String(value);
  const formulaSafe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[",\n\r]/.test(formulaSafe)) {
    return `"${formulaSafe.replace(/"/g, '""')}"`;
  }
  return formulaSafe;
}

/**
 * Builds a UTF-8 CSV string (with BOM for Excel Vietnamese compatibility) of unused license keys.
 */
export function buildUnusedLicenseKeysCsv(keys: LicenseKeyRecord[]): string {
  const unused = keys.filter((k) => !k.isUsed);
  const headers = ['Ma_Kich_Hoat', 'Goi', 'Thoi_Han', 'Ghi_Chu', 'Ngay_Tao'];
  const rows = unused.map((item) =>
    [
      escapeCsvCell(item.code),
      escapeCsvCell(item.plan.toUpperCase()),
      escapeCsvCell(
        item.durationDays >= LIFETIME_DURATION_DAYS ? 'Vĩnh viễn' : `${item.durationDays} ngày`
      ),
      escapeCsvCell(item.note || ''),
      escapeCsvCell(formatDateTimeVN(item.createdAt)),
    ].join(',')
  );
  return `\uFEFF${[headers.join(','), ...rows].join('\n')}`;
}

/**
 * Helper to categorize customer accounts cleanly for Admin Dashboard KPIs & filters.
 */
export type AdminAccountFilter =
  | 'all'
  | 'paid_active'
  | 'expiring_soon'
  | 'expired'
  | 'locked';

export function matchesAdminAccountFilter(
  profile: UserProfile,
  filter: AdminAccountFilter,
  nowMs: number = Date.now()
): boolean {
  const access = evaluateCommercialAccess(profile, nowMs);
  switch (filter) {
    case 'all':
      return true;
    case 'paid_active':
      return !access.isLocked && !access.isExpired && (profile.plan === 'pro' || profile.plan === 'agency');
    case 'expiring_soon':
      return access.isExpiringSoon;
    case 'expired':
      return access.isExpired;
    case 'locked':
      return profile.status === 'locked';
    default:
      return true;
  }
}

export function computeAdminOverviewStats(
  profiles: UserProfile[],
  licenseKeys: LicenseKeyRecord[],
  nowMs: number = Date.now()
): {
  totalAccounts: number;
  activePaidAccounts: number;
  expiringSoonAccounts: number;
  unusedLicenseKeys: number;
} {
  let activePaidAccounts = 0;
  let expiringSoonAccounts = 0;

  for (const p of profiles) {
    if (matchesAdminAccountFilter(p, 'paid_active', nowMs)) {
      activePaidAccounts++;
    }
    if (matchesAdminAccountFilter(p, 'expiring_soon', nowMs)) {
      expiringSoonAccounts++;
    }
  }

  const unusedLicenseKeys = licenseKeys.filter((k) => !k.isUsed).length;

  return {
    totalAccounts: profiles.length,
    activePaidAccounts,
    expiringSoonAccounts,
    unusedLicenseKeys,
  };
}

export function getPlanShortBadge(
  plan: AccountPlan,
  role: UserProfile['role'],
  expiresAt?: string | null
): string {
  if (role === 'admin') return 'Admin';
  if ((plan === 'pro' || plan === 'agency') && isLifetimeExpiry(expiresAt)) {
    return plan === 'agency' ? 'AGENCY Vĩnh viễn' : 'PRO Vĩnh viễn';
  }
  if (plan === 'agency') return 'Agency';
  if (plan === 'pro') return 'Pro';
  return 'Free';
}
