import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatFileSize,
  inferMediaMimeType,
  isValidMp3Bytes,
  isValidWavHeader,
  isVideoMedia,
  MAX_DIRECT_INLINE_BYTES,
  MEDIA_EXTRACT_THRESHOLD_BYTES,
  prepareMediaPayloadForAnalysis,
  resolveAuthoritativeMediaDuration,
  selectAdaptiveWavSampleRate,
  SilentMediaError,
  stripBase64DataUrlPrefix,
  uint8ArrayToBase64,
  validateMediaFile,
  VERCEL_PROXY_SAFE_BINARY_BYTES,
} from './mediaExtractor';
import { encodeWav16BitPcm } from './wavEncoder';
import { clearDiagnosticLogs, getDiagnosticLogs } from '../utils/diagnosticsLog';
import {
  buildCastAndLinesFromMediaAnalysis,
  normalizeTimestampValue,
} from '../utils/scriptHelpers';

test('validateMediaFile accepts supported video and audio extensions and rejects unsupported formats', () => {
  const mp4 = validateMediaFile({ name: 'clip.mp4', size: 2_400_000, type: 'video/mp4' });
  assert.equal(mp4.ok, true);
  if (mp4.ok) {
    assert.equal(mp4.mimeType, 'video/mp4');
    assert.equal(mp4.isVideo, true);
  }

  const m4a = validateMediaFile({ name: 'voice_note.M4A', size: 500_000, type: 'audio/x-m4a' });
  assert.equal(m4a.ok, true);
  if (m4a.ok) {
    assert.equal(m4a.mimeType, 'audio/mp4');
    assert.equal(m4a.isVideo, false);
  }

  const mkv = validateMediaFile({ name: 'scene.mkv', size: 18_000_000, type: '' });
  assert.equal(mkv.ok, true);
  if (mkv.ok) {
    assert.equal(mkv.mimeType, 'video/x-matroska');
    assert.equal(mkv.isVideo, true);
  }

  const badExt = validateMediaFile({ name: 'document.pdf', size: 120_000, type: 'application/pdf' });
  assert.equal(badExt.ok, false);

  const emptyFile = validateMediaFile({ name: 'empty.mp3', size: 0, type: 'audio/mpeg' });
  assert.equal(emptyFile.ok, false);
});

test('inferMediaMimeType, isVideoMedia, formatFileSize, and uint8ArrayToBase64 work accurately', () => {
  assert.equal(inferMediaMimeType('song.mp3', 'audio/mp3'), 'audio/mpeg');
  assert.equal(inferMediaMimeType('talk.wav', 'audio/x-wav'), 'audio/wav');
  assert.equal(isVideoMedia('clip.mov', 'video/quicktime'), true);
  assert.equal(isVideoMedia('voice.ogg', 'audio/ogg'), false);

  assert.equal(formatFileSize(512), '512 B');
  assert.equal(formatFileSize(2048), '2.0 KB');
  assert.equal(formatFileSize(15 * 1024 * 1024), '15.0 MB');

  const bytes = new Uint8Array([72, 101, 108, 108, 111]);
  assert.equal(uint8ArrayToBase64(bytes), 'SGVsbG8=');
  assert.equal(MEDIA_EXTRACT_THRESHOLD_BYTES, 10 * 1024 * 1024);
  assert.equal(stripBase64DataUrlPrefix('data:video/mp4;base64,SGVsbG8='), 'SGVsbG8=');
  assert.equal(inferMediaMimeType('clip', ''), 'video/mp4');
});

test('normalizeTimestampValue handles MM:SS.s, HH:MM:SS.s, and numeric seconds', () => {
  assert.equal(normalizeTimestampValue('0:5'), '00:05.0');
  assert.equal(normalizeTimestampValue('00:11.4'), '00:11.4');
  assert.equal(normalizeTimestampValue('00:01:25'), '01:25.0');
  assert.equal(normalizeTimestampValue('01:02:09.5'), '01:02:09.5');
  assert.equal(normalizeTimestampValue('75.2s'), '01:15.2');
  assert.equal(normalizeTimestampValue(''), undefined);
});

test('buildCastAndLinesFromMediaAnalysis builds synchronized dual-speaker state with distinct voices & timestamps', () => {
  const res = buildCastAndLinesFromMediaAnalysis({
    speakerMode: 'duo',
    title: 'Hội thoại mua trái cây',
    detectedLanguage: 'Tiếng Việt',
    contextSummary: 'Đối đáp thân mật ngoài chợ.',
    characters: [
      {
        name: 'Người bán',
        gender: 'Nữ',
        ageGroup: 'Trung niên',
        voiceName: 'Kore',
        defaultTone: 'Niềm nở',
      },
      {
        name: 'Khách hàng',
        gender: 'Nam',
        ageGroup: 'Thanh niên',
        voiceName: 'Kore', // Duplicate voice intentionally tested -> must deduplicate!
        defaultTone: 'Vui vẻ',
      },
    ],
    lines: [
      {
        characterName: 'Người bán',
        startTime: '00:01.2',
        endTime: '00:06.4',
        khmerText: 'សួស្តីបង! ស្វាយទុំផ្អែមណាស់ហ្នឹង!',
        vietnameseMeaning: 'Chào anh! Xoài chín ngọt lắm đó!',
        emotion: 'Vui vẻ',
        actingNote: 'Mời chào niềm nở',
      },
      {
        characterName: 'Khách hàng',
        startTime: '00:07.0',
        endTime: '00:12.5',
        khmerText: 'មួយគីឡូប៉ុន្មានដែរមីង?',
        vietnameseMeaning: 'Một ký bao nhiêu vậy cô?',
        emotion: 'Thân thiện',
        actingNote: 'Hỏi giá nhẹ nhàng',
      },
    ],
  });

  assert.equal(res.voiceMode, 'dual');
  assert.equal(res.characters.length, 2);
  assert.notEqual(res.characters[0].voiceId, res.characters[1].voiceId);
  assert.equal(res.lines.length, 2);
  assert.equal(res.lines[0].characterId, res.characters[0].id);
  assert.equal(res.lines[1].characterId, res.characters[1].id);
  assert.equal(res.lines[0].startTime, '00:01.2');
  assert.equal(res.lines[0].endTime, '00:06.4');
  assert.equal(res.lines[1].startTime, '00:07.0');
  assert.equal(res.lines[1].endTime, '00:12.5');
});

test('buildCastAndLinesFromMediaAnalysis builds clean single-speaker state', () => {
  const res = buildCastAndLinesFromMediaAnalysis({
    speakerMode: 'single',
    title: 'Review đồ ăn đường phố',
    characters: [
      {
        name: 'Reviewer',
        gender: 'Nam',
        ageGroup: 'Thanh niên',
        voiceName: 'Puck',
      },
    ],
    lines: [
      {
        characterName: 'Reviewer',
        startTime: '00:00.0',
        endTime: '00:08.3',
        khmerText: 'សួស្តីបងប្អូនទាំងអស់គ្នា ថ្ងៃនេះមកញ៉ាំគុយទាវឆ្ងាញ់ហ្មង!',
        vietnameseMeaning: 'Chào cả nhà, hôm nay đi ăn hủ tiếu ngon hết sẩy luôn!',
        emotion: 'Hào hứng',
      },
    ],
  });

  assert.equal(res.voiceMode, 'single');
  assert.equal(res.characters.length, 1);
  assert.equal(res.characters[0].voiceId, 'Puck');
  assert.equal(res.lines[0].characterId, res.characters[0].id);
  assert.equal(res.lines[0].startTime, '00:00.0');
  assert.equal(res.lines[0].endTime, '00:08.3');
});

test('prepareMediaPayloadForAnalysis supports direct inlineData up to 12MB and routes >12MB to Files API', async () => {
  assert.equal(MAX_DIRECT_INLINE_BYTES, 12 * 1024 * 1024);

  const smallBytes = new Uint8Array(64 * 1024);
  const smallFile = new File([smallBytes], 'clip_small.wav', { type: 'audio/wav' });
  const smallPrepared = await prepareMediaPayloadForAnalysis(smallFile);
  assert.equal(smallPrepared.transport, 'inline');

  const mediumBytes = new Uint8Array(2 * 1024 * 1024);
  const mediumFile = new File([mediumBytes], 'clip_2mb.wav', { type: 'audio/wav' });
  const mediumPrepared = await prepareMediaPayloadForAnalysis(mediumFile);
  assert.equal(mediumPrepared.transport, 'inline');

  const hugeWavBytes = new Uint8Array(13 * 1024 * 1024);
  const hugeWavFile = new File([hugeWavBytes], 'clip_13mb.wav', { type: 'audio/wav' });
  const hugeWavPrepared = await prepareMediaPayloadForAnalysis(hugeWavFile);
  assert.equal(hugeWavPrepared.transport, 'files_api');

  // Adaptive WAV sample-rate step-down keeps WAV <= 11.5 MB (16kHz -> 12kHz -> 8kHz)
  assert.equal(selectAdaptiveWavSampleRate(180), 16000);
  assert.equal(selectAdaptiveWavSampleRate(420), 12000);
  assert.equal(selectAdaptiveWavSampleRate(600), 8000);

  // 0-Config Vercel server-proxy mode lowers ceiling to 2.6 MB binary (~3.47 MB Base64 < 4.2 MB limit)
  assert.equal(VERCEL_PROXY_SAFE_BINARY_BYTES, Math.floor(2.6 * 1024 * 1024));
  assert.equal(selectAdaptiveWavSampleRate(60, VERCEL_PROXY_SAFE_BINARY_BYTES), 16000);
  assert.equal(selectAdaptiveWavSampleRate(90, VERCEL_PROXY_SAFE_BINARY_BYTES), 12000);
  assert.equal(selectAdaptiveWavSampleRate(120, VERCEL_PROXY_SAFE_BINARY_BYTES), 8000);

  const over26MbBytes = new Uint8Array(3 * 1024 * 1024);
  const over26MbFile = new File([over26MbBytes], 'clip_3mb.wav', { type: 'audio/wav' });
  const defaultPrepared = await prepareMediaPayloadForAnalysis(over26MbFile);
  assert.equal(defaultPrepared.transport, 'inline');
  const compactPrepared = await prepareMediaPayloadForAnalysis(over26MbFile, {
    compactForServerProxy: true,
  });
  assert.equal(compactPrepared.transport, 'files_api');
});

test('encodeWav16BitPcm outputs valid 44-byte RIFF/WAVE 16kHz mono 16-bit PCM header and handles NaN safely', () => {
  const samples = new Float32Array([0, 0.5, -0.5, Number.NaN, 1.5, -1.5]);
  const wavBuffer = encodeWav16BitPcm([samples], 16000);
  const wav = new Uint8Array(wavBuffer);
  assert.equal(wav.byteLength, 44 + samples.length * 2);

  const view = new DataView(wavBuffer);
  const riff = String.fromCharCode(wav[0], wav[1], wav[2], wav[3]);
  const wave = String.fromCharCode(wav[8], wav[9], wav[10], wav[11]);
  const fmt = String.fromCharCode(wav[12], wav[13], wav[14], wav[15]);
  const data = String.fromCharCode(wav[36], wav[37], wav[38], wav[39]);

  assert.equal(riff, 'RIFF');
  assert.equal(wave, 'WAVE');
  assert.equal(fmt, 'fmt ');
  assert.equal(data, 'data');
  assert.equal(view.getUint32(4, true), 36 + samples.length * 2);
  assert.equal(view.getUint16(20, true), 1); // PCM
  assert.equal(view.getUint16(22, true), 1); // Mono
  assert.equal(view.getUint32(24, true), 16000); // 16kHz
  assert.equal(view.getUint32(28, true), 32000); // ByteRate = 16000 * 1 * 2
  assert.equal(view.getUint16(32, true), 2); // BlockAlign
  assert.equal(view.getUint16(34, true), 16); // BitsPerSample
  assert.equal(view.getUint32(40, true), samples.length * 2);
  // NaN sample at index 3 must be clamped cleanly to 0
  assert.equal(view.getInt16(44 + 3 * 2, true), 0);
});

test('isValidWavHeader validates RIFF/WAVE headers > 44 bytes and rejects truncated or malformed buffers', () => {
  const validWav = encodeWav16BitPcm([new Float32Array([0.1, -0.2, 0.3])], 16000);
  assert.equal(isValidWavHeader(validWav), true);

  const headerOnly = encodeWav16BitPcm([new Float32Array(0)], 16000);
  assert.equal(headerOnly.byteLength, 44);
  assert.equal(isValidWavHeader(headerOnly), false);

  const invalidMagic = new Uint8Array(64);
  invalidMagic.set([0x49, 0x44, 0x33, 0x03], 0); // ID3 instead of RIFF
  assert.equal(isValidWavHeader(invalidMagic.buffer), false);

  const silentErr = new SilentMediaError();
  assert.equal(silentErr.name, 'SilentMediaError');
  assert.equal(silentErr.message, 'Video không có âm thanh để tách thoại.');
});

test('isValidMp3Bytes requires > 1024 bytes and valid ID3 or 0xFF MPEG frame sync header (rejects MP4/AAC copy)', () => {
  const validId3 = new Uint8Array(2048);
  validId3.set([0x49, 0x44, 0x33, 0x03], 0); // ID3
  assert.equal(isValidMp3Bytes(validId3), true);

  const validFrameSync = new Uint8Array(2048);
  validFrameSync.set([0xff, 0xfb, 0x90, 0x00], 0); // 0xFF MPEG frame sync
  assert.equal(isValidMp3Bytes(validFrameSync), true);

  const tooSmall = new Uint8Array(512);
  tooSmall.set([0x49, 0x44, 0x33, 0x03], 0);
  assert.equal(isValidMp3Bytes(tooSmall), false);

  // Fake MP4/M4A stream copied as audio/mpeg must be rejected immediately
  const fakeMp4 = new Uint8Array(2048);
  fakeMp4.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70], 0); // ftyp
  assert.equal(isValidMp3Bytes(fakeMp4), false);
});

test('resolveAuthoritativeMediaDuration prefers container duration and logs warning when drift > 0.05s', () => {
  clearDiagnosticLogs();
  // Small drift (0.02s <= 0.05s) -> keep Web Audio duration, no warning logged
  const closeDur = resolveAuthoritativeMediaDuration(12.0, 12.02, 'clip_ok.mp4');
  assert.equal(closeDur, 12.0);
  assert.equal(getDiagnosticLogs().length, 0);

  // Significant drift (0.18s > 0.05s, e.g. MP4 edit list / AAC priming) -> return container duration and log warning
  const driftedDur = resolveAuthoritativeMediaDuration(12.0, 12.18, 'clip_elst.mp4');
  assert.equal(driftedDur, 12.18);
  const logs = getDiagnosticLogs();
  assert.equal(logs.length, 1);
  assert.equal(logs[0].level, 'warn');
  assert.equal(logs[0].category, 'media');
  assert.match(logs[0].message, /clip_elst\.mp4/);
  clearDiagnosticLogs();
});

test('prepareMediaPayloadForAnalysis always decodes <10MB video in browser to produce durationSec, monoSamples, and sampleRate', async () => {
  const g = globalThis as unknown as Record<string, unknown>;
  const prevWindow = g.window;
  const prevOffline = g.OfflineAudioContext;

  const sampleRate = 16000;
  const durationSec = 2.0;
  const monoData = new Float32Array(sampleRate * durationSec);
  for (let i = 0; i < monoData.length; i++) {
    monoData[i] = 0.25 * Math.sin((2 * Math.PI * 440 * i) / sampleRate);
  }

  class FakeAudioContext {
    async decodeAudioData() {
      return {
        duration: durationSec,
        length: monoData.length,
        sampleRate,
        numberOfChannels: 1,
        getChannelData: () => monoData,
      };
    }
    async close() {}
  }

  class FakeOfflineAudioContext {
    private readonly frames: number;
    private readonly rate: number;
    readonly destination = {};
    constructor(_ch: number, frames: number, rate: number) {
      this.frames = frames;
      this.rate = rate;
    }
    createBufferSource() {
      return { buffer: null, connect: () => {}, start: () => {} };
    }
    async startRendering() {
      return {
        duration: this.frames / this.rate,
        length: this.frames,
        sampleRate: this.rate,
        numberOfChannels: 1,
        getChannelData: () => monoData.subarray(0, this.frames),
      };
    }
  }

  g.window = { AudioContext: FakeAudioContext };
  g.OfflineAudioContext = FakeOfflineAudioContext;

  try {
    // 4 MB MP4 video (< 10 MB) MUST still decode via Web Audio and expose durationSec + 16kHz monoSamples
    const smallVideoFile = new File([new Uint8Array(4 * 1024 * 1024)], 'tiktok_4mb.mp4', {
      type: 'video/mp4',
    });
    const prepared = await prepareMediaPayloadForAnalysis(smallVideoFile);
    assert.equal(prepared.extractedAudio, true);
    assert.equal(prepared.durationSec, 2.0);
    assert.equal(prepared.sampleRate, 16000);
    assert.ok(prepared.monoSamples instanceof Float32Array);
    assert.equal(prepared.monoSamples.length, 32000);
  } finally {
    if (prevWindow === undefined) delete g.window;
    else g.window = prevWindow;
    if (prevOffline === undefined) delete g.OfflineAudioContext;
    else g.OfflineAudioContext = prevOffline;
  }
});

test('buildCastAndLinesFromMediaAnalysis reassigns Khmer polite-particle lines (ចាស៎ vs បាទ) in 2-speaker Male/Female scripts', () => {
  const res = buildCastAndLinesFromMediaAnalysis({
    speakerMode: 'duo',
    title: 'Tiểu phẩm đối đáp',
    characters: [
      {
        id: 'spk_1',
        name: 'Anh Nam',
        gender: 'Nam',
        ageGroup: 'Thanh niên',
        voiceName: 'Puck',
      },
      {
        id: 'spk_2',
        name: 'Chị Nữ',
        gender: 'Nữ',
        ageGroup: 'Thanh niên',
        voiceName: 'Kore',
      },
    ],
    lines: [
      {
        speakerId: 'spk_1',
        characterName: 'Anh Nam',
        startTime: '00:01.0',
        endTime: '00:04.0',
        khmerText: 'ចាស៎ អូនយល់ហើយបង!',
        vietnameseMeaning: 'Dạ em hiểu rồi anh!',
      },
      {
        speakerId: 'spk_2',
        characterName: 'Chị Nữ',
        startTime: '00:04.5',
        endTime: '00:07.5',
        khmerText: 'បាទ អរគុណច្រើនអូន!',
        vietnameseMeaning: 'Vâng cảm ơn em nhiều!',
      },
      {
        speakerId: 'spk_1',
        characterName: 'Anh Nam',
        startTime: '00:08.0',
        endTime: '00:10.5',
        khmerText: 'ថ្ងៃនេះមេឃស្រឡះល្អណាស់។',
        vietnameseMeaning: 'Hôm nay trời quang đãng quá.',
      },
    ],
  });

  assert.equal(res.voiceMode, 'dual');
  const maleChar = res.characters.find((c) => c.gender === 'Nam');
  const femaleChar = res.characters.find((c) => c.gender === 'Nữ');
  assert.ok(maleChar && femaleChar);

  // Line 0 had ចាស៎ (no បាទ) misassigned to Male -> must flip to Female
  assert.equal(res.lines[0].characterId, femaleChar.id);
  // Line 1 had បាទ (no ចាស) misassigned to Female -> must flip to Male
  assert.equal(res.lines[1].characterId, maleChar.id);
  // Line 2 has no gendered polite particle -> must remain on Male
  assert.equal(res.lines[2].characterId, maleChar.id);
});



