import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  DISPOSABLE_EMAIL_DOMAINS,
  isDisposableEmailDomain,
  validateRegistrationEmail,
} from './emailSecurity';

test('DISPOSABLE_EMAIL_DOMAINS contains at least 80 well-known temporary email domains', () => {
  assert.ok(
    DISPOSABLE_EMAIL_DOMAINS.size >= 80,
    `Expected >= 80 disposable domains, got ${DISPOSABLE_EMAIL_DOMAINS.size}`
  );
  for (const domain of [
    '10minutemail.com',
    '10minutemail.net',
    'tempmail.com',
    'temp-mail.org',
    'temp-mail.io',
    'guerrillamail.com',
    'sharklasers.com',
    'mailinator.com',
    'yopmail.com',
    'yopmail.fr',
    'yopmail.net',
    'mohmal.com',
    'getnada.com',
    'maildrop.cc',
    'trashmail.com',
    'mail.tm',
    'mail.gw',
    'inboxkitten.com',
    'mailsac.com',
  ]) {
    assert.equal(DISPOSABLE_EMAIL_DOMAINS.has(domain), true, `Missing domain: ${domain}`);
  }
});

test('validateRegistrationEmail accepts legitimate emails and normalizes case/whitespace', () => {
  for (const email of [
    'Minh.Nguyen@Gmail.com',
    '  lan_tran+studio@outlook.com  ',
    'contact@khmervoice.vn',
    'team@sub.agency.com.vn',
    'owner@myyopmail.com',
    'sales@notmailinator.com',
    'support@proton.me',
  ]) {
    const res = validateRegistrationEmail(email);
    assert.equal(res.valid, true, `Expected valid email: ${email}`);
    assert.equal(res.normalized, email.trim().toLowerCase());
  }
});

test('validateRegistrationEmail blocks disposable domains and their subdomains', () => {
  for (const email of [
    'spammer@yopmail.com',
    'SPAM@10MinuteMail.NET',
    'bot@mail.guerrillamail.com',
    'alias@a.b.temp-mail.io',
    'x@mailinator.com',
    'y@inbox.mail.tm',
    'z@sub.mailsac.com',
  ]) {
    const res = validateRegistrationEmail(email);
    assert.equal(res.valid, false, `Expected disposable email blocked: ${email}`);
    if (!res.valid) {
      assert.equal(res.reason, 'disposable');
      assert.match(res.error, /email tạm|email 10 phút/i);
    }
  }
  assert.equal(isDisposableEmailDomain('sub.yopmail.fr'), true);
  assert.equal(isDisposableEmailDomain('myyopmail.fr'), false);
});

test('validateRegistrationEmail blocks reserved/test domains and malformed formats', () => {
  for (const email of [
    'user@example.com',
    'user@sub.example.org',
    'user@test.com',
    'admin@localhost',
    'dev@myhost.local',
    'fake@domain.invalid',
  ]) {
    const res = validateRegistrationEmail(email);
    assert.equal(res.valid, false, `Expected reserved email blocked: ${email}`);
    if (!res.valid) {
      assert.equal(res.reason, 'reserved_domain');
    }
  }

  for (const email of [
    '',
    '   ',
    'not-an-email',
    'foo bar@gmail.com',
    'foo@g mail.com',
    'a@@gmail.com',
    '.leading@gmail.com',
    'trailing.@gmail.com',
    'double..dot@gmail.com',
    'user@nodot',
    'user@domain..com',
    'user@domain.c',
    'user@domain.123',
    `user@domain.${'a'.repeat(25)}`,
    `${'a'.repeat(65)}@gmail.com`,
  ]) {
    const res = validateRegistrationEmail(email);
    assert.equal(res.valid, false, `Expected malformed email blocked: "${email}"`);
    if (!res.valid) {
      assert.ok(res.reason === 'empty' || res.reason === 'invalid_format');
    }
  }
});

test('supabase_commercial_schema.sql defines is_disposable_email, hooks handle_new_auth_user, and grants service_role privileges before reload schema', () => {
  const sqlPath = path.resolve(process.cwd(), 'supabase_commercial_schema.sql');
  const sql = fs.readFileSync(sqlPath, 'utf8');

  assert.match(sql, /create or replace function public\.is_disposable_email\(p_email text\)/i);
  assert.match(sql, /public\.is_disposable_email\(v_email\)/i);
  assert.match(sql, /v_duplicate_trial\s*:=\s*true;/i);
  assert.match(sql, /grant usage on schema public to service_role;/i);
  assert.match(sql, /grant all privileges on all tables in schema public to service_role;/i);
  assert.match(sql, /grant all privileges on all sequences in schema public to service_role;/i);
  assert.match(sql, /grant execute on all functions in schema public to service_role;/i);
  assert.match(sql, /alter default privileges in schema public grant all privileges on tables to service_role;/i);
  assert.match(sql, /alter default privileges in schema public grant all privileges on sequences to service_role;/i);

  const grantIdx = sql.indexOf('grant usage on schema public to service_role;');
  const reloadIdx = sql.lastIndexOf("notify pgrst, 'reload schema';");
  assert.ok(grantIdx > 0 && reloadIdx > grantIdx, 'service_role grants must precede notify pgrst reload schema');
});
