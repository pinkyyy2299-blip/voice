import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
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
  onChangeStyle: (patch: Partial<SubtitleStyleConfig>) => void;
}

const SAMPLE_PREVIEW_CUE: Pick<HardsubCue, 'khmerText' | 'vietnameseText'> = {
  khmerText: 'សួស្តីអ្នកទាំងអស់គ្នា ថ្ងៃនេះមានប្រូម៉ូសិនពិសេសណាស់!',
  vietnameseText: 'Xin chào mọi người, hôm nay có khuyến mãi đặc biệt!',
};

export const SubtitlePreviewOverlay: React.FC<SubtitlePreviewOverlayProps> = ({
  stageRef,
  videoDimensions,
  cue,
  styleConfig,
  onChangeStyle,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });
  const [renderBox, setRenderBox] = useState<SubtitleRenderBox | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [isHovered, setIsHovered] = useState(false);
  const [isSnappedToCenter, setIsSnappedToCenter] = useState(
    Math.abs(styleConfig.posX - 0.5) < 0.005
  );
  const [fontTick, setFontTick] = useState(0);

  const dragOriginRef = useRef<{
    pointerId: number;
    startClientX: number;
    startClientY: number;
    startPosX: number;
    startPosY: number;
  } | null>(null);

  const displayCue = useMemo(() => {
    if (cue && (cue.khmerText.trim() || cue.vietnameseText.trim())) {
      return cue;
    }
    return SAMPLE_PREVIEW_CUE;
  }, [cue]);

  // Measure the video stage container responsively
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

  const videoRect = useMemo(
    () =>
      computeContainedVideoRect(
        stageSize.width,
        stageSize.height,
        videoDimensions?.width || stageSize.width || 16,
        videoDimensions?.height || stageSize.height || 9
      ),
    [stageSize.width, stageSize.height, videoDimensions?.width, videoDimensions?.height]
  );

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

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (videoRect.width < 10 || videoRect.height < 10) return;
    e.preventDefault();
    e.stopPropagation();

    dragOriginRef.current = {
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startPosX: styleConfig.posX,
      startPosY: styleConfig.posY,
    };
    setIsDragging(true);
    setIsSnappedToCenter(Math.abs(styleConfig.posX - 0.5) < 0.005);

    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic events in automated tests without real pointer capture
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const origin = dragOriginRef.current;
    if (!origin || origin.pointerId !== e.pointerId) return;
    e.preventDefault();
    e.stopPropagation();

    const dx = (e.clientX - origin.startClientX) / Math.max(1, videoRect.width);
    const dy = (e.clientY - origin.startClientY) / Math.max(1, videoRect.height);

    const rawX = origin.startPosX + dx;
    const rawY = origin.startPosY + dy;

    const snappedX = snapSubtitlePosX(rawX);
    const clamped = clampSubtitlePosition(snappedX.posX, rawY);

    setIsSnappedToCenter(snappedX.isSnappedToCenter);
    onChangeStyle({
      posX: Number(clamped.posX.toFixed(4)),
      posY: Number(clamped.posY.toFixed(4)),
    });
  };

  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const origin = dragOriginRef.current;
    if (!origin || origin.pointerId !== e.pointerId) return;
    e.stopPropagation();
    dragOriginRef.current = null;
    setIsDragging(false);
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

  const showSafeZoneOverlay = isDragging || styleConfig.showSafeZone;
  const centeredLabel =
    Math.abs(styleConfig.posX - 0.5) < 0.005
      ? 'Giữa'
      : `X: ${Math.round(styleConfig.posX * 100)}%`;
  const coordBadgeText = `Y: ${Math.round(styleConfig.posY * 100)}% · ${centeredLabel}`;

  return (
    <div
      data-testid="hardsub-preview-overlay"
      className="absolute pointer-events-none select-none z-10 overflow-hidden"
      style={{
        left: `${videoRect.left}px`,
        top: `${videoRect.top}px`,
        width: `${videoRect.width}px`,
        height: `${videoRect.height}px`,
      }}
    >
      {/* TikTok / Reels Safe Zone Guides (Preview ONLY - NEVER exported) */}
      {showSafeZoneOverlay ? (
        <div
          data-testid="hardsub-safe-zone-overlay"
          aria-hidden="true"
          className="absolute inset-0 pointer-events-none"
        >
          {/* Bottom 20% caption/UI zone */}
          <div className="absolute left-0 right-0 bottom-0 h-[20%] bg-rose-500/15 border-t border-dashed border-rose-400/70 flex items-end justify-start px-2 pb-1">
            <span className="text-[9px] font-bold tracking-wide text-rose-200/90 bg-slate-950/70 px-1.5 py-0.5 rounded">
              Vùng UI dưới (20%)
            </span>
          </div>
          {/* Right 15% like/comment/share icons zone */}
          <div className="absolute top-[15%] right-0 bottom-[20%] w-[15%] bg-rose-500/15 border-l border-dashed border-rose-400/70 flex items-center justify-center">
            <span className="text-[8px] font-bold text-rose-200/85 bg-slate-950/65 px-1 py-0.5 rounded -rotate-90 whitespace-nowrap">
              UI 15%
            </span>
          </div>
        </div>
      ) : null}

      {/* Smart Center Snap Guide Line (#22D3EE) */}
      {isDragging && isSnappedToCenter ? (
        <div
          data-testid="hardsub-center-snap-guide"
          aria-hidden="true"
          className="absolute top-0 bottom-0 left-1/2 -translate-x-1/2 border-l border-dashed border-[#22D3EE] shadow-[0_0_8px_rgba(34,211,238,0.8)] pointer-events-none"
        />
      ) : null}

      {/* WYSIWYG Canvas matching exported hardsub 1:1 */}
      <canvas
        ref={canvasRef}
        data-testid="hardsub-preview-canvas"
        className="w-full h-full block pointer-events-none"
      />

      {/* Interactive Drag Handle positioned directly over the rendered subtitle box */}
      {renderBox ? (
        <div
          data-testid="hardsub-drag-handle"
          role="slider"
          aria-label="Kéo thả để thay đổi vị trí phụ đề Khmer"
          aria-valuetext={coordBadgeText}
          tabIndex={0}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onPointerEnter={() => setIsHovered(true)}
          onPointerLeave={() => setIsHovered(false)}
          onClick={(e) => e.stopPropagation()}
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
          className={`absolute pointer-events-auto touch-none rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#22D3EE] ${
            isDragging
              ? 'cursor-grabbing border border-dashed border-[#22D3EE] bg-cyan-400/10 shadow-[0_0_14px_rgba(34,211,238,0.28)]'
              : isHovered
                ? 'cursor-grab border border-dashed border-[#22D3EE]/80 bg-cyan-400/5'
                : 'cursor-grab border border-transparent hover:border-[#22D3EE]/70'
          }`}
          style={{
            left: `${Math.max(0, renderBox.x - 4)}px`,
            top: `${Math.max(0, renderBox.y - 4)}px`,
            width: `${Math.min(videoRect.width, renderBox.width + 8)}px`,
            height: `${Math.min(videoRect.height, renderBox.height + 8)}px`,
          }}
        />
      ) : null}

      {/* Compact Coordinate Indicator while dragging or hovering */}
      {isDragging || isHovered ? (
        <div
          data-testid="hardsub-coord-badge"
          className="absolute top-2 left-1/2 -translate-x-1/2 px-2 py-0.5 rounded-md bg-slate-950/90 border border-[#22D3EE]/60 text-[10px] font-mono font-bold text-[#22D3EE] shadow-md whitespace-nowrap pointer-events-none"
        >
          {coordBadgeText}
        </div>
      ) : null}
    </div>
  );
};
