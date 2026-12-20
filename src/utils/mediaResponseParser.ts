import { sanitizeRawApiError } from './modelSelector.ts';

export interface AudioAmplitudeMetrics {
  peak: number;
  rms: number;
  isSilent: boolean;
}

/**
 * Measures peak and RMS amplitude of a mono Float32 PCM buffer to detect silent / corrupted audio extractions.
 */
export function computeAudioAmplitudeMetrics(
  samples: Float32Array
): AudioAmplitudeMetrics {
  if (!samples || samples.length === 0) {
    return { peak: 0, rms: 0, isSilent: true };
  }

  let peak = 0;
  let sumSquares = 0;
  const len = samples.length;
  for (let i = 0; i < len; i++) {
    const v = samples[i];
    if (!Number.isFinite(v)) continue;
    const abs = v < 0 ? -v : v;
    if (abs > peak) peak = abs;
    sumSquares += v * v;
  }

  const rms = Math.sqrt(sumSquares / len);
  const isSilent = peak < 0.0005 || rms < 0.0001;
  return { peak, rms, isSilent };
}

export interface NormalizedMediaCharacter {
  id: string;
  name: string;
  gender: string;
  ageGroup: string;
  ageRange?: string;
  socialRole?: string;
  relationship?: string;
  toneStyle?: string;
  analysisReason?: string;
  voiceId: string;
  voiceName: string;
  defaultTone?: string;
  actingDirection?: string;
  previewGreetingKhmer?: string;
  previewGreetingVi?: string;
}

export interface NormalizedMediaSegment {
  speakerId: string;
  characterName: string;
  startTime?: string;
  endTime?: string;
  khmerText: string;
  vietnameseText: string;
  vietnameseMeaning: string;
  emotion: string;
  actingNote: string;
}

export interface NormalizedMediaPayload {
  detectedMode: 'single' | 'duo';
  speakerMode: 'single' | 'duo';
  speakerCount: number;
  speakersSummary: string;
  reason: string;
  title: string;
  detectedLanguage: string;
  contextSummary: string;
  relationship?: string;
  characters: NormalizedMediaCharacter[];
  segments: NormalizedMediaSegment[];
  lines: NormalizedMediaSegment[];
  usedPlainTextFallback?: boolean;
}

function readFirstNonEmptyString(
  obj: Record<string, unknown>,
  keys: string[]
): string {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
    if (typeof val === 'number' && Number.isFinite(val)) {
      return String(val);
    }
  }
  return '';
}

function formatFallbackSecToTimecode(sec: number): string {
  const safe = Math.max(0, sec);
  const mins = Math.floor(safe / 60);
  const rem = safe - mins * 60;
  return `${String(mins).padStart(2, '0')}:${rem.toFixed(1).padStart(4, '0')}`;
}

function parseLooseTimecodeToSec(raw?: string): number | null {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(',', '.').replace(/[^0-9:.]/g, '');
  if (!cleaned) return null;
  const parts = cleaned.split(':');
  if (parts.length === 1) {
    const val = Number(parts[0]);
    return Number.isFinite(val) && val >= 0 ? val : null;
  }
  if (parts.length === 2) {
    const mins = Number(parts[0]);
    const secs = Number(parts[1]);
    if (!Number.isFinite(mins) || !Number.isFinite(secs) || mins < 0 || secs < 0) return null;
    return mins * 60 + secs;
  }
  if (parts.length === 3) {
    const hrs = Number(parts[0]);
    const mins = Number(parts[1]);
    const secs = Number(parts[2]);
    if (
      !Number.isFinite(hrs) ||
      !Number.isFinite(mins) ||
      !Number.isFinite(secs) ||
      hrs < 0 ||
      mins < 0 ||
      secs < 0
    ) {
      return null;
    }
    return hrs * 3600 + mins * 60 + secs;
  }
  return null;
}

/**
 * Guarantees strictly valid `startTime < endTime` for every parsed segment:
 * - Missing timestamps fall back to deterministic `fallbackStartSec` -> `fallbackStartSec + 3.2s`.
 * - Reversed timestamps (`endSec < startSec`) are swapped cleanly.
 * - Equal timestamps (`endSec === startSec`) are extended by `+2.5s` so slot math never divides by zero.
 */
export function normalizeSegmentTimeRange(
  rawStart: string | undefined,
  rawEnd: string | undefined,
  fallbackStartSec: number
): { startTime: string; endTime: string } {
  const parsedStart = parseLooseTimecodeToSec(rawStart);
  const parsedEnd = parseLooseTimecodeToSec(rawEnd);

  if (parsedStart === null && parsedEnd === null) {
    return {
      startTime: formatFallbackSecToTimecode(fallbackStartSec),
      endTime: formatFallbackSecToTimecode(fallbackStartSec + 3.2),
    };
  }
  if (parsedStart !== null && parsedEnd === null) {
    return {
      startTime: rawStart!.trim(),
      endTime: formatFallbackSecToTimecode(parsedStart + 3.2),
    };
  }
  if (parsedStart === null && parsedEnd !== null) {
    const startSec = Math.max(0, parsedEnd - 3.2);
    const endSec = parsedEnd <= startSec ? startSec + 2.5 : parsedEnd;
    return {
      startTime: formatFallbackSecToTimecode(startSec),
      endTime: formatFallbackSecToTimecode(endSec),
    };
  }

  let startSec = parsedStart!;
  let endSec = parsedEnd!;
  if (endSec < startSec) {
    // Reversed timestamps: swap cleanly
    const tmp = startSec;
    startSec = endSec;
    endSec = tmp;
    return {
      startTime: formatFallbackSecToTimecode(startSec),
      endTime: formatFallbackSecToTimecode(endSec),
    };
  }
  if (endSec <= startSec + 0.05) {
    // Identical or near-zero window: extend end time cleanly
    return {
      startTime: rawStart!.trim(),
      endTime: formatFallbackSecToTimecode(startSec + 2.5),
    };
  }
  return {
    startTime: rawStart!.trim(),
    endTime: rawEnd!.trim(),
  };
}

const CONTAINER_ARRAY_KEYS = [
  'seg',
  'segments',
  'dialogues',
  'lines',
  'transcript',
  'items',
  'utterances',
  'script',
] as const;

const CONTAINER_CHAR_KEYS = ['ch', 'characters', 'speakers'] as const;

const KHMER_SCRIPT_REGEX = /[\u1780-\u17FF]/;

const KHMER_FALLBACK_SKIP_KEYS = new Set([
  'id',
  'p',
  'speakerid',
  'speaker_id',
  'characterid',
  'character_id',
  's',
  'e',
  'starttime',
  'start_time',
  'start',
  'from',
  'endtime',
  'end_time',
  'end',
  'to',
  'm',
  'emotion',
  'mood',
  'tone',
  'voiceid',
  'voicename',
  'v',
  'vietnamesetext',
  'vietnamese_text',
  'vietnamesemeaning',
  'vietnamese_meaning',
  'vietnamese',
  'vi',
  'vn',
  'vi_text',
]);

function hasDirectDialogueText(obj: Record<string, unknown>): boolean {
  const k = obj.k;
  const khmerText = obj.khmerText;
  return (
    (typeof k === 'string' && k.trim().length > 0) ||
    (typeof khmerText === 'string' && khmerText.trim().length > 0)
  );
}

function isMediaAnalysisContainerObject(val: unknown): val is Record<string, unknown> {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const obj = val as Record<string, unknown>;
  if (hasDirectDialogueText(obj)) return false;

  for (const key of CONTAINER_ARRAY_KEYS) {
    if (Array.isArray(obj[key])) return true;
  }
  for (const key of CONTAINER_CHAR_KEYS) {
    if (Array.isArray(obj[key])) return true;
  }
  if (typeof obj.detectedMode === 'string' || typeof obj.speakerMode === 'string') {
    return true;
  }
  return false;
}

function extractContainerArray(
  obj: Record<string, unknown>,
  keys: readonly string[]
): unknown[] {
  for (const key of keys) {
    const val = obj[key];
    if (Array.isArray(val) && val.length > 0) {
      return val;
    }
  }
  return [];
}

/**
 * Unwraps array-wrapped top-level container responses such as `[{ detectedMode, ch: [...], seg: [...] }]`
 * (or merges multiple container elements when Gemini splits a single chunk into `[{ seg: [...] }, { seg: [...] }]`).
 * Genuine arrays of dialogue lines (`[{ k: '...', v: '...' }, ...]`) are returned untouched.
 */
function unwrapContainerPayload(parsed: unknown): unknown {
  if (!Array.isArray(parsed) || parsed.length === 0) {
    return parsed;
  }
  if (!isMediaAnalysisContainerObject(parsed[0])) {
    return parsed;
  }
  if (parsed.length === 1) {
    return parsed[0];
  }

  const first = parsed[0];
  const merged: Record<string, unknown> = { ...first };
  const mergedChars: unknown[] = [];
  const seenCharKeys = new Set<string>();
  const mergedSegs: unknown[] = [];

  for (const elem of parsed) {
    if (!isMediaAnalysisContainerObject(elem)) continue;

    const chars = extractContainerArray(elem, CONTAINER_CHAR_KEYS);
    for (const c of chars) {
      if (c && typeof c === 'object') {
        const cRec = c as Record<string, unknown>;
        const dedupeKey = String(
          cRec.id ?? cRec.p ?? cRec.name ?? cRec.n ?? ''
        )
          .trim()
          .toLowerCase();
        if (dedupeKey && seenCharKeys.has(dedupeKey)) continue;
        if (dedupeKey) seenCharKeys.add(dedupeKey);
      }
      mergedChars.push(c);
    }

    const segs = extractContainerArray(elem, CONTAINER_ARRAY_KEYS);
    if (segs.length > 0) {
      mergedSegs.push(...segs);
    }
  }

  for (const key of CONTAINER_ARRAY_KEYS) {
    delete merged[key];
  }
  for (const key of CONTAINER_CHAR_KEYS) {
    delete merged[key];
  }
  merged.ch = mergedChars;
  merged.seg = mergedSegs;
  return merged;
}

function findFallbackKhmerUnicodeValue(item: Record<string, unknown>): string {
  for (const [key, val] of Object.entries(item)) {
    if (typeof val !== 'string') continue;
    if (KHMER_FALLBACK_SKIP_KEYS.has(key.toLowerCase())) continue;
    const trimmed = val.trim();
    if (trimmed && KHMER_SCRIPT_REGEX.test(trimmed)) {
      return trimmed;
    }
  }
  return '';
}

/**
 * Extracts raw segment objects from any JSON structure Gemini may return:
 * `segments || dialogues || lines || transcript || items || (Array.isArray(parsed) ? parsed : [])`,
 * transparently unwrapping container arrays `[{ seg: [...] }]`.
 */
export function extractRawSegmentEntries(parsed: unknown): unknown[] {
  const unwrapped = unwrapContainerPayload(parsed);
  if (Array.isArray(unwrapped)) {
    return unwrapped;
  }
  if (!unwrapped || typeof unwrapped !== 'object') {
    return [];
  }
  const rec = unwrapped as Record<string, unknown>;
  const candidates = [
    rec.seg,
    rec.segments,
    rec.dialogues,
    rec.lines,
    rec.transcript,
    rec.items,
    rec.utterances,
    rec.script,
  ];
  for (const candidate of candidates) {
    if (Array.isArray(candidate) && candidate.length > 0) {
      return candidate;
    }
  }
  // If nested under `data` or `result`
  if (rec.data && typeof rec.data === 'object') {
    const nested = extractRawSegmentEntries(rec.data);
    if (nested.length > 0) return nested;
  }
  if (rec.result && typeof rec.result === 'object') {
    const nested = extractRawSegmentEntries(rec.result);
    if (nested.length > 0) return nested;
  }
  return [];
}

/**
 * Normalizes any Gemini media-analysis JSON (unified `segments`/`characters` OR legacy `lines`/`dialogues`/`transcript`/`items`
 * OR array-wrapped container `[{ ch, seg }]`) into a rock-solid canonical structure without dropping valid segments.
 */
export function normalizeMediaAnalysisPayload(
  parsed: unknown
): NormalizedMediaPayload {
  const unwrapped = unwrapContainerPayload(parsed);
  const rec: Record<string, unknown> =
    unwrapped && typeof unwrapped === 'object' && !Array.isArray(unwrapped)
      ? (unwrapped as Record<string, unknown>)
      : {};

  const rawEntries = extractRawSegmentEntries(unwrapped);
  const rawChars = Array.isArray(rec.ch)
    ? rec.ch
    : Array.isArray(rec.characters)
      ? rec.characters
      : Array.isArray(rec.speakers)
        ? rec.speakers
        : [];

  const characters: NormalizedMediaCharacter[] = [];
  const charById = new Map<string, NormalizedMediaCharacter>();
  const charByLowerName = new Map<string, NormalizedMediaCharacter>();

  const topLevelRelationship =
    readFirstNonEmptyString(rec, ['rel', 'relationship', 'relationshipSummary', 'socialRelationship']) ||
    undefined;

  rawChars.forEach((rawItem, idx) => {
    if (!rawItem || typeof rawItem !== 'object') return;
    const item = rawItem as Record<string, unknown>;
    const id = readFirstNonEmptyString(item, ['id', 'p', 'speakerId', 'characterId']) || `spk_${idx + 1}`;
    const name =
      readFirstNonEmptyString(item, ['name', 'n', 'characterName', 'speaker', 'label']) ||
      `Nhân vật ${idx + 1}`;
    const voiceId =
      readFirstNonEmptyString(item, ['voiceId', 'voiceName', 'v', 'voice']) ||
      (idx % 2 === 0 ? 'Zephyr' : 'Fenrir');
    const toneStyle =
      readFirstNonEmptyString(item, ['toneStyle', 't', 'defaultTone', 'tone', 'voiceTone']) || undefined;
    const normalizedChar: NormalizedMediaCharacter = {
      id,
      name,
      gender: readFirstNonEmptyString(item, ['gender', 'g', 'sex']) || (idx % 2 === 0 ? 'female' : 'male'),
      ageGroup: readFirstNonEmptyString(item, ['ageGroup', 'a', 'age']) || 'young',
      ageRange: readFirstNonEmptyString(item, ['ageRange', 'ar', 'estimatedAge', 'ageSpan']) || undefined,
      socialRole:
        readFirstNonEmptyString(item, ['socialRole', 'r', 'role', 'position', 'status']) || undefined,
      relationship:
        readFirstNonEmptyString(item, ['relationship', 'rel', 'relation']) || topLevelRelationship,
      toneStyle,
      analysisReason:
        readFirstNonEmptyString(item, ['rs', 'analysisReason', 'reason', 'detectionReason']) || undefined,
      voiceId,
      voiceName: voiceId,
      defaultTone: toneStyle,
      actingDirection: readFirstNonEmptyString(item, ['actingDirection', 'direction']) || undefined,
      previewGreetingKhmer:
        readFirstNonEmptyString(item, ['previewGreetingKhmer']) || undefined,
      previewGreetingVi:
        readFirstNonEmptyString(item, ['previewGreetingVi']) || undefined,
    };
    characters.push(normalizedChar);
    charById.set(id.toLowerCase(), normalizedChar);
    charByLowerName.set(name.toLowerCase(), normalizedChar);
  });

  const segments: NormalizedMediaSegment[] = [];
  const discoveredSpeakerOrder: string[] = [];

  rawEntries.forEach((rawItem, idx) => {
    if (typeof rawItem === 'string') {
      const text = rawItem.trim();
      if (!text) return;
      const defaultSpk = characters[0];
      segments.push({
        speakerId: defaultSpk?.id || 'spk_1',
        characterName: defaultSpk?.name || 'Người nói chính',
        startTime: formatFallbackSecToTimecode(idx * 3.5),
        endTime: formatFallbackSecToTimecode(idx * 3.5 + 3.2),
        khmerText: text,
        vietnameseText: '',
        vietnameseMeaning: '',
        emotion: 'Tự nhiên',
        actingNote: '',
      });
      return;
    }

    if (!rawItem || typeof rawItem !== 'object') return;
    const item = rawItem as Record<string, unknown>;

    // Flexible text aliases + compact keys (`k`, `v`, `p`, `s`, `e`, `m`, `n`) + full/snake_case keys
    const primaryText =
      readFirstNonEmptyString(item, [
        'k',
        'khmerText',
        'khmer_text',
        'khmer',
        'km',
        'kh',
        'khmer_script',
        'khmerTranslation',
        'khmer_translation',
        'translation_khmer',
        'spoken_text',
        'text',
        'content',
        'dialogue',
        'line',
        'transcript',
        'speech',
        'subtitle',
        'utterance',
      ]) || findFallbackKhmerUnicodeValue(item);
    const vietnameseText = readFirstNonEmptyString(item, [
      'v',
      'vietnameseText',
      'vietnamese_text',
      'vietnameseMeaning',
      'vietnamese_meaning',
      'vietnamese',
      'vi',
      'vn',
      'vi_text',
      'meaning',
      'translation',
      'sourceText',
      'source_text',
      'originalText',
      'original_text',
      'source',
      't',
    ]);

    // ONLY filter out elements with zero text at all; keep any item with khmerText OR vietnameseText OR text OR translation
    const khmerText = primaryText || vietnameseText;
    if (!khmerText) return;

    const rawSpeakerRef = readFirstNonEmptyString(item, [
      'p',
      'speakerId',
      'speaker_id',
      'characterId',
      'character_id',
      'characterName',
      'character_name',
      'speakerName',
      'speaker_name',
      'speaker',
      'character',
      'name',
    ]);

    let matchedChar: NormalizedMediaCharacter | undefined;
    if (rawSpeakerRef) {
      const lowerRef = rawSpeakerRef.toLowerCase();
      matchedChar = charById.get(lowerRef) ?? charByLowerName.get(lowerRef);
      if (!matchedChar) {
        matchedChar = characters.find(
          (c) =>
            c.name.toLowerCase().includes(lowerRef) ||
            lowerRef.includes(c.name.toLowerCase()) ||
            c.id.toLowerCase() === lowerRef
        );
      }
    }

    let speakerId: string;
    let characterName: string;
    if (matchedChar) {
      speakerId = matchedChar.id;
      characterName = matchedChar.name;
    } else if (rawSpeakerRef) {
      if (!discoveredSpeakerOrder.includes(rawSpeakerRef)) {
        discoveredSpeakerOrder.push(rawSpeakerRef);
      }
      const spkIdx = discoveredSpeakerOrder.indexOf(rawSpeakerRef);
      speakerId = `spk_${spkIdx + 1}`;
      characterName = rawSpeakerRef;
    } else if (characters.length > 0) {
      const fallbackChar = characters[idx % characters.length];
      speakerId = fallbackChar.id;
      characterName = fallbackChar.name;
    } else {
      speakerId = 'spk_1';
      characterName = 'Nhân vật 1';
    }

    const fallbackStartSec = segments.length * 3.5;
    const rawStartTime = readFirstNonEmptyString(item, [
      's',
      'startTime',
      'start_time',
      'start',
      'from',
      'timestampStart',
      'timestamp_start',
    ]);
    const rawEndTime = readFirstNonEmptyString(item, [
      'e',
      'endTime',
      'end_time',
      'end',
      'to',
      'timestampEnd',
      'timestamp_end',
    ]);
    const { startTime, endTime } = normalizeSegmentTimeRange(
      rawStartTime || undefined,
      rawEndTime || undefined,
      fallbackStartSec
    );
    const emotion =
      readFirstNonEmptyString(item, ['m', 'emotion', 'tone', 'mood']) || 'Tự nhiên';
    const actingNote = readFirstNonEmptyString(item, ['n', 'actingNote', 'acting_note', 'note', 'style']);

    segments.push({
      speakerId,
      characterName,
      startTime,
      endTime,
      khmerText,
      vietnameseText,
      vietnameseMeaning: vietnameseText,
      emotion,
      actingNote,
    });
  });

  // Synthesize missing characters cleanly from discovered segments (up to 4 speakers)
  if (characters.length === 0 && segments.length > 0) {
    const uniqueNames: string[] = [];
    for (const seg of segments) {
      if (!uniqueNames.some((n) => n.toLowerCase() === seg.characterName.toLowerCase())) {
        uniqueNames.push(seg.characterName);
      }
      if (uniqueNames.length >= 4) break;
    }
    const defaultVoices = ['Zephyr', 'Fenrir', 'Kore', 'Charon'];
    uniqueNames.forEach((name, idx) => {
      const voiceId = defaultVoices[idx % defaultVoices.length];
      characters.push({
        id: `spk_${idx + 1}`,
        name,
        gender: idx % 2 === 0 ? 'Nữ' : 'Nam',
        ageGroup: 'Thanh niên',
        voiceId,
        voiceName: voiceId,
      });
    });
  }

  const uniqueSegmentSpeakers = new Set(
    segments.map((s) => s.characterName.trim().toLowerCase()).filter(Boolean)
  );
  const rawModeStr = readFirstNonEmptyString(rec, ['detectedMode', 'speakerMode']).toLowerCase();
  const explicitCount =
    typeof rec.speakerCount === 'number' && Number.isFinite(rec.speakerCount) && rec.speakerCount >= 1
      ? Math.round(rec.speakerCount)
      : undefined;

  let detectedMode: 'single' | 'duo';
  if (rawModeStr === 'single' || rawModeStr === 'solo' || rawModeStr === '1') {
    detectedMode = 'single';
  } else if (
    rawModeStr === 'duo' ||
    rawModeStr === 'dual' ||
    rawModeStr === 'multi' ||
    rawModeStr === '2' ||
    rawModeStr === '3' ||
    rawModeStr === '4'
  ) {
    detectedMode = 'duo';
  } else if (explicitCount !== undefined) {
    detectedMode = explicitCount >= 2 ? 'duo' : 'single';
  } else {
    detectedMode = characters.length >= 2 || uniqueSegmentSpeakers.size >= 2 ? 'duo' : 'single';
  }

  const speakerCount =
    explicitCount ?? (detectedMode === 'duo' ? Math.max(2, characters.length, uniqueSegmentSpeakers.size) : 1);

  return {
    detectedMode,
    speakerMode: detectedMode,
    speakerCount,
    speakersSummary:
      readFirstNonEmptyString(rec, ['speakersSummary']) ||
      (detectedMode === 'single'
        ? 'Độc thoại (1 nhân vật)'
        : `Đối thoại (${Math.min(4, Math.max(2, speakerCount))} nhân vật)`),
    reason:
      readFirstNonEmptyString(rec, ['reason']) ||
      (detectedMode === 'single'
        ? 'Nhận diện 1 giọng nói xuyên suốt nội dung.'
        : `Nhận diện ${Math.min(4, Math.max(2, speakerCount))} giọng nói đối đáp trong nội dung.`),
    title: readFirstNonEmptyString(rec, ['title']) || 'Kịch bản tách từ Video/Âm thanh',
    detectedLanguage: readFirstNonEmptyString(rec, ['detectedLanguage']) || 'Tự động nhận diện',
    contextSummary: readFirstNonEmptyString(rec, ['contextSummary']) || '',
    relationship:
      topLevelRelationship ||
      characters.map((c) => c.relationship).find(Boolean) ||
      undefined,
    characters,
    segments,
    lines: segments,
  };
}

/**
 * Parses plain-text fallback output requested when Gemini JSON mode returns 0 segments:
 *   [00:00 - 00:05] | Nhân vật 1 | <Câu tiếng Khmer> | <Nghĩa tiếng Việt>
 * Also tolerates slight formatting variations (missing brackets, en-dash, 3 columns, timestamps with decimals).
 */
export function parsePlainTextDialogueFallback(
  rawText: string
): NormalizedMediaPayload | null {
  if (!rawText || typeof rawText !== 'string') return null;

  const lines = rawText
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/^[-*•\d.)\s]+(?=\[|\d{1,2}:\d{2})/, '').trim())
    .filter((line) => line.length > 0 && !line.startsWith('```'));

  let explicitModeHeader: 'single' | 'duo' | null = null;
  let explicitRelationshipHeader: string | undefined;
  const parsedCharHeaders: Array<{
    name: string;
    gender?: string;
    ageGroup?: string;
    ageRange?: string;
    socialRole?: string;
    toneStyle?: string;
    analysisReason?: string;
  }> = [];
  const segments: NormalizedMediaSegment[] = [];
  const speakerNames: string[] = [];

  // Optional header lines: `MODE: single|duo`, `RELATIONSHIP: ...`, `CHAR: Name | gender | ageGroup | ageRange | socialRole | toneStyle | analysisReason`
  const modeHeaderRegex = /^(?:MODE|SPEAKER_MODE|CHẾ\s*ĐỘ)\s*[:=]\s*(single|solo|duo|dual|multi|1|2|3|4)\b/i;
  const relationshipHeaderRegex = /^(?:RELATIONSHIP|VAI\s*VẾ|MỐI\s*QUAN\s*HỆ)\s*[:=]\s*(.+)$/i;
  const charHeaderRegex = /^(?:CHAR|CHARACTER|SPEAKER|NHÂN\s*VẬT)\s*[:=]\s*(.+)$/i;

  // Format A (preferred): [00:00 - 00:05] | Nhân vật 1 | <Khmer> | <Vietnamese>
  const pipeRegex =
    /^\[?\s*(\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?)\s*(?:-|–|—|to|đến)\s*(\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?)\s*\]?\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)(?:\s*\|\s*(.*))?$/i;

  // Format B (3-column without explicit endTime): [00:02.4] | Nhân vật 1 | <Khmer> | <Vietnamese>
  const singleTimePipeRegex =
    /^\[?\s*(\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?)\s*\]?\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)(?:\s*\|\s*(.*))?$/i;

  // Format C (colon format): [00:00 - 00:05] Nhân vật 1: <Khmer> | <Vietnamese>
  const colonRegex =
    /^\[?\s*(\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?)\s*(?:-|–|—)\s*(\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?)\s*\]?\s*([^:|]{1,40}?)\s*:\s*(.+)$/;

  // Format D (time range + text without speaker column): [00:00 - 00:05] | <Khmer>
  const timeRangeOnlyRegex =
    /^\[?\s*(\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?)\s*(?:-|–|—|to|đến)\s*(\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?)\s*\]?\s*(?:\||:|-)\s*(.+)$/i;

  // Format E (speaker without timestamp): Nhân vật 1 | <Khmer> | <Vietnamese>
  const speakerPipeNoTimeRegex =
    /^(Nhân vật\s*\d+|Người nói(?:\s*\d+)?|Speaker\s*\d+|Nam|Nữ|MC|Host)\s*\|\s*([^|]+?)(?:\s*\|\s*(.*))?$/i;

  const registerSpeaker = (rawSpeaker: string): { id: string; name: string } => {
    const clean = rawSpeaker.trim().replace(/^["']|["']$/g, '') || 'Nhân vật 1';
    const existingIdx = speakerNames.findIndex(
      (n) => n.toLowerCase() === clean.toLowerCase()
    );
    if (existingIdx !== -1) {
      return { id: `spk_${existingIdx + 1}`, name: speakerNames[existingIdx] };
    }
    if (speakerNames.length < 4) {
      speakerNames.push(clean);
      return { id: `spk_${speakerNames.length}`, name: clean };
    }
    return { id: 'spk_4', name: speakerNames[3] };
  };

  for (const line of lines) {
    const modeMatch = line.match(modeHeaderRegex);
    if (modeMatch) {
      const token = modeMatch[1].toLowerCase();
      explicitModeHeader =
        token === 'duo' ||
        token === 'dual' ||
        token === 'multi' ||
        token === '2' ||
        token === '3' ||
        token === '4'
          ? 'duo'
          : 'single';
      continue;
    }

    const relMatch = line.match(relationshipHeaderRegex);
    if (relMatch) {
      const relVal = relMatch[1].trim();
      if (relVal && !/^none$/i.test(relVal)) {
        explicitRelationshipHeader = relVal;
      }
      continue;
    }

    const charMatch = line.match(charHeaderRegex);
    if (charMatch && charMatch[1].includes('|')) {
      const parts = charMatch[1].split('|').map((p) => p.trim());
      if (parts[0]) {
        const spk = registerSpeaker(parts[0]);
        parsedCharHeaders.push({
          name: spk.name,
          gender: parts[1] || undefined,
          ageGroup: parts[2] || undefined,
          ageRange: parts[3] || undefined,
          socialRole: parts[4] || undefined,
          toneStyle: parts[5] || undefined,
          analysisReason: parts[6] || undefined,
        });
      }
      continue;
    }

    let m = line.match(pipeRegex);
    if (m) {
      const { startTime, endTime } = normalizeSegmentTimeRange(
        m[1].trim(),
        m[2].trim(),
        segments.length * 3.5
      );
      const spk = registerSpeaker(m[3]);
      const khmerText = m[4].trim();
      const vietnameseText = (m[5] || '').trim();
      const finalText = khmerText || vietnameseText;
      if (finalText) {
        segments.push({
          speakerId: spk.id,
          characterName: spk.name,
          startTime,
          endTime,
          khmerText: finalText,
          vietnameseText,
          vietnameseMeaning: vietnameseText,
          emotion: 'Tự nhiên',
          actingNote: '',
        });
      }
      continue;
    }

    m = line.match(singleTimePipeRegex);
    if (m) {
      const { startTime, endTime } = normalizeSegmentTimeRange(
        m[1].trim(),
        undefined,
        segments.length * 3.5
      );
      const spk = registerSpeaker(m[2]);
      const khmerText = m[3].trim();
      const vietnameseText = (m[4] || '').trim();
      const finalText = khmerText || vietnameseText;
      if (finalText) {
        segments.push({
          speakerId: spk.id,
          characterName: spk.name,
          startTime,
          endTime,
          khmerText: finalText,
          vietnameseText,
          vietnameseMeaning: vietnameseText,
          emotion: 'Tự nhiên',
          actingNote: '',
        });
      }
      continue;
    }

    m = line.match(colonRegex);
    if (m) {
      const { startTime, endTime } = normalizeSegmentTimeRange(
        m[1].trim(),
        m[2].trim(),
        segments.length * 3.5
      );
      const spk = registerSpeaker(m[3]);
      const body = m[4].trim();
      const parts = body.split(/\s*\|\s*/);
      const khmerText = (parts[0] || '').trim();
      const vietnameseText = (parts[1] || '').trim();
      const finalText = khmerText || vietnameseText;
      if (finalText) {
        segments.push({
          speakerId: spk.id,
          characterName: spk.name,
          startTime,
          endTime,
          khmerText: finalText,
          vietnameseText,
          vietnameseMeaning: vietnameseText,
          emotion: 'Tự nhiên',
          actingNote: '',
        });
      }
      continue;
    }

    m = line.match(timeRangeOnlyRegex);
    if (m) {
      const { startTime, endTime } = normalizeSegmentTimeRange(
        m[1].trim(),
        m[2].trim(),
        segments.length * 3.5
      );
      const bodyParts = m[3].split(/\s*\|\s*/).map((p) => p.trim()).filter(Boolean);
      const spk = registerSpeaker('Nhân vật 1');
      const khmerText = bodyParts[0] || '';
      const vietnameseText = bodyParts[1] || '';
      const finalText = khmerText || vietnameseText;
      if (finalText) {
        segments.push({
          speakerId: spk.id,
          characterName: spk.name,
          startTime,
          endTime,
          khmerText: finalText,
          vietnameseText,
          vietnameseMeaning: vietnameseText,
          emotion: 'Tự nhiên',
          actingNote: '',
        });
      }
      continue;
    }

    m = line.match(speakerPipeNoTimeRegex);
    if (m) {
      const spk = registerSpeaker(m[1]);
      const khmerText = m[2].trim();
      const vietnameseText = (m[3] || '').trim();
      const finalText = khmerText || vietnameseText;
      if (finalText) {
        const startSec = segments.length * 3.5;
        segments.push({
          speakerId: spk.id,
          characterName: spk.name,
          startTime: formatFallbackSecToTimecode(startSec),
          endTime: formatFallbackSecToTimecode(startSec + 3.2),
          khmerText: finalText,
          vietnameseText,
          vietnameseMeaning: vietnameseText,
          emotion: 'Tự nhiên',
          actingNote: '',
        });
      }
    }
  }

  if (segments.length === 0) {
    return null;
  }

  const detectedMode: 'single' | 'duo' =
    explicitModeHeader ?? (speakerNames.length >= 2 ? 'duo' : 'single');
  const usedRescueVoices = new Set<string>();
  const maleRescuePool = ['Fenrir', 'Charon', 'Puck', 'Orus'];
  const femaleRescuePool = ['Zephyr', 'Kore', 'Leda', 'Aoede'];
  const characters: NormalizedMediaCharacter[] = (
    speakerNames.length > 0 ? speakerNames : ['Nhân vật 1']
  ).map((name, idx) => {
    const meta =
      parsedCharHeaders.find((c) => c.name.toLowerCase() === name.toLowerCase()) ??
      parsedCharHeaders[idx];
    const gender = meta?.gender || (idx % 2 === 0 ? 'female' : 'male');
    const ageGroup = meta?.ageGroup || 'young';
    const isMale =
      gender.toLowerCase().startsWith('m') || gender.trim().toLowerCase() === 'nam';
    const pool = isMale ? maleRescuePool : femaleRescuePool;
    const voiceId = pool.find((v) => !usedRescueVoices.has(v)) ?? pool[idx % pool.length];
    usedRescueVoices.add(voiceId);
    return {
      id: `spk_${idx + 1}`,
      name,
      gender,
      ageGroup,
      ageRange: meta?.ageRange,
      socialRole: meta?.socialRole,
      relationship: explicitRelationshipHeader,
      toneStyle: meta?.toneStyle,
      defaultTone: meta?.toneStyle,
      analysisReason: meta?.analysisReason,
      voiceId,
      voiceName: voiceId,
    };
  });

  if (detectedMode === 'duo' && characters.length < 2) {
    const fallbackVoice =
      maleRescuePool.find((v) => !usedRescueVoices.has(v)) ?? 'Fenrir';
    characters.push({
      id: 'spk_2',
      name: 'Nhân vật 2',
      gender: 'male',
      ageGroup: 'young',
      relationship: explicitRelationshipHeader,
      voiceId: fallbackVoice,
      voiceName: fallbackVoice,
    });
  }

  return {
    detectedMode,
    speakerMode: detectedMode,
    speakerCount: detectedMode === 'duo' ? Math.max(2, characters.length) : 1,
    speakersSummary:
      detectedMode === 'single'
        ? `Độc thoại (${characters[0].name})`
        : `Đối thoại ${characters.length} nhân vật (${characters
            .slice(0, 4)
            .map((c) => c.name)
            .join(' & ')})`,
    reason: 'Phục hồi tự động từ phản hồi văn bản thuần của Gemini (Plain-Text Rescue).',
    title: 'Kịch bản tách từ Video/Âm thanh',
    detectedLanguage: 'Tự động nhận diện',
    contextSummary: 'Đã tách thoại tự động qua chế độ phục hồi văn bản thuần và chuyển thể tiếng Khmer.',
    relationship: explicitRelationshipHeader,
    characters,
    segments,
    lines: segments,
    usedPlainTextFallback: true,
  };
}

export interface MediaAnalysisAttemptDiagnostic {
  step: string;
  model: string;
  httpStatus?: number | null;
  transport?: 'inline' | 'files_api';
  mimeType?: string;
  usedAudioExtraction?: boolean;
  fileSizeMB?: number;
  base64Chars?: number;
  apiFinishReason?: string | null;
  finishReason?: string | null;
  blockReason?: string | null;
  candidatesCount?: number | null;
  parsedSegmentCount?: number;
  rawModelText?: string;
  rawModelTextSnippet?: string;
  rawApiError?: string;
  rawErrorMessage?: string;
  error?: string;
}

export interface MediaDiagnosticPayload {
  model: string;
  httpStatus?: number | null;
  sentPayload: {
    mimeType: string;
    fileSizeMB: number;
    base64Chars?: number;
    usedAudioExtraction: boolean;
    transport?: 'inline' | 'files_api';
  };
  apiFinishReason?: string | null;
  finishReason?: string | null;
  blockReason?: string | null;
  candidatesCount?: number | null;
  rawModelText?: string;
  rawModelTextSnippet?: string;
  rawApiError?: string;
  rawErrorMessage?: string;
  fallbackFinishReason?: string;
  fallbackRawModelText?: string;
  attempts?: MediaAnalysisAttemptDiagnostic[];
  sdkError?: string;
}

/**
 * Formats genuine technical diagnostics for "Xem chi tiết lỗi gốc" — NEVER echoes vague "UNKNOWN" without root cause.
 * Always exposes `rawErrorMessage`, `httpStatus`, `model`, `finishReason`, `blockReason`, `candidatesCount`,
 * `rawModelTextSnippet` (first 300 chars), `sentPayload`, and full `attempts[]`.
 */
export function formatMediaDiagnosticsRawError(
  diag: MediaDiagnosticPayload
): string {
  const realApiFinishReason =
    diag.apiFinishReason !== undefined
      ? diag.apiFinishReason
      : diag.finishReason !== undefined
        ? diag.finishReason
        : null;

  const verbatimRawApiError = (
    diag.rawErrorMessage ||
    diag.rawApiError ||
    diag.sdkError ||
    ''
  ).trim();
  const rawTextFull = typeof diag.rawModelText === 'string' ? diag.rawModelText : '';
  const rawSnippet = (
    diag.rawModelTextSnippet ||
    (rawTextFull.length > 0 ? rawTextFull.slice(0, 300) : '')
  ).trim();

  const payloadObj: Record<string, unknown> = {
    model: diag.model || 'unknown',
    httpStatus: typeof diag.httpStatus === 'number' ? diag.httpStatus : 502,
    rawErrorMessage:
      verbatimRawApiError.slice(0, 2000) ||
      (rawSnippet
        ? 'Model returned text but JSON/dialogue parsing yielded 0 segments.'
        : 'Empty response from Gemini SDK (no non-thought text parts returned).'),
    finishReason: realApiFinishReason ?? 'NONE',
    apiFinishReason: realApiFinishReason ?? 'NONE',
    blockReason: diag.blockReason ?? null,
    candidatesCount:
      typeof diag.candidatesCount === 'number' ? diag.candidatesCount : null,
    rawModelTextSnippet: rawSnippet ? rawSnippet.slice(0, 300) : '(empty)',
    sentPayload: {
      mimeType: diag.sentPayload.mimeType || 'unknown',
      fileSizeMB: Number(diag.sentPayload.fileSizeMB.toFixed(3)),
      ...(typeof diag.sentPayload.base64Chars === 'number'
        ? { base64Chars: diag.sentPayload.base64Chars }
        : {}),
      usedAudioExtraction: Boolean(diag.sentPayload.usedAudioExtraction),
      ...(diag.sentPayload.transport ? { transport: diag.sentPayload.transport } : {}),
    },
    ...(verbatimRawApiError ? { rawApiError: verbatimRawApiError.slice(0, 2000) } : {}),
    rawModelText:
      rawTextFull.length > 0
        ? rawTextFull.slice(0, 1000)
        : '(empty response.text)',
  };

  if (Array.isArray(diag.attempts) && diag.attempts.length > 0) {
    payloadObj.attempts = diag.attempts.map((a) => {
      const aSnippet = (
        a.rawModelTextSnippet ||
        (typeof a.rawModelText === 'string' ? a.rawModelText.slice(0, 300) : '')
      ).trim();
      const aErrMsg = (a.rawErrorMessage || a.rawApiError || a.error || '').trim();
      return {
        step: a.step,
        model: a.model || 'unknown',
        ...(typeof a.httpStatus === 'number' ? { httpStatus: a.httpStatus } : {}),
        ...(a.transport ? { transport: a.transport } : {}),
        ...(a.mimeType ? { mimeType: a.mimeType } : {}),
        ...(typeof a.usedAudioExtraction === 'boolean'
          ? { usedAudioExtraction: a.usedAudioExtraction }
          : {}),
        ...(typeof a.fileSizeMB === 'number'
          ? { fileSizeMB: Number(a.fileSizeMB.toFixed(3)) }
          : {}),
        ...(typeof a.base64Chars === 'number' ? { base64Chars: a.base64Chars } : {}),
        finishReason: a.finishReason ?? a.apiFinishReason ?? 'NONE',
        apiFinishReason: a.apiFinishReason ?? a.finishReason ?? 'NONE',
        blockReason: a.blockReason ?? null,
        ...(typeof a.candidatesCount === 'number'
          ? { candidatesCount: a.candidatesCount }
          : {}),
        ...(typeof a.parsedSegmentCount === 'number'
          ? { parsedSegmentCount: a.parsedSegmentCount }
          : {}),
        ...(aErrMsg ? { rawErrorMessage: aErrMsg.slice(0, 1200) } : {}),
        ...(a.rawApiError ? { rawApiError: a.rawApiError.slice(0, 1200) } : {}),
        rawModelTextSnippet: aSnippet ? aSnippet.slice(0, 300) : '(empty)',
        rawModelText:
          typeof a.rawModelText === 'string' && a.rawModelText.length > 0
            ? a.rawModelText.slice(0, 600)
            : '(empty response.text)',
        ...(a.error ? { error: a.error.slice(0, 600) } : {}),
      };
    });
  }

  if (diag.fallbackFinishReason || diag.fallbackRawModelText) {
    payloadObj.plainTextFallback = {
      apiFinishReason: diag.fallbackFinishReason || 'NONE',
      rawModelText:
        typeof diag.fallbackRawModelText === 'string' && diag.fallbackRawModelText.length > 0
          ? diag.fallbackRawModelText.slice(0, 600)
          : '(empty fallback text)',
    };
  }

  if (diag.sdkError) {
    payloadObj.sdkError = diag.sdkError.slice(0, 1200);
  }

  return sanitizeRawApiError(JSON.stringify(payloadObj, null, 2));
}

export interface ExtractedModelResponse {
  text: string;
  finishReason: string | null;
  blockReason: string | null;
  candidatesCount: number;
  thoughtPartsCount: number;
}

/**
 * Safely extracts text & diagnostic metadata from a `@google/genai` `GenerateContentResponse`:
 * - Reads directly from `response.candidates?.[0]?.content?.parts`, filtering out `part.thought === true`
 * - Falls back to `response.text` ONLY if `parts` yields no non-thought text
 * - Captures exact `finishReason`, `blockReason`, and `candidatesCount` for transparent diagnostics
 */
export function extractModelText(response: unknown): ExtractedModelResponse {
  const res = response as {
    text?: string;
    candidates?: Array<{
      finishReason?: string;
      content?: {
        parts?: Array<{
          text?: string;
          thought?: boolean;
        }>;
      };
    }>;
    promptFeedback?: { blockReason?: string };
  } | null;

  const candidates = Array.isArray(res?.candidates) ? res.candidates : [];
  const candidatesCount = candidates.length;
  const firstCandidate = candidates[0];
  const finishReason =
    typeof firstCandidate?.finishReason === 'string' && firstCandidate.finishReason.trim()
      ? firstCandidate.finishReason.trim()
      : null;
  const blockReason =
    typeof res?.promptFeedback?.blockReason === 'string' && res.promptFeedback.blockReason.trim()
      ? res.promptFeedback.blockReason.trim()
      : null;

  const parts = Array.isArray(firstCandidate?.content?.parts)
    ? firstCandidate.content.parts
    : [];
  let thoughtPartsCount = 0;
  const visibleTexts: string[] = [];

  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    if (part.thought === true) {
      thoughtPartsCount += 1;
      continue;
    }
    if (typeof part.text === 'string' && part.text.length > 0) {
      visibleTexts.push(part.text);
    }
  }

  let text = visibleTexts.join('').trim();
  if (!text && typeof res?.text === 'string' && res.text.trim().length > 0) {
    text = res.text.trim();
  }

  return {
    text,
    finishReason,
    blockReason,
    candidatesCount,
    thoughtPartsCount,
  };
}


