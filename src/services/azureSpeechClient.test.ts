import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPersonalAzureKhmerSsml,
  partitionAzureSpeechBatches,
  scrubAzureSpeechErrorText,
  synthesizeWithPersonalAzureSpeech,
  testPersonalAzureSpeechKey,
} from './azureSpeechClient.ts';
import { getDailyQuotaSnapshot, resetDailyQuotaTracker } from '../utils/dailyQuotaTracker.ts';

test('buildPersonalAzureKhmerSsml selects Khmer neural voices by gender and XML-escapes special characters', () => {
  const ssml = buildPersonalAzureKhmerSsml([
    { text: 'សួស្តី <script>&"test"', gender: 'Nữ' },
    { text: 'អរគុណច្រើន', gender: 'Nam' },
  ]);
  assert.match(ssml, /km-KH-SreymomNeural/);
  assert.match(ssml, /km-KH-PisethNeural/);
  assert.match(ssml, /&lt;script&gt;&amp;&quot;test&quot;/);
  assert.doesNotMatch(ssml, /<script>/);
});

test('synthesizeWithPersonalAzureSpeech chunks long input, concatenates 24kHz PCM16, and records azureSpeech quota', async () => {
  resetDailyQuotaTracker();
  const longText = `${'សួស្តីបងប្អូនទាំងអស់គ្នា។ '.repeat(35)}`;
  const batches = partitionAzureSpeechBatches([{ text: longText, gender: 'female' }]);
  assert.ok(batches.length >= 2, 'long script must be partitioned into <=550 char chunks');

  let calls = 0;
  const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls += 1;
    assert.equal(
      String(url),
      'https://southeastasia.tts.speech.microsoft.com/cognitiveservices/v1'
    );
    const headers = init?.headers as Record<string, string>;
    assert.equal(headers['Ocp-Apim-Subscription-Key'], 'az_test_secret_key_1234567890');
    return new Response(new Uint8Array([calls, 0, calls + 1, 0]), { status: 200 });
  }) as typeof fetch;

  const out = await synthesizeWithPersonalAzureSpeech({
    apiKey: 'az_test_secret_key_1234567890',
    region: 'southeastasia',
    lines: [{ text: longText, gender: 'female' }],
    fetchImpl: mockFetch,
  });

  assert.equal(calls, batches.length);
  assert.equal(out.modelUsed, 'azure-speech-byok');
  assert.equal(out.sampleRate, 24000);
  const raw = Buffer.from(out.audioBase64, 'base64');
  assert.equal(raw.length, batches.length * 4);
  assert.equal(getDailyQuotaSnapshot().providers.azureSpeech.ok, 1);
  resetDailyQuotaTracker();
});

test('synthesizeWithPersonalAzureSpeech rejects invalid region slugs and scrubs API keys on failure', async () => {
  resetDailyQuotaTracker();
  await assert.rejects(
    () =>
      synthesizeWithPersonalAzureSpeech({
        apiKey: 'az_secret_key_must_hide_999',
        region: 'eastus.evil.com/path',
        lines: [{ text: 'សួស្តី' }],
      }),
    /Region Azure Speech không hợp lệ/
  );

  const scrubbed = scrubAzureSpeechErrorText(
    'Failed with Ocp-Apim-Subscription-Key=az_secret_key_must_hide_999 and raw az_secret_key_must_hide_999',
    'az_secret_key_must_hide_999'
  );
  assert.ok(!scrubbed.includes('az_secret_key_must_hide_999'));

  await assert.rejects(
    () =>
      synthesizeWithPersonalAzureSpeech({
        apiKey: 'az_secret_key_must_hide_999',
        region: 'eastus',
        lines: [{ text: 'សួស្តី' }],
        fetchImpl: (async () => new Response('quota exceeded az_secret_key_must_hide_999', { status: 429 })) as typeof fetch,
      }),
    (err: unknown) =>
      err instanceof Error &&
      err.message.includes('HTTP 429') &&
      !err.message.includes('az_secret_key_must_hide_999')
  );
  assert.equal(getDailyQuotaSnapshot().providers.azureSpeech.rateLimited429, 1);
  resetDailyQuotaTracker();
});

test('testPersonalAzureSpeechKey verifies voices/list metadata with 0 billable characters', async () => {
  const okRes = await testPersonalAzureSpeechKey({
    apiKey: 'az_probe_key_00000000000001',
    region: 'eastus',
    fetchImpl: (async (url: string | URL | Request) => {
      assert.equal(
        String(url),
        'https://eastus.tts.speech.microsoft.com/cognitiveservices/voices/list'
      );
      return new Response(
        JSON.stringify([
          { Locale: 'km-KH', ShortName: 'km-KH-SreymomNeural' },
          { Locale: 'km-KH', ShortName: 'km-KH-PisethNeural' },
          { Locale: 'en-US', ShortName: 'en-US-JennyNeural' },
        ]),
        { status: 200 }
      );
    }) as typeof fetch,
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.khmerVoiceCount, 2);

  const badRes = await testPersonalAzureSpeechKey({
    apiKey: 'az_probe_key_00000000000001',
    region: 'eastus',
    fetchImpl: (async () => new Response('Unauthorized', { status: 401 })) as typeof fetch,
  });
  assert.equal(badRes.ok, false);
  assert.match(badRes.error || '', /HTTP 401/);
});
