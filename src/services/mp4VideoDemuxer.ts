/**
 * Zero-dependency ISO-BMFF (MP4/MOV) video track demuxer for WebCodecs `VideoDecoder`.
 *
 * Parses standard non-fragmented MP4 container boxes:
 *   `moov -> mvhd, trak[vide] -> (tkhd, edts/elst, mdia -> mdhd, hdlr, minf/stbl -> stsd[avc1|avc3|hvc1|hev1 + avcC|hvcC], stts, ctts[v0|v1], stss, stsc, stsz|stz2, stco|co64)`
 *
 * Returns `null` safely for fragmented MP4s without `stsz` samples, missing codec
 * configuration (`avcC`/`hvcC`), WebM/MKV/non-MP4 buffers, or malformed structures
 * so callers can seamlessly fall back to `<video>` seek decoding.
 */

export interface Mp4VideoSample {
  offset: number;
  size: number;
  timestampUs: number;
  durationUs: number;
  isKeyFrame: boolean;
}

export interface ParsedMp4VideoTrack {
  codec: string;
  description: Uint8Array;
  width: number;
  height: number;
  durationSec: number;
  avgFps: number;
  rotationDeg?: 0 | 90 | 180 | 270;
  samples: Mp4VideoSample[];
}

interface Mp4Box {
  type: string;
  start: number;
  payloadStart: number;
  end: number;
}

function readFourCc(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3]
  );
}

function readUint64(view: DataView, offset: number): number {
  const hi = view.getUint32(offset);
  const lo = view.getUint32(offset + 4);
  return hi * 4294967296 + lo;
}

function readInt64(view: DataView, offset: number): number {
  const hi = view.getInt32(offset);
  const lo = view.getUint32(offset + 4);
  return hi * 4294967296 + lo;
}

function hex2(value: number): string {
  return (value & 0xff).toString(16).padStart(2, '0');
}

function readBoxes(
  bytes: Uint8Array,
  view: DataView,
  start: number,
  end: number
): Mp4Box[] {
  const boxes: Mp4Box[] = [];
  let offset = start;
  const limit = Math.min(end, bytes.byteLength);

  while (offset + 8 <= limit) {
    const rawSize = view.getUint32(offset);
    const type = readFourCc(bytes, offset + 4);
    let boxSize = rawSize;
    let headerSize = 8;

    if (rawSize === 1) {
      if (offset + 16 > limit) break;
      boxSize = readUint64(view, offset + 8);
      headerSize = 16;
    } else if (rawSize === 0) {
      boxSize = limit - offset;
    }

    if (!Number.isFinite(boxSize) || boxSize < headerSize || offset + boxSize > limit) {
      break;
    }

    const boxEnd = offset + boxSize;
    boxes.push({
      type,
      start: offset,
      payloadStart: offset + headerSize,
      end: boxEnd,
    });
    offset = boxEnd;
  }

  return boxes;
}

function findBox(boxes: Mp4Box[], type: string): Mp4Box | undefined {
  return boxes.find((b) => b.type === type);
}

function parseTkhdRotation(view: DataView, tkhd: Mp4Box): 0 | 90 | 180 | 270 {
  const p = tkhd.payloadStart;
  if (p + 4 > tkhd.end) return 0;
  const version = view.getUint8(p);
  // tkhd matrix starts at offset 40 (v0) or 52 (v1) from fullbox start (version/flags)
  const matrixOffset = p + (version === 1 ? 52 : 40);
  if (matrixOffset + 16 > tkhd.end) return 0;

  // 3x3 fixed-point matrix: [a, b, u, c, d, v, tx, ty, w] where a,b,c,d are 16.16 signed fixed-point
  const a = view.getInt32(matrixOffset) / 65536;
  const b = view.getInt32(matrixOffset + 4) / 65536;
  const c = view.getInt32(matrixOffset + 12) / 65536;
  const d = view.getInt32(matrixOffset + 16) / 65536;

  // All-zero matrix in minimal headers -> treat as identity (0 deg)
  if (Math.abs(a) < 0.01 && Math.abs(b) < 0.01 && Math.abs(c) < 0.01 && Math.abs(d) < 0.01) {
    return 0;
  }
  const angle = Math.round((Math.atan2(b, a) * 180) / Math.PI);
  const normalized = ((angle % 360) + 360) % 360;
  if (normalized >= 45 && normalized < 135) return 90;
  if (normalized >= 135 && normalized < 225) return 180;
  if (normalized >= 225 && normalized < 315) return 270;
  return 0;
}

function buildHevcCodecString(entryType: string, hvcc: Uint8Array): string | null {
  if (hvcc.byteLength < 13) return null;
  const profileByte = hvcc[1];
  const profileSpace = (profileByte >> 6) & 0x03;
  const tierFlag = (profileByte >> 5) & 0x01;
  const profileIdc = profileByte & 0x1f;
  const spacePrefix = ['', 'A', 'B', 'C'][profileSpace] ?? '';

  // Reverse 32-bit general_profile_compatibility_flags per ISO/IEC 14496-15 E.3
  const rawCompat =
    ((hvcc[2] << 24) | (hvcc[3] << 16) | (hvcc[4] << 8) | hvcc[5]) >>> 0;
  let reversedCompat = 0;
  for (let i = 0; i < 32; i++) {
    reversedCompat = ((reversedCompat << 1) | ((rawCompat >>> i) & 1)) >>> 0;
  }
  const compatHex = reversedCompat.toString(16).toUpperCase();
  const tierChar = tierFlag ? 'H' : 'L';
  const levelIdc = hvcc[12];

  const constraints: string[] = [];
  let lastNonZero = -1;
  for (let i = 0; i < 6; i++) {
    if (hvcc[6 + i] !== 0) lastNonZero = i;
  }
  for (let i = 0; i <= lastNonZero; i++) {
    constraints.push(hvcc[6 + i].toString(16).toUpperCase());
  }

  const base = `${entryType}.${spacePrefix}${profileIdc}.${compatHex}.${tierChar}${levelIdc}`;
  return constraints.length > 0 ? `${base}.${constraints.join('.')}` : base;
}

function parseStsdVideoEntry(
  bytes: Uint8Array,
  view: DataView,
  stsd: Mp4Box
): { codec: string; description: Uint8Array; width: number; height: number } | null {
  const p = stsd.payloadStart;
  if (p + 8 > stsd.end) return null;
  const entryCount = view.getUint32(p + 4);
  if (entryCount < 1) return null;

  const entries = readBoxes(bytes, view, p + 8, stsd.end);
  for (const entry of entries) {
    if (
      entry.type !== 'avc1' &&
      entry.type !== 'avc3' &&
      entry.type !== 'hvc1' &&
      entry.type !== 'hev1'
    ) {
      continue;
    }
    // VisualSampleEntry fixed header is 78 bytes after 8-byte box header (total 86 bytes from entry.start)
    if (entry.start + 86 > entry.end) continue;
    const width = view.getUint16(entry.start + 32);
    const height = view.getUint16(entry.start + 34);
    const childBoxes = readBoxes(bytes, view, entry.start + 86, entry.end);

    if (entry.type === 'avc1' || entry.type === 'avc3') {
      const avcC = findBox(childBoxes, 'avcC');
      if (!avcC || avcC.end - avcC.payloadStart < 4) return null;
      const description = bytes.slice(avcC.payloadStart, avcC.end);
      const codec = `${entry.type}.${hex2(description[1])}${hex2(description[2])}${hex2(description[3])}`;
      return { codec, description, width, height };
    }

    const hvcC = findBox(childBoxes, 'hvcC');
    if (!hvcC || hvcC.end - hvcC.payloadStart < 13) return null;
    const description = bytes.slice(hvcC.payloadStart, hvcC.end);
    const codec = buildHevcCodecString(entry.type, description);
    if (!codec) return null;
    return { codec, description, width, height };
  }

  return null;
}

function parseStszOrStz2(view: DataView, stblChildren: Mp4Box[]): Uint32Array | null {
  const stsz = findBox(stblChildren, 'stsz');
  if (stsz) {
    const p = stsz.payloadStart;
    if (p + 12 > stsz.end) return null;
    const uniformSize = view.getUint32(p + 4);
    const sampleCount = view.getUint32(p + 8);
    if (sampleCount === 0) return null;
    const sizes = new Uint32Array(sampleCount);
    if (uniformSize > 0) {
      sizes.fill(uniformSize);
      return sizes;
    }
    if (p + 12 + sampleCount * 4 > stsz.end) return null;
    for (let i = 0; i < sampleCount; i++) {
      sizes[i] = view.getUint32(p + 12 + i * 4);
    }
    return sizes;
  }

  const stz2 = findBox(stblChildren, 'stz2');
  if (stz2) {
    const p = stz2.payloadStart;
    if (p + 12 > stz2.end) return null;
    const fieldSize = view.getUint8(p + 7);
    const sampleCount = view.getUint32(p + 8);
    if (sampleCount === 0) return null;
    const sizes = new Uint32Array(sampleCount);
    if (fieldSize === 16) {
      if (p + 12 + sampleCount * 2 > stz2.end) return null;
      for (let i = 0; i < sampleCount; i++) {
        sizes[i] = view.getUint16(p + 12 + i * 2);
      }
      return sizes;
    }
    if (fieldSize === 8) {
      if (p + 12 + sampleCount > stz2.end) return null;
      for (let i = 0; i < sampleCount; i++) {
        sizes[i] = view.getUint8(p + 12 + i);
      }
      return sizes;
    }
    if (fieldSize === 4) {
      const neededBytes = Math.ceil(sampleCount / 2);
      if (p + 12 + neededBytes > stz2.end) return null;
      for (let i = 0; i < sampleCount; i++) {
        const byteVal = view.getUint8(p + 12 + (i >> 1));
        sizes[i] = i % 2 === 0 ? (byteVal >> 4) & 0x0f : byteVal & 0x0f;
      }
      return sizes;
    }
  }

  return null;
}

function parseChunkOffsets(view: DataView, stblChildren: Mp4Box[]): number[] | null {
  const stco = findBox(stblChildren, 'stco');
  if (stco) {
    const p = stco.payloadStart;
    if (p + 8 > stco.end) return null;
    const count = view.getUint32(p + 4);
    if (count === 0 || p + 8 + count * 4 > stco.end) return null;
    const offsets: number[] = new Array(count);
    for (let i = 0; i < count; i++) {
      offsets[i] = view.getUint32(p + 8 + i * 4);
    }
    return offsets;
  }

  const co64 = findBox(stblChildren, 'co64');
  if (co64) {
    const p = co64.payloadStart;
    if (p + 8 > co64.end) return null;
    const count = view.getUint32(p + 4);
    if (count === 0 || p + 8 + count * 8 > co64.end) return null;
    const offsets: number[] = new Array(count);
    for (let i = 0; i < count; i++) {
      offsets[i] = readUint64(view, p + 8 + i * 8);
    }
    return offsets;
  }

  return null;
}

function parseElstOffsetTicks(
  bytes: Uint8Array,
  view: DataView,
  trakChildren: Mp4Box[],
  movieTimescale: number,
  trackTimescale: number
): { elstMediaTimeOffset: number; emptyEditDelayTicks: number } {
  const edts = findBox(trakChildren, 'edts');
  if (!edts) return { elstMediaTimeOffset: 0, emptyEditDelayTicks: 0 };
  const edtsChildren = readBoxes(bytes, view, edts.payloadStart, edts.end);
  const elst = findBox(edtsChildren, 'elst');
  if (!elst || elst.payloadStart + 8 > elst.end) {
    return { elstMediaTimeOffset: 0, emptyEditDelayTicks: 0 };
  }

  const p = elst.payloadStart;
  const version = view.getUint8(p);
  const entryCount = view.getUint32(p + 4);
  const entrySize = version === 1 ? 20 : 12;
  let offset = p + 8;

  let emptyEditDelayTicks = 0;
  let elstMediaTimeOffset = 0;

  for (let i = 0; i < entryCount && offset + entrySize <= elst.end; i++) {
    const segDur = version === 1 ? readUint64(view, offset) : view.getUint32(offset);
    const mediaTime = version === 1 ? readInt64(view, offset + 8) : view.getInt32(offset + 4);
    offset += entrySize;

    if (mediaTime === -1) {
      if (movieTimescale > 0 && segDur > 0) {
        emptyEditDelayTicks += Math.round((segDur * trackTimescale) / movieTimescale);
      }
      continue;
    }
    if (mediaTime >= 0) {
      elstMediaTimeOffset = mediaTime;
      break;
    }
  }

  return { elstMediaTimeOffset, emptyEditDelayTicks };
}

/**
 * Parses the primary video track from a standard ISO-BMFF MP4 buffer into sample byte ranges,
 * WebCodecs codec/description, dimensions, average FPS, and normalized presentation timestamps.
 */
export function parseMp4VideoTrack(
  buffer: ArrayBuffer | Uint8Array
): ParsedMp4VideoTrack | null {
  try {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    if (bytes.byteLength < 32) return null;

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const topBoxes = readBoxes(bytes, view, 0, bytes.byteLength);
    if (topBoxes.length === 0) return null;

    const moov = findBox(topBoxes, 'moov');
    if (!moov) return null;

    const moovChildren = readBoxes(bytes, view, moov.payloadStart, moov.end);
    let movieTimescale = 1000;
    const mvhd = findBox(moovChildren, 'mvhd');
    if (mvhd && mvhd.payloadStart + 20 <= mvhd.end) {
      const mvhdVer = view.getUint8(mvhd.payloadStart);
      if (mvhdVer === 1 && mvhd.payloadStart + 24 <= mvhd.end) {
        movieTimescale = view.getUint32(mvhd.payloadStart + 20) || 1000;
      } else if (mvhdVer === 0) {
        movieTimescale = view.getUint32(mvhd.payloadStart + 12) || 1000;
      }
    }

    const trakBoxes = moovChildren.filter((b) => b.type === 'trak');
    for (const trak of trakBoxes) {
      const trakChildren = readBoxes(bytes, view, trak.payloadStart, trak.end);
      const mdia = findBox(trakChildren, 'mdia');
      if (!mdia) continue;

      const mdiaChildren = readBoxes(bytes, view, mdia.payloadStart, mdia.end);
      const hdlr = findBox(mdiaChildren, 'hdlr');
      if (!hdlr || hdlr.payloadStart + 12 > hdlr.end) continue;
      const handlerType = readFourCc(bytes, hdlr.payloadStart + 8);
      if (handlerType !== 'vide') continue;

      const mdhd = findBox(mdiaChildren, 'mdhd');
      if (!mdhd || mdhd.payloadStart + 20 > mdhd.end) return null;
      const mdhdVer = view.getUint8(mdhd.payloadStart);
      let timescale = 0;
      let mdhdDuration = 0;
      if (mdhdVer === 1) {
        if (mdhd.payloadStart + 32 > mdhd.end) return null;
        timescale = view.getUint32(mdhd.payloadStart + 20);
        mdhdDuration = readUint64(view, mdhd.payloadStart + 24);
      } else {
        timescale = view.getUint32(mdhd.payloadStart + 12);
        mdhdDuration = view.getUint32(mdhd.payloadStart + 16);
      }
      if (!timescale || timescale <= 0) return null;

      const minf = findBox(mdiaChildren, 'minf');
      if (!minf) return null;
      const minfChildren = readBoxes(bytes, view, minf.payloadStart, minf.end);
      const stbl = findBox(minfChildren, 'stbl');
      if (!stbl) return null;
      const stblChildren = readBoxes(bytes, view, stbl.payloadStart, stbl.end);

      const stsd = findBox(stblChildren, 'stsd');
      if (!stsd) return null;
      const codecInfo = parseStsdVideoEntry(bytes, view, stsd);
      if (!codecInfo) return null;

      const sampleSizes = parseStszOrStz2(view, stblChildren);
      if (!sampleSizes || sampleSizes.length === 0) {
        // Fragmented MP4 (`mvex` with 0 samples in `stsz`) or empty track -> fallback safely
        return null;
      }
      const sampleCount = sampleSizes.length;

      const chunkOffsets = parseChunkOffsets(view, stblChildren);
      if (!chunkOffsets || chunkOffsets.length === 0) return null;

      const stsc = findBox(stblChildren, 'stsc');
      if (!stsc || stsc.payloadStart + 8 > stsc.end) return null;
      const stscCount = view.getUint32(stsc.payloadStart + 4);
      if (stscCount === 0 || stsc.payloadStart + 8 + stscCount * 12 > stsc.end) return null;
      const stscEntries: Array<{ firstChunk: number; samplesPerChunk: number }> = [];
      for (let i = 0; i < stscCount; i++) {
        const off = stsc.payloadStart + 8 + i * 12;
        stscEntries.push({
          firstChunk: view.getUint32(off),
          samplesPerChunk: view.getUint32(off + 4),
        });
      }

      // Compute sample byte offsets from stsc + stco/co64 + stsz
      const sampleOffsets = new Float64Array(sampleCount);
      let sampleIdx = 0;
      for (let c = 0; c < chunkOffsets.length && sampleIdx < sampleCount; c++) {
        const chunkNum1Based = c + 1;
        // Find active stsc entry for this chunk
        let samplesInChunk = stscEntries[0].samplesPerChunk;
        for (let e = 0; e < stscEntries.length; e++) {
          if (stscEntries[e].firstChunk <= chunkNum1Based) {
            samplesInChunk = stscEntries[e].samplesPerChunk;
          } else {
            break;
          }
        }
        let cursor = chunkOffsets[c];
        for (let s = 0; s < samplesInChunk && sampleIdx < sampleCount; s++) {
          const sz = sampleSizes[sampleIdx];
          if (cursor < 0 || cursor + sz > bytes.byteLength) {
            return null;
          }
          sampleOffsets[sampleIdx] = cursor;
          cursor += sz;
          sampleIdx += 1;
        }
      }
      if (sampleIdx !== sampleCount) return null;

      // Parse stts (DTS + per-sample duration in track timescale ticks)
      const stts = findBox(stblChildren, 'stts');
      if (!stts || stts.payloadStart + 8 > stts.end) return null;
      const sttsCount = view.getUint32(stts.payloadStart + 4);
      if (stts.payloadStart + 8 + sttsCount * 8 > stts.end) return null;
      const sampleDtsTicks = new Float64Array(sampleCount);
      const sampleDurTicks = new Uint32Array(sampleCount);
      let dtsCursor = 0;
      let sttsSampleIdx = 0;
      let lastDelta = 1;
      for (let i = 0; i < sttsCount && sttsSampleIdx < sampleCount; i++) {
        const off = stts.payloadStart + 8 + i * 8;
        const count = view.getUint32(off);
        const delta = view.getUint32(off + 4);
        lastDelta = delta || lastDelta;
        for (let k = 0; k < count && sttsSampleIdx < sampleCount; k++) {
          sampleDtsTicks[sttsSampleIdx] = dtsCursor;
          sampleDurTicks[sttsSampleIdx] = delta || lastDelta;
          dtsCursor += delta;
          sttsSampleIdx += 1;
        }
      }
      while (sttsSampleIdx < sampleCount) {
        sampleDtsTicks[sttsSampleIdx] = dtsCursor;
        sampleDurTicks[sttsSampleIdx] = lastDelta;
        dtsCursor += lastDelta;
        sttsSampleIdx += 1;
      }

      // Parse ctts (optional composition time offsets — v0 unsigned, v1 signed)
      const sampleCtsTicks = new Float64Array(sampleCount);
      const ctts = findBox(stblChildren, 'ctts');
      if (ctts && ctts.payloadStart + 8 <= ctts.end) {
        const cttsVer = view.getUint8(ctts.payloadStart);
        const cttsCount = view.getUint32(ctts.payloadStart + 4);
        if (ctts.payloadStart + 8 + cttsCount * 8 <= ctts.end) {
          let cttsIdx = 0;
          for (let i = 0; i < cttsCount && cttsIdx < sampleCount; i++) {
            const off = ctts.payloadStart + 8 + i * 8;
            const count = view.getUint32(off);
            const ctsOffset =
              cttsVer === 1 ? view.getInt32(off + 4) : view.getUint32(off + 4);
            for (let k = 0; k < count && cttsIdx < sampleCount; k++) {
              sampleCtsTicks[cttsIdx] = ctsOffset;
              cttsIdx += 1;
            }
          }
        }
      }

      // Parse stss (sync sample / keyframe indices — absent means every sample is keyframe)
      const stss = findBox(stblChildren, 'stss');
      let keyFrameSet: Set<number> | null = null;
      if (stss && stss.payloadStart + 8 <= stss.end) {
        const stssCount = view.getUint32(stss.payloadStart + 4);
        if (stss.payloadStart + 8 + stssCount * 4 <= stss.end) {
          keyFrameSet = new Set<number>();
          for (let i = 0; i < stssCount; i++) {
            const sampleNum1Based = view.getUint32(stss.payloadStart + 8 + i * 4);
            if (sampleNum1Based >= 1 && sampleNum1Based <= sampleCount) {
              keyFrameSet.add(sampleNum1Based - 1);
            }
          }
        }
      }

      // Apply edts/elst media_time offset and normalize PTS so all timestamps >= 0
      const { elstMediaTimeOffset, emptyEditDelayTicks } = parseElstOffsetTicks(
        bytes,
        view,
        trakChildren,
        movieTimescale,
        timescale
      );

      const rawPtsTicks = new Float64Array(sampleCount);
      let minPtsTicks = Number.POSITIVE_INFINITY;
      for (let i = 0; i < sampleCount; i++) {
        const pts =
          sampleDtsTicks[i] + sampleCtsTicks[i] - elstMediaTimeOffset + emptyEditDelayTicks;
        rawPtsTicks[i] = pts;
        if (pts < minPtsTicks) minPtsTicks = pts;
      }
      const normalizeShift = minPtsTicks < 0 ? -minPtsTicks : 0;

      const samples: Mp4VideoSample[] = new Array(sampleCount);
      let hasAnyKeyFrame = false;
      for (let i = 0; i < sampleCount; i++) {
        const isKeyFrame = keyFrameSet ? keyFrameSet.has(i) : true;
        if (isKeyFrame) hasAnyKeyFrame = true;
        const ptsTicks = Math.max(0, rawPtsTicks[i] + normalizeShift);
        const timestampUs = Math.round((ptsTicks * 1_000_000) / timescale);
        const durationUs = Math.max(1, Math.round((sampleDurTicks[i] * 1_000_000) / timescale));
        samples[i] = {
          offset: sampleOffsets[i],
          size: sampleSizes[i],
          timestampUs,
          durationUs,
          isKeyFrame,
        };
      }
      if (!hasAnyKeyFrame) return null;

      const totalTicks = dtsCursor > 0 ? dtsCursor : mdhdDuration;
      const durationSec =
        mdhdDuration > 0 && mdhdDuration / timescale > 0
          ? mdhdDuration / timescale
          : totalTicks > 0
            ? totalTicks / timescale
            : 0;
      if (durationSec <= 0) return null;

      const avgFps = sampleCount / durationSec;
      const tkhd = findBox(trakChildren, 'tkhd');
      const rotationDeg = tkhd ? parseTkhdRotation(view, tkhd) : 0;

      return {
        codec: codecInfo.codec,
        description: codecInfo.description,
        width: codecInfo.width,
        height: codecInfo.height,
        durationSec,
        avgFps,
        rotationDeg,
        samples,
      };
    }

    return null;
  } catch {
    return null;
  }
}
