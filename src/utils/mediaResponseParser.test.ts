import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeAudioAmplitudeMetrics,
  formatMediaDiagnosticsRawError,
  normalizeMediaAnalysisPayload,
  normalizeSegmentTimeRange,
  parsePlainTextDialogueFallback,
} from './mediaResponseParser';
import { buildCastAndLinesFromMediaAnalysis } from './scriptHelpers';

test('computeAudioAmplitudeMetrics detects silent buffers and active speech signals accurately', () => {
  const silent = new Float32Array(1600);
  const silentMetrics = computeAudioAmplitudeMetrics(silent);
  assert.equal(silentMetrics.isSilent, true);
  assert.equal(silentMetrics.peak, 0);

  const quietNoise = new Float32Array(1600).fill(0.00005);
  assert.equal(computeAudioAmplitudeMetrics(quietNoise).isSilent, true);

  const speech = new Float32Array(1600);
  for (let i = 0; i < speech.length; i++) {
    speech[i] = Math.sin(i * 0.1) * 0.35;
  }
  const speechMetrics = computeAudioAmplitudeMetrics(speech);
  assert.equal(speechMetrics.isSilent, false);
  assert.ok(speechMetrics.peak > 0.3);
  assert.ok(speechMetrics.rms > 0.1);
});

test('normalizeMediaAnalysisPayload parses unified segments/speakerId/voiceId schema cleanly', () => {
  const normalized = normalizeMediaAnalysisPayload({
    detectedMode: 'duo',
    characters: [
      { id: 'spk_1', name: 'Cô bán hàng', gender: 'Nữ', ageGroup: 'Trung niên', voiceId: 'Kore' },
      { id: 'spk_2', name: 'Anh khách', gender: 'Nam', ageGroup: 'Thanh niên', voiceId: 'Orus' },
    ],
    segments: [
      {
        speakerId: 'spk_1',
        startTime: '00:00.5',
        endTime: '00:04.2',
        khmerText: 'សួស្តីបង! ចង់ទិញអីដែរហ្នឹង?',
        vietnameseText: 'Chào anh! Anh muốn mua gì nè?',
        emotion: 'Vui vẻ',
      },
      {
        speakerId: 'spk_2',
        startTime: '00:04.8',
        endTime: '00:08.0',
        khmerText: 'យកកាហ្វេទឹកកកមួយកែវណាបង!',
        vietnameseText: 'Cho em một ly cà phê đá nha chị!',
        emotion: 'Thân thiện',
      },
    ],
  });

  assert.equal(normalized.detectedMode, 'duo');
  assert.equal(normalized.segments.length, 2);
  assert.equal(normalized.lines.length, 2);
  assert.equal(normalized.segments[0].characterName, 'Cô bán hàng');
  assert.equal(normalized.segments[1].characterName, 'Anh khách');
  assert.equal(normalized.segments[0].vietnameseMeaning, 'Chào anh! Anh muốn mua gì nè?');

  const built = buildCastAndLinesFromMediaAnalysis(normalized);
  assert.equal(built.voiceMode, 'dual');
  assert.equal(built.characters.length, 2);
  assert.equal(built.characters[0].voiceId, 'Kore');
  // Anh khách (young male) is automatically matched to young/adult male voice (Fenrir), not elder Orus
  assert.equal(built.characters[1].voiceId, 'Fenrir');
  assert.equal(built.lines.length, 2);
  assert.equal(built.lines[0].characterId, built.characters[0].id);
  assert.equal(built.lines[1].characterId, built.characters[1].id);
});

test('normalizeMediaAnalysisPayload accepts multi-alias keys (dialogues/transcript/items/array) without dropping lines missing optional fields', () => {
  const fromDialogues = normalizeMediaAnalysisPayload({
    dialogues: [
      { speaker: 'Reviewer', text: 'សួស្តីអ្នកទាំងអស់គ្នា!', translation: 'Chào mọi người!' },
      { khmer: 'ថ្ងៃនេះម្ហូបឆ្ងាញ់ហ្មង!' }, // Missing speaker, timestamps, emotion, vietnameseText -> MUST NOT DROP
    ],
  });
  assert.equal(fromDialogues.segments.length, 2);
  assert.equal(fromDialogues.segments[0].khmerText, 'សួស្តីអ្នកទាំងអស់គ្នា!');
  assert.equal(fromDialogues.segments[0].vietnameseText, 'Chào mọi người!');
  assert.equal(fromDialogues.segments[1].emotion, 'Tự nhiên');

  const fromBareArray = normalizeMediaAnalysisPayload([
    { content: 'តោះទៅញ៉ាំបាយទាំងអស់គ្នាណា!', meaning: 'Đi ăn cơm thôi cả nhà ơi!' },
  ]);
  assert.equal(fromBareArray.segments.length, 1);
  assert.equal(fromBareArray.segments[0].khmerText, 'តោះទៅញ៉ាំបាយទាំងអស់គ្នាណា!');
});

test('parsePlainTextDialogueFallback rescues pipe-delimited plain text output into valid segments and characters', () => {
  const rawPlainText = `
[00:00.2 - 00:04.0] | Nhân vật 1 | សួស្តីបងប្អូនទាំងអស់គ្នា! | Chào anh chị em cả nhà!
[00:04.5 - 00:08.1] | Nhân vật 2 | ថ្ងៃនេះយើងទៅលេងផ្សារណា! | Hôm nay mình đi dạo chợ nha!
[00:08.5 - 00:12.0] | Nhân vật 1 | តោះទៅហ្មង! | Đi liền luôn!
`;

  const rescued = parsePlainTextDialogueFallback(rawPlainText);
  assert.ok(rescued);
  assert.equal(rescued.usedPlainTextFallback, true);
  assert.equal(rescued.detectedMode, 'duo');
  assert.equal(rescued.characters.length, 2);
  assert.equal(rescued.segments.length, 3);
  assert.equal(rescued.segments[0].startTime, '00:00.2');
  assert.equal(rescued.segments[0].endTime, '00:04.0');
  assert.equal(rescued.segments[1].characterName, 'Nhân vật 2');
  assert.equal(rescued.segments[2].vietnameseText, 'Đi liền luôn!');
});

test('normalizeMediaAnalysisPayload keeps items with only vietnameseText or text and fills safe defaults', () => {
  const normalized = normalizeMediaAnalysisPayload({
    segments: [
      { vietnameseText: 'Chỉ có nghĩa tiếng Việt thôi' },
      { text: 'សួស្តីបង!' },
      { speakerId: 'spk_empty' }, // Completely devoid of any text -> dropped
    ],
  });

  assert.equal(normalized.segments.length, 2);
  assert.equal(normalized.segments[0].speakerId, 'spk_1');
  assert.equal(normalized.segments[0].characterName, 'Nhân vật 1');
  assert.equal(normalized.segments[0].vietnameseText, 'Chỉ có nghĩa tiếng Việt thôi');
  assert.equal(normalized.segments[0].khmerText, 'Chỉ có nghĩa tiếng Việt thôi');
  assert.equal(normalized.segments[0].startTime, '00:00.0');
  assert.equal(normalized.segments[0].endTime, '00:03.2');
  assert.equal(normalized.segments[0].emotion, 'Tự nhiên');

  assert.equal(normalized.segments[1].khmerText, 'សួស្តីបង!');
  assert.equal(normalized.segments[1].startTime, '00:03.5');
  assert.equal(normalized.segments[1].endTime, '00:06.7');

  const built = buildCastAndLinesFromMediaAnalysis(normalized);
  assert.equal(built.lines.length, 2);
  assert.equal(built.lines[0].startTime, '00:00.0');
});

test('parsePlainTextDialogueFallback respects explicit MODE: single / MODE: duo header lines', () => {
  const singleText = `
MODE: single
[00:00 - 00:05] | Nhân vật 1 | សួស្តីអ្នកទាំងអស់គ្នា! | Chào mọi người!
[00:05 - 00:09] | Nhân vật 1 | ថ្ងៃនេះខ្ញុំនឹងណែនាំផលិតផលថ្មី។ | Hôm nay mình sẽ giới thiệu sản phẩm mới.
`;
  const parsedSingle = parsePlainTextDialogueFallback(singleText);
  assert.ok(parsedSingle);
  assert.equal(parsedSingle.detectedMode, 'single');
  assert.equal(parsedSingle.segments.length, 2);
  assert.equal(parsedSingle.segments[0].startTime, '00:00');
  assert.equal(parsedSingle.segments[0].endTime, '00:05');

  const duoText = `
MODE: duo
RELATIONSHIP: Chú lớn tuổi trò chuyện với Cô bán hàng trẻ lễ phép
CHAR: Chú khách | male | elder | 55–65 tuổi | Chú lớn tuổi | Trầm ấm, hiền hậu | Giọng nam trầm chậm
CHAR: Cô bán hàng | female | young | 22–28 tuổi | Cô bán hàng | Tươi sáng, niềm nở | Giọng nữ trẻ rõ nét
[00:00 - 00:04] | Chú khách | តោះទៅញ៉ាំកាហ្វេ! | Đi uống cà phê thôi!
[00:04 - 00:07] | Cô bán hàng | ចាស៎ លោកពូ! | Dạ chú ạ!
`;
  const parsedDuo = parsePlainTextDialogueFallback(duoText);
  assert.ok(parsedDuo);
  assert.equal(parsedDuo.detectedMode, 'duo');
  assert.equal(parsedDuo.segments.length, 2);
  assert.equal(parsedDuo.characters[0].ageRange, '55–65 tuổi');
  assert.equal(parsedDuo.characters[1].socialRole, 'Cô bán hàng');
  assert.match(parsedDuo.relationship || '', /Chú lớn tuổi/);

  const builtRescued = buildCastAndLinesFromMediaAnalysis(parsedDuo);
  assert.equal(builtRescued.characters[0].voiceId, 'Charon');
  assert.equal(builtRescued.characters[1].voiceId, 'Zephyr');
});

test('formatMediaDiagnosticsRawError outputs real apiFinishReason, blockReason, and multi-attempt log without synthetic client codes', () => {
  const raw = formatMediaDiagnosticsRawError({
    model: 'gemini-2.5-flash',
    sentPayload: {
      mimeType: 'video/mp4',
      fileSizeMB: 2.25,
      base64Chars: 3145728,
      usedAudioExtraction: false,
      transport: 'inline',
    },
    apiFinishReason: 'STOP',
    blockReason: 'OTHER',
    rawModelText: '{}',
    attempts: [
      {
        step: 'Lần 1: Phân tích Video/Media (JSON Markdown)',
        model: 'gemini-4-hydrogen',
        transport: 'inline',
        mimeType: 'video/mp4',
        fileSizeMB: 2.25,
        apiFinishReason: 'STOP',
        rawModelText: '{}',
      },
      {
        step: 'Bước cứu 1: Tách Audio WAV 16kHz (Plain-Text)',
        model: 'gemini-4-hydrogen',
        transport: 'inline',
        mimeType: 'audio/wav',
        fileSizeMB: 0.42,
        apiFinishReason: 'STOP',
        rawModelText: '',
      },
      {
        step: 'Bước cứu 2: Đổi Model ổn định + Files API (Plain-Text)',
        model: 'gemini-2.5-flash',
        transport: 'files_api',
        mimeType: 'video/mp4',
        fileSizeMB: 2.25,
        apiFinishReason: 'STOP',
        blockReason: 'OTHER',
        rawModelText: '',
      },
    ],
  });

  const parsed = JSON.parse(raw) as Record<string, unknown>;
  assert.equal(parsed.model, 'gemini-2.5-flash');
  assert.equal(parsed.apiFinishReason, 'STOP');
  assert.equal(parsed.blockReason, 'OTHER');
  assert.equal(parsed.rawModelText, '{}');
  assert.ok(Array.isArray(parsed.attempts));
  assert.equal((parsed.attempts as unknown[]).length, 3);
  assert.equal(raw.includes('AI không tách được câu thoại nào'), false);
  assert.equal(raw.includes('CLIENT_ZERO_SEGMENTS_AFTER_NORMALIZATION'), false);
});

test('formatMediaDiagnosticsRawError preserves verbatim Google rawApiError while scrubbing secrets', () => {
  const raw = formatMediaDiagnosticsRawError({
    model: 'gemini-2.5-pro',
    apiFinishReason: 'HTTP_400',
    sentPayload: {
      mimeType: 'audio/wav',
      fileSizeMB: 6.664,
      usedAudioExtraction: true,
      transport: 'files_api',
    },
    rawApiError:
      'INVALID_ARGUMENT: Request payload size exceeds the limit (key AIzaSySecretGoogleKey1234567890) {"error":{"code":400,"status":"INVALID_ARGUMENT"}}',
    attempts: [
      {
        step: 'Lần 1',
        model: 'gemini-2.5-pro',
        transport: 'files_api',
        apiFinishReason: 'HTTP_400',
        rawApiError: 'Google 400 INVALID_ARGUMENT detail',
      },
    ],
  });

  const parsed = JSON.parse(raw) as Record<string, unknown>;
  assert.equal(typeof parsed.rawApiError, 'string');
  assert.ok(String(parsed.rawApiError).includes('INVALID_ARGUMENT'));
  assert.ok(String(parsed.rawApiError).includes('"code":400'));
  assert.equal(String(parsed.rawApiError).includes('AIzaSySecretGoogleKey'), false);
  assert.ok(String(parsed.rawApiError).includes('REDACTED'));
  const attempts = parsed.attempts as Array<Record<string, unknown>>;
  assert.equal(attempts[0].rawApiError, 'Google 400 INVALID_ARGUMENT detail');
});

test('normalizeSegmentTimeRange repairs reversed, zero-length, and missing timestamps deterministically', () => {
  const reversed = normalizeSegmentTimeRange('00:10.0', '00:05.0', 0);
  assert.equal(reversed.startTime, '00:05.0');
  assert.equal(reversed.endTime, '00:10.0');

  const zeroLength = normalizeSegmentTimeRange('00:05.0', '00:05.0', 0);
  assert.equal(zeroLength.startTime, '00:05.0');
  assert.equal(zeroLength.endTime, '00:07.5');

  const missingBoth = normalizeSegmentTimeRange(undefined, undefined, 7);
  assert.equal(missingBoth.startTime, '00:07.0');
  assert.equal(missingBoth.endTime, '00:10.2');

  const normalizedPayload = normalizeMediaAnalysisPayload({
    segments: [
      {
        speakerId: 'spk_1',
        startTime: '00:12.0',
        endTime: '00:08.0',
        khmerText: 'សួស្តីបង!',
      },
    ],
  });
  assert.equal(normalizedPayload.segments[0].startTime, '00:08.0');
  assert.equal(normalizedPayload.segments[0].endTime, '00:12.0');
});

test('normalizeMediaAnalysisPayload maps compact ch JSON rs field to analysisReason and preserves toneStyle', () => {
  const compact = normalizeMediaAnalysisPayload({
    m: 'single',
    rel: 'Chủ shop review sản phẩm trực tiếp trước ống kính',
    ch: [
      {
        id: 's1',
        n: 'Nữ chủ shop trẻ',
        g: 'female',
        a: 'young',
        ar: '22–28 tuổi',
        r: 'Chủ shop bán hàng',
        t: 'Tươi sáng, nhiệt tình, nhịp nhanh vừa',
        v: 'Zephyr',
        rs: 'Giọng nữ cao sáng khớp hình ảnh cô gái trẻ cầm sản phẩm trên khung hình',
      },
    ],
    sg: [
      {
        s: 's1',
        st: '00:00.3',
        et: '00:03.6',
        kh: 'សួស្តីបងប្អូនទាំងអស់គ្នា!',
        vi: 'Chào cả nhà thân yêu!',
        em: 'Hào hứng',
      },
    ],
  });

  assert.equal(compact.detectedMode, 'single');
  assert.equal(compact.characters.length, 1);
  assert.equal(
    compact.characters[0].analysisReason,
    'Giọng nữ cao sáng khớp hình ảnh cô gái trẻ cầm sản phẩm trên khung hình'
  );
  assert.equal(compact.characters[0].toneStyle, 'Tươi sáng, nhiệt tình, nhịp nhanh vừa');
  assert.equal(compact.characters[0].voiceId, 'Zephyr');
});



