import type { ExportAspectRatio, VideoFitMode } from '../types';

export interface FfmpegRemuxCommandParams {
  videoInputPath: string;
  audioInputPath: string;
  outputPath: string;
  originalVolume: number; // 0..0.3
  dubbedVolume?: number; // default 1.0
  hasOriginalAudioTrack: boolean;
  /** Optional FFmpeg video filter graph (e.g. from buildFfmpegAspectVideoFilter) */
  videoFilter?: string;
  /** Target constant frame rate (clamped 24..60, default 30) for CFR transcode lock */
  targetFps?: number;
}

export interface TargetExportDimensions {
  width: number;
  height: number;
}

/**
 * Resolves the target export dimensions for a chosen aspect ratio.
 * - '9:16': 1080×1920 when source long edge >= 1080, else 720×1280
 * - '16:9': 1920×1080 when source long edge >= 1080, else 1280×720
 * - '1:1':  1080×1080 when source long edge >= 1080, else 720×720
 * - 'original': capped safely to max 1080p with even dimensions
 */
export function resolveAspectExportDimensions(
  srcWidth: number,
  srcHeight: number,
  aspectRatio: ExportAspectRatio = '9:16',
  maxCap720p = false
): TargetExportDimensions {
  const rawW = Number.isFinite(srcWidth) && srcWidth >= 2 ? Math.round(srcWidth) : 1280;
  const rawH = Number.isFinite(srcHeight) && srcHeight >= 2 ? Math.round(srcHeight) : 720;
  const longEdge = Math.max(rawW, rawH);
  const use1080 = !maxCap720p && longEdge >= 1080;

  if (aspectRatio === '9:16') {
    return use1080 ? { width: 1080, height: 1920 } : { width: 720, height: 1280 };
  }
  if (aspectRatio === '16:9') {
    return use1080 ? { width: 1920, height: 1080 } : { width: 1280, height: 720 };
  }
  if (aspectRatio === '1:1') {
    return use1080 ? { width: 1080, height: 1080 } : { width: 720, height: 720 };
  }

  // 'original': preserve source aspect ratio safely capped to 1080p (or 720p) with even dimensions
  const maxShortEdge = maxCap720p ? 720 : 1080;
  const maxLongEdge = maxCap720p ? 1280 : 1920;
  const isPortrait = rawH > rawW;
  const shortEdge = isPortrait ? rawW : rawH;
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
 * Returns true when FFmpeg can safely keep ultra-fast lossless `-c:v copy` (1–3s)
 * because either `aspectRatio === 'original'` OR the source video already matches
 * the target aspect ratio within <= 4% tolerance (e.g. a native 9:16 TikTok/Reels clip).
 */
export function shouldKeepStreamCopyForAspectRatio(
  srcWidth: number,
  srcHeight: number,
  aspectRatio: ExportAspectRatio = 'original'
): boolean {
  if (aspectRatio === 'original') return true;
  if (
    !Number.isFinite(srcWidth) ||
    !Number.isFinite(srcHeight) ||
    srcWidth <= 0 ||
    srcHeight <= 0
  ) {
    return true;
  }

  const targetRatio =
    aspectRatio === '9:16'
      ? 9 / 16
      : aspectRatio === '16:9'
        ? 16 / 9
        : 1;
  const srcRatio = srcWidth / srcHeight;
  const relativeDiff = Math.abs(srcRatio - targetRatio) / targetRatio;
  return relativeDiff <= 0.04;
}

/**
 * Builds the FFmpeg video filter expression to reframe any source video to target
 * dimensions using either blurred pillarbox/letterbox padding (`blur_pad`) or
 * center-cropped full bleed (`crop_fill`), locking video PTS to 0.000s.
 */
export function buildFfmpegAspectVideoFilter(
  targetWidth: number,
  targetHeight: number,
  fitMode: VideoFitMode = 'blur_pad'
): string {
  const w = Math.max(2, Math.floor((Number.isFinite(targetWidth) ? targetWidth : 1080) / 2) * 2);
  const h = Math.max(2, Math.floor((Number.isFinite(targetHeight) ? targetHeight : 1920) / 2) * 2);

  if (fitMode === 'crop_fill') {
    return `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},setpts=PTS-STARTPTS`;
  }

  return `split[bg][fg];[bg]scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},boxblur=20:5,eq=brightness=-0.12[bgb];[fg]scale=${w}:${h}:force_original_aspect_ratio=decrease[fgb];[bgb][fgb]overlay=(W-w)/2:(H-h)/2,setpts=PTS-STARTPTS`;
}

/**
 * Clamps original video ambient audio ratio strictly to the 0%–30% studio specification.
 */
export function clampOriginalVolumeRatio(raw: number | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0;
  return Math.max(0, Math.min(0.3, raw));
}

/**
 * Infers a clean container extension for FFmpeg's virtual filesystem input file.
 */
export function inferVideoInputExtension(fileName?: string, mimeType?: string): string {
  const cleanName = (fileName || '').trim().toLowerCase();
  const dotIdx = cleanName.lastIndexOf('.');
  if (dotIdx !== -1) {
    const ext = cleanName.slice(dotIdx + 1).replace(/[^a-z0-9]/g, '');
    if (['mp4', 'mov', 'webm', 'mkv', 'm4v', 'avi'].includes(ext)) {
      return ext;
    }
  }
  const cleanMime = (mimeType || '').split(';')[0].trim().toLowerCase();
  if (cleanMime === 'video/webm') return 'webm';
  if (cleanMime === 'video/quicktime') return 'mov';
  if (cleanMime === 'video/x-matroska') return 'mkv';
  return 'mp4';
}

/**
 * Builds deterministic FFmpeg CLI arguments for lossless-video stream copy (`-c:v copy`):
 * - Uses `-fflags +genpts` on video input and `asetpts=PTS-STARTPTS,aresample=async=1:first_pts=0`
 *   with standardized 44.1kHz stereo AAC (`-ar 44100 -ac 2 -b:a 192k`) for universal MP4 A/V sync.
 * - Intentionally omits `-avoid_negative_ts make_zero` on `-c:v copy` to avoid introducing
 *   PTS offset drift on B-frame / edit-list (`elst`) / non-zero `start_time` streams.
 */
export function buildFfmpegRemuxArgs(params: FfmpegRemuxCommandParams): string[] {
  const origVol = clampOriginalVolumeRatio(params.originalVolume);
  const dubVol =
    typeof params.dubbedVolume === 'number' && Number.isFinite(params.dubbedVolume)
      ? Math.max(0, Math.min(1.5, params.dubbedVolume))
      : 1.0;

  if (origVol <= 0.001 || !params.hasOriginalAudioTrack) {
    return [
      '-y',
      '-fflags',
      '+genpts',
      '-i',
      params.videoInputPath,
      '-i',
      params.audioInputPath,
      '-c:v',
      'copy',
      '-af',
      'asetpts=PTS-STARTPTS,aresample=async=1:first_pts=0',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-ar',
      '44100',
      '-ac',
      '2',
      '-map',
      '0:v:0',
      '-map',
      '1:a:0',
      '-shortest',
      '-movflags',
      '+faststart',
      params.outputPath,
    ];
  }

  const origVolStr = origVol.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
  const dubVolStr = dubVol.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');

  return [
    '-y',
    '-fflags',
    '+genpts',
    '-i',
    params.videoInputPath,
    '-i',
    params.audioInputPath,
    '-filter_complex',
    `[0:a:0]asetpts=PTS-STARTPTS,volume=${origVolStr}[orig];[1:a:0]asetpts=PTS-STARTPTS,volume=${dubVolStr}[dub];[orig][dub]amix=inputs=2:duration=longest:dropout_transition=2:normalize=0,aresample=async=1:first_pts=0[aout]`,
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
    '-shortest',
    '-movflags',
    '+faststart',
    params.outputPath,
  ];
}

export const DEFAULT_CFR_TARGET_FPS = 30;
export const MIN_CFR_TARGET_FPS = 24;
export const MAX_CFR_TARGET_FPS = 60;

/**
 * Clamps a detected/requested target CFR frame rate strictly to 24..60 fps (default 30).
 */
export function clampTargetFps(rawFps?: number): number {
  if (typeof rawFps !== 'number' || !Number.isFinite(rawFps) || rawFps <= 0) {
    return DEFAULT_CFR_TARGET_FPS;
  }
  return Math.max(MIN_CFR_TARGET_FPS, Math.min(MAX_CFR_TARGET_FPS, Math.round(rawFps)));
}

/**
 * Parses source video frame rate (`tbr` preferred over VFR average `fps`) from FFmpeg `Input #0` logs,
 * clamped to 24..60 fps (default 30) so CFR transcoding preserves native smoothness without drifting.
 */
export function parseTargetFpsFromFfmpegLog(logs: string): number {
  if (!logs) return DEFAULT_CFR_TARGET_FPS;
  const input1Idx = logs.search(/Input\s+#1\b/i);
  const input0Section = input1Idx > 0 ? logs.slice(0, input1Idx) : logs;

  const pairMatch = input0Section.match(/(\d+(?:\.\d+)?)\s+fps,\s*(\d+(?:\.\d+)?)\s+tbr\b/i);
  if (pairMatch) {
    const fpsVal = Number(pairMatch[1]);
    const tbrVal = Number(pairMatch[2]);
    if (Number.isFinite(tbrVal) && tbrVal >= 15 && tbrVal <= 120) {
      return clampTargetFps(tbrVal);
    }
    if (Number.isFinite(fpsVal) && fpsVal >= 15 && fpsVal <= 120) {
      return clampTargetFps(fpsVal);
    }
  }

  const singleMatch = input0Section.match(/(\d+(?:\.\d+)?)\s+(?:tbr|fps)\b/i);
  if (singleMatch) {
    const val = Number(singleMatch[1]);
    if (Number.isFinite(val) && val >= 15 && val <= 120) {
      return clampTargetFps(val);
    }
  }

  return DEFAULT_CFR_TARGET_FPS;
}

/**
 * Automatic CFR-locked transcode arguments (`libx264 -preset ultrafast`) used when:
 * - The source video codec (e.g. VP8/VP9/AV1 WebM) cannot be stream-copied into MP4, OR
 * - The input container has VFR / Edit-list (`elst`) / non-zero `start_time` / non-monotonous DTS, OR
 * - The user explicitly enabled absolute CFR frame-sync lock, OR
 * - The source aspect ratio needs reframing (e.g. 16:9 -> 9:16 Reels/TikTok via `videoFilter`).
 * Locks video to CFR (`-vsync cfr -r <targetFps>`) starting at PTS 0.000s and audio to 44.1kHz stereo AAC synced to PTS 0.000s.
 */
export function buildFfmpegUltrafastTranscodeArgs(
  params: FfmpegRemuxCommandParams
): string[] {
  const origVol = clampOriginalVolumeRatio(params.originalVolume);
  const dubVol =
    typeof params.dubbedVolume === 'number' && Number.isFinite(params.dubbedVolume)
      ? Math.max(0, Math.min(1.5, params.dubbedVolume))
      : 1.0;
  const customVf = params.videoFilter?.trim() || '';
  const isComplexVideoFilter = customVf.includes(';');
  const safeFpsStr = String(clampTargetFps(params.targetFps));

  if (origVol <= 0.001 || !params.hasOriginalAudioTrack) {
    if (isComplexVideoFilter) {
      return [
        '-y',
        '-fflags',
        '+genpts',
        '-i',
        params.videoInputPath,
        '-i',
        params.audioInputPath,
        '-filter_complex',
        `[0:v:0]${customVf}[vout]`,
        '-map',
        '[vout]',
        '-map',
        '1:a:0',
        '-vsync',
        'cfr',
        '-r',
        safeFpsStr,
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-crf',
        '23',
        '-pix_fmt',
        'yuv420p',
        '-af',
        'asetpts=PTS-STARTPTS,aresample=async=1:first_pts=0',
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-ar',
        '44100',
        '-ac',
        '2',
        '-shortest',
        '-movflags',
        '+faststart',
        params.outputPath,
      ];
    }

    return [
      '-y',
      '-fflags',
      '+genpts',
      '-i',
      params.videoInputPath,
      '-i',
      params.audioInputPath,
      '-vsync',
      'cfr',
      '-r',
      safeFpsStr,
      '-vf',
      customVf || 'setpts=PTS-STARTPTS',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-crf',
      '23',
      '-pix_fmt',
      'yuv420p',
      '-af',
      'asetpts=PTS-STARTPTS,aresample=async=1:first_pts=0',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-ar',
      '44100',
      '-ac',
      '2',
      '-map',
      '0:v:0',
      '-map',
      '1:a:0',
      '-shortest',
      '-movflags',
      '+faststart',
      params.outputPath,
    ];
  }

  const origVolStr = origVol.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
  const dubVolStr = dubVol.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
  const audioMixGraph = `[0:a:0]asetpts=PTS-STARTPTS,volume=${origVolStr}[orig];[1:a:0]asetpts=PTS-STARTPTS,volume=${dubVolStr}[dub];[orig][dub]amix=inputs=2:duration=longest:dropout_transition=2:normalize=0,aresample=async=1:first_pts=0[aout]`;

  if (customVf) {
    return [
      '-y',
      '-fflags',
      '+genpts',
      '-i',
      params.videoInputPath,
      '-i',
      params.audioInputPath,
      '-filter_complex',
      `[0:v:0]${customVf}[vout];${audioMixGraph}`,
      '-map',
      '[vout]',
      '-map',
      '[aout]',
      '-vsync',
      'cfr',
      '-r',
      safeFpsStr,
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-crf',
      '23',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-ar',
      '44100',
      '-ac',
      '2',
      '-shortest',
      '-movflags',
      '+faststart',
      params.outputPath,
    ];
  }

  return [
    '-y',
    '-fflags',
    '+genpts',
    '-i',
    params.videoInputPath,
    '-i',
    params.audioInputPath,
    '-filter_complex',
    audioMixGraph,
    '-map',
    '0:v:0',
    '-map',
    '[aout]',
    '-vsync',
    'cfr',
    '-r',
    safeFpsStr,
    '-vf',
    'setpts=PTS-STARTPTS',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-crf',
    '23',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-ar',
    '44100',
    '-ac',
    '2',
    '-shortest',
    '-movflags',
    '+faststart',
    params.outputPath,
  ];
}

/**
 * Detects whether FFmpeg's stderr log indicates the input video lacks an audio stream,
 * allowing safe automatic fallback from `filter_complex` mix to direct audio replacement.
 */
export function isMissingAudioStreamFfmpegLog(logs: string): boolean {
  if (!logs) return false;
  return (
    /Stream specifier\s+['"]?:?0?:?a(?::0)?['"]?\s+.*matches no streams/i.test(logs) ||
    /matches no streams/i.test(logs) ||
    /Cannot find a matching stream for unlabeled input pad/i.test(logs) ||
    /does not contain any audio stream/i.test(logs)
  );
}

/**
 * Inspects FFmpeg's stderr logs from a `-c:v copy` remux to detect source videos prone to
 * A/V desync on TikTok / CapCut / iPhone recordings:
 * - Input #0 OR Output #0 container/stream `start:` offset with `|start| > 0.03s`
 * - VFR divergence where `fps` vs `tbr` in Input #0 differs by > 1.5% (e.g. `29.42 fps, 30 tbr`)
 * - `Non-monotonous DTS` or out-of-order DTS warnings
 * - MP4 edit lists (`edit list` / `elst`)
 * - Explicit VFR / variable frame rate warnings
 * When true, `videoMuxer` automatically re-encodes with `buildFfmpegUltrafastTranscodeArgs`
 * (CFR locked at `-vsync cfr -r <targetFps>` starting at PTS 0.000s).
 */
export function shouldForceCfrTranscodeFromFfmpegLog(logs: string): boolean {
  if (!logs) return false;

  // Separate Input #0 and Output #0 sections (skipping Input #1 WAV header)
  const input1Idx = logs.search(/Input\s+#1\b/i);
  const output0Idx = logs.search(/Output\s+#0\b/i);
  const input0Section =
    input1Idx > 0
      ? logs.slice(0, input1Idx)
      : output0Idx > 0
        ? logs.slice(0, output0Idx)
        : logs;
  const output0Section = output0Idx >= 0 ? logs.slice(output0Idx) : '';

  const checkStartOffset = (section: string): boolean => {
    const startMatches = section.matchAll(/start:\s*(-?\d+(?:\.\d+)?)/gi);
    for (const match of startMatches) {
      const startSec = Number(match[1]);
      if (Number.isFinite(startSec) && Math.abs(startSec) > 0.03) {
        return true;
      }
    }
    return false;
  };

  if (checkStartOffset(input0Section) || checkStartOffset(output0Section)) {
    return true;
  }

  // Detect VFR divergence when Input #0 reports `X fps, Y tbr` differing by > 1.5%
  const fpsTbrMatches = input0Section.matchAll(/(\d+(?:\.\d+)?)\s+fps,\s*(\d+(?:\.\d+)?)\s+tbr\b/gi);
  for (const match of fpsTbrMatches) {
    const fps = Number(match[1]);
    const tbr = Number(match[2]);
    if (Number.isFinite(fps) && Number.isFinite(tbr) && fps > 0 && tbr > 0) {
      const relDiff = Math.abs(fps - tbr) / Math.max(fps, tbr);
      if (relDiff > 0.015) {
        return true;
      }
    }
  }

  return (
    /non-monotonous\s+dts/i.test(logs) ||
    /edit\s+list/i.test(logs) ||
    /\belst\b/i.test(logs) ||
    /\bvfr\b/i.test(logs) ||
    /variable\s+frame\s*rate/i.test(logs) ||
    /dts\s+out\s+of\s+order/i.test(logs)
  );
}
