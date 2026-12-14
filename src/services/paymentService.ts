import type {
  AccountPlan,
  AuthBackendMode,
  PaymentOrderRecord,
  PaymentOrderStatus,
  PaymentSettings,
  PricingPlanRecord,
  UserProfile,
  VietQrBankCode,
} from '../types';
import { generateRandomHex, normalizeUserProfileFields } from '../utils/authCrypto';
import {
  computeExtendedExpiryIso,
  generatePaymentOrderCode,
  isValidVietQrBankCode,
  LIFETIME_DURATION_DAYS,
  normalizeBankAccountName,
  OFFICIAL_PRICING_PLANS,
  PAYMENT_ORDER_TTL_MS,
  PRICING_SEED_VERSION,
  sanitizeBankAccountNumber,
} from '../utils/commercialPlan';
import {
  mapLocalAccountToProfile,
  readLocalAccounts,
  resolveActiveAuthMode,
  writeLocalAccounts,
  type AuthStorageAdapters,
  type StorageLike,
} from './authService';
import { getSupabaseClient } from './supabaseClient';

export const LOCAL_PAYMENT_SETTINGS_KEY = 'khmer_studio_local_payment_settings_v1';
export const LOCAL_PRICING_PLANS_KEY = 'khmer_studio_local_pricing_plans_v2';
export const LOCAL_PAYMENT_ORDERS_KEY = 'khmer_studio_local_payment_orders_v1';

const MAX_LOCAL_PAYMENT_ORDERS = 250;

export interface PaymentServiceResult<T = null> {
  ok: boolean;
  data?: T;
  error?: string;
  message?: string;
}

export interface OrderApprovalOutcome {
  order: PaymentOrderRecord;
  updatedProfile?: UserProfile;
}

interface StoredLocalPricingEnvelope {
  version: number;
  plans: PricingPlanRecord[];
}

function getLocalStorage(adapters?: AuthStorageAdapters): StorageLike | null {
  if (adapters) return adapters.local ?? null;
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function getDefaultPaymentSettings(): PaymentSettings {
  return {
    id: 'default',
    bankCode: 'MB',
    accountNumber: '',
    accountName: '',
    isEnabled: true,
    updatedAt: new Date().toISOString(),
    updatedBy: null,
  };
}

function cloneOfficialPlans(): PricingPlanRecord[] {
  return OFFICIAL_PRICING_PLANS.map((p) => ({ ...p }));
}

function readLocalPaymentSettings(storage: StorageLike | null): PaymentSettings {
  if (!storage) return getDefaultPaymentSettings();
  try {
    const raw = storage.getItem(LOCAL_PAYMENT_SETTINGS_KEY);
    if (!raw) return getDefaultPaymentSettings();
    const parsed = JSON.parse(raw) as Partial<PaymentSettings> | null;
    if (!parsed || typeof parsed !== 'object') return getDefaultPaymentSettings();
    const bankCode: VietQrBankCode = isValidVietQrBankCode(parsed.bankCode) ? parsed.bankCode : 'MB';
    return {
      id: 'default',
      bankCode,
      accountNumber:
        typeof parsed.accountNumber === 'string'
          ? sanitizeBankAccountNumber(parsed.accountNumber)
          : '',
      accountName:
        typeof parsed.accountName === 'string'
          ? normalizeBankAccountName(parsed.accountName)
          : '',
      isEnabled: parsed.isEnabled !== false,
      updatedAt:
        typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      updatedBy: typeof parsed.updatedBy === 'string' ? parsed.updatedBy : null,
    };
  } catch {
    return getDefaultPaymentSettings();
  }
}

function writeLocalPaymentSettings(storage: StorageLike | null, settings: PaymentSettings): void {
  if (!storage) return;
  try {
    storage.setItem(LOCAL_PAYMENT_SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage quota errors
  }
}

/**
 * Reads pricing plans from Local Mode storage.
 * Automatically migrates/overwrites older seed versions to the official 5-plan v2 schedule
 * (including Lifetime Key) while preserving Admin edits saved under v2.
 */
function readLocalPricingPlans(storage: StorageLike | null): PricingPlanRecord[] {
  if (!storage) return cloneOfficialPlans();
  try {
    const raw = storage.getItem(LOCAL_PRICING_PLANS_KEY);
    if (!raw) {
      const fresh = cloneOfficialPlans();
      writeLocalPricingPlans(storage, fresh);
      return fresh;
    }
    const parsed = JSON.parse(raw) as Partial<StoredLocalPricingEnvelope> | PricingPlanRecord[] | null;
    if (
      !parsed ||
      Array.isArray(parsed) ||
      typeof parsed !== 'object' ||
      parsed.version !== PRICING_SEED_VERSION ||
      !Array.isArray(parsed.plans) ||
      parsed.plans.length === 0
    ) {
      const migrated = cloneOfficialPlans();
      writeLocalPricingPlans(storage, migrated);
      return migrated;
    }

    // Ensure all 5 official IDs are present (if corrupted/partial, merge safely)
    const byId = new Map<string, PricingPlanRecord>();
    for (const p of parsed.plans) {
      if (p && typeof p.id === 'string' && typeof p.priceVnd === 'number') {
        byId.set(p.id, p);
      }
    }
    const officialIdsPresent = OFFICIAL_PRICING_PLANS.every((o) => byId.has(o.id));
    if (!officialIdsPresent) {
      const migrated = cloneOfficialPlans();
      writeLocalPricingPlans(storage, migrated);
      return migrated;
    }

    return [...byId.values()].sort((a, b) => a.sortOrder - b.sortOrder);
  } catch {
    const fresh = cloneOfficialPlans();
    writeLocalPricingPlans(storage, fresh);
    return fresh;
  }
}

function writeLocalPricingPlans(storage: StorageLike | null, plans: PricingPlanRecord[]): void {
  if (!storage) return;
  try {
    const envelope: StoredLocalPricingEnvelope = {
      version: PRICING_SEED_VERSION,
      plans: [...plans].sort((a, b) => a.sortOrder - b.sortOrder),
    };
    storage.setItem(LOCAL_PRICING_PLANS_KEY, JSON.stringify(envelope));
  } catch {
    // Ignore storage quota errors
  }
}

function readLocalPaymentOrders(storage: StorageLike | null): PaymentOrderRecord[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(LOCAL_PAYMENT_ORDERS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is PaymentOrderRecord =>
        Boolean(item && typeof item.id === 'string' && typeof item.orderCode === 'string')
    );
  } catch {
    return [];
  }
}

function writeLocalPaymentOrders(
  storage: StorageLike | null,
  orders: PaymentOrderRecord[]
): void {
  if (!storage) return;
  try {
    storage.setItem(
      LOCAL_PAYMENT_ORDERS_KEY,
      JSON.stringify(orders.slice(0, MAX_LOCAL_PAYMENT_ORDERS))
    );
  } catch {
    // Ignore storage quota errors
  }
}

function mapSupabasePaymentSettingsRow(row: Record<string, unknown>): PaymentSettings {
  const bankCode: VietQrBankCode = isValidVietQrBankCode(row.bank_code) ? row.bank_code : 'MB';
  return {
    id: String(row.id ?? 'default'),
    bankCode,
    accountNumber:
      typeof row.account_number === 'string' ? sanitizeBankAccountNumber(row.account_number) : '',
    accountName:
      typeof row.account_name === 'string' ? normalizeBankAccountName(row.account_name) : '',
    isEnabled: row.is_enabled !== false,
    updatedAt: typeof row.updated_at === 'string' ? row.updated_at : new Date().toISOString(),
    updatedBy: typeof row.updated_by === 'string' ? row.updated_by : null,
  };
}

function mapSupabasePricingPlanRow(row: Record<string, unknown>): PricingPlanRecord {
  const rawPlan = String(row.plan ?? 'pro');
  const plan: AccountPlan =
    rawPlan === 'agency' ? 'agency' : rawPlan === 'free' ? 'free' : 'pro';
  return {
    id: String(row.id ?? ''),
    name: String(row.name ?? ''),
    plan,
    durationDays: Math.max(1, Number(row.duration_days ?? 30) || 30),
    priceVnd: Math.max(1000, Number(row.price_vnd ?? 59000) || 59000),
    badge: typeof row.badge === 'string' ? row.badge : '',
    description: typeof row.description === 'string' ? row.description : '',
    isActive: row.is_active !== false,
    sortOrder: Number(row.sort_order ?? 0) || 0,
    updatedAt: typeof row.updated_at === 'string' ? row.updated_at : undefined,
  };
}

function mapSupabaseOrderRow(row: Record<string, unknown>): PaymentOrderRecord {
  const rawPlan = String(row.plan ?? 'pro');
  const plan: AccountPlan =
    rawPlan === 'agency' ? 'agency' : rawPlan === 'free' ? 'free' : 'pro';
  const rawStatus = String(row.status ?? 'pending');
  const status: PaymentOrderStatus =
    rawStatus === 'paid' ? 'paid' : rawStatus === 'expired' ? 'expired' : 'pending';
  return {
    id: String(row.id ?? ''),
    orderCode: String(row.order_code ?? ''),
    userId: String(row.user_id ?? ''),
    userEmail: String(row.user_email ?? ''),
    planId: String(row.plan_id ?? ''),
    planName: String(row.plan_name ?? ''),
    plan,
    durationDays: Math.max(1, Number(row.duration_days ?? 30) || 30),
    amountVnd: Math.max(0, Number(row.amount_vnd ?? 0) || 0),
    status,
    createdAt: typeof row.created_at === 'string' ? row.created_at : new Date().toISOString(),
    expiresAt: typeof row.expires_at === 'string' ? row.expires_at : new Date().toISOString(),
    paidAt: typeof row.paid_at === 'string' ? row.paid_at : null,
    approvedBy: typeof row.approved_by === 'string' ? row.approved_by : null,
  };
}

function mapSupabaseProfileRow(row: Record<string, unknown>): UserProfile {
  return normalizeUserProfileFields({
    id: String(row.id ?? row.user_id ?? ''),
    email: String(row.email ?? ''),
    fullName: typeof row.full_name === 'string' ? row.full_name : null,
    role: row.role,
    plan: row.plan,
    expiresAt: row.expires_at,
    status: row.status,
    createdAt: typeof row.created_at === 'string' ? row.created_at : null,
    authMode: 'supabase',
    activeSessionToken: row.active_session_token,
  });
}

// ============================================================================
// 1. PAYMENT SETTINGS & 5-PLAN PRICING
// ============================================================================

export async function fetchPaymentSettings(
  adapters?: AuthStorageAdapters
): Promise<PaymentSettings> {
  const mode = resolveActiveAuthMode(adapters);
  if (mode === 'supabase') {
    const supabase = getSupabaseClient();
    if (!supabase) return getDefaultPaymentSettings();
    try {
      const { data, error } = await supabase
        .from('payment_settings')
        .select('*')
        .eq('id', 'default')
        .maybeSingle();
      if (error || !data) return getDefaultPaymentSettings();
      return mapSupabasePaymentSettingsRow(data as Record<string, unknown>);
    } catch {
      return getDefaultPaymentSettings();
    }
  }
  return readLocalPaymentSettings(getLocalStorage(adapters));
}

export async function savePaymentSettings(
  adminUser: UserProfile,
  input: {
    bankCode: VietQrBankCode;
    accountNumber: string;
    accountName: string;
    isEnabled: boolean;
  },
  adapters?: AuthStorageAdapters
): Promise<PaymentServiceResult<PaymentSettings>> {
  if (adminUser.role !== 'admin') {
    return { ok: false, error: 'Yêu cầu quyền Quản trị viên để cấu hình tài khoản nhận tiền.' };
  }
  if (!isValidVietQrBankCode(input.bankCode)) {
    return { ok: false, error: 'Mã ngân hàng VietQR không hợp lệ.' };
  }
  const cleanAccountNumber = sanitizeBankAccountNumber(input.accountNumber);
  const cleanAccountName = normalizeBankAccountName(input.accountName);
  if (input.isEnabled && (!cleanAccountNumber || !cleanAccountName)) {
    return {
      ok: false,
      error: 'Vui lòng nhập đầy đủ Số tài khoản và Tên chủ tài khoản khi bật cổng VietQR.',
    };
  }

  const nowIso = new Date().toISOString();
  const next: PaymentSettings = {
    id: 'default',
    bankCode: input.bankCode,
    accountNumber: cleanAccountNumber,
    accountName: cleanAccountName,
    isEnabled: Boolean(input.isEnabled),
    updatedAt: nowIso,
    updatedBy: adminUser.email,
  };

  const mode: AuthBackendMode =
    adapters?.forceMode ?? adminUser.authMode ?? resolveActiveAuthMode(adapters);

  if (mode === 'supabase') {
    const supabase = getSupabaseClient();
    if (!supabase) return { ok: false, error: 'Chưa kết nối được máy chủ Supabase.' };
    const { error } = await supabase.from('payment_settings').upsert(
      {
        id: 'default',
        bank_code: next.bankCode,
        account_number: next.accountNumber,
        account_name: next.accountName,
        is_enabled: next.isEnabled,
        updated_by: adminUser.email,
        updated_at: nowIso,
      },
      { onConflict: 'id' }
    );
    if (error) {
      return { ok: false, error: error.message || 'Không thể lưu cấu hình VietQR.' };
    }
    return { ok: true, data: next, message: 'Đã lưu cấu hình ngân hàng VietQR.' };
  }

  writeLocalPaymentSettings(getLocalStorage(adapters), next);
  return { ok: true, data: next, message: 'Đã lưu cấu hình ngân hàng VietQR.' };
}

export async function fetchPricingPlans(
  options?: { includeInactive?: boolean },
  adapters?: AuthStorageAdapters
): Promise<PricingPlanRecord[]> {
  const includeInactive = options?.includeInactive ?? false;
  const mode = resolveActiveAuthMode(adapters);
  if (mode === 'supabase') {
    const supabase = getSupabaseClient();
    if (!supabase) {
      const fallback = cloneOfficialPlans();
      return includeInactive ? fallback : fallback.filter((p) => p.isActive);
    }
    try {
      let query = supabase
        .from('pricing_plans')
        .select('*')
        .order('sort_order', { ascending: true });
      if (!includeInactive) {
        query = query.eq('is_active', true);
      }
      const { data, error } = await query;
      if (error || !Array.isArray(data) || data.length === 0) {
        const fallback = cloneOfficialPlans();
        return includeInactive ? fallback : fallback.filter((p) => p.isActive);
      }
      return data.map((r) => mapSupabasePricingPlanRow(r as Record<string, unknown>));
    } catch {
      const fallback = cloneOfficialPlans();
      return includeInactive ? fallback : fallback.filter((p) => p.isActive);
    }
  }

  const allPlans = readLocalPricingPlans(getLocalStorage(adapters));
  return includeInactive ? allPlans : allPlans.filter((p) => p.isActive);
}

export async function savePricingPlans(
  adminUser: UserProfile,
  plans: PricingPlanRecord[],
  adapters?: AuthStorageAdapters
): Promise<PaymentServiceResult<PricingPlanRecord[]>> {
  if (adminUser.role !== 'admin') {
    return { ok: false, error: 'Yêu cầu quyền Quản trị viên để chỉnh sửa bảng giá.' };
  }
  if (!Array.isArray(plans) || plans.length === 0) {
    return { ok: false, error: 'Danh sách gói cước không hợp lệ.' };
  }

  const nowIso = new Date().toISOString();
  const sanitized: PricingPlanRecord[] = plans.map((p, idx) => ({
    ...p,
    name: p.name.trim().slice(0, 60) || `Gói ${idx + 1}`,
    durationDays: Math.max(1, Math.min(LIFETIME_DURATION_DAYS, Math.floor(p.durationDays || 30))),
    priceVnd: Math.max(1000, Math.round(p.priceVnd || 59000)),
    badge: (p.badge || '').trim().slice(0, 40),
    description: (p.description || '').trim().slice(0, 240),
    isActive: Boolean(p.isActive),
    sortOrder: typeof p.sortOrder === 'number' ? p.sortOrder : idx + 1,
    updatedAt: nowIso,
  }));

  const mode: AuthBackendMode =
    adapters?.forceMode ?? adminUser.authMode ?? resolveActiveAuthMode(adapters);

  if (mode === 'supabase') {
    const supabase = getSupabaseClient();
    if (!supabase) return { ok: false, error: 'Chưa kết nối được máy chủ Supabase.' };
    const rows = sanitized.map((p) => ({
      id: p.id,
      name: p.name,
      plan: p.plan,
      duration_days: p.durationDays,
      price_vnd: p.priceVnd,
      badge: p.badge,
      description: p.description,
      is_active: p.isActive,
      sort_order: p.sortOrder,
      updated_at: nowIso,
    }));
    const { error } = await supabase
      .from('pricing_plans')
      .upsert(rows, { onConflict: 'id' });
    if (error) {
      return { ok: false, error: error.message || 'Không thể lưu bảng giá lên Supabase.' };
    }
    return { ok: true, data: sanitized, message: 'Đã cập nhật bảng giá 5 gói cước.' };
  }

  writeLocalPricingPlans(getLocalStorage(adapters), sanitized);
  return { ok: true, data: sanitized, message: 'Đã cập nhật bảng giá 5 gói cước.' };
}

// ============================================================================
// 2. CUSTOMER VIETQR ORDER CREATION, POLLING & REALTIME SUBSCRIPTION
// ============================================================================

export async function createPaymentOrder(
  user: UserProfile,
  planId: string,
  adapters?: AuthStorageAdapters
): Promise<PaymentServiceResult<PaymentOrderRecord>> {
  const mode: AuthBackendMode =
    adapters?.forceMode ?? user.authMode ?? resolveActiveAuthMode(adapters);

  if (mode === 'supabase') {
    const supabase = getSupabaseClient();
    if (!supabase) return { ok: false, error: 'Chưa kết nối được máy chủ Supabase.' };
    const { data, error } = await supabase.rpc('create_payment_order', {
      p_plan_id: planId,
    });
    if (error) {
      return { ok: false, error: error.message || 'Không thể khởi tạo đơn thanh toán VietQR.' };
    }
    const payload = (data && typeof data === 'object' ? data : {}) as {
      ok?: boolean;
      error?: string;
      order?: Record<string, unknown>;
    };
    if (!payload.ok || !payload.order) {
      return {
        ok: false,
        error: payload.error || 'Không thể khởi tạo đơn thanh toán VietQR.',
      };
    }
    return {
      ok: true,
      data: mapSupabaseOrderRow(payload.order),
      message: 'Đã tạo mã QR thanh toán thành công.',
    };
  }

  // Local Demo Mode
  const storage = getLocalStorage(adapters);
  const settings = readLocalPaymentSettings(storage);
  if (!settings.isEnabled || !settings.accountNumber) {
    return {
      ok: false,
      error:
        'Cổng thanh toán VietQR chưa được cấu hình số tài khoản. Quản trị viên hãy thiết lập trong Bảng điều khiển Admin → Thanh toán VietQR.',
    };
  }

  const plans = readLocalPricingPlans(storage);
  const selectedPlan = plans.find((p) => p.id === planId && p.isActive);
  if (!selectedPlan) {
    return { ok: false, error: 'Gói cước không tồn tại hoặc đang tạm ngưng.' };
  }

  const existingOrders = readLocalPaymentOrders(storage);
  const usedCodes = new Set(existingOrders.map((o) => o.orderCode));
  let orderCode = generatePaymentOrderCode();
  let guard = 0;
  while (usedCodes.has(orderCode) && guard < 20) {
    orderCode = generatePaymentOrderCode();
    guard++;
  }

  const nowMs = Date.now();
  const order: PaymentOrderRecord = {
    id: `ord_${nowMs}_${generateRandomHex(4)}`,
    orderCode,
    userId: user.id,
    userEmail: user.email,
    planId: selectedPlan.id,
    planName: selectedPlan.name,
    plan: selectedPlan.plan,
    durationDays: selectedPlan.durationDays,
    amountVnd: selectedPlan.priceVnd,
    status: 'pending',
    createdAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + PAYMENT_ORDER_TTL_MS).toISOString(),
    paidAt: null,
    approvedBy: null,
  };

  writeLocalPaymentOrders(storage, [order, ...existingOrders]);
  return { ok: true, data: order, message: 'Đã tạo mã QR thanh toán thành công.' };
}

export async function fetchUserPaymentOrders(
  user: UserProfile,
  adapters?: AuthStorageAdapters
): Promise<PaymentOrderRecord[]> {
  const mode: AuthBackendMode =
    adapters?.forceMode ?? user.authMode ?? resolveActiveAuthMode(adapters);

  if (mode === 'supabase') {
    const supabase = getSupabaseClient();
    if (!supabase) return [];
    try {
      const { data, error } = await supabase
        .from('payment_orders')
        .select('*')
        .eq('user_id', user.id)
        .order('created_at', { ascending: false })
        .limit(20);
      if (error || !Array.isArray(data)) return [];
      return data.map((r) => mapSupabaseOrderRow(r as Record<string, unknown>));
    } catch {
      return [];
    }
  }

  return readLocalPaymentOrders(getLocalStorage(adapters))
    .filter((o) => o.userId === user.id)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .slice(0, 20);
}

export async function checkOrderPaymentStatus(
  user: UserProfile,
  orderId: string,
  adapters?: AuthStorageAdapters
): Promise<{ order: PaymentOrderRecord | null; refreshedProfile?: UserProfile }> {
  const mode: AuthBackendMode =
    adapters?.forceMode ?? user.authMode ?? resolveActiveAuthMode(adapters);

  if (mode === 'supabase') {
    const supabase = getSupabaseClient();
    if (!supabase) return { order: null };
    try {
      const { data: orderRow } = await supabase
        .from('payment_orders')
        .select('*')
        .eq('id', orderId)
        .eq('user_id', user.id)
        .maybeSingle();
      if (!orderRow) return { order: null };
      const order = mapSupabaseOrderRow(orderRow as Record<string, unknown>);
      if (order.status === 'paid') {
        const { data: profRow } = await supabase
          .from('profiles')
          .select('id, email, full_name, role, plan, expires_at, status, active_session_token, created_at')
          .eq('id', user.id)
          .maybeSingle();
        return {
          order,
          refreshedProfile: profRow
            ? mapSupabaseProfileRow(profRow as Record<string, unknown>)
            : undefined,
        };
      }
      return { order };
    } catch {
      return { order: null };
    }
  }

  const storage = getLocalStorage(adapters);
  const order =
    readLocalPaymentOrders(storage).find((o) => o.id === orderId && o.userId === user.id) ?? null;
  if (!order) return { order: null };
  if (order.status === 'paid') {
    const acc = readLocalAccounts(storage).find((a) => a.id === user.id);
    return {
      order,
      refreshedProfile: acc ? mapLocalAccountToProfile(acc) : undefined,
    };
  }
  return { order };
}

/**
 * Subscribes to Supabase Realtime UPDATE events on `public.payment_orders` for a specific order.
 * Returns a clean unsubscribe callback. In Local Mode, returns a no-op cleanup.
 */
export function subscribeToPaymentOrderPaid(
  orderId: string,
  authMode: AuthBackendMode,
  onOrderPaid: (paidOrder: PaymentOrderRecord) => void
): () => void {
  if (authMode !== 'supabase') {
    return () => {};
  }
  const supabase = getSupabaseClient();
  if (!supabase) return () => {};

  try {
    const channel = supabase
      .channel(`payment_order_watch_${orderId}`)
      .on(
        'postgres_changes',
        {
          event: 'UPDATE',
          schema: 'public',
          table: 'payment_orders',
          filter: `id=eq.${orderId}`,
        },
        (payload) => {
          try {
            const nextRow = payload.new as Record<string, unknown> | null;
            if (!nextRow) return;
            const mapped = mapSupabaseOrderRow(nextRow);
            if (mapped.status === 'paid') {
              onOrderPaid(mapped);
            }
          } catch {
            // Ignore malformed realtime payload
          }
        }
      )
      .subscribe();

    return () => {
      try {
        void supabase.removeChannel(channel);
      } catch {
        // Ignore cleanup errors
      }
    };
  } catch {
    return () => {};
  }
}

// ============================================================================
// 3. LOCAL DEMO SIMULATION & ADMIN ORDER MANAGEMENT
// ============================================================================

function settleLocalOrder(
  storage: StorageLike | null,
  orderId: string,
  approvedByLabel: string
): PaymentServiceResult<OrderApprovalOutcome> {
  const orders = readLocalPaymentOrders(storage);
  const orderIdx = orders.findIndex((o) => o.id === orderId);
  if (orderIdx === -1) {
    return { ok: false, error: 'Không tìm thấy đơn hàng thanh toán.' };
  }
  const targetOrder = orders[orderIdx];
  if (targetOrder.status === 'paid') {
    return { ok: false, error: 'Đơn hàng này đã được thanh toán trước đó.' };
  }

  const accounts = readLocalAccounts(storage);
  const accIdx = accounts.findIndex((a) => a.id === targetOrder.userId);
  if (accIdx === -1) {
    return { ok: false, error: 'Không tìm thấy tài khoản khách hàng.' };
  }

  const account = accounts[accIdx];
  const nowIso = new Date().toISOString();
  const nextExpiryIso = computeExtendedExpiryIso(account.expiresAt, targetOrder.durationDays);
  const nextPlan: AccountPlan =
    targetOrder.plan === 'agency'
      ? 'agency'
      : account.plan === 'agency' && account.expiresAt && Date.parse(account.expiresAt) > Date.now()
        ? 'agency'
        : targetOrder.plan;

  const updatedOrder: PaymentOrderRecord = {
    ...targetOrder,
    status: 'paid',
    paidAt: nowIso,
    approvedBy: approvedByLabel,
  };
  const nextOrders = [...orders];
  nextOrders[orderIdx] = updatedOrder;
  writeLocalPaymentOrders(storage, nextOrders);

  const nextAccounts = [...accounts];
  nextAccounts[accIdx] = {
    ...account,
    plan: nextPlan,
    expiresAt: nextExpiryIso,
  };
  writeLocalAccounts(storage, nextAccounts);

  const updatedProfile = mapLocalAccountToProfile(nextAccounts[accIdx]);
  const isLifetime = targetOrder.durationDays >= LIFETIME_DURATION_DAYS;
  return {
    ok: true,
    data: { order: updatedOrder, updatedProfile },
    message: isLifetime
      ? `Đã kích hoạt thành công gói ${nextPlan.toUpperCase()} Vĩnh viễn (${updatedOrder.orderCode})!`
      : `Đã kích hoạt thành công gói ${updatedOrder.planName} (+${updatedOrder.durationDays} ngày)!`,
  };
}

/**
 * Local Demo Mode ONLY: Simulates an incoming bank webhook matching the order code,
 * marking the order paid and upgrading the user's account live.
 */
export async function simulateLocalOrderPayment(
  user: UserProfile,
  orderId: string,
  adapters?: AuthStorageAdapters
): Promise<PaymentServiceResult<OrderApprovalOutcome>> {
  const mode: AuthBackendMode =
    adapters?.forceMode ?? user.authMode ?? resolveActiveAuthMode(adapters);
  if (mode !== 'local') {
    return {
      ok: false,
      error: 'Tính năng giả lập chuyển khoản chỉ khả dụng ở Chế độ Demo Cục bộ.',
    };
  }
  return settleLocalOrder(getLocalStorage(adapters), orderId, 'demo_auto_webhook');
}

export async function fetchAdminPaymentOrders(
  adminUser: UserProfile,
  adapters?: AuthStorageAdapters
): Promise<PaymentServiceResult<PaymentOrderRecord[]>> {
  if (adminUser.role !== 'admin') {
    return { ok: false, error: 'Truy cập bị từ chối: yêu cầu quyền Quản trị viên.' };
  }

  const mode: AuthBackendMode =
    adapters?.forceMode ?? adminUser.authMode ?? resolveActiveAuthMode(adapters);

  if (mode === 'supabase') {
    const supabase = getSupabaseClient();
    if (!supabase) return { ok: false, error: 'Chưa kết nối được máy chủ Supabase.' };
    try {
      const { data, error } = await supabase
        .from('payment_orders')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(200);
      if (error) {
        return { ok: false, error: error.message || 'Không thể tải danh sách đơn thanh toán.' };
      }
      const mapped = Array.isArray(data)
        ? data.map((r) => mapSupabaseOrderRow(r as Record<string, unknown>))
        : [];
      return { ok: true, data: mapped };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Không thể tải đơn thanh toán.',
      };
    }
  }

  const orders = readLocalPaymentOrders(getLocalStorage(adapters)).sort(
    (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)
  );
  return { ok: true, data: orders };
}

export async function adminApprovePaymentOrder(
  adminUser: UserProfile,
  orderId: string,
  adapters?: AuthStorageAdapters
): Promise<PaymentServiceResult<OrderApprovalOutcome>> {
  if (adminUser.role !== 'admin') {
    return { ok: false, error: 'Truy cập bị từ chối: yêu cầu quyền Quản trị viên.' };
  }

  const mode: AuthBackendMode =
    adapters?.forceMode ?? adminUser.authMode ?? resolveActiveAuthMode(adapters);

  if (mode === 'supabase') {
    const supabase = getSupabaseClient();
    if (!supabase) return { ok: false, error: 'Chưa kết nối được máy chủ Supabase.' };
    const { data, error } = await supabase.rpc('admin_approve_order', {
      p_order_id: orderId,
    });
    if (error) {
      return { ok: false, error: error.message || 'Không thể duyệt đơn hàng.' };
    }
    const payload = (data && typeof data === 'object' ? data : {}) as {
      ok?: boolean;
      error?: string;
      order?: Record<string, unknown>;
      profile?: Record<string, unknown>;
    };
    if (!payload.ok || !payload.order) {
      return { ok: false, error: payload.error || 'Duyệt đơn thất bại.' };
    }
    const order = mapSupabaseOrderRow(payload.order);
    const updatedProfile = payload.profile
      ? mapSupabaseProfileRow(payload.profile)
      : undefined;
    return {
      ok: true,
      data: { order, updatedProfile },
      message: `Đã duyệt tay đơn ${order.orderCode} và gia hạn cho ${order.userEmail}.`,
    };
  }

  const res = settleLocalOrder(getLocalStorage(adapters), orderId, adminUser.email);
  if (res.ok && res.data) {
    return {
      ...res,
      message: `Đã duyệt tay đơn ${res.data.order.orderCode} và kích hoạt cho ${res.data.order.userEmail}.`,
    };
  }
  return res;
}
