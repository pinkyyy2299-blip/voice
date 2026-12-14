import { sanitizeRawApiError } from './modelSelector';

export type DiagnosticLevel = 'info' | 'success' | 'warn' | 'error';

export type DiagnosticCategory =
  | 'model'
  | 'rotation'
  | 'media'
  | 'tts'
  | 'export'
  | 'supabase'
  | 'system';

export interface DiagnosticEntry {
  id: string;
  timestampIso: string;
  level: DiagnosticLevel;
  category: DiagnosticCategory;
  message: string;
  durationMs?: number;
  detail?: string;
}

export const MAX_DIAGNOSTIC_ENTRIES = 250;

let entries: DiagnosticEntry[] = [];
let entryCounter = 0;
const listeners = new Set<() => void>();

function emitChange(): void {
  listeners.forEach((listener) => {
    try {
      listener();
    } catch {
      // Never allow subscriber errors to break logging
    }
  });
}

function scrubText(raw: string | undefined, maxLen = 600): string | undefined {
  if (!raw || !raw.trim()) return undefined;
  const scrubbed = sanitizeRawApiError(raw).trim();
  if (!scrubbed) return undefined;
  return scrubbed.length > maxLen ? `${scrubbed.slice(0, maxLen)}…` : scrubbed;
}

export function addDiagnosticLog(params: {
  level: DiagnosticLevel;
  category: DiagnosticCategory;
  message: string;
  durationMs?: number;
  detail?: string;
  timestampIso?: string;
}): DiagnosticEntry {
  entryCounter += 1;
  const safeMessage = scrubText(params.message, 280) || '(trống)';
  const safeDetail = scrubText(params.detail, 700);
  const safeDuration =
    typeof params.durationMs === 'number' &&
    Number.isFinite(params.durationMs) &&
    params.durationMs >= 0
      ? Math.round(params.durationMs)
      : undefined;

  const entry: DiagnosticEntry = {
    id: `diag_${Date.now()}_${entryCounter}`,
    timestampIso: params.timestampIso || new Date().toISOString(),
    level: params.level,
    category: params.category,
    message: safeMessage,
    ...(safeDuration !== undefined ? { durationMs: safeDuration } : {}),
    ...(safeDetail ? { detail: safeDetail } : {}),
  };

  const next = [entry, ...entries];
  if (next.length > MAX_DIAGNOSTIC_ENTRIES) {
    next.length = MAX_DIAGNOSTIC_ENTRIES;
  }
  entries = next;
  emitChange();
  return entry;
}

export function getDiagnosticLogs(): readonly DiagnosticEntry[] {
  return entries;
}

export function clearDiagnosticLogs(): void {
  if (entries.length === 0) return;
  entries = [];
  emitChange();
}

export function subscribeDiagnosticLogs(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function formatDiagnosticDuration(durationMs?: number): string {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) {
    return '';
  }
  if (durationMs < 1000) {
    return `${Math.round(durationMs)}ms`;
  }
  return `${(durationMs / 1000).toFixed(2)}s`;
}

export function formatDiagnosticsAsText(
  list: readonly DiagnosticEntry[] = entries,
  meta?: { appVersion?: string; authMode?: string; activeModel?: string }
): string {
  const headerLines = [
    '=== KHMER AI VOICE STUDIO PRO — DIAGNOSTICS LOG ===',
    `Exported: ${new Date().toISOString()}`,
    `Total entries: ${list.length} / ${MAX_DIAGNOSTIC_ENTRIES}`,
  ];
  if (meta?.authMode) headerLines.push(`Auth Mode: ${meta.authMode}`);
  if (meta?.activeModel) headerLines.push(`Active Model: ${meta.activeModel}`);
  headerLines.push('---------------------------------------------------');

  if (list.length === 0) {
    headerLines.push('(Chưa có bản ghi nhật ký nào trong phiên hiện tại)');
    return headerLines.join('\n');
  }

  const bodyLines = list.map((item, idx) => {
    const dur = item.durationMs !== undefined ? ` (${formatDiagnosticDuration(item.durationMs)})` : '';
    const head = `${idx + 1}. [${item.timestampIso}] [${item.level.toUpperCase()}] [${item.category.toUpperCase()}] ${item.message}${dur}`;
    return item.detail ? `${head}\n   Detail: ${item.detail}` : head;
  });

  return [...headerLines, ...bodyLines].join('\n');
}
