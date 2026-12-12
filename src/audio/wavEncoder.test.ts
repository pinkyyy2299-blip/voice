import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeWaveformPeaks,
  encodeWav16BitPcm,
  parseGeminiAudioBytes,
} from './wavEncoder';

test('encodeWav16BitPcm writes a valid 44-byte RIFF/WAVE header and clamps samples', () => {
  const left = new Float32Array([0, 0.5, -0.5, 1.5, -1.5]);
  const right = new Float32Array([0, -0.25, 0.25, 1.0, -1.0]);
  const wavBuffer = encodeWav16BitPcm([left, right], 44100);
  const bytes = new Uint8Array(wavBuffer);
  const view = new DataView(wavBuffer);

  assert.equal(bytes.byteLength, 44 + 5 * 2 * 2);
  assert.equal(String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]), 'RIFF');
  assert.equal(String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]), 'WAVE');
  assert.equal(view.getUint16(20, true), 1); // PCM
  assert.equal(view.getUint16(22, true), 2); // Stereo
  assert.equal(view.getUint32(24, true), 44100);
  assert.equal(view.getUint16(34, true), 16); // 16-bit

  // Check clamping on index 3 (+1.5 -> 32767) and index 4 (-1.5 -> -32768)
  const frame3Left = view.getInt16(44 + 3 * 4, true);
  const frame4Left = view.getInt16(44 + 4 * 4, true);
  assert.equal(frame3Left, 32767);
  assert.equal(frame4Left, -32768);
});

test('parseGeminiAudioBytes round-trips WAV files cleanly', () => {
  const original = new Float32Array([0, 0.25, -0.75, 0.5]);
  const wav = encodeWav16BitPcm([original], 24000);
  const parsed = parseGeminiAudioBytes(new Uint8Array(wav));

  assert.equal(parsed.format, 'wav');
  assert.equal(parsed.sampleRate, 24000);
  assert.equal(parsed.channels.length, 1);
  assert.equal(parsed.channels[0].length, 4);
  assert.ok(Math.abs(parsed.channels[0][1] - 0.25) < 0.001);
  assert.ok(Math.abs(parsed.channels[0][2] - -0.75) < 0.001);
});

test('parseGeminiAudioBytes decodes raw headerless 16-bit PCM', () => {
  const raw = new ArrayBuffer(6);
  const view = new DataView(raw);
  view.setInt16(0, 16384, true); // +0.5
  view.setInt16(2, -16384, true); // -0.5
  view.setInt16(4, 0, true);

  const parsed = parseGeminiAudioBytes(new Uint8Array(raw), 24000);
  assert.equal(parsed.format, 'pcm16');
  assert.equal(parsed.sampleRate, 24000);
  assert.equal(parsed.channels[0].length, 3);
  assert.ok(Math.abs(parsed.channels[0][0] - 0.5) < 0.001);
  assert.ok(Math.abs(parsed.channels[0][1] - -0.5) < 0.001);
});

test('computeWaveformPeaks produces normalized bar heights within [0.06, 1]', () => {
  const signal = new Float32Array(200);
  for (let i = 0; i < signal.length; i++) {
    signal[i] = Math.sin((i / 200) * Math.PI) * 0.8;
  }
  const peaks = computeWaveformPeaks(signal, 20);
  assert.equal(peaks.length, 20);
  assert.ok(peaks.every((p) => p >= 0.06 && p <= 1));
  assert.equal(Math.max(...peaks), 1);
});

test('parseGeminiAudioBytes handles streaming RIFF WAV headers with data chunkSize === 0', () => {
  const original = new Float32Array([0.25, -0.5, 0.75, -0.25]);
  const wav = encodeWav16BitPcm([original], 24000);
  const view = new DataView(wav);
  // Simulate streaming RIFF WAV where data chunkSize is 0 (unknown length)
  view.setUint32(40, 0, true);

  const parsed = parseGeminiAudioBytes(new Uint8Array(wav), 24000);
  assert.equal(parsed.format, 'wav');
  assert.equal(parsed.sampleRate, 24000);
  assert.equal(parsed.channels[0].length, 4);
  assert.ok(Math.abs(parsed.channels[0][0] - 0.25) < 0.001);
  assert.ok(Math.abs(parsed.channels[0][2] - 0.75) < 0.001);
});

test('parseGeminiAudioBytes distinguishes 32-bit integer PCM (format 1) from 32-bit IEEE float (format 3)', () => {
  const build32BitWav = (audioFormat: 1 | 3, value: number) => {
    const buf = new ArrayBuffer(44 + 4);
    const view = new DataView(buf);
    const write = (off: number, s: string) => {
      for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
    };
    write(0, 'RIFF');
    view.setUint32(4, 40, true);
    write(8, 'WAVE');
    write(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, audioFormat, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, 24000, true);
    view.setUint32(28, 24000 * 4, true);
    view.setUint16(32, 4, true);
    view.setUint16(34, 32, true);
    write(36, 'data');
    view.setUint32(40, 4, true);
    if (audioFormat === 3) {
      view.setFloat32(44, value, true);
    } else {
      view.setInt32(44, Math.round(value * 2147483648), true);
    }
    return new Uint8Array(buf);
  };

  const intParsed = parseGeminiAudioBytes(build32BitWav(1, 0.5));
  const floatParsed = parseGeminiAudioBytes(build32BitWav(3, -0.25));
  assert.ok(Math.abs(intParsed.channels[0][0] - 0.5) < 0.0001);
  assert.ok(Math.abs(floatParsed.channels[0][0] - -0.25) < 0.0001);
});

