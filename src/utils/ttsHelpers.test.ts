import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSilentWavBase64,
  ensureWavBytes,
  hasPronounceableContent,
  isRiffWavBytes,
  parsePcmSampleRateFromMime,
  resolveSafeTtsVoice,
  sanitizeTtsText,
  wrapPcm16AsWavBytes,
} from './ttsHelpers';

test('resolveSafeTtsVoice preserves valid voices and falls back by gender (Puck male, Kore female)', () => {
  assert.equal(resolveSafeTtsVoice('Zephyr', 'male'), 'Zephyr');
  assert.equal(resolveSafeTtsVoice('Orus', 'female'), 'Orus');
  assert.equal(resolveSafeTtsVoice('InvalidVoice', 'male'), 'Puck');
  assert.equal(resolveSafeTtsVoice('', 'Nam'), 'Puck');
  assert.equal(resolveSafeTtsVoice('Unknown', 'female'), 'Kore');
  assert.equal(resolveSafeTtsVoice(undefined, 'Nữ'), 'Kore');
  assert.equal(resolveSafeTtsVoice(null, undefined), 'Kore');
});

test('sanitizeTtsText strips stage directions, markdown, invisible unicode while keeping Khmer text intact', () => {
  const dirty = '\uFEFF**សួស្តី** [nhạc nền] (cười nhẹ) #បងប្អូន\u200B `ទាំងអស់គ្នា`!!!!';
  const cleaned = sanitizeTtsText(dirty);
  assert.equal(cleaned, 'សួស្តី បងប្អូន ទាំងអស់គ្នា!');
  assert.equal(hasPronounceableContent(cleaned), true);
});

test('hasPronounceableContent returns false for stage notes or punctuation-only lines', () => {
  assert.equal(hasPronounceableContent(sanitizeTtsText('[music] (tiếng cười) ... ***')), false);
  assert.equal(hasPronounceableContent(sanitizeTtsText('   \u200B\uFEFF ---  ')), false);
  assert.equal(hasPronounceableContent(sanitizeTtsText('បាទ')), true);
});

test('ensureWavBytes wraps raw PCM16 with valid 44-byte RIFF/WAVE header and passes through existing WAV', () => {
  const rawPcm = new Uint8Array(200); // 100 samples of 16-bit mono PCM
  assert.equal(isRiffWavBytes(rawPcm), false);

  const wrapped = ensureWavBytes(rawPcm, 'audio/L16;codec=pcm;rate=24000');
  assert.equal(wrapped.wasRawPcm, true);
  assert.equal(wrapped.sampleRate, 24000);
  assert.equal(wrapped.mimeType, 'audio/wav');
  assert.equal(wrapped.wavBytes.byteLength, 44 + 200);
  assert.equal(isRiffWavBytes(wrapped.wavBytes), true);

  // Passing an already-valid WAV buffer should NOT double-wrap
  const passThrough = ensureWavBytes(wrapped.wavBytes, 'audio/wav');
  assert.equal(passThrough.wasRawPcm, false);
  assert.equal(passThrough.wavBytes.byteLength, 244);
  assert.equal(isRiffWavBytes(passThrough.wavBytes), true);
});

test('createSilentWavBase64 generates valid RIFF/WAVE silent audio matching duration', () => {
  const b64 = createSilentWavBase64(0.5, 24000);
  const bytes = new Uint8Array(Buffer.from(b64, 'base64'));
  assert.equal(isRiffWavBytes(bytes), true);
  // 0.5s * 24000 samples * 2 bytes + 44 header = 24044 bytes
  assert.equal(bytes.byteLength, 44 + 12000 * 2);
});

test('parsePcmSampleRateFromMime parses rate parameter and falls back cleanly', () => {
  assert.equal(parsePcmSampleRateFromMime('audio/L16;codec=pcm;rate=16000', 24000), 16000);
  assert.equal(parsePcmSampleRateFromMime('audio/wav', 24000), 24000);
  assert.equal(wrapPcm16AsWavBytes(new Uint8Array(5), 24000).byteLength, 48); // odd byte trimmed to even 4 + 44
});
