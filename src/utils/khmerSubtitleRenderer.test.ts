import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SUBTITLE_STYLE_CONFIG,
  SUBTITLE_PRESET_META,
  applySubtitlePreset,
  buildHardsubCues,
  clampSubtitlePosition,
  computeContainedVideoRect,
  findActiveHardsubCue,
  sanitizeSubtitleStyleConfig,
  snapSubtitlePosX,
  wrapKhmerText,
  type TextMeasurer,
} from './khmerSubtitleRenderer';
import type { DialogueLine } from '../types';

function createMonospaceMeasurer(charWidthPx = 10): TextMeasurer {
  return {
    measureText(text: string) {
      return { width: Array.from(text).length * charWidthPx };
    },
  };
}

describe('khmerSubtitleRenderer', () => {
  it('defaults Hardsub to OFF with Kantumruy Pro at bottom-center (0.5, 0.80)', () => {
    assert.equal(DEFAULT_SUBTITLE_STYLE_CONFIG.enabled, false);
    assert.equal(DEFAULT_SUBTITLE_STYLE_CONFIG.preset, 'tiktok');
    assert.equal(DEFAULT_SUBTITLE_STYLE_CONFIG.fontFamily, 'Kantumruy Pro');
    assert.equal(DEFAULT_SUBTITLE_STYLE_CONFIG.posX, 0.5);
    assert.equal(DEFAULT_SUBTITLE_STYLE_CONFIG.posY, 0.8);
    assert.equal(DEFAULT_SUBTITLE_STYLE_CONFIG.showSafeZone, false);
  });

  it('wraps long spaceless Khmer sentences cleanly without losing text or infinite looping', () => {
    const measurer = createMonospaceMeasurer(10);
    const longKhmer =
      'សួស្តីអ្នកទាំងអស់គ្នាថ្ងៃនេះយើងនឹងបង្ហាញពីផលិតផលថ្មីដែលមានគុណភាពខ្ពស់និងតម្លៃសមរម្យណាស់។';
    const lines = wrapKhmerText(measurer, longKhmer, 220);

    assert.ok(lines.length >= 3, `Expected >=3 wrapped lines, got ${lines.length}`);
    for (const line of lines) {
      assert.ok(line.length > 0);
      assert.ok(
        measurer.measureText(line).width <= 220,
        `Line exceeded maxWidth: "${line}"`
      );
    }
    assert.equal(lines.join(''), longKhmer);
  });

  it('handles empty text and ultra-narrow maxWidth without hanging', () => {
    const measurer = createMonospaceMeasurer(14);
    assert.deepEqual(wrapKhmerText(measurer, '', 200), []);
    assert.deepEqual(wrapKhmerText(measurer, '   \n  ', 200), []);

    const narrow = wrapKhmerText(measurer, 'កម្ពុជាស្អាត', 18);
    assert.ok(narrow.length >= 2);
    assert.equal(narrow.join(''), 'កម្ពុជាស្អាត');
  });

  it('preserves explicit line breaks in wrapKhmerText', () => {
    const measurer = createMonospaceMeasurer(10);
    const wrapped = wrapKhmerText(measurer, 'សួស្តី\nកម្ពុជា', 300);
    assert.deepEqual(wrapped, ['សួស្តី', 'កម្ពុជា']);
  });

  it('clamps subtitle positions strictly inside safe normalized bounds', () => {
    assert.deepEqual(clampSubtitlePosition(-0.5, 1.4), { posX: 0.06, posY: 0.94 });
    assert.deepEqual(clampSubtitlePosition(0.5, 0.8), { posX: 0.5, posY: 0.8 });
    assert.deepEqual(clampSubtitlePosition(Number.NaN, Number.POSITIVE_INFINITY), {
      posX: 0.5,
      posY: 0.8,
    });
  });

  it('snaps posX within 0.48..0.52 directly to 0.50 center', () => {
    assert.deepEqual(snapSubtitlePosX(0.485), {
      posX: 0.5,
      isSnappedToCenter: true,
    });
    assert.deepEqual(snapSubtitlePosX(0.519), {
      posX: 0.5,
      isSnappedToCenter: true,
    });
    assert.deepEqual(snapSubtitlePosX(0.521), {
      posX: 0.521,
      isSnappedToCenter: false,
    });
    assert.deepEqual(snapSubtitlePosX(0.35), {
      posX: 0.35,
      isSnappedToCenter: false,
    });
  });

  it('updates bgOpacity cleanly when applying presets and sanitizes invalid persisted values', () => {
    const cover = applySubtitlePreset(DEFAULT_SUBTITLE_STYLE_CONFIG, 'cover_box');
    assert.equal(cover.preset, 'cover_box');
    assert.equal(cover.bgOpacity, SUBTITLE_PRESET_META.cover_box.defaultBgOpacity);

    const ads = applySubtitlePreset(cover, 'ads_yellow');
    assert.equal(ads.preset, 'ads_yellow');
    assert.equal(ads.bgOpacity, 0);

    const sanitized = sanitizeSubtitleStyleConfig({
      enabled: true,
      preset: 'invalid' as never,
      fontFamily: 'Unknown Font' as never,
      fontSizePercent: 99,
      maxWidthPercent: 10,
      posX: 2,
      posY: -1,
      bgOpacity: 5,
    });
    assert.equal(sanitized.enabled, true);
    assert.equal(sanitized.preset, 'tiktok');
    assert.equal(sanitized.fontFamily, 'Kantumruy Pro');
    assert.equal(sanitized.fontSizePercent, 8);
    assert.equal(sanitized.maxWidthPercent, 50);
    assert.equal(sanitized.posX, 0.94);
    assert.equal(sanitized.posY, 0.06);
    assert.equal(sanitized.bgOpacity, 1);
  });

  it('computes exact object-contain video rectangle for both portrait and landscape videos', () => {
    // Portrait 9:16 video inside 16:9 stage (320x180)
    const portrait = computeContainedVideoRect(320, 180, 1080, 1920);
    assert.equal(Math.round(portrait.height), 180);
    assert.equal(Math.round(portrait.width), 101);
    assert.equal(Math.round(portrait.top), 0);
    assert.ok(portrait.left > 100);

    // Ultrawide 21:9 video inside 16:9 stage (420x240)
    const wide = computeContainedVideoRect(420, 240, 2100, 900);
    assert.equal(Math.round(wide.width), 420);
    assert.equal(Math.round(wide.height), 180);
    assert.equal(Math.round(wide.left), 0);
    assert.equal(Math.round(wide.top), 30);
  });

  it('builds hardsub cues preserving Khmer + Vietnamese and locates active cue by timestamp', () => {
    const lines: DialogueLine[] = [
      {
        id: 'l1',
        characterId: 'c1',
        characterName: 'MC',
        khmerText: 'សួស្តីអ្នកទាំងអស់គ្នា',
        vietnameseMeaning: 'Xin chào mọi người',
        emotion: 'Tự nhiên',
        actingNote: '',
        startTime: '00:00.5',
        endTime: '00:02.5',
      },
      {
        id: 'l2',
        characterId: 'c1',
        characterName: 'MC',
        khmerText: 'ផលិតផលល្អណាស់',
        vietnameseMeaning: 'Sản phẩm rất tốt',
        emotion: 'Vui vẻ',
        actingNote: '',
        startTime: '00:03.0',
        endTime: '00:05.0',
      },
    ];
    const cues = buildHardsubCues({ lines });
    assert.equal(cues.length, 2);
    assert.equal(cues[0].khmerText, 'សួស្តីអ្នកទាំងអស់គ្នា');
    assert.equal(cues[0].vietnameseText, 'Xin chào mọi người');

    assert.equal(findActiveHardsubCue(cues, 0.2), null);
    assert.equal(findActiveHardsubCue(cues, 1.0)?.lineId, 'l1');
    assert.equal(findActiveHardsubCue(cues, 2.7), null);
    assert.equal(findActiveHardsubCue(cues, 4.9)?.lineId, 'l2');
    assert.equal(findActiveHardsubCue(cues, 5.5), null);
  });
});
