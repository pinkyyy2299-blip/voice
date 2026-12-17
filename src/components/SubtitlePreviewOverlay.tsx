import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { ExportAspectRatio } from '../types';
import {
  SUBTITLE_MAX_FONT_SIZE_PERCENT,
  SUBTITLE_MAX_MAX_WIDTH_PERCENT,
  SUBTITLE_MIN_FONT_SIZE_PERCENT,
  SUBTITLE_MIN_MAX_WIDTH_PERCENT,
  clampSubtitlePosition,
  computeContainedVideoRect,
  drawSubtitleOnCanvas,
  ensureKhmerFontsReady,
  snapSubtitlePosX,
  type HardsubCue,
  type SubtitleRenderBox,
  type SubtitleStyleConfig,
} from '../utils/khmerSubtitleRenderer';

interface SubtitlePreviewOverlayProps {
  stageRef: React.RefObject<HTMLDivElement | null>;
  videoDimensions: { width: number; height: number } | null;
  cue: Pick<HardsubCue, 'khmerText' | 'vietnameseText'> | null;
  styleConfig: SubtitleStyleConfig;
  onChangeStyle?: (patch: Partial<SubtitleStyleConfig>) => void;
  exportAspectRatio?: ExportAspectRatio;
  isPreviewPlaceholder?: boolean;
  readOnly?: boolean;
}

const SAMPLE_PREVIEW_CUE: Pick<HardsubCue, 'khmerText' | 'vietnameseText'> = {
  khmerText: 'សួស្តីអ្នកទាំងអស់គ្នា ថ្ងៃនេះមានប្រូម៉ូសិនពិសេសណាស់!',
  vietnameseText: 'Xin chào mọi người, hôm nay có khuyến mãi đặc biệt!',
};

type InteractionMode = 'drag' | 'resize-left' | 'resize-right' | 'resize-fontsize';

function clampRange(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
}

export const SubtitlePreviewOverlay: React.FC<SubtitlePreviewOverlayProps> = ({
  stageRef,
  videoDimensions,
  cue,
  styleConfig,
  onChangeStyle,
  exportAspectRatio = '9:16',
  isPreviewPlaceholder = false,
  readOnly = false,
}) => {
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });
  const [renderBox, setRenderBox] = useState<SubtitleRenderBox | null>(null);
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
    startMaxWidthPercent: number;
    startFontSizePercent: number;
    frameWidth: number;
    frameHeight: number;
  } | null>(null);

  const displayCue = useMemo(() => {
    if (cue && (cue.khmerText.trim() || (styleConfig.showVietnamese && cue.vietnameseText.trim()))) {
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

  // Re-render once selected Khmer Google Font finishes loading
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

  // Render exact WYSIWYG Khmer subtitle on high-DPI canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || videoRect.width < 2 || videoRect.height < 2) {
      setRenderBox(null);
      return;
    }

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const pixelW = Math.max(2, Math.round(videoRect.width * dpr));
    const pixelH = Math.max(2, Math.round(videoRect.height * dpr));
    if (canvas.width !== pixelW || canvas.height !== pixelH) {
      canvas.width = pixelW;
      canvas.height = pixelH;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, videoRect.width, videoRect.height);
    const box = drawSubtitleOnCanvas(
      ctx,
      videoRect.width,
      videoRect.height,
      displayCue,
      styleConfig
    );
    ctx.restore();
    setRenderBox(box);
  }, [videoRect.width, videoRect.height, displayCue, styleConfig, fontTick]);

  const startInteraction = (
    mode: InteractionMode,
    e: React.PointerEvent<HTMLElement>
  ) => {
    if (readOnly || !onChangeStyle) return;
    const frameRect = overlayRef.current?.getBoundingClientRect();
    const frameWidth = frameRect && frameRect.width >= 10 ? frameRect.width : videoRect.width;
    const frameHeight = frameRect && frameRect.height >= 10 ? frameRect.height : videoRect.height;
    if (frameWidth < 10 || frameHeight < 10) return;

    e.preventDefault();
    e.stopPropagation();

    interactionOriginRef.current = {
      mode,
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startPosX: styleConfig.posX,
      startPosY: styleConfig.posY,
      startMaxWidthPercent: styleConfig.maxWidthPercent,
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

    if (origin.mode === 'drag') {
      const dx = dxPx / Math.max(1, origin.frameWidth);
      const dy = dyPx / Math.max(1, origin.frameHeight);
      const rawX = origin.startPosX + dx;
      const rawY = origin.startPosY + dy;

      const snappedX = snapSubtitlePosX(rawX);
      const clamped = clampSubtitlePosition(snappedX.posX, rawY);

      setIsSnappedToCenter(snappedX.isSnappedToCenter);
      onChangeStyle({
        posX: Number(clamped.posX.toFixed(4)),
        posY: Number(clamped.posY.toFixed(4)),
      });
      return;
    }

    if (origin.mode === 'resize-left' || origin.mode === 'resize-right') {
      const dir = origin.mode === 'resize-right' ? 1 : -1;
      // Symmetric resize around box center -> dragging 1 edge moves both sides equally
      const deltaPercent = ((dxPx * dir) / Math.max(1, origin.frameWidth)) * 200;
      const nextMaxWidth = clampRange(
        Math.round(origin.startMaxWidthPercent + deltaPercent),
        SUBTITLE_MIN_MAX_WIDTH_PERCENT,
        SUBTITLE_MAX_MAX_WIDTH_PERCENT
      );
      onChangeStyle({ maxWidthPercent: nextMaxWidth });
      return;
    }

    if (origin.mode === 'resize-fontsize') {
      const normDelta =
        (dxPx / Math.max(1, origin.frameWidth) + dyPx / Math.max(1, origin.frameHeight)) * 5.5;
      const nextFontSize = clampRange(
        Number((origin.startFontSizePercent + normDelta).toFixed(1)),
        SUBTITLE_MIN_FONT_SIZE_PERCENT,
        SUBTITLE_MAX_FONT_SIZE_PERCENT
      );
      onChangeStyle({ fontSizePercent: nextFontSize });
    }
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

  if (videoRect.width < 10 || videoRect.height < 10) {
    return null;
  }

  const isInteracting = interactionMode !== null;
  const isDragging = interactionMode === 'drag';
  const showInteractiveChrome = !readOnly && (isInteracting || isHovered || isSelected);
  const showSafeZoneOverlay = !readOnly && (isInteracting || styleConfig.showSafeZone);
  const isPortraitSafeZone = exportAspectRatio === '9:16' || videoRect.height > videoRect.width;

  const centeredLabel =
    Math.abs(styleConfig.posX - 0.5) < 0.005
      ? 'Giữa'
      : `X: ${Math.round(styleConfig.posX * 100)}%`;
  const coordBadgeText = `Y: ${Math.round(styleConfig.posY * 100)}% · ${centeredLabel}`;

  const boxLeft = renderBox ? Math.max(0, renderBox.x - 4) : 0;
  const boxTop = renderBox ? Math.max(0, renderBox.y - 4) : 0;
  const boxWidth = renderBox ? Math.min(videoRect.width - boxLeft, renderBox.width + 8) : 0;
  const boxHeight = renderBox ? Math.min(videoRect.height - boxTop, renderBox.height + 8) : 0;
  const toolbarBelow = boxTop < 36;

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
          {/* Top 12% status/header zone */}
          <div
            className={`absolute left-0 right-0 top-0 ${
              isPortraitSafeZone ? 'h-[12%]' : 'h-[10%]'
            } bg-rose-500/14 border-b border-dashed border-rose-400/70 flex items-start justify-end px-2 pt-1`}
          >
            <span className="text-[8px] font-bold tracking-wide text-rose-100/90 bg-slate-950/75 px-1.5 py-0.5 rounded">
              Đỉnh {isPortraitSafeZone ? '12%' : '10%'}
            </span>
          </div>
          {/* Bottom 22% caption / audio bar zone */}
          <div
            className={`absolute left-0 right-0 bottom-0 ${
              isPortraitSafeZone ? 'h-[22%]' : 'h-[18%]'
            } bg-rose-500/16 border-t border-dashed border-rose-400/75 flex items-end justify-start px-2 pb-1`}
          >
            <span className="text-[8px] font-bold tracking-wide text-rose-100/95 bg-slate-950/75 px-1.5 py-0.5 rounded">
              Caption/Nhạc ({isPortraitSafeZone ? '22%' : '18%'})
            </span>
          </div>
          {/* Right 16% Like / Comment / Share icons zone */}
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

      {/* Smart Center Snap Guide Line (#22D3EE) */}
      {isDragging && isSnappedToCenter ? (
        <div
          data-testid="hardsub-center-snap-guide"
          aria-hidden="true"
          className="absolute top-0 bottom-0 left-1/2 -translate-x-1/2 border-l border-dashed border-[#22D3EE] shadow-[0_0_8px_rgba(34,211,238,0.85)] pointer-events-none"
        />
      ) : null}

      {/* WYSIWYG Canvas matching exported hardsub 1:1 */}
      <canvas
        ref={canvasRef}
        data-testid="hardsub-preview-canvas"
        className="w-full h-full block pointer-events-none"
      />

      {/* Interactive Drag + Resize Box directly over the rendered subtitle */}
      {!readOnly && onChangeStyle && renderBox ? (
        <div
          onPointerEnter={() => setIsHovered(true)}
          onPointerLeave={() => setIsHovered(false)}
          className="absolute pointer-events-none"
          style={{
            left: `${boxLeft}px`,
            top: `${boxTop}px`,
            width: `${boxWidth}px`,
            height: `${boxHeight}px`,
          }}
        >
          {/* Floating Mini Toolbar above (or below) subtitle box */}
          {showInteractiveChrome ? (
            <div
              data-testid="hardsub-mini-toolbar"
              onClick={(e) => e.stopPropagation()}
              onPointerDown={(e) => e.stopPropagation()}
              className={`absolute left-1/2 -translate-x-1/2 ${
                toolbarBelow ? 'top-full mt-1.5' : 'bottom-full mb-1.5'
              } z-30 pointer-events-auto inline-flex items-center gap-1 px-1.5 py-1 rounded-lg bg-slate-950/92 border border-[#22D3EE]/55 shadow-lg whitespace-nowrap`}
            >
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
                className="px-1.5 py-0.5 rounded bg-white/10 hover:bg-cyan-500/25 text-[10px] font-bold text-[#22D3EE] transition-colors"
              >
                Căn giữa
              </button>
              <span className="pl-1 border-l border-white/15 text-[9px] font-mono text-slate-200">
                Cỡ {styleConfig.fontSizePercent.toFixed(1)}% · Rộng{' '}
                {Math.round(styleConfig.maxWidthPercent)}%
              </span>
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
            className={`absolute inset-0 pointer-events-auto touch-none select-none rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#22D3EE] ${
              isDragging
                ? 'cursor-grabbing border border-dashed border-[#22D3EE] bg-cyan-400/10 shadow-[0_0_14px_rgba(34,211,238,0.28)]'
                : showInteractiveChrome
                  ? 'cursor-grab active:cursor-grabbing border border-dashed border-[#22D3EE]/85 bg-cyan-400/5'
                  : 'cursor-grab active:cursor-grabbing border border-transparent hover:border-[#22D3EE]/70'
            }`}
          />

          {/* Subtle placeholder hint when paused at 00:00 before first cue */}
          {isPreviewPlaceholder ? (
            <span
              data-testid="hardsub-placeholder-hint"
              className="absolute -bottom-4 left-1/2 -translate-x-1/2 px-1.5 py-0.2 rounded bg-slate-950/75 text-[8px] font-semibold text-slate-300/90 whitespace-nowrap pointer-events-none"
            >
              Xem thử vị trí
            </span>
          ) : null}

          {/* Left Width Resize Handle (cursor-ew-resize) */}
          <div
            data-testid="hardsub-resize-left"
            role="slider"
            aria-label="Kéo mép trái để đổi độ rộng khung phụ đề"
            aria-valuetext={`${Math.round(styleConfig.maxWidthPercent)}%`}
            tabIndex={0}
            onPointerDown={(e) => startInteraction('resize-left', e)}
            onPointerMove={handlePointerMove}
            onPointerUp={endInteraction}
            onPointerCancel={endInteraction}
            onClick={(e) => e.stopPropagation()}
            className={`absolute -left-1.5 top-1/2 -translate-y-1/2 w-3 h-7 rounded-full pointer-events-auto touch-none cursor-ew-resize flex items-center justify-center transition-opacity ${
              showInteractiveChrome || interactionMode === 'resize-left'
                ? 'opacity-100'
                : 'opacity-0 hover:opacity-100'
            }`}
          >
            <span className="w-1 h-5 rounded-full bg-[#22D3EE] shadow-[0_0_6px_rgba(34,211,238,0.85)]" />
          </div>

          {/* Right Width Resize Handle (cursor-ew-resize) */}
          <div
            data-testid="hardsub-resize-right"
            role="slider"
            aria-label="Kéo mép phải để đổi độ rộng khung phụ đề"
            aria-valuetext={`${Math.round(styleConfig.maxWidthPercent)}%`}
            tabIndex={0}
            onPointerDown={(e) => startInteraction('resize-right', e)}
            onPointerMove={handlePointerMove}
            onPointerUp={endInteraction}
            onPointerCancel={endInteraction}
            onClick={(e) => e.stopPropagation()}
            className={`absolute -right-1.5 top-1/2 -translate-y-1/2 w-3 h-7 rounded-full pointer-events-auto touch-none cursor-ew-resize flex items-center justify-center transition-opacity ${
              showInteractiveChrome || interactionMode === 'resize-right'
                ? 'opacity-100'
                : 'opacity-0 hover:opacity-100'
            }`}
          >
            <span className="w-1 h-5 rounded-full bg-[#22D3EE] shadow-[0_0_6px_rgba(34,211,238,0.85)]" />
          </div>

          {/* Bottom-Right Cyan Dot Font Size Resize Handle (cursor-nwse-resize) */}
          <div
            data-testid="hardsub-resize-fontsize"
            role="slider"
            aria-label="Kéo góc dưới-phải để phóng to thu nhỏ cỡ chữ phụ đề"
            aria-valuetext={`${styleConfig.fontSizePercent.toFixed(1)}%`}
            tabIndex={0}
            onPointerDown={(e) => startInteraction('resize-fontsize', e)}
            onPointerMove={handlePointerMove}
            onPointerUp={endInteraction}
            onPointerCancel={endInteraction}
            onClick={(e) => e.stopPropagation()}
            className={`absolute -right-2 -bottom-2 w-4 h-4 rounded-full pointer-events-auto touch-none cursor-nwse-resize bg-[#22D3EE] border-2 border-slate-950 shadow-[0_0_8px_rgba(34,211,238,0.9)] transition-opacity ${
              showInteractiveChrome || interactionMode === 'resize-fontsize'
                ? 'opacity-100'
                : 'opacity-0 hover:opacity-100'
            }`}
          />
        </div>
      ) : null}

      {/* Compact Coordinate Indicator while interacting */}
      {!readOnly && isInteracting ? (
        <div
          data-testid="hardsub-coord-badge"
          className="absolute top-2 left-1/2 -translate-x-1/2 px-2 py-0.5 rounded-md bg-slate-950/90 border border-[#22D3EE]/60 text-[10px] font-mono font-bold text-[#22D3EE] shadow-md whitespace-nowrap pointer-events-none"
        >
          {interactionMode === 'resize-left' || interactionMode === 'resize-right'
            ? `Rộng: ${Math.round(styleConfig.maxWidthPercent)}%`
            : interactionMode === 'resize-fontsize'
              ? `Cỡ chữ: ${styleConfig.fontSizePercent.toFixed(1)}%`
              : coordBadgeText}
        </div>
      ) : null}
    </div>
  );
};
