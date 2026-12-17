import test from 'node:test';
import assert from 'node:assert/strict';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  clearCachedVerifiedProfiles,
  getCurrentUserProfile,
  LOCAL_ACCOUNTS_STORAGE_KEY,
  readCachedVerifiedProfile,
  requestPasswordReset,
  resendSignupConfirmationEmail,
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

test('authService email security: blocks disposable/reserved emails, detects empty identities duplicate, handles confirmation & resend rate limit', async () => {
  const local = createMemoryStorage();
  const session = createMemoryStorage();

  // 1. Local Mode blocks disposable and reserved domains before storing anything
  const localDisposable = await signUpAccount(
    { email: 'spam@yopmail.com', password: 'Password123', confirmPassword: 'Password123' },
    { local, session, forceMode: 'local' }
  );
  assert.equal(localDisposable.ok, false);
  assert.match(localDisposable.fieldErrors?.email || '', /email tạm|email 10 phút/i);
  assert.equal(local.getItem(LOCAL_ACCOUNTS_STORAGE_KEY), null);

  const localReserved = await signUpAccount(
    { email: 'demo@example.com', password: 'Password123', confirmPassword: 'Password123' },
    { local, session, forceMode: 'local' }
  );
  assert.equal(localReserved.ok, false);
  assert.ok(localReserved.fieldErrors?.email);

  // 2. Supabase Mode mocks
  let signUpCalls = 0;
  let lastSignUpArgs: Record<string, unknown> | null = null;
  let nextSignUpResult: unknown = {
    data: { user: { id: 'u-1', email: 'real@gmail.com', identities: [{ id: 'id-1' }] }, session: null },
    error: null,
  };
  let nextSignInResult: unknown = {
    data: { user: null, session: null },
    error: { message: 'Email not confirmed', code: 'email_not_confirmed' },
  };
  let lastResendArgs: Record<string, unknown> | null = null;
  let nextResendResult: unknown = { data: {}, error: null };

  const mockSupabase = {
    auth: {
      signUp: async (args: Record<string, unknown>) => {
        signUpCalls += 1;
        lastSignUpArgs = args;
        return nextSignUpResult;
      },
      signInWithPassword: async () => nextSignInResult,
      resend: async (args: Record<string, unknown>) => {
        lastResendArgs = args;
        return nextResendResult;
      },
    },
  } as unknown as SupabaseClient;

  const supaAdapters = { local, session, forceMode: 'supabase' as const, supabaseClient: mockSupabase };

  // 2a. Disposable email rejected BEFORE calling supabase.auth.signUp
  const supaBlocked = await signUpAccount(
    { email: 'fake@sub.10minutemail.com', password: 'Password123', confirmPassword: 'Password123' },
    supaAdapters
  );
  assert.equal(supaBlocked.ok, false);
  assert.equal(signUpCalls, 0);
  assert.ok(supaBlocked.fieldErrors?.email);

  // 2b. Legitimate signup returning user + null session -> requiresEmailConfirmation: true
  const prevWindow = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = { location: { origin: 'https://studio.khmerai.vn' } };
  try {
    const confirmRes = await signUpAccount(
      { email: 'RealUser@gmail.com', password: 'Password123', confirmPassword: 'Password123' },
      supaAdapters
    );
    assert.equal(confirmRes.ok, true);
    assert.equal(confirmRes.requiresEmailConfirmation, true);
    assert.match(confirmRes.message || '', /liên kết xác minh/i);
    assert.equal(signUpCalls, 1);
    const opts = (lastSignUpArgs as { options?: { emailRedirectTo?: string; data?: Record<string, unknown> } } | null)?.options;
    assert.equal(opts?.emailRedirectTo, 'https://studio.khmerai.vn');
    assert.equal(opts?.data?.full_name, 'realuser');
    assert.equal('role' in (opts?.data || {}), false);

    // 2c. Anti-enumeration duplicate (identities: []) -> clear Vietnamese error
    nextSignUpResult = {
      data: { user: { id: 'u-dup', email: 'realuser@gmail.com', identities: [] }, session: null },
      error: null,
    };
    const dupRes = await signUpAccount(
      { email: 'realuser@gmail.com', password: 'Password123', confirmPassword: 'Password123' },
      supaAdapters
    );
    assert.equal(dupRes.ok, false);
    assert.match(dupRes.error || '', /đã được đăng ký/i);
    assert.ok(dupRes.fieldErrors?.email);

    // 2d. signInAccount with Email not confirmed -> requiresEmailConfirmation: true
    const unconfirmedLogin = await signInAccount(
      { email: 'realuser@gmail.com', password: 'Password123', rememberMe: true },
      supaAdapters
    );
    assert.equal(unconfirmedLogin.ok, false);
    assert.equal(unconfirmedLogin.requiresEmailConfirmation, true);
    assert.match(unconfirmedLogin.error || '', /chưa được xác minh email/i);

    // 2e. Existing @example.com account is NOT blocked on signInAccount (only registration is restricted)
    const legacyLogin = await signInAccount(
      { email: 'legacy@example.com', password: 'Password123', rememberMe: true },
      supaAdapters
    );
    assert.equal(legacyLogin.ok, false);
    assert.equal(legacyLogin.requiresEmailConfirmation, true);

    // 2f. resendSignupConfirmationEmail succeeds and passes emailRedirectTo
    const resendOk = await resendSignupConfirmationEmail('RealUser@gmail.com', supaAdapters);
    assert.equal(resendOk.ok, true);
    assert.equal((lastResendArgs as { type?: string } | null)?.type, 'signup');
    assert.equal(
      (lastResendArgs as { options?: { emailRedirectTo?: string } } | null)?.options?.emailRedirectTo,
      'https://studio.khmerai.vn'
    );

    // 2g. resendSignupConfirmationEmail handles SMTP rate-limit cleanly
    nextResendResult = {
      data: {},
      error: { message: 'For security purposes, you can only request this after 45 seconds.' },
    };
    const resendLimited = await resendSignupConfirmationEmail('realuser@gmail.com', supaAdapters);
    assert.equal(resendLimited.ok, false);
    assert.match(resendLimited.error || '', /quá nhanh|60 giây/i);
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
  }
});

