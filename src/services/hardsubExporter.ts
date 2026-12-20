import { ArrayBufferTarget, Muxer } from 'mp4-muxer';
import type { ExportAspectRatio, VideoFitMode } from '../types';
import {
  getSingleThreadedFfmpeg,
  muxVideoWithDubbedAudio,
  resetCachedFfmpegInstance,
  type MuxVideoResult,
} from '../audio/videoMuxer';
import {
  buildFfmpegAspectVideoFilter,
  clampOriginalVolumeRatio,
  clampTargetFps,
  inferVideoInputExtension,
  resolveAspectExportDimensions,
} from '../audio/ffmpegCommandBuilder';
import {
  DEFAULT_SUBTITLE_STYLE_CONFIG,
  canCacheSubtitleCueLayer,
  drawSubtitleOnCanvas,
  ensureKhmerFontsReady,
  findActiveHardsubCue,
  resolveSubtitleStyleForSegment,
  type HardsubCue,
  type KhmerSubtitleFontFamily,
  type SubtitleStyleConfig,
} from '../utils/khmerSubtitleRenderer';
import { parseMp4VideoTrack, type ParsedMp4VideoTrack } from './mp4VideoDemuxer';

export interface HardsubExportOptions {
  videoUrl: string;
  videoFile?: File | null;
  videoFileName?: string;
  videoDurationSec?: number;
  audioBlob: Blob;
  originalVolume?: number;
  dubbedVolume?: number;
  cues: HardsubCue[];
  subtitleStyle: SubtitleStyleConfig;
  exportAspectRatio?: ExportAspectRatio;
  videoFitMode?: VideoFitMode;
  targetFps?: number;
  signal?: AbortSignal;
  onProgress?: (percent: number, label: string) => void;
  onFallbackMode?: (reason: string) => void;
}

export interface WebCodecsGpuExportOptions {
  videoUrl: string;
  videoFile?: File | null;
  videoFileName?: string;
  videoDurationSec?: number;
  audioBlob: Blob;
  originalVolume?: number;
  dubbedVolume?: number;
  cues?: HardsubCue[];
  subtitleStyle?: SubtitleStyleConfig;
  exportAspectRatio?: ExportAspectRatio;
  videoFitMode?: VideoFitMode;
  targetFps?: number;
  signal?: AbortSignal;
  onProgress?: (percent: number, label: string) => void;
}

export interface SafeDimensions {
  width: number;
  height: number;
}

/**
 * Safely scales video dimensions to max 1080p (short edge <= maxShortEdge, long edge <= maxLongEdge)
 * while preserving aspect ratio and guaranteeing even dimensions required by H.264 YUV420p.
 */
export function computeSafeHardsubDimensions(
  srcWidth: number,
  srcHeight: number,
  maxShortEdge = 1080,
  maxLongEdge = 1920
): SafeDimensions {
  const rawW = Number.isFinite(srcWidth) && srcWidth >= 2 ? Math.round(srcWidth) : 1280;
  const rawH = Number.isFinite(srcHeight) && srcHeight >= 2 ? Math.round(srcHeight) : 720;

  const isPortrait = rawH > rawW;
  const shortEdge = isPortrait ? rawW : rawH;
  const longEdge = isPortrait ? rawH : rawW;

  const scaleShort = shortEdge > maxShortEdge ? maxShortEdge / shortEdge : 1;
  const scaleLong = longEdge > maxLongEdge ? maxLongEdge / longEdge : 1;
  const scale = Math.min(1, scaleShort, scaleLong);

  const toEven = (v: number): number => Math.max(2, Math.floor(v / 2) * 2);
  return {
    width: toEven(Math.round(rawW * scale)),
    height: toEven(Math.round(rawH * scale)),
  };
}

/**
 * Computes the target export canvas/video dimensions for a chosen aspect ratio:
 * - '9:16': 1080×1920 (if source long edge >= 1080) or 720×1280
 * - '16:9': 1920×1080 or 1280×720
 * - '1:1':  1080×1080 or 720×720
 * - 'original': delegates to `computeSafeHardsubDimensions(srcWidth, srcHeight)`
 */
export function computeTargetExportDimensions(
  srcWidth: number,
  srcHeight: number,
  aspectRatio: ExportAspectRatio = '9:16',
  maxCap720p = false
): SafeDimensions {
  if (aspectRatio === 'original') {
    return maxCap720p
      ? computeSafeHardsubDimensions(srcWidth, srcHeight, 720, 1280)
      : computeSafeHardsubDimensions(srcWidth, srcHeight);
  }
  return resolveAspectExportDimensions(srcWidth, srcHeight, aspectRatio, maxCap720p);
}

/**
 * Draws a source video frame onto the target canvas sized to `targetW × targetH`,
 * applying either blurred full-frame padding (`blur_pad`) or center-crop fill (`crop_fill`).
 */
export function drawVideoFrameWithAspectFit(
  ctx: CanvasRenderingContext2D,
  video: CanvasImageSource,
  srcWidth: number,
  srcHeight: number,
  targetWidth: number,
  targetHeight: number,
  fitMode: VideoFitMode = 'blur_pad',
  bgBlurScratchCanvas?: HTMLCanvasElement | null
): void {
  const sw = Math.max(2, srcWidth);
  const sh = Math.max(2, srcHeight);
  const srcRatio = sw / sh;
  const targetRatio = targetWidth / targetHeight;

  if (Math.abs(srcRatio - targetRatio) / targetRatio <= 0.01) {
    ctx.drawImage(video, 0, 0, targetWidth, targetHeight);
    return;
  }

  if (fitMode === 'crop_fill') {
    const scaleCover = Math.max(targetWidth / sw, targetHeight / sh);
    const cropW = targetWidth / scaleCover;
    const cropH = targetHeight / scaleCover;
    const sx = Math.max(0, (sw - cropW) / 2);
    const sy = Math.max(0, (sh - cropH) / 2);
    ctx.drawImage(video, sx, sy, cropW, cropH, 0, 0, targetWidth, targetHeight);
    return;
  }

  // blur_pad: 1/8 downsampled blur (30–50x faster than full-frame blur(24px)) + dark scrim + sharp centered video
  let drewDownsampledBlur = false;
  if (bgBlurScratchCanvas) {
    const smallW = Math.max(64, Math.round(targetWidth / 8));
    const smallH = Math.max(64, Math.round(targetHeight / 8));
    if (bgBlurScratchCanvas.width !== smallW || bgBlurScratchCanvas.height !== smallH) {
      bgBlurScratchCanvas.width = smallW;
      bgBlurScratchCanvas.height = smallH;
    }
    const bctx =
      bgBlurScratchCanvas.getContext('2d', { alpha: false }) ??
      bgBlurScratchCanvas.getContext('2d');
    if (bctx) {
      const scaleCoverSmall = Math.max(smallW / sw, smallH / sh) * 1.06;
      const smallBgW = sw * scaleCoverSmall;
      const smallBgH = sh * scaleCoverSmall;
      const smallBgX = (smallW - smallBgW) / 2;
      const smallBgY = (smallH - smallBgH) / 2;

      bctx.save();
      try {
        bctx.filter = 'blur(3px)';
      } catch {
        // Ignore if browser canvas lacks CSS filter support
      }
      bctx.drawImage(video, smallBgX, smallBgY, smallBgW, smallBgH);
      bctx.restore();

      ctx.save();
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(bgBlurScratchCanvas, 0, 0, smallW, smallH, 0, 0, targetWidth, targetHeight);
      ctx.restore();
      drewDownsampledBlur = true;
    }
  }

  if (!drewDownsampledBlur) {
    const scaleCover = Math.max(targetWidth / sw, targetHeight / sh) * 1.06;
    const bgW = sw * scaleCover;
    const bgH = sh * scaleCover;
    const bgX = (targetWidth - bgW) / 2;
    const bgY = (targetHeight - bgH) / 2;

    ctx.save();
    try {
      ctx.filter = 'blur(24px)';
    } catch {
      // Ignore if browser canvas lacks CSS filter support
    }
    ctx.drawImage(video, bgX, bgY, bgW, bgH);
    ctx.restore();
  }

  ctx.fillStyle = 'rgba(0, 0, 0, 0.35)';
  ctx.fillRect(0, 0, targetWidth, targetHeight);

  const scaleContain = Math.min(targetWidth / sw, targetHeight / sh);
  const fgW = sw * scaleContain;
  const fgH = sh * scaleContain;
  const fgX = (targetWidth - fgW) / 2;
  const fgY = (targetHeight - fgH) / 2;
  ctx.drawImage(video, fgX, fgY, fgW, fgH);
}

/**
 * Selects a balanced H.264 bitrate (bps) based on resolution, frame rate, and optional source file bitrate
 * so exported MP4s stay compact (~1.1–1.4x source size, ~3.0 Mbps at 1080p@30fps) while preserving crisp text.
 */
export function pickHardsubEncoderBitrate(
  width: number,
  height: number,
  fps: number,
  options?: { sourceSizeBytes?: number; durationSec?: number }
): number {
  const pixels = Math.max(1, width * height);
  const safeFps = Math.max(15, Math.min(60, fps));
  const raw = Math.round(pixels * safeFps * 0.048);
  const baseBitrate = Math.max(1_200_000, Math.min(4_500_000, raw));

  if (
    options &&
    typeof options.sourceSizeBytes === 'number' &&
    Number.isFinite(options.sourceSizeBytes) &&
    options.sourceSizeBytes > 0 &&
    typeof options.durationSec === 'number' &&
    Number.isFinite(options.durationSec) &&
    options.durationSec > 0
  ) {
    const sourceBps = (options.sourceSizeBytes * 8) / options.durationSec;
    const capped = Math.min(baseBitrate, Math.max(1_600_000, Math.round(sourceBps * 1.35)));
    return Math.max(1_200_000, Math.min(4_500_000, capped));
  }

  return baseBitrate;
}

export function isWebCodecsHardsubSupported(): boolean {
  return (
    typeof VideoEncoder !== 'undefined' &&
    typeof VideoFrame !== 'undefined' &&
    typeof EncodedVideoChunk !== 'undefined'
  );
}

/**
 * Pure gate deciding whether Hardsub can run in ultra-fast 1-Pass WebCodecs mode
 * (VideoEncoder H.264 + AudioEncoder AAC -> mp4-muxer, zero FFmpeg.wasm overhead).
 * Requires browser AAC AudioEncoder support and originalVolume <= 0.001 (mixed/dubbed
 * WAV already contains all desired audio).
 */
export function canUseOnePassWebCodecsMux(params: {
  hasAudioEncoder: boolean;
  audioConfigSupported: boolean;
  originalVolume: number;
}): boolean {
  return (
    Boolean(params.hasAudioEncoder) &&
    Boolean(params.audioConfigSupported) &&
    clampOriginalVolumeRatio(params.originalVolume) <= 0.001
  );
}

/**
 * Resolves the effective SubtitleStyleConfig for each cue by merging global subtitleStyle
 * with any optional per-segment `styleOverride`.
 */
export function resolveHardsubExportCueStyles(
  cues: readonly HardsubCue[],
  globalStyle: SubtitleStyleConfig
): Array<{ cue: HardsubCue; style: SubtitleStyleConfig }> {
  return cues.map((cue) => ({
    cue,
    style: resolveSubtitleStyleForSegment(globalStyle, cue.styleOverride),
  }));
}

/**
 * Returns true if either the global style or any cue's per-segment override uses `blur_bar`,
 * so WebCodecs allocates the frosted-glass scratch canvas whenever needed.
 */
export function doesExportNeedBlurScratchCanvas(
  cues: readonly HardsubCue[],
  globalStyle: SubtitleStyleConfig
): boolean {
  if (globalStyle.preset === 'blur_bar') return true;
  return cues.some(
    (cue) => resolveSubtitleStyleForSegment(globalStyle, cue.styleOverride).preset === 'blur_bar'
  );
}

/**
 * Collects all unique Khmer font families referenced by the global subtitle style
 * and any per-segment overrides so they are preloaded before rendering frames.
 */
export function collectHardsubExportFonts(
  cues: readonly HardsubCue[],
  globalStyle: SubtitleStyleConfig
): KhmerSubtitleFontFamily[] {
  const fonts = new Set<KhmerSubtitleFontFamily>([globalStyle.fontFamily]);
  for (const cue of cues) {
    const resolved = resolveSubtitleStyleForSegment(globalStyle, cue.styleOverride);
    fonts.add(resolved.fontFamily);
  }
  return Array.from(fonts);
}

export interface HardsubFramePlan {
  fps: number;
  totalFrames: number;
  frameDurationUs: number;
  videoDurationSec: number;
}

/**
 * Pure deterministic frame timing plan for WebCodecs Hardsub export.
 * Uses `Math.round(durationSec * fps)` frames with exact integer microsecond timestamps.
 */
export function computeHardsubFramePlan(durationSec: number, fps: number): HardsubFramePlan {
  const safeFps = clampTargetFps(fps);
  const safeDuration = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 1 / safeFps;
  const totalFrames = Math.max(1, Math.round(safeDuration * safeFps));
  const frameDurationUs = Math.round(1_000_000 / safeFps);
  return {
    fps: safeFps,
    totalFrames,
    frameDurationUs,
    videoDurationSec: totalFrames / safeFps,
  };
}

export function computeHardsubFrameTimestampUs(frameIdx: number, fps: number): number {
  const safeFps = clampTargetFps(fps);
  return Math.round((Math.max(0, frameIdx) * 1_000_000) / safeFps);
}

/**
 * Extends encoded video duration up to `maxTailExtensionSec` (default 3.0s) when 1-Pass dubbed audio
 * is longer than the source video, preventing the final Khmer sentence from being cut off mid-word.
 */
export function computeEffectiveHardsubDurationSec(
  videoDurationSec: number,
  audioDurationSec?: number | null,
  maxTailExtensionSec = 3.0
): number {
  const safeVideoDur =
    Number.isFinite(videoDurationSec) && videoDurationSec > 0 ? videoDurationSec : 5;
  if (
    typeof audioDurationSec === 'number' &&
    Number.isFinite(audioDurationSec) &&
    audioDurationSec > safeVideoDur
  ) {
    return Math.min(safeVideoDur + Math.max(0, maxTailExtensionSec), audioDurationSec);
  }
  return safeVideoDur;
}

export const FFMPEG_OVERLAY_MAX_CUES_PER_PASS = 60;
export const FFMPEG_OVERLAY_MAX_TOTAL_CUES = 120;

export interface FfmpegOverlayBatchPlan<T> {
  batches: T[][];
  includedCount: number;
  truncatedCount: number;
}

/**
 * Splits FFmpeg PNG subtitle cues into bounded batches (60 overlays/pass, up to 2 passes / 120 cues)
 * so long scripts beyond 60 cues are rendered across 2 passes instead of silently dropped.
 */
export function planFfmpegSubtitleOverlayBatches<T>(
  cues: readonly T[],
  maxPerPass = FFMPEG_OVERLAY_MAX_CUES_PER_PASS,
  maxTotalCues = FFMPEG_OVERLAY_MAX_TOTAL_CUES
): FfmpegOverlayBatchPlan<T> {
  const safePerPass = Math.max(1, Math.floor(maxPerPass));
  const safeMaxTotal = Math.max(safePerPass, Math.floor(maxTotalCues));
  const capped = cues.slice(0, safeMaxTotal);
  const batches: T[][] = [];
  for (let i = 0; i < capped.length; i += safePerPass) {
    batches.push(capped.slice(i, i + safePerPass));
  }
  return {
    batches,
    includedCount: capped.length,
    truncatedCount: Math.max(0, cues.length - capped.length),
  };
}

export interface HardsubAudioTimingPlan {
  sampleRate: number;
  targetSamples: number;
  targetDurationSec: number;
  audioDurationDeltaSec: number;
  trimmedSamples: number;
  paddedSamples: number;
}

/**
 * Computes exact PCM audio sample length to match WebCodecs video duration (`totalFrames / fps`),
 * ensuring audio/video duration delta stays strictly < 40ms (typically < 1ms).
 */
export function computeHardsubAudioTimingPlan(params: {
  audioLengthSamples: number;
  sampleRate: number;
  targetDurationSec: number;
}): HardsubAudioTimingPlan {
  const safeRate =
    Number.isFinite(params.sampleRate) && params.sampleRate > 0 ? Math.round(params.sampleRate) : 44100;
  const safeTargetDur =
    Number.isFinite(params.targetDurationSec) && params.targetDurationSec > 0
      ? params.targetDurationSec
      : Math.max(1024, params.audioLengthSamples) / safeRate;
  const targetSamples = Math.max(1, Math.round(safeTargetDur * safeRate));
  const inputLen = Math.max(0, Math.floor(params.audioLengthSamples));
  const trimmedSamples = Math.max(0, inputLen - targetSamples);
  const paddedSamples = Math.max(0, targetSamples - inputLen);
  const effectiveAudioDur = targetSamples / safeRate;
  return {
    sampleRate: safeRate,
    targetSamples,
    targetDurationSec: safeTargetDur,
    audioDurationDeltaSec: Math.abs(effectiveAudioDur - safeTargetDur),
    trimmedSamples,
    paddedSamples,
  };
}

export function computeHardsubAudioChunkTimestampUs(sampleOffset: number, sampleRate: number): number {
  const safeRate = Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 44100;
  return Math.round((Math.max(0, sampleOffset) / safeRate) * 1_000_000);
}

/**
 * Trims or zero-pads stereo planar Float32Arrays to exact `targetSamples` length so
 * WebCodecs 1-pass MP4 audio matches exact encoded video duration with zero tail drift.
 */
export function fitPlanarStereoToExactLength(
  left: Float32Array,
  right: Float32Array,
  targetSamples: number
): { left: Float32Array; right: Float32Array; length: number } {
  const safeTarget = Math.max(1, Math.floor(targetSamples));
  if (left.length === safeTarget && right.length === safeTarget) {
    return { left, right, length: safeTarget };
  }
  const outLeft = new Float32Array(safeTarget);
  const outRight = new Float32Array(safeTarget);
  const copyL = Math.min(left.length, safeTarget);
  const copyR = Math.min(right.length, safeTarget);
  outLeft.set(left.subarray(0, copyL), 0);
  outRight.set(right.subarray(0, copyR), 0);
  return { left: outLeft, right: outRight, length: safeTarget };
}

/**
 * Pure FFmpeg argument builder for transparent PNG subtitle overlay fallback.
 * Locks video to CFR (`-vsync cfr -r <targetFps>`) starting at `setpts=PTS-STARTPTS`
 * alongside `aresample=async=1:first_pts=0` for guaranteed A/V synchronization.
 */
export function buildFfmpegSubtitleOverlayArgs(params: {
  videoInputPath: string;
  audioInputPath: string;
  overlayFiles: Array<{ path: string; startSec: number; endSec: number }>;
  outputPath: string;
  width: number;
  height: number;
  originalVolume: number;
  dubbedVolume: number;
  hasOriginalAudio: boolean;
  exportAspectRatio?: ExportAspectRatio;
  videoFitMode?: VideoFitMode;
  targetFps?: number;
}): string[] {
  const {
    videoInputPath,
    audioInputPath,
    overlayFiles,
    outputPath,
    width,
    height,
    originalVolume,
    dubbedVolume,
    hasOriginalAudio,
    exportAspectRatio = 'original',
    videoFitMode = 'blur_pad',
    targetFps,
  } = params;

  const safeFpsStr = String(clampTargetFps(targetFps));
  const args: string[] = ['-fflags', '+genpts', '-i', videoInputPath, '-i', audioInputPath];
  for (const item of overlayFiles) {
    args.push('-i', item.path);
  }

  const baseVideoFilter =
    exportAspectRatio !== 'original'
      ? `[0:v]${buildFfmpegAspectVideoFilter(width, height, videoFitMode)},format=rgba[vbase]`
      : `[0:v]scale=${width}:${height}:flags=lanczos,setpts=PTS-STARTPTS,format=rgba[vbase]`;

  const filterParts: string[] = [baseVideoFilter];

  let prevLabel = 'vbase';
  for (let i = 0; i < overlayFiles.length; i += 1) {
    const inputIdx = i + 2;
    const nextLabel = i === overlayFiles.length - 1 ? 'vout_rgba' : `vov${i}`;
    const start = Math.max(0, overlayFiles[i].startSec).toFixed(3);
    const end = Math.max(overlayFiles[i].startSec + 0.05, overlayFiles[i].endSec).toFixed(3);
    filterParts.push(
      `[${prevLabel}][${inputIdx}:v]overlay=0:0:enable='between(t,${start},${end})'[${nextLabel}]`
    );
    prevLabel = nextLabel;
  }

  const finalVideoLabel = overlayFiles.length > 0 ? 'vout' : 'vbase_yuv';
  filterParts.push(`[${prevLabel}]format=yuv420p[${finalVideoLabel}]`);

  const clampedOrig = clampOriginalVolumeRatio(originalVolume);
  const safeDub = Number.isFinite(dubbedVolume) ? Math.max(0, Math.min(2, dubbedVolume)) : 1;
  const mixAudio = hasOriginalAudio && clampedOrig > 0.001;

  if (mixAudio) {
    filterParts.push(
      `[0:a:0]asetpts=PTS-STARTPTS,volume=${clampedOrig.toFixed(2)}[orig]`,
      `[1:a:0]asetpts=PTS-STARTPTS,volume=${safeDub.toFixed(2)}[dub]`,
      `[orig][dub]amix=inputs=2:duration=longest:dropout_transition=2:normalize=0,aresample=async=1:first_pts=0[aout]`
    );
  } else {
    filterParts.push(
      `[1:a:0]asetpts=PTS-STARTPTS,volume=${safeDub.toFixed(2)},aresample=async=1:first_pts=0[aout]`
    );
  }

  args.push(
    '-filter_complex',
    filterParts.join(';'),
    '-map',
    `[${finalVideoLabel}]`,
    '-map',
    '[aout]',
    '-vsync',
    'cfr',
    '-r',
    safeFpsStr,
    '-c:v',
    'libx264',
    '-preset',
    'superfast',
    '-crf',
    '25',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    '-ar',
    '44100',
    '-ac',
    '2',
    '-movflags',
    '+faststart',
    '-shortest',
    outputPath
  );

  return args;
}

let hardsubRunCounter = 0;

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException('Đã hủy quá trình xuất video phụ đề cứng.', 'AbortError');
  }
}

async function loadVideoElement(
  videoUrl: string,
  signal?: AbortSignal
): Promise<HTMLVideoElement> {
  checkAbort(signal);
  const video = document.createElement('video');
  video.src = videoUrl;
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.crossOrigin = 'anonymous';

  await new Promise<void>((resolve, reject) => {
    const onLoaded = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error('Không thể đọc siêu dữ liệu video gốc để gắn phụ đề cứng.'));
    };
    const onAbort = () => {
      cleanup();
      reject(new DOMException('Đã hủy quá trình xuất video phụ đề cứng.', 'AbortError'));
    };
    const cleanup = () => {
      video.removeEventListener('loadeddata', onLoaded);
      video.removeEventListener('error', onError);
      signal?.removeEventListener('abort', onAbort);
    };

    video.addEventListener('loadeddata', onLoaded, { once: true });
    video.addEventListener('error', onError, { once: true });
    signal?.addEventListener('abort', onAbort, { once: true });
    video.load();
  });

  return video;
}

type VideoWithRvfc = HTMLVideoElement & {
  requestVideoFrameCallback?: (cb: () => void) => number;
  cancelVideoFrameCallback?: (id: number) => void;
};

/**
 * Seeks `<video>` to `targetSec` and waits for BOTH `seeked` AND decoded frame readiness
 * (`requestVideoFrameCallback` raced safely with animation-frame paint fallback so paused
 * same-frame seeks never deadlock) before returning for `ctx.drawImage`.
 */
async function seekVideoToTime(
  video: HTMLVideoElement,
  targetSec: number,
  signal?: AbortSignal
): Promise<void> {
  checkAbort(signal);
  const clampedTarget = Math.max(0, targetSec);
  if (Math.abs(video.currentTime - clampedTarget) < 0.0005 && video.readyState >= 2) {
    return;
  }

  const rvfcVideo = video as VideoWithRvfc;
  const hasRvfc = typeof rvfcVideo.requestVideoFrameCallback === 'function';

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let seekedFired = false;
    let frameReady = false;
    let rvfcId: number | null = null;
    let postSeekTimer: number | null = null;

    const cleanup = () => {
      window.clearTimeout(hardTimer);
      if (postSeekTimer !== null) {
        window.clearTimeout(postSeekTimer);
        postSeekTimer = null;
      }
      video.removeEventListener('seeked', onSeeked);
      signal?.removeEventListener('abort', onAbort);
      if (rvfcId !== null && typeof rvfcVideo.cancelVideoFrameCallback === 'function') {
        try {
          rvfcVideo.cancelVideoFrameCallback(rvfcId);
        } catch {
          // ignore
        }
        rvfcId = null;
      }
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    const finishOnMicrotask = () => {
      if (settled) return;
      Promise.resolve().then(() => {
        finish();
      });
    };

    const onFramePresented = () => {
      rvfcId = null;
      frameReady = true;
      if (seekedFired) {
        finish();
      }
    };

    const onSeeked = () => {
      seekedFired = true;
      if (!hasRvfc || frameReady || video.readyState >= 2) {
        finishOnMicrotask();
        return;
      }
      // Waiting for rvfc after seeked: bound fallback wait to 10ms then finish() immediately (no rAF)
      postSeekTimer = window.setTimeout(() => {
        finish();
      }, 10);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new DOMException('Đã hủy quá trình xuất video phụ đề cứng.', 'AbortError'));
    };

    const hardTimer = window.setTimeout(finish, 1500);

    if (hasRvfc) {
      try {
        rvfcId = rvfcVideo.requestVideoFrameCallback!(onFramePresented);
      } catch {
        rvfcId = null;
      }
    }

    video.addEventListener('seeked', onSeeked, { once: true });
    signal?.addEventListener('abort', onAbort, { once: true });
    video.currentTime = clampedTarget;
  });
}

async function resolveSupportedH264EncoderConfig(
  width: number,
  height: number,
  fps: number,
  options?: { sourceSizeBytes?: number; durationSec?: number }
): Promise<VideoEncoderConfig | null> {
  if (!isWebCodecsHardsubSupported()) return null;

  const bitrate = pickHardsubEncoderBitrate(width, height, fps, options);
  const codecs = ['avc1.640028', 'avc1.4d0028', 'avc1.42001f'];
  const accelModes: HardwareAcceleration[] = ['prefer-hardware', 'no-preference'];

  for (const hardwareAcceleration of accelModes) {
    for (const codec of codecs) {
      const baseCandidate: VideoEncoderConfig = {
        codec,
        width,
        height,
        bitrate,
        framerate: fps,
        hardwareAcceleration,
        avc: { format: 'avc' },
      };
      const variants: VideoEncoderConfig[] = [
        { ...baseCandidate, bitrateMode: 'variable' },
        baseCandidate,
      ];
      for (const candidate of variants) {
        try {
          const support = await VideoEncoder.isConfigSupported(candidate);
          if (support.supported && support.config) {
            return support.config;
          }
        } catch {
          // Try next variant / codec / acceleration mode
        }
      }
    }
  }
  return null;
}

async function resolveSupportedVideoDecoderConfig(
  track: ParsedMp4VideoTrack
): Promise<VideoDecoderConfig | null> {
  if (typeof VideoDecoder === 'undefined' || typeof EncodedVideoChunk === 'undefined') {
    return null;
  }
  const accelModes: HardwareAcceleration[] = ['prefer-hardware', 'no-preference'];
  for (const hardwareAcceleration of accelModes) {
    const candidate: VideoDecoderConfig = {
      codec: track.codec,
      description: track.description,
      hardwareAcceleration,
    };
    try {
      const support = await VideoDecoder.isConfigSupported(candidate);
      if (support.supported && support.config) {
        return support.config;
      }
    } catch {
      // Try next acceleration mode
    }
  }
  return null;
}

async function resolveSupportedAacAudioEncoderConfig(): Promise<AudioEncoderConfig | null> {
  if (typeof AudioEncoder === 'undefined' || typeof AudioData === 'undefined') {
    return null;
  }
  const sampleRates = [44100, 48000] as const;
  for (const sampleRate of sampleRates) {
    const candidate: AudioEncoderConfig = {
      codec: 'mp4a.40.2',
      sampleRate,
      numberOfChannels: 2,
      bitrate: 128_000,
    };
    try {
      const support = await AudioEncoder.isConfigSupported(candidate);
      if (support.supported && support.config) {
        return {
          ...support.config,
          sampleRate: support.config.sampleRate || sampleRate,
          numberOfChannels: support.config.numberOfChannels || 2,
        };
      }
    } catch {
      // Try next sample rate
    }
  }
  return null;
}

async function decodeAudioBlobToStereoPlanar(
  audioBlob: Blob,
  dubbedVolume: number,
  targetSampleRate = 44100,
  signal?: AbortSignal
): Promise<{ left: Float32Array; right: Float32Array; sampleRate: number; length: number }> {
  checkAbort(signal);
  const AudioCtxCtor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtxCtor) {
    throw new Error('WEB_AUDIO_UNAVAILABLE');
  }

  const rawBytes = await audioBlob.arrayBuffer();
  checkAbort(signal);

  const decodeCtx = new AudioCtxCtor();
  let decoded: AudioBuffer;
  try {
    decoded = await decodeCtx.decodeAudioData(rawBytes.slice(0));
  } finally {
    await decodeCtx.close().catch(() => undefined);
  }

  checkAbort(signal);
  const safeTargetSampleRate =
    Number.isFinite(targetSampleRate) && targetSampleRate > 0
      ? Math.round(targetSampleRate)
      : 44100;
  const totalSamples = Math.max(1024, Math.round(decoded.duration * safeTargetSampleRate));
  const safeDub = Number.isFinite(dubbedVolume) ? Math.max(0, Math.min(2, dubbedVolume)) : 1;

  if (
    decoded.sampleRate === safeTargetSampleRate &&
    decoded.numberOfChannels >= 1 &&
    Math.abs(safeDub - 1) < 0.001
  ) {
    const leftSrc = decoded.getChannelData(0);
    const rightSrc = decoded.numberOfChannels > 1 ? decoded.getChannelData(1) : leftSrc;
    return {
      left: new Float32Array(leftSrc),
      right: new Float32Array(rightSrc),
      sampleRate: safeTargetSampleRate,
      length: leftSrc.length,
    };
  }

  const offlineCtx = new OfflineAudioContext(2, totalSamples, safeTargetSampleRate);
  const src = offlineCtx.createBufferSource();
  src.buffer = decoded;
  const gain = offlineCtx.createGain();
  gain.gain.value = safeDub;
  src.connect(gain);
  gain.connect(offlineCtx.destination);
  src.start(0);

  const rendered = await offlineCtx.startRendering();
  checkAbort(signal);

  const left = new Float32Array(rendered.getChannelData(0));
  const right = new Float32Array(
    rendered.numberOfChannels > 1 ? rendered.getChannelData(1) : rendered.getChannelData(0)
  );
  // Soft-clamp to [-1, 1] when dubbedVolume > 1
  if (safeDub > 1) {
    for (let i = 0; i < left.length; i += 1) {
      if (left[i] > 1) left[i] = 1;
      else if (left[i] < -1) left[i] = -1;
      if (right[i] > 1) right[i] = 1;
      else if (right[i] < -1) right[i] = -1;
    }
  }
  return {
    left,
    right,
    sampleRate: safeTargetSampleRate,
    length: left.length,
  };
}

async function waitForEncoderBackpressure(
  encoder: VideoEncoder,
  signal?: AbortSignal
): Promise<void> {
  while (encoder.encodeQueueSize > 10) {
    checkAbort(signal);
    await new Promise<void>((resolve) => window.setTimeout(resolve, 10));
  }
}

async function waitForAudioEncoderBackpressure(
  encoder: AudioEncoder,
  signal?: AbortSignal
): Promise<void> {
  while (encoder.encodeQueueSize > 24) {
    checkAbort(signal);
    await new Promise<void>((resolve) => window.setTimeout(resolve, 8));
  }
}

async function muxHardsubVideoWithAudioAndOriginal(params: {
  hardsubVideoBlob: Blob;
  originalVideoFile?: File | null;
  originalVideoUrl: string;
  originalVideoFileName?: string;
  audioBlob: Blob;
  originalVolume: number;
  dubbedVolume: number;
  durationSec: number;
  width: number;
  height: number;
  signal?: AbortSignal;
  onProgress?: (percent: number, label: string) => void;
}): Promise<MuxVideoResult> {
  const {
    hardsubVideoBlob,
    originalVideoFile,
    originalVideoUrl,
    originalVideoFileName,
    audioBlob,
    originalVolume,
    dubbedVolume,
    durationSec,
    width,
    height,
    signal,
    onProgress,
  } = params;

  const clampedOrig = clampOriginalVolumeRatio(originalVolume);

  // Fast path: dubbed/mixed WAV already contains everything (originalVolume == 0) -> pure -c:v copy (<1s)
  if (clampedOrig <= 0.001) {
    const hardsubUrl = URL.createObjectURL(hardsubVideoBlob);
    try {
      const hardsubFile = new File([hardsubVideoBlob], 'hardsub_video.mp4', {
        type: 'video/mp4',
      });
      const muxed = await muxVideoWithDubbedAudio({
        videoUrl: hardsubUrl,
        videoFile: hardsubFile,
        videoFileName: 'hardsub_video.mp4',
        videoDurationSec: durationSec,
        audioBlob,
        originalVolume: 0,
        dubbedVolume,
        forceCfrSync: false,
        _disableWebCodecsGpuShortcut: true,
        signal,
        onProgress: (pct, label) => {
          const mapped = 85 + Math.round((pct / 100) * 15);
          onProgress?.(Math.min(100, mapped), label);
        },
      });
      return {
        ...muxed,
        width: muxed.width || width,
        height: muxed.height || height,
        durationSec: muxed.durationSec || durationSec,
      };
    } finally {
      URL.revokeObjectURL(hardsubUrl);
    }
  }

  // Blend path: keep hardsubbed video (-c:v copy) + mix original video's audio + dubbed audio
  const ffmpeg = await getSingleThreadedFfmpeg(signal, onProgress);
  const runId = ++hardsubRunCounter;
  const origExt = inferVideoInputExtension(
    originalVideoFileName || originalVideoFile?.name,
    originalVideoFile?.type
  );
  const hardsubPath = `hs_vid_${runId}.mp4`;
  const origPath = `hs_orig_${runId}.${origExt}`;
  const audioPath = `hs_dub_${runId}.wav`;
  const outputPath = `hs_out_${runId}.mp4`;

  const origBytes = originalVideoFile
    ? new Uint8Array(await originalVideoFile.arrayBuffer())
    : new Uint8Array(await (await fetch(originalVideoUrl, { signal })).arrayBuffer());
  const hardsubBytes = new Uint8Array(await hardsubVideoBlob.arrayBuffer());
  const audioBytes = new Uint8Array(await audioBlob.arrayBuffer());

  const safeDub = Number.isFinite(dubbedVolume) ? Math.max(0, Math.min(2, dubbedVolume)) : 1;

  try {
    onProgress?.(88, 'Đang ghép luồng phụ đề GPU với âm thanh lồng tiếng...');
    await ffmpeg.writeFile(hardsubPath, hardsubBytes);
    await ffmpeg.writeFile(origPath, origBytes);
    await ffmpeg.writeFile(audioPath, audioBytes);

    let exitCode = await ffmpeg.exec([
      '-fflags',
      '+genpts',
      '-i',
      hardsubPath,
      '-i',
      origPath,
      '-i',
      audioPath,
      '-filter_complex',
      `[1:a:0]asetpts=PTS-STARTPTS,volume=${clampedOrig.toFixed(2)}[orig];[2:a:0]asetpts=PTS-STARTPTS,volume=${safeDub.toFixed(2)}[dub];[orig][dub]amix=inputs=2:duration=longest:dropout_transition=2:normalize=0,aresample=async=1:first_pts=0[aout]`,
      '-map',
      '0:v:0',
      '-map',
      '[aout]',
      '-c:v',
      'copy',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-ar',
      '44100',
      '-ac',
      '2',
      '-movflags',
      '+faststart',
      '-shortest',
      outputPath,
    ]);

    if (exitCode !== 0) {
      // Original video likely had no audio track -> fallback cleanly to dubbed audio only
      exitCode = await ffmpeg.exec([
        '-fflags',
        '+genpts',
        '-i',
        hardsubPath,
        '-i',
        audioPath,
        '-map',
        '0:v:0',
        '-map',
        '1:a:0',
        '-c:v',
        'copy',
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-ar',
        '44100',
        '-ac',
        '2',
        '-af',
        'asetpts=PTS-STARTPTS,aresample=async=1:first_pts=0',
        '-movflags',
        '+faststart',
        '-shortest',
        outputPath,
      ]);
    }

    if (exitCode !== 0) {
      throw new Error(`FFmpeg không thể ghép âm thanh vào video phụ đề (mã lỗi ${exitCode}).`);
    }

    const rawOut = await ffmpeg.readFile(outputPath);
    const outBytes =
      rawOut instanceof Uint8Array
        ? new Uint8Array(rawOut)
        : new TextEncoder().encode(String(rawOut));
    const finalBlob = new Blob([outBytes], { type: 'video/mp4' });
    onProgress?.(100, 'Hoàn tất xuất video MP4 kèm phụ đề Khmer!');
    return {
      blob: finalBlob,
      mimeType: 'video/mp4',
      extension: 'mp4',
      engine: 'ffmpeg',
      muxMode: 'stream_copy',
      durationSec,
      width,
      height,
      sizeBytes: finalBlob.size,
    };
  } finally {
    await Promise.allSettled([
      ffmpeg.deleteFile(hardsubPath),
      ffmpeg.deleteFile(origPath),
      ffmpeg.deleteFile(audioPath),
      ffmpeg.deleteFile(outputPath),
    ]);
  }
}

interface SequentialDecoderAttempt {
  track: ParsedMp4VideoTrack;
  decoderConfig: VideoDecoderConfig;
  sourceBytes: Uint8Array;
}

interface CachedCueBitmapLayer {
  lineId: string;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  hasContent: boolean;
}

function drawActiveSubtitleCueWithCache(params: {
  ctx: CanvasRenderingContext2D;
  width: number;
  height: number;
  activeCue: HardsubCue;
  subtitleStyle: SubtitleStyleConfig;
  blurScratchCanvas: HTMLCanvasElement | null;
  cachedCueLayerRef: { current: CachedCueBitmapLayer | null };
}): void {
  const {
    ctx,
    width,
    height,
    activeCue,
    subtitleStyle,
    blurScratchCanvas,
    cachedCueLayerRef,
  } = params;
  const effectiveStyle = resolveSubtitleStyleForSegment(subtitleStyle, activeCue.styleOverride);

  if (canCacheSubtitleCueLayer(effectiveStyle)) {
    if (!cachedCueLayerRef.current) {
      const cueCanvas = document.createElement('canvas');
      cueCanvas.width = width;
      cueCanvas.height = height;
      const cueCtx = cueCanvas.getContext('2d');
      if (cueCtx) {
        cachedCueLayerRef.current = {
          lineId: '',
          canvas: cueCanvas,
          ctx: cueCtx,
          hasContent: false,
        };
      }
    }
    const cueCacheKey = activeCue.lineId || `cue_${activeCue.index}`;
    const cached = cachedCueLayerRef.current;
    if (cached) {
      if (cached.lineId !== cueCacheKey) {
        cached.ctx.clearRect(0, 0, width, height);
        const drawn = drawSubtitleOnCanvas(
          cached.ctx,
          width,
          height,
          { ...activeCue, styleOverride: undefined },
          effectiveStyle,
          { hasVideoBackground: false }
        );
        cached.lineId = cueCacheKey;
        cached.hasContent = Boolean(drawn);
      }
      if (cached.hasContent) {
        ctx.drawImage(cached.canvas, 0, 0);
      }
      return;
    }
  }

  drawSubtitleOnCanvas(
    ctx,
    width,
    height,
    { ...activeCue, styleOverride: undefined },
    effectiveStyle,
    {
      hasVideoBackground: true,
      blurScratchCanvas,
    }
  );
}

async function runWebCodecsExportAttempt(
  options: HardsubExportOptions,
  sequentialDecoder: SequentialDecoderAttempt | null,
  sourceSizeHintBytes?: number
): Promise<MuxVideoResult> {
  const {
    videoUrl,
    videoFile,
    videoFileName,
    videoDurationSec,
    audioBlob,
    originalVolume = 0,
    dubbedVolume = 1,
    cues,
    subtitleStyle,
    exportAspectRatio = '9:16',
    videoFitMode = 'blur_pad',
    targetFps,
    signal,
    onProgress,
  } = options;

  const hasSubtitles = Array.isArray(cues) && cues.length > 0;
  let video: HTMLVideoElement | null = null;
  let srcWidth: number;
  let srcHeight: number;
  let durationSec: number;

  if (sequentialDecoder) {
    srcWidth = sequentialDecoder.track.width;
    srcHeight = sequentialDecoder.track.height;
    durationSec = sequentialDecoder.track.durationSec;
  } else {
    video = await loadVideoElement(videoUrl, signal);
    srcWidth = video.videoWidth || 1280;
    srcHeight = video.videoHeight || 720;
    durationSec =
      Number.isFinite(video.duration) && video.duration > 0
        ? video.duration
        : videoDurationSec && videoDurationSec > 0
          ? videoDurationSec
          : 5;
  }

  const cleanupVideoElement = () => {
    if (!video) return;
    try {
      video.pause();
      video.removeAttribute('src');
      video.load();
    } catch {
      // Ignore cleanup error
    }
  };

  const { width, height } = computeTargetExportDimensions(
    srcWidth,
    srcHeight,
    exportAspectRatio
  );
  const fps =
    typeof targetFps === 'number' && Number.isFinite(targetFps) && targetFps > 0
      ? clampTargetFps(targetFps)
      : sequentialDecoder &&
          Number.isFinite(sequentialDecoder.track.avgFps) &&
          sequentialDecoder.track.avgFps > 0
        ? Math.max(24, Math.min(30, Math.round(sequentialDecoder.track.avgFps)))
        : durationSec > 180
          ? 25
          : 30;

  const sourceSizeBytes = videoFile?.size ?? sourceSizeHintBytes;
  const encoderConfig = await resolveSupportedH264EncoderConfig(width, height, fps, {
    sourceSizeBytes,
    durationSec,
  });

  if (!encoderConfig) {
    cleanupVideoElement();
    throw new Error('WEBCODECS_H264_UNSUPPORTED');
  }

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) {
    cleanupVideoElement();
    throw new Error('Không thể khởi tạo Canvas 2D để vẽ khung hình video.');
  }

  const aacConfig = await resolveSupportedAacAudioEncoderConfig();
  let useOnePass = canUseOnePassWebCodecsMux({
    hasAudioEncoder: typeof AudioEncoder !== 'undefined' && typeof AudioData !== 'undefined',
    audioConfigSupported: Boolean(aacConfig),
    originalVolume,
  });

  const aacSampleRate = aacConfig?.sampleRate || 44100;
  let decodedPlanarAudio: {
    left: Float32Array;
    right: Float32Array;
    sampleRate: number;
    length: number;
  } | null = null;

  if (useOnePass && aacConfig) {
    try {
      onProgress?.(
        4,
        `Đang giải mã âm thanh ${(aacSampleRate / 1000).toFixed(1)}kHz Stereo cho chế độ GPU 1-Pass...`
      );
      decodedPlanarAudio = await decodeAudioBlobToStereoPlanar(
        audioBlob,
        dubbedVolume,
        aacSampleRate,
        signal
      );
    } catch (audioDecodeErr) {
      if (audioDecodeErr instanceof DOMException && audioDecodeErr.name === 'AbortError') {
        cleanupVideoElement();
        throw audioDecodeErr;
      }
      // Gracefully fall back to 2-pass WebCodecs video + FFmpeg audio muxing
      useOnePass = false;
      decodedPlanarAudio = null;
    }
  }

  const target = new ArrayBufferTarget();
  const muxer = new Muxer({
    target,
    video: {
      codec: 'avc',
      width,
      height,
    },
    ...(useOnePass && decodedPlanarAudio
      ? {
          audio: {
            codec: 'aac' as const,
            numberOfChannels: 2,
            sampleRate: decodedPlanarAudio.sampleRate,
          },
        }
      : {}),
    fastStart: 'in-memory',
    firstTimestampBehavior: 'offset',
  });

  let encodeError: Error | null = null;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      muxer.addVideoChunk(chunk, meta);
    },
    error: (err) => {
      encodeError = err instanceof Error ? err : new Error(String(err));
    },
  });

  let audioEncoder: AudioEncoder | null = null;
  if (useOnePass && aacConfig && decodedPlanarAudio) {
    audioEncoder = new AudioEncoder({
      output: (chunk, meta) => {
        muxer.addAudioChunk(chunk, meta);
      },
      error: (err) => {
        if (!encodeError) {
          encodeError = err instanceof Error ? err : new Error(String(err));
        }
      },
    });
    audioEncoder.configure({
      ...aacConfig,
      sampleRate: decodedPlanarAudio.sampleRate,
      numberOfChannels: 2,
    });
  }

  encoder.configure(encoderConfig);

  // In 1-Pass mode, extend encoded duration up to +3.0s if dubbed Khmer audio extends past source video
  const audioDurSec =
    decodedPlanarAudio && decodedPlanarAudio.sampleRate > 0
      ? decodedPlanarAudio.length / decodedPlanarAudio.sampleRate
      : null;
  const effectiveDurationSec =
    useOnePass && decodedPlanarAudio
      ? computeEffectiveHardsubDurationSec(durationSec, audioDurSec, 3.0)
      : durationSec;

  const framePlan = computeHardsubFramePlan(effectiveDurationSec, fps);
  const { totalFrames, frameDurationUs, videoDurationSec: exactVideoDurationSec } = framePlan;
  const blurScratchCanvas =
    hasSubtitles && doesExportNeedBlurScratchCanvas(cues, subtitleStyle)
      ? document.createElement('canvas')
      : null;
  const bgBlurScratchCanvas =
    videoFitMode === 'blur_pad' ? document.createElement('canvas') : null;
  const cachedCueLayerRef: { current: CachedCueBitmapLayer | null } = { current: null };

  const reportFrameProgress = (frameIdx: number) => {
    if (frameIdx % 4 === 0 || frameIdx === totalFrames - 1) {
      const pct = 6 + Math.round(((frameIdx + 1) / totalFrames) * (audioEncoder ? 76 : 78));
      const modeTag = sequentialDecoder ? 'GPU Siêu tốc' : 'GPU';
      onProgress?.(
        Math.min(audioEncoder ? 82 : 84, pct),
        audioEncoder
          ? hasSubtitles
            ? `Đang ghi phụ đề ${modeTag} 1-Pass (${frameIdx + 1}/${totalFrames} khung hình)...`
            : `Đang xuất video ${modeTag} 1-Pass (${frameIdx + 1}/${totalFrames} khung hình)...`
          : hasSubtitles
            ? `Đang ghi phụ đề ${modeTag} (${frameIdx + 1}/${totalFrames} khung hình)...`
            : `Đang xuất video ${modeTag} (${frameIdx + 1}/${totalFrames} khung hình)...`
      );
    }
  };

  try {
    onProgress?.(
      6,
      audioEncoder
        ? hasSubtitles
          ? `Đang ghi phụ đề GPU 1-Pass (${width}×${height} @ ${fps}fps)...`
          : `Đang xuất video GPU 1-Pass (${width}×${height} @ ${fps}fps)...`
        : hasSubtitles
          ? `Đang ghi phụ đề Khmer GPU (${width}×${height} @ ${fps}fps)...`
          : `Đang xuất video GPU (${width}×${height} @ ${fps}fps)...`
    );

    if (sequentialDecoder) {
      // Ultra-fast 1-pass sequential WebCodecs VideoDecoder loop (0 <video> seeks, native VFR->CFR sync)
      const { track, decoderConfig, sourceBytes } = sequentialDecoder;
      const decodedQueue: VideoFrame[] = [];
      let decodeError: Error | null = null;
      let decoderFinished = false;
      let queueWakeResolvers: Array<() => void> = [];

      const notifyQueueSignal = () => {
        if (queueWakeResolvers.length === 0) return;
        const pending = queueWakeResolvers;
        queueWakeResolvers = [];
        for (const fn of pending) {
          fn();
        }
      };

      const waitForQueueSignal = (timeoutMs = 20): Promise<void> =>
        new Promise<void>((resolve) => {
          let done = false;
          const finishWait = () => {
            if (done) return;
            done = true;
            window.clearTimeout(timer);
            resolve();
          };
          const timer = window.setTimeout(finishWait, timeoutMs);
          queueWakeResolvers.push(finishWait);
        });

      const decoder = new VideoDecoder({
        output: (frame) => {
          decodedQueue.push(frame);
          notifyQueueSignal();
        },
        error: (err) => {
          decodeError = err instanceof Error ? err : new Error(String(err));
          decoderFinished = true;
          notifyQueueSignal();
        },
      });
      decoder.ondequeue = () => {
        notifyQueueSignal();
      };
      decoder.configure(decoderConfig);

      let currentFrame: VideoFrame | null = null;
      let nextFrame: VideoFrame | null = null;

      const abortedOrFailed = () =>
        Boolean(signal?.aborted) || Boolean(decodeError) || Boolean(encodeError);

      const feedSamples = async () => {
        try {
          const samples = track.samples;
          const firstKeyIdx = samples.findIndex((s) => s.isKeyFrame);
          if (firstKeyIdx < 0) {
            throw new Error('MP4_NO_KEYFRAME');
          }
          for (let i = firstKeyIdx; i < samples.length; i += 1) {
            if (abortedOrFailed()) return;
            while (
              !abortedOrFailed() &&
              (decodedQueue.length >= 8 || decoder.decodeQueueSize >= 12)
            ) {
              await waitForQueueSignal(16);
            }
            if (abortedOrFailed()) return;
            const s = samples[i];
            const chunk = new EncodedVideoChunk({
              type: s.isKeyFrame ? 'key' : 'delta',
              timestamp: s.timestampUs,
              duration: s.durationUs,
              data: sourceBytes.subarray(s.offset, s.offset + s.size),
            });
            decoder.decode(chunk);
          }
          if (!abortedOrFailed()) {
            await decoder.flush();
          }
        } catch (err) {
          if (!decodeError) {
            decodeError = err instanceof Error ? err : new Error(String(err));
          }
        } finally {
          decoderFinished = true;
          notifyQueueSignal();
        }
      };

      const pullDecodedFrame = async (): Promise<VideoFrame | null> => {
        while (decodedQueue.length === 0 && !decoderFinished && !abortedOrFailed()) {
          await waitForQueueSignal(20);
        }
        checkAbort(signal);
        if (decodeError) throw decodeError;
        if (encodeError) throw encodeError;
        if (decodedQueue.length > 0) {
          const popped = decodedQueue.shift()!;
          notifyQueueSignal();
          return popped;
        }
        return null;
      };

      const feedPromise = feedSamples();

      try {
        currentFrame = await pullDecodedFrame();
        if (!currentFrame) {
          throw decodeError ?? new Error('WEBCODECS_DECODER_NO_FRAMES');
        }

        for (let frameIdx = 0; frameIdx < totalFrames; frameIdx += 1) {
          checkAbort(signal);
          if (decodeError) throw decodeError;
          if (encodeError) throw encodeError;

          await waitForEncoderBackpressure(encoder, signal);

          const targetTimeUs = computeHardsubFrameTimestampUs(frameIdx, fps);
          const frameTimeSec = frameIdx / fps;

          // Advance decoded presentation frames up to `targetTimeUs`, holding the nearest/last
          // frame smoothly across VFR gaps and tail audio extensions (`effectiveDurationSec > durationSec`)
          while (true) {
            if (!nextFrame) {
              nextFrame = await pullDecodedFrame();
            }
            if (!nextFrame) break;

            const currTs = currentFrame.timestamp ?? 0;
            const nextTs = nextFrame.timestamp ?? 0;
            const shouldAdvance =
              nextTs <= targetTimeUs ||
              (nextTs <= targetTimeUs + frameDurationUs * 0.5 &&
                Math.abs(nextTs - targetTimeUs) < Math.abs(currTs - targetTimeUs));

            if (shouldAdvance) {
              try {
                currentFrame.close();
              } catch {
                // ignore
              }
              currentFrame = nextFrame;
              nextFrame = null;
            } else {
              break;
            }
          }

          drawVideoFrameWithAspectFit(
            ctx,
            currentFrame,
            srcWidth,
            srcHeight,
            width,
            height,
            videoFitMode,
            bgBlurScratchCanvas
          );

          const activeCue = hasSubtitles ? findActiveHardsubCue(cues, frameTimeSec) : null;
          if (activeCue) {
            drawActiveSubtitleCueWithCache({
              ctx,
              width,
              height,
              activeCue,
              subtitleStyle,
              blurScratchCanvas,
              cachedCueLayerRef,
            });
          }

          const encodedFrame = new VideoFrame(canvas, {
            timestamp: targetTimeUs,
            duration: frameDurationUs,
          });
          try {
            encoder.encode(encodedFrame, { keyFrame: frameIdx % (fps * 2) === 0 });
          } finally {
            // Strict GPU/RAM memory hygiene: release every encoded VideoFrame immediately
            encodedFrame.close();
          }

          reportFrameProgress(frameIdx);
        }
      } finally {
        decoderFinished = true;
        notifyQueueSignal();
        await feedPromise.catch(() => {});
        if (currentFrame) {
          try {
            currentFrame.close();
          } catch {
            // ignore
          }
          currentFrame = null;
        }
        if (nextFrame) {
          try {
            nextFrame.close();
          } catch {
            // ignore
          }
          nextFrame = null;
        }
        while (decodedQueue.length > 0) {
          const leftover = decodedQueue.shift();
          try {
            leftover?.close();
          } catch {
            // ignore
          }
        }
        try {
          if (decoder.state !== 'closed') {
            decoder.close();
          }
        } catch {
          // ignore
        }
      }
    } else if (video) {
      const maxSeekSec = Math.max(0, durationSec - 0.002);

      for (let frameIdx = 0; frameIdx < totalFrames; frameIdx += 1) {
        checkAbort(signal);
        if (encodeError) {
          throw encodeError;
        }

        await waitForEncoderBackpressure(encoder, signal);

        const frameTimeSec = frameIdx / fps;
        // Hold final video frame cleanly whenever effectiveDurationSec extends past source video
        const seekSec = Math.min(maxSeekSec, frameTimeSec);
        await seekVideoToTime(video, seekSec, signal);

        drawVideoFrameWithAspectFit(
          ctx,
          video,
          srcWidth,
          srcHeight,
          width,
          height,
          videoFitMode,
          bgBlurScratchCanvas
        );

        const activeCue = hasSubtitles ? findActiveHardsubCue(cues, frameTimeSec) : null;
        if (activeCue) {
          drawActiveSubtitleCueWithCache({
            ctx,
            width,
            height,
            activeCue,
            subtitleStyle,
            blurScratchCanvas,
            cachedCueLayerRef,
          });
        }

        const timestampUs = computeHardsubFrameTimestampUs(frameIdx, fps);
        const frame = new VideoFrame(canvas, {
          timestamp: timestampUs,
          duration: frameDurationUs,
        });

        try {
          encoder.encode(frame, { keyFrame: frameIdx % (fps * 2) === 0 });
        } finally {
          // Strict GPU/RAM memory hygiene: release every VideoFrame immediately
          frame.close();
        }

        reportFrameProgress(frameIdx);
      }
    }

    if (audioEncoder && decodedPlanarAudio) {
      const { sampleRate } = decodedPlanarAudio;
      onProgress?.(
        84,
        `Đang mã hóa âm thanh AAC ${(sampleRate / 1000).toFixed(1)}kHz trực tiếp (không qua FFmpeg)...`
      );
      const audioPlan = computeHardsubAudioTimingPlan({
        audioLengthSamples: decodedPlanarAudio.length,
        sampleRate,
        targetDurationSec: exactVideoDurationSec,
      });
      const fittedAudio = fitPlanarStereoToExactLength(
        decodedPlanarAudio.left,
        decodedPlanarAudio.right,
        audioPlan.targetSamples
      );
      const { left, right, length: maxSamples } = fittedAudio;
      const chunkSize = 1024;

      for (let offset = 0; offset < maxSamples; offset += chunkSize) {
        checkAbort(signal);
        if (encodeError) {
          throw encodeError;
        }
        await waitForAudioEncoderBackpressure(audioEncoder, signal);

        const frames = Math.min(chunkSize, maxSamples - offset);
        const planarBuffer = new Float32Array(frames * 2);
        planarBuffer.set(left.subarray(offset, offset + frames), 0);
        planarBuffer.set(right.subarray(offset, offset + frames), frames);

        const audioData = new AudioData({
          format: 'f32-planar',
          sampleRate,
          numberOfFrames: frames,
          numberOfChannels: 2,
          timestamp: computeHardsubAudioChunkTimestampUs(offset, sampleRate),
          data: planarBuffer,
        });

        try {
          audioEncoder.encode(audioData);
        } finally {
          // Strict RAM hygiene: release every AudioData buffer immediately
          audioData.close();
        }

        if (offset % (chunkSize * 64) === 0) {
          const audioPct = 84 + Math.round(((offset + frames) / Math.max(1, maxSamples)) * 12);
          onProgress?.(Math.min(96, audioPct), 'Đang đóng gói âm thanh AAC vào MP4 GPU...');
        }
      }

      onProgress?.(97, 'Đang hoàn tất tệp MP4 1-Pass WebCodecs...');
      await Promise.all([encoder.flush(), audioEncoder.flush()]);
      if (encodeError) {
        throw encodeError;
      }
      muxer.finalize();

      const finalBlob = new Blob([target.buffer], { type: 'video/mp4' });
      onProgress?.(
        100,
        hasSubtitles
          ? 'Hoàn tất xuất video MP4 kèm phụ đề Khmer (GPU 1-Pass)!'
          : 'Hoàn tất xuất video MP4 (GPU 1-Pass)!'
      );
      return {
        blob: finalBlob,
        mimeType: 'video/mp4',
        extension: 'mp4',
        engine: 'ffmpeg',
        muxMode: 'webcodecs_1pass',
        durationSec: effectiveDurationSec,
        width,
        height,
        sizeBytes: finalBlob.size,
      };
    }

    onProgress?.(85, 'Đang hoàn tất nén luồng hình H.264...');
    await encoder.flush();
    if (encodeError) {
      throw encodeError;
    }
    muxer.finalize();

    const hardsubVideoBlob = new Blob([target.buffer], { type: 'video/mp4' });
    const muxed = await muxHardsubVideoWithAudioAndOriginal({
      hardsubVideoBlob,
      originalVideoFile: videoFile,
      originalVideoUrl: videoUrl,
      originalVideoFileName: videoFileName,
      audioBlob,
      originalVolume,
      dubbedVolume,
      durationSec,
      width,
      height,
      signal,
      onProgress,
    });
    return {
      ...muxed,
      muxMode: 'webcodecs_ffmpeg_mux',
    };
  } finally {
    try {
      if (audioEncoder && audioEncoder.state !== 'closed') {
        audioEncoder.close();
      }
    } catch {
      // Ignore close error
    }
    try {
      if (encoder.state !== 'closed') {
        encoder.close();
      }
    } catch {
      // Ignore close error
    }
    cleanupVideoElement();
  }
}

async function exportHardsubViaWebCodecs(
  options: HardsubExportOptions
): Promise<MuxVideoResult> {
  const { videoUrl, videoFile, cues, subtitleStyle, signal, onProgress } = options;
  const hasSubtitles = Array.isArray(cues) && cues.length > 0;

  checkAbort(signal);
  onProgress?.(
    3,
    hasSubtitles
      ? 'Đang nạp font Khmer & chuẩn bị bộ mã hóa GPU...'
      : 'Đang chuẩn bị bộ mã hóa GPU WebCodecs...'
  );
  if (hasSubtitles) {
    await Promise.all(
      collectHardsubExportFonts(cues, subtitleStyle).map((font) => ensureKhmerFontsReady(font))
    );
  }

  // Try sequential WebCodecs VideoDecoder via pure-TS MP4 demuxer first (5–10x faster, zero <video> seeks)
  let sourceMp4Bytes: Uint8Array | null = null;
  let sequentialAttempt: SequentialDecoderAttempt | null = null;

  if (typeof VideoDecoder !== 'undefined' && typeof EncodedVideoChunk !== 'undefined') {
    try {
      if (videoFile) {
        sourceMp4Bytes = new Uint8Array(await videoFile.arrayBuffer());
      } else {
        const resp = await fetch(videoUrl, { signal });
        if (resp.ok) {
          sourceMp4Bytes = new Uint8Array(await resp.arrayBuffer());
        }
      }
      checkAbort(signal);
      if (sourceMp4Bytes && sourceMp4Bytes.byteLength >= 32) {
        const parsedTrack = parseMp4VideoTrack(sourceMp4Bytes);
        if (
          parsedTrack &&
          parsedTrack.width > 0 &&
          parsedTrack.height > 0 &&
          parsedTrack.durationSec > 0 &&
          (parsedTrack.rotationDeg ?? 0) === 0
        ) {
          const decoderConfig = await resolveSupportedVideoDecoderConfig(parsedTrack);
          if (decoderConfig) {
            sequentialAttempt = {
              track: parsedTrack,
              decoderConfig,
              sourceBytes: sourceMp4Bytes,
            };
          }
        }
      }
    } catch (probeErr) {
      if (
        signal?.aborted ||
        (probeErr instanceof DOMException && probeErr.name === 'AbortError')
      ) {
        throw new DOMException('Đã hủy quá trình xuất video phụ đề cứng.', 'AbortError');
      }
      sequentialAttempt = null;
    }
  }

  if (sequentialAttempt) {
    try {
      return await runWebCodecsExportAttempt(
        options,
        sequentialAttempt,
        sourceMp4Bytes?.byteLength
      );
    } catch (seqErr) {
      if (
        signal?.aborted ||
        (seqErr instanceof DOMException && seqErr.name === 'AbortError')
      ) {
        throw new DOMException('Đã hủy quá trình xuất video phụ đề cứng.', 'AbortError');
      }
      // Automatically fall back to <video> seek loop if VideoDecoder encounters any stream incompatibility
    }
  }

  return runWebCodecsExportAttempt(options, null, sourceMp4Bytes?.byteLength);
}

async function canvasToPngUint8Array(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((b) => {
      if (b) resolve(b);
      else reject(new Error('Không thể xuất ảnh PNG phụ đề từ Canvas.'));
    }, 'image/png');
  });
  return new Uint8Array(await blob.arrayBuffer());
}

async function exportHardsubViaFfmpegPngFallback(
  options: HardsubExportOptions
): Promise<MuxVideoResult> {
  const {
    videoUrl,
    videoFile,
    videoFileName,
    videoDurationSec,
    audioBlob,
    originalVolume = 0,
    dubbedVolume = 1,
    cues,
    subtitleStyle,
    exportAspectRatio = '9:16',
    videoFitMode = 'blur_pad',
    signal,
    onProgress,
    onFallbackMode,
  } = options;

  checkAbort(signal);
  onFallbackMode?.(
    'Trình duyệt không hỗ trợ WebCodecs H.264 GPU — đang chuyển sang chế độ tương thích FFmpeg PNG Overlay.'
  );
  onProgress?.(5, 'Đang chạy chế độ tương thích (FFmpeg PNG Overlay)...');
  await Promise.all(
    collectHardsubExportFonts(cues, subtitleStyle).map((font) => ensureKhmerFontsReady(font))
  );

  const video = await loadVideoElement(videoUrl, signal);
  const srcWidth = video.videoWidth || 1280;
  const srcHeight = video.videoHeight || 720;
  const durationSec =
    Number.isFinite(video.duration) && video.duration > 0
      ? video.duration
      : videoDurationSec && videoDurationSec > 0
        ? videoDurationSec
        : 5;

  video.pause();
  video.removeAttribute('src');
  video.load();

  // Cap fallback WASM overlay resolution cleanly at 720p for fast browser performance
  const { width, height } = computeTargetExportDimensions(
    srcWidth,
    srcHeight,
    exportAspectRatio,
    true
  );
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Không thể khởi tạo Canvas 2D cho chế độ phụ đề tương thích.');
  }

  const ffmpeg = await getSingleThreadedFfmpeg(signal, onProgress);
  const runId = ++hardsubRunCounter;
  const videoExt = inferVideoInputExtension(
    videoFileName || videoFile?.name,
    videoFile?.type
  );
  const videoPath = `hs_fb_in_${runId}.${videoExt}`;
  const audioPath = `hs_fb_aud_${runId}.wav`;
  const outputPath = `hs_fb_out_${runId}.mp4`;
  const tempFiles: string[] = [videoPath, audioPath, outputPath];

  try {
    const videoBytes = videoFile
      ? new Uint8Array(await videoFile.arrayBuffer())
      : new Uint8Array(await (await fetch(videoUrl, { signal })).arrayBuffer());
    const audioBytes = new Uint8Array(await audioBlob.arrayBuffer());

    await ffmpeg.writeFile(videoPath, videoBytes);
    await ffmpeg.writeFile(audioPath, audioBytes);

    // Split into bounded batches (60 overlays/pass, up to 2 passes / 120 cues) so cues 61..120 are never silently dropped
    const batchPlan = planFfmpegSubtitleOverlayBatches(cues);
    if (batchPlan.truncatedCount > 0) {
      onFallbackMode?.(
        `Chế độ tương thích FFmpeg hỗ trợ tối đa ${FFMPEG_OVERLAY_MAX_TOTAL_CUES} câu phụ đề (${batchPlan.batches.length} lượt ghép) — đã giữ ${batchPlan.includedCount}/${cues.length} câu đầu và bỏ qua ${batchPlan.truncatedCount} câu vượt ngưỡng.`
      );
    }

    const totalPasses = Math.max(1, batchPlan.batches.length);
    const pass1OutputPath = `hs_fb_pass1_${runId}.mp4`;
    if (totalPasses > 1) {
      tempFiles.push(pass1OutputPath);
    }

    let currentProgressBase = 30;
    let currentProgressSpan = 67;
    let currentPassLabel = 'Đang ghép phụ đề tương thích FFmpeg';

    const onBatchFfmpegProgress = ({ progress }: { progress: number }) => {
      const safeP = Number.isFinite(progress) ? Math.max(0, Math.min(1, progress)) : 0;
      const mapped = currentProgressBase + Math.round(safeP * currentProgressSpan);
      onProgress?.(
        Math.min(97, mapped),
        `${currentPassLabel} (${Math.round(safeP * 100)}%)...`
      );
    };

    const renderAndWriteBatchOverlays = async (
      batchCues: HardsubCue[],
      passIdx: number,
      prepStartPct: number,
      prepSpanPct: number
    ): Promise<{
      overlayFiles: Array<{ path: string; startSec: number; endSec: number }>;
      batchPngPaths: string[];
    }> => {
      const overlayFiles: Array<{ path: string; startSec: number; endSec: number }> = [];
      const batchPngPaths: string[] = [];

      for (let i = 0; i < batchCues.length; i += 1) {
        checkAbort(signal);
        const cue = batchCues[i];
        ctx.clearRect(0, 0, width, height);
        const effectiveStyle = resolveSubtitleStyleForSegment(subtitleStyle, cue.styleOverride);
        const drawn = drawSubtitleOnCanvas(
          ctx,
          width,
          height,
          { ...cue, styleOverride: undefined },
          effectiveStyle
        );
        if (!drawn) continue;

        const pngBytes = await canvasToPngUint8Array(canvas);
        const pngPath = `hs_fb_sub_${runId}_p${passIdx}_${i}.png`;
        await ffmpeg.writeFile(pngPath, pngBytes);
        tempFiles.push(pngPath);
        batchPngPaths.push(pngPath);
        overlayFiles.push({
          path: pngPath,
          startSec: cue.startSec,
          endSec: cue.endSec,
        });

        const prepPct =
          prepStartPct + Math.round(((i + 1) / Math.max(1, batchCues.length)) * prepSpanPct);
        onProgress?.(
          prepPct,
          totalPasses > 1
            ? `Đang tạo lớp chữ Khmer lượt ${passIdx + 1}/${totalPasses} (${i + 1}/${batchCues.length})...`
            : `Đang tạo lớp chữ Khmer (${i + 1}/${batchCues.length})...`
        );
      }

      return { overlayFiles, batchPngPaths };
    };

    ffmpeg.on('progress', onBatchFfmpegProgress);
    try {
      const passes = batchPlan.batches.length > 0 ? batchPlan.batches : [[]];
      for (let passIdx = 0; passIdx < passes.length; passIdx += 1) {
        const isFirstPass = passIdx === 0;
        const isLastPass = passIdx === passes.length - 1;
        const prepStartPct = totalPasses === 1 ? 10 : isFirstPass ? 8 : 54;
        const prepSpanPct = totalPasses === 1 ? 18 : 10;
        const { overlayFiles, batchPngPaths } = await renderAndWriteBatchOverlays(
          passes[passIdx],
          passIdx,
          prepStartPct,
          prepSpanPct
        );

        currentProgressBase = totalPasses === 1 ? 30 : isFirstPass ? 20 : 65;
        currentProgressSpan = totalPasses === 1 ? 67 : isFirstPass ? 33 : 32;
        currentPassLabel =
          totalPasses > 1
            ? `Đang ghép phụ đề tương thích FFmpeg (lượt ${passIdx + 1}/${totalPasses})`
            : 'Đang ghép phụ đề tương thích FFmpeg';

        const passVideoIn = isFirstPass ? videoPath : pass1OutputPath;
        const passAudioIn = isFirstPass ? audioPath : pass1OutputPath;
        const passOut = isLastPass ? outputPath : pass1OutputPath;
        const passOrigVol = isFirstPass ? originalVolume : 0;
        const passDubVol = isFirstPass ? dubbedVolume : 1;
        const passHasOrigAudio = isFirstPass && clampOriginalVolumeRatio(originalVolume) > 0.001;
        const passAspectRatio: ExportAspectRatio = isFirstPass ? exportAspectRatio : 'original';

        const args = buildFfmpegSubtitleOverlayArgs({
          videoInputPath: passVideoIn,
          audioInputPath: passAudioIn,
          overlayFiles,
          outputPath: passOut,
          width,
          height,
          originalVolume: passOrigVol,
          dubbedVolume: passDubVol,
          hasOriginalAudio: passHasOrigAudio,
          exportAspectRatio: passAspectRatio,
          videoFitMode,
        });

        let exitCode = await ffmpeg.exec(args);
        if (exitCode !== 0 && passHasOrigAudio) {
          // Retry without original video audio stream in case source video is silent
          const retryArgs = buildFfmpegSubtitleOverlayArgs({
            videoInputPath: passVideoIn,
            audioInputPath: passAudioIn,
            overlayFiles,
            outputPath: passOut,
            width,
            height,
            originalVolume: 0,
            dubbedVolume: passDubVol,
            hasOriginalAudio: false,
            exportAspectRatio: passAspectRatio,
            videoFitMode,
          });
          exitCode = await ffmpeg.exec(retryArgs);
        }

        // Release this pass's PNG overlays immediately before Pass 2 to bound WASM virtual FS RAM
        await Promise.allSettled(batchPngPaths.map((p) => ffmpeg.deleteFile(p)));

        if (exitCode !== 0) {
          resetCachedFfmpegInstance();
          throw new Error(`FFmpeg PNG Overlay gặp lỗi (mã lỗi ${exitCode}).`);
        }
      }
    } finally {
      ffmpeg.off('progress', onBatchFfmpegProgress);
    }

    const rawOut = await ffmpeg.readFile(outputPath);
    const outBytes =
      rawOut instanceof Uint8Array
        ? new Uint8Array(rawOut)
        : new TextEncoder().encode(String(rawOut));
    const finalBlob = new Blob([outBytes], { type: 'video/mp4' });
    onProgress?.(100, 'Hoàn tất xuất video phụ đề Khmer (chế độ tương thích)!');

    return {
      blob: finalBlob,
      mimeType: 'video/mp4',
      extension: 'mp4',
      engine: 'ffmpeg',
      muxMode: 'ffmpeg_hardsub',
      durationSec,
      width,
      height,
      sizeBytes: finalBlob.size,
    };
  } finally {
    await Promise.allSettled(tempFiles.map((f) => ffmpeg.deleteFile(f)));
  }
}

/**
 * Runs the WebCodecs GPU 1-Pass pipeline (`VideoEncoder` H.264 + `AudioEncoder` AAC + `mp4-muxer`)
 * for both subtitle-free exports (aspect-ratio reframing / CFR sync with `cues: []`) and hardsub exports.
 */
export async function exportVideoViaWebCodecsGpu(
  options: WebCodecsGpuExportOptions
): Promise<MuxVideoResult> {
  checkAbort(options.signal);
  if (!isWebCodecsHardsubSupported()) {
    throw new Error('WEBCODECS_H264_UNSUPPORTED');
  }
  return exportHardsubViaWebCodecs({
    videoUrl: options.videoUrl,
    videoFile: options.videoFile,
    videoFileName: options.videoFileName,
    videoDurationSec: options.videoDurationSec,
    audioBlob: options.audioBlob,
    originalVolume: options.originalVolume ?? 0,
    dubbedVolume: options.dubbedVolume ?? 1,
    cues: options.cues ?? [],
    subtitleStyle: options.subtitleStyle ?? DEFAULT_SUBTITLE_STYLE_CONFIG,
    exportAspectRatio: options.exportAspectRatio ?? 'original',
    videoFitMode: options.videoFitMode ?? 'blur_pad',
    targetFps: options.targetFps,
    signal: options.signal,
    onProgress: options.onProgress,
  });
}

/**
 * Exports a video with hardcoded Khmer subtitles:
 * - Primary: GPU-accelerated WebCodecs (`VideoEncoder` H.264) + HTML5 Canvas + `mp4-muxer`,
 *   followed by ultra-fast FFmpeg `-c:v copy` audio muxing for 100% A/V sync.
 * - Fallback: Transparent Canvas PNG overlays composited via FFmpeg.wasm if WebCodecs is unavailable.
 */
export async function exportHardsubbedVideo(
  options: HardsubExportOptions
): Promise<MuxVideoResult> {
  checkAbort(options.signal);

  if (!options.cues || options.cues.length === 0) {
    return muxVideoWithDubbedAudio({
      videoUrl: options.videoUrl,
      videoFile: options.videoFile,
      videoFileName: options.videoFileName,
      videoDurationSec: options.videoDurationSec,
      audioBlob: options.audioBlob,
      originalVolume: options.originalVolume,
      dubbedVolume: options.dubbedVolume,
      exportAspectRatio: options.exportAspectRatio ?? '9:16',
      videoFitMode: options.videoFitMode ?? 'blur_pad',
      signal: options.signal,
      onProgress: options.onProgress,
    });
  }

  if (isWebCodecsHardsubSupported()) {
    try {
      return await exportHardsubViaWebCodecs(options);
    } catch (err) {
      if (
        options.signal?.aborted ||
        (err instanceof DOMException && err.name === 'AbortError')
      ) {
        throw new DOMException('Đã hủy quá trình xuất video phụ đề cứng.', 'AbortError');
      }
      // Automatically fall back to FFmpeg PNG Overlay on any WebCodecs codec/encoder incompatibility
      return exportHardsubViaFfmpegPngFallback(options);
    }
  }

  return exportHardsubViaFfmpegPngFallback(options);
}
