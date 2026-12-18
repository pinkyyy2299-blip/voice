import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildFfmpegSubtitleOverlayArgs,
  canUseOnePassWebCodecsMux,
  collectHardsubExportFonts,
  computeHardsubAudioChunkTimestampUs,
  computeHardsubAudioTimingPlan,
  computeHardsubFramePlan,
  computeHardsubFrameTimestampUs,
  computeSafeHardsubDimensions,
  computeTargetExportDimensions,
  doesExportNeedBlurScratchCanvas,
  fitPlanarStereoToExactLength,
  pickHardsubEncoderBitrate,
  resolveHardsubExportCueStyles,
} from './hardsubExporter';
import {
  DEFAULT_SUBTITLE_STYLE_CONFIG,
  type HardsubCue,
} from '../utils/khmerSubtitleRenderer';

describe('hardsubExporter pure helpers', () => {
  it('enables 1-pass WebCodecs mux only when AudioEncoder AAC is supported and originalVolume is muted', () => {
    assert.equal(
      canUseOnePassWebCodecsMux({
        hasAudioEncoder: true,
        audioConfigSupported: true,
        originalVolume: 0,
      }),
      true
    );
    assert.equal(
      canUseOnePassWebCodecsMux({
        hasAudioEncoder: true,
        audioConfigSupported: true,
        originalVolume: 0.12,
      }),
      false
    );
    assert.equal(
      canUseOnePassWebCodecsMux({
        hasAudioEncoder: false,
        audioConfigSupported: true,
        originalVolume: 0,
      }),
      false
    );
    assert.equal(
      canUseOnePassWebCodecsMux({
        hasAudioEncoder: true,
        audioConfigSupported: false,
        originalVolume: 0,
      }),
      false
    );
  });

  it('caps 4K landscape and portrait videos safely to max 1080p with even dimensions', () => {
    const landscape4k = computeSafeHardsubDimensions(3840, 2160);
    assert.deepEqual(landscape4k, { width: 1920, height: 1080 });

    const portrait4k = computeSafeHardsubDimensions(2160, 3840);
    assert.deepEqual(portrait4k, { width: 1080, height: 1920 });

    // Odd dimensions must be normalized to even for H.264 YUV420p
    const odd720 = computeSafeHardsubDimensions(1281, 721);
    assert.equal(odd720.width % 2, 0);
    assert.equal(odd720.height % 2, 0);
    assert.deepEqual(odd720, { width: 1280, height: 720 });
  });

  it('keeps standard 1080p and 720p videos at native even resolution without upscaling', () => {
    assert.deepEqual(computeSafeHardsubDimensions(1080, 1920), {
      width: 1080,
      height: 1920,
    });
    assert.deepEqual(computeSafeHardsubDimensions(720, 1280), {
      width: 720,
      height: 1280,
    });
  });

  it('computes target export dimensions accurately for 9:16, 16:9, 1:1, and original', () => {
    // 9:16 Reels/TikTok
    assert.deepEqual(computeTargetExportDimensions(1920, 1080, '9:16'), {
      width: 1080,
      height: 1920,
    });
    assert.deepEqual(computeTargetExportDimensions(720, 480, '9:16'), {
      width: 720,
      height: 1280,
    });

    // 16:9 Landscape
    assert.deepEqual(computeTargetExportDimensions(1080, 1920, '16:9'), {
      width: 1920,
      height: 1080,
    });
    assert.deepEqual(computeTargetExportDimensions(640, 960, '16:9'), {
      width: 1280,
      height: 720,
    });

    // 1:1 Square
    assert.deepEqual(computeTargetExportDimensions(1920, 1080, '1:1'), {
      width: 1080,
      height: 1080,
    });
    assert.deepEqual(computeTargetExportDimensions(640, 480, '1:1'), {
      width: 720,
      height: 720,
    });

    // Original preserves source aspect ratio safely capped at 1080p
    assert.deepEqual(computeTargetExportDimensions(3840, 2160, 'original'), {
      width: 1920,
      height: 1080,
    });
  });

  it('picks sensible bounded H.264 bitrates across resolutions', () => {
    const b1080 = pickHardsubEncoderBitrate(1920, 1080, 30);
    const b360 = pickHardsubEncoderBitrate(640, 360, 30);
    assert.ok(b1080 >= 4_000_000 && b1080 <= 10_000_000);
    assert.equal(b360, 1_800_000);
  });

  it('builds valid FFmpeg PNG overlay filter_complex arguments with audio normalization and 9:16 blur_pad / crop_fill', () => {
    const args = buildFfmpegSubtitleOverlayArgs({
      videoInputPath: 'in.mp4',
      audioInputPath: 'dub.wav',
      overlayFiles: [
        { path: 'sub_0.png', startSec: 0.5, endSec: 2.25 },
        { path: 'sub_1.png', startSec: 2.5, endSec: 4.1 },
      ],
      outputPath: 'out.mp4',
      width: 1080,
      height: 1920,
      originalVolume: 0,
      dubbedVolume: 1,
      hasOriginalAudio: false,
      exportAspectRatio: '9:16',
      videoFitMode: 'blur_pad',
    });

    const fcIdx = args.indexOf('-filter_complex');
    assert.ok(fcIdx >= 0);
    const filter = args[fcIdx + 1];
    assert.ok(filter.includes('boxblur=20:5'));
    assert.ok(filter.includes("overlay=0:0:enable='between(t,0.500,2.250)'"));
    assert.ok(filter.includes("overlay=0:0:enable='between(t,2.500,4.100)'"));
    assert.ok(filter.includes('aresample=async=1:first_pts=0[aout]'));
    assert.ok(args.includes('44100'));
    assert.ok(args.includes('+faststart'));

    const cropArgs = buildFfmpegSubtitleOverlayArgs({
      videoInputPath: 'in.mp4',
      audioInputPath: 'dub.wav',
      overlayFiles: [{ path: 'sub_0.png', startSec: 0.5, endSec: 2.25 }],
      outputPath: 'out.mp4',
      width: 1080,
      height: 1920,
      originalVolume: 0,
      dubbedVolume: 1,
      hasOriginalAudio: false,
      exportAspectRatio: '9:16',
      videoFitMode: 'crop_fill',
    });
    const cropFilter = cropArgs[cropArgs.indexOf('-filter_complex') + 1];
    assert.ok(cropFilter.includes('force_original_aspect_ratio=increase,crop=1080:1920'));
  });

  it('resolves independent per-cue styles, detects per-cue blur_bar scratch canvas needs, and collects all unique fonts', () => {
    const globalStyle = {
      ...DEFAULT_SUBTITLE_STYLE_CONFIG,
      enabled: true,
      preset: 'tiktok' as const,
      fontFamily: 'Kantumruy Pro' as const,
    };

    const cuesNoBlur: HardsubCue[] = [
      {
        lineId: 'c1',
        index: 0,
        startSec: 0,
        endSec: 2,
        khmerText: 'សួស្តីទី១',
        vietnameseText: '',
      },
      {
        lineId: 'c2',
        index: 1,
        startSec: 2,
        endSec: 4,
        khmerText: 'សួស្តីទី២',
        vietnameseText: '',
        styleOverride: {
          preset: 'solid_black',
          posY: 0.25,
          textColor: '#FFE600',
          fontFamily: 'Noto Sans Khmer',
        },
      },
    ];

    assert.equal(doesExportNeedBlurScratchCanvas(cuesNoBlur, globalStyle), false);
    assert.deepEqual(collectHardsubExportFonts(cuesNoBlur, globalStyle), [
      'Kantumruy Pro',
      'Noto Sans Khmer',
    ]);

    const cuesWithPerCueBlur: HardsubCue[] = [
      ...cuesNoBlur,
      {
        lineId: 'c3',
        index: 2,
        startSec: 4,
        endSec: 6,
        khmerText: 'សួស្តីទី៣',
        vietnameseText: '',
        styleOverride: {
          preset: 'blur_bar',
          boxHeightPercent: 18,
          fontFamily: 'Battambang',
        },
      },
      {
        lineId: 'c4',
        index: 3,
        startSec: 6,
        endSec: 8,
        khmerText: 'សួស្តីទី៤',
        vietnameseText: '',
        styleOverride: {
          preset: 'full_band',
          bgColor: '#1E293B',
        },
      },
    ];

    assert.equal(doesExportNeedBlurScratchCanvas(cuesWithPerCueBlur, globalStyle), true);
    assert.deepEqual(collectHardsubExportFonts(cuesWithPerCueBlur, globalStyle), [
      'Kantumruy Pro',
      'Noto Sans Khmer',
      'Battambang',
    ]);

    const resolved = resolveHardsubExportCueStyles(cuesWithPerCueBlur, globalStyle);
    assert.equal(resolved[0].style.preset, 'tiktok');
    assert.equal(resolved[0].style.posY, 0.8);
    assert.equal(resolved[1].style.preset, 'solid_black');
    assert.equal(resolved[1].style.posY, 0.25);
    assert.equal(resolved[1].style.textColor, '#FFE600');
    assert.equal(resolved[2].style.preset, 'blur_bar');
    assert.equal(resolved[2].style.boxHeightPercent, 18);
    assert.equal(resolved[3].style.preset, 'full_band');
    assert.equal(resolved[3].style.bgColor, '#1E293B');
  });

  it('locks WebCodecs frame timestamps and trims/zero-pads 44.1kHz & 48kHz audio to match video duration within <40ms', () => {
    const framePlan = computeHardsubFramePlan(12.34, 30);
    assert.equal(framePlan.totalFrames, Math.round(12.34 * 30)); // 370 frames
    assert.equal(framePlan.frameDurationUs, Math.round(1_000_000 / 30));
    assert.equal(computeHardsubFrameTimestampUs(0, 30), 0);
    assert.equal(computeHardsubFrameTimestampUs(30, 30), 1_000_000);

    // 44.1kHz audio longer than video -> trimmed to exact video duration
    const longPlan44 = computeHardsubAudioTimingPlan({
      audioLengthSamples: Math.round(13.0 * 44100),
      sampleRate: 44100,
      targetDurationSec: framePlan.videoDurationSec,
    });
    assert.ok(longPlan44.trimmedSamples > 0);
    assert.equal(longPlan44.paddedSamples, 0);
    assert.ok(longPlan44.audioDurationDeltaSec < 0.04);

    // 48kHz audio shorter than video -> zero-padded to exact video duration
    const shortPlan48 = computeHardsubAudioTimingPlan({
      audioLengthSamples: Math.round(11.5 * 48000),
      sampleRate: 48000,
      targetDurationSec: framePlan.videoDurationSec,
    });
    assert.equal(shortPlan48.trimmedSamples, 0);
    assert.ok(shortPlan48.paddedSamples > 0);
    assert.ok(shortPlan48.audioDurationDeltaSec < 0.04);
    assert.equal(computeHardsubAudioChunkTimestampUs(48000, 48000), 1_000_000);

    // Verify fitPlanarStereoToExactLength zero-pads tail cleanly and trims overshoot cleanly
    const padded = fitPlanarStereoToExactLength(
      new Float32Array([0.5, -0.5]),
      new Float32Array([0.25, -0.25]),
      5
    );
    assert.equal(padded.length, 5);
    assert.deepEqual(Array.from(padded.left), [0.5, -0.5, 0, 0, 0]);
    assert.deepEqual(Array.from(padded.right), [0.25, -0.25, 0, 0, 0]);
  });

  it('adds setpts=PTS-STARTPTS and -vsync cfr -r <targetFps> to buildFfmpegSubtitleOverlayArgs even for original aspect ratio', () => {
    const origArgs = buildFfmpegSubtitleOverlayArgs({
      videoInputPath: 'in.mp4',
      audioInputPath: 'dub.wav',
      overlayFiles: [{ path: 'sub_0.png', startSec: 0.2, endSec: 2.0 }],
      outputPath: 'out.mp4',
      width: 1280,
      height: 720,
      originalVolume: 0,
      dubbedVolume: 1,
      hasOriginalAudio: false,
      exportAspectRatio: 'original',
      targetFps: 25,
    });

    const fc = origArgs[origArgs.indexOf('-filter_complex') + 1];
    assert.ok(fc.includes('setpts=PTS-STARTPTS'));
    assert.ok(fc.includes('aresample=async=1:first_pts=0[aout]'));
    assert.equal(origArgs[origArgs.indexOf('-vsync') + 1], 'cfr');
    assert.equal(origArgs[origArgs.indexOf('-r') + 1], '25');
  });
});

