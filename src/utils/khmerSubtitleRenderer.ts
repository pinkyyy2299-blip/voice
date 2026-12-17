import type { DialogueLine, LineTimingMetrics } from '../types';
import { resolveSubtitleCues } from './subtitleExporter';

export type SubtitlePresetId = 'tiktok' | 'cover_box' | 'ads_yellow' | 'bilingual';

export type KhmerSubtitleFontFamily =
  | 'Kantumruy Pro'
  | 'Noto Sans Khmer'
  | 'Battambang';

export interface SubtitleStyleConfig {
  enabled: boolean;
  preset: SubtitlePresetId;
  fontFamily: KhmerSubtitleFontFamily;
  /** Font size as percentage of video height (2.2 - 8.5) */
  fontSizePercent: number;
  /** Horizontal center normalized coordinate (0.08..0.92, default 0.5) */
  posX: number;
  /** Vertical center normalized coordinate (0.08..0.92, default 0.80) */
  posY: number;
  /** Max subtitle container width as percentage of video width (45 - 96) */
  maxWidthPercent: number;
  /** Background box opacity (0..1) */
  bgOpacity: number;
  /** Whether to render Vietnamese subtitle line below Khmer (default false) */
  showVietnamese: boolean;
  /** Preview-only TikTok/Reels safe zone guide overlay (never rendered to export) */
  showSafeZone: boolean;
}

export interface HardsubCue {
  index: number;
  lineId: string;
  startSec: number;
  endSec: number;
  khmerText: string;
  vietnameseText: string;
}

export interface SubtitleRenderBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ContainedVideoRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface TextMeasurer {
  measureText(text: string): { width: number };
}

export const SUBTITLE_STYLE_STORAGE_KEY = 'khmer_voice_hardsub_style_v1';

export const KHMER_SUBTITLE_FONTS: readonly KhmerSubtitleFontFamily[] = [
  'Kantumruy Pro',
  'Noto Sans Khmer',
  'Battambang',
] as const;

export const SUBTITLE_PRESET_META: Record<
  SubtitlePresetId,
  {
    id: SubtitlePresetId;
    label: string;
    shortDesc: string;
    defaultBgOpacity: number;
    usesBackgroundBox: boolean;
    defaultShowVietnamese: boolean;
  }
> = {
  tiktok: {
    id: 'tiktok',
    label: 'TikTok',
    shortDesc: 'Chữ trắng viền đen sắc nét',
    defaultBgOpacity: 0,
    usesBackgroundBox: false,
    defaultShowVietnamese: false,
  },
  cover_box: {
    id: 'cover_box',
    label: 'Che sub gốc',
    shortDesc: 'Khung đen đậm che phụ đề cũ',
    defaultBgOpacity: 0.9,
    usesBackgroundBox: true,
    defaultShowVietnamese: false,
  },
  ads_yellow: {
    id: 'ads_yellow',
    label: 'Nổi bật Ads',
    shortDesc: 'Chữ vàng đậm viền đen dày',
    defaultBgOpacity: 0,
    usesBackgroundBox: false,
    defaultShowVietnamese: false,
  },
  bilingual: {
    id: 'bilingual',
    label: 'Song ngữ',
    shortDesc: 'Khmer lớn + Việt nhỏ gọn',
    defaultBgOpacity: 0.78,
    usesBackgroundBox: true,
    defaultShowVietnamese: true,
  },
};

export const DEFAULT_SUBTITLE_STYLE_CONFIG: SubtitleStyleConfig = {
  enabled: false,
  preset: 'tiktok',
  fontFamily: 'Kantumruy Pro',
  fontSizePercent: 4.5,
  posX: 0.5,
  posY: 0.8,
  maxWidthPercent: 86,
  bgOpacity: 0,
  showVietnamese: false,
  showSafeZone: false,
};

export const SUBTITLE_MIN_POS = 0.08;
export const SUBTITLE_MAX_POS = 0.92;
export const SUBTITLE_MIN_FONT_SIZE_PERCENT = 2.2;
export const SUBTITLE_MAX_FONT_SIZE_PERCENT = 8.5;
export const SUBTITLE_MIN_MAX_WIDTH_PERCENT = 45;
export const SUBTITLE_MAX_MAX_WIDTH_PERCENT = 96;

const MIN_POS = SUBTITLE_MIN_POS;
const MAX_POS = SUBTITLE_MAX_POS;
const CENTER_SNAP_TOLERANCE = 0.02;

function clampNumber(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

export function clampSubtitlePosition(
  posX: number,
  posY: number
): { posX: number; posY: number } {
  return {
    posX: clampNumber(posX, MIN_POS, MAX_POS, DEFAULT_SUBTITLE_STYLE_CONFIG.posX),
    posY: clampNumber(posY, MIN_POS, MAX_POS, DEFAULT_SUBTITLE_STYLE_CONFIG.posY),
  };
}

export function snapSubtitlePosX(posX: number): {
  posX: number;
  isSnappedToCenter: boolean;
} {
  const clamped = clampNumber(
    posX,
    MIN_POS,
    MAX_POS,
    DEFAULT_SUBTITLE_STYLE_CONFIG.posX
  );
  if (Math.abs(clamped - 0.5) <= CENTER_SNAP_TOLERANCE) {
    return { posX: 0.5, isSnappedToCenter: true };
  }
  return { posX: Number(clamped.toFixed(4)), isSnappedToCenter: false };
}

export function sanitizeSubtitleStyleConfig(
  raw: Partial<SubtitleStyleConfig> | null | undefined
): SubtitleStyleConfig {
  const base = DEFAULT_SUBTITLE_STYLE_CONFIG;
  if (!raw || typeof raw !== 'object') {
    return { ...base };
  }
  const preset: SubtitlePresetId =
    raw.preset && raw.preset in SUBTITLE_PRESET_META ? raw.preset : base.preset;
  const fontFamily: KhmerSubtitleFontFamily =
    raw.fontFamily &&
    (KHMER_SUBTITLE_FONTS as readonly string[]).includes(raw.fontFamily)
      ? raw.fontFamily
      : base.fontFamily;
  const clampedPos = clampSubtitlePosition(
    typeof raw.posX === 'number' ? raw.posX : base.posX,
    typeof raw.posY === 'number' ? raw.posY : base.posY
  );

  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : base.enabled,
    preset,
    fontFamily,
    fontSizePercent: clampNumber(
      typeof raw.fontSizePercent === 'number'
        ? raw.fontSizePercent
        : base.fontSizePercent,
      SUBTITLE_MIN_FONT_SIZE_PERCENT,
      SUBTITLE_MAX_FONT_SIZE_PERCENT,
      base.fontSizePercent
    ),
    posX: clampedPos.posX,
    posY: clampedPos.posY,
    maxWidthPercent: clampNumber(
      typeof raw.maxWidthPercent === 'number'
        ? raw.maxWidthPercent
        : base.maxWidthPercent,
      SUBTITLE_MIN_MAX_WIDTH_PERCENT,
      SUBTITLE_MAX_MAX_WIDTH_PERCENT,
      base.maxWidthPercent
    ),
    bgOpacity: clampNumber(
      typeof raw.bgOpacity === 'number'
        ? raw.bgOpacity
        : SUBTITLE_PRESET_META[preset].defaultBgOpacity,
      0,
      1,
      SUBTITLE_PRESET_META[preset].defaultBgOpacity
    ),
    showVietnamese:
      typeof raw.showVietnamese === 'boolean'
        ? raw.showVietnamese
        : preset === 'bilingual',
    showSafeZone:
      typeof raw.showSafeZone === 'boolean' ? raw.showSafeZone : base.showSafeZone,
  };
}

export function applySubtitlePreset(
  current: SubtitleStyleConfig,
  preset: SubtitlePresetId
): SubtitleStyleConfig {
  const meta = SUBTITLE_PRESET_META[preset];
  return sanitizeSubtitleStyleConfig({
    ...current,
    preset,
    bgOpacity: meta.defaultBgOpacity,
    showVietnamese: meta.defaultShowVietnamese,
  });
}

export function loadSubtitleStyleConfig(): SubtitleStyleConfig {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return { ...DEFAULT_SUBTITLE_STYLE_CONFIG };
    }
    const raw = window.localStorage.getItem(SUBTITLE_STYLE_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SUBTITLE_STYLE_CONFIG };
    const parsed = JSON.parse(raw) as Partial<SubtitleStyleConfig>;
    return sanitizeSubtitleStyleConfig(parsed);
  } catch {
    return { ...DEFAULT_SUBTITLE_STYLE_CONFIG };
  }
}

export function saveSubtitleStyleConfig(config: SubtitleStyleConfig): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(
      SUBTITLE_STYLE_STORAGE_KEY,
      JSON.stringify(sanitizeSubtitleStyleConfig(config))
    );
  } catch {
    // Ignore private-mode storage quota errors
  }
}

/**
 * Computes the exact rendered video rectangle inside a container styled with `object-contain`.
 */
export function computeContainedVideoRect(
  containerWidth: number,
  containerHeight: number,
  videoWidth: number,
  videoHeight: number
): ContainedVideoRect {
  const cw = Number.isFinite(containerWidth) && containerWidth > 0 ? containerWidth : 0;
  const ch = Number.isFinite(containerHeight) && containerHeight > 0 ? containerHeight : 0;
  if (cw === 0 || ch === 0) {
    return { left: 0, top: 0, width: 0, height: 0 };
  }
  const vw = Number.isFinite(videoWidth) && videoWidth > 0 ? videoWidth : cw;
  const vh = Number.isFinite(videoHeight) && videoHeight > 0 ? videoHeight : ch;

  const containerAspect = cw / ch;
  const videoAspect = vw / vh;

  if (videoAspect > containerAspect) {
    const renderedWidth = cw;
    const renderedHeight = cw / videoAspect;
    return {
      left: 0,
      top: (ch - renderedHeight) / 2,
      width: renderedWidth,
      height: renderedHeight,
    };
  }

  const renderedHeight = ch;
  const renderedWidth = ch * videoAspect;
  return {
    left: (cw - renderedWidth) / 2,
    top: 0,
    width: renderedWidth,
    height: renderedHeight,
  };
}

function segmentKhmerWords(paragraph: string): string[] {
  if (!paragraph) return [];
  try {
    if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
      const segmenter = new Intl.Segmenter('km', { granularity: 'word' });
      const parts: string[] = [];
      for (const item of segmenter.segment(paragraph)) {
        if (item.segment) parts.push(item.segment);
      }
      if (parts.length > 0) return parts;
    }
  } catch {
    // Fallback below
  }
  // Fallback: split keeping spaces attached so Latin/Vietnamese & Khmer degrade cleanly
  return paragraph.match(/\S+\s*|\s+/g) ?? [paragraph];
}

function segmentKhmerGraphemes(token: string): string[] {
  if (!token) return [];
  try {
    if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
      const segmenter = new Intl.Segmenter('km', { granularity: 'grapheme' });
      const clusters: string[] = [];
      for (const item of segmenter.segment(token)) {
        if (item.segment) clusters.push(item.segment);
      }
      if (clusters.length > 0) return clusters;
    }
  } catch {
    // Fallback below
  }
  return Array.from(token);
}

/**
 * Wraps Khmer (and mixed Latin/Vietnamese) text accurately along Khmer word boundaries
 * using `Intl.Segmenter('km', { granularity: 'word' })`.
 * Falls back to grapheme-cluster splitting only if a single word itself exceeds `maxWidth`,
 * preventing broken Khmer subscript stacks (coeng) and guaranteeing finite termination.
 */
export function wrapKhmerText(
  ctx: TextMeasurer,
  text: string,
  maxWidth: number
): string[] {
  const normalized = (text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!normalized) return [];

  const safeMaxWidth = Number.isFinite(maxWidth) && maxWidth > 1 ? maxWidth : 1;
  const paragraphs = normalized.split('\n');
  const outputLines: string[] = [];

  for (const rawParagraph of paragraphs) {
    const paragraph = rawParagraph.trim();
    if (!paragraph) continue;

    if (ctx.measureText(paragraph).width <= safeMaxWidth) {
      outputLines.push(paragraph);
      continue;
    }

    const segments = segmentKhmerWords(paragraph);
    let currentLine = '';

    for (const rawSeg of segments) {
      const seg = currentLine.length === 0 ? rawSeg.trimStart() : rawSeg;
      if (!seg) continue;

      const candidate = currentLine + seg;
      if (ctx.measureText(candidate).width <= safeMaxWidth) {
        currentLine = candidate;
        continue;
      }

      if (currentLine.trim().length > 0) {
        outputLines.push(currentLine.trimEnd());
        currentLine = '';
      }

      const trimmedSeg = seg.trimStart();
      if (!trimmedSeg) continue;

      if (ctx.measureText(trimmedSeg).width <= safeMaxWidth) {
        currentLine = trimmedSeg;
        continue;
      }

      // Single word exceeds maxWidth: split strictly by grapheme cluster (preserves Khmer coeng stacks)
      const graphemes = segmentKhmerGraphemes(trimmedSeg);
      let chunk = '';
      for (const g of graphemes) {
        const nextChunk = chunk + g;
        if (chunk.length > 0 && ctx.measureText(nextChunk).width > safeMaxWidth) {
          outputLines.push(chunk.trimEnd());
          chunk = g.trimStart();
        } else {
          chunk = nextChunk;
        }
      }
      currentLine = chunk;
    }

    if (currentLine.trim().length > 0) {
      outputLines.push(currentLine.trimEnd());
    }
  }

  return outputLines;
}

/**
 * Resolves monotonic, non-overlapping Hardsub cues preserving both Khmer and Vietnamese text.
 */
export function buildHardsubCues(params: {
  lines: DialogueLine[];
  lineTimingMetrics?: Record<string, LineTimingMetrics>;
  defaultPauseSec?: number;
}): HardsubCue[] {
  const { lines, lineTimingMetrics, defaultPauseSec } = params;
  if (!lines || lines.length === 0) return [];

  const lineMap = new Map<string, DialogueLine>();
  for (const line of lines) {
    lineMap.set(line.id, line);
  }

  const resolved = resolveSubtitleCues({
    lines,
    languageMode: 'bilingual',
    lineTimingMetrics,
    defaultPauseSec,
  });

  const result: HardsubCue[] = [];
  for (const item of resolved) {
    const src = lineMap.get(item.lineId);
    const khmerText = (src?.khmerText || '').trim();
    const vietnameseText = (src?.vietnameseMeaning || '').trim();
    if (!khmerText && !vietnameseText) continue;
    result.push({
      index: result.length + 1,
      lineId: item.lineId,
      startSec: item.startSec,
      endSec: item.endSec,
      khmerText,
      vietnameseText,
    });
  }
  return result;
}

export function findActiveHardsubCue(
  cues: readonly HardsubCue[],
  currentTimeSec: number
): HardsubCue | null {
  if (!cues.length || !Number.isFinite(currentTimeSec) || currentTimeSec < 0) {
    return null;
  }
  for (let i = 0; i < cues.length; i += 1) {
    const cue = cues[i];
    const isLast = i === cues.length - 1;
    if (
      currentTimeSec >= cue.startSec &&
      (currentTimeSec < cue.endSec || (isLast && currentTimeSec <= cue.endSec + 0.02))
    ) {
      return cue;
    }
  }
  return null;
}

export async function ensureKhmerFontsReady(
  fontFamily?: KhmerSubtitleFontFamily
): Promise<void> {
  if (typeof document === 'undefined' || !('fonts' in document)) return;
  try {
    if (fontFamily) {
      await Promise.allSettled([
        document.fonts.load(`700 32px "${fontFamily}"`, 'សួស្តីកម្ពុជា'),
        document.fonts.load(`500 24px "Plus Jakarta Sans"`, 'Tiếng Việt'),
      ]);
    }
    await document.fonts.ready;
  } catch {
    // Continue gracefully if browser font API throws
  }
}

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number
): void {
  const r = Math.min(radius, w / 2, h / 2);
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(x, y, w, h, r);
  } else {
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }
}

/**
 * Draws a single Khmer (or Bilingual) subtitle cue onto a 2D Canvas using the selected
 * preset, font, sizing, and normalized coordinates. Strictly clamps the rendered box
 * inside canvas bounds and NEVER draws Preview Safe Zone guides.
 */
export function drawSubtitleOnCanvas(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  cue: Pick<HardsubCue, 'khmerText' | 'vietnameseText'> | null,
  rawStyle: SubtitleStyleConfig
): SubtitleRenderBox | null {
  if (!cue || width <= 0 || height <= 0) return null;
  const style = sanitizeSubtitleStyleConfig(rawStyle);

  const primaryText = (
    cue.khmerText ||
    (style.showVietnamese ? cue.vietnameseText : '') ||
    ''
  ).trim();
  const secondaryText =
    style.showVietnamese && cue.khmerText && cue.vietnameseText
      ? cue.vietnameseText.trim()
      : '';

  if (!primaryText) return null;

  const fontSize = Math.max(
    12,
    Math.round(height * (style.fontSizePercent / 100))
  );
  const secondaryFontSize = Math.max(10, Math.round(fontSize * 0.66));

  const primaryFont = `700 ${fontSize}px "${style.fontFamily}", "Kantumruy Pro", "Noto Sans Khmer", sans-serif`;
  const secondaryFont = `600 ${secondaryFontSize}px "Plus Jakarta Sans", "Noto Sans Khmer", sans-serif`;

  const marginX = Math.max(8, Math.round(width * 0.025));
  const marginY = Math.max(8, Math.round(height * 0.025));

  const hasBox =
    style.preset === 'cover_box' ||
    style.preset === 'bilingual' ||
    style.bgOpacity > 0.01;

  const padX = hasBox ? Math.round(fontSize * 0.55) : Math.round(fontSize * 0.25);
  const padY = hasBox ? Math.round(fontSize * 0.38) : Math.round(fontSize * 0.16);

  const maxOuterWidth = Math.max(
    80,
    Math.min(width - marginX * 2, Math.round(width * (style.maxWidthPercent / 100)))
  );
  const maxTextWidth = Math.max(48, maxOuterWidth - padX * 2);

  ctx.save();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  ctx.font = primaryFont;
  const primaryLines = wrapKhmerText(ctx, primaryText, maxTextWidth);
  if (primaryLines.length === 0) {
    ctx.restore();
    return null;
  }

  let widestLine = 0;
  for (const line of primaryLines) {
    widestLine = Math.max(widestLine, ctx.measureText(line).width);
  }

  let secondaryLines: string[] = [];
  if (secondaryText) {
    ctx.font = secondaryFont;
    secondaryLines = wrapKhmerText(ctx, secondaryText, maxTextWidth);
    for (const line of secondaryLines) {
      widestLine = Math.max(widestLine, ctx.measureText(line).width);
    }
  }

  // Khmer script has tall stacked subscripts (coeng) + vowel signs above/below -> generous 1.42 line-height
  const primaryLineHeight = Math.round(fontSize * 1.42);
  const secondaryLineHeight = Math.round(secondaryFontSize * 1.35);
  const sectionGap = secondaryLines.length > 0 ? Math.round(fontSize * 0.22) : 0;

  const contentHeight =
    primaryLines.length * primaryLineHeight +
    sectionGap +
    secondaryLines.length * secondaryLineHeight;

  const boxWidth = Math.min(maxOuterWidth, Math.ceil(widestLine) + padX * 2);
  const boxHeight = Math.min(height - marginY * 2, contentHeight + padY * 2);

  const targetCenterX = style.posX * width;
  const targetCenterY = style.posY * height;

  const clampedX = Math.max(
    marginX,
    Math.min(width - marginX - boxWidth, Math.round(targetCenterX - boxWidth / 2))
  );
  const clampedY = Math.max(
    marginY,
    Math.min(height - marginY - boxHeight, Math.round(targetCenterY - boxHeight / 2))
  );
  const centerX = clampedX + boxWidth / 2;

  // Draw optional background box
  if (hasBox) {
    const effectiveOpacity =
      style.bgOpacity > 0.01
        ? style.bgOpacity
        : SUBTITLE_PRESET_META[style.preset].defaultBgOpacity;
    const radius = Math.max(6, Math.round(fontSize * 0.3));
    drawRoundedRectPath(ctx, clampedX, clampedY, boxWidth, boxHeight, radius);
    if (style.preset === 'cover_box') {
      ctx.fillStyle = `rgba(0, 0, 0, ${effectiveOpacity.toFixed(2)})`;
    } else if (style.preset === 'bilingual') {
      ctx.fillStyle = `rgba(8, 13, 25, ${effectiveOpacity.toFixed(2)})`;
    } else {
      ctx.fillStyle = `rgba(0, 0, 0, ${effectiveOpacity.toFixed(2)})`;
    }
    ctx.fill();

    if (style.preset === 'bilingual') {
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
      ctx.lineWidth = Math.max(1, Math.round(fontSize * 0.04));
      ctx.stroke();
    }
  }

  // Draw Primary Khmer lines
  ctx.font = primaryFont;
  ctx.lineJoin = 'round';
  ctx.miterLimit = 2;

  let cursorY = clampedY + padY + primaryLineHeight / 2;

  for (const line of primaryLines) {
    if (style.preset === 'tiktok') {
      ctx.shadowColor = 'rgba(0, 0, 0, 0.85)';
      ctx.shadowBlur = Math.max(4, Math.round(fontSize * 0.22));
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = Math.max(1, Math.round(fontSize * 0.06));
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.96)';
      ctx.lineWidth = Math.max(3, Math.round(fontSize * 0.15));
      ctx.strokeText(line, centerX, cursorY);
      ctx.shadowBlur = 0;
      ctx.shadowOffsetY = 0;
      ctx.fillStyle = '#FFFFFF';
      ctx.fillText(line, centerX, cursorY);
    } else if (style.preset === 'ads_yellow') {
      ctx.shadowColor = 'rgba(0, 0, 0, 0.92)';
      ctx.shadowBlur = Math.max(5, Math.round(fontSize * 0.24));
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = Math.max(2, Math.round(fontSize * 0.08));
      ctx.strokeStyle = '#09090B';
      ctx.lineWidth = Math.max(4, Math.round(fontSize * 0.2));
      ctx.strokeText(line, centerX, cursorY);
      ctx.shadowBlur = 0;
      ctx.shadowOffsetY = 0;
      ctx.fillStyle = '#FFE600';
      ctx.fillText(line, centerX, cursorY);
    } else {
      // cover_box or bilingual
      ctx.shadowColor = 'rgba(0, 0, 0, 0.7)';
      ctx.shadowBlur = Math.max(2, Math.round(fontSize * 0.1));
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = 1;
      ctx.fillStyle = '#FFFFFF';
      ctx.fillText(line, centerX, cursorY);
    }
    cursorY += primaryLineHeight;
  }

  // Draw Secondary Vietnamese lines (Bilingual preset)
  if (secondaryLines.length > 0) {
    ctx.font = secondaryFont;
    cursorY =
      clampedY +
      padY +
      primaryLines.length * primaryLineHeight +
      sectionGap +
      secondaryLineHeight / 2;

    for (const line of secondaryLines) {
      ctx.shadowColor = 'rgba(0, 0, 0, 0.75)';
      ctx.shadowBlur = 2;
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = 1;
      ctx.fillStyle = '#BAE6FD';
      ctx.fillText(line, centerX, cursorY);
      cursorY += secondaryLineHeight;
    }
  }

  ctx.restore();

  return {
    x: clampedX,
    y: clampedY,
    width: boxWidth,
    height: boxHeight,
  };
}
