import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_DIAGNOSTIC_ENTRIES,
  addDiagnosticLog,
  clearDiagnosticLogs,
  formatDiagnosticDuration,
  formatDiagnosticsAsText,
  getDiagnosticLogs,
  subscribeDiagnosticLogs,
} from './diagnosticsLog';

test('diagnosticsLog enforces 250-entry ring buffer cap and newest-first order', () => {
  assert.equal(MAX_DIAGNOSTIC_ENTRIES, 250);
  clearDiagnosticLogs();
  let notifications = 0;
  const unsubscribe = subscribeDiagnosticLogs(() => {
    notifications += 1;
  });

  for (let i = 1; i <= MAX_DIAGNOSTIC_ENTRIES + 12; i++) {
    addDiagnosticLog({
      level: 'info',
      category: 'model',
      message: `Entry #${i}`,
      durationMs: i * 10,
    });
  }

  unsubscribe();

  const logs = getDiagnosticLogs();
  assert.equal(logs.length, MAX_DIAGNOSTIC_ENTRIES);
  assert.equal(logs[0].message, `Entry #${MAX_DIAGNOSTIC_ENTRIES + 12}`);
  assert.equal(logs[logs.length - 1].message, 'Entry #13');
  assert.equal(notifications, MAX_DIAGNOSTIC_ENTRIES + 12);

  clearDiagnosticLogs();
  assert.equal(getDiagnosticLogs().length, 0);
});

test('diagnosticsLog scrubs Gemini API keys from message and detail fields', () => {
  clearDiagnosticLogs();

  const entry = addDiagnosticLog({
    level: 'error',
    category: 'rotation',
    message: 'Failed with key AIzaSySecretProductionKey9876543210abcdef',
    detail: 'Authorization: Bearer AIzaSyAnotherSecretKey1122334455667788',
    durationMs: 1245,
  });

  assert.equal(entry.message.includes('AIzaSy'), false);
  assert.ok(entry.message.includes('REDACTED'));
  assert.equal(entry.detail?.includes('AIzaSy'), false);
  assert.ok(entry.detail?.includes('REDACTED'));
  assert.equal(formatDiagnosticDuration(450), '450ms');
  assert.equal(formatDiagnosticDuration(1245), '1.25s');

  const textExport = formatDiagnosticsAsText(getDiagnosticLogs(), {
    authMode: 'supabase',
    activeModel: 'gemini-2.5-pro',
  });
  assert.ok(textExport.includes('KHMER AI VOICE STUDIO PRO — DIAGNOSTICS LOG'));
  assert.ok(textExport.includes('Auth Mode: supabase'));
  assert.ok(textExport.includes('Active Model: gemini-2.5-pro'));
  assert.ok(textExport.includes('1.25s'));
  assert.equal(textExport.includes('AIzaSy'), false);

  clearDiagnosticLogs();
});

test('diagnosticsLog scrubs Replicate r8_, Supabase sb_secret_, Google AQ., JWTs, and Bearer tokens', () => {
  clearDiagnosticLogs();

  const entry = addDiagnosticLog({
    level: 'error',
    category: 'system',
    message: 'Replicate r8_LiveSecretToken998877 & sb_secret_DbKey112233',
    detail:
      'AQ.AbCdEfGh12345678 | eyJhbGciOiJIUzI1NiJ9.eyJ1aWQiOiIxIn0.sigXYZ123 | Bearer my_live_bearer_token_999',
  });

  assert.equal(entry.message.includes('r8_LiveSecretToken'), false);
  assert.equal(entry.message.includes('sb_secret_DbKey'), false);
  assert.equal(entry.detail?.includes('AQ.AbCdEfGh'), false);
  assert.equal(entry.detail?.includes('eyJhbGciOiJIUzI1NiJ9'), false);
  assert.equal(entry.detail?.includes('my_live_bearer_token_999'), false);
  assert.ok(entry.message.includes('[REDACTED]'));
  assert.ok(entry.detail?.includes('[REDACTED]'));

  clearDiagnosticLogs();
});

