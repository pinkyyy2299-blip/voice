import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getCurrentUserProfile,
  LOCAL_ACCOUNTS_STORAGE_KEY,
  requestPasswordReset,
  signInAccount,
  signOutAccount,
  signUpAccount,
  updateAccountPassword,
  verifyLocalOtpAndResetPassword,
  type StorageLike,
} from './authService';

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
