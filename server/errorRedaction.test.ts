import test from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'http';
import { redactServerErrorText } from './errorRedaction.ts';
import vaultHandler from '../api/vault.ts';
import adminTrialPoolHandler from '../api/admin-trial-pool.ts';

function createMockRes() {
  const headers: Record<string, string> = {};
  let statusCode = 200;
  let body: unknown = null;

  const res = {
    get statusCode() {
      return statusCode;
    },
    set statusCode(val: number) {
      statusCode = val;
    },
    setHeader(name: string, value: string) {
      headers[name.toLowerCase()] = value;
    },
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(payload: unknown) {
      body = payload;
    },
    end(chunk?: unknown) {
      if (typeof chunk === 'string') {
        try {
          body = JSON.parse(chunk);
        } catch {
          body = chunk;
        }
      }
    },
  } as unknown as ServerResponse & {
    status: (code: number) => ServerResponse;
    json: (payload: unknown) => void;
  };

  return {
    res,
    getStatus: () => statusCode,
    getBody: () => body as Record<string, unknown>,
  };
}

test('redactServerErrorText scrubs Azure keys, multi-key GEMINI_API_KEYS, Replicate r8_, sb_secret_, JWTs, and Bearer headers', () => {
  const prevAzureTr = process.env.AZURE_TRANSLATOR_KEY;
  const prevAzureSp = process.env.AZURE_SPEECH_KEY;
  const prevMultiGemini = process.env.GEMINI_API_KEYS;

  process.env.AZURE_TRANSLATOR_KEY = 'azure-translator-secret-999111';
  process.env.AZURE_SPEECH_KEY = 'azure-speech-secret-888222';
  process.env.GEMINI_API_KEYS = 'customPoolSecretOne111,customPoolSecretTwo222';

  try {
    const raw = [
      'Failed Azure translate key=azure-translator-secret-999111',
      'speech=azure-speech-secret-888222',
      'pool1=customPoolSecretOne111 pool2=customPoolSecretTwo222',
      'rep=r8_ReplicateProdToken1234567890',
      'supa=sb_secret_OpaqueKey9876543210',
      'jwt=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturePartABC123',
      'auth=Bearer tok_secret_session_value_12345',
    ].join(' | ');

    const redacted = redactServerErrorText(raw);
    assert.equal(redacted.includes('azure-translator-secret-999111'), false);
    assert.equal(redacted.includes('azure-speech-secret-888222'), false);
    assert.equal(redacted.includes('customPoolSecretOne111'), false);
    assert.equal(redacted.includes('customPoolSecretTwo222'), false);
    assert.equal(redacted.includes('r8_ReplicateProdToken1234567890'), false);
    assert.equal(redacted.includes('sb_secret_OpaqueKey9876543210'), false);
    assert.equal(redacted.includes('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'), false);
    assert.equal(redacted.includes('tok_secret_session_value_12345'), false);
    assert.ok(redacted.includes('[REDACTED]'));
  } finally {
    if (prevAzureTr === undefined) delete process.env.AZURE_TRANSLATOR_KEY;
    else process.env.AZURE_TRANSLATOR_KEY = prevAzureTr;
    if (prevAzureSp === undefined) delete process.env.AZURE_SPEECH_KEY;
    else process.env.AZURE_SPEECH_KEY = prevAzureSp;
    if (prevMultiGemini === undefined) delete process.env.GEMINI_API_KEYS;
    else process.env.GEMINI_API_KEYS = prevMultiGemini;
  }
});

test('api/vault rejects oversized pre-parsed object req.body with 413 PAYLOAD_TOO_LARGE', async () => {
  const mockRes = createMockRes();
  const oversizedObject = {
    apiKeyState: { keys: [{ key: 'x'.repeat(300 * 1024) }] },
  };
  await vaultHandler(
    {
      method: 'POST',
      headers: {},
      body: oversizedObject,
    } as unknown as IncomingMessage & { body?: unknown },
    mockRes.res
  );

  assert.equal(mockRes.getStatus(), 413);
  assert.equal(mockRes.getBody().code, 'PAYLOAD_TOO_LARGE');
});

test('api/admin-trial-pool rejects oversized pre-parsed object req.body with 413', async () => {
  const mockRes = createMockRes();
  const oversizedObject = {
    systemKeys: ['k'.repeat(270 * 1024)],
  };
  await adminTrialPoolHandler(
    {
      method: 'POST',
      headers: {},
      body: oversizedObject,
    } as unknown as IncomingMessage & { body?: unknown },
    mockRes.res
  );

  assert.equal(mockRes.getStatus(), 413);
  assert.equal(mockRes.getBody().ok, false);
});
