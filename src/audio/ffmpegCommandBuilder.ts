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
 * - Default fast path (0% original audio OR no original audio track):
 *   `-c:v copy -c:a aac -b:a 192k -map 0:v:0 -map 1:a:0 -shortest -movflags +faststart`
 *   Completes in a few seconds with 100% original video clarity untouched.
 * - At 1%–30% original audio AND source video has an audio track: mixes original ambient
 *   sound with the Khmer dub via `filter_complex` (`amix`) while still copying video untouched.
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
      '-i',
      params.videoInputPath,
      '-i',
      params.audioInputPath,
      '-c:v',
      'copy',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-map',
      '0:v:0',
      '-map',
      '1:a:0',
      '-shortest',
      '-avoid_negative_ts',
      'make_zero',
      '-movflags',
      '+faststart',
      params.outputPath,
    ];
  }

  const origVolStr = origVol.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
  const dubVolStr = dubVol.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');

  return [
    '-y',
    '-i',
    params.videoInputPath,
    '-i',
    params.audioInputPath,
    '-filter_complex',
    `[0:a:0]volume=${origVolStr}[orig];[1:a:0]volume=${dubVolStr}[dub];[orig][dub]amix=inputs=2:duration=longest:dropout_transition=2:normalize=0[aout]`,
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
    '-shortest',
    '-avoid_negative_ts',
    'make_zero',
    '-movflags',
    '+faststart',
    params.outputPath,
  ];
}

/**
 * Automatic fallback arguments when the source video codec (e.g. VP8/VP9/AV1 WebM)
 * cannot be directly stream-copied into an MP4 container: re-encodes via `libx264 -preset ultrafast`.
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
      '-i',
      params.videoInputPath,
      '-i',
      params.audioInputPath,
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
      '-map',
      '0:v:0',
      '-map',
      '1:a:0',
      '-shortest',
      '-avoid_negative_ts',
      'make_zero',
      '-movflags',
      '+faststart',
      params.outputPath,
    ];
  }

  const origVolStr = origVol.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
  const dubVolStr = dubVol.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');

  return [
    '-y',
    '-i',
    params.videoInputPath,
    '-i',
    params.audioInputPath,
    '-filter_complex',
    `[0:a:0]volume=${origVolStr}[orig];[1:a:0]volume=${dubVolStr}[dub];[orig][dub]amix=inputs=2:duration=longest:dropout_transition=2:normalize=0[aout]`,
    '-map',
    '0:v:0',
    '-map',
    '[aout]',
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
    '-shortest',
    '-avoid_negative_ts',
    'make_zero',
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
