/**
 * Pure PCM/WAV encoding, decoding, and waveform peak computation utilities.
 * Produces standard 16-bit PCM RIFF/WAVE files compatible with CapCut, Premiere,
 * macOS, Windows, iOS, and Android.
 */

const IS_LITTLE_ENDIAN = (() => {
  const probe = new Uint16Array([0x00ff]);
  return new Uint8Array(probe.buffer)[0] === 0xff;
})();

export function encodeWav16BitPcm(
  channels: Float32Array[],
  sampleRate: number
): ArrayBuffer {
  const numChannels = Math.max(1, channels.length);
  const numFrames = channels[0]?.length ?? 0;
  const bitsPerSample = 16;
  const bytesPerSample = bitsPerSample / 8;
  const blockAlign = numChannels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataSize = numFrames * blockAlign;

  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  // RIFF chunk descriptor
  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(view, 8, 'WAVE');

  // fmt sub-chunk
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true); // PCM sub-chunk size
  view.setUint16(20, 1, true); // AudioFormat = 1 (PCM)
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);

  // data sub-chunk
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataSize, true);

  if (IS_LITTLE_ENDIAN) {
    const pcmOut = new Int16Array(buffer, 44, numFrames * numChannels);
    if (numChannels === 1) {
      const ch0 = channels[0];
      for (let i = 0; i < numFrames; i++) {
        const raw = ch0[i];
        const s = Number.isFinite(raw) ? raw : 0;
        const clamped = s <= -1 ? -1 : s >= 1 ? 1 : s;
        pcmOut[i] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
      }
    } else if (numChannels === 2) {
      const ch0 = channels[0];
      const ch1 = channels[1];
      let outIdx = 0;
      for (let i = 0; i < numFrames; i++) {
        const raw0 = ch0[i];
        const s0 = Number.isFinite(raw0) ? raw0 : 0;
        const c0 = s0 <= -1 ? -1 : s0 >= 1 ? 1 : s0;
        pcmOut[outIdx++] = c0 < 0 ? Math.round(c0 * 0x8000) : Math.round(c0 * 0x7fff);

        const raw1 = ch1[i];
        const s1 = Number.isFinite(raw1) ? raw1 : 0;
        const c1 = s1 <= -1 ? -1 : s1 >= 1 ? 1 : s1;
        pcmOut[outIdx++] = c1 < 0 ? Math.round(c1 * 0x8000) : Math.round(c1 * 0x7fff);
      }
    } else {
      let outIdx = 0;
      for (let i = 0; i < numFrames; i++) {
        for (let ch = 0; ch < numChannels; ch++) {
          const raw = channels[ch][i] ?? 0;
          const s = Number.isFinite(raw) ? raw : 0;
          const clamped = s <= -1 ? -1 : s >= 1 ? 1 : s;
          pcmOut[outIdx++] =
            clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
        }
      }
    }
    return buffer;
  }

  let offset = 44;
  for (let i = 0; i < numFrames; i++) {
    for (let ch = 0; ch < numChannels; ch++) {
      const raw = channels[ch][i] ?? 0;
      const sample = Number.isFinite(raw) ? raw : 0;
      const clamped = Math.max(-1, Math.min(1, sample));
      const int16 = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
      view.setInt16(offset, int16, true);
      offset += 2;
    }
  }

  return buffer;
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}

export function audioBufferToWavBlob(buffer: AudioBuffer): Blob {
  const channels: Float32Array[] = [];
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    channels.push(buffer.getChannelData(ch));
  }
  const wavArrayBuffer = encodeWav16BitPcm(channels, buffer.sampleRate);
  return new Blob([wavArrayBuffer], { type: 'audio/wav' });
}

export function base64ToUint8Array(base64: string): Uint8Array {
  const cleaned = base64.replace(/^data:[^;]+;base64,/, '').trim();
  if (typeof atob === 'function') {
    const binary = atob(cleaned);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }
  return Uint8Array.from(Buffer.from(cleaned, 'base64'));
}

export interface ParsedAudioPayload {
  channels: Float32Array[];
  sampleRate: number;
  format: 'wav' | 'pcm16';
}

/**
 * Decodes either a RIFF/WAVE 16-bit PCM file (default from Gemini 3.8 unary TTS)
 * OR raw headerless 16-bit little-endian mono PCM (24kHz) into normalized Float32 channels.
 */
export function parseGeminiAudioBytes(
  bytes: Uint8Array,
  defaultSampleRate = 24000
): ParsedAudioPayload {
  const isRiff =
    bytes.byteLength >= 44 &&
    bytes[0] === 0x52 && // R
    bytes[1] === 0x49 && // I
    bytes[2] === 0x46 && // F
    bytes[3] === 0x46 && // F
    bytes[8] === 0x57 && // W
    bytes[9] === 0x41 && // A
    bytes[10] === 0x56 && // V
    bytes[11] === 0x45; // E

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  if (isRiff) {
    let audioFormat = 1;
    let numChannels = 1;
    let sampleRate = defaultSampleRate;
    let bitsPerSample = 16;
    let dataOffset = 44;
    let dataSize = bytes.byteLength - 44;

    let cursor = 12;
    while (cursor + 8 <= bytes.byteLength) {
      const chunkId = String.fromCharCode(
        bytes[cursor],
        bytes[cursor + 1],
        bytes[cursor + 2],
        bytes[cursor + 3]
      );
      const chunkSize = view.getUint32(cursor + 4, true);
      const chunkStart = cursor + 8;

      if (chunkId === 'fmt ' && chunkSize >= 16 && chunkStart + 16 <= bytes.byteLength) {
        audioFormat = view.getUint16(chunkStart, true);
        numChannels = view.getUint16(chunkStart + 2, true);
        sampleRate = view.getUint32(chunkStart + 4, true);
        bitsPerSample = view.getUint16(chunkStart + 14, true);
      } else if (chunkId === 'data') {
        dataOffset = chunkStart;
        const remaining = Math.max(0, bytes.byteLength - chunkStart);
        dataSize =
          chunkSize > 0 && chunkSize < 0x7fffffff
            ? Math.min(chunkSize, remaining)
            : remaining;
        break;
      }

      cursor = chunkStart + chunkSize + (chunkSize % 2);
    }

    const safeChannels = Math.max(1, numChannels);
    const bytesPerSample = Math.max(1, Math.floor(bitsPerSample / 8));
    const totalFrames = Math.floor(dataSize / (safeChannels * bytesPerSample));
    const channels: Float32Array[] = Array.from(
      { length: safeChannels },
      () => new Float32Array(totalFrames)
    );

    let offset = dataOffset;
    for (let i = 0; i < totalFrames; i++) {
      for (let ch = 0; ch < safeChannels; ch++) {
        if (offset + bytesPerSample > bytes.byteLength) break;
        if (bitsPerSample === 16) {
          channels[ch][i] = view.getInt16(offset, true) / 32768;
          offset += 2;
        } else if (bitsPerSample === 8) {
          channels[ch][i] = (view.getUint8(offset) - 128) / 128;
          offset += 1;
        } else if (bitsPerSample === 24) {
          const b0 = view.getUint8(offset);
          const b1 = view.getUint8(offset + 1);
          const b2 = view.getInt8(offset + 2);
          channels[ch][i] = ((b2 << 16) | (b1 << 8) | b0) / 8388608;
          offset += 3;
        } else if (bitsPerSample === 32) {
          channels[ch][i] =
            audioFormat === 3
              ? view.getFloat32(offset, true)
              : view.getInt32(offset, true) / 2147483648;
          offset += 4;
        } else {
          offset += bytesPerSample;
        }
      }
    }

    return { channels, sampleRate: Math.max(8000, sampleRate || defaultSampleRate), format: 'wav' };
  }

  // Fallback: Raw 16-bit little-endian mono PCM
  const sampleCount = Math.floor(bytes.byteLength / 2);
  const pcm = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    pcm[i] = view.getInt16(i * 2, true) / 32768;
  }
  return { channels: [pcm], sampleRate: defaultSampleRate, format: 'pcm16' };
}

export function computeWaveformPeaks(
  channelData: Float32Array,
  barCount = 96
): number[] {
  if (!channelData || channelData.length === 0 || barCount <= 0) {
    return Array.from({ length: Math.max(1, barCount) }, () => 0.08);
  }
  const blockSize = Math.max(1, Math.floor(channelData.length / barCount));
  const peaks: number[] = [];
  let maxPeak = 0.001;

  for (let i = 0; i < barCount; i++) {
    const start = i * blockSize;
    const end = Math.min(channelData.length, start + blockSize);
    let peak = 0;
    for (let j = start; j < end; j++) {
      const abs = Math.abs(channelData[j]);
      if (abs > peak) peak = abs;
    }
    peaks.push(peak);
    if (peak > maxPeak) maxPeak = peak;
  }

  return peaks.map((p) => {
    const normalized = p / maxPeak;
    return Number(Math.max(0.06, Math.min(1, normalized)).toFixed(3));
  });
}
