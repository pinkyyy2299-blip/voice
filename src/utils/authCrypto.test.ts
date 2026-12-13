import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decryptVaultPayload,
  encryptVaultPayload,
  evaluateAccountAccess,
  generateSixDigitOtp,
  getUserAvatarInitials,
  hashPasswordSha256,
  normalizeUserProfileFields,
  validateEmailFormat,
  validateFullName,
  validatePasswordStrength,
  verifyPasswordSha256,
} from './authCrypto';

test('validateEmailFormat, validatePasswordStrength, and validateFullName reject invalid inputs', () => {
  assert.equal(validateEmailFormat('not-an-email').valid, false);
  assert.equal(validateEmailFormat('  User@Example.VN ').valid, true);
  assert.equal(validateEmailFormat('  User@Example.VN ').normalized, 'user@example.vn');

  assert.equal(validatePasswordStrength('12345').valid, false);
  assert.equal(validatePasswordStrength('      ').valid, false);
  assert.equal(validatePasswordStrength('123456').valid, true);

  assert.equal(validateFullName('A').valid, false);
  assert.equal(validateFullName('  Nguyễn Minh  ').cleaned, 'Nguyễn Minh');
});

test('hashPasswordSha256 uses per-user salt and verifyPasswordSha256 validates accurately', async () => {
  const hash1 = await hashPasswordSha256('secret123');
  const hash2 = await hashPasswordSha256('secret123');
  assert.notEqual(hash1, hash2);
  assert.ok(hash1.startsWith('sha256$'));
  assert.equal(hash1.includes('secret123'), false);

  assert.equal(await verifyPasswordSha256('secret123', hash1), true);
  assert.equal(await verifyPasswordSha256('wrongpass', hash1), false);
});

test('encryptVaultPayload & decryptVaultPayload protect API keys with AES-GCM bound to userId', async () => {
  const secretKey = 'AIzaSyFakeTestKeyForAesGcmEncryption1234567';
  const payload = {
    keys: [{ id: 'k1', label: 'Key 1', key: secretKey }],
    autoRotateOn429: true,
  };

  const encrypted = await encryptVaultPayload('user-alpha-001', payload);
  // Plaintext key MUST NEVER appear in serialized ciphertext
  assert.equal(encrypted.includes(secretKey), false);
  assert.equal(encrypted.includes('AIzaSy'), false);
  assert.ok(encrypted.includes('"alg":"AES-GCM"'));

  // Decrypting with owning userId succeeds
  const decrypted = await decryptVaultPayload<typeof payload>('user-alpha-001', encrypted);
  assert.deepEqual(decrypted, payload);

  // Decrypting with a DIFFERENT userId fails cleanly and returns null
  const wrongUserResult = await decryptVaultPayload<typeof payload>('user-beta-002', encrypted);
  assert.equal(wrongUserResult, null);
});

test('generateSixDigitOtp always produces 6 numeric digits', () => {
  for (let i = 0; i < 20; i++) {
    const otp = generateSixDigitOtp();
    assert.match(otp, /^\d{6}$/);
  }
});

test('evaluateAccountAccess blocks locked accounts and expired subscriptions while allowing active ones', () => {
  const activeProfile = normalizeUserProfileFields({
    id: 'u1',
    email: 'pro@studio.vn',
    fullName: 'Trần Văn Nam',
    role: 'user',
    plan: 'pro',
    status: 'active',
    expiresAt: '2099-01-01T00:00:00.000Z',
    authMode: 'local',
  });
  assert.equal(evaluateAccountAccess(activeProfile).allowed, true);
  assert.equal(getUserAvatarInitials(activeProfile.fullName, activeProfile.email), 'TN');

  const lockedProfile = { ...activeProfile, status: 'locked' as const };
  assert.deepEqual(evaluateAccountAccess(lockedProfile), {
    allowed: false,
    reason: 'locked',
  });

  const expiredProfile = { ...activeProfile, expiresAt: '2020-05-10T00:00:00.000Z' };
  const expiredEval = evaluateAccountAccess(expiredProfile, Date.parse('2026-12-12T00:00:00.000Z'));
  assert.equal(expiredEval.allowed, false);
  assert.equal(expiredEval.reason, 'expired');
  assert.equal(expiredEval.expiredAtFormatted, '10/05/2020');
});
