import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { ExportAspectRatio } from '../types';
import {
  SUBTITLE_MAX_FONT_SIZE_PERCENT,
  SUBTITLE_MIN_FONT_SIZE_PERCENT,
  clampSubtitlePosition,
  computeContainedVideoRect,
  computeEdgeResizePatch,
  computeSubtitleBoxRect,
  ensureKhmerFontsReady,
  hexToRgba,
  resolveSubtitleBoxBackgroundCss,
  resolveSubtitleStyleForSegment,
  sanitizeSubtitleStyleConfig,
  snapSubtitlePosX,
  wrapKhmerText,
  type HardsubCue,
  type SubtitleBoxLayoutMetrics,
  type SubtitleResizeHandle,
  type SubtitleStyleConfig,
  type SubtitleStyleOverride,
  type TextMeasurer,
} from '../utils/khmerSubtitleRenderer';

type OverlayCueInput = Pick<HardsubCue, 'khmerText' | 'vietnameseText'> & {
  lineId?: string;
  styleOverride?: SubtitleStyleOverride;
};

interface SubtitlePreviewOverlayProps {
  stageRef: React.RefObject<HTMLDivElement | null>;
  videoDimensions: { width: number; height: number } | null;
  cue: OverlayCueInput | null;
  styleConfig: SubtitleStyleConfig;
  onChangeStyle?: (patch: Partial<SubtitleStyleConfig>) => void;
  exportAspectRatio?: ExportAspectRatio;
  isPreviewPlaceholder?: boolean;
  readOnly?: boolean;
  /** 1-based index of the active segment being edited/displayed */
  activeSegmentIndex?: number;
  /** Total number of dialogue segments */
  totalSegments?: number;
  /** Current editing scope ('global' edits all synced lines, 'segment' edits only active line) */
  editScope?: 'global' | 'segment';
  /** True when the displayed segment has a custom per-segment styleOverride */
  hasSegmentOverride?: boolean;
  onChangeEditScope?: (scope: 'global' | 'segment') => void;
  onResetSegmentOverride?: () => void;
  onApplySegmentStyleToAll?: () => void;
  onNavigateSegment?: (delta: -1 | 1) => void;
}

const SAMPLE_PREVIEW_CUE: OverlayCueInput = {
  khmerText: 'សួស្តីអ្នកទាំងអស់គ្នា ថ្ងៃនេះមានប្រូម៉ូសិនពិសេសណាស់!',
  vietnameseText: 'Xin chào mọi người, hôm nay có khuyến mãi đặc biệt!',
};

type InteractionMode = 'drag' | SubtitleResizeHandle;

function clampRange(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
}

function createFallbackMeasurer(fontSizePx: number): TextMeasurer {
  const avgCharWidth = Math.max(6, fontSizePx * 0.52);
  return {
    measureText(text: string) {
      return { width: Array.from(text).length * avgCharWidth };
    },
  };
}

export const SubtitlePreviewOverlay: React.FC<SubtitlePreviewOverlayProps> = ({
  stageRef,
  videoDimensions,
  cue,
  styleConfig: rawStyleConfig,
  onChangeStyle,
  exportAspectRatio = '9:16',
  isPreviewPlaceholder = false,
  readOnly = false,
  activeSegmentIndex = 1,
  totalSegments = 1,
  editScope = 'global',
  hasSegmentOverride = false,
  onChangeEditScope,
  onResetSegmentOverride,
  onApplySegmentStyleToAll,
  onNavigateSegment,
}) => {
  const styleConfig = useMemo(
    () =>
      resolveSubtitleStyleForSegment(
        sanitizeSubtitleStyleConfig(rawStyleConfig),
        cue?.styleOverride
      ),
    [rawStyleConfig, cue?.styleOverride]
  );

  const overlayRef = useRef<HTMLDivElement | null>(null);
  const measureCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });
  const [interactionMode, setInteractionMode] = useState<InteractionMode | null>(null);
  const [isHovered, setIsHovered] = useState(false);
  const [isSelected, setIsSelected] = useState(false);
  const [isSnappedToCenter, setIsSnappedToCenter] = useState(
    Math.abs(styleConfig.posX - 0.5) < 0.005
  );
  const [fontTick, setFontTick] = useState(0);

  const interactionOriginRef = useRef<{
    mode: InteractionMode;
    pointerId: number;
    startClientX: number;
    startClientY: number;
    startPosX: number;
    startPosY: number;
    startLeftNorm: number;
    startRightNorm: number;
    startTopNorm: number;
    startBottomNorm: number;
    startFontSizePercent: number;
    frameWidth: number;
    frameHeight: number;
  } | null>(null);

  const displayCue = useMemo(() => {
    if (
      cue &&
      (cue.khmerText.trim() || (styleConfig.showVietnamese && cue.vietnameseText.trim()))
    ) {
      return cue;
    }
    return SAMPLE_PREVIEW_CUE;
  }, [cue, styleConfig.showVietnamese]);

  // Measure target video stage container responsively
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;

    const updateSize = () => {
      const rect = el.getBoundingClientRect();
      setStageSize((prev) =>
        Math.abs(prev.width - rect.width) < 0.5 &&
        Math.abs(prev.height - rect.height) < 0.5
          ? prev
          : { width: rect.width, height: rect.height }
      );
    };

    updateSize();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(updateSize);
    ro.observe(el);
    return () => ro.disconnect();
  }, [stageRef]);

  // Re-measure once selected Khmer Google Font finishes loading
  useEffect(() => {
    let active = true;
    void ensureKhmerFontsReady(styleConfig.fontFamily).then(() => {
      if (active) setFontTick((v) => v + 1);
    });
    return () => {
      active = false;
    };
  }, [styleConfig.fontFamily]);

  // For explicit target aspect ratios ('9:16', '16:9', '1:1'), the stage box itself IS the
  // exact export canvas aspect ratio, so the overlay fills 100% of the stage pixel-for-pixel.
  const videoRect = useMemo(() => {
    if (exportAspectRatio !== 'original') {
      return {
        left: 0,
        top: 0,
        width: stageSize.width,
        height: stageSize.height,
      };
    }
    return computeContainedVideoRect(
      stageSize.width,
      stageSize.height,
      videoDimensions?.width || stageSize.width || 16,
      videoDimensions?.height || stageSize.height || 9
    );
  }, [
    exportAspectRatio,
    stageSize.width,
    stageSize.height,
    videoDimensions?.width,
    videoDimensions?.height,
  ]);

  // Compute exact 1:1 shared geometry & wrapped Khmer/Vietnamese lines matching Canvas export
  const computed = useMemo<{
    layout: SubtitleBoxLayoutMetrics;
    primaryLines: string[];
    secondaryLines: string[];
    interactiveWidth: number;
    interactiveLeft: number;
  } | null>(() => {
    void fontTick;
    if (videoRect.width < 10 || videoRect.height < 10) return null;

    const primaryText = (
      displayCue.khmerText ||
      (styleConfig.showVietnamese ? displayCue.vietnameseText : '') ||
      ''
    ).trim();
    const secondaryText =
      styleConfig.showVietnamese && displayCue.khmerText && displayCue.vietnameseText
        ? displayCue.vietnameseText.trim()
        : '';
    if (!primaryText) return null;

    const prelim = computeSubtitleBoxRect({
      canvasWidth: videoRect.width,
      canvasHeight: videoRect.height,
      style: styleConfig,
      widestLineWidth: 0,
      primaryLineCount: 1,
      secondaryLineCount: 0,
    });

    const primaryFont = `700 ${prelim.fontSize}px "${styleConfig.fontFamily}", "Kantumruy Pro", "Noto Sans Khmer", sans-serif`;
    const secondaryFont = `600 ${prelim.secondaryFontSize}px "Plus Jakarta Sans", "Noto Sans Khmer", sans-serif`;

    if (!measureCanvasRef.current && typeof document !== 'undefined') {
      measureCanvasRef.current = document.createElement('canvas');
    }
    const measureCtx = measureCanvasRef.current?.getContext('2d') ?? null;

    const primaryMeasurer: TextMeasurer = measureCtx
      ? ((measureCtx.font = primaryFont), measureCtx)
      : createFallbackMeasurer(prelim.fontSize);

    const primaryLines = wrapKhmerText(primaryMeasurer, primaryText, prelim.maxTextWidth);
    if (primaryLines.length === 0) return null;

    let widestLine = 0;
    for (const line of primaryLines) {
      widestLine = Math.max(widestLine, primaryMeasurer.measureText(line).width);
    }

    let secondaryLines: string[] = [];
    if (secondaryText) {
      const secondaryMeasurer: TextMeasurer = measureCtx
        ? ((measureCtx.font = secondaryFont), measureCtx)
        : createFallbackMeasurer(prelim.secondaryFontSize);
      secondaryLines = wrapKhmerText(secondaryMeasurer, secondaryText, prelim.maxTextWidth);
      for (const line of secondaryLines) {
        widestLine = Math.max(widestLine, secondaryMeasurer.measureText(line).width);
      }
    }

    const layout = computeSubtitleBoxRect({
      canvasWidth: videoRect.width,
      canvasHeight: videoRect.height,
      style: styleConfig,
      widestLineWidth: widestLine,
      primaryLineCount: primaryLines.length,
      secondaryLineCount: secondaryLines.length,
    });

    const interactiveWidth = layout.isFullBand
      ? videoRect.width
      : layout.isFixedWidthBox
        ? layout.width
        : Math.min(
            videoRect.width,
            Math.max(48, Math.round(videoRect.width * (styleConfig.maxWidthPercent / 100)))
          );
    const interactiveLeft = layout.isFullBand
      ? 0
      : layout.isFixedWidthBox
        ? layout.x
        : Math.max(
            0,
            Math.min(
              videoRect.width - interactiveWidth,
              Math.round(styleConfig.posX * videoRect.width - interactiveWidth / 2)
            )
          );

    return {
      layout,
      primaryLines,
      secondaryLines,
      interactiveWidth,
      interactiveLeft,
    };
  }, [videoRect.width, videoRect.height, displayCue, styleConfig, fontTick]);

  const startInteraction = (
    mode: InteractionMode,
    e: React.PointerEvent<HTMLElement>
  ) => {
    if (readOnly || !onChangeStyle || !computed) return;
    const frameRect = overlayRef.current?.getBoundingClientRect();
    const frameWidth = frameRect && frameRect.width >= 10 ? frameRect.width : videoRect.width;
    const frameHeight = frameRect && frameRect.height >= 10 ? frameRect.height : videoRect.height;
    if (frameWidth < 10 || frameHeight < 10) return;

    e.preventDefault();
    e.stopPropagation();

    const startLeftNorm = computed.interactiveLeft / frameWidth;
    const startRightNorm = (computed.interactiveLeft + computed.interactiveWidth) / frameWidth;
    const startTopNorm = computed.layout.y / frameHeight;
    const startBottomNorm = (computed.layout.y + computed.layout.height) / frameHeight;

    interactionOriginRef.current = {
      mode,
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startPosX: styleConfig.posX,
      startPosY: styleConfig.posY,
      startLeftNorm,
      startRightNorm,
      startTopNorm,
      startBottomNorm,
      startFontSizePercent: styleConfig.fontSizePercent,
      frameWidth,
      frameHeight,
    };
    setInteractionMode(mode);
    setIsSelected(true);
    setIsSnappedToCenter(Math.abs(styleConfig.posX - 0.5) < 0.005);

    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic events in automated tests without real pointer capture
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLElement>) => {
    const origin = interactionOriginRef.current;
    if (!origin || origin.pointerId !== e.pointerId || !onChangeStyle) return;
    e.preventDefault();
    e.stopPropagation();

    const dxPx = e.clientX - origin.startClientX;
    const dyPx = e.clientY - origin.startClientY;
    const deltaXNorm = dxPx / Math.max(1, origin.frameWidth);
    const deltaYNorm = dyPx / Math.max(1, origin.frameHeight);

    if (origin.mode === 'drag') {
      const rawX = origin.startPosX + deltaXNorm;
      const rawY = origin.startPosY + deltaYNorm;
      const snappedX = snapSubtitlePosX(rawX);
      const clamped = clampSubtitlePosition(snappedX.posX, rawY);

      setIsSnappedToCenter(snappedX.isSnappedToCenter);
      onChangeStyle({
        posX: Number(clamped.posX.toFixed(4)),
        posY: Number(clamped.posY.toFixed(4)),
      });
      return;
    }

    const patch = computeEdgeResizePatch({
      handle: origin.mode,
      deltaXNorm,
      deltaYNorm,
      startLeftNorm: origin.startLeftNorm,
      startRightNorm: origin.startRightNorm,
      startTopNorm: origin.startTopNorm,
      startBottomNorm: origin.startBottomNorm,
      startFontSizePercent: origin.startFontSizePercent,
    });
    onChangeStyle(patch);
  };

  const endInteraction = (e: React.PointerEvent<HTMLElement>) => {
    const origin = interactionOriginRef.current;
    if (!origin || origin.pointerId !== e.pointerId) return;
    e.stopPropagation();
    interactionOriginRef.current = null;
    setInteractionMode(null);
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore
    }
  };

  if (videoRect.width < 10 || videoRect.height < 10 || !computed) {
    return null;
  }

  const { layout, primaryLines, secondaryLines, interactiveWidth, interactiveLeft } = computed;
  const isSegmentScope = editScope === 'segment';
  const isInteracting = interactionMode !== null;
  const isDragging = interactionMode === 'drag';
  const showInteractiveChrome =
    !readOnly && (isInteracting || isHovered || isSelected || isSegmentScope);
  const showSafeZoneOverlay = !readOnly && (isInteracting || styleConfig.showSafeZone);
  const isPortraitSafeZone = exportAspectRatio === '9:16' || videoRect.height > videoRect.width;

  const accentBorderClass = isSegmentScope ? 'border-[#F59E0B]' : 'border-[#22D3EE]';
  const accentBorderSoftClass = isSegmentScope
    ? 'border-[#F59E0B]/85'
    : 'border-[#22D3EE]/85';
  const accentHoverBorderClass = isSegmentScope
    ? 'hover:border-[#F59E0B]/75'
    : 'hover:border-[#22D3EE]/70';
  const accentHandleBarClass = isSegmentScope
    ? 'bg-[#F59E0B] border border-slate-950/70 shadow-[0_0_8px_rgba(245,158,11,0.9)]'
    : 'bg-[#22D3EE] border border-slate-950/70 shadow-[0_0_8px_rgba(34,211,238,0.9)]';
  const accentCornerDotClass = isSegmentScope
    ? 'bg-[#F59E0B] border-2 border-slate-950 shadow-[0_0_8px_rgba(245,158,11,0.9)]'
    : 'bg-[#22D3EE] border-2 border-slate-950 shadow-[0_0_8px_rgba(34,211,238,0.9)]';

  const centeredLabel =
    Math.abs(styleConfig.posX - 0.5) < 0.005
      ? 'Giữa'
      : `X: ${Math.round(styleConfig.posX * 100)}%`;
  const coordBadgeText = `Y: ${Math.round(styleConfig.posY * 100)}% · ${centeredLabel}`;

  const effectiveDisplayWidthPercent = layout.isFullBand
    ? 100
    : Math.round(styleConfig.maxWidthPercent);
  const effectiveDisplayHeightPercent =
    styleConfig.boxHeightPercent > 0
      ? Math.round(styleConfig.boxHeightPercent)
      : Math.round((layout.height / Math.max(1, videoRect.height)) * 100);

  const toolbarBelow = layout.y < 92;
  const bgStyle = resolveSubtitleBoxBackgroundCss(styleConfig);

  // Typography styles matching drawSubtitleOnCanvas 1:1
  const primaryTextStyle: React.CSSProperties = (() => {
    const base: React.CSSProperties = {
      fontFamily: `"${styleConfig.fontFamily}", "Kantumruy Pro", "Noto Sans Khmer", sans-serif`,
      fontSize: `${layout.fontSize}px`,
      lineHeight: `${layout.primaryLineHeight}px`,
      fontWeight: 700,
      textAlign: 'center',
      wordBreak: 'keep-all',
    };
    if (styleConfig.preset === 'tiktok') {
      return {
        ...base,
        color: styleConfig.textColor,
        WebkitTextStroke: `${Math.max(1.5, Math.round(layout.fontSize * 0.1))}px ${hexToRgba(styleConfig.strokeColor, 0.96)}`,
        paintOrder: 'stroke fill',
        textShadow: '0 2px 6px rgba(0, 0, 0, 0.88)',
      };
    }
    if (styleConfig.preset === 'ads_yellow') {
      return {
        ...base,
        color: styleConfig.textColor,
        WebkitTextStroke: `${Math.max(2, Math.round(layout.fontSize * 0.13))}px ${styleConfig.strokeColor}`,
        paintOrder: 'stroke fill',
        textShadow: '0 2px 6px rgba(0, 0, 0, 0.92)',
      };
    }
    if (styleConfig.preset === 'solid_white') {
      return {
        ...base,
        color: styleConfig.textColor,
        textShadow: 'none',
      };
    }
    if (styleConfig.preset === 'blur_bar') {
      return {
        ...base,
        color: styleConfig.textColor,
        WebkitTextStroke: `${Math.max(0.8, Number((layout.fontSize * 0.045).toFixed(1)))}px ${hexToRgba(styleConfig.strokeColor, 0.85)}`,
        paintOrder: 'stroke fill',
        textShadow: '0 1px 3px rgba(0, 0, 0, 0.72)',
      };
    }
    return {
      ...base,
      color: styleConfig.textColor,
      textShadow: '0 1px 3px rgba(0, 0, 0, 0.55)',
    };
  })();

  const secondaryTextStyle: React.CSSProperties = {
    fontFamily: '"Plus Jakarta Sans", "Noto Sans Khmer", sans-serif',
    fontSize: `${layout.secondaryFontSize}px`,
    lineHeight: `${layout.secondaryLineHeight}px`,
    fontWeight: 600,
    textAlign: 'center',
    marginTop: `${layout.sectionGap}px`,
    color: styleConfig.preset === 'solid_white' ? '#334155' : '#BAE6FD',
    textShadow:
      styleConfig.preset === 'solid_white' ? 'none' : '0 1px 2px rgba(0, 0, 0, 0.75)',
  };

  return (
    <div
      ref={overlayRef}
      data-testid="hardsub-preview-overlay"
      className="absolute pointer-events-none select-none z-20 overflow-visible"
      style={{
        left: `${videoRect.left}px`,
        top: `${videoRect.top}px`,
        width: `${videoRect.width}px`,
        height: `${videoRect.height}px`,
      }}
    >
      {/* TikTok & Facebook Reels 9:16 Safe Zone Guides (Preview ONLY - NEVER exported) */}
      {showSafeZoneOverlay ? (
        <div
          data-testid="hardsub-safe-zone-overlay"
          aria-hidden="true"
          className="absolute inset-0 pointer-events-none overflow-hidden"
        >
          <div
            className={`absolute left-0 right-0 top-0 ${
              isPortraitSafeZone ? 'h-[12%]' : 'h-[10%]'
            } bg-rose-500/14 border-b border-dashed border-rose-400/70 flex items-start justify-end px-2 pt-1`}
          >
            <span className="text-[8px] font-bold tracking-wide text-rose-100/90 bg-slate-950/75 px-1.5 py-0.5 rounded">
              Đỉnh {isPortraitSafeZone ? '12%' : '10%'}
            </span>
          </div>
          <div
            className={`absolute left-0 right-0 bottom-0 ${
              isPortraitSafeZone ? 'h-[22%]' : 'h-[18%]'
            } bg-rose-500/16 border-t border-dashed border-rose-400/75 flex items-end justify-start px-2 pb-1`}
          >
            <span className="text-[8px] font-bold tracking-wide text-rose-100/95 bg-slate-950/75 px-1.5 py-0.5 rounded">
              Caption/Nhạc ({isPortraitSafeZone ? '22%' : '18%'})
            </span>
          </div>
          <div
            className={`absolute ${
              isPortraitSafeZone
                ? 'top-[12%] bottom-[22%] w-[16%]'
                : 'top-[10%] bottom-[18%] w-[14%]'
            } right-0 bg-rose-500/15 border-l border-dashed border-rose-400/70 flex items-center justify-center`}
          >
            <span className="text-[8px] font-bold text-rose-100/90 bg-slate-950/70 px-1 py-0.5 rounded -rotate-90 whitespace-nowrap">
              Tim/Share {isPortraitSafeZone ? '16%' : '14%'}
            </span>
          </div>
        </div>
      ) : null}

      {/* Smart Center Snap Guide Line */}
      {isDragging && isSnappedToCenter ? (
        <div
          data-testid="hardsub-center-snap-guide"
          aria-hidden="true"
          className={`absolute top-0 bottom-0 left-1/2 -translate-x-1/2 border-l border-dashed pointer-events-none ${
            isSegmentScope
              ? 'border-[#F59E0B] shadow-[0_0_8px_rgba(245,158,11,0.85)]'
              : 'border-[#22D3EE] shadow-[0_0_8px_rgba(34,211,238,0.85)]'
          }`}
        />
      ) : null}

      {/* WYSIWYG Subtitle Box + Interactive 2-Axis Resize Handles */}
      <div
        data-testid="hardsub-subtitle-box"
        data-preset={styleConfig.preset}
        data-edit-scope={editScope}
        data-has-override={hasSegmentOverride ? 'true' : 'false'}
        data-text-color={styleConfig.textColor}
        data-bg-color={styleConfig.bgColor}
        data-box-width-pct={effectiveDisplayWidthPercent}
        data-box-height-pct={effectiveDisplayHeightPercent}
        onPointerEnter={() => setIsHovered(true)}
        onPointerLeave={() => setIsHovered(false)}
        className="absolute pointer-events-none"
        style={{
          left: `${interactiveLeft}px`,
          top: `${layout.y}px`,
          width: `${interactiveWidth}px`,
          height: `${layout.height}px`,
          minHeight:
            styleConfig.boxHeightPercent > 0
              ? `${styleConfig.boxHeightPercent}%`
              : undefined,
        }}
      >
        {/* Compact Segment Override Corner Tag */}
        {!readOnly && (isSegmentScope || hasSegmentOverride) ? (
          <div
            data-testid="hardsub-segment-badge"
            className="absolute -top-4 left-0 z-20 pointer-events-none inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#F59E0B] text-slate-950 text-[8px] font-extrabold leading-none shadow"
          >
            <span>Câu #{activeSegmentIndex} · Riêng</span>
          </div>
        ) : null}

        {/* Actual Subtitle Visual Background & Vertically/Horizontally Centered Text */}
        <div
          className="w-full h-full flex flex-col items-center justify-center overflow-hidden pointer-events-none"
          style={{
            backgroundColor: layout.hasBox ? bgStyle.backgroundColor : 'transparent',
            backdropFilter: layout.hasBox ? bgStyle.backdropFilter : undefined,
            WebkitBackdropFilter: layout.hasBox ? bgStyle.backdropFilter : undefined,
            borderRadius: `${layout.borderRadius}px`,
            border:
              layout.hasBox && bgStyle.borderColor
                ? `1px solid ${bgStyle.borderColor}`
                : undefined,
            paddingLeft: `${layout.padX}px`,
            paddingRight: `${layout.padX}px`,
            paddingTop: `${Math.min(layout.padY, Math.max(0, (layout.height - layout.contentHeight) / 2))}px`,
            paddingBottom: `${Math.min(layout.padY, Math.max(0, (layout.height - layout.contentHeight) / 2))}px`,
          }}
        >
          <div style={primaryTextStyle} className="w-full">
            {primaryLines.map((line, idx) => (
              <div key={idx} className="whitespace-pre">
                {line}
              </div>
            ))}
          </div>
          {secondaryLines.length > 0 ? (
            <div style={secondaryTextStyle} className="w-full">
              {secondaryLines.map((line, idx) => (
                <div key={idx} className="whitespace-pre">
                  {line}
                </div>
              ))}
            </div>
          ) : null}
        </div>

        {/* Interactive Drag & 5 Resize Handles (only when editable) */}
        {!readOnly && onChangeStyle ? (
          <>
            {/* Floating Mini Toolbar above (or below if near top) subtitle box */}
            {showInteractiveChrome ? (
              <div
                data-testid="hardsub-mini-toolbar"
                onClick={(e) => e.stopPropagation()}
                onPointerDown={(e) => e.stopPropagation()}
                className={`absolute left-1/2 -translate-x-1/2 ${
                  toolbarBelow
                    ? 'top-full pt-3'
                    : isSegmentScope || hasSegmentOverride
                      ? 'bottom-full pb-6'
                      : 'bottom-full pb-3'
                } z-30 pointer-events-auto`}
              >
                <div
                  className={`flex flex-col items-center gap-1 px-1.5 py-1 rounded-lg bg-slate-950/94 border shadow-xl ${
                    isSegmentScope ? 'border-[#F59E0B]/70' : 'border-[#22D3EE]/55'
                  }`}
                >
                  {/* Row 1: Scope Switcher + Prev/Next Segment + Quick Reset */}
                  {onChangeEditScope || onNavigateSegment || (hasSegmentOverride && onResetSegmentOverride) ? (
                    <div className="flex items-center gap-1 whitespace-nowrap">
                      {onChangeEditScope ? (
                        <div className="inline-flex items-center rounded bg-white/10 p-0.5">
                          <button
                            type="button"
                            data-testid="subtitle-scope-global"
                            aria-pressed={!isSegmentScope}
                            onClick={() => onChangeEditScope('global')}
                            className={`px-1.5 py-0.5 rounded text-[9px] font-extrabold transition-colors ${
                              !isSegmentScope
                                ? 'bg-[#22D3EE] text-slate-950'
                                : 'text-slate-200 hover:text-white'
                            }`}
                          >
                            Tất cả câu
                          </button>
                          <button
                            type="button"
                            data-testid="subtitle-scope-segment"
                            aria-pressed={isSegmentScope}
                            onClick={() => onChangeEditScope('segment')}
                            className={`px-1.5 py-0.5 rounded text-[9px] font-extrabold transition-colors ${
                              isSegmentScope
                                ? 'bg-[#F59E0B] text-slate-950'
                                : 'text-slate-200 hover:text-white'
                            }`}
                          >
                            Chỉ câu #{activeSegmentIndex}
                          </button>
                        </div>
                      ) : null}

                      {onNavigateSegment && totalSegments > 1 ? (
                        <div className="inline-flex items-center gap-0.5">
                          <button
                            type="button"
                            data-testid="subtitle-nav-prev"
                            aria-label="Chuyển về câu thoại trước"
                            title="Câu trước"
                            onClick={() => onNavigateSegment(-1)}
                            className="px-1.5 py-0.5 rounded bg-white/10 hover:bg-white/20 text-[10px] font-extrabold text-white transition-colors"
                          >
                            &lt;
                          </button>
                          <button
                            type="button"
                            data-testid="subtitle-nav-next"
                            aria-label="Chuyển sang câu thoại tiếp theo"
                            title="Câu sau"
                            onClick={() => onNavigateSegment(1)}
                            className="px-1.5 py-0.5 rounded bg-white/10 hover:bg-white/20 text-[10px] font-extrabold text-white transition-colors"
                          >
                            &gt;
                          </button>
                        </div>
                      ) : null}

                      {hasSegmentOverride && onResetSegmentOverride ? (
                        <button
                          type="button"
                          data-testid="hardsub-mini-reset-segment"
                          title="Đưa câu này về đồng bộ theo kiểu chung"
                          onClick={onResetSegmentOverride}
                          className="px-1.5 py-0.5 rounded bg-amber-500/20 hover:bg-amber-500/35 border border-amber-400/40 text-[9px] font-bold text-amber-200 transition-colors"
                        >
                          Mặc định
                        </button>
                      ) : null}

                      {hasSegmentOverride && onApplySegmentStyleToAll ? (
                        <button
                          type="button"
                          data-testid="hardsub-mini-apply-all"
                          title="Áp dụng kiểu câu này cho toàn bộ video"
                          onClick={onApplySegmentStyleToAll}
                          className="px-1.5 py-0.5 rounded bg-cyan-500/20 hover:bg-cyan-500/35 border border-cyan-400/40 text-[9px] font-bold text-cyan-200 transition-colors"
                        >
                          Cho tất cả
                        </button>
                      ) : null}
                    </div>
                  ) : null}

                  {/* Row 2: Font Size, Center, Fit Height & Live Dimensions */}
                  <div className="inline-flex items-center gap-1 whitespace-nowrap">
                    <button
                      type="button"
                      data-testid="hardsub-fontsize-dec"
                      aria-label="Giảm cỡ chữ phụ đề"
                      onClick={() =>
                        onChangeStyle({
                          fontSizePercent: Number(
                            clampRange(
                              styleConfig.fontSizePercent - 0.3,
                              SUBTITLE_MIN_FONT_SIZE_PERCENT,
                              SUBTITLE_MAX_FONT_SIZE_PERCENT
                            ).toFixed(1)
                          ),
                        })
                      }
                      className="px-1.5 py-0.5 rounded bg-white/10 hover:bg-cyan-500/25 text-[10px] font-extrabold text-white transition-colors"
                    >
                      A-
                    </button>
                    <button
                      type="button"
                      data-testid="hardsub-fontsize-inc"
                      aria-label="Tăng cỡ chữ phụ đề"
                      onClick={() =>
                        onChangeStyle({
                          fontSizePercent: Number(
                            clampRange(
                              styleConfig.fontSizePercent + 0.3,
                              SUBTITLE_MIN_FONT_SIZE_PERCENT,
                              SUBTITLE_MAX_FONT_SIZE_PERCENT
                            ).toFixed(1)
                          ),
                        })
                      }
                      className="px-1.5 py-0.5 rounded bg-white/10 hover:bg-cyan-500/25 text-[10px] font-extrabold text-white transition-colors"
                    >
                      A+
                    </button>
                    <button
                      type="button"
                      data-testid="hardsub-mini-center"
                      aria-label="Căn giữa phụ đề theo chiều ngang"
                      onClick={() => onChangeStyle({ posX: 0.5 })}
                      className={`px-1.5 py-0.5 rounded bg-white/10 text-[10px] font-bold transition-colors ${
                        isSegmentScope
                          ? 'hover:bg-amber-500/25 text-[#F59E0B]'
                          : 'hover:bg-cyan-500/25 text-[#22D3EE]'
                      }`}
                    >
                      Căn giữa
                    </button>
                    <button
                      type="button"
                      data-testid="hardsub-mini-fit-height"
                      aria-label="Đưa chiều cao khung về tự khít theo chữ"
                      onClick={() => onChangeStyle({ boxHeightPercent: 0 })}
                      className={`px-1.5 py-0.5 rounded text-[10px] font-bold transition-colors ${
                        styleConfig.boxHeightPercent === 0
                          ? isSegmentScope
                            ? 'bg-amber-500/25 text-[#F59E0B]'
                            : 'bg-cyan-500/25 text-[#22D3EE]'
                          : 'bg-white/10 hover:bg-cyan-500/25 text-slate-200'
                      }`}
                    >
                      Khít chữ
                    </button>
                    <span
                      data-testid="hardsub-mini-metrics"
                      className="pl-1 border-l border-white/15 text-[9px] font-mono text-slate-200"
                    >
                      Cỡ {styleConfig.fontSizePercent.toFixed(1)}% · Rộng{' '}
                      {effectiveDisplayWidthPercent}% · Cao {effectiveDisplayHeightPercent}%
                    </span>
                  </div>
                </div>
              </div>
            ) : null}

            {/* Main Draggable Area */}
            <div
              data-testid="hardsub-drag-handle"
              role="slider"
              aria-label="Kéo thả để thay đổi vị trí phụ đề Khmer"
              aria-valuetext={coordBadgeText}
              tabIndex={0}
              onPointerDown={(e) => startInteraction('drag', e)}
              onPointerMove={handlePointerMove}
              onPointerUp={endInteraction}
              onPointerCancel={endInteraction}
              onFocus={() => setIsSelected(true)}
              onBlur={() => setIsSelected(false)}
              onClick={(e) => {
                e.stopPropagation();
                setIsSelected(true);
              }}
              onKeyDown={(e) => {
                const step = e.shiftKey ? 0.05 : 0.01;
                let nextX = styleConfig.posX;
                let nextY = styleConfig.posY;
                if (e.key === 'ArrowUp') nextY -= step;
                else if (e.key === 'ArrowDown') nextY += step;
                else if (e.key === 'ArrowLeft') nextX -= step;
                else if (e.key === 'ArrowRight') nextX += step;
                else return;
                e.preventDefault();
                const clamped = clampSubtitlePosition(nextX, nextY);
                onChangeStyle({
                  posX: Number(clamped.posX.toFixed(4)),
                  posY: Number(clamped.posY.toFixed(4)),
                });
              }}
              className={`absolute inset-0 pointer-events-auto touch-none select-none transition-colors focus-visible:outline-none focus-visible:ring-2 ${
                isSegmentScope
                  ? 'focus-visible:ring-[#F59E0B]'
                  : 'focus-visible:ring-[#22D3EE]'
              } ${layout.isFullBand ? 'rounded-none' : 'rounded-lg'} ${
                isDragging
                  ? isSegmentScope
                    ? 'cursor-grabbing border border-dashed border-[#F59E0B] bg-amber-400/10 shadow-[0_0_14px_rgba(245,158,11,0.3)]'
                    : 'cursor-grabbing border border-dashed border-[#22D3EE] bg-cyan-400/10 shadow-[0_0_14px_rgba(34,211,238,0.28)]'
                  : showInteractiveChrome
                    ? `cursor-grab active:cursor-grabbing border border-dashed ${accentBorderSoftClass}`
                    : `cursor-grab active:cursor-grabbing border border-transparent ${accentHoverBorderClass}`
              }`}
            />

            {/* Subtle placeholder hint when paused at 00:00 before first cue */}
            {isPreviewPlaceholder ? (
              <span
                data-testid="hardsub-placeholder-hint"
                className="absolute -bottom-5 left-1/2 -translate-x-1/2 px-1.5 py-0.2 rounded bg-slate-950/75 text-[8px] font-semibold text-slate-300/90 whitespace-nowrap pointer-events-none"
              >
                Xem thử vị trí (Câu #{activeSegmentIndex})
              </span>
            ) : null}

            {/* 1. Left Edge Width Resize Handle */}
            <div
              data-testid="subtitle-resize-left"
              role="slider"
              aria-label="Kéo mép trái để đổi độ rộng khung phụ đề"
              aria-valuetext={`${effectiveDisplayWidthPercent}%`}
              tabIndex={0}
              onPointerDown={(e) => startInteraction('resize-left', e)}
              onPointerMove={handlePointerMove}
              onPointerUp={endInteraction}
              onPointerCancel={endInteraction}
              onClick={(e) => e.stopPropagation()}
              className={`absolute -left-2 top-1/2 -translate-y-1/2 w-4 h-8 rounded-full pointer-events-auto touch-none cursor-ew-resize flex items-center justify-center transition-opacity z-20 ${
                showInteractiveChrome || interactionMode === 'resize-left'
                  ? 'opacity-100'
                  : 'opacity-0 hover:opacity-100 focus-visible:opacity-100'
              }`}
            >
              <span className={`w-1.5 h-6 rounded-full ${accentHandleBarClass}`} />
            </div>

            {/* 2. Right Edge Width Resize Handle */}
            <div
              data-testid="subtitle-resize-right"
              role="slider"
              aria-label="Kéo mép phải để đổi độ rộng khung phụ đề"
              aria-valuetext={`${effectiveDisplayWidthPercent}%`}
              tabIndex={0}
              onPointerDown={(e) => startInteraction('resize-right', e)}
              onPointerMove={handlePointerMove}
              onPointerUp={endInteraction}
              onPointerCancel={endInteraction}
              onClick={(e) => e.stopPropagation()}
              className={`absolute -right-2 top-1/2 -translate-y-1/2 w-4 h-8 rounded-full pointer-events-auto touch-none cursor-ew-resize flex items-center justify-center transition-opacity z-20 ${
                showInteractiveChrome || interactionMode === 'resize-right'
                  ? 'opacity-100'
                  : 'opacity-0 hover:opacity-100 focus-visible:opacity-100'
              }`}
            >
              <span className={`w-1.5 h-6 rounded-full ${accentHandleBarClass}`} />
            </div>

            {/* 3. Top Edge Height Resize Handle */}
            <div
              data-testid="subtitle-resize-top"
              role="slider"
              aria-label="Kéo mép trên để đổi chiều cao khung phụ đề"
              aria-valuetext={`${effectiveDisplayHeightPercent}%`}
              tabIndex={0}
              onPointerDown={(e) => startInteraction('resize-top', e)}
              onPointerMove={handlePointerMove}
              onPointerUp={endInteraction}
              onPointerCancel={endInteraction}
              onClick={(e) => e.stopPropagation()}
              className={`absolute left-1/2 -translate-x-1/2 -top-2 h-4 w-10 rounded-full pointer-events-auto touch-none cursor-ns-resize flex items-center justify-center transition-opacity z-20 ${
                showInteractiveChrome || interactionMode === 'resize-top'
                  ? 'opacity-100'
                  : 'opacity-0 hover:opacity-100 focus-visible:opacity-100'
              }`}
            >
              <span className={`h-1.5 w-7 rounded-full ${accentHandleBarClass}`} />
            </div>

            {/* 4. Bottom Edge Height Resize Handle */}
            <div
              data-testid="subtitle-resize-bottom"
              role="slider"
              aria-label="Kéo mép dưới để đổi chiều cao khung phụ đề"
              aria-valuetext={`${effectiveDisplayHeightPercent}%`}
              tabIndex={0}
              onPointerDown={(e) => startInteraction('resize-bottom', e)}
              onPointerMove={handlePointerMove}
              onPointerUp={endInteraction}
              onPointerCancel={endInteraction}
              onClick={(e) => e.stopPropagation()}
              className={`absolute left-1/2 -translate-x-1/2 -bottom-2 h-4 w-10 rounded-full pointer-events-auto touch-none cursor-ns-resize flex items-center justify-center transition-opacity z-20 ${
                showInteractiveChrome || interactionMode === 'resize-bottom'
                  ? 'opacity-100'
                  : 'opacity-0 hover:opacity-100 focus-visible:opacity-100'
              }`}
            >
              <span className={`h-1.5 w-7 rounded-full ${accentHandleBarClass}`} />
            </div>

            {/* 5. Bottom-Right Corner Dot Font Size Resize Handle */}
            <div
              data-testid="subtitle-resize-font"
              role="slider"
              aria-label="Kéo góc dưới-phải để phóng to thu nhỏ cỡ chữ phụ đề"
              aria-valuetext={`${styleConfig.fontSizePercent.toFixed(1)}%`}
              tabIndex={0}
              onPointerDown={(e) => startInteraction('resize-font', e)}
              onPointerMove={handlePointerMove}
              onPointerUp={endInteraction}
              onPointerCancel={endInteraction}
              onClick={(e) => e.stopPropagation()}
              className={`absolute -right-2 -bottom-2 w-4 h-4 rounded-full pointer-events-auto touch-none cursor-nwse-resize transition-opacity z-30 ${accentCornerDotClass} ${
                showInteractiveChrome || interactionMode === 'resize-font'
                  ? 'opacity-100'
                  : 'opacity-0 hover:opacity-100 focus-visible:opacity-100'
              }`}
            />
          </>
        ) : null}
      </div>

      {/* Compact Live Dimension / Coordinate Badge while interacting */}
      {!readOnly && isInteracting ? (
        <div
          data-testid="hardsub-coord-badge"
          className={`absolute top-2 left-1/2 -translate-x-1/2 px-2 py-0.5 rounded-md bg-slate-950/90 border text-[10px] font-mono font-bold shadow-md whitespace-nowrap pointer-events-none z-30 ${accentBorderClass} ${
            isSegmentScope ? 'text-[#F59E0B]' : 'text-[#22D3EE]'
          }`}
        >
          {isSegmentScope ? `Câu #${activeSegmentIndex} · ` : ''}
          {interactionMode === 'resize-left' || interactionMode === 'resize-right'
            ? `Rộng: ${effectiveDisplayWidthPercent}% · ${centeredLabel}`
            : interactionMode === 'resize-top' || interactionMode === 'resize-bottom'
              ? `Cao: ${effectiveDisplayHeightPercent}% · Y: ${Math.round(styleConfig.posY * 100)}%`
              : interactionMode === 'resize-font'
                ? `Cỡ chữ: ${styleConfig.fontSizePercent.toFixed(1)}%`
                : coordBadgeText}
        </div>
      ) : null}
    </div>
  );
};
