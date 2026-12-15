import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildFfmpegRemuxArgs,
  buildFfmpegUltrafastTranscodeArgs,
  clampOriginalVolumeRatio,
  inferVideoInputExtension,
  isMissingAudioStreamFfmpegLog,
} from './ffmpegCommandBuilder';

test('clampOriginalVolumeRatio enforces strict 0%–30% bounds', () => {
  assert.equal(clampOriginalVolumeRatio(-0.5), 0);
  assert.equal(clampOriginalVolumeRatio(0), 0);
  assert.equal(clampOriginalVolumeRatio(0.18), 0.18);
  assert.equal(clampOriginalVolumeRatio(0.5), 0.3);
  assert.equal(clampOriginalVolumeRatio(undefined), 0);
});

test('buildFfmpegRemuxArgs uses -c:v copy and direct audio replacement at 0% original volume', () => {
  const args = buildFfmpegRemuxArgs({
    videoInputPath: 'in_vid.mp4',
    audioInputPath: 'in_aud.wav',
    outputPath: 'out.mp4',
    originalVolume: 0,
    hasOriginalAudioTrack: true,
  });

  assert.ok(args.includes('-c:v'));
  assert.equal(args[args.indexOf('-c:v') + 1], 'copy');
  assert.ok(args.includes('-c:a'));
  assert.equal(args[args.indexOf('-c:a') + 1], 'aac');
  assert.ok(args.includes('0:v:0'));
  assert.ok(args.includes('1:a:0'));
  assert.ok(!args.includes('-filter_complex'));
  assert.equal(args[args.indexOf('-avoid_negative_ts') + 1], 'make_zero');
});

test('buildFfmpegRemuxArgs uses filter_complex amix at 1%–30% when source video has audio', () => {
  const args = buildFfmpegRemuxArgs({
    videoInputPath: 'in_vid.mp4',
    audioInputPath: 'in_aud.wav',
    outputPath: 'out.mp4',
    originalVolume: 0.2,
    dubbedVolume: 1,
    hasOriginalAudioTrack: true,
  });

  assert.ok(args.includes('-c:v'));
  assert.equal(args[args.indexOf('-c:v') + 1], 'copy');
  assert.ok(args.includes('-filter_complex'));
  const fc = args[args.indexOf('-filter_complex') + 1];
  assert.match(fc, /\[0:a:0\]volume=0\.2\[orig\]/);
  assert.match(fc, /\[1:a:0\]volume=1\[dub\]/);
  assert.match(fc, /amix=inputs=2:duration=longest/);
  assert.ok(args.includes('[aout]'));
  assert.equal(args[args.indexOf('-avoid_negative_ts') + 1], 'make_zero');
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

test('buildFfmpegUltrafastTranscodeArgs locks PTS with -avoid_negative_ts make_zero in both direct and amix modes', () => {
  const directArgs = buildFfmpegUltrafastTranscodeArgs({
    videoInputPath: 'in_vid.mp4',
    audioInputPath: 'in_aud.wav',
    outputPath: 'out.mp4',
    originalVolume: 0,
    hasOriginalAudioTrack: true,
  });
  assert.equal(directArgs[directArgs.indexOf('-avoid_negative_ts') + 1], 'make_zero');
  assert.ok(!directArgs.includes('-filter_complex'));

  const mixedArgs = buildFfmpegUltrafastTranscodeArgs({
    videoInputPath: 'in_vid.mp4',
    audioInputPath: 'in_aud.wav',
    outputPath: 'out.mp4',
    originalVolume: 0.2,
    hasOriginalAudioTrack: true,
  });
  assert.equal(mixedArgs[mixedArgs.indexOf('-avoid_negative_ts') + 1], 'make_zero');
  assert.ok(mixedArgs.includes('-filter_complex'));
});

