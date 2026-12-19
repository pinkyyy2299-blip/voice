import type { DialogueLine, LineTimingMetrics } from '../types';
import { resolveSubtitleCues } from './subtitleExporter';

export type SubtitlePresetId =
  | 'solid_black'
  | 'blur_bar'
  | 'full_band'
  | 'solid_white'
  | 'tiktok'
  | 'ads_yellow'
  | 'cover_box'
  | 'bilingual';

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
  /** Subtitle box width as percentage of video width (30 - 100) */
  maxWidthPercent: number;
  /** Minimum subtitle box height as percentage of video height (0 = auto-fit text, or 6..45) */
  boxHeightPercent: number;
  /** Background box opacity (0..1) */
  bgOpacity: number;
  /** Primary Khmer text fill color (#RRGGBB) */
  textColor: string;
  /** Primary Khmer text outline/stroke color (#RRGGBB) */
  strokeColor: string;
  /** Background box base color (#RRGGBB) */
  bgColor: string;
  /** Whether to render Vietnamese subtitle line below Khmer (default false) */
  showVietnamese: boolean;
  /** Preview-only TikTok/Reels safe zone guide overlay (never rendered to export) */
  showSafeZone: boolean;
}

/** Per-segment style override (inherits every unset key from global SubtitleStyleConfig) */
export type SubtitleStyleOverride = Partial<Omit<SubtitleStyleConfig, 'enabled'>>;

export interface HardsubCue {
  index: number;
  lineId: string;
  startSec: number;
  endSec: number;
  khmerText: string;
  vietnameseText: string;
  styleOverride?: SubtitleStyleOverride;
}

export interface SubtitleRenderBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SubtitleBoxLayoutMetrics extends SubtitleRenderBox {
  fontSize: number;
  secondaryFontSize: number;
  primaryLineHeight: number;
  secondaryLineHeight: number;
  sectionGap: number;
  padX: number;
  padY: number;
  contentHeight: number;
  autoTextBoxHeight: number;
  hasBox: boolean;
  isFullBand: boolean;
  isFixedWidthBox: boolean;
  borderRadius: number;
  maxTextWidth: number;
}

export interface ComputeSubtitleBoxRectParams {
  canvasWidth: number;
  canvasHeight: number;
  style: SubtitleStyleConfig;
  widestLineWidth: number;
  primaryLineCount: number;
  secondaryLineCount?: number;
}

export interface DrawSubtitleCanvasOptions {
  /** True when ctx.canvas already contains the rendered video frame pixels (WebCodecs export). */
  hasVideoBackground?: boolean;
  /** Reusable offscreen canvas for `blur_bar` frosted-glass backdrop extraction. */
  blurScratchCanvas?: HTMLCanvasElement | null;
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

export type SubtitleResizeHandle =
  | 'resize-left'
  | 'resize-right'
  | 'resize-top'
  | 'resize-bottom'
  | 'resize-font';

export interface EdgeResizeParams {
  handle: SubtitleResizeHandle;
  /** Normalized horizontal pointer delta (dxPx / frameWidth) */
  deltaXNorm: number;
  /** Normalized vertical pointer delta (dyPx / frameHeight) */
  deltaYNorm: number;
  /** Initial box left edge normalized (0..1) */
  startLeftNorm: number;
  /** Initial box right edge normalized (0..1) */
  startRightNorm: number;
  /** Initial box top edge normalized (0..1) */
  startTopNorm: number;
  /** Initial box bottom edge normalized (0..1) */
  startBottomNorm: number;
  /** Initial font size percentage */
  startFontSizePercent: number;
}

export const SUBTITLE_STYLE_STORAGE_KEY = 'khmer_voice_hardsub_style_v1';

export const KHMER_SUBTITLE_FONTS: readonly KhmerSubtitleFontFamily[] = [
  'Kantumruy Pro',
  'Noto Sans Khmer',
  'Battambang',
] as const;

/** Ordered quick presets shown directly on Step 3 preview, NLE Studio, and Export tab */
export const QUICK_SUBTITLE_PRESETS: readonly SubtitlePresetId[] = [
  'solid_black',
  'blur_bar',
  'full_band',
  'solid_white',
  'tiktok',
  'ads_yellow',
] as const;

export const SUBTITLE_TEXT_COLOR_SWATCHES = [
  '#FFFFFF',
  '#FFE600',
  '#0F172A',
  '#22D3EE',
  '#FF4D4F',
] as const;

export const SUBTITLE_BG_COLOR_SWATCHES = [
  '#000000',
  '#FFFFFF',
  '#0F172A',
  '#FACC15',
  '#DC2626',
] as const;

export const SUBTITLE_PRESET_META: Record<
  SubtitlePresetId,
  {
    id: SubtitlePresetId;
    label: string;
    shortDesc: string;
    defaultBgOpacity: number;
    defaultTextColor: string;
    defaultStrokeColor: string;
    defaultBgColor: string;
    usesBackgroundBox: boolean;
    defaultShowVietnamese: boolean;
  }
> = {
  solid_black: {
    id: 'solid_black',
    label: 'Che đen 100%',
    shortDesc: 'Nền đen tuyền đặc 100%, chữ trắng đậm',
    defaultBgOpacity: 1.0,
    defaultTextColor: '#FFFFFF',
    defaultStrokeColor: '#000000',
    defaultBgColor: '#000000',
    usesBackgroundBox: true,
    defaultShowVietnamese: false,
  },
  blur_bar: {
    id: 'blur_bar',
    label: 'Che mờ kính',
    shortDesc: 'Làm mờ chữ gốc tự nhiên + kính tối',
    defaultBgOpacity: 0.55,
    defaultTextColor: '#FFFFFF',
    defaultStrokeColor: '#000000',
    defaultBgColor: '#0A0F1C',
    usesBackgroundBox: true,
    defaultShowVietnamese: false,
  },
  full_band: {
    id: 'full_band',
    label: 'Băng đen tràn',
    shortDesc: 'Dải đen đặc 100% tràn kín chiều ngang',
    defaultBgOpacity: 1.0,
    defaultTextColor: '#FFFFFF',
    defaultStrokeColor: '#000000',
    defaultBgColor: '#000000',
    usesBackgroundBox: true,
    defaultShowVietnamese: false,
  },
  solid_white: {
    id: 'solid_white',
    label: 'Hộp trắng',
    shortDesc: 'Nền trắng đặc 100%, chữ đen sắc nét',
    defaultBgOpacity: 1.0,
    defaultTextColor: '#0F172A',
    defaultStrokeColor: '#000000',
    defaultBgColor: '#FFFFFF',
    usesBackgroundBox: true,
    defaultShowVietnamese: false,
  },
  tiktok: {
    id: 'tiktok',
    label: 'TikTok',
    shortDesc: 'Chữ trắng viền đen sắc nét, không nền',
    defaultBgOpacity: 0,
    defaultTextColor: '#FFFFFF',
    defaultStrokeColor: '#000000',
    defaultBgColor: '#000000',
    usesBackgroundBox: false,
    defaultShowVietnamese: false,
  },
  ads_yellow: {
    id: 'ads_yellow',
    label: 'Vàng Ads',
    shortDesc: 'Chữ vàng đậm viền đen dày nổi bật',
    defaultBgOpacity: 0,
    defaultTextColor: '#FFE600',
    defaultStrokeColor: '#09090B',
    defaultBgColor: '#000000',
    usesBackgroundBox: false,
    defaultShowVietnamese: false,
  },
  cover_box: {
    id: 'cover_box',
    label: 'Che sub gốc',
    shortDesc: 'Khung đen đậm che phụ đề cũ',
    defaultBgOpacity: 0.9,
    defaultTextColor: '#FFFFFF',
    defaultStrokeColor: '#000000',
    defaultBgColor: '#000000',
    usesBackgroundBox: true,
    defaultShowVietnamese: false,
  },
  bilingual: {
    id: 'bilingual',
    label: 'Song ngữ',
    shortDesc: 'Khmer lớn + Việt nhỏ gọn',
    defaultBgOpacity: 0.78,
    defaultTextColor: '#FFFFFF',
    defaultStrokeColor: '#000000',
    defaultBgColor: '#080D19',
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
  boxHeightPercent: 0,
  bgOpacity: 0,
  textColor: '#FFFFFF',
  strokeColor: '#000000',
  bgColor: '#000000',
  showVietnamese: false,
  showSafeZone: false,
};

export const SUBTITLE_MIN_POS = 0.08;
export const SUBTITLE_MAX_POS = 0.92;
export const SUBTITLE_MIN_FONT_SIZE_PERCENT = 2.2;
export const SUBTITLE_MAX_FONT_SIZE_PERCENT = 8.5;
export const SUBTITLE_MIN_MAX_WIDTH_PERCENT = 30;
export const SUBTITLE_MAX_MAX_WIDTH_PERCENT = 100;
export const SUBTITLE_MIN_BOX_HEIGHT_PERCENT = 6;
export const SUBTITLE_MAX_BOX_HEIGHT_PERCENT = 45;

const MIN_POS = SUBTITLE_MIN_POS;
const MAX_POS = SUBTITLE_MAX_POS;
const CENTER_SNAP_TOLERANCE = 0.02;

function clampNumber(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

export function isFixedWidthCoverPreset(preset: SubtitlePresetId): boolean {
  return (
    preset === 'solid_black' ||
    preset === 'blur_bar' ||
    preset === 'solid_white' ||
    preset === 'cover_box' ||
    preset === 'bilingual'
  );
}

/**
 * Returns true when the subtitle style does NOT depend on live underlying video pixels
 * (everything except `blur_bar`), allowing WebCodecs export to rasterize each cue once
 * onto a reusable offscreen layer and blit via `drawImage` for subsequent frames.
 */
export function canCacheSubtitleCueLayer(style: Pick<SubtitleStyleConfig, 'preset'>): boolean {
  return style.preset !== 'blur_bar';
}

export function sanitizeBoxHeightPercent(raw: number | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return 0;
  }
  const clamped = Math.min(
    SUBTITLE_MAX_BOX_HEIGHT_PERCENT,
    Math.max(SUBTITLE_MIN_BOX_HEIGHT_PERCENT, raw)
  );
  return Number(clamped.toFixed(1));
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

export function normalizeHexColor(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) {
    return trimmed.toUpperCase();
  }
  if (/^#[0-9a-fA-F]{3}$/.test(trimmed)) {
    const r = trimmed[1];
    const g = trimmed[2];
    const b = trimmed[3];
    return `#${r}${r}${g}${g}${b}${b}`.toUpperCase();
  }
  return fallback;
}

export function hexToRgba(hex: string, alpha: number): string {
  const safeHex = normalizeHexColor(hex, '#000000');
  const r = parseInt(safeHex.slice(1, 3), 16);
  const g = parseInt(safeHex.slice(3, 5), 16);
  const b = parseInt(safeHex.slice(5, 7), 16);
  const clampedAlpha = clampNumber(alpha, 0, 1, 1);
  return `rgba(${r}, ${g}, ${b}, ${clampedAlpha.toFixed(2)})`;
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
  const presetMeta = SUBTITLE_PRESET_META[preset];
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
    boxHeightPercent: sanitizeBoxHeightPercent(raw.boxHeightPercent),
    bgOpacity: clampNumber(
      typeof raw.bgOpacity === 'number'
        ? raw.bgOpacity
        : presetMeta.defaultBgOpacity,
      0,
      1,
      presetMeta.defaultBgOpacity
    ),
    textColor: normalizeHexColor(raw.textColor, presetMeta.defaultTextColor),
    strokeColor: normalizeHexColor(raw.strokeColor, presetMeta.defaultStrokeColor),
    bgColor: normalizeHexColor(raw.bgColor, presetMeta.defaultBgColor),
    showVietnamese:
      typeof raw.showVietnamese === 'boolean'
        ? raw.showVietnamese
        : preset === 'bilingual',
    showSafeZone:
      typeof raw.showSafeZone === 'boolean' ? raw.showSafeZone : base.showSafeZone,
  };
}

/**
 * Returns true if the override object contains at least one defined key.
 */
export function hasSubtitleStyleOverride(
  override?: SubtitleStyleOverride | null
): boolean {
  if (!override || typeof override !== 'object') return false;
  for (const key of Object.keys(override) as Array<keyof SubtitleStyleOverride>) {
    if (override[key] !== undefined) return true;
  }
  return false;
}

/**
 * Sanitizes an untrusted per-segment SubtitleStyleOverride (e.g. from project JSON).
 * Returns `undefined` when no valid override keys remain.
 */
export function sanitizeSubtitleStyleOverride(
  raw: unknown
): SubtitleStyleOverride | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const out: SubtitleStyleOverride = {};

  if (typeof rec.preset === 'string' && rec.preset in SUBTITLE_PRESET_META) {
    out.preset = rec.preset as SubtitlePresetId;
  }
  if (
    typeof rec.fontFamily === 'string' &&
    (KHMER_SUBTITLE_FONTS as readonly string[]).includes(rec.fontFamily)
  ) {
    out.fontFamily = rec.fontFamily as KhmerSubtitleFontFamily;
  }
  if (typeof rec.fontSizePercent === 'number' && Number.isFinite(rec.fontSizePercent)) {
    out.fontSizePercent = clampNumber(
      rec.fontSizePercent,
      SUBTITLE_MIN_FONT_SIZE_PERCENT,
      SUBTITLE_MAX_FONT_SIZE_PERCENT,
      DEFAULT_SUBTITLE_STYLE_CONFIG.fontSizePercent
    );
  }
  if (typeof rec.posX === 'number' && Number.isFinite(rec.posX)) {
    out.posX = clampNumber(
      rec.posX,
      SUBTITLE_MIN_POS,
      SUBTITLE_MAX_POS,
      DEFAULT_SUBTITLE_STYLE_CONFIG.posX
    );
  }
  if (typeof rec.posY === 'number' && Number.isFinite(rec.posY)) {
    out.posY = clampNumber(
      rec.posY,
      SUBTITLE_MIN_POS,
      SUBTITLE_MAX_POS,
      DEFAULT_SUBTITLE_STYLE_CONFIG.posY
    );
  }
  if (typeof rec.maxWidthPercent === 'number' && Number.isFinite(rec.maxWidthPercent)) {
    out.maxWidthPercent = clampNumber(
      rec.maxWidthPercent,
      SUBTITLE_MIN_MAX_WIDTH_PERCENT,
      SUBTITLE_MAX_MAX_WIDTH_PERCENT,
      DEFAULT_SUBTITLE_STYLE_CONFIG.maxWidthPercent
    );
  }
  if (typeof rec.boxHeightPercent === 'number' && Number.isFinite(rec.boxHeightPercent)) {
    out.boxHeightPercent = sanitizeBoxHeightPercent(rec.boxHeightPercent);
  }
  if (typeof rec.bgOpacity === 'number' && Number.isFinite(rec.bgOpacity)) {
    out.bgOpacity = clampNumber(rec.bgOpacity, 0, 1, 0);
  }
  if (typeof rec.textColor === 'string') {
    const normalized = normalizeHexColor(rec.textColor, '');
    if (normalized) out.textColor = normalized;
  }
  if (typeof rec.strokeColor === 'string') {
    const normalized = normalizeHexColor(rec.strokeColor, '');
    if (normalized) out.strokeColor = normalized;
  }
  if (typeof rec.bgColor === 'string') {
    const normalized = normalizeHexColor(rec.bgColor, '');
    if (normalized) out.bgColor = normalized;
  }
  if (typeof rec.showVietnamese === 'boolean') {
    out.showVietnamese = rec.showVietnamese;
  }
  if (typeof rec.showSafeZone === 'boolean') {
    out.showSafeZone = rec.showSafeZone;
  }

  return hasSubtitleStyleOverride(out) ? out : undefined;
}

/**
 * Resolves the effective SubtitleStyleConfig for a single dialogue segment by inheriting
 * from `globalStyle` and safely merging any per-segment `override`.
 * - When `override` is empty/null/undefined -> returns `globalStyle` directly.
 * - When `override.preset` switches preset without explicit color/opacity fields ->
 *   applies the new preset's signature visual defaults while preserving custom geometry.
 * - Always preserves `enabled: globalStyle.enabled` and clamps all bounds safely.
 */
export function resolveSubtitleStyleForSegment(
  globalStyle: SubtitleStyleConfig,
  override?: SubtitleStyleOverride | null
): SubtitleStyleConfig {
  if (!hasSubtitleStyleOverride(override)) {
    return globalStyle;
  }
  const cleanOverride: SubtitleStyleOverride = {};
  for (const key of Object.keys(override!) as Array<keyof SubtitleStyleOverride>) {
    const val = override![key];
    if (val !== undefined) {
      (cleanOverride as Record<string, unknown>)[key] = val;
    }
  }

  const presetChanged =
    cleanOverride.preset !== undefined &&
    cleanOverride.preset in SUBTITLE_PRESET_META &&
    cleanOverride.preset !== globalStyle.preset;

  const presetVisualDefaults: Partial<SubtitleStyleConfig> = presetChanged
    ? {
        bgOpacity: SUBTITLE_PRESET_META[cleanOverride.preset!].defaultBgOpacity,
        textColor: SUBTITLE_PRESET_META[cleanOverride.preset!].defaultTextColor,
        strokeColor: SUBTITLE_PRESET_META[cleanOverride.preset!].defaultStrokeColor,
        bgColor: SUBTITLE_PRESET_META[cleanOverride.preset!].defaultBgColor,
      }
    : {};

  return sanitizeSubtitleStyleConfig({
    ...globalStyle,
    ...presetVisualDefaults,
    ...cleanOverride,
    enabled: globalStyle.enabled,
  });
}

/**
 * Builds the preset visual patch for scoped per-segment preset switching
 * (preserves custom posX, posY, maxWidthPercent, boxHeightPercent, fontSizePercent).
 */
export function buildSubtitlePresetOverridePatch(
  preset: SubtitlePresetId
): SubtitleStyleOverride {
  const meta = SUBTITLE_PRESET_META[preset];
  return {
    preset,
    bgOpacity: meta.defaultBgOpacity,
    textColor: meta.defaultTextColor,
    strokeColor: meta.defaultStrokeColor,
    bgColor: meta.defaultBgColor,
    showVietnamese: meta.defaultShowVietnamese,
  };
}

export function applySubtitlePreset(
  current: SubtitleStyleConfig,
  preset: SubtitlePresetId
): SubtitleStyleConfig {
  return sanitizeSubtitleStyleConfig({
    ...current,
    ...buildSubtitlePresetOverridePatch(preset),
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
 * Pure 2-axis edge-anchored resize calculation used by SubtitlePreviewOverlay.
 * Keeps the opposite edge strictly fixed while clamping safely inside frame bounds:
 * - Left handle keeps Right edge fixed (`posX` shifts by `deltaX / 2`).
 * - Right handle keeps Left edge fixed (`posX` shifts by `deltaX / 2`).
 * - Top handle keeps Bottom edge fixed (`posY` shifts by `deltaY / 2`).
 * - Bottom handle keeps Top edge fixed (`posY` shifts by `deltaY / 2`).
 * - Bottom-right corner handle scales `fontSizePercent` (2.2..8.5).
 */
export function computeEdgeResizePatch(
  params: EdgeResizeParams
): Partial<SubtitleStyleConfig> {
  const {
    handle,
    deltaXNorm,
    deltaYNorm,
    startLeftNorm,
    startRightNorm,
    startTopNorm,
    startBottomNorm,
    startFontSizePercent,
  } = params;

  const minW = SUBTITLE_MIN_MAX_WIDTH_PERCENT / 100;
  const maxW = SUBTITLE_MAX_MAX_WIDTH_PERCENT / 100;
  const minH = SUBTITLE_MIN_BOX_HEIGHT_PERCENT / 100;
  const maxH = SUBTITLE_MAX_BOX_HEIGHT_PERCENT / 100;

  if (handle === 'resize-right') {
    const fixedLeft = clampNumber(startLeftNorm, 0, 1 - minW, 0.07);
    const maxAllowedRight = Math.min(1, fixedLeft + maxW);
    const minAllowedRight = Math.min(maxAllowedRight, fixedLeft + minW);
    const nextRight = clampNumber(
      startRightNorm + deltaXNorm,
      minAllowedRight,
      maxAllowedRight,
      startRightNorm
    );
    const nextWidthNorm = nextRight - fixedLeft;
    const nextCenterX = fixedLeft + nextWidthNorm / 2;
    return {
      maxWidthPercent: Number(
        clampNumber(
          nextWidthNorm * 100,
          SUBTITLE_MIN_MAX_WIDTH_PERCENT,
          SUBTITLE_MAX_MAX_WIDTH_PERCENT,
          86
        ).toFixed(1)
      ),
      posX: Number(
        clampNumber(nextCenterX, SUBTITLE_MIN_POS, SUBTITLE_MAX_POS, 0.5).toFixed(4)
      ),
    };
  }

  if (handle === 'resize-left') {
    const fixedRight = clampNumber(startRightNorm, minW, 1, 0.93);
    const minAllowedLeft = Math.max(0, fixedRight - maxW);
    const maxAllowedLeft = Math.max(minAllowedLeft, fixedRight - minW);
    const nextLeft = clampNumber(
      startLeftNorm + deltaXNorm,
      minAllowedLeft,
      maxAllowedLeft,
      startLeftNorm
    );
    const nextWidthNorm = fixedRight - nextLeft;
    const nextCenterX = fixedRight - nextWidthNorm / 2;
    return {
      maxWidthPercent: Number(
        clampNumber(
          nextWidthNorm * 100,
          SUBTITLE_MIN_MAX_WIDTH_PERCENT,
          SUBTITLE_MAX_MAX_WIDTH_PERCENT,
          86
        ).toFixed(1)
      ),
      posX: Number(
        clampNumber(nextCenterX, SUBTITLE_MIN_POS, SUBTITLE_MAX_POS, 0.5).toFixed(4)
      ),
    };
  }

  if (handle === 'resize-bottom') {
    const fixedTop = clampNumber(startTopNorm, 0, 1 - minH, 0.72);
    const maxCenterBoundBottom = 2 * SUBTITLE_MAX_POS - fixedTop;
    const minCenterBoundBottom = 2 * SUBTITLE_MIN_POS - fixedTop;
    const maxAllowedBottom = Math.min(1, fixedTop + maxH, maxCenterBoundBottom);
    const minAllowedBottom = Math.min(
      maxAllowedBottom,
      Math.max(fixedTop + minH, minCenterBoundBottom)
    );
    const nextBottom = clampNumber(
      startBottomNorm + deltaYNorm,
      minAllowedBottom,
      maxAllowedBottom,
      startBottomNorm
    );
    const nextHeightNorm = nextBottom - fixedTop;
    const nextCenterY = fixedTop + nextHeightNorm / 2;
    return {
      boxHeightPercent: sanitizeBoxHeightPercent(nextHeightNorm * 100),
      posY: Number(
        clampNumber(nextCenterY, SUBTITLE_MIN_POS, SUBTITLE_MAX_POS, 0.8).toFixed(4)
      ),
    };
  }

  if (handle === 'resize-top') {
    const fixedBottom = clampNumber(startBottomNorm, minH, 1, 0.88);
    const minCenterBoundTop = 2 * SUBTITLE_MIN_POS - fixedBottom;
    const maxCenterBoundTop = 2 * SUBTITLE_MAX_POS - fixedBottom;
    const minAllowedTop = Math.max(0, fixedBottom - maxH, minCenterBoundTop);
    const maxAllowedTop = Math.max(
      minAllowedTop,
      Math.min(fixedBottom - minH, maxCenterBoundTop)
    );
    const nextTop = clampNumber(
      startTopNorm + deltaYNorm,
      minAllowedTop,
      maxAllowedTop,
      startTopNorm
    );
    const nextHeightNorm = fixedBottom - nextTop;
    const nextCenterY = fixedBottom - nextHeightNorm / 2;
    return {
      boxHeightPercent: sanitizeBoxHeightPercent(nextHeightNorm * 100),
      posY: Number(
        clampNumber(nextCenterY, SUBTITLE_MIN_POS, SUBTITLE_MAX_POS, 0.8).toFixed(4)
      ),
    };
  }

  // Bottom-right corner: font size scaling
  const normDelta = (deltaXNorm + deltaYNorm) * 5.5;
  const nextFontSize = clampNumber(
    Number((startFontSizePercent + normDelta).toFixed(1)),
    SUBTITLE_MIN_FONT_SIZE_PERCENT,
    SUBTITLE_MAX_FONT_SIZE_PERCENT,
    DEFAULT_SUBTITLE_STYLE_CONFIG.fontSizePercent
  );
  return { fontSizePercent: nextFontSize };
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
 * Pure geometry calculator shared 1:1 between Preview (`SubtitlePreviewOverlay`)
 * and MP4 Export (`drawSubtitleOnCanvas`).
 *
 * Guarantees:
 * - For `full_band`, box width is ALWAYS 100% (`x = 0`, `width = canvasWidth`, `borderRadius = 0`).
 * - For all boxed cover presets (`solid_black`, `blur_bar`, `solid_white`, `cover_box`, `bilingual`,
 *   or any preset with `bgOpacity > 0.01`), box width is ALWAYS exactly `canvasWidth * (maxWidthPercent / 100)`
 *   (NEVER shrinks down to fit short lines).
 * - When `boxHeightPercent > 0`, height is `Math.max(autoTextBoxHeight, canvasHeight * boxHeightPercent / 100)`
 *   and text is centered both horizontally and vertically inside the box.
 */
export function computeSubtitleBoxRect(
  params: ComputeSubtitleBoxRectParams
): SubtitleBoxLayoutMetrics {
  const {
    canvasWidth,
    canvasHeight,
    style: rawStyle,
    widestLineWidth,
    primaryLineCount,
    secondaryLineCount = 0,
  } = params;

  const style = sanitizeSubtitleStyleConfig(rawStyle);
  const safeW = Math.max(1, canvasWidth);
  const safeH = Math.max(1, canvasHeight);

  const fontSize = Math.max(12, Math.round(safeH * (style.fontSizePercent / 100)));
  const secondaryFontSize = Math.max(10, Math.round(fontSize * 0.66));

  const isFullBand = style.preset === 'full_band';
  const isFixedWidthBox =
    isFixedWidthCoverPreset(style.preset) || style.bgOpacity > 0.01;
  const hasBox = isFullBand || isFixedWidthBox;

  const padX = hasBox ? Math.round(fontSize * 0.55) : Math.round(fontSize * 0.25);
  const padY = hasBox ? Math.round(fontSize * 0.38) : Math.round(fontSize * 0.16);

  const requestedOuterWidth = isFullBand
    ? safeW
    : Math.min(safeW, Math.max(48, Math.round(safeW * (style.maxWidthPercent / 100))));
  const maxTextWidth = Math.max(32, requestedOuterWidth - padX * 2);

  // Khmer script has tall stacked subscripts (coeng) + vowel signs above/below -> generous 1.42 line-height
  const primaryLineHeight = Math.round(fontSize * 1.42);
  const secondaryLineHeight = Math.round(secondaryFontSize * 1.35);
  const safePrimaryCount = Math.max(1, primaryLineCount);
  const safeSecondaryCount = Math.max(0, secondaryLineCount);
  const sectionGap = safeSecondaryCount > 0 ? Math.round(fontSize * 0.22) : 0;

  const contentHeight =
    safePrimaryCount * primaryLineHeight +
    sectionGap +
    safeSecondaryCount * secondaryLineHeight;

  const autoTextBoxHeight = contentHeight + padY * 2;
  const requestedBoxHeight =
    style.boxHeightPercent > 0
      ? Math.round(safeH * (style.boxHeightPercent / 100))
      : 0;
  const boxHeight = Math.min(safeH, Math.max(autoTextBoxHeight, requestedBoxHeight));

  const boxWidth = isFullBand
    ? safeW
    : isFixedWidthBox
      ? requestedOuterWidth
      : Math.min(
          requestedOuterWidth,
          Math.max(Math.ceil(widestLineWidth) + padX * 2, Math.min(requestedOuterWidth, 80))
        );

  const targetCenterX = style.posX * safeW;
  const targetCenterY = style.posY * safeH;

  const x = isFullBand
    ? 0
    : Math.max(0, Math.min(safeW - boxWidth, Math.round(targetCenterX - boxWidth / 2)));
  const y = Math.max(
    0,
    Math.min(safeH - boxHeight, Math.round(targetCenterY - boxHeight / 2))
  );

  const borderRadius = isFullBand
    ? 0
    : hasBox
      ? Math.max(6, Math.round(fontSize * 0.28))
      : 0;

  return {
    x,
    y,
    width: boxWidth,
    height: boxHeight,
    fontSize,
    secondaryFontSize,
    primaryLineHeight,
    secondaryLineHeight,
    sectionGap,
    padX,
    padY,
    contentHeight,
    autoTextBoxHeight,
    hasBox,
    isFullBand,
    isFixedWidthBox,
    borderRadius,
    maxTextWidth,
  };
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
      ...(hasSubtitleStyleOverride(src?.subtitleStyleOverride)
        ? { styleOverride: { ...src!.subtitleStyleOverride } }
        : {}),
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
  const r = Math.max(0, Math.min(radius, w / 2, h / 2));
  ctx.beginPath();
  if (r <= 0.5) {
    ctx.rect(x, y, w, h);
    return;
  }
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
 * Helper to resolve CSS background fill color matching Canvas rendering 1:1.
 */
export function resolveSubtitleBoxBackgroundCss(
  style: SubtitleStyleConfig
): {
  backgroundColor: string;
  backdropFilter?: string;
  borderColor?: string;
} {
  const safeStyle = sanitizeSubtitleStyleConfig(style);
  const opacity = clampNumber(safeStyle.bgOpacity, 0, 1, 0);

  if (safeStyle.preset === 'blur_bar') {
    return {
      backgroundColor: hexToRgba(safeStyle.bgColor, opacity),
      backdropFilter: 'blur(18px)',
      borderColor: 'rgba(255, 255, 255, 0.16)',
    };
  }
  if (safeStyle.preset === 'bilingual') {
    return {
      backgroundColor: hexToRgba(safeStyle.bgColor, opacity),
      borderColor: 'rgba(255, 255, 255, 0.14)',
    };
  }
  if (
    safeStyle.preset === 'solid_white' ||
    safeStyle.preset === 'solid_black' ||
    safeStyle.preset === 'full_band' ||
    safeStyle.preset === 'cover_box' ||
    opacity > 0.01
  ) {
    return {
      backgroundColor: hexToRgba(safeStyle.bgColor, opacity),
    };
  }
  return { backgroundColor: 'transparent' };
}

/**
 * Draws a single Khmer (or Bilingual) subtitle cue onto a 2D Canvas using the selected
 * preset, font, sizing, custom colors, and normalized coordinates.
 * Automatically resolves per-cue `styleOverride` against `rawStyle` via `resolveSubtitleStyleForSegment`.
 * Strictly clamps the rendered box inside canvas bounds and NEVER draws Preview Safe Zone guides.
 */
export function drawSubtitleOnCanvas(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  cue:
    | (Pick<HardsubCue, 'khmerText' | 'vietnameseText'> & {
        styleOverride?: SubtitleStyleOverride;
      })
    | null,
  rawStyle: SubtitleStyleConfig,
  options?: DrawSubtitleCanvasOptions
): SubtitleRenderBox | null {
  if (!cue || width <= 0 || height <= 0) return null;
  const style = resolveSubtitleStyleForSegment(
    sanitizeSubtitleStyleConfig(rawStyle),
    cue.styleOverride
  );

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

  // Preliminary metrics to know exact font sizes & max text wrapping width
  const prelim = computeSubtitleBoxRect({
    canvasWidth: width,
    canvasHeight: height,
    style,
    widestLineWidth: 0,
    primaryLineCount: 1,
    secondaryLineCount: 0,
  });

  const primaryFont = `700 ${prelim.fontSize}px "${style.fontFamily}", "Kantumruy Pro", "Noto Sans Khmer", sans-serif`;
  const secondaryFont = `600 ${prelim.secondaryFontSize}px "Plus Jakarta Sans", "Noto Sans Khmer", sans-serif`;

  ctx.save();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  ctx.font = primaryFont;
  const primaryLines = wrapKhmerText(ctx, primaryText, prelim.maxTextWidth);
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
    secondaryLines = wrapKhmerText(ctx, secondaryText, prelim.maxTextWidth);
    for (const line of secondaryLines) {
      widestLine = Math.max(widestLine, ctx.measureText(line).width);
    }
  }

  const layout = computeSubtitleBoxRect({
    canvasWidth: width,
    canvasHeight: height,
    style,
    widestLineWidth: widestLine,
    primaryLineCount: primaryLines.length,
    secondaryLineCount: secondaryLines.length,
  });

  const {
    x: clampedX,
    y: clampedY,
    width: boxWidth,
    height: boxHeight,
    fontSize,
    primaryLineHeight,
    secondaryLineHeight,
    sectionGap,
    contentHeight,
    hasBox,
    borderRadius,
  } = layout;
  const centerX = clampedX + boxWidth / 2;

  // Draw background box matching Preview 1:1
  if (hasBox) {
    const effectiveOpacity = clampNumber(style.bgOpacity, 0, 1, 0);

    if (style.preset === 'blur_bar') {
      const canBackdropBlur = Boolean(
        options?.hasVideoBackground &&
          ctx.canvas &&
          typeof document !== 'undefined' &&
          typeof ctx.clip === 'function' &&
          typeof ctx.drawImage === 'function'
      );

      if (canBackdropBlur && ctx.canvas) {
        // Extract video pixels under the box (with 24px bleed margin so blur edges stay opaque)
        const bleed = 24;
        const sx = Math.max(0, clampedX - bleed);
        const sy = Math.max(0, clampedY - bleed);
        const sx2 = Math.min(width, clampedX + boxWidth + bleed);
        const sy2 = Math.min(height, clampedY + boxHeight + bleed);
        const sw = Math.max(1, sx2 - sx);
        const sh = Math.max(1, sy2 - sy);

        const scratch =
          options?.blurScratchCanvas ?? document.createElement('canvas');
        if (scratch.width !== sw || scratch.height !== sh) {
          scratch.width = sw;
          scratch.height = sh;
        }
        const sctx = scratch.getContext('2d');
        if (sctx) {
          sctx.clearRect(0, 0, sw, sh);
          sctx.drawImage(ctx.canvas, sx, sy, sw, sh, 0, 0, sw, sh);

          ctx.save();
          drawRoundedRectPath(ctx, clampedX, clampedY, boxWidth, boxHeight, borderRadius);
          ctx.clip();
          try {
            ctx.filter = 'blur(18px)';
          } catch {
            // Ignore if browser lacks Canvas CSS filter
          }
          ctx.drawImage(scratch, 0, 0, sw, sh, sx, sy, sw, sh);
          ctx.restore();
        }

        // Frosted dark glass tint on top of blurred video backdrop
        drawRoundedRectPath(ctx, clampedX, clampedY, boxWidth, boxHeight, borderRadius);
        ctx.fillStyle = hexToRgba(style.bgColor, effectiveOpacity);
        ctx.fill();
      } else {
        // Transparent PNG fallback (FFmpeg overlay has no underlying pixels -> opaque dark cover)
        drawRoundedRectPath(ctx, clampedX, clampedY, boxWidth, boxHeight, borderRadius);
        ctx.fillStyle = hexToRgba(style.bgColor, Math.max(0.96, effectiveOpacity));
        ctx.fill();
      }

      ctx.strokeStyle = 'rgba(255, 255, 255, 0.16)';
      ctx.lineWidth = Math.max(1, Math.round(fontSize * 0.035));
      ctx.stroke();
    } else {
      drawRoundedRectPath(ctx, clampedX, clampedY, boxWidth, boxHeight, borderRadius);
      ctx.fillStyle = hexToRgba(style.bgColor, effectiveOpacity);
      ctx.fill();

      if (style.preset === 'bilingual') {
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
        ctx.lineWidth = Math.max(1, Math.round(fontSize * 0.04));
        ctx.stroke();
      }
    }
  }

  // Center text block vertically & horizontally inside box
  const contentTopY = clampedY + (boxHeight - contentHeight) / 2;

  // Draw Primary Khmer lines
  ctx.font = primaryFont;
  ctx.lineJoin = 'round';
  ctx.miterLimit = 2;

  let cursorY = contentTopY + primaryLineHeight / 2;

  for (const line of primaryLines) {
    if (style.preset === 'tiktok') {
      ctx.shadowColor = 'rgba(0, 0, 0, 0.85)';
      ctx.shadowBlur = Math.max(4, Math.round(fontSize * 0.22));
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = Math.max(1, Math.round(fontSize * 0.06));
      ctx.strokeStyle = hexToRgba(style.strokeColor, 0.96);
      ctx.lineWidth = Math.max(3, Math.round(fontSize * 0.15));
      ctx.strokeText(line, centerX, cursorY);
      ctx.shadowBlur = 0;
      ctx.shadowOffsetY = 0;
      ctx.fillStyle = style.textColor;
      ctx.fillText(line, centerX, cursorY);
    } else if (style.preset === 'ads_yellow') {
      ctx.shadowColor = 'rgba(0, 0, 0, 0.92)';
      ctx.shadowBlur = Math.max(5, Math.round(fontSize * 0.24));
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = Math.max(2, Math.round(fontSize * 0.08));
      ctx.strokeStyle = style.strokeColor;
      ctx.lineWidth = Math.max(4, Math.round(fontSize * 0.2));
      ctx.strokeText(line, centerX, cursorY);
      ctx.shadowBlur = 0;
      ctx.shadowOffsetY = 0;
      ctx.fillStyle = style.textColor;
      ctx.fillText(line, centerX, cursorY);
    } else if (style.preset === 'solid_white') {
      ctx.shadowColor = 'transparent';
      ctx.shadowBlur = 0;
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = 0;
      ctx.fillStyle = style.textColor;
      ctx.fillText(line, centerX, cursorY);
    } else if (style.preset === 'blur_bar') {
      // Khmer text with thin dark outline for crisp legibility over frosted video
      ctx.shadowColor = 'rgba(0, 0, 0, 0.72)';
      ctx.shadowBlur = Math.max(2, Math.round(fontSize * 0.12));
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = 1;
      ctx.strokeStyle = hexToRgba(style.strokeColor, 0.85);
      ctx.lineWidth = Math.max(1.5, Math.round(fontSize * 0.08));
      ctx.strokeText(line, centerX, cursorY);
      ctx.shadowBlur = 0;
      ctx.shadowOffsetY = 0;
      ctx.fillStyle = style.textColor;
      ctx.fillText(line, centerX, cursorY);
    } else {
      // solid_black, full_band, cover_box, bilingual
      ctx.shadowColor = 'rgba(0, 0, 0, 0.55)';
      ctx.shadowBlur = Math.max(2, Math.round(fontSize * 0.08));
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = 1;
      ctx.fillStyle = style.textColor;
      ctx.fillText(line, centerX, cursorY);
    }
    cursorY += primaryLineHeight;
  }

  // Draw Secondary Vietnamese lines when enabled
  if (secondaryLines.length > 0) {
    ctx.font = secondaryFont;
    cursorY =
      contentTopY +
      primaryLines.length * primaryLineHeight +
      sectionGap +
      secondaryLineHeight / 2;

    for (const line of secondaryLines) {
      if (style.preset === 'solid_white') {
        ctx.shadowColor = 'transparent';
        ctx.shadowBlur = 0;
        ctx.shadowOffsetX = 0;
        ctx.shadowOffsetY = 0;
        ctx.fillStyle = '#334155';
      } else {
        ctx.shadowColor = 'rgba(0, 0, 0, 0.75)';
        ctx.shadowBlur = 2;
        ctx.shadowOffsetX = 0;
        ctx.shadowOffsetY = 1;
        ctx.fillStyle = '#BAE6FD';
      }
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
