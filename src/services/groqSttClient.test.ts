import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildGroqTranscriptForGeminiStep1B,
  formatGroqTimecode,
  getReadyOrderedGroqKeys,
  GROQ_MAX_AUDIO_BYTES,
  GROQ_MODELS_API_URL,
  GROQ_WHISPER_API_URL,
  GROQ_WHISPER_DEFAULT_MODEL,
  parseGroqVerboseJsonResponse,
  resetGroqKeyCooldownsForTesting,
  scrubGroqErrorText,
  testGroqApiKey,
  transcribeAudioWithGroqKeyPool,
  transcribeAudioWithGroqWhisper,
} from './groqSttClient.ts';

test('parseGroqVerboseJsonResponse filters empty text, high no_speech_prob, and hallucinations while clamping times', () => {
  const raw = {
    language: 'Vietnamese',
    duration: 14.5,
    segments: [
      { start: -0.4, end: 0.05, text: '  Xin chào   mọi người  ', no_speech_prob: 0.12 },
      { start: 1.0, end: 2.5, text: '   ', no_speech_prob: 0.1 },
      { start: 2.5, end: 4.0, text: '...', no_speech_prob: 0.2 },
      { start: 4.0, end: 5.5, text: 'Tiếng ồn nền không lời', no_speech_prob: 0.86 },
      { start: 5.5, end: 7.2, text: 'la la la la la', no_speech_prob: 0.15 },
      { start: 7.2, end: 8.5, text: 'thank you thank you thank you thank you', no_speech_prob: 0.2 },
      { start: 8.5, end: 9.8, text: 'Subtitles by Amara.org', no_speech_prob: 0.1 },
      { start: 9.9, end: 12.4, text: 'Hôm nay anh giới thiệu sản phẩm mới nhé!', no_speech_prob: 0.85 },
    ],
  };

  const parsed = parseGroqVerboseJsonResponse(raw);
  assert.ok(parsed);
  assert.equal(parsed.language, 'Vietnamese');
  assert.equal(parsed.durationSec, 14.5);
  assert.equal(parsed.modelUsed, GROQ_WHISPER_DEFAULT_MODEL);
  assert.equal(parsed.segments.length, 2);

  // Segment 0: clamped startSec >= 0 and guaranteed endSec > startSec + 0.15
  assert.equal(parsed.segments[0].startSec, 0);
  assert.ok(parsed.segments[0].endSec > parsed.segments[0].startSec + 0.15);
  assert.equal(parsed.segments[0].text, 'Xin chào mọi người');

  // Segment 1: no_speech_prob === 0.85 is kept (strictly > 0.85 is dropped)
  assert.equal(parsed.segments[1].startSec, 9.9);
  assert.equal(parsed.segments[1].endSec, 12.4);
  assert.equal(parsed.segments[1].text, 'Hôm nay anh giới thiệu sản phẩm mới nhé!');
});

test('parseGroqVerboseJsonResponse returns null when all segments are filtered out or invalid', () => {
  assert.equal(parseGroqVerboseJsonResponse(null), null);
  assert.equal(parseGroqVerboseJsonResponse({ segments: [] }), null);
  assert.equal(
    parseGroqVerboseJsonResponse({
      segments: [
        { start: 0, end: 2, text: 'aaaaaaaaaa', no_speech_prob: 0.1 },
        { start: 2, end: 4, text: 'Silence hallu', no_speech_prob: 0.92 },
      ],
    }),
    null
  );
});

test('formatGroqTimecode and buildGroqTranscriptForGeminiStep1B format MM:SS.s with safe carry-over', () => {
  assert.equal(formatGroqTimecode(0), '00:00.0');
  assert.equal(formatGroqTimecode(1.24), '00:01.2');
  assert.equal(formatGroqTimecode(59.96), '01:00.0');
  assert.equal(formatGroqTimecode(65.8), '01:05.8');

  const lines = buildGroqTranscriptForGeminiStep1B({
    text: 'Chào anh Em tới rồi',
    language: 'Vietnamese',
    durationSec: 66,
    modelUsed: GROQ_WHISPER_DEFAULT_MODEL,
    segments: [
      { startSec: 1.24, endSec: 3.5, text: 'Chào anh' },
      { startSec: 65.8, endSec: 68.1, text: 'Em tới rồi' },
    ],
  });

  assert.deepEqual(lines, [
    { s: '00:01.2', e: '00:03.5', text: 'Chào anh' },
    { s: '01:05.8', e: '01:08.1', text: 'Em tới rồi' },
  ]);
});

test('transcribeAudioWithGroqWhisper sends expected Authorization & FormData fields and parses verbose_json', async () => {
  const fakeKey = 'gsk_testSecretValue1234567890abcd';
  let capturedUrl = '';
  let capturedAuth = '';
  let capturedModel = '';
  let capturedFormat = '';
  let capturedTemp = '';
  let capturedHasFile = false;

  const mockFetch: typeof fetch = async (input, init) => {
    capturedUrl = String(input);
    const headers = init?.headers as Record<string, string>;
    capturedAuth = headers?.Authorization ?? '';
    const form = init?.body as FormData;
    assert.ok(form instanceof FormData);
    capturedModel = String(form.get('model') ?? '');
    capturedFormat = String(form.get('response_format') ?? '');
    capturedTemp = String(form.get('temperature') ?? '');
    capturedHasFile = form.get('file') instanceof Blob;

    return new Response(
      JSON.stringify({
        language: 'Vietnamese',
        duration: 4.2,
        segments: [
          { start: 0.3, end: 2.1, text: 'Chào bạn nhé', no_speech_prob: 0.05 },
          { start: 2.2, end: 4.0, text: 'Hôm nay thế nào', no_speech_prob: 0.08 },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  const result = await transcribeAudioWithGroqWhisper({
    apiKey: `  ${fakeKey}  `,
    audioBlob: new Blob([new Uint8Array(64)], { type: 'audio/wav' }),
    fileName: 'clip.wav',
    fetchImpl: mockFetch,
  });

  assert.equal(capturedUrl, GROQ_WHISPER_API_URL);
  assert.equal(capturedAuth, `Bearer ${fakeKey}`);
  assert.equal(capturedModel, 'whisper-large-v3-turbo');
  assert.equal(capturedFormat, 'verbose_json');
  assert.equal(capturedTemp, '0');
  assert.equal(capturedHasFile, true);
  assert.equal(result.segments.length, 2);
  assert.equal(result.modelUsed, GROQ_WHISPER_DEFAULT_MODEL);
});

test('transcribeAudioWithGroqWhisper NEVER leaks gsk_ API key on HTTP 401/429 errors', async () => {
  const secretKey = 'gsk_SuperSecretKeyLeakTest987654321';

  for (const status of [401, 429]) {
    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          error: {
            message: `Invalid or rate-limited credentials for ${secretKey} (Bearer ${secretKey})`,
          },
        }),
        { status, headers: { 'Content-Type': 'application/json' } }
      );

    await assert.rejects(
      () =>
        transcribeAudioWithGroqWhisper({
          apiKey: secretKey,
          audioBlob: new Blob([new Uint8Array(32)], { type: 'audio/wav' }),
          fetchImpl: mockFetch,
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.ok(err.message.includes(`Groq HTTP ${status}`));
        assert.equal(err.message.includes(secretKey), false, 'Raw API key must never appear in error');
        assert.equal(
          /gsk_[A-Za-z0-9_-]{8,}/.test(err.message),
          false,
          'No unredacted gsk_ token pattern may appear in error'
        );
        return true;
      }
    );
  }

  const scrubbed = scrubGroqErrorText(`Failed with key ${secretKey}`, secretKey);
  assert.equal(scrubbed.includes(secretKey), false);
});

test('transcribeAudioWithGroqWhisper rejects oversized blob > 24MB and respects AbortSignal', async () => {
  const oversizedBlob = { size: GROQ_MAX_AUDIO_BYTES + 1 } as Blob;
  await assert.rejects(
    () =>
      transcribeAudioWithGroqWhisper({
        apiKey: 'gsk_validLookingKey1234567890',
        audioBlob: oversizedBlob,
      }),
    /24 MB/
  );

  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () =>
      transcribeAudioWithGroqWhisper({
        apiKey: 'gsk_validLookingKey1234567890',
        audioBlob: new Blob([new Uint8Array(16)], { type: 'audio/wav' }),
        signal: ac.signal,
      }),
    (err: unknown) => err instanceof Error && err.name === 'AbortError'
  );
});

test('testGroqApiKey probes /openai/v1/models with 0 tokens, detects Whisper/Llama, and never leaks secrets on 401', async () => {
  const badFormat = await testGroqApiKey('AIzaNotGroq');
  assert.equal(badFormat.ok, false);

  const goodKey = 'gsk_ZeroTokenModelsProbeKey123456';
  let calledUrl = '';
  let calledMethod = '';
  const okRes = await testGroqApiKey(goodKey, undefined, (async (url, init) => {
    calledUrl = String(url);
    calledMethod = String(init?.method || '');
    return new Response(
      JSON.stringify({
        data: [{ id: 'whisper-large-v3-turbo' }, { id: 'llama-3.3-70b-versatile' }],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch);

  assert.equal(calledUrl, GROQ_MODELS_API_URL);
  assert.equal(calledMethod, 'GET');
  assert.equal(okRes.ok, true);
  assert.equal(okRes.modelCount, 2);
  assert.equal(okRes.hasWhisper, true);
  assert.equal(okRes.hasLlama, true);

  const badKey = 'gsk_RevokedGroqKeyMustNotLeak9999';
  const failRes = await testGroqApiKey(badKey, undefined, (async () =>
    new Response(`Unauthorized key ${badKey}`, { status: 401 })) as typeof fetch);
  assert.equal(failRes.ok, false);
  assert.equal(failRes.error?.includes(badKey), false);
});

test('transcribeAudioWithGroqKeyPool rotates from 429 Key #1 to ready Key #2 and cools Key #1 for subsequent calls', async () => {
  resetGroqKeyCooldownsForTesting();
  const k1 = 'gsk_PoolSttKeyOne11111111111111';
  const k2 = 'gsk_PoolSttKeyTwo22222222222222';
  const attemptedAuthHeaders: string[] = [];

  const mockFetch: typeof fetch = async (_url, init) => {
    const auth = (init?.headers as Record<string, string>)?.Authorization ?? '';
    attemptedAuthHeaders.push(auth);
    if (auth.includes(k1)) {
      return new Response(JSON.stringify({ error: { message: 'rate limit' } }), { status: 429 });
    }
    return new Response(
      JSON.stringify({
        language: 'Vietnamese',
        duration: 2.0,
        segments: [{ start: 0, end: 1.8, text: 'Xin chào từ key hai', no_speech_prob: 0.05 }],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  try {
    const res = await transcribeAudioWithGroqKeyPool({
      apiKeys: [k1, k2],
      audioBlob: new Blob([new Uint8Array(64)], { type: 'audio/wav' }),
      fetchImpl: mockFetch,
    });

    assert.equal(res.segments[0].text, 'Xin chào từ key hai');
    assert.deepEqual(attemptedAuthHeaders, [`Bearer ${k1}`, `Bearer ${k2}`]);
    // Key #1 is now cooling so Key #2 must be prioritized first on the next request
    assert.deepEqual(getReadyOrderedGroqKeys([k1, k2]), [k2, k1]);
  } finally {
    resetGroqKeyCooldownsForTesting();
  }
});

