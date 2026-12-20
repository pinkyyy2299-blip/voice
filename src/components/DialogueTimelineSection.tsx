import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  Clock,
  Download,
  FolderOpen,
  Layers,
  Loader2,
  Palette,
  Plus,
  RotateCcw,
  Save,
  Search,
  Sparkles,
  Subtitles,
  Trash2,
  User,
  Volume2,
  X,
} from 'lucide-react';
import type {
  CharacterProfile,
  DialogueLine,
  GeminiVoiceId,
  LineEmotion,
  LineTimingMetrics,
  SubtitleFormat,
  SubtitleLanguageMode,
  VoiceMode,
} from '../types';
import { GEMINI_VOICES, LINE_EMOTIONS } from '../data/presets';
import {
  formatSecondsToTimestamp,
  formatTimecode,
  parseTimestampToSeconds,
  resolveLineEffectiveVoice,
} from '../utils/scriptHelpers';
import { estimateKhmerSpeechDurationSec } from '../utils/studioUiHelpers';
import {
  buildSubtitleFilename,
  exportSubtitles,
} from '../utils/subtitleExporter';
import { hasSubtitleStyleOverride } from '../utils/khmerSubtitleRenderer';

interface DialogueTimelineSectionProps {
  voiceMode: VoiceMode;
  lines: DialogueLine[];
  characters: CharacterProfile[];
  videoTimeSync: boolean;
  lineTimingMetrics: Record<string, LineTimingMetrics>;
  mergeAdjacentTtsEnabled?: boolean;
  onToggleMergeAdjacentTts?: (enabled: boolean) => void;
  onAddLine: () => void;
  onUpdateLine: (id: string, patch: Partial<DialogueLine>) => void;
  onDeleteLine: (id: string) => void;
  onMoveLine: (index: number, direction: 'up' | 'down') => void;
  onPreviewLine?: (line: DialogueLine) => void;
  previewingLineId?: string | null;
  playingLineId?: string | null;
  cachedLineIds?: Set<string>;
  /** Currently active line from the live Step 3 Video Preview playhead */
  activeVideoLineId?: string | null;
  /** Currently selected segment when editing per-segment Hardsub style */
  selectedSubtitleSegmentId?: string | null;
  onEditSegmentSubtitle?: (lineId: string) => void;
  onResetSegmentSubtitleStyle?: (lineId: string) => void;
  isCreationLocked?: boolean;
  isAdmin?: boolean;
  scriptTitle?: string;
  defaultPauseSec?: number;
  onExportProject?: () => void;
  onImportProjectFile?: (file: File) => void;
  onCollapseToSingleSpeaker?: (keepCharacterId: string) => void;
  onNotify?: (
    tone: 'success' | 'error' | 'info' | 'warning',
    title: string,
    description?: string
  ) => void;
}

export const DialogueTimelineSection: React.FC<DialogueTimelineSectionProps> = React.memo(({
  voiceMode,
  lines,
  characters,
  videoTimeSync,
  lineTimingMetrics,
  mergeAdjacentTtsEnabled = true,
  onToggleMergeAdjacentTts,
  onAddLine,
  onUpdateLine,
  onDeleteLine,
  onMoveLine,
  onPreviewLine,
  previewingLineId = null,
  playingLineId = null,
  cachedLineIds,
  activeVideoLineId = null,
  selectedSubtitleSegmentId = null,
  onEditSegmentSubtitle,
  onResetSegmentSubtitleStyle,
  isCreationLocked = false,
  isAdmin = false,
  scriptTitle = 'khmer_studio',
  defaultPauseSec = 0.5,
  onExportProject,
  onImportProjectFile,
  onCollapseToSingleSpeaker,
  onNotify,
}) => {
  const isSingle = voiceMode === 'single';
  const [searchQuery, setSearchQuery] = useState('');
  const [speakerFilter, setSpeakerFilter] = useState<string>('all');
  const [pacingOnly, setPacingOnly] = useState(false);
  const [isSubtitlePanelOpen, setIsSubtitlePanelOpen] = useState(false);
  const [isCollapseMenuOpen, setIsCollapseMenuOpen] = useState(false);
  const [subtitleFormat, setSubtitleFormat] = useState<SubtitleFormat>('srt');
  const [subtitleLangMode, setSubtitleLangMode] =
    useState<SubtitleLanguageMode>('khmer');
  const projectFileInputRef = useRef<HTMLInputElement | null>(null);
  const collapseMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (
      speakerFilter !== 'all' &&
      (voiceMode === 'single' || !characters.some((c) => c.id === speakerFilter))
    ) {
      setSpeakerFilter('all');
    }
    if (voiceMode === 'single' || characters.length < 2) {
      setIsCollapseMenuOpen(false);
    }
  }, [characters, speakerFilter, voiceMode]);

  useEffect(() => {
    if (!isCollapseMenuOpen) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (
        collapseMenuRef.current &&
        !collapseMenuRef.current.contains(e.target as Node)
      ) {
        setIsCollapseMenuOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsCollapseMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isCollapseMenuOpen]);

  const linePacingMap = useMemo(() => {
    const map = new Map<string, boolean>();
    for (const line of lines) {
      const startSec = parseTimestampToSeconds(line.startTime);
      const endSec = parseTimestampToSeconds(line.endTime);
      const slotDurationSec =
        startSec !== null && endSec !== null && endSec > startSec
          ? endSec - startSec
          : null;
      const metric = lineTimingMetrics[line.id];
      const estimatedReadSec = estimateKhmerSpeechDurationSec(line.khmerText);
      const displayReadSec = metric ? metric.rawDurationSec : estimatedReadSec;
      const needsFix = Boolean(
        slotDurationSec !== null &&
          displayReadSec > slotDurationSec * 1.15 &&
          (!metric || metric.playbackRate >= 1.25 || metric.wasPushed)
      );
      map.set(line.id, needsFix);
    }
    return map;
  }, [lines, lineTimingMetrics]);

  const pacingIssueCount = useMemo(() => {
    let count = 0;
    linePacingMap.forEach((flag) => {
      if (flag) count++;
    });
    return count;
  }, [linePacingMap]);

  const filteredIndexedLines = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return lines
      .map((line, index) => ({ line, index }))
      .filter(({ line }) => {
        if (speakerFilter !== 'all' && line.characterId !== speakerFilter) {
          return false;
        }
        if (pacingOnly && !linePacingMap.get(line.id)) {
          return false;
        }
        if (q) {
          const kh = (line.khmerText || '').toLowerCase();
          const vi = (line.vietnameseMeaning || '').toLowerCase();
          const ts = `${line.startTime || ''} ${line.endTime || ''}`.toLowerCase();
          return kh.includes(q) || vi.includes(q) || ts.includes(q);
        }
        return true;
      });
  }, [lines, searchQuery, speakerFilter, pacingOnly, linePacingMap]);

  const hasActiveFilter =
    searchQuery.trim().length > 0 || speakerFilter !== 'all' || pacingOnly;

  const hasMixedTiming = useMemo(
    () => Object.keys(lineTimingMetrics).length > 0,
    [lineTimingMetrics]
  );

  const subtitlePreview = useMemo(() => {
    if (!isSubtitlePanelOpen || lines.length === 0) return null;
    return exportSubtitles({
      lines,
      format: subtitleFormat,
      languageMode: subtitleLangMode,
      lineTimingMetrics,
      defaultPauseSec,
    });
  }, [
    isSubtitlePanelOpen,
    lines,
    subtitleFormat,
    subtitleLangMode,
    lineTimingMetrics,
    defaultPauseSec,
  ]);

  const handleDownloadSubtitles = () => {
    const exported = exportSubtitles({
      lines,
      format: subtitleFormat,
      languageMode: subtitleLangMode,
      lineTimingMetrics,
      defaultPauseSec,
    });
    if (exported.cueCount === 0) {
      onNotify?.(
        'warning',
        'Không có nội dung phụ đề để xuất',
        'Hãy kiểm tra xem các câu thoại đã có chữ tiếng Khmer/tiếng Việt tương ứng chưa.'
      );
      return;
    }

    const blob = new Blob([exported.content], { type: exported.mimeType });
    const url = URL.createObjectURL(blob);
    const filename = buildSubtitleFilename(scriptTitle, subtitleFormat, subtitleLangMode);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);

    onNotify?.(
      'success',
      `Đã xuất phụ đề ${exported.extension.toUpperCase()} (${exported.cueCount} câu)`,
      `Tệp "${filename}" đã được tải xuống (0đ API).`
    );
  };

  const handleProjectFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const inputEl = e.currentTarget;
    const file = inputEl.files?.[0] ?? null;
    inputEl.value = '';
    if (!file || !onImportProjectFile) return;
    onImportProjectFile(file);
  };

  return (
    <section
      id="step-3-timeline"
      aria-labelledby="heading-step-3"
      className="scroll-mt-20 rounded-2xl bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-white/10 shadow-sm dark:shadow-[0_14px_40px_rgba(2,6,23,0.45)] transition-colors"
    >
      {/* Sticky Header Action Toolbar */}
      <div
        data-testid="dialogue-sticky-toolbar"
        className="lg:sticky lg:top-14 z-20 rounded-t-2xl px-4 sm:px-5 py-3 flex flex-wrap items-center justify-between gap-2.5 border-b border-slate-200/80 dark:border-white/10 bg-slate-50/95 dark:bg-[#16213A]/95 backdrop-blur-md"
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <span className="w-7 h-7 rounded-lg bg-cyan-500/15 text-cyan-700 dark:text-[#22D3EE] border border-cyan-500/35 flex items-center justify-center text-xs font-bold shrink-0">
            3
          </span>
          <div className="min-w-0">
            <h2
              id="heading-step-3"
              className="text-sm sm:text-base font-bold text-slate-900 dark:text-white truncate"
            >
              Danh sách câu thoại Khmer ({lines.length})
            </h2>
            <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
              {videoTimeSync
                ? 'Sửa chữ Khmer, mốc giờ hoặc bấm Nghe thử từng câu — đồng bộ trực tiếp với video'
                : 'Chỉnh sửa chữ Khmer và cảm xúc cho từng câu thoại trước khi xuất bản thu'}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 w-full sm:w-auto">
          {voiceMode === 'dual' && characters.length >= 2 && onCollapseToSingleSpeaker ? (
            <div ref={collapseMenuRef} className="relative">
              <button
                type="button"
                data-testid="collapse-to-single-speaker-btn"
                aria-expanded={isCollapseMenuOpen}
                aria-haspopup="menu"
                onClick={() => setIsCollapseMenuOpen((v) => !v)}
                title="Gom toàn bộ kịch bản về chế độ Độc thoại (0đ API)"
                className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-semibold transition-colors whitespace-nowrap ${
                  isCollapseMenuOpen
                    ? 'bg-cyan-500/15 border-cyan-500/50 text-cyan-800 dark:text-cyan-200'
                    : 'bg-white dark:bg-[#0B1120] hover:bg-slate-100 dark:hover:bg-[#16213A] border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-200'
                }`}
              >
                <User className="w-3.5 h-3.5 text-cyan-600 dark:text-cyan-400" aria-hidden="true" />
                <span>Gom về 1 giọng</span>
              </button>

              {isCollapseMenuOpen ? (
                <div
                  role="menu"
                  aria-label="Chọn nhân vật giữ lại khi gom về 1 giọng"
                  className="absolute right-0 mt-1.5 w-64 rounded-xl bg-white dark:bg-[#0E182D] border border-slate-200 dark:border-white/15 shadow-lg dark:shadow-[0_12px_32px_rgba(2,6,23,0.65)] p-1.5 z-30 space-y-1"
                >
                  <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-slate-400">
                    Chọn nhân vật giữ lại
                  </div>
                  {characters.slice(0, 4).map((char, idx) => (
                    <button
                      key={char.id}
                      type="button"
                      role="menuitem"
                      data-testid={`collapse-keep-char-${idx}`}
                      onClick={() => {
                        setIsCollapseMenuOpen(false);
                        onCollapseToSingleSpeaker(char.id);
                      }}
                      className="w-full text-left px-2.5 py-2 rounded-lg text-xs font-semibold text-slate-800 dark:text-slate-100 hover:bg-cyan-500/12 hover:text-cyan-800 dark:hover:text-cyan-200 transition-colors flex items-center justify-between gap-2"
                    >
                      <span className="truncate">
                        {`Giữ Nhân vật ${idx + 1} (${char.name} · ${char.gender})`}
                      </span>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}

          <button
            type="button"
            data-testid="open-subtitle-export-button"
            aria-expanded={isSubtitlePanelOpen}
            disabled={lines.length === 0}
            onClick={() => setIsSubtitlePanelOpen((v) => !v)}
            title="Xuất phụ đề song ngữ chuẩn .SRT hoặc .VTT (miễn phí 0đ API)"
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-semibold transition-colors whitespace-nowrap disabled:opacity-50 ${
              isSubtitlePanelOpen
                ? 'bg-amber-500/15 border-amber-500/50 text-amber-800 dark:text-amber-200'
                : 'bg-white dark:bg-[#0B1120] hover:bg-slate-100 dark:hover:bg-[#16213A] border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-200'
            }`}
          >
            <Subtitles className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" aria-hidden="true" />
            <span>Xuất phụ đề</span>
          </button>

          {onExportProject ? (
            <button
              type="button"
              data-testid="save-project-button"
              disabled={lines.length === 0}
              onClick={onExportProject}
              title="Lưu toàn bộ kịch bản, nhân vật & cấu hình trộn ra file .khmerproj.json (không chứa API Key)"
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-white dark:bg-[#0B1120] hover:bg-slate-100 dark:hover:bg-[#16213A] border border-slate-200 dark:border-white/10 text-xs font-semibold text-slate-700 dark:text-slate-200 transition-colors whitespace-nowrap disabled:opacity-50"
            >
              <Save className="w-3.5 h-3.5 text-cyan-600 dark:text-cyan-400" aria-hidden="true" />
              <span>Lưu dự án</span>
            </button>
          ) : null}

          {onImportProjectFile ? (
            <>
              <button
                type="button"
                data-testid="open-project-button"
                onClick={() => projectFileInputRef.current?.click()}
                title="Mở lại tệp dự án .khmerproj.json đã lưu trước đó"
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-white dark:bg-[#0B1120] hover:bg-slate-100 dark:hover:bg-[#16213A] border border-slate-200 dark:border-white/10 text-xs font-semibold text-slate-700 dark:text-slate-200 transition-colors whitespace-nowrap"
              >
                <FolderOpen className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                <span>Mở dự án</span>
              </button>
              <input
                ref={projectFileInputRef}
                type="file"
                accept=".khmerproj.json,.json,application/json"
                onChange={handleProjectFileInputChange}
                aria-label="Chọn tệp dự án .khmerproj.json để mở lại"
                data-testid="open-project-file-input"
                className="hidden"
              />
            </>
          ) : null}

          <button
            type="button"
            onClick={onAddLine}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-500 dark:bg-cyan-500/20 dark:hover:bg-cyan-500/30 border border-transparent dark:border-cyan-400/40 text-xs font-bold text-white dark:text-cyan-200 transition-colors whitespace-nowrap shrink-0"
          >
            <Plus className="w-3.5 h-3.5" aria-hidden="true" />
            Thêm câu thoại
          </button>
        </div>
      </div>

      {/* Collapsible Bilingual Subtitle Export Panel (.SRT / .VTT) */}
      {isSubtitlePanelOpen && lines.length > 0 ? (
        <div
          data-testid="subtitle-export-panel"
          className="px-4 sm:px-5 py-3.5 border-b border-slate-200/80 dark:border-white/10 bg-amber-50/50 dark:bg-[#0E182D] space-y-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <Subtitles className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" aria-hidden="true" />
              <span className="text-xs font-bold text-slate-900 dark:text-white">
                Xuất phụ đề (.SRT / .VTT) — 0đ API
              </span>
              <span className="text-[10px] px-2 py-0.5 rounded-md bg-slate-200/80 dark:bg-white/10 text-slate-600 dark:text-slate-300 font-medium">
                {hasMixedTiming
                  ? 'Khớp mốc giờ bản thu đã mix'
                  : 'Theo mốc giờ câu thoại / ước lượng tự động'}
              </span>
            </div>

            <button
              type="button"
              onClick={() => setIsSubtitlePanelOpen(false)}
              aria-label="Đóng bảng xuất phụ đề"
              className="p-1 rounded-md text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
            >
              <X className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            {/* Format selector */}
            <div className="flex items-center gap-1 rounded-lg bg-white dark:bg-[#0B1120] border border-slate-200 dark:border-white/10 p-1">
              {(['srt', 'vtt'] as const).map((fmt) => (
                <button
                  key={fmt}
                  type="button"
                  data-testid={`subtitle-format-${fmt}`}
                  onClick={() => setSubtitleFormat(fmt)}
                  className={`px-2.5 py-1 rounded-md text-[11px] font-bold uppercase transition-colors ${
                    subtitleFormat === fmt
                      ? 'bg-cyan-600 text-white'
                      : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-white/5'
                  }`}
                >
                  .{fmt}
                </button>
              ))}
            </div>

            {/* Language mode selector */}
            <div className="flex flex-wrap items-center gap-1 rounded-lg bg-white dark:bg-[#0B1120] border border-slate-200 dark:border-white/10 p-1">
              {(
                [
                  { id: 'khmer', label: 'Chỉ tiếng Khmer' },
                  { id: 'vietnamese', label: 'Chỉ tiếng Việt' },
                  { id: 'bilingual', label: 'Song ngữ Khmer + Việt' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  data-testid={`subtitle-lang-${opt.id}`}
                  onClick={() => setSubtitleLangMode(opt.id)}
                  className={`px-2.5 py-1 rounded-md text-[11px] font-semibold transition-colors whitespace-nowrap ${
                    subtitleLangMode === opt.id
                      ? 'bg-amber-600 text-white'
                      : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-white/5'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <button
              type="button"
              data-testid="download-subtitle-button"
              onClick={handleDownloadSubtitles}
              className="ml-auto inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold transition-colors whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" aria-hidden="true" />
              <span>
                Tải .{subtitleFormat.toUpperCase()} ({subtitlePreview?.cueCount ?? 0} câu)
              </span>
            </button>
          </div>

          {subtitlePreview && subtitlePreview.content ? (
            <pre
              data-testid="subtitle-export-preview"
              className="rounded-lg bg-slate-900 text-slate-100 px-3 py-2 text-[11px] font-mono overflow-x-auto max-h-36 leading-relaxed border border-slate-700/80"
            >
              {subtitlePreview.content.split('\n').slice(0, 9).join('\n')}
            </pre>
          ) : null}
        </div>
      ) : null}

      <div className="p-4 sm:p-5 space-y-3.5">
        {/* Admin-only Merge Adjacent TTS Toggle */}
        {videoTimeSync && onToggleMergeAdjacentTts && isAdmin ? (
          <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl bg-slate-50 dark:bg-[#0B1120] border border-slate-200 dark:border-white/10 px-3 py-2">
            <div className="flex items-center gap-2 min-w-0">
              <Layers
                className="w-3.5 h-3.5 text-cyan-600 dark:text-cyan-400 shrink-0"
                aria-hidden="true"
              />
              <span className="text-[11px] font-semibold text-slate-700 dark:text-slate-200 truncate">
                Đọc gộp câu liền kề tự nhiên &amp; cắt khớp mốc giờ
              </span>
            </div>
            <label className="inline-flex items-center gap-2 cursor-pointer select-none shrink-0">
              <span className="text-[11px] font-bold text-cyan-700 dark:text-cyan-300">
                {mergeAdjacentTtsEnabled ? 'Đang bật' : 'Từng câu rời'}
              </span>
              <input
                type="checkbox"
                data-testid="toggle-merge-adjacent-tts"
                checked={mergeAdjacentTtsEnabled}
                onChange={(e) => onToggleMergeAdjacentTts(e.target.checked)}
                className="w-4 h-4 rounded accent-cyan-500 cursor-pointer"
              />
            </label>
          </div>
        ) : null}

        {/* Search Bar + Filter Pills */}
        {lines.length > 0 ? (
          <div data-testid="dialogue-filter-bar" className="space-y-2.5">
            <div className="relative">
              <Search
                className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none"
                aria-hidden="true"
              />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                data-testid="dialogue-search-input"
                placeholder="Tìm kiếm câu thoại (chữ Khmer, nghĩa Việt hoặc mốc 00:15)..."
                aria-label="Tìm kiếm câu thoại"
                className="w-full rounded-xl bg-slate-50 dark:bg-[#0B1120] border border-slate-200 dark:border-white/10 pl-10 pr-8 py-2.5 text-xs sm:text-sm text-slate-900 dark:text-white placeholder-slate-400 dark:placeholder-slate-500 focus:outline-none focus:border-cyan-400 transition-colors"
              />
              {searchQuery ? (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  aria-label="Xóa từ khóa tìm kiếm"
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 rounded-md text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                >
                  <X className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                data-testid="dialogue-filter-all"
                onClick={() => {
                  setSpeakerFilter('all');
                  setPacingOnly(false);
                }}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold border transition-all whitespace-nowrap ${
                  speakerFilter === 'all' && !pacingOnly
                    ? 'bg-cyan-600 text-white border-cyan-600 dark:bg-cyan-500/20 dark:text-cyan-200 dark:border-cyan-400/60 shadow-[0_0_12px_rgba(34,211,238,0.18)]'
                    : 'bg-slate-50 dark:bg-[#16213A]/70 border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-300 hover:border-slate-300 dark:hover:border-white/25'
                }`}
              >
                Tất cả ({lines.length})
              </button>

              {characters.map((ch, cIdx) => {
                const count = lines.filter((l) => l.characterId === ch.id).length;
                const active = speakerFilter === ch.id;
                return (
                  <button
                    key={ch.id}
                    type="button"
                    data-testid={`dialogue-filter-char-${ch.id}`}
                    onClick={() => setSpeakerFilter(active ? 'all' : ch.id)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors whitespace-nowrap ${
                      active
                        ? 'bg-cyan-600 text-white border-cyan-600 dark:bg-cyan-500/20 dark:text-cyan-200 dark:border-cyan-400/60'
                        : 'bg-slate-50 dark:bg-[#16213A]/70 border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-300 hover:border-slate-300 dark:hover:border-white/25'
                    }`}
                  >
                    Nhân vật {cIdx + 1} ({ch.name}) · {count}
                  </button>
                );
              })}

              {videoTimeSync && pacingIssueCount > 0 ? (
                <button
                  type="button"
                  data-testid="dialogue-filter-pacing"
                  onClick={() => setPacingOnly((v) => !v)}
                  className={`inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-bold border transition-colors whitespace-nowrap ${
                    pacingOnly
                      ? 'bg-amber-500 text-slate-950 border-amber-500'
                      : 'bg-amber-500/12 border-amber-500/35 text-amber-700 dark:text-amber-300 hover:bg-amber-500/20'
                  }`}
                >
                  <AlertTriangle className="w-3 h-3" aria-hidden="true" />
                  Cần rà nhịp ({pacingIssueCount})
                </button>
              ) : null}
            </div>
          </div>
        ) : null}

        {/* Empty State */}
        {lines.length === 0 ? (
          <div className="rounded-xl border border-dashed border-slate-300 dark:border-white/15 p-8 text-center space-y-2">
            <p className="text-sm font-semibold text-slate-700 dark:text-slate-200">
              Chưa có câu thoại nào
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Hãy quay lại Bước 1 để dịch kịch bản hoặc bấm &ldquo;Thêm câu thoại&rdquo; để nhập thủ công.
            </p>
          </div>
        ) : filteredIndexedLines.length === 0 ? (
          <div className="rounded-xl border border-dashed border-slate-300 dark:border-white/15 p-6 text-center space-y-2">
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Không tìm thấy câu thoại nào khớp với bộ lọc hiện tại.
            </p>
            <button
              type="button"
              onClick={() => {
                setSearchQuery('');
                setSpeakerFilter('all');
                setPacingOnly(false);
              }}
              className="px-3 py-1.5 rounded-lg bg-cyan-500/15 border border-cyan-500/35 text-xs font-bold text-cyan-700 dark:text-cyan-300"
            >
              Xóa bộ lọc
            </button>
          </div>
        ) : (
          <div data-testid="dialogue-list" className="space-y-3">
            {hasActiveFilter ? (
              <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400 px-1">
                <span>
                  Đang hiển thị{' '}
                  <strong className="text-slate-800 dark:text-slate-200">
                    {filteredIndexedLines.length}/{lines.length}
                  </strong>{' '}
                  câu thoại
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setSearchQuery('');
                    setSpeakerFilter('all');
                    setPacingOnly(false);
                  }}
                  className="text-cyan-700 dark:text-cyan-300 hover:underline font-semibold"
                >
                  Hiện tất cả
                </button>
              </div>
            ) : null}

            {filteredIndexedLines.map(({ line, index }) => {
              const resolved = resolveLineEffectiveVoice(line, voiceMode, characters);
              const charIdx = Math.max(
                0,
                characters.findIndex((c) => c.id === resolved.character.id)
              );
              const speakerColorSlot = isSingle ? 0 : charIdx % 4;
              const badgeColorClass =
                speakerColorSlot === 1
                  ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300 border border-rose-500/30'
                  : speakerColorSlot === 2
                    ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30'
                    : speakerColorSlot === 3
                      ? 'bg-violet-500/15 text-violet-700 dark:text-violet-300 border border-violet-500/30'
                      : 'bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border border-cyan-500/30';
              const selectColorClass =
                speakerColorSlot === 1
                  ? 'bg-rose-500/12 border-rose-500/35 text-rose-700 dark:text-rose-200'
                  : speakerColorSlot === 2
                    ? 'bg-amber-500/12 border-amber-500/35 text-amber-800 dark:text-amber-200'
                    : speakerColorSlot === 3
                      ? 'bg-violet-500/12 border-violet-500/35 text-violet-700 dark:text-violet-200'
                      : 'bg-cyan-500/12 border-cyan-500/35 text-cyan-800 dark:text-cyan-200';

              const startSec = parseTimestampToSeconds(line.startTime);
              const endSec = parseTimestampToSeconds(line.endTime);
              const slotDurationSec =
                startSec !== null && endSec !== null && endSec > startSec
                  ? endSec - startSec
                  : null;
              const metric = lineTimingMetrics[line.id];
              const estimatedReadSec = estimateKhmerSpeechDurationSec(line.khmerText);
              const displayReadSec = metric ? metric.rawDurationSec : estimatedReadSec;
              const isTooLongForSlot = Boolean(linePacingMap.get(line.id));

              const isPreviewingThis = previewingLineId === line.id;
              const isPlayingThis = playingLineId === line.id;
              const isVideoActiveThis = activeVideoLineId === line.id;
              const isSubtitleSelectedThis = selectedSubtitleSegmentId === line.id;
              const isHighlighted = isPlayingThis || isVideoActiveThis;
              const hasCustomSubtitleStyle = hasSubtitleStyleOverride(
                line.subtitleStyleOverride
              );
              const isCachedThis = Boolean(cachedLineIds?.has(line.id));
              const hasKhmerContent = line.khmerText.trim().length > 0;

              const speedLabel = metric ? `${metric.playbackRate.toFixed(1)}x` : '1.0x';

              return (
                <article
                  key={line.id}
                  data-testid="dialogue-card"
                  className={`rounded-xl border p-3.5 sm:p-4 space-y-2.5 transition-all ${
                    isSubtitleSelectedThis
                      ? 'border-amber-500 dark:border-amber-400/85 bg-amber-50/50 dark:bg-amber-950/20 shadow-[0_0_20px_rgba(245,158,11,0.16)]'
                      : isHighlighted
                        ? 'border-cyan-500 dark:border-cyan-400/80 bg-cyan-50/70 dark:bg-[#142744] shadow-[0_0_22px_rgba(34,211,238,0.16)]'
                        : 'border-slate-200 dark:border-white/10 bg-slate-50/70 dark:bg-[#16213A]/65 hover:border-slate-300 dark:hover:border-white/20'
                  }`}
                >
                  {/* TOP ROW: Monospace Timestamp + Speaker Label + Preview Line CTA */}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2 min-w-0">
                      <span
                        className={`inline-flex items-center justify-center min-w-[24px] h-5 px-1.5 rounded-md text-[10px] font-mono font-bold ${
                          isHighlighted
                            ? 'bg-cyan-500 text-slate-950'
                            : badgeColorClass
                        }`}
                      >
                        #{index + 1}
                      </span>

                      <div
                        data-testid="line-timestamp-editor"
                        className="inline-flex items-center gap-1 rounded-lg bg-white dark:bg-[#0B1120] border border-slate-200 dark:border-white/10 px-2 py-0.5 font-mono text-[11px] tabular-nums"
                      >
                        <Clock
                          className="w-3 h-3 text-cyan-600 dark:text-cyan-400 shrink-0"
                          aria-hidden="true"
                        />
                        <input
                          type="text"
                          aria-label={`Mốc bắt đầu câu ${index + 1}`}
                          data-testid="line-start-input"
                          value={line.startTime ?? ''}
                          placeholder="00:00"
                          onChange={(e) =>
                            onUpdateLine(line.id, { startTime: e.target.value })
                          }
                          onBlur={(e) => {
                            const parsed = parseTimestampToSeconds(e.target.value);
                            if (parsed !== null) {
                              onUpdateLine(line.id, {
                                startTime: formatSecondsToTimestamp(parsed),
                              });
                            }
                          }}
                          className="w-[42px] bg-transparent text-center font-semibold text-slate-800 dark:text-cyan-200 focus:outline-none"
                        />
                        <span className="text-slate-400">-</span>
                        <input
                          type="text"
                          aria-label={`Mốc kết thúc câu ${index + 1}`}
                          data-testid="line-end-input"
                          value={line.endTime ?? ''}
                          placeholder="00:04"
                          onChange={(e) =>
                            onUpdateLine(line.id, { endTime: e.target.value })
                          }
                          onBlur={(e) => {
                            const parsed = parseTimestampToSeconds(e.target.value);
                            if (parsed !== null) {
                              onUpdateLine(line.id, {
                                endTime: formatSecondsToTimestamp(parsed),
                              });
                            }
                          }}
                          className="w-[42px] bg-transparent text-center font-semibold text-slate-800 dark:text-cyan-200 focus:outline-none"
                        />
                      </div>

                      <span className="text-slate-300 dark:text-slate-600 text-xs">|</span>

                      {!isSingle ? (
                        <select
                          aria-label={`Chọn nhân vật cho câu ${index + 1}`}
                          value={resolved.character.id}
                          onChange={(e) => {
                            const targetChar = characters.find(
                              (c) => c.id === e.target.value
                            );
                            onUpdateLine(line.id, {
                              characterId: e.target.value,
                              characterName: targetChar?.name || line.characterName,
                            });
                          }}
                          className={`rounded-lg px-2 py-0.5 text-xs font-bold border focus:outline-none focus:border-cyan-400 ${selectColorClass}`}
                        >
                          {characters.map((ch, idx) => (
                            <option key={ch.id} value={ch.id}>
                              Nhân vật {idx + 1} ({ch.name})
                            </option>
                          ))}
                        </select>
                      ) : (
                        <span className="text-xs font-bold text-slate-700 dark:text-slate-200 truncate">
                          Nhân vật 1 ({resolved.character.name})
                        </span>
                      )}

                      {isSingle && isAdmin ? (
                        <select
                          aria-label={`Đổi giọng riêng cho câu ${index + 1}`}
                          value={line.voiceOverride || ''}
                          onChange={(e) =>
                            onUpdateLine(line.id, {
                              voiceOverride: (e.target.value || '') as GeminiVoiceId | '',
                            })
                          }
                          className="rounded-lg bg-white dark:bg-[#0B1120] border border-slate-200 dark:border-white/10 px-2 py-0.5 text-[11px] text-slate-600 dark:text-slate-300 focus:outline-none focus:border-cyan-400"
                        >
                          <option value="">Giọng chính ({resolved.character.voiceId})</option>
                          {GEMINI_VOICES.map((v) => (
                            <option key={v.id} value={v.id}>
                              Đổi: {v.id} ({v.suggestedGender})
                            </option>
                          ))}
                        </select>
                      ) : null}
                      {hasCustomSubtitleStyle ? (
                        <span
                          data-testid="segment-custom-style-badge"
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-500/18 border border-amber-500/45 text-[10px] font-extrabold text-amber-800 dark:text-amber-300 whitespace-nowrap"
                        >
                          <Palette className="w-3 h-3 shrink-0" aria-hidden="true" />
                          <span>Kiểu riêng</span>
                        </span>
                      ) : null}
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      {onEditSegmentSubtitle ? (
                        <button
                          type="button"
                          data-testid={`edit-segment-subtitle-${index + 1}`}
                          onClick={() => onEditSegmentSubtitle(line.id)}
                          title={`Tùy chỉnh phụ đề cứng riêng cho câu #${index + 1}`}
                          className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-bold border transition-colors whitespace-nowrap ${
                            isSubtitleSelectedThis || hasCustomSubtitleStyle
                              ? 'bg-amber-500/18 border-amber-500/50 text-amber-800 dark:text-amber-300 hover:bg-amber-500/30'
                              : 'bg-white dark:bg-[#0B1120] border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-300 hover:border-amber-400/60 hover:text-amber-700 dark:hover:text-amber-300'
                          }`}
                        >
                          <Subtitles className="w-3 h-3 shrink-0" aria-hidden="true" />
                          <span>Chỉnh riêng</span>
                        </button>
                      ) : null}

                      {hasCustomSubtitleStyle && onResetSegmentSubtitleStyle ? (
                        <button
                          type="button"
                          data-testid={`reset-segment-subtitle-${index + 1}`}
                          onClick={() => onResetSegmentSubtitleStyle(line.id)}
                          aria-label={`Đặt lại phụ đề câu ${index + 1} theo kiểu chung`}
                          title="Đặt lại câu này về đồng bộ kiểu chung"
                          className="p-1.5 rounded-lg bg-amber-500/12 hover:bg-amber-500/25 border border-amber-500/35 text-amber-700 dark:text-amber-300 transition-colors"
                        >
                          <RotateCcw className="w-3 h-3" aria-hidden="true" />
                        </button>
                      ) : null}

                      {onPreviewLine ? (
                      <button
                        type="button"
                        data-testid="preview-line-button"
                        onClick={() => onPreviewLine(line)}
                        disabled={
                          !hasKhmerContent ||
                          (previewingLineId !== null && !isPreviewingThis) ||
                          isCreationLocked
                        }
                        title={
                          isPlayingThis
                            ? 'Dừng nghe thử câu này'
                            : isCachedThis
                              ? 'Nghe thử ngay từ bộ nhớ đệm'
                              : 'Nghe thử câu thoại tiếng Khmer này'
                        }
                        className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-lg text-xs font-bold border transition-all whitespace-nowrap shrink-0 disabled:opacity-45 disabled:cursor-not-allowed ${
                          isPlayingThis
                            ? 'bg-cyan-500 text-slate-950 border-cyan-400 shadow-[0_0_12px_rgba(34,211,238,0.4)]'
                            : 'bg-white dark:bg-[#0B1120] border-slate-200 dark:border-cyan-400/35 text-cyan-700 dark:text-cyan-200 hover:bg-cyan-500 hover:text-slate-950 hover:border-cyan-400'
                        }`}
                      >
                        {isPreviewingThis ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                        ) : (
                          <Volume2 className="w-3.5 h-3.5" aria-hidden="true" />
                        )}
                        <span>
                          {isPreviewingThis
                            ? 'Đang tạo...'
                            : isPlayingThis
                              ? 'Đang phát'
                              : 'Nghe thử câu'}
                        </span>
                      </button>
                      ) : null}
                    </div>
                  </div>

                  {/* MIDDLE: Large Crisp Editable Khmer Text */}
                  <div>
                    <label htmlFor={`khmer-line-${line.id}`} className="sr-only">
                      Lời thoại tiếng Khmer câu {index + 1}
                    </label>
                    <textarea
                      id={`khmer-line-${line.id}`}
                      rows={2}
                      value={line.khmerText}
                      onChange={(e) =>
                        onUpdateLine(line.id, { khmerText: e.target.value })
                      }
                      placeholder="Nhập lời thoại tiếng Khmer..."
                      className="w-full rounded-xl bg-white dark:bg-[#0B1120]/90 border border-slate-200 dark:border-white/10 px-3.5 py-2.5 font-khmer text-[16px] font-semibold leading-relaxed text-slate-900 dark:text-white placeholder-slate-400 dark:placeholder-slate-500 focus:outline-none focus:border-cyan-400 transition-colors resize-y"
                    />
                  </div>

                  {/* VIETNAMESE SUBTITLE MEANING */}
                  <div className="flex items-start justify-between gap-2 px-0.5">
                    <p
                      data-testid="line-vietnamese-meaning"
                      className="text-xs sm:text-sm text-slate-600 dark:text-slate-300 leading-relaxed flex-1 min-w-0"
                    >
                      {line.vietnameseMeaning ? (
                        line.vietnameseMeaning
                      ) : (
                        <span className="italic text-slate-400 dark:text-slate-500">
                          Chưa có nghĩa tiếng Việt tham khảo
                        </span>
                      )}
                    </p>
                  </div>

                  {/* BOTTOM FOOTER ROW: Pacing Badge + Emotion & Order Controls */}
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-200/80 dark:border-white/10">
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                      {slotDurationSec !== null ? (
                        <span
                          data-testid="line-slot-duration"
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md font-mono font-semibold border ${
                            isTooLongForSlot
                              ? 'bg-amber-500/15 border-amber-500/40 text-amber-700 dark:text-amber-300'
                              : 'bg-emerald-500/12 border-emerald-500/30 text-emerald-700 dark:text-emerald-300'
                          }`}
                        >
                          {isTooLongForSlot ? (
                            <AlertTriangle className="w-3 h-3 shrink-0" aria-hidden="true" />
                          ) : (
                            <CheckCircle2 className="w-3 h-3 shrink-0" aria-hidden="true" />
                          )}
                          <span>
                            {slotDurationSec.toFixed(1)}s • Tốc độ {speedLabel}{' '}
                            {isTooLongForSlot ? '(Nên rút ngắn)' : '(Chuẩn)'}
                          </span>
                        </span>
                      ) : (
                        <span
                          data-testid="line-read-duration"
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md font-mono font-semibold bg-slate-100 dark:bg-[#0B1120] border border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-300"
                        >
                          <Sparkles className="w-3 h-3 text-cyan-500" aria-hidden="true" />
                          <span>
                            Ước tính {displayReadSec.toFixed(1)}s • {formatTimecode(displayReadSec)}
                          </span>
                        </span>
                      )}

                      {slotDurationSec !== null ? (
                        <span
                          data-testid="line-read-duration"
                          className="text-[10px] font-mono text-slate-400 dark:text-slate-500"
                        >
                          Đọc ~{displayReadSec.toFixed(1)}s
                        </span>
                      ) : null}
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      <select
                        aria-label={`Cảm xúc câu ${index + 1}`}
                        value={line.emotion}
                        onChange={(e) =>
                          onUpdateLine(line.id, {
                            emotion: e.target.value as LineEmotion,
                          })
                        }
                        className="rounded-lg bg-white dark:bg-[#0B1120] border border-slate-200 dark:border-white/10 px-2 py-1 text-[11px] font-medium text-slate-700 dark:text-slate-300 focus:outline-none focus:border-cyan-400"
                      >
                        {LINE_EMOTIONS.map((emo) => (
                          <option key={emo} value={emo}>
                            {emo}
                          </option>
                        ))}
                      </select>

                      <button
                        type="button"
                        onClick={() => onMoveLine(index, 'up')}
                        disabled={index === 0}
                        aria-label={`Đưa câu ${index + 1} lên`}
                        title="Đưa lên trên"
                        className="p-1.5 rounded-lg text-slate-400 hover:text-slate-800 dark:hover:text-white hover:bg-slate-200/70 dark:hover:bg-white/10 disabled:opacity-30 transition-colors"
                      >
                        <ArrowUp className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        onClick={() => onMoveLine(index, 'down')}
                        disabled={index === lines.length - 1}
                        aria-label={`Đưa câu ${index + 1} xuống`}
                        title="Đưa xuống dưới"
                        className="p-1.5 rounded-lg text-slate-400 hover:text-slate-800 dark:hover:text-white hover:bg-slate-200/70 dark:hover:bg-white/10 disabled:opacity-30 transition-colors"
                      >
                        <ArrowDown className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        onClick={() => onDeleteLine(line.id)}
                        aria-label={`Xóa câu ${index + 1}`}
                        title="Xóa câu thoại này"
                        className="p-1.5 rounded-lg text-slate-400 hover:text-red-500 hover:bg-red-500/10 transition-colors"
                      >
                        <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
});
DialogueTimelineSection.displayName = 'DialogueTimelineSection';
