import test from 'node:test';
import assert from 'node:assert/strict';
import type { DialogueLine } from '../types';
import {
  DEFAULT_MAX_CHUNK_SEC,
  DEFAULT_MIN_CHUNK_SEC,
  findSilenceSplitPoints,
  LONG_MEDIA_CHUNK_THRESHOLD_SEC,
  mergeChunkedMediaResponses,
  shiftTimecodeByOffset,
  splitMonoSamplesIntoWavChunks,
} from '../audio/silenceChunker';
import { isSkippableTtsLine, mergeAdjacentLinesForTts } from './ttsLineMerger';
import {
  ANALYSIS_CACHE_FLOW_ID,
  base64ToArrayBuffer,
  buildAnalysisCacheKey,
  clearMemoryStudioCacheForTesting,
  getCachedAnalysisFromDb,
  getCachedTtsAudioFromDb,
  saveCachedAnalysisToDb,
  saveCachedTtsAudioToDb,
} from './studioCacheDb';
import { buildPersistentTtsCacheKey, buildTtsSegmentCacheKey } from './ttsSegmentCache';
import { formatPipelineTimingLine } from './pipelineTiming';
import {
  formatMediaDiagnosticsRawError,
  normalizeMediaAnalysisPayload,
} from './mediaResponseParser';

function makeLine(
  id: string,
  characterId: string,
  startTime: string,
  endTime: string,
  khmerText: string
): DialogueLine {
  return {
    id,
    characterId,
    characterName: characterId === 'c1' ? 'Lan' : 'Minh',
    startTime,
    endTime,
    khmerText,
    vietnameseMeaning: '',
    emotion: 'Tự nhiên',
    actingNote: '',
  };
}

test('mergeAdjacentLinesForTts merges consecutive same-speaker lines (<0.7s gap, <=12s) and skips empty/stage-tag lines', () => {
  const lines: DialogueLine[] = [
    makeLine('l1', 'c1', '00:00.0', '00:03.0', 'សួស្តីបង!'),
    makeLine('l2', 'c1', '00:03.4', '00:06.2', 'ថ្ងៃនេះសុខសប្បាយទេ?'), // gap 0.4s -> merge with l1!
    makeLine('l3', 'c1', '00:06.5', '00:08.0', '[nhạc] ...'), // stage tag only -> skip!
    makeLine('l4', 'c2', '00:08.2', '00:11.0', 'បាទ សុខសប្បាយទេអូន!'), // different speaker -> new group
    makeLine('l5', 'c2', '00:12.5', '00:15.0', 'អូនទៅផ្សារមែនទេ?'), // gap 1.5s >= 0.7s -> new group
  ];

  const plan = mergeAdjacentLinesForTts(lines, (l) => l.characterId, { enabled: true });

  assert.equal(plan.stats.originalLineCount, 5);
  assert.equal(plan.stats.skippedEmptyCount, 1);
  assert.equal(plan.stats.mergedGroupCount, 3);
  assert.equal(plan.stats.savedByMergeCount, 1);
  assert.equal(plan.stats.totalApiCallsSavedByPrep, 2);

  const activeGroups = plan.groups.filter((g) => !g.isSkippedEmpty);
  assert.equal(activeGroups.length, 3);
  assert.deepEqual(activeGroups[0].sourceLineIds, ['l1', 'l2']);
  assert.equal(activeGroups[0].targetStartSec, 0);
  assert.equal(activeGroups[0].targetEndSec, 6.2);
  assert.equal(activeGroups[0].mergedKhmerText, 'សួស្តីបង! ថ្ងៃនេះសុខសប្បាយទេ?');

  assert.equal(isSkippableTtsLine('[cười] ...'), true);
  assert.equal(isSkippableTtsLine('ចាស៎!'), false);

  // When toggle is OFF, consecutive lines are NOT merged (empty lines still skipped)
  const unmerged = mergeAdjacentLinesForTts(lines, (l) => l.characterId, { enabled: false });
  assert.equal(unmerged.stats.mergedGroupCount, 4);
  assert.equal(unmerged.stats.savedByMergeCount, 0);

  // Auto Khmer cadence punctuation on merge boundaries + deeper single-speaker merge (1.0s gap, <=15s span)
  const singleSpeakerLines: DialogueLine[] = [
    makeLine('s1', 'c1', '00:00.0', '00:04.0', 'សួស្តីបងប្អូនទាំងអស់គ្នា'), // no trailing punctuation
    makeLine('s2', 'c1', '00:04.2', '00:08.0', 'ថ្ងៃនេះមកញ៉ាំគុយទាវ'), // gap 0.2s < 0.35s -> ', '
    makeLine('s3', 'c1', '00:08.9', '00:13.5', 'ឆ្ងាញ់ខ្លាំងណាស់បង'), // gap 0.9s <= 1.0s & span 13.5s <= 15s -> '។ '
  ];
  const singlePlan = mergeAdjacentLinesForTts(singleSpeakerLines, (l) => l.characterId, {
    enabled: true,
    isSingleSpeaker: true,
  });
  assert.equal(singlePlan.stats.mergedGroupCount, 1);
  assert.equal(singlePlan.stats.savedByMergeCount, 2);
  assert.equal(
    singlePlan.groups[0].mergedKhmerText,
    'សួស្តីបងប្អូនទាំងអស់គ្នា, ថ្ងៃនេះមកញ៉ាំគុយទាវ។ ឆ្ងាញ់ខ្លាំងណាស់បង'
  );
});

test('silenceChunker splits >30s mono audio into 18-24s chunks at RMS silence points and stitches shifted timestamps cleanly', () => {
  assert.equal(LONG_MEDIA_CHUNK_THRESHOLD_SEC, 30);
  assert.equal(DEFAULT_MIN_CHUNK_SEC, 18);
  assert.equal(DEFAULT_MAX_CHUNK_SEC, 24);

  const sampleRate = 8000;
  const totalSec = 60;
  const samples = new Float32Array(sampleRate * totalSec);
  // Fill with steady speech-like amplitude except two clear 2-second silence pockets at 19..21s and 39..41s
  for (let i = 0; i < samples.length; i++) {
    const t = i / sampleRate;
    if ((t >= 19 && t <= 21) || (t >= 39 && t <= 41)) {
      samples[i] = 0;
    } else {
      samples[i] = Math.sin(i * 0.1) * 0.25;
    }
  }

  const splitPoints = findSilenceSplitPoints(samples, sampleRate);
  assert.equal(splitPoints.length, 2);
  assert.ok(splitPoints[0] >= 18.5 && splitPoints[0] <= 21.5);
  assert.ok(splitPoints[1] >= 38.5 && splitPoints[1] <= 41.5);

  const chunks = splitMonoSamplesIntoWavChunks(samples, sampleRate);
  assert.equal(chunks.length, 3);
  assert.equal(chunks[0].offsetSeconds, 0);
  assert.ok(chunks[1].offsetSeconds >= 18.5 && chunks[1].offsetSeconds <= 21.5);
  assert.ok(chunks[2].offsetSeconds >= 38.5 && chunks[2].offsetSeconds <= 41.5);
  assert.ok(chunks[0].sizeBytes > 44);
  assert.ok(chunks[1].sizeBytes > 44);
  assert.ok(chunks[2].sizeBytes > 44);
  assert.equal(chunks[0].sampleRate, 8000);

  // When source sampleRate > 12000 (e.g., 16kHz), chunks are linearly downsampled to 12000 Hz
  const samples16k = new Float32Array(16000 * 42);
  for (let i = 0; i < samples16k.length; i++) {
    const t = i / 16000;
    samples16k[i] = t >= 20 && t <= 22 ? 0 : Math.sin(i * 0.05) * 0.25;
  }
  const chunks12k = splitMonoSamplesIntoWavChunks(samples16k, 16000);
  assert.equal(chunks12k.length, 2);
  assert.equal(chunks12k[0].sampleRate, 12000);
  assert.equal(chunks12k[1].sampleRate, 12000);

  assert.equal(shiftTimecodeByOffset('00:05.5', 106), '01:51.5');

  const stitched = mergeChunkedMediaResponses([
    {
      offsetSeconds: 0,
      response: {
        detectedMode: 'single',
        characters: [{ id: 'spk_1', name: 'MC', gender: 'female', ageGroup: 'young', voiceId: 'Kore' }],
        segments: [
          {
            speakerId: 'spk_1',
            characterName: 'MC',
            startTime: '00:01.0',
            endTime: '00:04.0',
            khmerText: 'សួស្តី!',
            vietnameseText: 'Xin chào!',
          },
        ],
      },
    },
    {
      offsetSeconds: 55,
      response: {
        detectedMode: 'single',
        characters: [{ id: 'spk_1', name: 'MC', gender: 'female', ageGroup: 'young', voiceId: 'Kore' }],
        segments: [
          {
            speakerId: 'spk_1',
            characterName: 'MC',
            startTime: '00:02.0',
            endTime: '00:05.5',
            khmerText: 'អរគុណច្រើន!',
            vietnameseText: 'Cảm ơn nhiều!',
          },
        ],
      },
    },
  ]);

  assert.equal(stitched.segments?.length, 2);
  assert.equal(stitched.segments?.[0].startTime, '00:01.0');
  assert.equal(stitched.segments?.[1].startTime, '00:57.0');
  assert.equal(stitched.segments?.[1].endTime, '01:00.5');
});

test('mergeChunkedMediaResponses prevents Male/Female speaker swap when parallel chunks invert spk_1 and spk_2', () => {
  const stitched = mergeChunkedMediaResponses([
    {
      offsetSeconds: 0,
      response: {
        detectedMode: 'duo',
        speakerCount: 2,
        characters: [
          { id: 'spk_1', name: 'Anh Nam', gender: 'male', ageGroup: 'young', voiceId: 'Puck' },
          { id: 'spk_2', name: 'Chị Lan', gender: 'female', ageGroup: 'young', voiceId: 'Kore' },
        ],
        segments: [
          {
            speakerId: 'spk_1',
            characterName: 'Anh Nam',
            startTime: '00:01.0',
            endTime: '00:04.0',
            khmerText: 'សួស្តីអូន!',
            vietnameseText: 'Chào em!',
          },
          {
            speakerId: 'spk_2',
            characterName: 'Chị Lan',
            startTime: '00:04.5',
            endTime: '00:07.0',
            khmerText: 'ចាស៎ សួស្តីបង!',
            vietnameseText: 'Dạ chào anh!',
          },
        ],
      },
    },
    {
      // Chunk 1 ran in parallel and assigned female -> spk_1 and male -> spk_2!
      offsetSeconds: 55,
      response: {
        detectedMode: 'duo',
        speakerCount: 2,
        characters: [
          { id: 'spk_1', name: 'Người nữ', gender: 'female', ageGroup: 'young', voiceId: 'Aoede' },
          { id: 'spk_2', name: 'Người nam', gender: 'male', ageGroup: 'young', voiceId: 'Fenrir' },
        ],
        segments: [
          {
            speakerId: 'spk_1',
            characterName: 'Người nữ',
            startTime: '00:02.0',
            endTime: '00:05.0',
            khmerText: 'បងទិញអី?',
            vietnameseText: 'Anh mua gì?',
          },
          {
            speakerId: 'spk_2',
            characterName: 'Người nam',
            startTime: '00:05.5',
            endTime: '00:08.5',
            khmerText: 'បងទិញកាហ្វេ!',
            vietnameseText: 'Anh mua cà phê!',
          },
        ],
      },
    },
  ]);

  assert.equal(stitched.segments?.length, 4);
  // Chunk 1's female line (local spk_1) MUST map to canonical spk_2 (Chị Lan, female)!
  assert.equal(stitched.segments?.[2].speakerId, 'spk_2');
  assert.equal(stitched.segments?.[2].characterName, 'Chị Lan');
  // Chunk 1's male line (local spk_2) MUST map to canonical spk_1 (Anh Nam, male)!
  assert.equal(stitched.segments?.[3].speakerId, 'spk_1');
  assert.equal(stitched.segments?.[3].characterName, 'Anh Nam');
});

test('compact JSON keys (s, e, p, k, v, m, n, seg, ch) decode cleanly in normalizeMediaAnalysisPayload', () => {
  const payload = normalizeMediaAnalysisPayload({
    detectedMode: 'duo',
    rel: 'Anh em',
    ch: [
      { id: 'spk_1', n: 'Anh Nam', g: 'male', a: 'young', v: 'Puck' },
      { id: 'spk_2', n: 'Em Lan', g: 'female', a: 'young', v: 'Kore' },
    ],
    seg: [
      { s: '00:00.5', e: '00:03.0', p: 'spk_1', k: 'សួស្តីអូន!', v: 'Chào em!', m: 'Vui vẻ', n: 'Nhẹ nhàng' },
      { s: '00:03.2', e: '00:05.5', p: 'spk_2', k: 'ចាស៎ សួស្តីបង!', v: 'Dạ chào anh!', m: 'Thân thiện' },
    ],
  });

  assert.equal(payload.detectedMode, 'duo');
  assert.equal(payload.relationship, 'Anh em');
  assert.equal(payload.characters.length, 2);
  assert.equal(payload.characters[0].name, 'Anh Nam');
  assert.equal(payload.segments.length, 2);
  assert.equal(payload.segments[0].startTime, '00:00.5');
  assert.equal(payload.segments[0].khmerText, 'សួស្តីអូន!');
  assert.equal(payload.segments[0].vietnameseText, 'Chào em!');
  assert.equal(payload.segments[1].characterName, 'Em Lan');
});

test('studioCacheDb persists Step 1 analysis (SHA-256) and Step 2 TTS ArrayBuffer with zero duplicate calls', async () => {
  clearMemoryStudioCacheForTesting();

  const audioBytes = new Uint8Array([10, 20, 30, 40, 50]);
  const key1 = await buildAnalysisCacheKey(audioBytes, {
    context: 'daily_family',
  });
  const key2 = await buildAnalysisCacheKey(audioBytes, {
    context: 'daily_family',
  });
  assert.equal(ANALYSIS_CACHE_FLOW_ID, 'unified_v1');
  assert.equal(key1, key2);
  assert.ok(key1.startsWith('an_'));
  const keyDifferentContext = await buildAnalysisCacheKey(audioBytes, {
    context: 'sales_livestream',
  });
  const keyDifferentPromptVer = await buildAnalysisCacheKey(audioBytes, {
    context: 'daily_family',
    promptVersion: 'v4',
  });
  assert.notEqual(key1, keyDifferentContext);
  assert.notEqual(key1, keyDifferentPromptVer);

  await saveCachedAnalysisToDb(key1, {
    detectedMode: 'single',
    characters: [],
    segments: [{ speakerId: 'spk_1', khmerText: 'សួស្តី!', startTime: '00:00.0', endTime: '00:02.0' }],
  });
  const hit = await getCachedAnalysisFromDb(key2);
  assert.equal(hit?.segments?.[0]?.khmerText, 'សួស្តី!');

  const ttsKey = buildPersistentTtsCacheKey({
    khmerText: 'សួស្តីបង!',
    voiceName: 'Kore',
    ttsModel: 'gemini-2.5-pro-preview-tts',
    emotion: 'Vui vẻ',
    actingNote: 'Nhẹ nhàng',
    voiceProfileStyle: 'Giọng ấm áp',
  });
  assert.equal(ttsKey, 'សួស្តីបង!::Kore::pro::vui vẻ|nhẹ nhàng|giọng ấm áp');

  const ttsKeyDifferentEmotion = buildPersistentTtsCacheKey({
    khmerText: 'សួស្តីបង!',
    voiceName: 'Kore',
    ttsModel: 'gemini-2.5-pro-preview-tts',
    emotion: 'Tức giận',
    actingNote: 'Nhẹ nhàng',
    voiceProfileStyle: 'Giọng ấm áp',
  });
  assert.notEqual(ttsKey, ttsKeyDifferentEmotion);

  // Changing playbackSpeed (speakingRate) must NOT invalidate RAM TTS cache key
  const ramKeySlow = buildTtsSegmentCacheKey({
    khmerText: 'សួស្តីបង!',
    voiceName: 'Kore',
    speakingRate: 0.9,
    ttsModel: 'gemini-2.5-pro-preview-tts',
    emotion: 'Vui vẻ',
  });
  const ramKeyFast = buildTtsSegmentCacheKey({
    khmerText: 'សួស្តីបង!',
    voiceName: 'Kore',
    speakingRate: 1.25,
    ttsModel: 'gemini-2.5-pro-preview-tts',
    emotion: 'Vui vẻ',
  });
  assert.equal(ramKeySlow, ramKeyFast);

  const rawBuf = base64ToArrayBuffer(Buffer.from([1, 2, 3, 4, 5, 6]).toString('base64'));
  await saveCachedTtsAudioToDb(ttsKey, rawBuf, 24000, 'gemini-2.5-pro-preview-tts');
  const ttsHit = await getCachedTtsAudioFromDb(ttsKey);
  assert.ok(ttsHit);
  assert.equal(ttsHit.audioBufferBytes.byteLength, 6);
  assert.equal(ttsHit.modelUsed, 'gemini-2.5-pro-preview-tts');
});

test('formatPipelineTimingLine prints compact Vietnamese completion time and API savings line', () => {
  const line = formatPipelineTimingLine({
    translateMs: 3200,
    ttsMs: 6800,
    mixMs: 500,
    exportMs: 3700,
    totalMs: 14200,
    apiCallsUsed: 9,
    apiCallsSaved: 11,
    savedByMerge: 7,
    savedByCache: 4,
  });

  assert.ok(line.includes('Hoàn tất trong 14.2s'));
  assert.ok(line.includes('Dịch: 3.2s'));
  assert.ok(line.includes('Tạo giọng: 6.8s'));
  assert.ok(line.includes('Mix & Xuất MP4: 4.2s'));
  assert.ok(line.includes('Đã dùng 9 lượt API'));
  assert.ok(line.includes('tiết kiệm 11 lượt nhờ gộp câu & Cache'));
});

test('normalizeMediaAnalysisPayload accepts direct arrays, dialogues/lines keys, and snake_case fields, and diagnostics expose full root cause', () => {
  const fromArray = normalizeMediaAnalysisPayload([
    {
      start_time: '00:01.0',
      end_time: '00:03.5',
      speaker_name: 'Lan',
      khmer_text: 'សួស្តីបង!',
      vietnamese_meaning: 'Chào anh!',
    },
  ]);
  assert.equal(fromArray.segments.length, 1);
  assert.equal(fromArray.segments[0].startTime, '00:01.0');
  assert.equal(fromArray.segments[0].khmerText, 'សួស្តីបង!');

  const fromDialogues = normalizeMediaAnalysisPayload({
    dialogues: [
      {
        start: '00:02.0',
        end: '00:04.0',
        speaker: 'MC',
        translation: 'អរគុណច្រើន!',
      },
    ],
  });
  assert.equal(fromDialogues.segments.length, 1);
  assert.equal(fromDialogues.segments[0].khmerText, 'អរគុណច្រើន!');

  const diagJson = formatMediaDiagnosticsRawError({
    model: 'gemini-2.5-flash',
    httpStatus: 502,
    finishReason: 'UNKNOWN',
    blockReason: 'SAFETY',
    candidatesCount: 0,
    rawErrorMessage: 'EMPTY_RESPONSE from Gemini API',
    rawModelTextSnippet: 'partial snippet',
    sentPayload: {
      mimeType: 'audio/wav',
      fileSizeMB: 1.25,
      usedAudioExtraction: true,
      transport: 'inline',
    },
  });
  const parsed = JSON.parse(diagJson) as Record<string, unknown>;
  assert.equal(parsed.model, 'gemini-2.5-flash');
  assert.equal(parsed.httpStatus, 502);
  assert.equal(parsed.finishReason, 'UNKNOWN');
  assert.equal(parsed.blockReason, 'SAFETY');
  assert.equal(parsed.candidatesCount, 0);
  assert.equal(parsed.rawErrorMessage, 'EMPTY_RESPONSE from Gemini API');
  assert.equal(parsed.rawModelTextSnippet, 'partial snippet');
});
