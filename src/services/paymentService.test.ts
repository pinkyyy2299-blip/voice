import test from 'node:test';
import assert from 'node:assert/strict';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  mapLocalAccountToProfile,
  readLocalAccounts,
  signUpAccount,
  writeLocalAccounts,
  type AuthStorageAdapters,
  type StorageLike,
} from './authService';
import {
  adminApprovePaymentOrder,
  createPaymentOrder,
  fetchAdminPaymentOrders,
  fetchPaymentSettings,
  fetchPricingPlans,
  fetchUserPaymentOrders,
  LOCAL_PRICING_PLANS_KEY,
  parsePaymentRpcPayload,
  savePaymentSettings,
  savePricingPlans,
  simulateLocalOrderPayment,
} from './paymentService';
import {
  computeRevenueSummary,
  evaluateCommercialAccess,
  isLifetimeExpiry,
  LIFETIME_DURATION_DAYS,
} from '../utils/commercialPlan';
import { clearDiagnosticLogs, getDiagnosticLogs } from '../utils/diagnosticsLog';

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => (map.has(k) ? map.get(k)! : null),
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

function makeAdapters(): AuthStorageAdapters {
  return {
    local: createMemoryStorage(),
    session: createMemoryStorage(),
    forceMode: 'local',
  };
}

test('paymentService: auto-migrates old local pricing seed to official 5-plan Plan A table (including Lifetime)', async () => {
  const adapters = makeAdapters();
  // Seed legacy outdated format
  adapters.local?.setItem(
    LOCAL_PRICING_PLANS_KEY,
    JSON.stringify([{ id: 'pro_30', name: 'Old Plan', priceVnd: 99000 }])
  );

  const plans = await fetchPricingPlans({ includeInactive: true }, adapters);
  assert.equal(plans.length, 5);
  assert.equal(plans[0].id, 'pro_30');
  assert.equal(plans[0].priceVnd, 69_000);
  assert.equal(plans[1].id, 'pro_90');
  assert.equal(plans[1].priceVnd, 179_000);
  assert.equal(plans[4].id, 'pro_lifetime');
  assert.equal(plans[4].durationDays, LIFETIME_DURATION_DAYS);
  assert.equal(plans[4].priceVnd, 1_499_000);
});

test('paymentService: Local Demo Mode works out of the box, supports Pro 6 Tháng + Key Vĩnh Viễn + repeat orders after 2 existing orders', async () => {
  const adapters = makeAdapters();

  // 1. Register two accounts (both default to standard 'user') and explicitly promote admin test fixture
  const adminSignUp = await signUpAccount(
    { email: 'admin@khmer.vn', password: 'password123', confirmPassword: 'password123' },
    adapters
  );
  assert.equal(adminSignUp.ok, true);
  assert.equal(adminSignUp.data?.role, 'user');
  const promoted = readLocalAccounts(adapters.local!).map((a) =>
    a.id === adminSignUp.data!.id ? { ...a, role: 'admin' as const, plan: 'pro' as const, expiresAt: null } : a
  );
  writeLocalAccounts(adapters.local!, promoted);
  const adminUser = mapLocalAccountToProfile(promoted.find((a) => a.id === adminSignUp.data!.id)!);
  assert.equal(adminUser.role, 'admin');

  const customerSignUp = await signUpAccount(
    { email: 'khach@khmer.vn', password: 'password123', confirmPassword: 'password123' },
    adapters
  );
  assert.equal(customerSignUp.ok, true);
  const customer = customerSignUp.data!;
  assert.equal(customer.role, 'user');

  // 2. Local Demo Mode ships with a clean default demo VietQR config so trial users can create QR immediately
  const defaultDemoSettings = await fetchPaymentSettings(adapters);
  assert.equal(defaultDemoSettings.isEnabled, true);
  assert.ok(defaultDemoSettings.accountNumber.length > 0);

  // 2b. When Admin explicitly disables VietQR, creating an order returns a clear Vietnamese error
  const disabledSave = await savePaymentSettings(
    adminUser,
    { bankCode: 'MB', accountNumber: '', accountName: '', isEnabled: false },
    adapters
  );
  assert.equal(disabledSave.ok, true);
  const whenDisabled = await createPaymentOrder(customer, 'pro_lifetime', adapters);
  assert.equal(whenDisabled.ok, false);
  assert.ok(whenDisabled.error?.includes('VietQR'));

  // 3. Non-admin cannot save bank settings
  const blockedSave = await savePaymentSettings(
    customer,
    { bankCode: 'MB', accountNumber: '111222333', accountName: 'Hacker', isEnabled: true },
    adapters
  );
  assert.equal(blockedSave.ok, false);

  // 4. Admin configures VietQR bank details & updates plan pricing
  const savedBank = await savePaymentSettings(
    adminUser,
    { bankCode: 'MB', accountNumber: '0988 123 456', accountName: 'Hà Mạnh Tùng', isEnabled: true },
    adapters
  );
  assert.equal(savedBank.ok, true);
  assert.equal(savedBank.data?.accountNumber, '0988123456');
  assert.equal(savedBank.data?.accountName, 'HA MANH TUNG');

  const fetchedSettings = await fetchPaymentSettings(adapters);
  assert.equal(fetchedSettings.bankCode, 'MB');
  assert.equal(fetchedSettings.accountNumber, '0988123456');

  const allPlans = await fetchPricingPlans({ includeInactive: true }, adapters);
  const savePlansRes = await savePricingPlans(adminUser, allPlans, adapters);
  assert.equal(savePlansRes.ok, true);

  // 5. Customer creates VietQR Lifetime order (1.499.000đ)
  const createdLife = await createPaymentOrder(customer, 'pro_lifetime', adapters);
  assert.equal(createdLife.ok, true);
  const lifeOrder = createdLife.data!;
  assert.ok(/^KVS[A-Z2-9]{7}$/.test(lifeOrder.orderCode));
  assert.equal(lifeOrder.amountVnd, 1_499_000);
  assert.equal(lifeOrder.durationDays, LIFETIME_DURATION_DAYS);
  assert.equal(lifeOrder.status, 'pending');

  // 6. Customer triggers Demo Mode payment simulation -> becomes PRO Vĩnh viễn immediately
  const simRes = await simulateLocalOrderPayment(customer, lifeOrder.id, adapters);
  assert.equal(simRes.ok, true);
  assert.equal(simRes.data?.order.status, 'paid');
  assert.ok(simRes.data?.updatedProfile);
  assert.equal(isLifetimeExpiry(simRes.data?.updatedProfile?.expiresAt), true);
  const liveAccess = evaluateCommercialAccess(simRes.data!.updatedProfile!);
  assert.equal(liveAccess.isLifetime, true);
  assert.equal(liveAccess.planDisplayLabel, 'PRO Vĩnh viễn');
  assert.equal(liveAccess.canExportMp4, true);

  // Double-simulation is rejected
  const doubleSim = await simulateLocalOrderPayment(customer, lifeOrder.id, adapters);
  assert.equal(doubleSim.ok, false);

  // 7. Customer creates a 2nd order (Pro 3 Tháng) and Admin manually approves it
  const created90 = await createPaymentOrder(customer, 'pro_90', adapters);
  assert.equal(created90.ok, true);
  const order90 = created90.data!;

  // Non-admin cannot manually approve
  const customerApprove = await adminApprovePaymentOrder(customer, order90.id, adapters);
  assert.equal(customerApprove.ok, false);

  const adminApprove = await adminApprovePaymentOrder(adminUser, order90.id, adapters);
  assert.equal(adminApprove.ok, true);
  assert.equal(adminApprove.data?.order.status, 'paid');
  assert.equal(adminApprove.data?.order.approvedBy, adminUser.email);

  // 8. Customer ALREADY has 2 orders in history -> creating 3rd order (Pro 6 Tháng - 299.000đ) succeeds with unique code
  const created180 = await createPaymentOrder(customer, 'pro_180', adapters);
  assert.equal(created180.ok, true);
  const order180 = created180.data!;
  assert.equal(order180.planId, 'pro_180');
  assert.equal(order180.amountVnd, 299_000);
  assert.equal(order180.durationDays, 180);
  assert.notEqual(order180.orderCode, lifeOrder.orderCode);
  assert.notEqual(order180.orderCode, order90.orderCode);

  // 9. Admin lists orders and verifies Revenue KPIs (2 paid + 1 pending)
  const adminOrdersRes = await fetchAdminPaymentOrders(adminUser, adapters);
  assert.equal(adminOrdersRes.ok, true);
  assert.equal(adminOrdersRes.data?.length, 3);

  const revenue = computeRevenueSummary(adminOrdersRes.data!);
  assert.equal(revenue.paidOrdersCount, 2);
  assert.equal(revenue.pendingOrdersCount, 1);
  assert.equal(revenue.totalRevenueVnd, 1_499_000 + 179_000);
  assert.equal(revenue.monthRevenueVnd, 1_499_000 + 179_000);

  // 10. Customer order history shows all 3 orders
  const userOrders = await fetchUserPaymentOrders(customer, adapters);
  assert.equal(userOrders.length, 3);
});

test('paymentService: Supabase createPaymentOrder & parsePaymentRpcPayload handle { success, message }, slim order hydration, 23505 retry, and diagnostic logging', async () => {
  clearDiagnosticLogs();

  // Unit-check parser directly across all supported RPC formats
  assert.equal(parsePaymentRpcPayload({ success: false, message: 'Vui lòng đăng nhập lại.' }).isSuccess, false);
  assert.equal(
    parsePaymentRpcPayload({ success: false, message: 'Vui lòng đăng nhập lại.' }).errorMessage,
    'Vui lòng đăng nhập lại.'
  );
  const flatParsed = parsePaymentRpcPayload({
    success: true,
    id: 'ord-flat-1',
    order_code: 'KVS2345678',
    plan_id: 'pro_180',
    amount_vnd: 299_000,
  });
  assert.equal(flatParsed.isSuccess, true);
  assert.equal(flatParsed.lookupOrderCode, 'KVS2345678');

  const trialUser = {
    id: 'uid-trial-001',
    email: 'trial@khmerstudio.vn',
    fullName: 'Trial User',
    role: 'user' as const,
    plan: 'free' as const,
    expiresAt: '2026-12-20T00:00:00Z',
    status: 'active' as const,
    createdAt: '2026-12-14T00:00:00Z',
    authMode: 'supabase' as const,
  };

  let rpcCallCount = 0;
  let rpcMode: 'success_nested' | 'success_slim' | 'fail_message' | 'retry_23505' = 'success_nested';

  const mockSupabase = {
    auth: {
      getSession: async () => ({
        data: {
          session: {
            access_token: 'mock-jwt-token',
            user: { id: 'uid-trial-001', email: 'trial@khmerstudio.vn' },
          },
        },
      }),
    },
    rpc: async (fnName: string, args: { p_plan_id?: string; p_order_id?: string }) => {
      rpcCallCount += 1;
      if (fnName === 'create_payment_order') {
        if (rpcMode === 'fail_message') {
          return { data: { success: false, message: 'Admin chưa cấu hình thông tin ngân hàng VietQR.' }, error: null };
        }
        if (rpcMode === 'retry_23505' && rpcCallCount === 1) {
          return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } };
        }
        if (rpcMode === 'success_slim') {
          return {
            data: { success: true, order_id: 'ord-life-99', order_code: 'KVSLIFE999' },
            error: null,
          };
        }
        return {
          data: {
            success: true,
            order: {
              id: 'ord-180-1',
              order_code: 'KVSPRO180A',
              user_id: 'uid-trial-001',
              user_email: 'trial@khmerstudio.vn',
              plan_id: args.p_plan_id || 'pro_180',
              plan_name: 'Pro 6 Tháng',
              plan: 'pro',
              duration_days: 180,
              amount_vnd: 299_000,
              status: 'pending',
              created_at: '2026-12-14T10:00:00Z',
              expires_at: '2026-12-14T10:15:00Z',
            },
          },
          error: null,
        };
      }
      if (fnName === 'admin_approve_order') {
        return {
          data: {
            success: true,
            order: {
              id: args.p_order_id,
              order_code: 'KVSPRO180A',
              user_id: 'uid-trial-001',
              user_email: 'trial@khmerstudio.vn',
              plan_id: 'pro_180',
              plan_name: 'Pro 6 Tháng',
              plan: 'pro',
              duration_days: 180,
              amount_vnd: 299_000,
              status: 'paid',
              paid_at: '2026-12-14T10:05:00Z',
              approved_by: 'admin@khmerstudio.vn',
            },
          },
          error: null,
        };
      }
      return { data: null, error: { message: 'unknown rpc' } };
    },
    from: (table: string) => ({
      select: () => ({
        eq: () => ({
          eq: () =>
            Promise.resolve({
              data:
                table === 'payment_orders'
                  ? [
                      {
                        id: 'ord-life-99',
                        order_code: 'KVSLIFE999',
                        user_id: 'uid-trial-001',
                        user_email: 'trial@khmerstudio.vn',
                        plan_id: 'pro_lifetime',
                        plan_name: 'Key Vĩnh Viễn',
                        plan: 'pro',
                        duration_days: LIFETIME_DURATION_DAYS,
                        amount_vnd: 1_499_000,
                        status: 'pending',
                        created_at: '2026-12-14T10:00:00Z',
                        expires_at: '2026-12-14T10:15:00Z',
                      },
                    ]
                  : [],
              error: null,
            }),
          maybeSingle: () =>
            Promise.resolve({
              data:
                table === 'profiles'
                  ? {
                      id: 'uid-trial-001',
                      email: 'trial@khmerstudio.vn',
                      full_name: 'Trial User',
                      role: 'user',
                      plan: 'pro',
                      expires_at: '2027-06-14T10:00:00Z',
                      status: 'active',
                    }
                  : null,
              error: null,
            }),
        }),
      }),
    }),
  } as unknown as SupabaseClient;

  // Case 1: Live Supabase `{ success: true, order: ... }` for Pro 6 Tháng
  rpcMode = 'success_nested';
  const res180 = await createPaymentOrder(trialUser, 'pro_180', {
    forceMode: 'supabase',
    supabaseClient: mockSupabase,
  });
  assert.equal(res180.ok, true);
  assert.equal(res180.data?.orderCode, 'KVSPRO180A');
  assert.equal(res180.data?.amountVnd, 299_000);
  assert.equal(res180.data?.durationDays, 180);

  // Case 2: Slim `{ success: true, order_id, order_code }` for Key Vĩnh Viễn hydrates full row from `payment_orders`
  rpcMode = 'success_slim';
  const resLife = await createPaymentOrder(trialUser, 'pro_lifetime', {
    forceMode: 'supabase',
    supabaseClient: mockSupabase,
  });
  assert.equal(resLife.ok, true);
  assert.equal(resLife.data?.orderCode, 'KVSLIFE999');
  assert.equal(resLife.data?.amountVnd, 1_499_000);
  assert.equal(resLife.data?.durationDays, LIFETIME_DURATION_DAYS);

  // Case 3: `{ success: false, message: '...' }` surfaces exact reason and writes to diagnostic logs
  rpcMode = 'fail_message';
  const resFail = await createPaymentOrder(trialUser, 'pro_180', {
    forceMode: 'supabase',
    supabaseClient: mockSupabase,
  });
  assert.equal(resFail.ok, false);
  assert.equal(resFail.error, 'Admin chưa cấu hình thông tin ngân hàng VietQR.');
  assert.ok(
    getDiagnosticLogs().some(
      (entry) =>
        entry.level === 'error' &&
        entry.category === 'supabase' &&
        entry.message.includes('VietQR')
    )
  );

  // Case 4: Duplicate key `23505` retries once cleanly and succeeds
  rpcCallCount = 0;
  rpcMode = 'retry_23505';
  const resRetry = await createPaymentOrder(trialUser, 'pro_180', {
    forceMode: 'supabase',
    supabaseClient: mockSupabase,
  });
  assert.equal(resRetry.ok, true);
  assert.equal(rpcCallCount, 2);

  // Case 5: adminApprovePaymentOrder accepts `{ success: true, order }` and hydrates refreshed profile
  const approveRes = await adminApprovePaymentOrder(
    { ...trialUser, role: 'admin', email: 'admin@khmerstudio.vn' },
    'ord-180-1',
    { forceMode: 'supabase', supabaseClient: mockSupabase }
  );
  assert.equal(approveRes.ok, true);
  assert.equal(approveRes.data?.order.status, 'paid');
  assert.equal(approveRes.data?.updatedProfile?.plan, 'pro');
});

