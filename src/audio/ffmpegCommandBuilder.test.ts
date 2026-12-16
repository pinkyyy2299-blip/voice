import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildFfmpegRemuxArgs,
  buildFfmpegUltrafastTranscodeArgs,
  clampOriginalVolumeRatio,
  inferVideoInputExtension,
  isMissingAudioStreamFfmpegLog,
  shouldForceCfrTranscodeFromFfmpegLog,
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

