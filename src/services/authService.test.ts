import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clearCachedVerifiedProfiles,
  getCurrentUserProfile,
  LOCAL_ACCOUNTS_STORAGE_KEY,
  readCachedVerifiedProfile,
  requestPasswordReset,
  shouldAcceptIncomingProfileUpdate,
  signInAccount,
  signOutAccount,
  signUpAccount,
  updateAccountPassword,
  verifyLocalOtpAndResetPassword,
  writeCachedVerifiedProfile,
  type StorageLike,
} from './authService';
import type { UserProfile } from '../types';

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

test('authService Local Mode: register -> never stores plaintext password -> rejects duplicate -> signOut -> signIn', async () => {
  const local = createMemoryStorage();
  const session = createMemoryStorage();
  const adapters = { local, session, forceMode: 'local' as const };

  const badReg = await signUpAccount(
    { email: 'bad', password: '123', confirmPassword: '456' },
    adapters
  );
  assert.equal(badReg.ok, false);
  assert.ok(badReg.fieldErrors?.email);
  assert.ok(badReg.fieldErrors?.password);
  assert.ok(badReg.fieldErrors?.confirmPassword);

  const reg = await signUpAccount(
    {
      email: 'Minh.Studio@Studio.vn',
      password: 'Password123',
      confirmPassword: 'Password123',
    },
    adapters
  );
  assert.equal(reg.ok, true);
  assert.equal(reg.data?.email, 'minh.studio@studio.vn');
  assert.equal(reg.data?.fullName, 'minh.studio');
  // Never auto-promote Admin in Local Mode: every newly registered account is a standard 3-day Free Trial user
  assert.equal(reg.data?.role, 'user');
  assert.equal(reg.data?.plan, 'free');
  assert.ok(reg.data?.expiresAt);
  assert.equal(reg.data?.status, 'active');

  // Second account receives standard 3-day Free Trial
  const reg2 = await signUpAccount(
    {
      email: 'customer2@studio.vn',
      password: 'Password123',
      confirmPassword: 'Password123',
    },
    adapters
  );
  assert.equal(reg2.ok, true);
  assert.equal(reg2.data?.role, 'user');
  assert.equal(reg2.data?.plan, 'free');
  assert.ok(reg2.data?.expiresAt);

  // Verify plaintext password is NEVER stored in localStorage
  const rawAccounts = local.getItem(LOCAL_ACCOUNTS_STORAGE_KEY) || '';
  assert.equal(rawAccounts.includes('Password123'), false);
  assert.ok(rawAccounts.includes('sha256$'));

  // Duplicate email rejected
  const dup = await signUpAccount(
    {
      email: 'minh.studio@studio.vn',
      password: 'OtherPassword1',
      confirmPassword: 'OtherPassword1',
    },
    adapters
  );
  assert.equal(dup.ok, false);
  assert.ok(dup.fieldErrors?.email);

  // Sign out clears active session
  await signOutAccount(adapters);
  assert.equal(await getCurrentUserProfile(adapters), null);

  // Wrong password rejected
  const badLogin = await signInAccount(
    { email: 'minh.studio@studio.vn', password: 'WrongPassword', rememberMe: false },
    adapters
  );
  assert.equal(badLogin.ok, false);

  // Correct password with rememberMe=false writes to sessionStorage only
  const okLogin = await signInAccount(
    { email: 'minh.studio@studio.vn', password: 'Password123', rememberMe: false },
    adapters
  );
  assert.equal(okLogin.ok, true);
  const current = await getCurrentUserProfile(adapters);
  assert.equal(current?.id, reg.data?.id);
});

test('authService Local Mode: forgot password 6-digit OTP reset & authenticated change password flow', async () => {
  const local = createMemoryStorage();
  const session = createMemoryStorage();
  const adapters = { local, session, forceMode: 'local' as const };

  await signUpAccount(
    {
      email: 'linh@studio.vn',
      password: 'oldPassword1',
      confirmPassword: 'oldPassword1',
    },
    adapters
  );
  await signOutAccount(adapters);

  const otpRes = await requestPasswordReset('linh@studio.vn', adapters);
  assert.equal(otpRes.ok, true);
  assert.match(otpRes.simulatedOtpCode || '', /^\d{6}$/);

  // Wrong OTP rejected
  const wrongOtp = await verifyLocalOtpAndResetPassword(
    {
      email: 'linh@studio.vn',
      otp: '000000',
      newPassword: 'newPassword2',
      confirmPassword: 'newPassword2',
    },
    adapters
  );
  assert.equal(wrongOtp.ok, false);

  // Correct OTP resets password
  const resetOk = await verifyLocalOtpAndResetPassword(
    {
      email: 'linh@studio.vn',
      otp: otpRes.simulatedOtpCode!,
      newPassword: 'newPassword2',
      confirmPassword: 'newPassword2',
    },
    adapters
  );
  assert.equal(resetOk.ok, true);

  // Old password fails, new password succeeds
  const oldFail = await signInAccount(
    { email: 'linh@studio.vn', password: 'oldPassword1', rememberMe: true },
    adapters
  );
  assert.equal(oldFail.ok, false);

  const newOk = await signInAccount(
    { email: 'linh@studio.vn', password: 'newPassword2', rememberMe: true },
    adapters
  );
  assert.equal(newOk.ok, true);

  // Authenticated change password
  const changeOk = await updateAccountPassword(
    {
      userId: newOk.data?.id,
      currentPassword: 'newPassword2',
      newPassword: 'finalPassword3',
      confirmPassword: 'finalPassword3',
    },
    adapters
  );
  assert.equal(changeOk.ok, true);

  await signOutAccount(adapters);
  const finalLogin = await signInAccount(
    { email: 'linh@studio.vn', password: 'finalPassword3', rememberMe: true },
    adapters
  );
  assert.equal(finalLogin.ok, true);
});

test('authService anti-downgrade guard: verified Admin/Agency/Pro profiles are cached and NEVER downgraded by transient fallbacks', () => {
  const storage = createMemoryStorage();

  const verifiedAdmin: UserProfile = {
    id: 'uid-admin-1',
    email: 'admin@studio.vn',
    fullName: 'Admin Boss',
    role: 'admin',
    plan: 'agency',
    expiresAt: null,
    status: 'active',
    createdAt: '2026-01-01T00:00:00.000Z',
    authMode: 'supabase',
    isFallbackProfile: false,
  };

  const transientFreeFallback: UserProfile = {
    id: 'uid-admin-1',
    email: 'admin@studio.vn',
    fullName: 'admin',
    role: 'user',
    plan: 'free',
    expiresAt: '2026-01-04T00:00:00.000Z',
    status: 'active',
    createdAt: '2026-01-01T00:00:00.000Z',
    authMode: 'supabase',
    isFallbackProfile: true,
  };

  const verifiedPro: UserProfile = {
    id: 'uid-pro-1',
    email: 'pro@studio.vn',
    fullName: 'Khách Pro',
    role: 'user',
    plan: 'pro',
    expiresAt: '2027-01-01T00:00:00.000Z',
    status: 'active',
    createdAt: '2026-01-01T00:00:00.000Z',
    authMode: 'supabase',
    isFallbackProfile: false,
  };

  // Fallback profiles are NOT allowed to overwrite the verified cache
  writeCachedVerifiedProfile(verifiedAdmin, storage);
  writeCachedVerifiedProfile(transientFreeFallback, storage);
  const cached = readCachedVerifiedProfile('uid-admin-1', storage);
  assert.ok(cached);
  assert.equal(cached.role, 'admin');
  assert.equal(cached.plan, 'agency');
  assert.equal(cached.expiresAt, null);

  // Anti-downgrade check: fallback NEVER downgrades verified Admin or Pro/Agency
  assert.equal(shouldAcceptIncomingProfileUpdate(verifiedAdmin, transientFreeFallback), false);
  assert.equal(
    shouldAcceptIncomingProfileUpdate(verifiedPro, {
      ...transientFreeFallback,
      id: 'uid-pro-1',
    }),
    false
  );

  // Genuine DB-verified update IS accepted (e.g. admin upgraded or plan renewed)
  assert.equal(
    shouldAcceptIncomingProfileUpdate(verifiedPro, {
      ...verifiedPro,
      plan: 'agency',
      isFallbackProfile: false,
    }),
    true
  );

  // Clearing cache on sign-out removes cached verified profile
  clearCachedVerifiedProfiles('uid-admin-1', storage);
  assert.equal(readCachedVerifiedProfile('uid-admin-1', storage), null);
});

