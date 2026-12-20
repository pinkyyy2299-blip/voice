import type { MediaAnalysisApiResponse } from '../types';
import { encodeWav16BitPcm } from './wavEncoder';
import { encodeWav16BitPcmAsync } from './dspWorkerClient';
import { normalizeMediaAnalysisPayload } from '../utils/mediaResponseParser';

export const LONG_MEDIA_CHUNK_THRESHOLD_SEC = 60; // Auto-split videos & audio > 60 seconds into parallel 18–24s slices
export const DEFAULT_MIN_CHUNK_SEC = 18;
export const DEFAULT_MAX_CHUNK_SEC = 24;

export interface AudioChunkSlice {
  chunkIndex: number;
  totalChunks: number;
  offsetSeconds: number;
  durationSeconds: number;
  wavBlob: Blob;
  sizeBytes: number;
  mimeType: 'audio/wav';
  sampleRate: number;
}

/**
 * Scans mono PCM samples with 50ms RMS energy frames to locate natural silence boundaries
 * inside each [minChunkSec, maxChunkSec] window (default 25–35 seconds) so media > 40s
 * splits cleanly without cutting mid-sentence.
 */
export function findSilenceSplitPoints(
  samples: Float32Array,
  sampleRate: number,
  options?: {
    minChunkSec?: number;
    maxChunkSec?: number;
    frameMs?: number;
    silenceRmsThreshold?: number;
  }
): number[] {
  if (!samples || samples.length === 0 || !Number.isFinite(sampleRate) || sampleRate <= 0) {
    return [];
  }

  const totalSec = samples.length / sampleRate;
  const minChunkSec = Math.max(15, options?.minChunkSec ?? DEFAULT_MIN_CHUNK_SEC);
  const maxChunkSec = Math.max(minChunkSec + 5, options?.maxChunkSec ?? DEFAULT_MAX_CHUNK_SEC);

  if (totalSec <= maxChunkSec) {
    return [];
  }

  const frameSamples = Math.max(
    64,
    Math.floor(((options?.frameMs ?? 50) / 1000) * sampleRate)
  );
  const silenceThreshold = options?.silenceRmsThreshold ?? 0.015;
  const minTailSec = Math.max(8, Math.min(12, Math.floor(minChunkSec * 0.4)));

  const computeFrameRms = (frameStartSample: number): number => {
    const end = Math.min(samples.length, frameStartSample + frameSamples);
    if (end <= frameStartSample) return 0;
    let sumSq = 0;
    for (let i = frameStartSample; i < end; i++) {
      const v = samples[i];
      sumSq += v * v;
    }
    return Math.sqrt(sumSq / (end - frameStartSample));
  };

  const splitPointsSec: number[] = [];
  let cursorSec = 0;

  while (totalSec - cursorSec > maxChunkSec) {
    // Avoid creating a tiny trailing tail (< minTailSec) by balancing earlier when near the end
    const remainingSec = totalSec - cursorSec;
    let searchStartSec = cursorSec + minChunkSec;
    let searchEndSec = Math.min(totalSec - minTailSec, cursorSec + maxChunkSec);

    if (remainingSec < minChunkSec + Math.round(maxChunkSec * 0.5)) {
      // Split roughly in half when remaining audio is just slightly over maxChunkSec
      searchStartSec = cursorSec + Math.max(minTailSec, remainingSec * 0.4);
      searchEndSec = Math.max(
        searchStartSec + 1,
        cursorSec + Math.min(remainingSec - minTailSec, remainingSec * 0.6)
      );
    }

    if (searchEndSec < searchStartSec) {
      searchEndSec = Math.min(totalSec - 2, searchStartSec + 1);
    }

    const startSample = Math.max(0, Math.floor(searchStartSec * sampleRate));
    const endSample = Math.min(
      samples.length - frameSamples,
      Math.max(startSample, Math.floor(searchEndSec * sampleRate))
    );

    let bestSample = Math.floor(((searchStartSec + searchEndSec) / 2) * sampleRate);
    let bestRms = Number.POSITIVE_INFINITY;
    let bestSilentMidSample: number | null = null;
    let longestSilentRunFrames = 0;
    let currentRunStart = -1;
    let currentRunLen = 0;

    for (let s = startSample; s <= endSample; s += frameSamples) {
      const rms = computeFrameRms(s);
      if (rms < bestRms) {
        bestRms = rms;
        bestSample = s + Math.floor(frameSamples / 2);
      }

      if (rms <= silenceThreshold) {
        if (currentRunStart === -1) {
          currentRunStart = s;
          currentRunLen = 1;
        } else {
          currentRunLen += 1;
        }
        if (currentRunLen > longestSilentRunFrames) {
          longestSilentRunFrames = currentRunLen;
          bestSilentMidSample =
            currentRunStart + Math.floor((currentRunLen * frameSamples) / 2);
        }
      } else {
        currentRunStart = -1;
        currentRunLen = 0;
      }
    }

    const chosenSample = bestSilentMidSample ?? bestSample;
    const chosenSec = Math.max(
      cursorSec + minTailSec,
      Math.min(totalSec - 5, chosenSample / sampleRate)
    );

    if (chosenSec <= cursorSec + 1) break;
    splitPointsSec.push(Number(chosenSec.toFixed(2)));
    cursorSec = chosenSec;
  }

  return splitPointsSec;
}

export const CHUNK_WAV_MAX_SAMPLE_RATE = 12000;

/**
 * Linearly downsamples mono PCM samples when `sourceRate > targetRate`
 * (e.g., 16kHz -> 12kHz) to trim Base64 upload size by ~25% while keeping
 * speech intelligibility crisp for Gemini multimodal audio analysis.
 */
export function downsampleMonoSamplesLinear(
  samples: Float32Array,
  sourceRate: number,
  targetRate: number
): Float32Array {
  if (
    !samples ||
    samples.length <= 1 ||
    !Number.isFinite(sourceRate) ||
    !Number.isFinite(targetRate) ||
    sourceRate <= targetRate ||
    targetRate <= 0
  ) {
    return samples;
  }

  const ratio = sourceRate / targetRate;
  const outLength = Math.max(1, Math.round(samples.length / ratio));
  const out = new Float32Array(outLength);
  const maxSrcIdx = samples.length - 1;

  for (let i = 0; i < outLength; i++) {
    const srcPos = i * ratio;
    const idx0 = Math.min(maxSrcIdx, Math.floor(srcPos));
    const idx1 = Math.min(maxSrcIdx, idx0 + 1);
    const frac = srcPos - idx0;
    out[i] = samples[idx0] * (1 - frac) + samples[idx1] * frac;
  }

  return out;
}

/**
 * Splits a mono PCM Float32Array at RMS silence boundaries (45–65s per chunk)
 * and encodes each slice into a compact 16-bit PCM WAV Blob (downsampled to <=12kHz) ready for inlineData.
 */
export function splitMonoSamplesIntoWavChunks(
  samples: Float32Array,
  sampleRate: number,
  options?: {
    minChunkSec?: number;
    maxChunkSec?: number;
  }
): AudioChunkSlice[] {
  const totalSec = samples.length / sampleRate;
  const splitSecs = findSilenceSplitPoints(samples, sampleRate, options);
  const boundaries: number[] = [0, ...splitSecs, totalSec];
  const totalChunks = boundaries.length - 1;
  const chunks: AudioChunkSlice[] = [];
  const targetSampleRate =
    sampleRate > CHUNK_WAV_MAX_SAMPLE_RATE ? CHUNK_WAV_MAX_SAMPLE_RATE : sampleRate;

  for (let i = 0; i < totalChunks; i++) {
    const startSec = boundaries[i];
    const endSec = boundaries[i + 1];
    const startSample = Math.max(0, Math.floor(startSec * sampleRate));
    const endSample = Math.min(samples.length, Math.ceil(endSec * sampleRate));
    if (endSample <= startSample) continue;

    const rawSlice = samples.subarray(startSample, endSample);
    const slice =
      sampleRate > CHUNK_WAV_MAX_SAMPLE_RATE
        ? downsampleMonoSamplesLinear(rawSlice, sampleRate, CHUNK_WAV_MAX_SAMPLE_RATE)
        : rawSlice;
    const wavAb = encodeWav16BitPcm([slice], targetSampleRate);
    const wavBlob = new Blob([wavAb], { type: 'audio/wav' });

    chunks.push({
      chunkIndex: i,
      totalChunks,
      offsetSeconds: startSec,
      durationSeconds: Math.max(0.1, endSec - startSec),
      wavBlob,
      sizeBytes: wavBlob.size,
      mimeType: 'audio/wav',
      sampleRate: targetSampleRate,
    });
  }

  return chunks;
}

/**
 * Off-main-thread async version of `splitMonoSamplesIntoWavChunks` that encodes each
 * chunk WAV inside the DSP Web Worker using Transferable ArrayBuffers.
 */
export async function splitMonoSamplesIntoWavChunksAsync(
  samples: Float32Array,
  sampleRate: number,
  options?: {
    minChunkSec?: number;
    maxChunkSec?: number;
  }
): Promise<AudioChunkSlice[]> {
  if (!samples || samples.length === 0 || sampleRate <= 0) return [];

  const totalSec = samples.length / sampleRate;
  const splitSecs = findSilenceSplitPoints(samples, sampleRate, options);
  const boundaries: number[] = [0, ...splitSecs, totalSec];
  const totalChunks = boundaries.length - 1;
  const targetSampleRate =
    sampleRate > CHUNK_WAV_MAX_SAMPLE_RATE ? CHUNK_WAV_MAX_SAMPLE_RATE : sampleRate;

  interface ChunkDescriptor {
    chunkIndex: number;
    startSec: number;
    endSec: number;
    startSample: number;
    endSample: number;
  }

  const descriptors: ChunkDescriptor[] = [];
  for (let i = 0; i < totalChunks; i++) {
    const startSec = boundaries[i];
    const endSec = boundaries[i + 1];
    const startSample = Math.max(0, Math.floor(startSec * sampleRate));
    const endSample = Math.min(samples.length, Math.ceil(endSec * sampleRate));
    if (endSample <= startSample) continue;
    descriptors.push({
      chunkIndex: i,
      startSec,
      endSec,
      startSample,
      endSample,
    });
  }

  const isDownsampled = sampleRate > CHUNK_WAV_MAX_SAMPLE_RATE;
  const chunks = await Promise.all(
    descriptors.map(async (desc): Promise<AudioChunkSlice> => {
      const rawSlice = samples.subarray(desc.startSample, desc.endSample);
      const slice = isDownsampled
        ? downsampleMonoSamplesLinear(rawSlice, sampleRate, CHUNK_WAV_MAX_SAMPLE_RATE)
        : rawSlice;
      const wavAb = await encodeWav16BitPcmAsync([slice], targetSampleRate, {
        transferInputs: isDownsampled,
      });
      const wavBlob = new Blob([wavAb], { type: 'audio/wav' });

      return {
        chunkIndex: desc.chunkIndex,
        totalChunks,
        offsetSeconds: desc.startSec,
        durationSeconds: Math.max(0.1, desc.endSec - desc.startSec),
        wavBlob,
        sizeBytes: wavBlob.size,
        mimeType: 'audio/wav',
        sampleRate: targetSampleRate,
      };
    })
  );

  return chunks;
}

function parseFlexibleTimecodeToSeconds(raw?: string): number | null {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(',', '.').replace(/[^0-9:.]/g, '');
  if (!cleaned) return null;
  const parts = cleaned.split(':');
  if (parts.length === 1) {
    const v = Number(parts[0]);
    return Number.isFinite(v) && v >= 0 ? v : null;
  }
  if (parts.length === 2) {
    const m = Number(parts[0]);
    const s = Number(parts[1]);
    return Number.isFinite(m) && Number.isFinite(s) && m >= 0 && s >= 0 ? m * 60 + s : null;
  }
  if (parts.length === 3) {
    const h = Number(parts[0]);
    const m = Number(parts[1]);
    const s = Number(parts[2]);
    return Number.isFinite(h) && Number.isFinite(m) && Number.isFinite(s)
      ? h * 3600 + m * 60 + s
      : null;
  }
  return null;
}

export function formatSecondsToTimecode(sec: number): string {
  const safe = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const mins = Math.floor(safe / 60);
  const rem = safe - mins * 60;
  return `${String(mins).padStart(2, '0')}:${rem.toFixed(1).padStart(4, '0')}`;
}

export function shiftTimecodeByOffset(
  timecode: string | undefined,
  offsetSeconds: number
): string | undefined {
  if (!timecode) return undefined;
  const baseSec = parseFlexibleTimecodeToSeconds(timecode);
  if (baseSec === null) return timecode;
  return formatSecondsToTimecode(baseSec + offsetSeconds);
}

function normalizeSpeakerGender(raw?: string): 'male' | 'female' | '' {
  const s = (raw || '').trim().toLowerCase();
  if (!s) return '';
  if (s === 'male' || s === 'm' || s.includes('nam') || s.includes('man') || s.includes('boy')) {
    return 'male';
  }
  if (
    s === 'female' ||
    s === 'f' ||
    s.includes('nữ') ||
    s.includes('nu') ||
    s.includes('woman') ||
    s.includes('girl')
  ) {
    return 'female';
  }
  return '';
}

function normalizeSpeakerAgeGroup(raw?: string): 'child' | 'young' | 'middle' | 'elder' | '' {
  const s = (raw || '').trim().toLowerCase();
  if (!s) return '';
  if (s.includes('child') || s.includes('kid') || s.includes('trẻ em') || s.includes('bé')) {
    return 'child';
  }
  if (s.includes('elder') || s.includes('old') || s.includes('senior') || s.includes('lớn tuổi') || s.includes('già')) {
    return 'elder';
  }
  if (s.includes('middle') || s.includes('trung niên')) {
    return 'middle';
  }
  if (s.includes('young') || s.includes('thanh niên') || s.includes('trẻ')) {
    return 'young';
  }
  return '';
}

export interface DominanceGuardCharacter {
  id?: string;
  name?: string;
  gender?: string;
  ageGroup?: string;
  ageRange?: string;
  socialRole?: string;
  relationship?: string;
  toneStyle?: string;
  defaultTone?: string;
  analysisReason?: string;
  voiceId?: string;
  voiceName?: string;
  actingDirection?: string;
  previewGreetingKhmer?: string;
  previewGreetingVi?: string;
}

export interface DominanceGuardSegment {
  speakerId?: string;
  characterName?: string;
  startTime?: string;
  endTime?: string;
  khmerText?: string;
  vietnameseText?: string;
  vietnameseMeaning?: string;
  emotion?: string;
  actingNote?: string;
}

export interface DominanceGuardResult<
  C extends DominanceGuardCharacter,
  S extends DominanceGuardSegment,
> {
  collapsedToSingle: boolean;
  characters: C[];
  segments: S[];
}

/**
 * Single-Speaker Dominance Guard:
 * - When `forcedSpeakerMode === 'single'`, hard-locks to 1 character (first character) and assigns 100% of segments to it.
 * - When `forcedSpeakerMode === 'duo'`, preserves 2-speaker mode without collapsing.
 * - In Auto mode (`forcedSpeakerMode === undefined`): if secondary speaker(s) account for `< 15%` of total lines
 *   (and `<= 2` lines when total `>= 8`), OR if there are `>= 6` lines with `<= 2` minor lines and NO genuine
 *   back-and-forth alternation (`A -> B -> A`), OR if all segments already belong to 1 speaker despite a ghost 2nd character,
 *   collapses cleanly to `'single'` preserving the dominant speaker's exact gender/voice profile.
 */
export function applySingleSpeakerDominanceGuard<
  C extends DominanceGuardCharacter,
  S extends DominanceGuardSegment,
>(params: {
  characters: C[];
  segments: S[];
  forcedSpeakerMode?: 'single' | 'duo';
}): DominanceGuardResult<C, S> {
  const { characters, segments, forcedSpeakerMode } = params;

  if (forcedSpeakerMode === 'single') {
    const primary = characters[0]
      ? ({ ...characters[0], id: characters[0].id?.trim() || 'spk_1' } as C)
      : undefined;
    const lockedId = primary?.id || 'spk_1';
    const lockedName = primary?.name?.trim() || segments[0]?.characterName?.trim() || 'Người nói chính';
    return {
      collapsedToSingle: true,
      characters: primary ? [primary] : [],
      segments: segments.map((seg) => ({
        ...seg,
        speakerId: lockedId,
        characterName: lockedName,
      })),
    };
  }

  if (forcedSpeakerMode === 'duo' || segments.length === 0) {
    return {
      collapsedToSingle: false,
      characters,
      segments,
    };
  }

  // Resolve each segment onto a canonical speaker key
  const charById = new Map<string, C>();
  const charByName = new Map<string, C>();
  for (const ch of characters) {
    const idKey = (ch.id || '').trim().toLowerCase();
    const nameKey = (ch.name || '').trim().toLowerCase();
    if (idKey && !charById.has(idKey)) charById.set(idKey, ch);
    if (nameKey && !charByName.has(nameKey)) charByName.set(nameKey, ch);
  }

  const resolveKey = (seg: S): string => {
    const sid = (seg.speakerId || '').trim().toLowerCase();
    const sname = (seg.characterName || '').trim().toLowerCase();
    const matched = (sid ? charById.get(sid) : undefined) ?? (sname ? charByName.get(sname) : undefined);
    if (matched) {
      return (matched.id || matched.name || 'spk_1').trim().toLowerCase();
    }
    return sid || sname || 'spk_1';
  };

  const counts = new Map<string, number>();
  const firstOrder: string[] = [];
  const turnSequence: string[] = [];

  for (const seg of segments) {
    const key = resolveKey(seg);
    if (!counts.has(key)) {
      firstOrder.push(key);
    }
    counts.set(key, (counts.get(key) ?? 0) + 1);
    if (turnSequence.length === 0 || turnSequence[turnSequence.length - 1] !== key) {
      turnSequence.push(key);
    }
  }

  const distinctSpeakerCount = counts.size;
  const hasMultipleCharsOrSpeakers = characters.length >= 2 || distinctSpeakerCount >= 2;
  if (!hasMultipleCharsOrSpeakers) {
    return {
      collapsedToSingle: false,
      characters,
      segments,
    };
  }

  // Find dominant speaker (highest line count; tie-break by first appearance)
  let dominantKey = firstOrder[0] ?? 'spk_1';
  let dominantCount = counts.get(dominantKey) ?? 0;
  for (const key of firstOrder) {
    const c = counts.get(key) ?? 0;
    if (c > dominantCount) {
      dominantCount = c;
      dominantKey = key;
    }
  }

  const totalSegments = segments.length;
  const minorCount = totalSegments - dominantCount;
  const minorShare = totalSegments > 0 ? minorCount / totalSegments : 0;
  // Genuine back-and-forth alternation (A -> B -> A) requires at least 3 distinct speaker turns
  const hasBackAndForthAlternation = turnSequence.length >= 3;

  // Protect genuine 3–4 character scenes from being collapsed as minor hallucinations
  const hasMultiPartyCast =
    distinctSpeakerCount >= 3 && totalSegments >= 4 && minorCount >= 2;

  const shouldCollapse =
    !hasMultiPartyCast &&
    (minorCount === 0 ||
      (totalSegments >= 8 && minorShare < 0.15 && minorCount <= 2) ||
      (totalSegments >= 6 && minorCount <= 2 && !hasBackAndForthAlternation) ||
      (totalSegments >= 4 && minorShare < 0.15 && !hasBackAndForthAlternation));

  if (!shouldCollapse) {
    return {
      collapsedToSingle: false,
      characters,
      segments,
    };
  }

  const dominantChar =
    charById.get(dominantKey) ??
    charByName.get(dominantKey) ??
    characters[0];

  const normalizedChar = dominantChar
    ? ({ ...dominantChar, id: 'spk_1' } as C)
    : undefined;
  const lockedName =
    normalizedChar?.name?.trim() ||
    segments.find((s) => resolveKey(s) === dominantKey)?.characterName?.trim() ||
    'Người nói chính';

  return {
    collapsedToSingle: true,
    characters: normalizedChar ? [normalizedChar] : [],
    segments: segments.map((seg) => ({
      ...seg,
      speakerId: 'spk_1',
      characterName: lockedName,
    })),
  };
}

/**
 * Merges chunked parallel media analysis results in chronological order:
 * - Shifts every chunk segment's `startTime`/`endTime` by `offsetSeconds`.
 * - Prevents Male/Female speaker inversion across parallel chunks by building a per-chunk
 *   `localSpeakerId -> canonicalChar` map prioritized by:
 *   (a) exact gender + ageGroup, (b) gender (when canonical speakers have distinct genders),
 *   (c) voiceId or name, (d) unused canonical speaker / index fallback.
 * - Enforces `forcedSpeakerMode` and Single-Speaker Dominance Guard across all merged chunks.
 */
export function mergeChunkedMediaResponses(
  chunkResults: Array<{
    offsetSeconds: number;
    durationSeconds?: number;
    response: MediaAnalysisApiResponse;
  }>,
  options?: {
    forcedSpeakerMode?: 'single' | 'duo';
  }
): MediaAnalysisApiResponse {
  if (chunkResults.length === 0) {
    return {
      detectedMode: 'single',
      speakerMode: 'single',
      speakerCount: 1,
      characters: [],
      segments: [],
      lines: [],
    };
  }

  const forcedSpeakerMode = options?.forcedSpeakerMode;
  const ordered = [...chunkResults].sort((a, b) => a.offsetSeconds - b.offsetSeconds);
  const normalizedChunks = ordered.map((item) => normalizeMediaAnalysisPayload(item.response));
  const firstNorm = normalizedChunks[0];
  let canonicalChars =
    forcedSpeakerMode === 'single'
      ? firstNorm.characters.slice(0, 1)
      : [...firstNorm.characters];
  let canonicalRewrittenByGender = false;

  if (forcedSpeakerMode !== 'single') {
    let firstActiveMale: (typeof firstNorm.characters)[number] | null = null;
    let firstActiveFemale: (typeof firstNorm.characters)[number] | null = null;

    for (const normChunk of normalizedChunks) {
      if (firstActiveMale && firstActiveFemale) break;
      const localById = new Map<string, (typeof normChunk.characters)[number]>();
      const localByName = new Map<string, (typeof normChunk.characters)[number]>();
      for (const ch of normChunk.characters) {
        if (ch.id) localById.set(ch.id.trim().toLowerCase(), ch);
        if (ch.name) localByName.set(ch.name.trim().toLowerCase(), ch);
      }
      for (const seg of normChunk.segments) {
        const sid = (seg.speakerId || '').trim().toLowerCase();
        const sname = (seg.characterName || '').trim().toLowerCase();
        const matchedCh =
          (sid ? localById.get(sid) : undefined) ??
          (sname ? localByName.get(sname) : undefined) ??
          (normChunk.characters.length === 1 ? normChunk.characters[0] : undefined);
        if (!matchedCh) continue;
        const g = normalizeSpeakerGender(matchedCh.gender);
        if (g === 'male' && !firstActiveMale) {
          firstActiveMale = matchedCh;
        } else if (g === 'female' && !firstActiveFemale) {
          firstActiveFemale = matchedCh;
        }
        if (firstActiveMale && firstActiveFemale) break;
      }
    }

    if (firstActiveMale && firstActiveFemale && canonicalChars.length === 2) {
      const g0 = normalizeSpeakerGender(canonicalChars[0].gender);
      const g1 = normalizeSpeakerGender(canonicalChars[1].gender);
      if (g0 && g0 === g1) {
        canonicalChars = [
          { ...firstActiveMale, id: 'spk_1' },
          { ...firstActiveFemale, id: 'spk_2' },
        ];
        canonicalRewrittenByGender = true;
      }
    }
  }

  const mergedSegments: NonNullable<MediaAnalysisApiResponse['segments']> = [];
  let prevMergedStartSec: number | null = null;
  let prevMergedEndSec: number | null = null;

  for (let chunkIdx = 0; chunkIdx < ordered.length; chunkIdx++) {
    const item = ordered[chunkIdx];
    const norm = normalizedChunks[chunkIdx];

    // Adopt up to 4 distinct speakers if chunk 2+ introduces new voices not present in chunk 1
    // (different gender, clearly distinct ageGroup, or additional same-gender speakers in a multi-speaker chunk).
    // NEVER adopt extra speakers when locked to single-speaker mode, and never re-adopt discarded Chunk 0 speakers.
    if (
      (chunkIdx > 0 || canonicalChars.length === 0) &&
      forcedSpeakerMode !== 'single' &&
      canonicalChars.length < 4
    ) {
      for (const ch of norm.characters) {
        if (canonicalChars.length >= 4) break;
        const chGender = normalizeSpeakerGender(ch.gender);
        const chAge = normalizeSpeakerAgeGroup(ch.ageGroup);
        const chNameLower = (ch.name || '').trim().toLowerCase();

        if (canonicalChars.length === 0) {
          canonicalChars.push({ ...ch, id: ch.id || 'spk_1' });
          continue;
        }

        const exactNamePresent = Boolean(
          chNameLower &&
            canonicalChars.some(
              (existing) => (existing.name || '').trim().toLowerCase() === chNameLower
            )
        );
        if (exactNamePresent) {
          continue;
        }

        const sameGenderCanonical = chGender
          ? canonicalChars.filter((c) => normalizeSpeakerGender(c.gender) === chGender)
          : [];
        const sameGenderInChunk = chGender
          ? norm.characters.filter((c) => normalizeSpeakerGender(c.gender) === chGender)
          : [];

        let shouldAdopt = false;
        if (chGender && sameGenderCanonical.length === 0) {
          // Brand new gender not yet in canonical roster
          shouldAdopt = true;
        } else if (
          chGender &&
          chAge &&
          sameGenderCanonical.length > 0 &&
          sameGenderCanonical.every((ex) => {
            const exAge = normalizeSpeakerAgeGroup(ex.ageGroup);
            return Boolean(exAge && exAge !== chAge);
          })
        ) {
          // Same gender, but clearly distinct age group from every existing same-gender character
          shouldAdopt = true;
        } else if (
          chGender &&
          sameGenderInChunk.length > sameGenderCanonical.length
        ) {
          // Chunk explicitly has more distinct speakers of this gender than canonical roster so far
          shouldAdopt = true;
        } else if (!chGender && norm.characters.length > canonicalChars.length) {
          const idAlreadyPresent = canonicalChars.some(
            (existing) => existing.id.toLowerCase() === ch.id.toLowerCase()
          );
          shouldAdopt = !idAlreadyPresent;
        }

        if (shouldAdopt) {
          const adoptedId = canonicalChars.some(
            (c) => c.id.toLowerCase() === ch.id.toLowerCase()
          )
            ? `spk_${canonicalChars.length + 1}`
            : ch.id || `spk_${canonicalChars.length + 1}`;
          canonicalChars.push({ ...ch, id: adoptedId });
        }
      }
    }

    // Build per-chunk semantic speaker mapping (localSpeakerId / localName -> canonicalChar)
    // so parallel chunks that invert spk_1..spk_4 NEVER swap Male/Female or age voices!
    const localIdToCanonical = new Map<string, (typeof canonicalChars)[number]>();
    const localNameToCanonical = new Map<string, (typeof canonicalChars)[number]>();
    const shouldRunSemanticMapper =
      (chunkIdx > 0 || canonicalRewrittenByGender) &&
      canonicalChars.length > 0 &&
      norm.characters.length > 0;

    if (shouldRunSemanticMapper) {
      const usedCanonicalIds = new Set<string>();
      const canonicalGenders = canonicalChars.map((c) => normalizeSpeakerGender(c.gender));
      const hasDistinctCanonicalGenders =
        canonicalChars.length >= 2 &&
        new Set(canonicalGenders.filter(Boolean)).size >= 2;

      const pickMatch = (
        localChar: (typeof norm.characters)[number],
        localIdx: number
      ): (typeof canonicalChars)[number] | undefined => {
        const poolUnused = canonicalChars.filter((c) => !usedCanonicalIds.has(c.id));
        const searchPool = poolUnused.length > 0 ? poolUnused : canonicalChars;
        const localGender = normalizeSpeakerGender(localChar.gender);
        const localAge = normalizeSpeakerAgeGroup(localChar.ageGroup);
        const localVoice = (localChar.voiceId || '').trim().toLowerCase();
        const localName = (localChar.name || '').trim().toLowerCase();

        // (a0) Exact name + compatible gender match (strongest anchor for 3–4 speaker scripts)
        if (localName) {
          const exactName = searchPool.find((c) => {
            const cName = (c.name || '').trim().toLowerCase();
            if (cName !== localName) return false;
            const cGender = normalizeSpeakerGender(c.gender);
            return !localGender || !cGender || cGender === localGender;
          });
          if (exactName) return exactName;
        }

        // (a) Exact normalized gender + ageGroup
        if (localGender && localAge) {
          const exactGA = searchPool.find(
            (c) =>
              normalizeSpeakerGender(c.gender) === localGender &&
              normalizeSpeakerAgeGroup(c.ageGroup) === localAge
          );
          if (exactGA) return exactGA;
        }

        // (b) Exact gender match (strictly decisive whenever canonical speakers have distinct genders:
        // never let a second male local character spill into the unused female canonical slot!)
        if (localGender) {
          const genderMatchesInUnused = searchPool.filter(
            (c) => normalizeSpeakerGender(c.gender) === localGender
          );
          if (
            genderMatchesInUnused.length === 1 ||
            (hasDistinctCanonicalGenders && genderMatchesInUnused.length > 0)
          ) {
            return genderMatchesInUnused[0];
          }
          if (hasDistinctCanonicalGenders) {
            const strictGenderCanonical = canonicalChars.find(
              (c) => normalizeSpeakerGender(c.gender) === localGender
            );
            if (strictGenderCanonical) return strictGenderCanonical;
          }
        }

        // (c) Exact voiceId or name match
        if (localVoice) {
          const byVoice = searchPool.find(
            (c) => (c.voiceId || '').trim().toLowerCase() === localVoice
          );
          if (byVoice) return byVoice;
        }
        if (localName) {
          const byName = searchPool.find(
            (c) => (c.name || '').trim().toLowerCase() === localName
          );
          if (byName) return byName;
        }

        // (d) Any remaining gender match, else unused canonical or index fallback
        if (localGender) {
          const anyGender = searchPool.find(
            (c) => normalizeSpeakerGender(c.gender) === localGender
          );
          if (anyGender) return anyGender;
        }
        if (poolUnused.length > 0) {
          return poolUnused[0];
        }
        return canonicalChars[Math.min(localIdx, canonicalChars.length - 1)];
      };

      // Two-pass assignment: assign high-confidence gender/age/voice matches first
      // so an ambiguous local speaker cannot steal a clear gender match from another speaker.
      const unassigned: Array<{ ch: (typeof norm.characters)[number]; idx: number }> = [];
      for (let i = 0; i < norm.characters.length; i++) {
        const localChar = norm.characters[i];
        const localGender = normalizeSpeakerGender(localChar.gender);
        const localAge = normalizeSpeakerAgeGroup(localChar.ageGroup);
        if (localGender && (localAge || hasDistinctCanonicalGenders)) {
          const matched = pickMatch(localChar, i);
          if (matched) {
            usedCanonicalIds.add(matched.id);
            if (localChar.id) localIdToCanonical.set(localChar.id.toLowerCase(), matched);
            if (localChar.name) localNameToCanonical.set(localChar.name.toLowerCase(), matched);
            continue;
          }
        }
        unassigned.push({ ch: localChar, idx: i });
      }

      for (const { ch: localChar, idx } of unassigned) {
        const matched = pickMatch(localChar, idx);
        if (matched) {
          usedCanonicalIds.add(matched.id);
          if (localChar.id) localIdToCanonical.set(localChar.id.toLowerCase(), matched);
          if (localChar.name) localNameToCanonical.set(localChar.name.toLowerCase(), matched);
        }
      }
    }

    const hasChunkDuration =
      typeof item.durationSeconds === 'number' &&
      Number.isFinite(item.durationSeconds) &&
      item.durationSeconds > 0;

    // Proportional clock-drift rescaling: if Gemini stretches its internal clock past
    // `durationSeconds + 0.5s`, scale the whole chunk proportionally (0.35 <= scale < 0.99)
    // to preserve relative spacing instead of cramming trailing lines into 0.25s.
    let chunkTimeScale = 1.0;
    if (hasChunkDuration && norm.segments.length > 0) {
      let maxLocalEndSec = 0;
      for (const s of norm.segments) {
        const localEnd = parseFlexibleTimecodeToSeconds(s.endTime);
        const localStart = parseFlexibleTimecodeToSeconds(s.startTime);
        const candidateEnd =
          localEnd !== null ? localEnd : localStart !== null ? localStart + 0.5 : 0;
        if (candidateEnd > maxLocalEndSec) {
          maxLocalEndSec = candidateEnd;
        }
      }
      if (maxLocalEndSec > item.durationSeconds! + 0.5) {
        const candidateScale = item.durationSeconds! / maxLocalEndSec;
        if (candidateScale >= 0.35 && candidateScale < 0.99) {
          chunkTimeScale = candidateScale;
        }
      }
    }

    for (const seg of norm.segments) {
      // Map chunk speaker cleanly onto canonical character roster
      let matched: (typeof canonicalChars)[number] | undefined = shouldRunSemanticMapper
        ? localIdToCanonical.get(seg.speakerId.toLowerCase()) ??
          localNameToCanonical.get(seg.characterName.toLowerCase())
        : undefined;

      if (!matched) {
        matched = canonicalChars.find(
          (c) =>
            c.id.toLowerCase() === seg.speakerId.toLowerCase() ||
            c.name.toLowerCase() === seg.characterName.toLowerCase()
        );
      }
      if (!matched && canonicalChars.length > 0) {
        const spkNumMatch = seg.speakerId.match(/(\d+)/);
        const idx = spkNumMatch ? Math.max(0, Number(spkNumMatch[1]) - 1) : 0;
        matched = canonicalChars[Math.min(idx, canonicalChars.length - 1)];
      }

      const rawStart = parseFlexibleTimecodeToSeconds(seg.startTime);
      const rawEnd = parseFlexibleTimecodeToSeconds(seg.endTime);
      const scaledLocalStart = rawStart !== null ? rawStart * chunkTimeScale : 0;
      const scaledLocalEnd =
        rawEnd !== null ? rawEnd * chunkTimeScale : scaledLocalStart + 3.0 * chunkTimeScale;
      let startSec = item.offsetSeconds + scaledLocalStart;
      let endSec = item.offsetSeconds + scaledLocalEnd;

      if (hasChunkDuration) {
        const chunkCeiling = item.offsetSeconds + item.durationSeconds! + 0.15;
        const maxStart = Math.max(item.offsetSeconds, chunkCeiling - 0.25);
        startSec = Math.max(item.offsetSeconds, Math.min(maxStart, startSec));
        endSec = Math.min(chunkCeiling, Math.max(startSec + 0.25, endSec));
        if (endSec < startSec + 0.25) {
          endSec = startSec + 0.25;
        }
      } else {
        startSec = Math.max(item.offsetSeconds, startSec);
        endSec = Math.max(startSec + 0.25, endSec);
      }

      // Enforce smooth non-overlapping chronological boundary across consecutive segments/chunks
      if (
        mergedSegments.length > 0 &&
        prevMergedEndSec !== null &&
        prevMergedStartSec !== null &&
        startSec < prevMergedEndSec
      ) {
        if (startSec >= prevMergedStartSec + 0.25) {
          mergedSegments[mergedSegments.length - 1].endTime = formatSecondsToTimecode(startSec);
          prevMergedEndSec = startSec;
        } else {
          startSec = prevMergedEndSec;
          endSec = Math.max(endSec, startSec + 0.25);
        }
      }

      const shiftedStart = formatSecondsToTimecode(startSec);
      const shiftedEnd = formatSecondsToTimecode(endSec);
      prevMergedStartSec = startSec;
      prevMergedEndSec = endSec;

      mergedSegments.push({
        speakerId: matched?.id ?? seg.speakerId,
        characterName: matched?.name ?? seg.characterName,
        startTime: shiftedStart,
        endTime: shiftedEnd,
        khmerText: seg.khmerText,
        vietnameseText: seg.vietnameseText,
        vietnameseMeaning: seg.vietnameseMeaning || seg.vietnameseText,
        emotion: seg.emotion,
        actingNote: seg.actingNote,
      });
    }
  }

  const guarded = applySingleSpeakerDominanceGuard({
    characters: canonicalChars,
    segments: mergedSegments,
    forcedSpeakerMode,
  });

  const finalChars = guarded.characters;
  const finalSegments = guarded.segments;
  const uniqueSpeakers = new Set(finalSegments.map((s) => s.speakerId));
  const detectedMode: 'single' | 'duo' =
    forcedSpeakerMode === 'single' || guarded.collapsedToSingle
      ? 'single'
      : forcedSpeakerMode === 'duo'
        ? 'duo'
        : finalChars.length >= 2 || uniqueSpeakers.size >= 2
          ? 'duo'
          : 'single';

  const formatSpeakerSummaryEntry = (ch: { name: string; gender: string }) =>
    `${ch.gender === 'male' ? 'Nam' : ch.gender === 'female' ? 'Nữ' : 'Người nói'} (${ch.name})`;

  const resolvedSpeakersSummary =
    detectedMode === 'single' && finalChars[0]
      ? `${finalChars[0].gender === 'male' ? 'Nam' : finalChars[0].gender === 'female' ? 'Nữ' : '1 giọng'} (${finalChars[0].name})`
      : detectedMode === 'duo' &&
          finalChars.length >= 2 &&
          (firstNorm.characters.length < finalChars.length || !firstNorm.speakersSummary.trim())
        ? finalChars.slice(0, 4).map(formatSpeakerSummaryEntry).join(' & ')
        : firstNorm.speakersSummary;

  const resolvedRelationship =
    detectedMode === 'single'
      ? ''
      : normalizedChunks.find((c) => (c.relationship || '').trim().length > 0)?.relationship?.trim() ??
        firstNorm.relationship;

  return {
    detectedMode,
    speakerMode: detectedMode,
    speakerCount: detectedMode === 'duo' ? Math.max(2, finalChars.length) : 1,
    speakersSummary: resolvedSpeakersSummary,
    relationship: resolvedRelationship,
    reason: firstNorm.reason,
    title: firstNorm.title,
    detectedLanguage: firstNorm.detectedLanguage,
    contextSummary: firstNorm.contextSummary,
    characters: finalChars,
    segments: finalSegments,
    lines: finalSegments.map((s) => ({
      speakerId: s.speakerId,
      characterName: s.characterName || 'Nhân vật 1',
      startTime: s.startTime,
      endTime: s.endTime,
      khmerText: s.khmerText,
      vietnameseText: s.vietnameseText,
      vietnameseMeaning: s.vietnameseMeaning || s.vietnameseText || '',
      emotion: s.emotion,
      actingNote: s.actingNote,
    })),
    modelUsed: ordered[0].response.modelUsed,
    autoFallbackUsed: ordered.some((o) => Boolean(o.response.autoFallbackUsed)),
  };
}

export interface SnapSpeechOnsetOptions {
  /** RMS threshold below which the reported startTime is considered pure silence. Default: 0.008 */
  silenceRmsThreshold?: number;
  /** RMS threshold above which audio is considered real speech. Default: 0.015 */
  speechRmsThreshold?: number;
  /** Maximum +/- search radius in seconds around reported startTime. Default: 1.2 */
  maxSearchSec?: number;
  /** Window duration (sec) inspected at reported startTime to check if it falls in silence. Default: 0.08 */
  onsetCheckWindowSec?: number;
  /** Minimum sustained speech duration (sec) required to confirm a genuine speech onset. Default: 0.04 */
  sustainedSpeechSec?: number;
}

/**
 * Post-processes AI-reported dialogue segments against the real mono PCM waveform:
 * whenever a segment's `startTime` lands inside pure silence (RMS < 0.008), scans within
 * `±1.2s` (strictly clamped so it never overlaps the previous segment's end or next segment's start)
 * for the nearest sustained real speech onset (RMS >= 0.015) and smoothly snaps `startTime`
 * (and shifts `endTime` proportionally while preserving non-overlap and minimum 0.25s span).
 */
/**
 * Applies a zero-dependency 2nd-order Butterworth vocal band-pass cascade (300Hz HPF -> 3200Hz LPF)
 * to isolate human speech formants while rejecting low-frequency BGM kick/sub-bass (<250Hz)
 * and high-frequency percussion/hiss (>3500Hz).
 */
export function applyVocalBandpassFilter(
  samples: Float32Array,
  sampleRate: number,
  lowCutHz = 300,
  highCutHz = 3200
): Float32Array {
  const len = samples.length;
  if (len === 0 || !Number.isFinite(sampleRate) || sampleRate <= 0) {
    return samples;
  }

  const nyquist = sampleRate * 0.5;
  const safeLow = Math.max(20, Math.min(lowCutHz, nyquist * 0.45));
  const safeHigh = Math.max(safeLow + 200, Math.min(highCutHz, nyquist * 0.92));

  // 1. 2nd-order Butterworth High-Pass Filter at safeLow (300Hz)
  const runBiquad = (
    input: Float32Array,
    b0: number,
    b1: number,
    b2: number,
    a1: number,
    a2: number
  ): Float32Array => {
    const out = new Float32Array(input.length);
    let x1 = 0;
    let x2 = 0;
    let y1 = 0;
    let y2 = 0;
    for (let i = 0; i < input.length; i++) {
      const x0 = input[i];
      const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      out[i] = y0;
      x2 = x1;
      x1 = x0;
      y2 = y1;
      y1 = y0;
    }
    return out;
  };

  const q = Math.SQRT1_2; // Butterworth Q = 0.7071
  const w0Hp = (2 * Math.PI * safeLow) / sampleRate;
  const cosHp = Math.cos(w0Hp);
  const alphaHp = Math.sin(w0Hp) / (2 * q);
  const a0Hp = 1 + alphaHp;
  const hpOut = runBiquad(
    samples,
    ((1 + cosHp) / 2) / a0Hp,
    -(1 + cosHp) / a0Hp,
    ((1 + cosHp) / 2) / a0Hp,
    (-2 * cosHp) / a0Hp,
    (1 - alphaHp) / a0Hp
  );

  // 2. 2nd-order Butterworth Low-Pass Filter at safeHigh (3200Hz)
  if (safeHigh >= nyquist * 0.9) {
    return hpOut;
  }
  const w0Lp = (2 * Math.PI * safeHigh) / sampleRate;
  const cosLp = Math.cos(w0Lp);
  const alphaLp = Math.sin(w0Lp) / (2 * q);
  const a0Lp = 1 + alphaLp;
  return runBiquad(
    hpOut,
    ((1 - cosLp) / 2) / a0Lp,
    (1 - cosLp) / a0Lp,
    ((1 - cosLp) / 2) / a0Lp,
    (-2 * cosLp) / a0Lp,
    (1 - alphaLp) / a0Lp
  );
}

export function snapSegmentsToSpeechOnset<
  T extends { startTime?: string; endTime?: string }
>(
  segments: T[],
  monoSamples: Float32Array,
  sampleRate: number,
  options: SnapSpeechOnsetOptions = {}
): T[] {
  if (
    !Array.isArray(segments) ||
    segments.length === 0 ||
    !monoSamples ||
    monoSamples.length === 0 ||
    !Number.isFinite(sampleRate) ||
    sampleRate <= 0
  ) {
    return segments;
  }

  const silenceRmsThreshold =
    typeof options.silenceRmsThreshold === 'number' && options.silenceRmsThreshold > 0
      ? options.silenceRmsThreshold
      : 0.008;
  const speechRmsThreshold =
    typeof options.speechRmsThreshold === 'number' && options.speechRmsThreshold > 0
      ? options.speechRmsThreshold
      : 0.015;
  const maxSearchSec =
    typeof options.maxSearchSec === 'number' && options.maxSearchSec > 0
      ? options.maxSearchSec
      : 1.2;
  const onsetCheckWindowSec =
    typeof options.onsetCheckWindowSec === 'number' && options.onsetCheckWindowSec > 0
      ? options.onsetCheckWindowSec
      : 0.08;
  const sustainedSpeechSec =
    typeof options.sustainedSpeechSec === 'number' && options.sustainedSpeechSec > 0
      ? options.sustainedSpeechSec
      : 0.04;

  const frameSec = 0.01; // 10ms RMS resolution
  const frameSamples = Math.max(1, Math.round(sampleRate * frameSec));
  const numFrames = Math.floor(monoSamples.length / frameSamples);
  if (numFrames <= 0) return segments;

  // Isolate vocal speech formants (300–3200Hz) so low-end BGM kick/bass & high-end shimmer
  // cannot mask or trigger false speech onset detection.
  const vocalSamples = applyVocalBandpassFilter(monoSamples, sampleRate, 300, 3200);

  const totalAudioSec = vocalSamples.length / sampleRate;
  const frameRms = new Float32Array(numFrames);
  for (let f = 0; f < numFrames; f++) {
    const startIdx = f * frameSamples;
    const endIdx = Math.min(vocalSamples.length, startIdx + frameSamples);
    let sumSq = 0;
    for (let i = startIdx; i < endIdx; i++) {
      const v = vocalSamples[i];
      sumSq += v * v;
    }
    frameRms[f] = Math.sqrt(sumSq / Math.max(1, endIdx - startIdx));
  }

  const measureWindowRms = (startSec: number, durationSec: number): number => {
    const s0 = Math.max(0, Math.floor(startSec * sampleRate));
    const s1 = Math.min(
      vocalSamples.length,
      Math.max(s0 + 1, Math.ceil((startSec + durationSec) * sampleRate))
    );
    if (s1 <= s0) return 0;
    let sumSq = 0;
    for (let i = s0; i < s1; i++) {
      const v = vocalSamples[i];
      sumSq += v * v;
    }
    return Math.sqrt(sumSq / (s1 - s0));
  };

  // Estimate local BGM floor (20th percentile vocal-band RMS in ±2.5s window) so steady
  // mid-band background music does not fool onset detection.
  const estimateLocalBgmFloor = (centerSec: number): number => {
    const winLo = Math.max(0, Math.floor((centerSec - 2.5) / frameSec));
    const winHi = Math.min(numFrames - 1, Math.ceil((centerSec + 2.5) / frameSec));
    const count = winHi - winLo + 1;
    if (count < 10) return 0;
    const slice = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      slice[i] = frameRms[winLo + i];
    }
    slice.sort();
    const p20Idx = Math.max(0, Math.min(count - 1, Math.floor(count * 0.2)));
    return slice[p20Idx];
  };

  const sustainedFrames = Math.max(1, Math.ceil(sustainedSpeechSec / frameSec));
  const parsed = segments.map((seg) => ({
    startSec: parseFlexibleTimecodeToSeconds(seg.startTime),
    endSec: parseFlexibleTimecodeToSeconds(seg.endTime),
  }));

  const result: T[] = [];
  let prevResolvedEndSec: number | null = null;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const origStart = parsed[i].startSec;
    const origEnd = parsed[i].endSec;

    if (origStart === null) {
      result.push(seg);
      if (origEnd !== null) prevResolvedEndSec = origEnd;
      continue;
    }

    const localFloorRms = estimateLocalBgmFloor(origStart);
    const effectiveSilenceThreshold = Math.max(silenceRmsThreshold, localFloorRms * 1.45);
    const effectiveSpeechThreshold = Math.max(speechRmsThreshold, localFloorRms * 2.15);

    const startRms = measureWindowRms(origStart, onsetCheckWindowSec);
    if (startRms >= effectiveSilenceThreshold) {
      result.push(seg);
      prevResolvedEndSec = origEnd !== null ? Math.max(origStart + 0.25, origEnd) : origStart + 0.25;
      continue;
    }

    const nextStart = i + 1 < parsed.length ? parsed[i + 1].startSec : null;
    const minGuardFromPrev = prevResolvedEndSec !== null ? prevResolvedEndSec + 0.05 : 0;
    const lowerBoundSec = Math.max(0, origStart - maxSearchSec, minGuardFromPrev);
    const upperBoundSec = Math.min(
      Math.max(0, totalAudioSec - 0.1),
      origStart + maxSearchSec,
      nextStart !== null ? nextStart - 0.25 : totalAudioSec
    );

    if (upperBoundSec <= lowerBoundSec) {
      result.push(seg);
      prevResolvedEndSec = origEnd !== null ? Math.max(origStart + 0.25, origEnd) : origStart + 0.25;
      continue;
    }

    const loFrame = Math.max(0, Math.floor(lowerBoundSec / frameSec));
    const hiFrame = Math.min(numFrames - sustainedFrames, Math.ceil(upperBoundSec / frameSec));

    let bestOnsetSec: number | null = null;
    let bestDist = Number.POSITIVE_INFINITY;

    for (let f = loFrame; f <= hiFrame; f++) {
      // Must be a true speech onset transition (or the first active frame right at loFrame)
      if (f > loFrame && frameRms[f - 1] >= effectiveSpeechThreshold) {
        continue;
      }
      let isSustained = true;
      for (let k = 0; k < sustainedFrames; k++) {
        if (frameRms[f + k] < effectiveSpeechThreshold) {
          isSustained = false;
          break;
        }
      }
      if (!isSustained) continue;

      const candidateSec = f * frameSec;
      const dist = Math.abs(candidateSec - origStart);
      if (dist < bestDist) {
        bestDist = dist;
        bestOnsetSec = candidateSec;
      }
    }

    if (bestOnsetSec === null) {
      result.push(seg);
      prevResolvedEndSec = origEnd !== null ? Math.max(origStart + 0.25, origEnd) : origStart + 0.25;
      continue;
    }

    // Add tiny 20ms pre-consonant cushion while never crossing lowerBoundSec
    const snappedStartSec = Math.max(lowerBoundSec, Math.min(upperBoundSec, bestOnsetSec - 0.02));
    const deltaSec = snappedStartSec - origStart;

    let snappedEndSec: number | null = null;
    if (origEnd !== null) {
      const shiftedEnd = origEnd + deltaSec;
      const maxAllowedEnd =
        nextStart !== null
          ? Math.min(totalAudioSec, nextStart - 0.05)
          : totalAudioSec;
      snappedEndSec = Math.min(
        Math.max(snappedStartSec + 0.25, maxAllowedEnd),
        Math.max(snappedStartSec + 0.25, shiftedEnd)
      );
      if (nextStart !== null && snappedEndSec > nextStart - 0.05) {
        snappedEndSec = Math.max(snappedStartSec + 0.25, nextStart - 0.05);
      }
    }

    prevResolvedEndSec = snappedEndSec ?? snappedStartSec + 0.25;

    result.push({
      ...seg,
      startTime: formatSecondsToTimecode(snappedStartSec),
      ...(origEnd !== null && snappedEndSec !== null
        ? { endTime: formatSecondsToTimecode(snappedEndSec) }
        : {}),
    });
  }

  return result;
}
