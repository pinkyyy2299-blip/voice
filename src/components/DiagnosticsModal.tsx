import React, { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import {
  Check,
  Copy,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import {
  clearDiagnosticLogs,
  formatDiagnosticDuration,
  formatDiagnosticsAsText,
  getDiagnosticLogs,
  MAX_DIAGNOSTIC_ENTRIES,
  subscribeDiagnosticLogs,
  type DiagnosticCategory,
  type DiagnosticLevel,
} from '../utils/diagnosticsLog';

interface DiagnosticsModalProps {
  open: boolean;
  onClose: () => void;
  authMode?: string;
  activeModel?: string;
  onNotify?: (
    tone: 'success' | 'error' | 'info' | 'warning',
    title: string,
    description?: string
  ) => void;
}

type CategoryFilter = 'all' | DiagnosticCategory;

const CATEGORY_LABELS: Record<CategoryFilter, string> = {
  all: 'Tất cả',
  model: 'Model AI',
  rotation: 'Xoay Key',
  media: 'Media',
  tts: 'TTS',
  export: 'Xuất MP4',
  supabase: 'Cloud / Auth',
  system: 'Hệ thống',
};

const LEVEL_STYLES: Record<DiagnosticLevel, string> = {
  info: 'bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/30',
  success: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30',
  warn: 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30',
  error: 'bg-red-500/15 text-red-700 dark:text-red-300 border-red-500/30',
};

function formatShortTime(iso: string): string {
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleTimeString('vi-VN', {
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return iso;
  }
}

async function copyTextWithFallback(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to execCommand below (e.g., restricted iframe clipboard policy)
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', 'true');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    textarea.style.pointerEvents = 'none';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    textarea.remove();
    return ok;
  } catch {
    return false;
  }
}

export const DiagnosticsModal: React.FC<DiagnosticsModalProps> = ({
  open,
  onClose,
  authMode,
  activeModel,
  onNotify,
}) => {
  const logs = useSyncExternalStore(subscribeDiagnosticLogs, getDiagnosticLogs, getDiagnosticLogs);
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>('all');
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const filteredLogs = useMemo(() => {
    if (categoryFilter === 'all') return logs;
    return logs.filter((entry) => entry.category === categoryFilter);
  }, [logs, categoryFilter]);

  if (!open) return null;

  const handleCopyAll = async () => {
    const text = formatDiagnosticsAsText(filteredLogs, { authMode, activeModel });
    const ok = await copyTextWithFallback(text);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
      onNotify?.('success', 'Đã sao chép toàn bộ nhật ký hệ thống', `${filteredLogs.length} bản ghi gần nhất.`);
    } else {
      onNotify?.('error', 'Không thể sao chép tự động', 'Trình duyệt chặn quyền Clipboard trong khung hiện tại.');
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/75 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="diagnostics-modal-title"
      data-testid="diagnostics-modal"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-3xl rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-white/10 shadow-2xl overflow-hidden flex flex-col max-h-[88vh]">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-200 dark:border-white/10 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-white/10 flex items-center justify-center text-cyan-600 dark:text-cyan-400 shrink-0">
              <Terminal className="w-4 h-4" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h2
                id="diagnostics-modal-title"
                className="text-sm sm:text-base font-bold text-slate-900 dark:text-slate-100 truncate"
              >
                Nhật ký hệ thống (Diagnostics)
              </h2>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Lưu tối đa {MAX_DIAGNOSTIC_ENTRIES} sự kiện gần nhất trong phiên (Model AI, xoay vòng Key im lặng, thời gian xử lý &amp; lỗi API đã ẩn khóa).
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Đóng Nhật ký hệ thống"
            data-testid="diagnostics-close-button"
            className="p-1.5 rounded-lg text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors shrink-0"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        {/* Filter + Action Toolbar */}
        <div className="px-5 py-3 border-b border-slate-200 dark:border-white/10 bg-slate-50/80 dark:bg-slate-950/60 flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-1">
            {(Object.keys(CATEGORY_LABELS) as CategoryFilter[]).map((cat) => (
              <button
                key={cat}
                type="button"
                onClick={() => setCategoryFilter(cat)}
                className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold transition-colors ${
                  categoryFilter === cat
                    ? 'bg-cyan-600 text-white'
                    : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-white/10 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                {CATEGORY_LABELS[cat]}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void handleCopyAll()}
              data-testid="diagnostics-copy-button"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-semibold transition-colors whitespace-nowrap"
            >
              {copied ? (
                <Check className="w-3.5 h-3.5" aria-hidden="true" />
              ) : (
                <Copy className="w-3.5 h-3.5" aria-hidden="true" />
              )}
              <span>{copied ? 'Đã sao chép' : 'Copy toàn bộ Log'}</span>
            </button>

            <button
              type="button"
              disabled={logs.length === 0}
              onClick={() => {
                clearDiagnosticLogs();
                onNotify?.('info', 'Đã xóa nhật ký hệ thống trong phiên.');
              }}
              data-testid="diagnostics-clear-button"
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-white/10 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 text-xs font-semibold disabled:opacity-50 transition-colors"
            >
              <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Xóa</span>
            </button>
          </div>
        </div>

        {/* Log List */}
        <div
          className="p-4 overflow-y-auto studio-scroll space-y-2 flex-1 bg-slate-50/40 dark:bg-slate-950/30"
          data-testid="diagnostics-log-list"
        >
          {filteredLogs.length === 0 ? (
            <div className="py-12 text-center text-xs text-slate-500 dark:text-slate-400">
              Chưa có bản ghi nhật ký nào khớp bộ lọc hiện tại.
            </div>
          ) : (
            filteredLogs.map((entry) => {
              const durationLabel = formatDiagnosticDuration(entry.durationMs);
              return (
                <div
                  key={entry.id}
                  data-testid="diagnostics-log-entry"
                  className="rounded-xl border border-slate-200 dark:border-white/10 bg-white dark:bg-slate-900/90 px-3.5 py-2.5 space-y-1"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                      <span className="font-mono text-[10px] tabular-nums text-slate-400 dark:text-slate-500">
                        {formatShortTime(entry.timestampIso)}
                      </span>
                      <span
                        className={`px-1.5 py-0.5 rounded border text-[10px] font-bold uppercase ${LEVEL_STYLES[entry.level]}`}
                      >
                        {entry.level}
                      </span>
                      <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 text-[10px] font-semibold">
                        {CATEGORY_LABELS[entry.category]}
                      </span>
                    </div>
                    {durationLabel ? (
                      <span className="font-mono text-[10px] tabular-nums text-slate-500 dark:text-slate-400">
                        {durationLabel}
                      </span>
                    ) : null}
                  </div>
                  <p className="text-xs font-medium text-slate-900 dark:text-slate-100 leading-relaxed break-words">
                    {entry.message}
                  </p>
                  {entry.detail ? (
                    <pre className="mt-1 p-2 rounded-lg bg-slate-100/90 dark:bg-slate-950/90 border border-slate-200/70 dark:border-white/5 text-[11px] font-mono text-slate-600 dark:text-slate-300 whitespace-pre-wrap break-all overflow-x-auto">
                      {entry.detail}
                    </pre>
                  ) : null}
                </div>
              );
            })
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-2.5 border-t border-slate-200 dark:border-white/10 bg-white dark:bg-slate-900 flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
          <span>
            Hiển thị {filteredLogs.length} / {logs.length} bản ghi
          </span>
          <span className="font-mono">
            {authMode === 'supabase' ? 'Cloud (Supabase)' : 'Local Demo'}
            {activeModel ? ` · ${activeModel}` : ''}
          </span>
        </div>
      </div>
    </div>
  );
};
