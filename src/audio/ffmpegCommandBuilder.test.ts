import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildFfmpegAspectVideoFilter,
  buildFfmpegRemuxArgs,
  buildFfmpegUltrafastTranscodeArgs,
  clampOriginalVolumeRatio,
  clampTargetFps,
  inferVideoInputExtension,
  isMissingAudioStreamFfmpegLog,
  parseTargetFpsFromFfmpegLog,
  shouldForceCfrTranscodeFromFfmpegLog,
  shouldKeepStreamCopyForAspectRatio,
} from './ffmpegCommandBuilder';

test('clampOriginalVolumeRatio enforces strict 0%–30% bounds', () => {
  assert.equal(clampOriginalVolumeRatio(-0.5), 0);
  assert.equal(clampOriginalVolumeRatio(0), 0);
  assert.equal(clampOriginalVolumeRatio(0.18), 0.18);
  assert.equal(clampOriginalVolumeRatio(0.5), 0.3);
  assert.equal(clampOriginalVolumeRatio(undefined), 0);
});

test('buildFfmpegRemuxArgs uses -c:v copy with +genpts, 44.1kHz stereo AAC, asetpts/aresample, and NO -avoid_negative_ts', () => {
  const args = buildFfmpegRemuxArgs({
    videoInputPath: 'in_vid.mp4',
    audioInputPath: 'in_aud.wav',
    outputPath: 'out.mp4',
    originalVolume: 0,
    hasOriginalAudioTrack: true,
  });

  assert.equal(args[args.indexOf('-fflags') + 1], '+genpts');
  assert.ok(args.indexOf('-fflags') < args.indexOf('-i'));
  assert.equal(args[args.indexOf('-c:v') + 1], 'copy');
  assert.equal(args[args.indexOf('-af') + 1], 'asetpts=PTS-STARTPTS,aresample=async=1:first_pts=0');
  assert.equal(args[args.indexOf('-c:a') + 1], 'aac');
  assert.equal(args[args.indexOf('-b:a') + 1], '192k');
  assert.equal(args[args.indexOf('-ar') + 1], '44100');
  assert.equal(args[args.indexOf('-ac') + 1], '2');
  assert.ok(args.includes('0:v:0'));
  assert.ok(args.includes('1:a:0'));
  assert.ok(!args.includes('-filter_complex'));
  assert.ok(!args.includes('-avoid_negative_ts'));
});

test('buildFfmpegRemuxArgs uses filter_complex amix with asetpts/aresample, 44.1kHz stereo AAC, and NO -avoid_negative_ts', () => {
  const args = buildFfmpegRemuxArgs({
    videoInputPath: 'in_vid.mp4',
    audioInputPath: 'in_aud.wav',
    outputPath: 'out.mp4',
    originalVolume: 0.2,
    dubbedVolume: 1,
    hasOriginalAudioTrack: true,
  });

  assert.equal(args[args.indexOf('-fflags') + 1], '+genpts');
  assert.equal(args[args.indexOf('-c:v') + 1], 'copy');
  assert.ok(args.includes('-filter_complex'));
  const fc = args[args.indexOf('-filter_complex') + 1];
  assert.match(fc, /\[0:a:0\]asetpts=PTS-STARTPTS,volume=0\.2\[orig\]/);
  assert.match(fc, /\[1:a:0\]asetpts=PTS-STARTPTS,volume=1\[dub\]/);
  assert.match(fc, /amix=inputs=2:duration=longest:dropout_transition=2:normalize=0,aresample=async=1:first_pts=0\[aout\]/);
  assert.ok(args.includes('[aout]'));
  assert.equal(args[args.indexOf('-ar') + 1], '44100');
  assert.equal(args[args.indexOf('-ac') + 1], '2');
  assert.ok(!args.includes('-avoid_negative_ts'));
});

test('buildFfmpegRemuxArgs safely skips filter_complex when source video has NO audio track even if originalVolume > 0', () => {
  const args = buildFfmpegRemuxArgs({
    videoInputPath: 'silent.mp4',
    audioInputPath: 'in_aud.wav',
    outputPath: 'out.mp4',
    originalVolume: 0.25,
    hasOriginalAudioTrack: false,
  });

  assert.ok(!args.includes('-filter_complex'));
  assert.ok(args.includes('0:v:0'));
  assert.ok(args.includes('1:a:0'));
  assert.equal(args[args.indexOf('-c:v') + 1], 'copy');
  assert.equal(args[args.indexOf('-ar') + 1], '44100');
  assert.equal(args[args.indexOf('-ac') + 1], '2');
});

test('isMissingAudioStreamFfmpegLog recognizes FFmpeg no-audio-stream errors cleanly', () => {
  assert.equal(
    isMissingAudioStreamFfmpegLog(
      "Stream specifier ':a:0' in filtergraph description [0:a:0]volume=0.2[orig] matches no streams."
    ),
    true
  );
  assert.equal(isMissingAudioStreamFfmpegLog('frame=  120 fps= 60 q=-1.0 size= 256kB'), false);
});

test('inferVideoInputExtension resolves extensions from filename or MIME fallback', () => {
  assert.equal(inferVideoInputExtension('clip_khmer.MOV', 'video/quicktime'), 'mov');
  assert.equal(inferVideoInputExtension('capture.webm', 'video/webm'), 'webm');
  assert.equal(inferVideoInputExtension('noext', 'video/x-matroska'), 'mkv');
  assert.equal(inferVideoInputExtension(undefined, undefined), 'mp4');
});

test('buildFfmpegUltrafastTranscodeArgs locks CFR + PTS 0.000s + 44.1kHz stereo AAC in both direct and amix modes', () => {
  const directArgs = buildFfmpegUltrafastTranscodeArgs({
    videoInputPath: 'in_vid.mp4',
    audioInputPath: 'in_aud.wav',
    outputPath: 'out.mp4',
    originalVolume: 0,
    hasOriginalAudioTrack: true,
  });
  assert.equal(directArgs[directArgs.indexOf('-vsync') + 1], 'cfr');
  assert.equal(directArgs[directArgs.indexOf('-vf') + 1], 'setpts=PTS-STARTPTS');
  assert.equal(
    directArgs[directArgs.indexOf('-af') + 1],
    'asetpts=PTS-STARTPTS,aresample=async=1:first_pts=0'
  );
  assert.equal(directArgs[directArgs.indexOf('-ar') + 1], '44100');
  assert.equal(directArgs[directArgs.indexOf('-ac') + 1], '2');
  assert.ok(!directArgs.includes('-filter_complex'));

  const mixedArgs = buildFfmpegUltrafastTranscodeArgs({
    videoInputPath: 'in_vid.mp4',
    audioInputPath: 'in_aud.wav',
    outputPath: 'out.mp4',
    originalVolume: 0.2,
    hasOriginalAudioTrack: true,
  });
  assert.equal(mixedArgs[mixedArgs.indexOf('-vsync') + 1], 'cfr');
  assert.equal(mixedArgs[mixedArgs.indexOf('-vf') + 1], 'setpts=PTS-STARTPTS');
  assert.equal(mixedArgs[mixedArgs.indexOf('-ar') + 1], '44100');
  assert.equal(mixedArgs[mixedArgs.indexOf('-ac') + 1], '2');
  assert.ok(mixedArgs.includes('-filter_complex'));
  assert.match(
    mixedArgs[mixedArgs.indexOf('-filter_complex') + 1],
    /aresample=async=1:first_pts=0\[aout\]/
  );
});

test('shouldForceCfrTranscodeFromFfmpegLog detects non-zero start PTS, edit lists, VFR, and non-monotonous DTS', () => {
  assert.equal(
    shouldForceCfrTranscodeFromFfmpegLog(
      'Input #0, mov,mp4,m4a,3gp,3g2,mj2, from "in_vid.mp4":\n  Duration: 00:00:18.50, start: 0.232000, bitrate: 3400 kb/s\nInput #1, wav, from "in_aud.wav":\n  Duration: 00:00:18.50, start: 0.000000'
    ),
    true
  );
  assert.equal(
    shouldForceCfrTranscodeFromFfmpegLog(
      'Input #0, mov,mp4:\n  Duration: 00:00:12.00, start: -0.140000, bitrate: 2200 kb/s'
    ),
    true
  );
  assert.equal(
    shouldForceCfrTranscodeFromFfmpegLog(
      '[mp4 @ 0x1] Non-monotonous DTS in output stream 0:0; previous: 1200, current: 1180'
    ),
    true
  );
  assert.equal(
    shouldForceCfrTranscodeFromFfmpegLog(
      '[mov,mp4,m4a,3gp,3g2,mj2 @ 0x1] Advanced edit list detected for stream 0'
    ),
    true
  );
  assert.equal(
    shouldForceCfrTranscodeFromFfmpegLog(
      'Input #0, mov,mp4:\n  Duration: 00:00:15.00, start: 0.000000, bitrate: 2800 kb/s\nframe=  450 fps=120 q=-1.0 Lsize= 5120kB'
    ),
    false
  );
  assert.equal(
    shouldForceCfrTranscodeFromFfmpegLog(
      'Input #0, mov,mp4:\n  Duration: 00:00:15.00, start: 0.020000, bitrate: 2800 kb/s'
    ),
    false
  );
});

test('shouldKeepStreamCopyForAspectRatio keeps -c:v copy for original or matching aspect ratio within 4% tolerance', () => {
  assert.equal(shouldKeepStreamCopyForAspectRatio(1920, 1080, 'original'), true);
  assert.equal(shouldKeepStreamCopyForAspectRatio(1080, 1920, '9:16'), true);
  assert.equal(shouldKeepStreamCopyForAspectRatio(720, 1280, '9:16'), true);
  // Within 4% tolerance of 9:16 (0.5625 -> 0.575 is ~2.2% diff)
  assert.equal(shouldKeepStreamCopyForAspectRatio(575, 1000, '9:16'), true);
  // 16:9 source exported as 9:16 requires re-framing (no stream copy)
  assert.equal(shouldKeepStreamCopyForAspectRatio(1920, 1080, '9:16'), false);
  assert.equal(shouldKeepStreamCopyForAspectRatio(1080, 1080, '9:16'), false);
  assert.equal(shouldKeepStreamCopyForAspectRatio(1080, 1080, '1:1'), true);
  assert.equal(shouldKeepStreamCopyForAspectRatio(1920, 1080, '16:9'), true);
});

test('buildFfmpegAspectVideoFilter builds valid blur_pad and crop_fill filters and integrates cleanly into ultrafast transcode args', () => {
  const blurFilter = buildFfmpegAspectVideoFilter(1080, 1920, 'blur_pad');
  assert.ok(blurFilter.includes('split[bg][fg]'));
  assert.ok(blurFilter.includes('boxblur=20:5'));
  assert.ok(blurFilter.includes('eq=brightness=-0.12'));
  assert.ok(blurFilter.includes('overlay=(W-w)/2:(H-h)/2'));
  assert.ok(blurFilter.includes('setpts=PTS-STARTPTS'));

  const cropFilter = buildFfmpegAspectVideoFilter(1080, 1920, 'crop_fill');
  assert.ok(cropFilter.includes('force_original_aspect_ratio=increase'));
  assert.ok(cropFilter.includes('crop=1080:1920'));
  assert.ok(cropFilter.includes('setpts=PTS-STARTPTS'));

  const transcodeArgs = buildFfmpegUltrafastTranscodeArgs({
    videoInputPath: 'in_vid.mp4',
    audioInputPath: 'in_aud.wav',
    outputPath: 'out.mp4',
    originalVolume: 0,
    hasOriginalAudioTrack: true,
    videoFilter: blurFilter,
  });
  assert.ok(transcodeArgs.includes('-filter_complex'));
  const fc = transcodeArgs[transcodeArgs.indexOf('-filter_complex') + 1];
  assert.ok(fc.includes('[0:v:0]'));
  assert.ok(fc.includes('[vout]'));
  assert.ok(transcodeArgs.includes('[vout]'));
  assert.equal(transcodeArgs[transcodeArgs.indexOf('-c:v') + 1], 'libx264');
  assert.equal(transcodeArgs[transcodeArgs.indexOf('-preset') + 1], 'ultrafast');
  assert.equal(transcodeArgs[transcodeArgs.indexOf('-pix_fmt') + 1], 'yuv420p');
  assert.equal(transcodeArgs[transcodeArgs.indexOf('-vsync') + 1], 'cfr');
  assert.equal(transcodeArgs[transcodeArgs.indexOf('-r') + 1], '30');
});

test('shouldForceCfrTranscodeFromFfmpegLog detects VFR fps!=tbr (>1.5%), >0.03s Input/Output start_time, and parses targetFps', () => {
  // TikTok/CapCut/iPhone VFR: 29.42 fps vs 30 tbr (1.93% diff > 1.5%) -> MUST force CFR
  const vfrTikTokLog = `Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'tiktok.mp4':
  Duration: 00:00:25.10, start: 0.000000, bitrate: 3200 kb/s
  Stream #0:0[0x1](und): Video: h264 (High), yuv420p, 1080x1920, 29.42 fps, 30 tbr, 90k tbn
Input #1, wav, from 'dub.wav':
  Duration: 00:00:25.10, start: 0.000000`;
  assert.equal(shouldForceCfrTranscodeFromFfmpegLog(vfrTikTokLog), true);
  assert.equal(parseTargetFpsFromFfmpegLog(vfrTikTokLog), 30);

  // Standard 29.97 fps vs 30 tbr (0.1% diff <= 1.5%) with start: 0.000 -> keep stream copy
  const cleanNtscLog = `Input #0, mov,mp4, from 'clean.mp4':
  Duration: 00:00:18.00, start: 0.000000, bitrate: 2800 kb/s
  Stream #0:0: Video: h264, yuv420p, 1080x1920, 29.97 fps, 30 tbr, 30k tbn`;
  assert.equal(shouldForceCfrTranscodeFromFfmpegLog(cleanNtscLog), false);

  // Subtle start offset 0.05s (> 0.03s threshold) in Input #0 OR Output #0 -> MUST force CFR
  assert.equal(
    shouldForceCfrTranscodeFromFfmpegLog(
      'Input #0, mov,mp4:\n  Duration: 00:00:15.00, start: 0.050000, bitrate: 2800 kb/s'
    ),
    true
  );
  assert.equal(
    shouldForceCfrTranscodeFromFfmpegLog(
      'Input #0, mov,mp4:\n  Duration: 00:00:15.00, start: 0.000000\nOutput #0, mp4, to "out.mp4":\n  Stream #0:0: Video: h264, start: 0.045000'
    ),
    true
  );

  // Target FPS parsing & clamping (24..60, default 30)
  assert.equal(
    parseTargetFpsFromFfmpegLog('Input #0:\n  Stream #0:0: Video: h264, 59.94 fps, 60 tbr'),
    60
  );
  assert.equal(
    parseTargetFpsFromFfmpegLog('Input #0:\n  Stream #0:0: Video: h264, 23.98 fps, 24 tbr'),
    24
  );
  assert.equal(clampTargetFps(12), 24);
  assert.equal(clampTargetFps(120), 60);
  assert.equal(clampTargetFps(undefined), 30);

  // Explicit targetFps propagates to `-vsync cfr -r <fps>`
  const cfr60Args = buildFfmpegUltrafastTranscodeArgs({
    videoInputPath: 'in.mp4',
    audioInputPath: 'dub.wav',
    outputPath: 'out.mp4',
    originalVolume: 0,
    hasOriginalAudioTrack: false,
    targetFps: 60,
  });
  assert.equal(cfr60Args[cfr60Args.indexOf('-vsync') + 1], 'cfr');
  assert.equal(cfr60Args[cfr60Args.indexOf('-r') + 1], '60');
});


