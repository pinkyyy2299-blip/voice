import test from 'node:test';
import assert from 'node:assert/strict';
import type { LicenseKeyRecord, PaymentOrderRecord, UserProfile } from '../types';
import {
  AUTHOR_SUPPORT_NAME,
  AUTHOR_SUPPORT_TELEGRAM_URL,
  AUTHOR_SUPPORT_ZALO_URL,
  buildUnusedLicenseKeysCsv,
  buildVietQrImageUrl,
  checkVideoDurationAllowance,
  computeAdminOverviewStats,
  computeExtendedExpiryIso,
  computeRevenueSummary,
  computeTrialExpiryIso,
  escapeCsvCell,
  evaluateCommercialAccess,
  formatDurationLabel,
  formatVnd,
  FREE_TRIAL_DAYS,
  FREE_TRIAL_MAX_VIDEO_SEC,
  generateLicenseCode,
  generatePaymentOrderCode,
  getEffectiveOrderStatus,
  isLifetimeExpiry,
  isValidLicenseCodeFormat,
  LIFETIME_DURATION_DAYS,
  matchesAdminAccountFilter,
  normalizeBankAccountName,
  normalizeLicenseCode,
  OFFICIAL_PRICING_PLANS,
  requiresSingleActiveSession,
} from './commercialPlan';

function makeUser(overrides: Partial<UserProfile> = {}): UserProfile {
  return {
    id: 'u1',
    email: 'user@studio.vn',
    fullName: 'user',
    role: 'user',
    plan: 'free',
    expiresAt: computeTrialExpiryIso(Date.parse('2026-12-10T00:00:00Z')),
    status: 'active',
    createdAt: '2026-12-10T00:00:00Z',
    authMode: 'local',
    ...overrides,
  };
}

test('commercialPlan: Free 3-day trial unlocks 100% Pro features (unlimited video, MP4 export, auto-save) while active', () => {
  const nowMs = Date.parse('2026-12-11T00:00:00Z'); // 2 days left
  const freeUser = makeUser({
    plan: 'free',
    expiresAt: '2026-12-13T00:00:00Z',
  });
  const access = evaluateCommercialAccess(freeUser, nowMs);

  assert.equal(access.isTrialActive, true);
  assert.equal(access.isExpired, false);
  assert.equal(access.isLifetime, false);
  assert.equal(access.daysRemaining, 2);
  assert.equal(access.isExpiringSoon, true);
  assert.equal(access.maxVideoDurationSec, null);
  assert.equal(access.canCreateNewContent, true);
  assert.equal(access.canExportMp4, true);
  assert.equal(access.canUseAutoSaveFolder, true);
  assert.equal(access.requiresSingleSession, true);
  assert.equal(access.planDisplayLabel, 'Gói Dùng thử (còn 2 ngày)');

  assert.equal(checkVideoDurationAllowance(55, access).allowed, true);
  assert.equal(checkVideoDurationAllowance(600, access).allowed, true);
  assert.equal(FREE_TRIAL_MAX_VIDEO_SEC, 60);
});

test('commercialPlan: Lifetime expiry (>50 years / 36500 days) displays PRO Vĩnh viễn and is excluded from expiring_soon', () => {
  const nowMs = Date.parse('2026-12-10T00:00:00Z');
  const lifetimeIso = computeExtendedExpiryIso(null, LIFETIME_DURATION_DAYS, nowMs);
  assert.equal(isLifetimeExpiry(lifetimeIso, undefined, nowMs), true);
  assert.equal(isLifetimeExpiry(null, LIFETIME_DURATION_DAYS, nowMs), true);
  assert.equal(isLifetimeExpiry('2027-12-10T00:00:00Z', 365, nowMs), false);

  const lifetimeUser = makeUser({
    plan: 'pro',
    expiresAt: lifetimeIso,
  });
  const access = evaluateCommercialAccess(lifetimeUser, nowMs);
  assert.equal(access.isLifetime, true);
  assert.equal(access.isPaidActive, true);
  assert.equal(access.isExpired, false);
  assert.equal(access.isExpiringSoon, false);
  assert.equal(access.daysRemaining, null);
  assert.equal(access.expiresAtFormatted, 'Vĩnh viễn');
  assert.equal(access.planDisplayLabel, 'PRO Vĩnh viễn');
  assert.equal(matchesAdminAccountFilter(lifetimeUser, 'expiring_soon', nowMs), false);
  assert.equal(matchesAdminAccountFilter(lifetimeUser, 'paid_active', nowMs), true);
});

test('commercialPlan: Official 5 pricing plans match exact Plan A business schedule', () => {
  assert.equal(OFFICIAL_PRICING_PLANS.length, 5);
  assert.deepEqual(
    OFFICIAL_PRICING_PLANS.map((p) => [p.id, p.durationDays, p.priceVnd, p.badge]),
    [
      ['pro_30', 30, 69_000, ''],
      ['pro_90', 90, 179_000, 'Tiết kiệm 13%'],
      ['pro_180', 180, 299_000, 'Bán chạy · -28%'],
      ['pro_365', 365, 499_000, 'Tiết kiệm 40%'],
      ['pro_lifetime', 36_500, 1_499_000, 'Mua 1 lần'],
    ]
  );
  assert.equal(formatVnd(1_499_000), '1.499.000đ');
  assert.equal(formatVnd(69_000), '69.000đ');
  assert.equal(formatDurationLabel(36_500), 'Vĩnh viễn');
});

test('commercialPlan: VietQR order code generator, bank name normalizer, and URL builder', () => {
  for (let i = 0; i < 30; i++) {
    const code = generatePaymentOrderCode();
    assert.ok(/^KVS[A-Z2-9]{7}$/.test(code), `Invalid order code: ${code}`);
    assert.equal(/[0O1I]/.test(code.slice(3)), false, `Ambiguous char in ${code}`);
  }

  assert.equal(normalizeBankAccountName('Hà Mạnh Tùng'), 'HA MANH TUNG');
  assert.equal(normalizeBankAccountName('  Đỗ   Nguyễn   Văn  Đức!@#  '), 'DO NGUYEN VAN DUC');

  const qrUrl = buildVietQrImageUrl({
    bankCode: 'MB',
    accountNumber: '0987 654 321',
    accountName: 'Hà Mạnh Tùng',
    amountVnd: 1_499_000,
    orderCode: 'KVS2345ABC',
  });
  assert.ok(qrUrl);
  assert.ok(qrUrl.startsWith('https://img.vietqr.io/image/MB-0987654321-compact2.png?'));
  assert.ok(qrUrl.includes('amount=1499000'));
  assert.ok(qrUrl.includes('addInfo=KVS2345ABC'));
  assert.ok(qrUrl.includes('accountName=HA+MANH+TUNG') || qrUrl.includes('accountName=HA%20MANH%20TUNG'));

  assert.equal(
    buildVietQrImageUrl({
      bankCode: 'INVALID',
      accountNumber: '123456',
      accountName: 'TEST',
      amountVnd: 59_000,
      orderCode: 'KVS2345ABC',
    }),
    null
  );
});

test('commercialPlan: Expired non-admin account locks creation buttons while admin never expires', () => {
  const nowMs = Date.parse('2026-12-20T00:00:00Z');
  const expiredUser = makeUser({
    plan: 'free',
    expiresAt: '2026-12-15T00:00:00Z',
  });
  const access = evaluateCommercialAccess(expiredUser, nowMs);

  assert.equal(access.isExpired, true);
  assert.equal(access.isTrialActive, false);
  assert.equal(access.isLocked, false);
  assert.equal(access.canCreateNewContent, false);
  assert.equal(access.canExportMp4, false);
  assert.equal(access.canUseAutoSaveFolder, false);
  assert.equal(access.expiresAtFormatted, '15/12/2026');
  assert.equal(checkVideoDurationAllowance(30, access).allowed, false);

  const lockedUser = makeUser({
    plan: 'free',
    status: 'locked',
    expiresAt: '2026-12-25T00:00:00Z',
  });
  const lockedAccess = evaluateCommercialAccess(lockedUser, nowMs);
  assert.equal(lockedAccess.isLocked, true);
  assert.equal(lockedAccess.canCreateNewContent, false);
  assert.equal(lockedAccess.canExportMp4, false);
  assert.equal(lockedAccess.canUseAutoSaveFolder, false);

  const adminUser = makeUser({
    role: 'admin',
    plan: 'free',
    status: 'locked',
    expiresAt: '2020-01-01T00:00:00Z',
  });
  const adminAccess = evaluateCommercialAccess(adminUser, nowMs);
  assert.equal(adminAccess.isAdmin, true);
  assert.equal(adminAccess.isLocked, false);
  assert.equal(adminAccess.isExpired, false);
  assert.equal(adminAccess.canCreateNewContent, true);
  assert.equal(adminAccess.canExportMp4, true);
  assert.equal(adminAccess.canUseAutoSaveFolder, true);
  assert.equal(adminAccess.maxVideoDurationSec, null);
  assert.equal(adminAccess.requiresSingleSession, false);
  assert.equal(adminAccess.planDisplayLabel, 'Quản trị viên (Admin)');
  assert.equal(adminAccess.expiresAtFormatted, 'Vĩnh viễn');

  const proNullExpiry = evaluateCommercialAccess(
    makeUser({ plan: 'pro', expiresAt: null }),
    nowMs
  );
  assert.equal(proNullExpiry.isLifetime, true);
  assert.equal(proNullExpiry.isExpired, false);
  assert.equal(proNullExpiry.expiresAtFormatted, 'Vĩnh viễn');
  assert.equal(proNullExpiry.planDisplayLabel, 'PRO Vĩnh viễn');

  const agencyNullExpiry = evaluateCommercialAccess(
    makeUser({ plan: 'agency', expiresAt: null }),
    nowMs
  );
  assert.equal(agencyNullExpiry.isLifetime, true);
  assert.equal(agencyNullExpiry.isExpired, false);
  assert.equal(agencyNullExpiry.expiresAtFormatted, 'Vĩnh viễn');
  assert.equal(agencyNullExpiry.planDisplayLabel, 'AGENCY Vĩnh viễn');
});

test('commercialPlan: Single Active Session applies strictly to Free & Pro, NOT Agency or Admin', () => {
  assert.equal(requiresSingleActiveSession({ role: 'user', plan: 'free' }), true);
  assert.equal(requiresSingleActiveSession({ role: 'user', plan: 'pro' }), true);
  assert.equal(requiresSingleActiveSession({ role: 'user', plan: 'agency' }), false);
  assert.equal(requiresSingleActiveSession({ role: 'admin', plan: 'free' }), false);
  assert.equal(requiresSingleActiveSession({ role: 'admin', plan: 'pro' }), false);
});

test('commercialPlan: computeExtendedExpiryIso adds days from future expiry or from now if expired', () => {
  const nowMs = Date.parse('2026-12-10T00:00:00Z');
  const futureRes = computeExtendedExpiryIso('2026-12-20T00:00:00Z', 30, nowMs);
  assert.equal(futureRes.slice(0, 10), '2027-01-19');

  const expiredRes = computeExtendedExpiryIso('2026-12-01T00:00:00Z', 30, nowMs);
  assert.equal(expiredRes.slice(0, 10), '2027-01-09');

  const nullRes = computeExtendedExpiryIso(null, FREE_TRIAL_DAYS, nowMs);
  assert.equal(nullRes.slice(0, 10), '2026-12-13');
});

test('commercialPlan: license code generator emits KHMER-PRO, KHMER-AGENCY, and KHMER-LIFE without ambiguous chars', () => {
  for (let i = 0; i < 30; i++) {
    const proCode = generateLicenseCode('pro', 30);
    const agencyCode = generateLicenseCode('agency', 90);
    const lifeCode = generateLicenseCode('pro', LIFETIME_DURATION_DAYS);
    assert.ok(proCode.startsWith('KHMER-PRO-'));
    assert.ok(agencyCode.startsWith('KHMER-AGENCY-'));
    assert.ok(lifeCode.startsWith('KHMER-LIFE-'));
    assert.equal(isValidLicenseCodeFormat(proCode), true);
    assert.equal(isValidLicenseCodeFormat(agencyCode), true);
    assert.equal(isValidLicenseCodeFormat(lifeCode), true);

    assert.equal(/[0O1IL]/.test(proCode.slice('KHMER-PRO-'.length)), false);
    assert.equal(/[0O1IL]/.test(agencyCode.slice('KHMER-AGENCY-'.length)), false);
    assert.equal(/[0O1IL]/.test(lifeCode.slice('KHMER-LIFE-'.length)), false);
  }

  assert.equal(normalizeLicenseCode('  khmer-life-ab23-cd45  '), 'KHMER-LIFE-AB23-CD45');
  assert.equal(isValidLicenseCodeFormat('khmer-life-ab23-cd45'), true);
  assert.equal(isValidLicenseCodeFormat('INVALID-KEY'), false);
});

test('commercialPlan: CSV export escapes spreadsheet formula injection and prints Vĩnh viễn for lifetime keys', () => {
  assert.equal(escapeCsvCell('=CMD()'), "'=CMD()");
  assert.equal(escapeCsvCell('+123'), "'+123");
  assert.equal(escapeCsvCell('Đại lý, "A"'), '"Đại lý, ""A"""');

  const records: LicenseKeyRecord[] = [
    {
      id: 'k1',
      code: 'KHMER-LIFE-AB23-CD45',
      plan: 'pro',
      durationDays: LIFETIME_DURATION_DAYS,
      note: '=HYPERLINK("bad")',
      isUsed: false,
      createdAt: '2026-12-10T08:00:00Z',
    },
    {
      id: 'k2',
      code: 'KHMER-PRO-EF67-GH89',
      plan: 'pro',
      durationDays: 30,
      note: 'Already used',
      isUsed: true,
      createdAt: '2026-12-10T08:00:00Z',
    },
  ];
  const csv = buildUnusedLicenseKeysCsv(records);
  assert.ok(csv.includes('KHMER-LIFE-AB23-CD45'));
  assert.ok(csv.includes('Vĩnh viễn'));
  assert.equal(csv.includes('KHMER-PRO-EF67-GH89'), false);
  assert.ok(csv.includes("'=HYPERLINK"));
});

test('commercialPlan: computeRevenueSummary calculates monthly & lifetime totals and excludes expired pending', () => {
  const nowMs = Date.parse('2026-12-13T10:00:00Z');
  const orders: PaymentOrderRecord[] = [
    {
      id: 'o1',
      orderCode: 'KVSAAAA234',
      userId: 'u1',
      userEmail: 'a@test.vn',
      planId: 'pro_30',
      planName: 'Pro 1 Tháng',
      plan: 'pro',
      durationDays: 30,
      amountVnd: 59_000,
      status: 'paid',
      createdAt: '2026-11-20T08:00:00Z',
      expiresAt: '2026-11-20T08:15:00Z',
      paidAt: '2026-11-20T08:02:00Z',
    },
    {
      id: 'o2',
      orderCode: 'KVSBBBB234',
      userId: 'u2',
      userEmail: 'b@test.vn',
      planId: 'pro_lifetime',
      planName: 'Key Vĩnh Viễn',
      plan: 'pro',
      durationDays: LIFETIME_DURATION_DAYS,
      amountVnd: 1_499_000,
      status: 'paid',
      createdAt: '2026-12-12T08:00:00Z',
      expiresAt: '2026-12-12T08:15:00Z',
      paidAt: '2026-12-12T08:01:00Z',
    },
    {
      id: 'o3',
      orderCode: 'KVSCCCC234',
      userId: 'u3',
      userEmail: 'c@test.vn',
      planId: 'pro_180',
      planName: 'Pro 6 Tháng',
      plan: 'pro',
      durationDays: 180,
      amountVnd: 299_000,
      status: 'pending',
      createdAt: '2026-12-13T09:55:00Z',
      expiresAt: '2026-12-13T10:10:00Z', // still active pending
    },
    {
      id: 'o4',
      orderCode: 'KVSDDDD234',
      userId: 'u4',
      userEmail: 'd@test.vn',
      planId: 'pro_90',
      planName: 'Pro 3 Tháng',
      plan: 'pro',
      durationDays: 90,
      amountVnd: 159_000,
      status: 'pending',
      createdAt: '2026-12-13T08:00:00Z',
      expiresAt: '2026-12-13T08:15:00Z', // overdue -> effective expired
    },
  ];

  assert.equal(getEffectiveOrderStatus(orders[2], nowMs), 'pending');
  assert.equal(getEffectiveOrderStatus(orders[3], nowMs), 'expired');

  const summary = computeRevenueSummary(orders, nowMs);
  assert.equal(summary.monthRevenueVnd, 1_499_000);
  assert.equal(summary.totalRevenueVnd, 1_558_000);
  assert.equal(summary.paidOrdersCount, 2);
  assert.equal(summary.pendingOrdersCount, 1);
});

test('commercialPlan: Admin overview stats & filters accurately count paid, expiring soon, expired, and locked', () => {
  const nowMs = Date.parse('2026-12-10T00:00:00Z');
  const profiles: UserProfile[] = [
    makeUser({ id: '1', role: 'admin', plan: 'pro', expiresAt: null }),
    makeUser({ id: '2', plan: 'pro', expiresAt: '2026-12-12T00:00:00Z' }), // active paid + expiring soon (2d)
    makeUser({ id: '3', plan: 'agency', expiresAt: '2027-01-20T00:00:00Z' }), // active paid
    makeUser({ id: '4', plan: 'free', expiresAt: '2026-12-08T00:00:00Z' }), // expired
    makeUser({ id: '5', plan: 'pro', status: 'locked', expiresAt: '2027-01-20T00:00:00Z' }), // locked
    makeUser({ id: '6', plan: 'pro', expiresAt: computeExtendedExpiryIso(null, LIFETIME_DURATION_DAYS, nowMs) }), // lifetime paid
  ];
  const keys: LicenseKeyRecord[] = [
    { id: 'k1', code: 'KHMER-PRO-2233-4455', plan: 'pro', durationDays: 30, note: '', isUsed: false, createdAt: '' },
    { id: 'k2', code: 'KHMER-PRO-6677-8899', plan: 'pro', durationDays: 30, note: '', isUsed: true, createdAt: '' },
  ];

  const stats = computeAdminOverviewStats(profiles, keys, nowMs);
  assert.equal(stats.totalAccounts, 6);
  assert.equal(stats.activePaidAccounts, 4); // admin(pro), id 2(pro), id 3(agency), id 6(lifetime pro)
  assert.equal(stats.expiringSoonAccounts, 1); // id 2 only (lifetime NOT counted!)
  assert.equal(stats.unusedLicenseKeys, 1);

  assert.equal(matchesAdminAccountFilter(profiles[3], 'expired', nowMs), true);
  assert.equal(matchesAdminAccountFilter(profiles[4], 'locked', nowMs), true);
  assert.equal(matchesAdminAccountFilter(profiles[5], 'expiring_soon', nowMs), false);
});

test('commercialPlan: Support contact constants expose official Zalo and Telegram URLs', () => {
  assert.equal(AUTHOR_SUPPORT_NAME, 'Hà Mạnh Tùng');
  assert.equal(AUTHOR_SUPPORT_ZALO_URL, 'https://zalo.me/0373567823');
  assert.equal(AUTHOR_SUPPORT_TELEGRAM_URL, 'https://t.me/hmt2299');
});
