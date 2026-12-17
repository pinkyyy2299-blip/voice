import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildFfmpegSubtitleOverlayArgs,
  canUseOnePassWebCodecsMux,
  computeSafeHardsubDimensions,
  computeTargetExportDimensions,
  pickHardsubEncoderBitrate,
} from './hardsubExporter';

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
});
