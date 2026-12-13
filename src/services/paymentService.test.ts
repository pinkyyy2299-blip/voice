import test from 'node:test';
import assert from 'node:assert/strict';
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

test('paymentService: auto-migrates old local pricing seed to official 5-plan v2 table (including Lifetime)', async () => {
  const adapters = makeAdapters();
  // Seed legacy outdated format
  adapters.local?.setItem(
    LOCAL_PRICING_PLANS_KEY,
    JSON.stringify([{ id: 'pro_30', name: 'Old Plan', priceVnd: 99000 }])
  );

  const plans = await fetchPricingPlans({ includeInactive: true }, adapters);
  assert.equal(plans.length, 5);
  assert.equal(plans[0].id, 'pro_30');
  assert.equal(plans[0].priceVnd, 59_000);
  assert.equal(plans[4].id, 'pro_lifetime');
  assert.equal(plans[4].durationDays, LIFETIME_DURATION_DAYS);
  assert.equal(plans[4].priceVnd, 1_499_000);
});

test('paymentService: end-to-end Admin bank config -> Customer VietQR Lifetime order -> Demo payment auto-unlock -> Admin manual approval', async () => {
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

  // 2. Creating order before bank account is configured should return a clear Vietnamese error
  const beforeConfig = await createPaymentOrder(customer, 'pro_lifetime', adapters);
  assert.equal(beforeConfig.ok, false);
  assert.ok(beforeConfig.error?.includes('VietQR'));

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

  // 5. Customer creates VietQR Lifetime order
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

  // 8. Admin lists orders and verifies Revenue KPIs
  const adminOrdersRes = await fetchAdminPaymentOrders(adminUser, adapters);
  assert.equal(adminOrdersRes.ok, true);
  assert.equal(adminOrdersRes.data?.length, 2);

  const revenue = computeRevenueSummary(adminOrdersRes.data!);
  assert.equal(revenue.paidOrdersCount, 2);
  assert.equal(revenue.pendingOrdersCount, 0);
  assert.equal(revenue.totalRevenueVnd, 1_499_000 + 159_000);
  assert.equal(revenue.monthRevenueVnd, 1_499_000 + 159_000);

  // 9. Customer order history shows both orders
  const userOrders = await fetchUserPaymentOrders(customer, adapters);
  assert.equal(userOrders.length, 2);
});
