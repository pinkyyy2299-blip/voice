import React, { useEffect, useMemo, useState } from 'react';
import {
  BookMarked,
  Check,
  Loader2,
  Pencil,
  Plus,
  Search,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import type { AccountSyncState, AuthBackendMode, GlossaryEntry } from '../types';
import {
  MAX_GLOSSARY_ENTRIES,
  MAX_GLOSSARY_NOTE_LEN,
  MAX_GLOSSARY_SOURCE_LEN,
  MAX_GLOSSARY_TARGET_LEN,
  sanitizeGlossaryEntries,
} from '../utils/glossary';

interface GlossaryModalProps {
  open: boolean;
  onClose: () => void;
  entries: GlossaryEntry[];
  onChangeEntries: (nextEntries: GlossaryEntry[]) => void;
  syncState?: AccountSyncState;
  authMode?: AuthBackendMode;
  onNotify: (
    tone: 'success' | 'error' | 'info' | 'warning',
    title: string,
    description?: string
  ) => void;
}

export const GlossaryModal: React.FC<GlossaryModalProps> = ({
  open,
  onClose,
  entries,
  onChangeEntries,
  syncState = 'synced',
  authMode = 'local',
  onNotify,
}) => {
  const [sourceInput, setSourceInput] = useState('');
  const [targetInput, setTargetInput] = useState('');
  const [noteInput, setNoteInput] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');

  useEffect(() => {
    if (!open) return;
    setFormError(null);
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);

  const activeCount = useMemo(
    () => entries.filter((item) => item.enabled).length,
    [entries]
  );

  const filteredEntries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter(
      (item) =>
        item.source.toLowerCase().includes(q) ||
        item.target.toLowerCase().includes(q) ||
        (item.note || '').toLowerCase().includes(q)
    );
  }, [entries, searchQuery]);

  if (!open) return null;

  const resetForm = () => {
    setSourceInput('');
    setTargetInput('');
    setNoteInput('');
    setEditingId(null);
    setFormError(null);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    const cleanSource = sourceInput.replace(/\s+/g, ' ').trim().slice(0, MAX_GLOSSARY_SOURCE_LEN);
    const cleanTarget = targetInput.replace(/\s+/g, ' ').trim().slice(0, MAX_GLOSSARY_TARGET_LEN);
    const cleanNote = noteInput.replace(/\s+/g, ' ').trim().slice(0, MAX_GLOSSARY_NOTE_LEN);

    if (!cleanSource) {
      setFormError('Vui lòng nhập từ gốc / tên thương hiệu.');
      return;
    }
    if (!cleanTarget) {
      setFormError('Vui lòng nhập cách đọc hoặc cách viết giữ nguyên trong tiếng Khmer.');
      return;
    }

    const duplicate = entries.find(
      (item) =>
        item.id !== editingId &&
        item.source.trim().toLowerCase() === cleanSource.toLowerCase()
    );
    if (duplicate) {
      setFormError(`Thuật ngữ "${cleanSource}" đã tồn tại trong từ điển.`);
      return;
    }

    if (editingId) {
      const updated = sanitizeGlossaryEntries(
        entries.map((item) =>
          item.id === editingId
            ? {
                ...item,
                source: cleanSource,
                target: cleanTarget,
                ...(cleanNote ? { note: cleanNote } : { note: undefined }),
              }
            : item
        )
      );
      onChangeEntries(updated);
      onNotify('success', `Đã cập nhật thuật ngữ "${cleanSource}"`);
      resetForm();
      return;
    }

    if (entries.length >= MAX_GLOSSARY_ENTRIES) {
      setFormError(`Từ điển đã đạt giới hạn tối đa ${MAX_GLOSSARY_ENTRIES} mục.`);
      return;
    }

    const newEntry: GlossaryEntry = {
      id: `gloss_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      source: cleanSource,
      target: cleanTarget,
      enabled: true,
      ...(cleanNote ? { note: cleanNote } : {}),
    };
    onChangeEntries(sanitizeGlossaryEntries([newEntry, ...entries]));
    onNotify(
      'success',
      `Đã thêm "${cleanSource}" vào Từ điển`,
      'AI sẽ tự động khóa cứng thuật ngữ này khi dịch kịch bản & video.'
    );
    resetForm();
  };

  const handleToggleEntry = (id: string) => {
    onChangeEntries(
      entries.map((item) =>
        item.id === id ? { ...item, enabled: !item.enabled } : item
      )
    );
  };

  const handleDeleteEntry = (entry: GlossaryEntry) => {
    if (editingId === entry.id) {
      resetForm();
    }
    onChangeEntries(entries.filter((item) => item.id !== entry.id));
    onNotify('info', `Đã xóa thuật ngữ "${entry.source}"`);
  };

  const handleStartEdit = (entry: GlossaryEntry) => {
    setEditingId(entry.id);
    setSourceInput(entry.source);
    setTargetInput(entry.target);
    setNoteInput(entry.note || '');
    setFormError(null);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="glossary-modal-title"
      data-testid="glossary-modal"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-2xl rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-white/10 shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-200 dark:border-white/10 space-y-2.5">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-9 h-9 rounded-lg bg-amber-500/15 border border-amber-500/35 flex items-center justify-center text-amber-600 dark:text-amber-400 shrink-0">
                <BookMarked className="w-4 h-4" aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <h2
                  id="glossary-modal-title"
                  className="text-base font-bold text-slate-900 dark:text-slate-100 truncate"
                >
                  Từ điển thuật ngữ &amp; Thương hiệu riêng
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Khóa cứng tên shop, thương hiệu, giá bán, địa chỉ và xưng hô đặc thù khi AI dịch sang tiếng Khmer
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={onClose}
              aria-label="Đóng Từ điển thuật ngữ"
              className="p-1.5 rounded-lg text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors shrink-0"
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <div className="flex items-center gap-1.5 text-slate-500 dark:text-slate-400">
              {syncState === 'syncing' ? (
                <Loader2
                  className="w-3.5 h-3.5 animate-spin text-cyan-600 dark:text-cyan-400 shrink-0"
                  aria-hidden="true"
                />
              ) : (
                <ShieldCheck
                  className="w-3.5 h-3.5 text-emerald-500 shrink-0"
                  aria-hidden="true"
                />
              )}
              <span>
                {syncState === 'syncing'
                  ? 'Đang đồng bộ Từ điển theo tài khoản...'
                  : authMode === 'supabase'
                    ? 'Tự động đồng bộ Cloud theo tài khoản (/api/vault)'
                    : 'Lưu tự động theo tài khoản hiện tại'}
              </span>
            </div>

            <div className="flex items-center gap-2">
              <span
                data-testid="glossary-count-badge"
                className="px-2 py-0.5 rounded-md bg-amber-500/15 text-amber-800 dark:text-amber-300 font-semibold tabular-nums"
              >
                Đang bật: {activeCount}/{entries.length} (tối đa {MAX_GLOSSARY_ENTRIES})
              </span>
            </div>
          </div>
        </div>

        {/* Scrollable Body */}
        <div className="p-5 space-y-4 overflow-y-auto studio-scroll">
          {/* Add / Edit Form */}
          <form
            onSubmit={handleSubmit}
            className="rounded-xl bg-slate-50 dark:bg-slate-800/45 border border-slate-200 dark:border-white/10 p-4 space-y-3"
          >
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label
                  htmlFor="glossary-source-input"
                  className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1"
                >
                  Từ gốc / Tên shop
                </label>
                <input
                  id="glossary-source-input"
                  data-testid="glossary-source-input"
                  type="text"
                  value={sourceInput}
                  onChange={(e) => {
                    setSourceInput(e.target.value);
                    if (formError) setFormError(null);
                  }}
                  maxLength={MAX_GLOSSARY_SOURCE_LEN}
                  placeholder="VD: Shop Hoa Mai, 199k, Quận 1..."
                  className="w-full rounded-lg bg-white dark:bg-slate-950 border border-slate-300 dark:border-white/10 px-3 py-2 text-xs text-slate-900 dark:text-slate-100 placeholder-slate-400 dark:placeholder-slate-500 focus:outline-none focus:border-amber-500"
                />
              </div>

              <div>
                <label
                  htmlFor="glossary-target-input"
                  className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1"
                >
                  Cách đọc / giữ nguyên trong tiếng Khmer
                </label>
                <input
                  id="glossary-target-input"
                  data-testid="glossary-target-input"
                  type="text"
                  value={targetInput}
                  onChange={(e) => {
                    setTargetInput(e.target.value);
                    if (formError) setFormError(null);
                  }}
                  maxLength={MAX_GLOSSARY_TARGET_LEN}
                  placeholder="VD: ហាង ហួ ម៉ៃ, ១៩៩ ពាន់..."
                  className="w-full rounded-lg bg-white dark:bg-slate-950 border border-slate-300 dark:border-white/10 px-3 py-2 text-xs font-khmer text-slate-900 dark:text-slate-100 placeholder-slate-400 dark:placeholder-slate-500 focus:outline-none focus:border-amber-500"
                />
              </div>
            </div>

            <div className="flex flex-col sm:flex-row sm:items-center gap-2.5">
              <input
                id="glossary-note-input"
                type="text"
                value={noteInput}
                onChange={(e) => setNoteInput(e.target.value)}
                maxLength={MAX_GLOSSARY_NOTE_LEN}
                placeholder="Ghi chú tùy chọn (VD: Tên thương hiệu, Giá khuyến mãi, Xưng hô kênh...)"
                aria-label="Ghi chú thuật ngữ (tùy chọn)"
                className="flex-1 rounded-lg bg-white dark:bg-slate-950 border border-slate-300 dark:border-white/10 px-3 py-1.5 text-xs text-slate-800 dark:text-slate-200 placeholder-slate-400 dark:placeholder-slate-500 focus:outline-none focus:border-amber-500"
              />

              <div className="flex items-center justify-end gap-1.5 shrink-0">
                {editingId ? (
                  <button
                    type="button"
                    onClick={resetForm}
                    className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-white/10 bg-white dark:bg-slate-800 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors"
                  >
                    Hủy sửa
                  </button>
                ) : null}

                <button
                  type="submit"
                  data-testid="glossary-submit-button"
                  disabled={!editingId && entries.length >= MAX_GLOSSARY_ENTRIES}
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 text-white text-xs font-bold disabled:opacity-50 transition-colors whitespace-nowrap"
                >
                  {editingId ? (
                    <>
                      <Check className="w-3.5 h-3.5" aria-hidden="true" />
                      Lưu thay đổi
                    </>
                  ) : (
                    <>
                      <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                      Thêm thuật ngữ
                    </>
                  )}
                </button>
              </div>
            </div>

            {formError ? (
              <p role="alert" className="text-xs text-red-600 dark:text-red-400">
                {formError}
              </p>
            ) : null}
          </form>

          {/* Search bar when list grows */}
          {entries.length > 5 ? (
            <div className="relative">
              <Search
                className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                aria-hidden="true"
              />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Lọc nhanh thuật ngữ theo từ gốc hoặc chữ Khmer..."
                aria-label="Lọc nhanh thuật ngữ"
                className="w-full rounded-lg bg-slate-50 dark:bg-slate-950/70 border border-slate-200 dark:border-white/10 pl-8 pr-3 py-1.5 text-xs text-slate-900 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:border-amber-500"
              />
            </div>
          ) : null}

          {/* Entries List */}
          {entries.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-300 dark:border-white/15 bg-slate-50/70 dark:bg-slate-950/40 p-6 text-center space-y-2">
              <p className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                Chưa có thuật ngữ thương hiệu nào trong Từ điển
              </p>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 max-w-md mx-auto leading-relaxed">
                Thêm tên shop, thương hiệu, giá bán (VD: <span className="font-mono">199k</span>), địa chỉ hoặc cách xưng hô riêng của kênh để AI luôn giữ đúng 100% khi dịch kịch bản và lồng tiếng video.
              </p>
            </div>
          ) : filteredEntries.length === 0 ? (
            <p className="text-xs text-center text-slate-500 dark:text-slate-400 py-6">
              Không tìm thấy thuật ngữ nào khớp với "{searchQuery}".
            </p>
          ) : (
            <div className="space-y-2" data-testid="glossary-entries-list">
              {filteredEntries.map((entry) => (
                <div
                  key={entry.id}
                  data-testid="glossary-entry-row"
                  className={`rounded-xl border px-3.5 py-2.5 flex items-center justify-between gap-3 transition-colors ${
                    entry.enabled
                      ? 'bg-white dark:bg-slate-950/60 border-slate-200 dark:border-white/10'
                      : 'bg-slate-100/70 dark:bg-slate-900/60 border-slate-200/70 dark:border-white/5 opacity-65'
                  }`}
                >
                  <div className="flex items-start gap-2.5 min-w-0 flex-1">
                    <input
                      type="checkbox"
                      checked={entry.enabled}
                      onChange={() => handleToggleEntry(entry.id)}
                      aria-label={`Bật hoặc tắt thuật ngữ ${entry.source}`}
                      className="mt-0.5 h-4 w-4 accent-amber-600 rounded shrink-0 cursor-pointer"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
                        <span className="font-bold text-slate-900 dark:text-slate-100 break-words">
                          {entry.source}
                        </span>
                        <span className="text-slate-400 dark:text-slate-500" aria-hidden="true">
                          →
                        </span>
                        <span className="font-khmer font-semibold text-amber-800 dark:text-amber-300 break-words">
                          {entry.target}
                        </span>
                      </div>
                      {entry.note ? (
                        <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 truncate">
                          {entry.note}
                        </p>
                      ) : null}
                    </div>
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => handleStartEdit(entry)}
                      aria-label={`Sửa thuật ngữ ${entry.source}`}
                      title="Sửa thuật ngữ"
                      className="p-1.5 rounded-lg text-slate-400 hover:text-amber-600 dark:hover:text-amber-400 hover:bg-amber-500/10 transition-colors"
                    >
                      <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDeleteEntry(entry)}
                      aria-label={`Xóa thuật ngữ ${entry.source}`}
                      title="Xóa thuật ngữ"
                      className="p-1.5 rounded-lg text-slate-400 hover:text-red-500 hover:bg-red-500/10 transition-colors"
                    >
                      <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
