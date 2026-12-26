import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mapLocalAccountToProfile,
  readLocalAccounts,
  signInAccount,
  signOutAccount,
  signUpAccount,
  writeLocalAccounts,
  type StorageLike,
} from './authService';
import type { UserProfile } from '../types';
import {
  adminChangeUserPlan,
  adminDeleteUnusedLicenseKey,
  adminExtendUserPlan,
  adminForceLogoutUser,
  adminGenerateLicenseKeys,
  adminToggleUserLock,
  fetchActiveAnnouncement,
  fetchAdminAuditLogs,
  fetchAdminDashboardData,
  fetchAdminProfilesPage,
  getStoredSessionToken,
  logUsageEvent,
  redeemLicenseKey,
  saveSystemAnnouncement,
  setStoredSessionToken,
  validateActiveSession,
} from './commercialService';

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

function promoteLocalAdminFixture(local: StorageLike, userId: string): UserProfile {
  const accounts = readLocalAccounts(local);
  const updated = accounts.map((a) =>
    a.id === userId ? { ...a, role: 'admin' as const, plan: 'pro' as const, expiresAt: null } : a
  );
  writeLocalAccounts(local, updated);
  const found = updated.find((a) => a.id === userId)!;
  return mapLocalAccountToProfile(found);
}

test('commercialService Local Mode: new accounts default to 3-day Free Trial user, Admin License Key generation & atomic redemption', async () => {
  const local = createMemoryStorage();
  const sessionAdmin = createMemoryStorage();
  const adminAdapters = { local, session: sessionAdmin, forceMode: 'local' as const };

  // Newly registered account in Local Mode must NOT auto-promote to Admin
  const adminReg = await signUpAccount(
    { email: 'owner@studio.vn', password: 'Password123', confirmPassword: 'Password123' },
    adminAdapters
  );
  assert.equal(adminReg.ok, true);
  assert.equal(adminReg.data?.role, 'user');
  assert.equal(adminReg.data?.plan, 'free');
  assert.ok(adminReg.data?.expiresAt);

  // Explicitly promote fixture account to Admin for testing Admin-only RPCs
  const adminProfile = promoteLocalAdminFixture(local, adminReg.data!.id);
  assert.equal(adminProfile.role, 'admin');

  // Admin generates 3 Pro 30-day license keys
  const genRes = await adminGenerateLicenseKeys(
    adminProfile,
    { plan: 'pro', durationDays: 30, quantity: 3, note: 'Đợt test tháng 12' },
    adminAdapters
  );
  assert.equal(genRes.ok, true);
  assert.equal(genRes.data?.length, 3);
  const firstCode = genRes.data![0].code;
  const secondKeyId = genRes.data![1].id;

  // Admin deletes 2nd unused key
  const delRes = await adminDeleteUnusedLicenseKey(adminProfile, secondKeyId, adminAdapters);
  assert.equal(delRes.ok, true);

  // 2nd account gets Free 3-day trial
  const sessionUser = createMemoryStorage();
  const userAdapters = { local, session: sessionUser, forceMode: 'local' as const };
  const userReg = await signUpAccount(
    { email: 'khach@studio.vn', password: 'Password123', confirmPassword: 'Password123' },
    userAdapters
  );
  assert.equal(userReg.ok, true);
  assert.equal(userReg.data?.role, 'user');
  assert.equal(userReg.data?.plan, 'free');
  assert.ok(userReg.data?.expiresAt);

  // Non-admin cannot access Admin dashboard
  const deniedAdmin = await fetchAdminDashboardData(userReg.data!, userAdapters);
  assert.equal(deniedAdmin.ok, false);

  // User redeems lowercase/spaced license key -> upgrades to Pro + extends 30 days
  const redeemRes = await redeemLicenseKey(`  ${firstCode.toLowerCase()}  `, userReg.data!, userAdapters);
  assert.equal(redeemRes.ok, true);
  assert.equal(redeemRes.updatedProfile?.plan, 'pro');
  assert.ok(redeemRes.updatedProfile?.expiresAt);

  // Re-using the same key is strictly rejected
  const dupRedeem = await redeemLicenseKey(firstCode, redeemRes.updatedProfile!, userAdapters);
  assert.equal(dupRedeem.ok, false);

  // Cannot delete an already-used key
  const delUsed = await adminDeleteUnusedLicenseKey(adminProfile, genRes.data![0].id, adminAdapters);
  assert.equal(delUsed.ok, false);
});

test('commercialService Single Active Session: kicks Device A on Device B login or Admin Force Logout, but allows multi-device for Agency & Admin', async () => {
  const local = createMemoryStorage();
  const sessionAdmin = createMemoryStorage();
  const sessionDeviceA = createMemoryStorage();
  const sessionDeviceB = createMemoryStorage();

  const adminReg = await signUpAccount(
    { email: 'admin@studio.vn', password: 'Password123', confirmPassword: 'Password123' },
    { local, session: sessionAdmin, forceMode: 'local' }
  );
  const adminUser = promoteLocalAdminFixture(local, adminReg.data!.id);

  // Device A registers customer (Free plan -> Single Active Session enforced)
  const userRegA = await signUpAccount(
    { email: 'pro.customer@studio.vn', password: 'Password123', confirmPassword: 'Password123' },
    { local, session: sessionDeviceA, forceMode: 'local' }
  );
  const customerA = userRegA.data!;

  // Device A is initially valid
  const checkA1 = await validateActiveSession(customerA, {
    local,
    session: sessionDeviceA,
    forceMode: 'local',
  });
  assert.equal(checkA1.valid, true);

  // Device B logs in to the same customer account -> registers new sessionToken
  const loginB = await signInAccount(
    { email: 'pro.customer@studio.vn', password: 'Password123', rememberMe: false },
    { local, session: sessionDeviceB, forceMode: 'local' }
  );
  assert.equal(loginB.ok, true);

  // Device A is now kicked immediately!
  const checkA2 = await validateActiveSession(customerA, {
    local,
    session: sessionDeviceA,
    forceMode: 'local',
  });
  assert.equal(checkA2.valid, false);
  assert.equal(checkA2.reason, 'session_replaced');

  // Device B is valid until Admin clicks "Ép đăng xuất"
  const checkB1 = await validateActiveSession(loginB.data!, {
    local,
    session: sessionDeviceB,
    forceMode: 'local',
  });
  assert.equal(checkB1.valid, true);

  await adminForceLogoutUser(adminUser, customerA.id, {
    local,
    session: sessionAdmin,
    forceMode: 'local',
  });
  const checkB2 = await validateActiveSession(loginB.data!, {
    local,
    session: sessionDeviceB,
    forceMode: 'local',
  });
  assert.equal(checkB2.valid, false);
  assert.equal(checkB2.reason, 'session_replaced');

  // Upgrade customer to Agency -> multiple devices are allowed simultaneously!
  await adminChangeUserPlan(adminUser, customerA.id, 'agency', {
    local,
    session: sessionAdmin,
    forceMode: 'local',
  });
  await signInAccount(
    { email: 'pro.customer@studio.vn', password: 'Password123', rememberMe: false },
    { local, session: sessionDeviceA, forceMode: 'local' }
  );
  await signInAccount(
    { email: 'pro.customer@studio.vn', password: 'Password123', rememberMe: false },
    { local, session: sessionDeviceB, forceMode: 'local' }
  );
  const agencyCheckA = await validateActiveSession(customerA, {
    local,
    session: sessionDeviceA,
    forceMode: 'local',
  });
  assert.equal(agencyCheckA.valid, true);
  assert.equal(agencyCheckA.refreshedProfile?.plan, 'agency');

  // Admin locking Agency account still kicks immediately!
  await adminToggleUserLock(adminUser, customerA.id, 'locked', {
    local,
    session: sessionAdmin,
    forceMode: 'local',
  });
  const lockedCheck = await validateActiveSession(customerA, {
    local,
    session: sessionDeviceA,
    forceMode: 'local',
  });
  assert.equal(lockedCheck.valid, false);
  assert.equal(lockedCheck.reason, 'locked');

  await signOutAccount({ local, session: sessionAdmin, forceMode: 'local' });
});

test('commercialService: Admin extend plan, system announcement broadcast, and 50-item usage logs', async () => {
  const local = createMemoryStorage();
  const session = createMemoryStorage();
  const adapters = { local, session, forceMode: 'local' as const };

  const adminReg = await signUpAccount(
    { email: 'boss@studio.vn', password: 'Password123', confirmPassword: 'Password123' },
    adapters
  );
  const admin = promoteLocalAdminFixture(local, adminReg.data!.id);
  const custReg = await signUpAccount(
    { email: 'client@studio.vn', password: 'Password123', confirmPassword: 'Password123' },
    adapters
  );
  const client = custReg.data!;

  // Extend +90 days
  const extRes = await adminExtendUserPlan(admin, client, 90, adapters);
  assert.equal(extRes.ok, true);
  assert.equal(extRes.data?.plan, 'pro');

  // Save system announcement
  const annSave = await saveSystemAnnouncement(
    { message: 'Cập nhật giọng Khmer mới tối nay', tone: 'warning', isActive: true },
    admin,
    adapters
  );
  assert.equal(annSave.ok, true);
  const fetchedAnn = await fetchActiveAnnouncement(adapters);
  assert.equal(fetchedAnn.isActive, true);
  assert.equal(fetchedAnn.tone, 'warning');
  assert.equal(fetchedAnn.message, 'Cập nhật giọng Khmer mới tối nay');

  // Log usage events
  await logUsageEvent(
    {
      userId: client.id,
      userEmail: client.email,
      action: 'analyze_video',
      videoDurationSec: 42.5,
      detail: 'clip_demo.mp4',
      authMode: 'local',
    },
    adapters
  );

  const bundle = await fetchAdminDashboardData(admin, adapters);
  assert.equal(bundle.ok, true);
  assert.equal(bundle.data?.profiles.length, 2);
  assert.equal(bundle.data?.usageLogs.length, 1);
  assert.equal(bundle.data?.usageLogs[0].action, 'analyze_video');
  assert.equal(bundle.data?.usageLogs[0].videoDurationSec, 42.5);
});

test('same-browser 2 tabs share active_session_token via localStorage so Tab 2 never kicks Tab 1 out', () => {
  const sharedBrowserLocal = createMemoryStorage();
  const tab1Session = createMemoryStorage();
  const tab2Session = createMemoryStorage();

  // Tab 1 signs in under Supabase mode and stores session token
  setStoredSessionToken('token-browser-tab1', {
    local: sharedBrowserLocal,
    session: tab1Session,
    forceMode: 'supabase',
  });

  // Tab 2 opens in the SAME browser (fresh empty sessionStorage, same localStorage)
  const tokenInTab2 = getStoredSessionToken({
    local: sharedBrowserLocal,
    session: tab2Session,
    forceMode: 'supabase',
  });
  assert.equal(tokenInTab2, 'token-browser-tab1');

  // If Tab 2 refreshes login with a new token, Tab 1 immediately reads the shared token too
  setStoredSessionToken('token-browser-tab2', {
    local: sharedBrowserLocal,
    session: tab2Session,
    forceMode: 'supabase',
  });
  const tokenInTab1 = getStoredSessionToken({
    local: sharedBrowserLocal,
    session: tab1Session,
    forceMode: 'supabase',
  });
  assert.equal(tokenInTab1, 'token-browser-tab2');
});

test('fetchAdminProfilesPage supports server-style pagination, plan/status/search filters, and admin-only authorization', async () => {
  const local = createMemoryStorage();
  const session = createMemoryStorage();
  const adapters = { local, session, forceMode: 'local' as const };

  const adminReg = await signUpAccount(
    { email: 'admin.page@studio.vn', password: 'Password123', confirmPassword: 'Password123' },
    adapters
  );
  const admin = promoteLocalAdminFixture(local, adminReg.data!.id);

  const u1 = (
    await signUpAccount(
      { email: 'alpha@studio.vn', password: 'Password123', confirmPassword: 'Password123' },
      adapters
    )
  ).data!;
  const u2 = (
    await signUpAccount(
      { email: 'beta@studio.vn', password: 'Password123', confirmPassword: 'Password123' },
      adapters
    )
  ).data!;
  const u3 = (
    await signUpAccount(
      { email: 'gamma@studio.vn', password: 'Password123', confirmPassword: 'Password123' },
      adapters
    )
  ).data!;

  await adminChangeUserPlan(admin, u1.id, 'agency', adapters);
  await adminToggleUserLock(admin, u3.id, 'locked', adapters);

  // Non-admin must be denied
  const denied = await fetchAdminProfilesPage(u2, { limit: 10, offset: 0 }, adapters);
  assert.equal(denied.ok, false);

  // Page 1 (limit 2, offset 0) and Page 2 (limit 2, offset 2) across 4 accounts
  const page1 = await fetchAdminProfilesPage(admin, { limit: 2, offset: 0 }, adapters);
  assert.equal(page1.ok, true);
  assert.equal(page1.data?.total, 4);
  assert.equal(page1.data?.profiles.length, 2);

  const page2 = await fetchAdminProfilesPage(admin, { limit: 2, offset: 2 }, adapters);
  assert.equal(page2.ok, true);
  assert.equal(page2.data?.total, 4);
  assert.equal(page2.data?.profiles.length, 2);

  // Search filter + plan filter + status filter
  const agencyOnly = await fetchAdminProfilesPage(admin, { plan: 'agency' }, adapters);
  assert.equal(agencyOnly.ok, true);
  assert.equal(agencyOnly.data?.total, 1);
  assert.equal(agencyOnly.data?.profiles[0].email, 'alpha@studio.vn');

  const lockedOnly = await fetchAdminProfilesPage(admin, { status: 'locked' }, adapters);
  assert.equal(lockedOnly.ok, true);
  assert.equal(lockedOnly.data?.total, 1);
  assert.equal(lockedOnly.data?.profiles[0].email, 'gamma@studio.vn');

  const searchRes = await fetchAdminProfilesPage(admin, { search: 'beta' }, adapters);
  assert.equal(searchRes.ok, true);
  assert.equal(searchRes.data?.total, 1);
  assert.equal(searchRes.data?.profiles[0].email, 'beta@studio.vn');

  // Audit logs safely return [] in Local Mode and for non-admins
  assert.deepEqual(await fetchAdminAuditLogs(admin, 50, adapters), []);
  assert.deepEqual(await fetchAdminAuditLogs(u2, 50, adapters), []);
});

