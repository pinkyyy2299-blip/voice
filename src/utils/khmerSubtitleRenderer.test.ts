import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SUBTITLE_STYLE_CONFIG,
  QUICK_SUBTITLE_PRESETS,
  SUBTITLE_PRESET_META,
  applySubtitlePreset,
  buildHardsubCues,
  buildSubtitlePresetOverridePatch,
  clampSubtitlePosition,
  computeContainedVideoRect,
  computeEdgeResizePatch,
  computeSubtitleBoxRect,
  drawSubtitleOnCanvas,
  findActiveHardsubCue,
  hasSubtitleStyleOverride,
  resolveSubtitleBoxBackgroundCss,
  resolveSubtitleStyleForSegment,
  sanitizeBoxHeightPercent,
  sanitizeSubtitleStyleConfig,
  sanitizeSubtitleStyleOverride,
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

function createMockCanvasContext() {
  const filledTexts: Array<{ text: string; x: number; y: number; fillStyle: string }> = [];
  const strokedTexts: Array<{ text: string; x: number; y: number }> = [];
  const filledBoxes: string[] = [];
  const rawCtx = {
    font: '',
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineJoin: 'round',
    miterLimit: 2,
    textAlign: 'center',
    textBaseline: 'middle',
    shadowColor: '',
    shadowBlur: 0,
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    save() {},
    restore() {},
    beginPath() {},
    closePath() {},
    rect() {},
    moveTo() {},
    lineTo() {},
    arcTo() {},
    quadraticCurveTo() {},
    fill() {
      filledBoxes.push(String(rawCtx.fillStyle));
    },
    stroke() {},
    measureText(text: string) {
      return { width: Array.from(text).length * 10 };
    },
    fillText(text: string, x: number, y: number) {
      filledTexts.push({ text, x, y, fillStyle: String(rawCtx.fillStyle) });
    },
    strokeText(text: string, x: number, y: number) {
      strokedTexts.push({ text, x, y });
    },
  };
  const ctx = rawCtx as unknown as CanvasRenderingContext2D;

  return { ctx, filledTexts, strokedTexts, filledBoxes };
}

describe('khmerSubtitleRenderer', () => {
  it('defaults Hardsub to OFF with showVietnamese OFF, boxHeightPercent 0, and Kantumruy Pro at bottom-center (0.5, 0.80)', () => {
    assert.equal(DEFAULT_SUBTITLE_STYLE_CONFIG.enabled, false);
    assert.equal(DEFAULT_SUBTITLE_STYLE_CONFIG.showVietnamese, false);
    assert.equal(DEFAULT_SUBTITLE_STYLE_CONFIG.preset, 'tiktok');
    assert.equal(DEFAULT_SUBTITLE_STYLE_CONFIG.fontFamily, 'Kantumruy Pro');
    assert.equal(DEFAULT_SUBTITLE_STYLE_CONFIG.posX, 0.5);
    assert.equal(DEFAULT_SUBTITLE_STYLE_CONFIG.posY, 0.8);
    assert.equal(DEFAULT_SUBTITLE_STYLE_CONFIG.boxHeightPercent, 0);
    assert.equal(DEFAULT_SUBTITLE_STYLE_CONFIG.showSafeZone, false);
  });

  it('configures 4 dedicated cover presets (solid_black, blur_bar, full_band, solid_white) with showVietnamese OFF and exact default opacities', () => {
    assert.deepEqual(QUICK_SUBTITLE_PRESETS, [
      'solid_black',
      'blur_bar',
      'full_band',
      'solid_white',
      'tiktok',
      'ads_yellow',
    ]);

    const solidBlack = applySubtitlePreset(
      { ...DEFAULT_SUBTITLE_STYLE_CONFIG, showVietnamese: true },
      'solid_black'
    );
    assert.equal(solidBlack.preset, 'solid_black');
    assert.equal(solidBlack.bgOpacity, 1.0);
    assert.equal(solidBlack.showVietnamese, false);
    assert.equal(SUBTITLE_PRESET_META.solid_black.usesBackgroundBox, true);

    const blurBar = applySubtitlePreset(
      { ...DEFAULT_SUBTITLE_STYLE_CONFIG, showVietnamese: true },
      'blur_bar'
    );
    assert.equal(blurBar.preset, 'blur_bar');
    assert.equal(blurBar.bgOpacity, 0.55);
    assert.equal(blurBar.showVietnamese, false);
    assert.equal(SUBTITLE_PRESET_META.blur_bar.usesBackgroundBox, true);

    const fullBand = applySubtitlePreset(
      { ...DEFAULT_SUBTITLE_STYLE_CONFIG, showVietnamese: true },
      'full_band'
    );
    assert.equal(fullBand.preset, 'full_band');
    assert.equal(fullBand.bgOpacity, 1.0);
    assert.equal(fullBand.showVietnamese, false);
    assert.equal(SUBTITLE_PRESET_META.full_band.usesBackgroundBox, true);

    const solidWhite = applySubtitlePreset(
      { ...DEFAULT_SUBTITLE_STYLE_CONFIG, showVietnamese: true },
      'solid_white'
    );
    assert.equal(solidWhite.preset, 'solid_white');
    assert.equal(solidWhite.bgOpacity, 1.0);
    assert.equal(solidWhite.showVietnamese, false);
    assert.equal(SUBTITLE_PRESET_META.solid_white.usesBackgroundBox, true);
  });

  it('computeSubtitleBoxRect enforces exact maxWidthPercent for cover boxes (no shrink on short text), 100% width for full_band, and independent boxHeightPercent', () => {
    const canvasW = 1080;
    const canvasH = 1920;

    // 1. Short text (widestLineWidth = 40px) must NOT shrink solid_black / blur_bar / solid_white / cover_box
    for (const preset of ['solid_black', 'blur_bar', 'solid_white', 'cover_box'] as const) {
      const style = applySubtitlePreset(
        { ...DEFAULT_SUBTITLE_STYLE_CONFIG, maxWidthPercent: 80, boxHeightPercent: 0 },
        preset
      );
      const rect = computeSubtitleBoxRect({
        canvasWidth: canvasW,
        canvasHeight: canvasH,
        style,
        widestLineWidth: 40,
        primaryLineCount: 1,
      });
      assert.equal(
        rect.width,
        Math.round(canvasW * 0.8),
        `Preset ${preset} must have exact width 80% (${Math.round(canvasW * 0.8)}), got ${rect.width}`
      );
      assert.equal(rect.height, rect.autoTextBoxHeight);
    }

    // 2. full_band is ALWAYS 100% width flush at x = 0 with 0 borderRadius regardless of maxWidthPercent / posX
    const fullBandStyle = applySubtitlePreset(
      { ...DEFAULT_SUBTITLE_STYLE_CONFIG, maxWidthPercent: 40, posX: 0.25 },
      'full_band'
    );
    const fullBandRect = computeSubtitleBoxRect({
      canvasWidth: canvasW,
      canvasHeight: canvasH,
      style: fullBandStyle,
      widestLineWidth: 30,
      primaryLineCount: 1,
    });
    assert.equal(fullBandRect.x, 0);
    assert.equal(fullBandRect.width, canvasW);
    assert.equal(fullBandRect.borderRadius, 0);

    // 3. boxHeightPercent expands box height independently of fontSizePercent
    const tallStyle = applySubtitlePreset(
      {
        ...DEFAULT_SUBTITLE_STYLE_CONFIG,
        fontSizePercent: 3.0,
        maxWidthPercent: 86,
        boxHeightPercent: 25,
      },
      'solid_black'
    );
    const tallRect = computeSubtitleBoxRect({
      canvasWidth: canvasW,
      canvasHeight: canvasH,
      style: tallStyle,
      widestLineWidth: 120,
      primaryLineCount: 1,
    });
    assert.equal(tallRect.height, Math.round(canvasH * 0.25));
    assert.ok(
      tallRect.height > tallRect.autoTextBoxHeight,
      'Expected manual boxHeightPercent to exceed auto text height'
    );

    // 4. When auto text height exceeds boxHeightPercent, box expands safely so text never clips
    const multiLineStyle = applySubtitlePreset(
      {
        ...DEFAULT_SUBTITLE_STYLE_CONFIG,
        fontSizePercent: 6.0,
        boxHeightPercent: 6,
      },
      'solid_black'
    );
    const multiLineRect = computeSubtitleBoxRect({
      canvasWidth: canvasW,
      canvasHeight: canvasH,
      style: multiLineStyle,
      widestLineWidth: 600,
      primaryLineCount: 4,
    });
    assert.equal(multiLineRect.height, multiLineRect.autoTextBoxHeight);
    assert.ok(multiLineRect.height > Math.round(canvasH * 0.06));
  });

  it('centers Khmer text vertically inside expanded boxHeightPercent and uses dark fallback for blur_bar without video pixels', () => {
    const cue = { khmerText: 'សួស្តី', vietnameseText: '' };

    // Expanded solid_white box -> dark ink #0F172A centered vertically
    const whiteRun = createMockCanvasContext();
    const whiteStyle = applySubtitlePreset(
      {
        ...DEFAULT_SUBTITLE_STYLE_CONFIG,
        enabled: true,
        posX: 0.5,
        posY: 0.5,
        maxWidthPercent: 75,
        boxHeightPercent: 24,
      },
      'solid_white'
    );
    const whiteBox = drawSubtitleOnCanvas(whiteRun.ctx, 1080, 1920, cue, whiteStyle);
    assert.ok(whiteBox);
    assert.equal(whiteBox.width, Math.round(1080 * 0.75));
    assert.equal(whiteBox.height, Math.round(1920 * 0.24));
    assert.equal(whiteRun.filledBoxes[0], 'rgba(255, 255, 255, 1.00)');
    assert.equal(whiteRun.filledTexts[0].fillStyle, '#0F172A');
    // Text vertical center matches box vertical center
    const boxCenterY = whiteBox.y + whiteBox.height / 2;
    assert.ok(Math.abs(whiteRun.filledTexts[0].y - boxCenterY) <= 1);

    // blur_bar without video background (FFmpeg transparent PNG fallback) -> opaque rgba(10, 15, 28, 0.96)
    const blurFallbackRun = createMockCanvasContext();
    const blurStyle = applySubtitlePreset(
      { ...DEFAULT_SUBTITLE_STYLE_CONFIG, enabled: true, maxWidthPercent: 80 },
      'blur_bar'
    );
    const blurBox = drawSubtitleOnCanvas(blurFallbackRun.ctx, 1080, 1920, cue, blurStyle);
    assert.ok(blurBox);
    assert.equal(blurBox.width, Math.round(1080 * 0.8));
    assert.equal(blurFallbackRun.filledBoxes[0], 'rgba(10, 15, 28, 0.96)');
  });

  it('computeEdgeResizePatch keeps opposite edges fixed across Left, Right, Top, Bottom handles and clamps inside safe bounds', () => {
    // Initial box: center (0.5, 0.75), width 0.60 -> [0.20, 0.80], height 0.14 -> [0.68, 0.82]
    const base = {
      startLeftNorm: 0.2,
      startRightNorm: 0.8,
      startTopNorm: 0.68,
      startBottomNorm: 0.82,
      startFontSizePercent: 4.5,
    };

    // 1. Drag Right edge right by +0.10 -> Left edge MUST stay 0.20, width becomes 0.70, posX = 0.55
    const rightPatch = computeEdgeResizePatch({
      ...base,
      handle: 'resize-right',
      deltaXNorm: 0.1,
      deltaYNorm: 0,
    });
    assert.equal(rightPatch.maxWidthPercent, 70);
    assert.equal(rightPatch.posX, 0.55);
    assert.ok(
      Math.abs((rightPatch.posX! - rightPatch.maxWidthPercent! / 200) - base.startLeftNorm) < 0.001,
      'Left edge must stay fixed when dragging right handle'
    );

    // 2. Drag Left edge left by -0.10 -> Right edge MUST stay 0.80, width becomes 0.70, posX = 0.45
    const leftPatch = computeEdgeResizePatch({
      ...base,
      handle: 'resize-left',
      deltaXNorm: -0.1,
      deltaYNorm: 0,
    });
    assert.equal(leftPatch.maxWidthPercent, 70);
    assert.equal(leftPatch.posX, 0.45);
    assert.ok(
      Math.abs((leftPatch.posX! + leftPatch.maxWidthPercent! / 200) - base.startRightNorm) < 0.001,
      'Right edge must stay fixed when dragging left handle'
    );

    // 3. Drag Bottom edge down by +0.08 -> Top edge MUST stay 0.68, height becomes 22%, posY = 0.79
    const bottomPatch = computeEdgeResizePatch({
      ...base,
      handle: 'resize-bottom',
      deltaXNorm: 0,
      deltaYNorm: 0.08,
    });
    assert.equal(bottomPatch.boxHeightPercent, 22);
    assert.equal(bottomPatch.posY, 0.79);
    assert.ok(
      Math.abs((bottomPatch.posY! - bottomPatch.boxHeightPercent! / 200) - base.startTopNorm) < 0.001,
      'Top edge must stay fixed when dragging bottom handle'
    );

    // 4. Drag Top edge up by -0.08 -> Bottom edge MUST stay 0.82, height becomes 22%, posY = 0.71
    const topPatch = computeEdgeResizePatch({
      ...base,
      handle: 'resize-top',
      deltaXNorm: 0,
      deltaYNorm: -0.08,
    });
    assert.equal(topPatch.boxHeightPercent, 22);
    assert.equal(topPatch.posY, 0.71);
    assert.ok(
      Math.abs((topPatch.posY! + topPatch.boxHeightPercent! / 200) - base.startBottomNorm) < 0.001,
      'Bottom edge must stay fixed when dragging top handle'
    );

    // 5. Extreme drags clamp safely to min/max bounds (width 30..100, height 6..45, edges inside 0..1)
    const minWidthPatch = computeEdgeResizePatch({
      ...base,
      handle: 'resize-right',
      deltaXNorm: -0.9,
      deltaYNorm: 0,
    });
    assert.equal(minWidthPatch.maxWidthPercent, 30);
    assert.equal(minWidthPatch.posX, 0.35);

    const maxRightClampPatch = computeEdgeResizePatch({
      ...base,
      handle: 'resize-right',
      deltaXNorm: 0.9,
      deltaYNorm: 0,
    });
    assert.equal(maxRightClampPatch.maxWidthPercent, 80); // 1.0 - 0.2 = 0.80
    assert.equal(maxRightClampPatch.posX, 0.6);

    const maxHeightPatch = computeEdgeResizePatch({
      ...base,
      handle: 'resize-top',
      deltaXNorm: 0,
      deltaYNorm: -0.8,
    });
    assert.equal(maxHeightPatch.boxHeightPercent, 45);
    assert.ok(maxHeightPatch.posY! >= 0.08 && maxHeightPatch.posY! <= 0.92);

    const minHeightPatch = computeEdgeResizePatch({
      ...base,
      handle: 'resize-bottom',
      deltaXNorm: 0,
      deltaYNorm: -0.5,
    });
    assert.equal(minHeightPatch.boxHeightPercent, 6);

    // 6. Font corner handle scales cleanly within 2.2..8.5
    const fontGrow = computeEdgeResizePatch({
      ...base,
      handle: 'resize-font',
      deltaXNorm: 0.2,
      deltaYNorm: 0.2,
    });
    assert.ok(fontGrow.fontSizePercent! > 4.5 && fontGrow.fontSizePercent! <= 8.5);
    const fontMin = computeEdgeResizePatch({
      ...base,
      handle: 'resize-font',
      deltaXNorm: -2,
      deltaYNorm: -2,
    });
    assert.equal(fontMin.fontSizePercent, 2.2);
  });

  it('sanitizes boxHeightPercent cleanly (0 or 6..45)', () => {
    assert.equal(sanitizeBoxHeightPercent(0), 0);
    assert.equal(sanitizeBoxHeightPercent(-5), 0);
    assert.equal(sanitizeBoxHeightPercent(undefined), 0);
    assert.equal(sanitizeBoxHeightPercent(2), 6);
    assert.equal(sanitizeBoxHeightPercent(18.4), 18.4);
    assert.equal(sanitizeBoxHeightPercent(99), 45);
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

  it('clamps subtitle positions strictly inside safe normalized bounds (0.08..0.92)', () => {
    assert.deepEqual(clampSubtitlePosition(-0.5, 1.4), { posX: 0.08, posY: 0.92 });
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

  it('updates bgOpacity & showVietnamese cleanly when applying presets and sanitizes invalid persisted values', () => {
    const cover = applySubtitlePreset(DEFAULT_SUBTITLE_STYLE_CONFIG, 'cover_box');
    assert.equal(cover.preset, 'cover_box');
    assert.equal(cover.bgOpacity, SUBTITLE_PRESET_META.cover_box.defaultBgOpacity);
    assert.equal(cover.showVietnamese, false);

    const bilingual = applySubtitlePreset(cover, 'bilingual');
    assert.equal(bilingual.preset, 'bilingual');
    assert.equal(bilingual.showVietnamese, true);

    const ads = applySubtitlePreset(bilingual, 'ads_yellow');
    assert.equal(ads.preset, 'ads_yellow');
    assert.equal(ads.bgOpacity, 0);
    assert.equal(ads.showVietnamese, false);

    // Backward compatibility: persisted config without showVietnamese defaults to true only for 'bilingual'
    const legacyBilingual = sanitizeSubtitleStyleConfig({ preset: 'bilingual' });
    assert.equal(legacyBilingual.showVietnamese, true);
    const legacyTiktok = sanitizeSubtitleStyleConfig({ preset: 'tiktok' });
    assert.equal(legacyTiktok.showVietnamese, false);

    const sanitized = sanitizeSubtitleStyleConfig({
      enabled: true,
      preset: 'invalid' as never,
      fontFamily: 'Unknown Font' as never,
      fontSizePercent: 99,
      maxWidthPercent: 10,
      boxHeightPercent: 90,
      posX: 2,
      posY: -1,
      bgOpacity: 5,
    });
    assert.equal(sanitized.enabled, true);
    assert.equal(sanitized.preset, 'tiktok');
    assert.equal(sanitized.fontFamily, 'Kantumruy Pro');
    assert.equal(sanitized.fontSizePercent, 8.5);
    assert.equal(sanitized.maxWidthPercent, 30);
    assert.equal(sanitized.boxHeightPercent, 45);
    assert.equal(sanitized.posX, 0.92);
    assert.equal(sanitized.posY, 0.08);
    assert.equal(sanitized.bgOpacity, 1);
    assert.equal(sanitized.showVietnamese, false);
  });

  it('gates Vietnamese subtitle rendering strictly on style.showVietnamese in drawSubtitleOnCanvas', () => {
    const cue = {
      khmerText: 'សួស្តីអ្នកទាំងអស់គ្នា',
      vietnameseText: 'Xin chào mọi người',
    };

    const khmerOnlyRun = createMockCanvasContext();
    drawSubtitleOnCanvas(
      khmerOnlyRun.ctx,
      1080,
      1920,
      cue,
      { ...DEFAULT_SUBTITLE_STYLE_CONFIG, enabled: true, preset: 'bilingual', showVietnamese: false }
    );
    assert.ok(
      khmerOnlyRun.filledTexts.some((t) => t.text.includes('សួស្តី')),
      'Expected Khmer text to be drawn'
    );
    assert.equal(
      khmerOnlyRun.filledTexts.some((t) => t.text.includes('Xin chào')),
      false,
      'Vietnamese text must NOT be drawn when showVietnamese is false'
    );

    const bilingualRun = createMockCanvasContext();
    drawSubtitleOnCanvas(
      bilingualRun.ctx,
      1080,
      1920,
      cue,
      { ...DEFAULT_SUBTITLE_STYLE_CONFIG, enabled: true, preset: 'tiktok', showVietnamese: true }
    );
    assert.ok(
      bilingualRun.filledTexts.some((t) => t.text.includes('សួស្តី')),
      'Expected Khmer text to be drawn'
    );
    assert.ok(
      bilingualRun.filledTexts.some((t) => t.text.includes('Xin chào')),
      'Expected Vietnamese text to be drawn when showVietnamese is true'
    );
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

  it('hasSubtitleStyleOverride accurately detects empty vs non-empty overrides', () => {
    assert.equal(hasSubtitleStyleOverride(undefined), false);
    assert.equal(hasSubtitleStyleOverride(null), false);
    assert.equal(hasSubtitleStyleOverride({}), false);
    assert.equal(hasSubtitleStyleOverride({ posY: undefined, textColor: undefined }), false);
    assert.equal(hasSubtitleStyleOverride({ textColor: '#FFE600' }), true);
    assert.equal(hasSubtitleStyleOverride({ posY: 0.25 }), true);
  });

  it('resolveSubtitleStyleForSegment inherits global when empty, merges & clamps partial overrides, and adopts preset defaults cleanly', () => {
    const globalStyle = sanitizeSubtitleStyleConfig({
      ...DEFAULT_SUBTITLE_STYLE_CONFIG,
      enabled: true,
      preset: 'tiktok',
      posX: 0.5,
      posY: 0.8,
      fontSizePercent: 4.5,
      maxWidthPercent: 86,
      boxHeightPercent: 0,
    });

    // Empty/null override returns equivalent global style
    assert.deepEqual(resolveSubtitleStyleForSegment(globalStyle, undefined), globalStyle);
    assert.deepEqual(resolveSubtitleStyleForSegment(globalStyle, {}), globalStyle);

    // Partial override merges & clamps bounds safely while keeping global enabled flag
    const clamped = resolveSubtitleStyleForSegment(globalStyle, {
      posX: 1.5,
      posY: -0.3,
      maxWidthPercent: 120,
      boxHeightPercent: 88,
      fontSizePercent: 15,
      textColor: '#ffe600',
      bgColor: '#dc2626',
      bgOpacity: 1.5,
    });
    assert.equal(clamped.enabled, true);
    assert.equal(clamped.posX, 0.92);
    assert.equal(clamped.posY, 0.08);
    assert.equal(clamped.maxWidthPercent, 100);
    assert.equal(clamped.boxHeightPercent, 45);
    assert.equal(clamped.fontSizePercent, 8.5);
    assert.equal(clamped.textColor, '#FFE600');
    assert.equal(clamped.bgColor, '#DC2626');
    assert.equal(clamped.bgOpacity, 1);

    // Preset switch in override automatically adopts target preset colors/opacity unless explicitly overridden
    const switchedToWhite = resolveSubtitleStyleForSegment(globalStyle, {
      preset: 'solid_white',
      posY: 0.25,
    });
    assert.equal(switchedToWhite.preset, 'solid_white');
    assert.equal(switchedToWhite.bgColor, '#FFFFFF');
    assert.equal(switchedToWhite.textColor, '#0F172A');
    assert.equal(switchedToWhite.bgOpacity, 1);
    assert.equal(switchedToWhite.posY, 0.25);

    // buildSubtitlePresetOverridePatch preserves geometry fields and updates visual preset fields
    const presetPatch = buildSubtitlePresetOverridePatch('solid_black');
    assert.equal(presetPatch.preset, 'solid_black');
    assert.equal(presetPatch.bgColor, '#000000');
    assert.equal(presetPatch.bgOpacity, 1);
    assert.equal(presetPatch.posY, undefined);

    // sanitizeSubtitleStyleOverride drops empty/invalid values cleanly
    assert.equal(sanitizeSubtitleStyleOverride({}), undefined);
    const cleaned = sanitizeSubtitleStyleOverride({
      textColor: '#ff00aa',
      bgColor: 'not-a-hex',
      posY: 0.3,
    });
    assert.deepEqual(cleaned, { textColor: '#FF00AA', posY: 0.3 });
  });

  it('renders custom textColor, bgColor, and independent per-cue overrides 1:1 in resolveSubtitleBoxBackgroundCss and drawSubtitleOnCanvas', () => {
    const globalStyle = sanitizeSubtitleStyleConfig({
      ...DEFAULT_SUBTITLE_STYLE_CONFIG,
      enabled: true,
      preset: 'tiktok',
      posX: 0.5,
      posY: 0.82,
      maxWidthPercent: 86,
      boxHeightPercent: 0,
    });

    // Cue 1: inherits global tiktok at bottom
    const cue1 = { khmerText: 'សួស្តីទី១', vietnameseText: '' };
    const run1 = createMockCanvasContext();
    const box1 = drawSubtitleOnCanvas(run1.ctx, 1080, 1920, cue1, globalStyle);
    assert.ok(box1);
    assert.equal(run1.filledBoxes.length, 0);
    assert.equal(run1.filledTexts[0].fillStyle, '#FFFFFF');

    // Cue 2: solid_black override at top (posY: 0.2) with custom red bg & yellow text + 20% box height
    const cue2 = {
      khmerText: 'សួស្តីទី២',
      vietnameseText: '',
      styleOverride: {
        preset: 'solid_black' as const,
        posY: 0.2,
        maxWidthPercent: 70,
        boxHeightPercent: 20,
        textColor: '#FFE600',
        bgColor: '#DC2626',
        bgOpacity: 0.9,
      },
    };
    const resolved2 = resolveSubtitleStyleForSegment(globalStyle, cue2.styleOverride);
    assert.equal(resolveSubtitleBoxBackgroundCss(resolved2).backgroundColor, 'rgba(220, 38, 38, 0.90)');

    const run2 = createMockCanvasContext();
    const box2 = drawSubtitleOnCanvas(run2.ctx, 1080, 1920, cue2, globalStyle);
    assert.ok(box2);
    assert.equal(box2.width, Math.round(1080 * 0.7));
    assert.equal(box2.height, Math.round(1920 * 0.2));
    assert.ok(box2.y < box1.y, 'Cue 2 at posY=0.2 must render higher than Cue 1 at posY=0.82');
    assert.equal(run2.filledBoxes[0], 'rgba(220, 38, 38, 0.90)');
    assert.equal(run2.filledTexts[0].fillStyle, '#FFE600');

    // Cue 3: full_band override always spans 100% width
    const cue3 = {
      khmerText: 'សួស្តីទី៣',
      vietnameseText: '',
      styleOverride: {
        preset: 'full_band' as const,
        posY: 0.5,
      },
    };
    const run3 = createMockCanvasContext();
    const box3 = drawSubtitleOnCanvas(run3.ctx, 1080, 1920, cue3, globalStyle);
    assert.ok(box3);
    assert.equal(box3.x, 0);
    assert.equal(box3.width, 1080);
  });

  it('buildHardsubCues propagates per-segment subtitleStyleOverride and omits empty overrides', () => {
    const lines: DialogueLine[] = [
      {
        id: 'seg-1',
        characterId: 'c1',
        characterName: 'MC',
        khmerText: 'សួស្តី',
        vietnameseMeaning: 'Xin chào',
        emotion: 'Tự nhiên',
        actingNote: '',
        startTime: '00:00.0',
        endTime: '00:02.0',
        subtitleStyleOverride: {
          preset: 'solid_black',
          textColor: '#FFE600',
          posY: 0.25,
        },
      },
      {
        id: 'seg-2',
        characterId: 'c1',
        characterName: 'MC',
        khmerText: 'អរគុណ',
        vietnameseMeaning: 'Cảm ơn',
        emotion: 'Vui vẻ',
        actingNote: '',
        startTime: '00:02.0',
        endTime: '00:04.0',
      },
    ];
    const cues = buildHardsubCues({ lines });
    assert.equal(cues.length, 2);
    assert.deepEqual(cues[0].styleOverride, {
      preset: 'solid_black',
      textColor: '#FFE600',
      posY: 0.25,
    });
    assert.equal(cues[1].styleOverride, undefined);
  });
});
