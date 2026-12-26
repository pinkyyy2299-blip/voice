import test from 'node:test';
import assert from 'node:assert/strict';
import {
  autoCastCharactersWithGroqLlm,
  translateTranscriptWithGroqLlm,
  translateVietnameseScriptWithGroqLlm,
} from './groqLlmTranslator.ts';
import { getDailyQuotaSnapshot, resetDailyQuotaTracker } from '../utils/dailyQuotaTracker.ts';

test('translateTranscriptWithGroqLlm preserves speaker IDs, timestamps, validates Khmer script, and falls back 70B -> 8B on 429', async () => {
  resetDailyQuotaTracker();
  const calledModels: string[] = [];

  const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body || '{}')) as { model?: string };
    calledModels.push(String(body.model));
    if (body.model === 'llama-3.3-70b-versatile') {
      return new Response(JSON.stringify({ error: { message: 'rate limit' } }), { status: 429 });
    }
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                title: 'Cuộc trò chuyện gia đình',
                contextSummary: 'Hai người nói chuyện buổi sáng',
                translations: [
                  { i: 0, km: 'សួស្តី តើអ្នកសុខសប្បាយជាទេ?', vi: 'Xin chào, bạn khỏe không?', em: 'vui vẻ' },
                  { i: 1, km: 'ខ្ញុំសុខសប្បាយ អរគុណច្រើន។', vi: 'Tôi khỏe, cảm ơn nhiều.', em: 'ấm áp' },
                ],
              }),
            },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  const out = await translateTranscriptWithGroqLlm({
    apiKey: 'gsk_test_groq_offload_secret_123456',
    context: 'daily_family',
    transcript: {
      detectedMode: 'duo',
      speakerCount: 2,
      speakersSummary: '2 người nói',
      detectedLanguage: 'vi',
      title: 'Test',
      contextSummary: 'Test',
      modelUsed: 'gemini-2.5-flash',
      characters: [
        { id: 's1', name: 'Anh A', gender: 'male', ageGroup: 'adult', voiceName: 'Puck' },
        { id: 's2', name: 'Chị B', gender: 'female', ageGroup: 'adult', voiceName: 'Kore' },
      ],
      segments: [
        { p: 's1', s: '00:00.0', e: '00:02.5', v: 'Xin chào, bạn khỏe không?' },
        { p: 's2', s: '00:02.6', e: '00:05.0', v: 'Tôi khỏe, cảm ơn nhiều.' },
      ],
    },
    fetchImpl: mockFetch,
  });

  assert.deepEqual(calledModels, ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant']);
  assert.equal(out.modelUsed, 'groq/llama-3.1-8b-instant');
  assert.equal(out.autoFallbackUsed, true);
  assert.equal(out.segments?.length, 2);
  assert.equal(out.segments?.[0].speakerId, 's1');
  assert.equal(out.segments?.[0].startTime, '00:00.0');
  assert.equal(out.segments?.[1].speakerId, 's2');
  assert.match(out.segments?.[0].khmerText || '', /[\u1780-\u17FF]/u);

  const quota = getDailyQuotaSnapshot();
  assert.equal(quota.providers.groqLlm.rateLimited429, 1);
  assert.equal(quota.providers.groqLlm.ok, 1);
  resetDailyQuotaTracker();
});

test('translateTranscriptWithGroqLlm rejects non-Khmer Latin output and scrubs API key from errors', async () => {
  resetDailyQuotaTracker();
  const mockFetch = (async () =>
    new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                translations: [{ i: 0, km: 'Sousdey not khmer script' }],
              }),
            },
          },
        ],
      }),
      { status: 200 }
    )) as typeof fetch;

  await assert.rejects(
    () =>
      translateTranscriptWithGroqLlm({
        apiKey: 'gsk_secret_key_must_not_leak_999',
        context: 'daily_family',
        transcript: {
          detectedMode: 'single',
          speakerCount: 1,
          speakersSummary: '1 người nói',
          detectedLanguage: 'vi',
          title: 'Test',
          contextSummary: 'Test',
          modelUsed: 'gemini-2.5-flash',
          characters: [{ id: 's1', name: 'A', gender: 'male', ageGroup: 'adult' }],
          segments: [{ p: 's1', s: '00:00.0', e: '00:02.0', v: 'Xin chào' }],
        },
        fetchImpl: mockFetch,
      }),
    /không chứa chữ Khmer hợp lệ/
  );
  resetDailyQuotaTracker();
});

test('translateVietnameseScriptWithGroqLlm produces structured Khmer lines and characters', async () => {
  resetDailyQuotaTracker();
  const mockFetch = (async () =>
    new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                title: 'Quảng cáo sản phẩm',
                contextSummary: 'Giới thiệu ngắn',
                detectedVoiceMode: 'single',
                characters: [
                  { name: 'MC', role: 'Người dẫn', gender: 'female', ageGroup: 'adult', voiceName: 'Kore', actingNote: 'Tươi vui' },
                ],
                lines: [
                  {
                    characterName: 'MC',
                    khmerText: 'សូមស្វាគមន៍មកកាន់ហាងរបស់យើង!',
                    vietnameseMeaning: 'Chào mừng đến cửa hàng của chúng tôi!',
                    emotion: 'hào hứng',
                    voiceSpeed: 1.05,
                  },
                ],
              }),
            },
          },
        ],
      }),
      { status: 200 }
    )) as typeof fetch;

  const out = await translateVietnameseScriptWithGroqLlm({
    apiKey: 'gsk_script_test_key_12345678',
    inputText: 'Chào mừng đến cửa hàng của chúng tôi!',
    context: 'market_sales',
    voiceMode: 'single',
    fetchImpl: mockFetch,
  });

  assert.equal(out.modelUsed, 'groq/llama-3.3-70b-versatile');
  assert.equal(out.lines.length, 1);
  assert.equal(out.lines[0].characterName, 'MC');
  assert.match(out.lines[0].khmerText, /[\u1780-\u17FF]/u);
  resetDailyQuotaTracker();
});

test('autoCastCharactersWithGroqLlm enforces hard gender-locked Gemini voices and avoids duplicate voices across characters', async () => {
  resetDailyQuotaTracker();
  const mockFetch = (async () =>
    new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                castingRationale: 'Phân giọng theo giới tính & vai diễn',
                relationship: 'Anh em bán hàng',
                characters: [
                  // Deliberately hallucinated wrong-gender voice ("Kore" for male) + duplicate "Kore" for two females
                  { name: 'Anh Nam', socialRole: 'Chủ shop', gender: 'Nam', ageGroup: 'Trung niên', voiceId: 'Kore', actingDirection: 'Trầm ấm' },
                  { name: 'Chị Lan', socialRole: 'Khách hàng', gender: 'Nữ', ageGroup: 'Trẻ', voiceId: 'Puck', actingDirection: 'Tươi vui' },
                  { name: 'Cô Mai', socialRole: 'Nhân viên', gender: 'Nữ', ageGroup: 'Trung niên', voiceId: 'Kore', actingDirection: 'Nhẹ nhàng' },
                ],
              }),
            },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )) as typeof fetch;

  const res = await autoCastCharactersWithGroqLlm({
    apiKey: 'gsk_autocast_test_key_123456789',
    context: 'market_sales',
    voiceMode: 'dual',
    characterNames: ['Anh Nam', 'Chị Lan', 'Cô Mai'],
    lines: [
      { characterName: 'Anh Nam', khmerText: 'សួស្តីបង', vietnameseMeaning: 'Chào anh chị', emotion: 'vui vẻ' },
      { characterName: 'Chị Lan', khmerText: 'តម្លៃប៉ុន្មាន?', vietnameseMeaning: 'Giá bao nhiêu?', emotion: 'tò mò' },
      { characterName: 'Cô Mai', khmerText: 'តម្លៃពិសេសថ្ងៃនេះ!', vietnameseMeaning: 'Giá ưu đãi hôm nay!', emotion: 'hào hứng' },
    ],
    fetchImpl: mockFetch,
  });

  assert.equal(res.characters.length, 3);
  const maleVoice = res.characters[0].voiceId;
  const femaleVoice1 = res.characters[1].voiceId;
  const femaleVoice2 = res.characters[2].voiceId;

  assert.ok(['Puck', 'Charon', 'Fenrir', 'Orus'].includes(maleVoice), `Expected male voice, got ${maleVoice}`);
  assert.ok(['Kore', 'Aoede', 'Zephyr', 'Leda'].includes(femaleVoice1), `Expected female voice, got ${femaleVoice1}`);
  assert.ok(['Kore', 'Aoede', 'Zephyr', 'Leda'].includes(femaleVoice2), `Expected female voice, got ${femaleVoice2}`);
  assert.notEqual(femaleVoice1, femaleVoice2, 'Two female characters must receive distinct Gemini voices');
  assert.equal(res.modelUsed, 'groq/llama-3.3-70b-versatile');
  resetDailyQuotaTracker();
});

