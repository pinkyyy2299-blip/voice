import type { AccountPlan, AccountRole, AccountStatus, UserProfile } from '../types';

const VAULT_APP_SALT = 'khmer-ai-voice-studio-pro::vault-v1::aes-gcm';
const PBKDF2_ITERATIONS = 100_000;
const AES_IV_BYTES = 12;

export interface EncryptedVaultEnvelope {
  v: 1;
  alg: 'AES-GCM';
  kdf: 'PBKDF2-SHA256';
  iv: string; // base64
  ct: string; // base64
}

export interface AccountAccessEvaluation {
  allowed: boolean;
  reason: 'ok' | 'locked' | 'expired';
  expiredAtFormatted?: string;
}

function getSubtleCrypto(): SubtleCrypto {
  const cryptoObj = globalThis.crypto;
  if (!cryptoObj || !cryptoObj.subtle) {
    throw new Error('Web Crypto API không khả dụng trên môi trường này.');
  }
  return cryptoObj.subtle;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(b64, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

/**
 * Generates cryptographically strong random bytes as hex.
 */
export function generateRandomHex(byteLength: number = 16): string {
  const bytes = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

/**
 * Generates a 6-digit numeric OTP code using Web Crypto CSPRNG (Local Mode password reset).
 */
export function generateSixDigitOtp(): string {
  const arr = new Uint32Array(1);
  globalThis.crypto.getRandomValues(arr);
  const code = (arr[0] % 900_000) + 100_000;
  return String(code);
}

/**
 * Validates standard email format cleanly.
 */
export function validateEmailFormat(email: string): { valid: boolean; normalized: string; error?: string } {
  const normalized = email.trim().toLowerCase();
  if (!normalized) {
    return { valid: false, normalized, error: 'Vui lòng nhập địa chỉ Email.' };
  }
  if (normalized.length > 254) {
    return { valid: false, normalized, error: 'Địa chỉ Email quá dài.' };
  }
  const emailRegex = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
  if (!emailRegex.test(normalized)) {
    return { valid: false, normalized, error: 'Định dạng Email không hợp lệ (ví dụ: ten@domain.com).' };
  }
  return { valid: true, normalized };
}

/**
 * Validates password strength (minimum 6 characters, no empty/whitespace-only passwords).
 */
export function validatePasswordStrength(password: string): { valid: boolean; error?: string } {
  if (!password || password.length === 0) {
    return { valid: false, error: 'Vui lòng nhập mật khẩu.' };
  }
  if (password.length < 6) {
    return { valid: false, error: 'Mật khẩu phải có tối thiểu 6 ký tự.' };
  }
  if (password.length > 128) {
    return { valid: false, error: 'Mật khẩu tối đa 128 ký tự.' };
  }
  if (password.trim().length === 0) {
    return { valid: false, error: 'Mật khẩu không được chỉ gồm khoảng trắng.' };
  }
  return { valid: true };
}

/**
 * Validates display name for registration.
 */
export function validateFullName(name: string): { valid: boolean; cleaned: string; error?: string } {
  const cleaned = name.trim().replace(/\s+/g, ' ');
  if (!cleaned) {
    return { valid: false, cleaned, error: 'Vui lòng nhập Họ và tên.' };
  }
  if (cleaned.length < 2) {
    return { valid: false, cleaned, error: 'Họ tên cần ít nhất 2 ký tự.' };
  }
  if (cleaned.length > 80) {
    return { valid: false, cleaned, error: 'Họ tên tối đa 80 ký tự.' };
  }
  return { valid: true, cleaned };
}

/**
 * Constant-time string comparison to avoid timing leaks on hash/OTP checks.
 */
export function timingSafeStringEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Hashes a password with Web Crypto SHA-256 + per-user random salt (format: `sha256$<saltHex>$<digestHex>`).
 * Used in Local Mode so plaintext passwords are NEVER written to localStorage.
 */
export async function hashPasswordSha256(
  password: string,
  saltHex: string = generateRandomHex(16)
): Promise<string> {
  const subtle = getSubtleCrypto();
  const encoder = new TextEncoder();
  const material = encoder.encode(`${saltHex}:${VAULT_APP_SALT}:${password}`);
  const digest = await subtle.digest('SHA-256', toArrayBuffer(material));
  return `sha256$${saltHex}$${bytesToHex(new Uint8Array(digest))}`;
}

/**
 * Verifies a plaintext password against a stored `sha256$<salt>$<hash>` record.
 */
export async function verifyPasswordSha256(
  password: string,
  storedHash: string
): Promise<boolean> {
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'sha256' || !parts[1] || !parts[2]) {
    return false;
  }
  const recomputed = await hashPasswordSha256(password, parts[1]);
  return timingSafeStringEqual(recomputed, storedHash);
}

/**
 * Derives an AES-256-GCM CryptoKey from userId + application salt via PBKDF2-SHA256.
 */
async function deriveVaultAesKey(userId: string): Promise<CryptoKey> {
  const subtle = getSubtleCrypto();
  const encoder = new TextEncoder();
  const baseKey = await subtle.importKey(
    'raw',
    toArrayBuffer(encoder.encode(`${userId.trim()}::${VAULT_APP_SALT}`)),
    'PBKDF2',
    false,
    ['deriveKey']
  );

  return subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: toArrayBuffer(encoder.encode(`${VAULT_APP_SALT}::${userId.trim()}`)),
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * Encrypts a JSON-serializable payload (e.g. API key list) using Web Crypto AES-GCM
 * before persisting to Supabase `user_api_vault` or per-account local vault.
 * Plaintext `AIza...` strings NEVER appear in the encrypted envelope.
 */
export async function encryptVaultPayload<T>(
  userId: string,
  payload: T
): Promise<string> {
  if (!userId.trim()) {
    throw new Error('Thiếu userId để mã hóa dữ liệu API Key.');
  }
  const subtle = getSubtleCrypto();
  const aesKey = await deriveVaultAesKey(userId);
  const iv = new Uint8Array(AES_IV_BYTES);
  globalThis.crypto.getRandomValues(iv);

  const plaintext = new TextEncoder().encode(JSON.stringify(payload));
  const cipherBuffer = await subtle.encrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(iv) },
    aesKey,
    toArrayBuffer(plaintext)
  );

  const envelope: EncryptedVaultEnvelope = {
    v: 1,
    alg: 'AES-GCM',
    kdf: 'PBKDF2-SHA256',
    iv: bytesToBase64(iv),
    ct: bytesToBase64(new Uint8Array(cipherBuffer)),
  };
  return JSON.stringify(envelope);
}

/**
 * Decrypts an AES-GCM encrypted vault envelope using the owning userId.
 * Returns null if tampered, wrong userId, or malformed.
 */
export async function decryptVaultPayload<T>(
  userId: string,
  serializedEnvelope: string
): Promise<T | null> {
  if (!userId.trim() || !serializedEnvelope) return null;
  try {
    const parsed = JSON.parse(serializedEnvelope) as Partial<EncryptedVaultEnvelope>;
    if (
      !parsed ||
      parsed.v !== 1 ||
      parsed.alg !== 'AES-GCM' ||
      typeof parsed.iv !== 'string' ||
      typeof parsed.ct !== 'string'
    ) {
      return null;
    }

    const subtle = getSubtleCrypto();
    const aesKey = await deriveVaultAesKey(userId);
    const iv = base64ToBytes(parsed.iv);
    const ct = base64ToBytes(parsed.ct);

    const decryptedBuffer = await subtle.decrypt(
      { name: 'AES-GCM', iv: toArrayBuffer(iv) },
      aesKey,
      toArrayBuffer(ct)
    );
    const jsonStr = new TextDecoder().decode(new Uint8Array(decryptedBuffer));
    return JSON.parse(jsonStr) as T;
  } catch {
    return null;
  }
}

/**
 * Normalizes commercial profile metadata with safe defaults.
 */
export function normalizeUserProfileFields(raw: {
  id: string;
  email: string;
  fullName?: string | null;
  role?: unknown;
  plan?: unknown;
  expiresAt?: unknown;
  status?: unknown;
  createdAt?: string | null;
  authMode: 'supabase' | 'local';
  activeSessionToken?: unknown;
}): UserProfile {
  const role: AccountRole = raw.role === 'admin' ? 'admin' : 'user';
  const plan: AccountPlan =
    raw.plan === 'pro' || raw.plan === 'agency' ? raw.plan : 'free';
  const status: AccountStatus = raw.status === 'locked' ? 'locked' : 'active';
  const expiresAt =
    typeof raw.expiresAt === 'string' && raw.expiresAt.trim().length > 0
      ? raw.expiresAt.trim()
      : null;

  const fallbackName = raw.email.split('@')[0] || 'Người dùng';
  const fullName =
    typeof raw.fullName === 'string' && raw.fullName.trim().length > 0
      ? raw.fullName.trim()
      : fallbackName;

  const activeSessionToken =
    typeof raw.activeSessionToken === 'string' && raw.activeSessionToken.trim().length > 0
      ? raw.activeSessionToken.trim()
      : null;

  return {
    id: raw.id,
    email: raw.email.trim().toLowerCase(),
    fullName,
    role,
    plan,
    expiresAt,
    status,
    createdAt: raw.createdAt || new Date().toISOString(),
    authMode: raw.authMode,
    activeSessionToken,
  };
}

/**
 * Evaluates commercial access gates (`status === 'locked'` or expired `expiresAt`).
 */
export function evaluateAccountAccess(
  profile: UserProfile,
  nowMs: number = Date.now()
): AccountAccessEvaluation {
  if (profile.status === 'locked') {
    return { allowed: false, reason: 'locked' };
  }

  if (profile.expiresAt) {
    const expiryMs = Date.parse(profile.expiresAt);
    if (Number.isFinite(expiryMs) && expiryMs < nowMs) {
      const d = new Date(expiryMs);
      const dd = String(d.getDate()).padStart(2, '0');
      const mm = String(d.getMonth() + 1).padStart(2, '0');
      const yyyy = d.getFullYear();
      return {
        allowed: false,
        reason: 'expired',
        expiredAtFormatted: `${dd}/${mm}/${yyyy}`,
      };
    }
  }

  return { allowed: true, reason: 'ok' };
}

/**
 * Derives crisp 1-2 character avatar initials from fullName or email.
 */
export function getUserAvatarInitials(fullName: string, email: string): string {
  const cleaned = fullName.trim();
  if (cleaned) {
    const parts = cleaned.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
    }
    return cleaned.slice(0, 2).toUpperCase();
  }
  return (email.trim()[0] || 'U').toUpperCase();
}
