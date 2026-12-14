import type { BuiltinBgmId, BuiltinSfxId, CustomAudioAsset, MixerSettings } from '../types';
import {
  audioBufferToWavBlob,
  base64ToUint8Array,
  computeWaveformPeaks,
  parseGeminiAudioBytes,
} from './wavEncoder';
import { ensureWavBytes } from '../utils/ttsHelpers';
import { getBuiltinBgmBuffer, getBuiltinSfxBuffer } from './synthLibrary';
import {
  computeMixTimeline,
  computeVideoSyncedTimeline,
  type ScheduledVoiceEvent,
  type TimelineSegmentInput,
  type VideoSyncedSegmentInput,
} from './timelineMath';
import { trimAudioBufferSilence } from './silenceTrimmer';

const MIX_SAMPLE_RATE = 44100;

function allocateAudioBuffer(
  numChannels: number,
  frameCount: number,
  sampleRate: number
): AudioBuffer {
  if (typeof AudioBuffer === 'function') {
    try {
      return new AudioBuffer({
        numberOfChannels: numChannels,
        length: frameCount,
        sampleRate,
      });
    } catch {
      const ctx = new OfflineAudioContext(numChannels, frameCount, sampleRate);
      return ctx.createBuffer(numChannels, frameCount, sampleRate);
    }
  }
  const ctx = new OfflineAudioContext(numChannels, frameCount, sampleRate);
  return ctx.createBuffer(numChannels, frameCount, sampleRate);
}

/**
 * Generates a clean silent AudioBuffer of the requested duration (clamped 0.25s..12s).
 * Used when a line has no pronounceable text or as a non-fatal per-line batch fallback.
 */
export function createSilentAudioBuffer(
  durationSec = 1.0,
  sampleRate = 24000
): AudioBuffer {
  const safeDuration = Math.max(0.25, Math.min(12, Number.isFinite(durationSec) ? durationSec : 1.0));
  const frameCount = Math.max(1, Math.round(safeDuration * sampleRate));
  return allocateAudioBuffer(1, frameCount, sampleRate);
}

/**
 * Converts Gemini TTS Base64 output (either RIFF WAV or raw 16-bit L16 PCM)
 * into a guaranteed-playable WAV Blob (wrapping a 44-byte RIFF header when raw PCM).
 */
export function base64GeminiAudioToWavBlob(
  base64: string,
  mimeType?: string,
  defaultSampleRate = 24000
): Blob {
  const bytes = base64ToUint8Array(base64);
  const ensured = ensureWavBytes(bytes, mimeType, defaultSampleRate);
  const copy = new Uint8Array(ensured.wavBytes.byteLength);
  copy.set(ensured.wavBytes);
  return new Blob([copy.buffer], { type: ensured.mimeType });
}

/**
 * Decodes Gemini TTS Base64 output (either RIFF WAV or raw 16-bit L16 PCM)
 * directly into a Web Audio AudioBuffer without external fetches.
 */
export function decodeArrayBufferGeminiAudio(
  buffer: ArrayBuffer,
  defaultSampleRate = 24000
): AudioBuffer {
  const bytes = new Uint8Array(buffer);
  if (bytes.byteLength < 2) {
    throw new Error('Dữ liệu âm thanh trong cache bị rỗng hoặc quá ngắn.');
  }
  const parsed = parseGeminiAudioBytes(bytes, defaultSampleRate);
  const numChannels = Math.max(1, parsed.channels.length);
  const frameCount = parsed.channels[0]?.length ?? 0;
  if (frameCount === 0) {
    throw new Error('Không thể giải mã khung âm thanh PCM từ cache.');
  }
  const audioBuffer = allocateAudioBuffer(numChannels, frameCount, parsed.sampleRate);
  for (let ch = 0; ch < numChannels; ch++) {
    audioBuffer.getChannelData(ch).set(parsed.channels[ch]);
  }
  return audioBuffer;
}

export function decodeBase64GeminiAudio(
  base64: string,
  defaultSampleRate = 24000
): AudioBuffer {
  const bytes = base64ToUint8Array(base64);
  if (bytes.byteLength < 2) {
    throw new Error('Dữ liệu âm thanh trả về từ Gemini bị rỗng hoặc quá ngắn.');
  }
  const parsed = parseGeminiAudioBytes(bytes, defaultSampleRate);
  const numChannels = Math.max(1, parsed.channels.length);
  const frameCount = parsed.channels[0]?.length ?? 0;
  if (frameCount === 0) {
    throw new Error('Không thể giải mã khung âm thanh PCM từ dữ liệu Gemini.');
  }

  const audioBuffer = allocateAudioBuffer(numChannels, frameCount, parsed.sampleRate);
  for (let ch = 0; ch < numChannels; ch++) {
    audioBuffer.getChannelData(ch).set(parsed.channels[ch]);
  }
  return audioBuffer;
}

const MAX_DECODED_AUDIO_CACHE = 6;
const decodedAudioFileCache = new Map<string, AudioBuffer>();

export function buildAudioFileCacheKey(file: Pick<File, 'name' | 'size' | 'lastModified'>): string {
  return `${file.name}::${file.size}::${file.lastModified}`;
}

export function getDecodedAudioCacheSize(): number {
  return decodedAudioFileCache.size;
}

export function clearDecodedAudioCache(): void {
  decodedAudioFileCache.clear();
}

/**
 * Stores an already-decoded AudioBuffer (e.g. from Step 1 Audio-First extraction)
 * into the session RAM cache so subsequent previews/mixes reuse it in 0ms.
 */
export function seedDecodedAudioCache(
  file: Pick<File, 'name' | 'size' | 'lastModified'>,
  buffer: AudioBuffer
): void {
  const cacheKey = buildAudioFileCacheKey(file);
  if (decodedAudioFileCache.has(cacheKey)) {
    decodedAudioFileCache.delete(cacheKey);
  } else if (decodedAudioFileCache.size >= MAX_DECODED_AUDIO_CACHE) {
    const oldest = decodedAudioFileCache.keys().next().value;
    if (oldest) decodedAudioFileCache.delete(oldest);
  }
  decodedAudioFileCache.set(cacheKey, buffer);
}

/**
 * Decodes a user-uploaded MP3/WAV/Video file into an AudioBuffer with in-session RAM caching
 * so subsequent previews, re-mixes, and exports reuse the decoded buffer in 0ms.
 */
export async function decodeUploadedAudioFile(file: File): Promise<AudioBuffer> {
  const cacheKey = buildAudioFileCacheKey(file);
  const cached = decodedAudioFileCache.get(cacheKey);
  if (cached) {
    // Refresh LRU order
    decodedAudioFileCache.delete(cacheKey);
    decodedAudioFileCache.set(cacheKey, cached);
    return cached;
  }

  const arrayBuffer = await file.arrayBuffer();
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new AudioCtx();
  try {
    const decoded = await ctx.decodeAudioData(arrayBuffer.slice(0));
    if (decodedAudioFileCache.size >= MAX_DECODED_AUDIO_CACHE) {
      const oldest = decodedAudioFileCache.keys().next().value;
      if (oldest) decodedAudioFileCache.delete(oldest);
    }
    decodedAudioFileCache.set(cacheKey, decoded);
    return decoded;
  } finally {
    await ctx.close().catch(() => {});
  }
}

export interface MixVoiceSegment {
  id: string;
  buffer: AudioBuffer;
  sfxBefore: string;
  sfxAfter: string;
  targetStartSec?: number | null;
  targetEndSec?: number | null;
  alreadyTrimmed?: boolean;
}

export interface RenderMixOutput {
  mixedBlob: Blob;
  voiceOnlyBlob: Blob;
  mixedPeaks: number[];
  voicePeaks: number[];
  durationSec: number;
  voiceEvents: ScheduledVoiceEvent[];
  trimmedDurationById: Record<string, number>;
  rawDurationById: Record<string, number>;
}

async function resolveSfxBuffer(
  id: string,
  customSfxList: CustomAudioAsset[]
): Promise<AudioBuffer | null> {
  if (!id || id === 'none') return null;
  const custom = customSfxList.find((item) => item.id === id);
  if (custom) return custom.buffer;
  return getBuiltinSfxBuffer(id as BuiltinSfxId);
}

async function resolveBgmBuffer(
  id: string,
  customBgmList: CustomAudioAsset[]
): Promise<AudioBuffer | null> {
  if (!id || id === 'none') return null;
  const custom = customBgmList.find((item) => item.id === id);
  if (custom) return custom.buffer;
  return getBuiltinBgmBuffer(id as BuiltinBgmId);
}

/**
 * Mixes Voices + precisely positioned Before/After SFX + BGM (with Auto-Ducking & Fade-in/out)
 * via OfflineAudioContext, producing both the Master Mix WAV and clean Voice-Only WAV.
 * Supports both classic sequential flow AND millisecond-accurate Video Time-Sync placement.
 */
export async function renderStudioMix(params: {
  voiceSegments: MixVoiceSegment[];
  settings: MixerSettings;
  customBgmList: CustomAudioAsset[];
  customSfxList: CustomAudioAsset[];
  videoDurationSec?: number;
}): Promise<RenderMixOutput> {
  const { voiceSegments, settings, customBgmList, customSfxList, videoDurationSec } = params;

  const bgmBuffer = await resolveBgmBuffer(settings.bgmSelection, customBgmList);

  // Pre-resolve every unique SFX used on the timeline
  const sfxBufferMap = new Map<string, AudioBuffer>();
  for (const seg of voiceSegments) {
    for (const sfxId of [seg.sfxBefore, seg.sfxAfter]) {
      if (sfxId && sfxId !== 'none' && !sfxBufferMap.has(sfxId)) {
        const buf = await resolveSfxBuffer(sfxId, customSfxList);
        if (buf) sfxBufferMap.set(sfxId, buf);
      }
    }
  }

  // In Video Time-Sync mode, strip leading/trailing TTS silence (~0.01 threshold) so speech hits exact timestamps
  const rawDurationById: Record<string, number> = {};
  const trimmedDurationById: Record<string, number> = {};
  const preparedSegments = voiceSegments.map((seg) => {
    rawDurationById[seg.id] = seg.buffer.duration;
    const processedBuffer =
      settings.videoTimeSync && !seg.alreadyTrimmed
        ? trimAudioBufferSilence(seg.buffer, { threshold: 0.01 })
        : seg.buffer;
    trimmedDurationById[seg.id] = processedBuffer.duration;
    return {
      ...seg,
      buffer: processedBuffer,
    };
  });

  const bgmBaseGain = bgmBuffer ? (settings.bgmVolume / 100) * 0.72 : 0;
  const sfxGainLevel = (settings.sfxVolume / 100) * 0.9;

  const timeline = settings.videoTimeSync
    ? computeVideoSyncedTimeline(
        preparedSegments.map(
          (seg): VideoSyncedSegmentInput => ({
            id: seg.id,
            voiceDurationSec: seg.buffer.duration,
            targetStartSec: seg.targetStartSec ?? null,
            targetEndSec: seg.targetEndSec ?? null,
            sfxBeforeId: seg.sfxBefore,
            sfxBeforeDurationSec: sfxBufferMap.get(seg.sfxBefore)?.duration ?? 0,
            sfxAfterId: seg.sfxAfter,
            sfxAfterDurationSec: sfxBufferMap.get(seg.sfxAfter)?.duration ?? 0,
          })
        ),
        {
          playbackSpeed: settings.playbackSpeed,
          autoFitToSlot: settings.autoFitToSlot,
          maxAutoFitRate: 1.3,
          minGapSec: 0.08,
          slotSafetyMarginSec: 0.1,
          videoDurationSec: videoDurationSec ?? 0,
          bgmBaseGain,
          autoDucking: settings.autoDucking,
          fadeInOut: settings.fadeInOut,
          hasBgm: Boolean(bgmBuffer && bgmBaseGain > 0),
        }
      )
    : computeMixTimeline(
        preparedSegments.map(
          (seg): TimelineSegmentInput => ({
            id: seg.id,
            voiceDurationSec: seg.buffer.duration,
            sfxBeforeId: seg.sfxBefore,
            sfxBeforeDurationSec: sfxBufferMap.get(seg.sfxBefore)?.duration ?? 0,
            sfxAfterId: seg.sfxAfter,
            sfxAfterDurationSec: sfxBufferMap.get(seg.sfxAfter)?.duration ?? 0,
          })
        ),
        {
          playbackSpeed: settings.playbackSpeed,
          linePauseSec: settings.linePauseSec,
          bgmBaseGain,
          autoDucking: settings.autoDucking,
          fadeInOut: settings.fadeInOut,
          hasBgm: Boolean(bgmBuffer && bgmBaseGain > 0),
        }
      );

  const totalSamples = Math.max(1, Math.ceil(timeline.totalDurationSec * MIX_SAMPLE_RATE));

  // Render Pass 1: Master Mix (Voices + SFX + Auto-Ducked BGM)
  const masterCtx = new OfflineAudioContext(2, totalSamples, MIX_SAMPLE_RATE);

  // Soft studio limiter/compressor on master bus to keep vocals crisp & prevent clipping
  const masterCompressor = masterCtx.createDynamicsCompressor();
  masterCompressor.threshold.value = -4;
  masterCompressor.knee.value = 8;
  masterCompressor.ratio.value = 3.5;
  masterCompressor.attack.value = 0.005;
  masterCompressor.release.value = 0.12;
  masterCompressor.connect(masterCtx.destination);

  // Schedule BGM track with looping + Auto-Ducking + Fade-in/out envelope
  if (bgmBuffer && bgmBaseGain > 0.001) {
    const bgmSource = masterCtx.createBufferSource();
    bgmSource.buffer = bgmBuffer;
    bgmSource.loop = true;

    const bgmGainNode = masterCtx.createGain();
    const env = timeline.bgmGainEnvelope;
    if (env.length > 0) {
      let lastTime = Math.max(0, env[0].timeSec);
      bgmGainNode.gain.setValueAtTime(Math.max(0, env[0].gain), lastTime);
      for (let i = 1; i < env.length; i++) {
        const nextTime = Math.max(lastTime, env[i].timeSec);
        bgmGainNode.gain.linearRampToValueAtTime(Math.max(0, env[i].gain), nextTime);
        lastTime = nextTime;
      }
    }

    bgmSource.connect(bgmGainNode).connect(masterCompressor);
    bgmSource.start(0);
    bgmSource.stop(timeline.totalDurationSec);
  }

  // Schedule SFX cues
  for (const sfxEv of timeline.sfxEvents) {
    const buf = sfxBufferMap.get(sfxEv.sfxId);
    if (!buf || sfxGainLevel <= 0.001) continue;
    const src = masterCtx.createBufferSource();
    src.buffer = buf;
    const gain = masterCtx.createGain();
    gain.gain.value = sfxGainLevel;
    src.connect(gain).connect(masterCompressor);
    src.start(sfxEv.startSec);
  }

  // Schedule Voice lines in Master Mix
  const voiceById = new Map(preparedSegments.map((s) => [s.id, s]));
  for (const vEv of timeline.voiceEvents) {
    const seg = voiceById.get(vEv.id);
    if (!seg) continue;
    const src = masterCtx.createBufferSource();
    src.buffer = seg.buffer;
    src.playbackRate.value = vEv.playbackRate;

    const voiceGain = masterCtx.createGain();
    voiceGain.gain.value = 1.05;

    src.connect(voiceGain).connect(masterCompressor);
    src.start(vEv.startSec);
  }

  // Render Pass 2: Clean Voice-Only track at 24kHz Mono (native Gemini TTS rate, saves ~60% RAM & speeds up render)
  const VOICE_ONLY_SAMPLE_RATE = 24000;
  const voiceTotalSamples = Math.max(1, Math.ceil(timeline.totalDurationSec * VOICE_ONLY_SAMPLE_RATE));
  const voiceCtx = new OfflineAudioContext(1, voiceTotalSamples, VOICE_ONLY_SAMPLE_RATE);
  for (const vEv of timeline.voiceEvents) {
    const seg = voiceById.get(vEv.id);
    if (!seg) continue;
    const src = voiceCtx.createBufferSource();
    src.buffer = seg.buffer;
    src.playbackRate.value = vEv.playbackRate;
    src.connect(voiceCtx.destination);
    src.start(vEv.startSec);
  }

  // Execute both OfflineAudioContext renders concurrently for near-instant multi-track output
  const [mixedBuffer, voiceOnlyBuffer] = await Promise.all([
    masterCtx.startRendering(),
    voiceCtx.startRendering(),
  ]);

  return {
    mixedBlob: audioBufferToWavBlob(mixedBuffer),
    voiceOnlyBlob: audioBufferToWavBlob(voiceOnlyBuffer),
    mixedPeaks: computeWaveformPeaks(mixedBuffer.getChannelData(0), 100),
    voicePeaks: computeWaveformPeaks(voiceOnlyBuffer.getChannelData(0), 100),
    durationSec: timeline.totalDurationSec,
    voiceEvents: timeline.voiceEvents,
    trimmedDurationById,
    rawDurationById,
  };
}
