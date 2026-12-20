import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseMp4VideoTrack } from './mp4VideoDemuxer';

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function u32be(val: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, val >>> 0);
  return b;
}

function i32be(val: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setInt32(0, val | 0);
  return b;
}

function u16be(val: number): Uint8Array {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, val & 0xffff);
  return b;
}

function ascii(str: string): Uint8Array {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) {
    out[i] = str.charCodeAt(i);
  }
  return out;
}

function makeBox(type: string, ...payloads: Uint8Array[]): Uint8Array {
  const body = concatBytes(...payloads);
  return concatBytes(u32be(8 + body.byteLength), ascii(type), body);
}

function makeFullBox(type: string, version: number, flags: number, ...payloads: Uint8Array[]): Uint8Array {
  const vf = new Uint8Array([version & 0xff, (flags >> 16) & 0xff, (flags >> 8) & 0xff, flags & 0xff]);
  return makeBox(type, vf, ...payloads);
}

/**
 * Constructs a minimal valid ISO-BMFF MP4 buffer with `ftyp`, `mdat`, and `moov`
 * containing a 1080x1920 25fps H.264 (`avc1.640028`) track with 3 samples, `ctts` B-frame offset,
 * `edts/elst` offset, `stss`, `stsc`, `stsz`, and `stco`.
 */
function buildSyntheticMp4(options?: {
  omitAvcC?: boolean;
  zeroSamplesFragmented?: boolean;
}): Uint8Array {
  const ftyp = makeBox('ftyp', ascii('isom'), u32be(0x200), ascii('isom'), ascii('avc1'));

  const samplePayloads = [
    new Uint8Array([0x00, 0x00, 0x00, 0x04, 0x65, 0x88, 0x84, 0x21]), // 8 bytes IDR
    new Uint8Array([0x00, 0x00, 0x00, 0x03, 0x41, 0x9a, 0x01]),       // 7 bytes P-frame
    new Uint8Array([0x00, 0x00, 0x00, 0x02, 0x01, 0xbb]),             // 6 bytes B-frame
  ];
  const mdatBody = concatBytes(...samplePayloads);
  const mdat = makeBox('mdat', mdatBody);
  const firstSampleOffset = ftyp.byteLength + 8; // right after ftyp + mdat 8-byte header

  const timescale = 25000;
  const sampleDelta = 1000; // 25fps -> 40,000 us per frame
  const totalDurationTicks = sampleDelta * 3; // 0.12s

  // mvhd v0
  const mvhdPayload = new Uint8Array(96);
  const mvhdView = new DataView(mvhdPayload.buffer);
  mvhdView.setUint32(8, 1000); // movie timescale = 1000
  mvhdView.setUint32(12, 120); // movie duration = 120ms
  const mvhd = makeFullBox('mvhd', 0, 0, mvhdPayload);

  // mdhd v0
  const mdhdPayload = new Uint8Array(20);
  const mdhdView = new DataView(mdhdPayload.buffer);
  mdhdView.setUint32(8, timescale);
  mdhdView.setUint32(12, totalDurationTicks);
  const mdhd = makeFullBox('mdhd', 0, 0, mdhdPayload);

  // hdlr (vide)
  const hdlr = makeFullBox('hdlr', 0, 0, u32be(0), ascii('vide'), new Uint8Array(12), ascii('Video\0'));

  // edts -> elst (media_time = 1000 ticks so raw PTS = [1000, 3000, 2000] shifts to [0, 2000, 1000])
  const elst = makeFullBox(
    'elst',
    0,
    0,
    u32be(1), // entryCount
    u32be(120), // segmentDuration (movie timescale)
    i32be(1000), // mediaTime = 1000 track ticks
    u16be(1),
    u16be(0)
  );
  const edts = makeBox('edts', elst);

  // stsd -> avc1 -> avcC
  const avcCBytes = new Uint8Array([0x01, 0x64, 0x00, 0x28, 0xff, 0xe1, 0x00, 0x02, 0x67, 0x64]);
  const avcC = makeBox('avcC', avcCBytes);
  const visualHeader = new Uint8Array(78);
  const visualView = new DataView(visualHeader.buffer);
  // width at byte 24 of visualHeader (= entryStart + 8 + 24 = entryStart + 32)
  visualView.setUint16(24, 1080);
  visualView.setUint16(26, 1920);
  const avc1 = options?.omitAvcC
    ? makeBox('avc1', visualHeader)
    : makeBox('avc1', visualHeader, avcC);
  const stsd = makeFullBox('stsd', 0, 0, u32be(1), avc1);

  // stts: 3 samples, each 1000 ticks
  const stts = makeFullBox('stts', 0, 0, u32be(1), u32be(3), u32be(sampleDelta));

  // ctts v1 (signed): sample0=+1000, sample1=+2000, sample2=0 -> DTS=[0,1000,2000], PTS=[1000,3000,2000]
  const ctts = makeFullBox(
    'ctts',
    1,
    0,
    u32be(3),
    u32be(1), i32be(1000),
    u32be(1), i32be(2000),
    u32be(1), i32be(0)
  );

  // stss: sample 1 (1-based) is keyframe
  const stss = makeFullBox('stss', 0, 0, u32be(1), u32be(1));

  // stsc: chunk 1 has 3 samples
  const stsc = makeFullBox('stsc', 0, 0, u32be(1), u32be(1), u32be(3), u32be(1));

  // stsz
  const stsz = options?.zeroSamplesFragmented
    ? makeFullBox('stsz', 0, 0, u32be(0), u32be(0))
    : makeFullBox(
        'stsz',
        0,
        0,
        u32be(0),
        u32be(3),
        u32be(samplePayloads[0].byteLength),
        u32be(samplePayloads[1].byteLength),
        u32be(samplePayloads[2].byteLength)
      );

  // stco: 1 chunk at firstSampleOffset
  const stco = makeFullBox('stco', 0, 0, u32be(1), u32be(firstSampleOffset));

  const stbl = makeBox('stbl', stsd, stts, ctts, stss, stsc, stsz, stco);
  const minf = makeBox('minf', stbl);
  const mdia = makeBox('mdia', mdhd, hdlr, minf);
  const trak = makeBox('trak', edts, mdia);
  const moovChildren = options?.zeroSamplesFragmented
    ? [mvhd, trak, makeBox('mvex', new Uint8Array(8))]
    : [mvhd, trak];
  const moov = makeBox('moov', ...moovChildren);

  return concatBytes(ftyp, mdat, moov);
}

describe('mp4VideoDemuxer (parseMp4VideoTrack)', () => {
  it('parses a minimal ISO-BMFF MP4 with avcC, stts, ctts, edts/elst, stss, stsc, stsz, and stco accurately', () => {
    const mp4Bytes = buildSyntheticMp4();
    const track = parseMp4VideoTrack(mp4Bytes);

    assert.ok(track, 'Expected synthetic MP4 to parse cleanly');
    assert.equal(track.codec, 'avc1.640028');
    assert.equal(track.width, 1080);
    assert.equal(track.height, 1920);
    assert.ok(Math.abs(track.durationSec - 0.12) < 0.0001);
    assert.ok(Math.abs(track.avgFps - 25) < 0.01);
    assert.equal(track.description.byteLength, 10);
    assert.equal(track.samples.length, 3);

    // Sample sizes and sequential offsets in mdat
    assert.equal(track.samples[0].size, 8);
    assert.equal(track.samples[1].size, 7);
    assert.equal(track.samples[2].size, 6);
    assert.equal(track.samples[1].offset, track.samples[0].offset + 8);
    assert.equal(track.samples[2].offset, track.samples[1].offset + 7);

    // Keyframe flags from stss
    assert.equal(track.samples[0].isKeyFrame, true);
    assert.equal(track.samples[1].isKeyFrame, false);
    assert.equal(track.samples[2].isKeyFrame, false);

    // Presentation timestamps: DTS=[0,1000,2000] + CTTS=[1000,2000,0] - ELST(1000) = [0, 2000, 1000] ticks @ 25000Hz
    // -> [0us, 80000us, 40000us]
    assert.equal(track.samples[0].timestampUs, 0);
    assert.equal(track.samples[1].timestampUs, 80_000);
    assert.equal(track.samples[2].timestampUs, 40_000);
    assert.equal(track.samples[0].durationUs, 40_000);

    // Verify extracted bytes match original sample payload
    const firstSlice = mp4Bytes.subarray(
      track.samples[0].offset,
      track.samples[0].offset + track.samples[0].size
    );
    assert.equal(firstSlice[4], 0x65);
  });

  it('returns null safely for non-MP4 (WebM/garbage/empty), fragmented MP4 without stsz samples, and missing avcC', () => {
    // EBML / WebM header
    const webmHeader = new Uint8Array(64);
    webmHeader.set([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01], 0);
    assert.equal(parseMp4VideoTrack(webmHeader), null);

    // Garbage / empty buffers
    assert.equal(parseMp4VideoTrack(new Uint8Array(0)), null);
    assert.equal(parseMp4VideoTrack(new Uint8Array([1, 2, 3, 4, 5])), null);
    assert.equal(parseMp4VideoTrack(new Uint8Array(128).fill(0xaa)), null);

    // Fragmented MP4 with mvex and 0 samples in stsz
    assert.equal(parseMp4VideoTrack(buildSyntheticMp4({ zeroSamplesFragmented: true })), null);

    // MP4 missing avcC box
    assert.equal(parseMp4VideoTrack(buildSyntheticMp4({ omitAvcC: true })), null);
  });
});
