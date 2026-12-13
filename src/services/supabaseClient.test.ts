import test from 'node:test';
import assert from 'node:assert/strict';
import { validateSupabaseConfig } from './supabaseClient';
import { withAuthTimeout } from './authService';

test('validateSupabaseConfig rejects empty, http://, malformed URLs, or short/malformed keys', () => {
  assert.equal(validateSupabaseConfig('', '').valid, false);
  assert.equal(validateSupabaseConfig('   ', '   ').valid, false);
  assert.equal(
    validateSupabaseConfig(
      'http://demo.supabase.co',
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9_valid_length_key'
    ).valid,
    false
  );
  assert.equal(
    validateSupabaseConfig(
      'demo.supabase.co',
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9_valid_length_key'
    ).valid,
    false
  );
  assert.equal(
    validateSupabaseConfig('https://demo.supabase.co', 'too-short').valid,
    false
  );
  assert.equal(
    validateSupabaseConfig(
      'https://demo.supabase.co',
      'eyJhbGciOiJIUzI1NiI has whitespace inside key'
    ).valid,
    false
  );
});

test('validateSupabaseConfig trims valid https:// URL and anon key', () => {
  const res = validateSupabaseConfig(
    '  https://abcdefghijk.supabase.co  ',
    '  eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9_valid_key_12345  '
  );
  assert.equal(res.valid, true);
  assert.equal(res.url, 'https://abcdefghijk.supabase.co');
  assert.equal(res.anonKey, 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9_valid_key_12345');
});

test('withAuthTimeout returns resolved value immediately when fast', async () => {
  const res = await withAuthTimeout(Promise.resolve('ok-profile'), 500, null);
  assert.equal(res.timedOut, false);
  assert.equal(res.value, 'ok-profile');
});

test('withAuthTimeout resolves to fallback when task rejects', async () => {
  const res = await withAuthTimeout<string | null>(
    Promise.reject(new Error('network error')),
    500,
    null
  );
  assert.equal(res.timedOut, false);
  assert.equal(res.value, null);
});

test('withAuthTimeout resolves safely to fallback when task hangs past timeout', async () => {
  const neverResolves = new Promise<string | null>(() => {
    // intentionally unresolved to simulate stalled Supabase getSession()
  });
  const start = Date.now();
  const res = await withAuthTimeout(neverResolves, 40, null);
  const elapsed = Date.now() - start;
  assert.equal(res.timedOut, true);
  assert.equal(res.value, null);
  assert.ok(elapsed < 500, `Expected timeout fallback quickly, got ${elapsed}ms`);
});
