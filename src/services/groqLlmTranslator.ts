import type {
  AnalyzedMediaCharacter,
  GlossaryEntry,
  MediaAnalysisApiResponse,
  ScriptContextId,
} from '../types';
import type { TranscribedMediaStageResult } from './studioApi';
import { scrubGroqErrorText } from './groqSttClient';
import { recordApiQuotaEvent } from '../utils/dailyQuotaTracker';

/**
 * Browser-direct Groq Chat Completions Khmer Translator (`https://api.groq.com/openai/v1/chat/completions`)
 *
 * Purpose:
 * - Offloads text-only Khmer translation (`translateTranscriptToKhmer` & `translateVietnameseToKhmer`)
 *   from Google Gemini using the user's existing free Groq API Key (`gsk_...`), which already has
 *   `https://api.groq.com` allowlisted in `vercel.json` CSP and independent generous Free Tier RPD
 *   (1,000 RPD on `llama-3.3-70b-versatile`, 14,400 RPD on `llama-3.1-8b-instant`).
 * - Strictly preserves speaker IDs (1–4 characters), timestamps, and Khmer Unicode validation.
 * - Never logs or exposes `gsk_...` keys in error text.
 */

export const GROQ_CHAT_COMPLETIONS_URL = 'https://api.groq.com/openai/v1/chat/completions';
export const GROQ_LLM_TRANSLATION_MODELS = [
  'llama-3.3-70b-versatile',
  'llama-3.1-8b-instant',
] as const;
export const GROQ_LLM_TIMEOUT_MS = 32_000;

const KHMER_SCRIPT_REGEX = /[\u1780-\u17FF]/u;

function createAbortError(): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException('Aborted', 'AbortError');
  }
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return err;
}

function buildGlossaryInstruction(glossary?: GlossaryEntry[]): string {
  if (!Array.isArray(glossary) || glossary.length === 0) return '';
  const active = glossary
    .filter((g) => g && g.enabled && g.source?.trim() && g.target?.trim())
    .slice(0, 40);
  if (active.length === 0) return '';
  const lines = active.map((g) => `- "${g.source.trim()}" => "${g.target.trim()}"`).join('\n');
  return `\nMandatory brand/term glossary (preserve exact target form):\n${lines}\n`;
}

function extractJsonObject(rawText: string): Record<string, unknown> | null {
  const cleaned = rawText
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  if (!cleaned) return null;
  try {
    const direct = JSON.parse(cleaned);
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
      return direct as Record<string, unknown>;
    }
  } catch {
    // Try extracting outer braces
  }
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const sliced = JSON.parse(cleaned.slice(start, end + 1));
      if (sliced && typeof sliced === 'object' && !Array.isArray(sliced)) {
        return sliced as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

async function callGroqChatJson(params: {
  apiKey: string;
  systemPrompt: string;
  userPrompt: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<{ data: Record<string, unknown>; modelUsed: string }> {
  const cleanKey = params.apiKey.trim();
  if (!cleanKey) {
    throw new Error('Thiếu Groq API Key hợp lệ.');
  }
  if (params.signal?.aborted) {
    throw createAbortError();
  }

  const fetchFn = params.fetchImpl ?? globalThis.fetch;
  const timeoutMs = params.timeoutMs ?? GROQ_LLM_TIMEOUT_MS;
  let lastErr: Error | null = null;

  for (const model of GROQ_LLM_TRANSLATION_MODELS) {
    if (params.signal?.aborted) {
      throw createAbortError();
    }
    const controller = new AbortController();
    let timedOut = false;
    const onAbort = () => controller.abort();
    params.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    try {
      const res = await fetchFn(GROQ_CHAT_COMPLETIONS_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cleanKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          temperature: 0.25,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: params.systemPrompt },
            { role: 'user', content: params.userPrompt },
          ],
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        const bodyText = await res.text().catch(() => '');
        const safeDetail = scrubGroqErrorText(bodyText || `HTTP ${res.status}`, cleanKey);
        if (res.status === 429) {
          recordApiQuotaEvent({ provider: 'groqLlm', outcome: '429' });
          lastErr = new Error(`[Groq LLM HTTP 429] ${safeDetail}`);
          // Try smaller 8B model if 70B hit 429
          continue;
        }
        recordApiQuotaEvent({ provider: 'groqLlm', outcome: 'error' });
        if (res.status === 401 || res.status === 403) {
          throw new Error(`[Groq LLM HTTP ${res.status}] Groq API Key không hợp lệ: ${safeDetail}`);
        }
        lastErr = new Error(`[Groq LLM HTTP ${res.status}] ${safeDetail}`);
        continue;
      }

      const json = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const content = json?.choices?.[0]?.message?.content;
      if (typeof content !== 'string' || !content.trim()) {
        recordApiQuotaEvent({ provider: 'groqLlm', outcome: 'error' });
        lastErr = new Error('Groq LLM trả về nội dung trống.');
        continue;
      }

      const parsed = extractJsonObject(content);
      if (!parsed) {
        recordApiQuotaEvent({ provider: 'groqLlm', outcome: 'error' });
        lastErr = new Error('Groq LLM trả về JSON không hợp lệ.');
        continue;
      }

      recordApiQuotaEvent({ provider: 'groqLlm', outcome: 'ok' });
      return { data: parsed, modelUsed: `groq/${model}` };
    } catch (err) {
      if (params.signal?.aborted) {
        throw createAbortError();
      }
      if (timedOut) {
        recordApiQuotaEvent({ provider: 'groqLlm', outcome: 'error' });
        lastErr = new Error(`Groq LLM quá thời gian phản hồi (${Math.round(timeoutMs / 1000)}s).`);
        continue;
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('HTTP 401') || msg.includes('HTTP 403')) {
        throw err;
      }
      recordApiQuotaEvent({ provider: 'groqLlm', outcome: 'error' });
      lastErr = new Error(scrubGroqErrorText(msg, cleanKey));
    } finally {
      clearTimeout(timer);
      params.signal?.removeEventListener('abort', onAbort);
    }
  }

  throw lastErr ?? new Error('Groq LLM không thể hoàn tất dịch tiếng Khmer.');
}

/**
 * Translates an already-transcribed media transcript (e.g. from Groq Whisper or Gemini Flash)
 * into natural spoken Cambodian Khmer via Groq LLM, strictly preserving speaker IDs & timestamps.
 */
export async function translateTranscriptWithGroqLlm(params: {
  apiKey: string;
  transcript: TranscribedMediaStageResult;
  context: ScriptContextId;
  glossary?: GlossaryEntry[];
  speakerContextHint?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<MediaAnalysisApiResponse> {
  const source = params.transcript?.segments;
  if (!Array.isArray(source) || source.length === 0) {
    throw new Error('Danh sách lời thoại trống.');
  }

  const compactInput = source.map((seg, i) => ({
    i,
    p: seg.p,
    v: seg.v,
  }));

  const systemPrompt = [
    'You are an expert native Cambodian Khmer voice-over localization writer.',
    'Translate every dialogue line into natural, spoken, colloquial Khmer (Khmer script Unicode U+1780–U+17FF) suitable for dubbing/TTS.',
    'CRITICAL RULES:',
    '1. Return ONLY a strict JSON object with shape: {"title":"...","contextSummary":"...","translations":[{"i":0,"km":"...","vi":"...","em":"tự nhiên"}]}',
    '2. Keep the EXACT same count and index `i` (0..N-1) as input. Never merge, skip, or add lines.',
    '3. Every `km` field MUST be written in natural Cambodian Khmer script (NEVER Latin romanization, NEVER Vietnamese).',
    '4. Preserve concise spoken pacing matching dubbing timing; keep numbers/brands clear.',
    buildGlossaryInstruction(params.glossary),
  ]
    .filter(Boolean)
    .join('\n');

  const userPrompt = JSON.stringify({
    context: params.context,
    speakerHint: params.speakerContextHint || params.transcript.relationship || '',
    lines: compactInput,
  });

  const { data, modelUsed } = await callGroqChatJson({
    apiKey: params.apiKey,
    systemPrompt,
    userPrompt,
    signal: params.signal,
    fetchImpl: params.fetchImpl,
  });

  const rawList = Array.isArray(data.translations) ? data.translations : [];
  if (rawList.length !== source.length) {
    throw new Error(
      `Groq LLM trả về ${rawList.length}/${source.length} câu — không khớp số dòng transcript.`
    );
  }

  const byIndex = new Map<number, { km: string; vi?: string; em?: string }>();
  for (let idx = 0; idx < rawList.length; idx += 1) {
    const row = rawList[idx] as Record<string, unknown> | null;
    if (!row || typeof row !== 'object') continue;
    const itemIdx = typeof row.i === 'number' && Number.isInteger(row.i) ? row.i : idx;
    const km = typeof row.km === 'string' ? row.km.trim() : '';
    const vi = typeof row.vi === 'string' ? row.vi.trim() : undefined;
    const em = typeof row.em === 'string' ? row.em.trim() : undefined;
    byIndex.set(itemIdx, { km, vi, em });
  }

  const translatedSegments = source.map((seg, idx) => {
    const entry = byIndex.get(idx);
    const km = entry?.km || '';
    const sourceHasLetters = /\p{L}/u.test(seg.v);
    if (!km || (sourceHasLetters && !KHMER_SCRIPT_REGEX.test(km))) {
      throw new Error(`Groq LLM trả về câu #${idx + 1} không chứa chữ Khmer hợp lệ.`);
    }
    return {
      seg,
      km,
      vi: entry?.vi || seg.v,
      em: entry?.em || 'tự nhiên',
    };
  });

  const uniqueSpeakerIds = [...new Set(source.map((s) => s.p))];
  const knownChars = Array.isArray(params.transcript.characters)
    ? params.transcript.characters
    : [];
  const characters: AnalyzedMediaCharacter[] = uniqueSpeakerIds.map((id, idx) => {
    const found = knownChars.find((c) => c.id === id);
    if (found) return found;
    return {
      id,
      name: `Người nói ${idx + 1}`,
      gender: idx % 2 === 0 ? 'male' : 'female',
      ageGroup: 'adult',
      voiceName: idx % 2 === 0 ? 'Puck' : 'Kore',
    };
  });

  const mode = uniqueSpeakerIds.length > 1 ? 'duo' : 'single';
  return {
    detectedMode: mode,
    speakerMode: mode,
    speakerCount: uniqueSpeakerIds.length,
    speakersSummary: params.transcript.speakersSummary,
    title:
      (typeof data.title === 'string' && data.title.trim()) ||
      params.transcript.title ||
      'Kịch bản lồng tiếng Khmer',
    contextSummary:
      (typeof data.contextSummary === 'string' && data.contextSummary.trim()) ||
      params.transcript.contextSummary ||
      '',
    relationship: params.transcript.relationship,
    detectedLanguage: params.transcript.detectedLanguage,
    characters,
    segments: translatedSegments.map(({ seg, km, vi, em }) => ({
      speakerId: seg.p,
      characterName: characters.find((c) => c.id === seg.p)?.name,
      startTime: seg.s,
      endTime: seg.e,
      khmerText: km,
      vietnameseText: vi,
      vietnameseMeaning: vi,
      emotion: em,
    })),
    modelUsed,
    autoFallbackUsed: true,
    reason: `Đã dịch tự động bằng Groq LLM (${modelUsed}) để giảm tải và dự phòng cho Gemini API.`,
  };
}

export interface GroqScriptTranslationResult {
  title: string;
  contextSummary: string;
  detectedVoiceMode: 'single' | 'dual';
  characters: Array<{
    name: string;
    role: string;
    gender: 'male' | 'female';
    ageGroup: string;
    voiceName: string;
    actingNote: string;
  }>;
  lines: Array<{
    characterName: string;
    khmerText: string;
    vietnameseMeaning: string;
    emotion: string;
    voiceSpeed: number;
  }>;
  modelUsed: string;
  autoFallbackUsed: boolean;
}

/**
 * Translates a Vietnamese script/idea (Step 1 Text tab) into natural spoken Khmer
 * via Groq LLM as a free-tier offload / 429 fallback for Gemini.
 */
export async function translateVietnameseScriptWithGroqLlm(params: {
  apiKey: string;
  inputText: string;
  context: ScriptContextId;
  voiceMode: 'single' | 'dual';
  glossary?: GlossaryEntry[];
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<GroqScriptTranslationResult> {
  const trimmed = params.inputText.trim();
  if (!trimmed) {
    throw new Error('Nội dung kịch bản trống.');
  }

  const systemPrompt = [
    'You are an expert native Cambodian Khmer voice-over scriptwriter and translator.',
    'Translate/adapt the Vietnamese input into natural spoken Cambodian Khmer (Unicode Khmer script U+1780–U+17FF).',
    'Return ONLY a strict JSON object:',
    '{"title":"...","contextSummary":"...","detectedVoiceMode":"single|dual","characters":[{"name":"...","role":"...","gender":"male|female","ageGroup":"adult","voiceName":"Puck","actingNote":"..."}],"lines":[{"characterName":"...","khmerText":"...","vietnameseMeaning":"...","emotion":"tự nhiên","voiceSpeed":1.0}]}',
    'RULES: Use valid Khmer Unicode in every `khmerText`; keep all sentences complete and natural for voice-over.',
    buildGlossaryInstruction(params.glossary),
  ]
    .filter(Boolean)
    .join('\n');

  const userPrompt = JSON.stringify({
    context: params.context,
    requestedVoiceMode: params.voiceMode,
    inputText: trimmed,
  });

  const { data, modelUsed } = await callGroqChatJson({
    apiKey: params.apiKey,
    systemPrompt,
    userPrompt,
    signal: params.signal,
    fetchImpl: params.fetchImpl,
  });

  const rawLines = Array.isArray(data.lines) ? data.lines : [];
  const validLines = rawLines
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const rec = item as Record<string, unknown>;
      const khmerText = typeof rec.khmerText === 'string' ? rec.khmerText.trim() : '';
      if (!khmerText || !KHMER_SCRIPT_REGEX.test(khmerText)) return null;
      const characterName =
        typeof rec.characterName === 'string' && rec.characterName.trim()
          ? rec.characterName.trim()
          : 'Nhân vật 1';
      const vietnameseMeaning =
        typeof rec.vietnameseMeaning === 'string' && rec.vietnameseMeaning.trim()
          ? rec.vietnameseMeaning.trim()
          : trimmed;
      const emotion =
        typeof rec.emotion === 'string' && rec.emotion.trim() ? rec.emotion.trim() : 'tự nhiên';
      const rawSpeed = Number(rec.voiceSpeed);
      const voiceSpeed =
        Number.isFinite(rawSpeed) && rawSpeed >= 0.7 && rawSpeed <= 1.4 ? rawSpeed : 1.0;
      return { characterName, khmerText, vietnameseMeaning, emotion, voiceSpeed };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  if (validLines.length === 0) {
    throw new Error('Groq LLM không tạo được câu thoại tiếng Khmer hợp lệ.');
  }

  const rawChars = Array.isArray(data.characters) ? data.characters : [];
  const parsedChars = rawChars
    .map((c, idx) => {
      if (!c || typeof c !== 'object') return null;
      const rec = c as Record<string, unknown>;
      const name =
        typeof rec.name === 'string' && rec.name.trim()
          ? rec.name.trim()
          : `Nhân vật ${idx + 1}`;
      const gender: 'male' | 'female' =
        typeof rec.gender === 'string' && /female|nữ/i.test(rec.gender) ? 'female' : 'male';
      return {
        name,
        role: typeof rec.role === 'string' && rec.role.trim() ? rec.role.trim() : 'Người nói',
        gender,
        ageGroup:
          typeof rec.ageGroup === 'string' && rec.ageGroup.trim() ? rec.ageGroup.trim() : 'adult',
        voiceName:
          typeof rec.voiceName === 'string' && rec.voiceName.trim()
            ? rec.voiceName.trim()
            : gender === 'female'
              ? 'Kore'
              : 'Puck',
        actingNote:
          typeof rec.actingNote === 'string' && rec.actingNote.trim()
            ? rec.actingNote.trim()
            : 'Giọng tự nhiên, rõ ràng',
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  const fallbackChars =
    parsedChars.length > 0
      ? parsedChars
      : [...new Set(validLines.map((l) => l.characterName))].map((name, idx) => ({
          name,
          role: 'Người nói',
          gender: (idx % 2 === 0 ? 'male' : 'female') as 'male' | 'female',
          ageGroup: 'adult',
          voiceName: idx % 2 === 0 ? 'Puck' : 'Kore',
          actingNote: 'Giọng tự nhiên',
        }));

  const detectedVoiceMode: 'single' | 'dual' =
    data.detectedVoiceMode === 'dual' || fallbackChars.length > 1 ? 'dual' : params.voiceMode;

  return {
    title:
      typeof data.title === 'string' && data.title.trim()
        ? data.title.trim()
        : 'Kịch bản tiếng Khmer',
    contextSummary:
      typeof data.contextSummary === 'string' ? data.contextSummary.trim() : '',
    detectedVoiceMode,
    characters: fallbackChars,
    lines: validLines,
    modelUsed,
    autoFallbackUsed: true,
  };
}

const GROQ_CAST_MALE_VOICES = ['Puck', 'Charon', 'Fenrir', 'Orus'] as const;
const GROQ_CAST_FEMALE_VOICES = ['Kore', 'Aoede', 'Zephyr', 'Leda'] as const;

function pickGenderSafeVoice(
  rawVoice: unknown,
  isFemale: boolean,
  usedVoices: Set<string>
): string {
  const allowed: readonly string[] = isFemale ? GROQ_CAST_FEMALE_VOICES : GROQ_CAST_MALE_VOICES;
  const normalized = typeof rawVoice === 'string' ? rawVoice.trim() : '';
  const exact = allowed.find((v) => v.toLowerCase() === normalized.toLowerCase());
  if (exact && !usedVoices.has(exact)) {
    usedVoices.add(exact);
    return exact;
  }
  const unused = allowed.find((v) => !usedVoices.has(v));
  const chosen = unused ?? exact ?? allowed[0];
  usedVoices.add(chosen);
  return chosen;
}

/**
 * Offloads Step 2 character voice auto-casting (`autoCastCharacters`) to Groq LLM
 * while strictly enforcing gender-locked Gemini voice IDs and anti-collision.
 */
export async function autoCastCharactersWithGroqLlm(params: {
  apiKey: string;
  lines: Array<{
    characterName: string;
    khmerText: string;
    vietnameseMeaning: string;
    emotion: string;
  }>;
  context: ScriptContextId;
  voiceMode: 'single' | 'dual';
  characterNames: string[];
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<{
  castingRationale: string;
  relationship?: string;
  characters: Array<{
    name: string;
    voiceId: string;
    gender: string;
    ageGroup: string;
    ageRange?: string;
    socialRole?: string;
    relationship?: string;
    toneStyle?: string;
    analysisReason?: string;
    defaultTone?: string;
    actingDirection?: string;
  }>;
  modelUsed: string;
  autoFallbackUsed: boolean;
}> {
  const names =
    Array.isArray(params.characterNames) && params.characterNames.length > 0
      ? params.characterNames.map((n) => n.trim()).filter(Boolean).slice(0, 4)
      : [...new Set(params.lines.map((l) => l.characterName?.trim()).filter(Boolean))].slice(0, 4);

  if (names.length === 0) {
    throw new Error('Không có nhân vật nào để tự động phân vai.');
  }

  const systemPrompt = [
    'You are a Cambodian Khmer voice-over casting director.',
    'Assign each character a natural gender, ageGroup, acting direction, and one Gemini TTS voiceId.',
    'MALE voices ONLY: Puck, Charon, Fenrir, Orus. FEMALE voices ONLY: Kore, Aoede, Zephyr, Leda.',
    'Never assign a female voice to a male character or vice versa. Give distinct characters distinct voices when possible.',
    'Return ONLY a strict JSON object:',
    '{"castingRationale":"...","relationship":"...","characters":[{"name":"...","voiceId":"Puck|Charon|Fenrir|Orus|Kore|Aoede|Zephyr|Leda","gender":"Nam|Nữ","ageGroup":"Trẻ|Trung niên|Lớn tuổi","socialRole":"...","toneStyle":"...","defaultTone":"...","actingDirection":"...","analysisReason":"..."}]}',
  ].join('\n');

  const userPrompt = JSON.stringify({
    context: params.context,
    voiceMode: params.voiceMode,
    characterNames: names,
    sampleLines: params.lines.slice(0, 24),
  });

  const { data, modelUsed } = await callGroqChatJson({
    apiKey: params.apiKey,
    systemPrompt,
    userPrompt,
    signal: params.signal,
    fetchImpl: params.fetchImpl,
  });

  const rawChars = Array.isArray(data.characters) ? data.characters : [];
  const usedVoices = new Set<string>();
  const resolved = names.map((targetName, idx) => {
    const matched = rawChars.find(
      (c): c is Record<string, unknown> =>
        Boolean(c && typeof c === 'object') &&
        typeof (c as Record<string, unknown>).name === 'string' &&
        ((c as Record<string, unknown>).name as string).trim().toLowerCase() ===
          targetName.toLowerCase()
    ) ?? (rawChars[idx] && typeof rawChars[idx] === 'object' ? (rawChars[idx] as Record<string, unknown>) : {});

    const rawGender = typeof matched.gender === 'string' ? matched.gender.trim() : '';
    const isFemale = /nữ|female|woman|girl|chị|cô|bà|em gái/i.test(rawGender) || (!rawGender && idx % 2 === 1);
    const voiceId = pickGenderSafeVoice(matched.voiceId, isFemale, usedVoices);

    return {
      name: targetName,
      voiceId,
      gender: isFemale ? 'Nữ' : 'Nam',
      ageGroup:
        typeof matched.ageGroup === 'string' && matched.ageGroup.trim()
          ? matched.ageGroup.trim()
          : 'Trung niên',
      ...(typeof matched.ageRange === 'string' && matched.ageRange.trim()
        ? { ageRange: matched.ageRange.trim() }
        : {}),
      ...(typeof matched.socialRole === 'string' && matched.socialRole.trim()
        ? { socialRole: matched.socialRole.trim() }
        : {}),
      ...(typeof matched.toneStyle === 'string' && matched.toneStyle.trim()
        ? { toneStyle: matched.toneStyle.trim() }
        : {}),
      ...(typeof matched.analysisReason === 'string' && matched.analysisReason.trim()
        ? { analysisReason: matched.analysisReason.trim() }
        : {}),
      defaultTone:
        typeof matched.defaultTone === 'string' && matched.defaultTone.trim()
          ? matched.defaultTone.trim()
          : 'Tự nhiên, rõ ràng',
      actingDirection:
        typeof matched.actingDirection === 'string' && matched.actingDirection.trim()
          ? matched.actingDirection.trim()
          : 'Nhịp thoại tự nhiên, nhấn nhá rõ ý',
    };
  });

  return {
    castingRationale:
      typeof data.castingRationale === 'string' && data.castingRationale.trim()
        ? data.castingRationale.trim()
        : `Đã phân vai tự động bằng Groq LLM (${modelUsed}) để giảm tải Gemini.`,
    ...(typeof data.relationship === 'string' && data.relationship.trim()
      ? { relationship: data.relationship.trim() }
      : {}),
    characters: resolved,
    modelUsed,
    autoFallbackUsed: true,
  };
}
