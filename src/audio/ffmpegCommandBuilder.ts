export interface FfmpegRemuxCommandParams {
  videoInputPath: string;
  audioInputPath: string;
  outputPath: string;
  originalVolume: number; // 0..0.3
  dubbedVolume?: number; // default 1.0
  hasOriginalAudioTrack: boolean;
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

/**
 * Automatic CFR-locked transcode arguments (`libx264 -preset ultrafast`) used when:
 * - The source video codec (e.g. VP8/VP9/AV1 WebM) cannot be stream-copied into MP4, OR
 * - The input container has VFR / Edit-list (`elst`) / non-zero `start_time` / non-monotonous DTS, OR
 * - The user explicitly enabled absolute CFR frame-sync lock.
 * Locks video to CFR starting at PTS 0.000s (`-vsync cfr -vf setpts=PTS-STARTPTS`) and
 * audio to 44.1kHz stereo AAC synced to PTS 0.000s.
 */
export function buildFfmpegUltrafastTranscodeArgs(
  params: FfmpegRemuxCommandParams
): string[] {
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
      '-vsync',
      'cfr',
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
    '-vsync',
    'cfr',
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
 * - Input #0 container `start:` offset with `|start| > 0.08s`
 * - `Non-monotonous DTS` or out-of-order DTS warnings
 * - MP4 edit lists (`edit list` / `elst`)
 * - Explicit VFR / variable frame rate warnings
 * When true, `videoMuxer` automatically re-encodes with `buildFfmpegUltrafastTranscodeArgs`
 * (CFR locked at PTS 0.000s).
 */
export function shouldForceCfrTranscodeFromFfmpegLog(logs: string): boolean {
  if (!logs) return false;

  // Check Input #0 container start timestamp offset (ignore Input #1 WAV header)
  const input1Idx = logs.search(/Input\s+#1\b/i);
  const input0Section = input1Idx > 0 ? logs.slice(0, input1Idx) : logs;
  const startMatches = input0Section.matchAll(/start:\s*(-?\d+(?:\.\d+)?)/gi);
  for (const match of startMatches) {
    const startSec = Number(match[1]);
    if (Number.isFinite(startSec) && Math.abs(startSec) > 0.08) {
      return true;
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
