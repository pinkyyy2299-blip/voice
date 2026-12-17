import test from 'node:test';
import assert from 'node:assert/strict';
import type { DialogueLine, LineTimingMetrics } from '../types';
import {
  buildSubtitleFilename,
  exportSubtitles,
  formatSrtTimestamp,
  formatVttTimestamp,
} from './subtitleExporter';

const SAMPLE_LINES: DialogueLine[] = [
  {
    id: 'line_1',
    characterId: 'char_1',
    characterName: 'MC',
    khmerText: 'សួស្តីបងប្អូនទាំងអស់គ្នា',
    vietnameseMeaning: 'Chào tất cả anh chị em',
    emotion: 'Vui vẻ',
    actingNote: '',
    startTime: '00:01.2',
    endTime: '00:04.5',
  },
  {
    id: 'line_2',
    characterId: 'char_1',
    characterName: 'MC',
    khmerText: 'ថ្ងៃនេះមានប្រូម៉ូសិនពិសេស --> ៥០%',
    vietnameseMeaning: 'Hôm nay có khuyến mãi đặc biệt 50%',
    emotion: 'Tự nhiên',
    actingNote: '',
    startTime: '00:05.0',
    endTime: '00:08.25',
  },
];

test('formatSrtTimestamp and formatVttTimestamp format hours, minutes, seconds, millis and handle rounding rollover', () => {
  assert.equal(formatSrtTimestamp(0), '00:00:00,000');
  assert.equal(formatSrtTimestamp(-3.5), '00:00:00,000');
  assert.equal(formatSrtTimestamp(1.2), '00:00:01,200');
  assert.equal(formatSrtTimestamp(3661.005), '01:01:01,005');
  assert.equal(formatSrtTimestamp(1.9999), '00:00:02,000');

  assert.equal(formatVttTimestamp(1.2), '00:00:01.200');
  assert.equal(formatVttTimestamp(65.875), '00:01:05.875');
  assert.equal(formatVttTimestamp(59.9996), '00:01:00.000');
});

test('exportSubtitles generates valid SRT in khmer, vietnamese, and bilingual modes and escapes arrow tokens', () => {
  const bilingual = exportSubtitles({
    lines: SAMPLE_LINES,
    format: 'srt',
    languageMode: 'bilingual',
  });
  assert.equal(bilingual.cueCount, 2);
  assert.equal(bilingual.extension, '.srt');
  assert.equal(
    bilingual.content,
    [
      '1',
      '00:00:01,200 --> 00:00:04,500',
      'សួស្តីបងប្អូនទាំងអស់គ្នា',
      'Chào tất cả anh chị em',
      '',
      '2',
      '00:00:05,000 --> 00:00:08,250',
      'ថ្ងៃនេះមានប្រូម៉ូសិនពិសេស —> ៥០%',
      'Hôm nay có khuyến mãi đặc biệt 50%',
      '',
    ].join('\n')
  );

  const khmerOnly = exportSubtitles({
    lines: SAMPLE_LINES,
    format: 'srt',
    languageMode: 'khmer',
  });
  assert.ok(khmerOnly.content.includes('សួស្តីបងប្អូនទាំងអស់គ្នា'));
  assert.equal(khmerOnly.content.includes('Chào tất cả anh chị em'), false);

  const viOnly = exportSubtitles({
    lines: SAMPLE_LINES,
    format: 'srt',
    languageMode: 'vietnamese',
  });
  assert.ok(viOnly.content.includes('Chào tất cả anh chị em'));
  assert.equal(viOnly.content.includes('សួស្តីបងប្អូនទាំងអស់គ្នា'), false);
});

test('exportSubtitles prefers lineTimingMetrics over raw startTime/endTime and produces valid WebVTT', () => {
  const metrics: Record<string, LineTimingMetrics> = {
    line_1: {
      rawDurationSec: 2.5,
      trimmedDurationSec: 2.5,
      fittedDurationSec: 2.5,
      playbackRate: 1,
      actualStartSec: 0.65,
      actualEndSec: 3.15,
      wasPushed: false,
    },
    line_2: {
      rawDurationSec: 3.75,
      trimmedDurationSec: 3.75,
      fittedDurationSec: 3.75,
      playbackRate: 1,
      actualStartSec: 3.65,
      actualEndSec: 7.4,
      wasPushed: false,
    },
  };

  const vtt = exportSubtitles({
    lines: SAMPLE_LINES,
    format: 'vtt',
    languageMode: 'khmer',
    lineTimingMetrics: metrics,
  });

  assert.equal(vtt.extension, '.vtt');
  assert.equal(vtt.cueCount, 2);
  assert.ok(vtt.content.startsWith('WEBVTT\n\n'));
  assert.ok(vtt.content.includes('00:00:00.650 --> 00:00:03.150'));
  assert.ok(vtt.content.includes('00:00:03.650 --> 00:00:07.400'));
});

test('exportSubtitles synthesizes monotonic sequential timings when lines lack timestamps and prevents overlaps', () => {
  const untimedLines: DialogueLine[] = [
    {
      id: 'u1',
      characterId: 'c1',
      characterName: 'A',
      khmerText: 'សួស្តី',
      vietnameseMeaning: 'Xin chào',
      emotion: 'Tự nhiên',
      actingNote: '',
    },
    {
      id: 'u2',
      characterId: 'c1',
      characterName: 'A',
      khmerText: 'អរគុណច្រើន',
      vietnameseMeaning: 'Cảm ơn nhiều',
      emotion: 'Tự nhiên',
      actingNote: '',
    },
  ];

  const res = exportSubtitles({
    lines: untimedLines,
    format: 'srt',
    languageMode: 'bilingual',
    defaultPauseSec: 0.5,
  });

  assert.equal(res.cues.length, 2);
  assert.equal(res.cues[0].startSec, 0);
  assert.ok(res.cues[0].endSec >= 1.2);
  assert.ok(res.cues[1].startSec >= res.cues[0].endSec);
  assert.ok(res.cues[1].endSec > res.cues[1].startSec);
});

test('buildSubtitleFilename generates clean ASCII filenames with language and format suffixes', () => {
  assert.equal(
    buildSubtitleFilename('Quảng cáo Mỹ Phẩm Đặc Biệt!', 'srt', 'bilingual'),
    'quang_cao_my_pham_dac_biet_km_vi.srt'
  );
  assert.equal(buildSubtitleFilename('   ', 'vtt', 'khmer'), 'khmer_studio_subtitles_km.vtt');
  assert.equal(buildSubtitleFilename('Video 01', 'srt', 'vietnamese'), 'video_01_vi.srt');
});

test('exportSubtitles in default khmer mode outputs strictly Khmer text with zero Vietnamese lines in both SRT and VTT', () => {
  const srt = exportSubtitles({
    lines: SAMPLE_LINES,
    format: 'srt',
    languageMode: 'khmer',
  });
  assert.ok(srt.content.includes('សួស្តីបងប្អូនទាំងអស់គ្នា'));
  assert.ok(srt.content.includes('ថ្ងៃនេះមានប្រូម៉ូសិនពិសេស —> ៥០%'));
  assert.equal(srt.content.includes('Chào tất cả anh chị em'), false);
  assert.equal(srt.content.includes('Hôm nay có khuyến mãi đặc biệt 50%'), false);

  const vtt = exportSubtitles({
    lines: SAMPLE_LINES,
    format: 'vtt',
    languageMode: 'khmer',
  });
  assert.ok(vtt.content.startsWith('WEBVTT\n\n'));
  assert.ok(vtt.content.includes('សួស្តីបងប្អូនទាំងអស់គ្នា'));
  assert.equal(vtt.content.includes('Chào tất cả anh chị em'), false);
  assert.equal(vtt.content.includes('Hôm nay có khuyến mãi đặc biệt 50%'), false);
});
