/**
 * Pure silence-trimming utility for TTS voice clips.
 * Scans PCM amplitude across channels to strip leading and trailing silence
 * below `threshold` (~0.01), eliminating the 0.3s–0.5s dead-air lag commonly
 * introduced by generative TTS models so voices hit video timestamps precisely.
 */

export interface SpeechTrimBounds {
  startFrame: number;
  endFrame: number; // exclusive
  trimmedFrames: number;
  trimmedLeadingSec: number;
  trimmedTrailingSec: number;
}

export interface SpeechTrimOptions {
  threshold?: number; // linear amplitude threshold (default 0.01)
  padStartSec?: number; // tiny natural attack pad (default 0.015s)
  padEndSec?: number; // tiny natural tail pad (default 0.03s)
  minDurationSec?: number; // fallback minimum length if buffer is near-silent
}

export function findSpeechTrimBounds(
  channels: Float32Array[],
  sampleRate: number,
  options: SpeechTrimOptions = {}
): SpeechTrimBounds {
  const frameCount = channels[0]?.length ?? 0;
  if (frameCount === 0 || sampleRate <= 0) {
    return {
      startFrame: 0,
      endFrame: 0,
      trimmedFrames: 0,
      trimmedLeadingSec: 0,
      trimmedTrailingSec: 0,
    };
  }

  const threshold = options.threshold ?? 0.01;
  const padStartFrames = Math.max(0, Math.round((options.padStartSec ?? 0.015) * sampleRate));
  const padEndFrames = Math.max(0, Math.round((options.padEndSec ?? 0.03) * sampleRate));
  const minFrames = Math.min(
    frameCount,
    Math.max(1, Math.round((options.minDurationSec ?? 0.12) * sampleRate))
  );

  let firstLoud = -1;
  let lastLoud = -1;

  if (channels.length === 1) {
    const ch0 = channels[0];
    for (let i = 0; i < frameCount; i++) {
      const v = ch0[i];
      if (v >= threshold || v <= -threshold) {
        firstLoud = i;
        break;
      }
    }
    if (firstLoud !== -1) {
      for (let i = frameCount - 1; i >= firstLoud; i--) {
        const v = ch0[i];
        if (v >= threshold || v <= -threshold) {
          lastLoud = i;
          break;
        }
      }
    }
  } else {
    // Scan forward for first frame exceeding amplitude threshold across any channel
    for (let i = 0; i < frameCount; i++) {
      let peak = 0;
      for (let ch = 0; ch < channels.length; ch++) {
        const v = Math.abs(channels[ch][i] ?? 0);
        if (v > peak) peak = v;
      }
      if (peak >= threshold) {
        firstLoud = i;
        break;
      }
    }

    if (firstLoud !== -1) {
      // Scan backward for last frame exceeding amplitude threshold
      for (let i = frameCount - 1; i >= firstLoud; i--) {
        let peak = 0;
        for (let ch = 0; ch < channels.length; ch++) {
          const v = Math.abs(channels[ch][i] ?? 0);
          if (v > peak) peak = v;
        }
        if (peak >= threshold) {
          lastLoud = i;
          break;
        }
      }
    }
  }

  if (firstLoud === -1) {
    // Buffer is completely below threshold — preserve original slice safely
    return {
      startFrame: 0,
      endFrame: frameCount,
      trimmedFrames: frameCount,
      trimmedLeadingSec: 0,
      trimmedTrailingSec: 0,
    };
  }

  let startFrame = Math.max(0, firstLoud - padStartFrames);
  let endFrame = Math.min(frameCount, lastLoud + 1 + padEndFrames);
  if (endFrame - startFrame < minFrames) {
    endFrame = Math.min(frameCount, startFrame + minFrames);
    if (endFrame - startFrame < minFrames) {
      startFrame = Math.max(0, endFrame - minFrames);
    }
  }

  const trimmedFrames = Math.max(1, endFrame - startFrame);
  return {
    startFrame,
    endFrame,
    trimmedFrames,
    trimmedLeadingSec: startFrame / sampleRate,
    trimmedTrailingSec: (frameCount - endFrame) / sampleRate,
  };
}

function createFastAudioBuffer(
  numChannels: number,
  length: number,
  sampleRate: number
): AudioBuffer {
  if (typeof AudioBuffer === 'function') {
    try {
      return new AudioBuffer({
        numberOfChannels: numChannels,
        length,
        sampleRate,
      });
    } catch {
      // Fallback to OfflineAudioContext if AudioBuffer constructor is restricted
    }
  }
  const outCtx = new OfflineAudioContext(numChannels, length, sampleRate);
  return outCtx.createBuffer(numChannels, length, sampleRate);
}

/**
 * Returns a new AudioBuffer trimmed tightly to active speech with a 4ms edge micro-fade
 * using zero-extra-copy `subarray` writes so there are zero boundary clicks or extra GC allocations.
 */
export function trimAudioBufferSilence(
  buffer: AudioBuffer,
  options: SpeechTrimOptions = {}
): AudioBuffer {
  const numChannels = Math.max(1, buffer.numberOfChannels);
  const channels: Float32Array[] = [];
  for (let ch = 0; ch < numChannels; ch++) {
    channels.push(buffer.getChannelData(ch));
  }

  const bounds = findSpeechTrimBounds(channels, buffer.sampleRate, options);
  if (bounds.startFrame === 0 && bounds.endFrame === buffer.length) {
    return buffer;
  }

  const trimmed = createFastAudioBuffer(
    numChannels,
    bounds.trimmedFrames,
    buffer.sampleRate
  );

  const fadeFrames = Math.min(
    Math.floor(buffer.sampleRate * 0.004),
    Math.floor(bounds.trimmedFrames / 4)
  );

  for (let ch = 0; ch < numChannels; ch++) {
    const dest = trimmed.getChannelData(ch);
    dest.set(channels[ch].subarray(bounds.startFrame, bounds.endFrame));
    const len = dest.length;
    for (let i = 0; i < fadeFrames; i++) {
      const ratio = i / fadeFrames;
      dest[i] *= ratio;
      dest[len - 1 - i] *= ratio;
    }
  }

  return trimmed;
}
