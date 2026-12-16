import type { GlossaryEntry } from '../types';

export const MAX_GLOSSARY_ENTRIES = 50;
export const MAX_GLOSSARY_SOURCE_LEN = 80;
export const MAX_GLOSSARY_TARGET_LEN = 120;
export const MAX_GLOSSARY_NOTE_LEN = 120;
export const MAX_GLOSSARY_HEADER_BYTES = 6000;

function normalizeSingleLineText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/**
 * Normalizes, deduplicates, and caps a raw glossary payload to at most 50 clean entries.
 */
export function sanitizeGlossaryEntries(raw: unknown): GlossaryEntry[] {
  if (!Array.isArray(raw)) return [];

  const result: GlossaryEntry[] = [];
  const seenSources = new Set<string>();

  for (let i = 0; i < raw.length; i += 1) {
    if (result.length >= MAX_GLOSSARY_ENTRIES) break;
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;

    const rec = item as Record<string, unknown>;
    const source = normalizeSingleLineText(rec.source ?? rec.s, MAX_GLOSSARY_SOURCE_LEN);
    const target = normalizeSingleLineText(rec.target ?? rec.t, MAX_GLOSSARY_TARGET_LEN);
    if (!source || !target) continue;

    const dedupeKey = source.toLowerCase();
    if (seenSources.has(dedupeKey)) continue;
    seenSources.add(dedupeKey);

    const rawId = typeof rec.id === 'string' ? rec.id.trim().slice(0, 64) : '';
    const note = normalizeSingleLineText(rec.note, MAX_GLOSSARY_NOTE_LEN);
    const enabled = typeof rec.enabled === 'boolean' ? rec.enabled : true;

    result.push({
      id: rawId || `gloss_${result.length + 1}`,
      source,
      target,
      enabled,
      ...(note ? { note } : {}),
    });
  }

  return result;
}

export function getActiveGlossaryEntries(
  entries: GlossaryEntry[] | null | undefined
): GlossaryEntry[] {
  return sanitizeGlossaryEntries(entries).filter((item) => item.enabled);
}

/**
 * Builds a compact, prompt-safe Custom Glossary directive block to inject into
 * translation and video-analysis system prompts so brand names, prices, addresses,
 * and channel-specific pronouns stay locked in Khmer output.
 */
export function buildGlossaryPromptBlock(
  entries: GlossaryEntry[] | null | undefined
): string {
  const active = getActiveGlossaryEntries(entries);
  if (active.length === 0) return '';

  const lines = active.map((entry) => {
    const safeSource = entry.source.replace(/"/g, "'");
    const safeTarget = entry.target.replace(/"/g, "'");
    const safeNote = entry.note ? ` (${entry.note.replace(/"/g, "'")})` : '';
    return `- "${safeSource}" => "${safeTarget}"${safeNote}`;
  });

  return [
    'TỪ ĐIỂN THUẬT NGỮ & THƯƠNG HIỆU RIÊNG (CUSTOM GLOSSARY — BẮT BUỘC KHÓA CỨNG 100%):',
    'Khi gặp bất kỳ tên shop, thương hiệu, giá bán, địa chỉ hoặc cách xưng hô nào dưới đây, PHẢI sử dụng chính xác cách viết/đọc tiếng Khmer tương ứng và KHÔNG tự ý dịch khác đi:',
    ...lines,
  ].join('\n');
}

/**
 * Encodes enabled glossary entries into a compact ASCII-safe header value
 * for binary upload routes like `/api/analyze-media/upload`.
 */
export function serializeGlossaryHeaderValue(
  entries: GlossaryEntry[] | null | undefined
): string {
  const active = getActiveGlossaryEntries(entries);
  if (active.length === 0) return '';

  const compact: Array<{ s: string; t: string }> = [];
  for (const item of active) {
    compact.push({ s: item.source, t: item.target });
    const encoded = encodeURIComponent(JSON.stringify(compact));
    if (encoded.length > MAX_GLOSSARY_HEADER_BYTES) {
      compact.pop();
      break;
    }
  }
  if (compact.length === 0) return '';
  return encodeURIComponent(JSON.stringify(compact));
}

export function parseGlossaryHeaderValue(headerVal: unknown): GlossaryEntry[] {
  if (typeof headerVal !== 'string' || !headerVal.trim()) return [];
  if (headerVal.length > MAX_GLOSSARY_HEADER_BYTES * 2) return [];
  try {
    const decoded = decodeURIComponent(headerVal.trim());
    const parsed = JSON.parse(decoded);
    return sanitizeGlossaryEntries(parsed);
  } catch {
    return [];
  }
}
