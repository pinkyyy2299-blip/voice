import React, { useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Code2,
  Cpu,
  FileAudio,
  FileText,
  Film,
  Info,
  Languages,
  Loader2,
  RefreshCw,
  RotateCcw,
  ScanSearch,
  Sparkles,
  Trash2,
  Upload,
  User,
  Users,
  Zap,
} from 'lucide-react';
import type {
  AiSpeakerDetectionBadge,
  ScriptContextId,
  Step1InputTab,
  VoiceMode,
} from '../types';
import { SAMPLE_IDEAS, SCRIPT_CONTEXTS } from '../data/presets';
import type { AnalysisModelOption } from '../utils/modelSelector';
import {
  formatFileSize,
  isVideoMedia,
  MEDIA_ACCEPT_ATTRIBUTE,
  MEDIA_EXTRACT_THRESHOLD_BYTES,
} from '../audio/mediaExtractor';
import { formatTimecode } from '../utils/scriptHelpers';
import { formatAiDetectionBadgeLabel } from '../utils/speakerDetection';

interface ScriptTranslatorSectionProps {
  voiceMode: VoiceMode;
  onChangeVoiceMode: (mode: VoiceMode) => void;
  activeTab: Step1InputTab;
  onChangeTab: (tab: Step1InputTab) => void;
  vietnameseInput: string;
  onVietnameseInputChange: (value: string) => void;
  selectedContext: ScriptContextId;
  onSelectContext: (context: ScriptContextId) => void;
  onTranslate: () => void;
  isTranslating: boolean;
  validationError: string | null;
  scriptTitle: string;
  contextSummary: string;
  isCollapsed: boolean;
  onToggleCollapse: () => void;
  // Shared Analysis / Translation Model Selection
  analysisModel: string;
  onChangeAnalysisModel: (model: string) => void;
  lastUsedAnalysisModel: string;
  availableAnalysisModels: AnalysisModelOption[];
  isLoadingModels: boolean;
  onRefreshModels: () => void;
  // AI Auto Speaker Detection State
  aiSpeakerBadge: AiSpeakerDetectionBadge | null;
  isDetectingSpeakers: boolean;
  onRescanSpeakers: () => void;
  // Media Drag & Drop Tab props
  mediaFile: File | null;
  mediaPreviewUrl: string | null;
  mediaDurationSec: number | null;
  onMediaDurationDetected: (durationSec: number) => void;
  mediaError: string | null;
  mediaRawError: string | null;
  isAnalyzingMedia: boolean;
  mediaStepIndex: 1 | 2 | 3 | null;
  mediaStepLabel: string;
  autoAnalyzeOnDrop: boolean;
  onToggleAutoAnalyzeOnDrop: (enabled: boolean) => void;
  autoPilotEnabled?: boolean;
  onToggleAutoPilot?: (enabled: boolean) => void;
  onRunAutoPilot?: () => void;
  isRunningAutoPilot?: boolean;
  onSelectMediaFile: (file: File) => void;
  onClearMediaFile: () => void;
  onAnalyzeMedia: () => void;
  onRetryMediaAction?: () => void;
  // Commercial Plan Gating
  isCreationLocked?: boolean;
  maxVideoDurationSec?: number | null;
  onOpenUpgradeModal?: () => void;
}

const MODE_CARDS: Array<{
  id: VoiceMode;
  title: string;
  subtitle: string;
  desc: string;
  Icon: React.ComponentType<{ className?: string; 'aria-hidden'?: boolean }>;
}> = [
  {
    id: 'single',
    title: '1 Người nói',
    subtitle: 'Đơn thoại · Kể chuyện · Review',
    desc: 'Một giọng đọc xuyên suốt (1 lượt API), hỗ trợ đổi sắc thái hoặc giọng riêng từng đoạn.',
    Icon: User,
  },
  {
    id: 'dual',
    title: '2 Người nói',
    subtitle: 'Hội thoại · Đối đáp',
    desc: 'Hai nhân vật tương tác tự nhiên chuẩn vai vế Campuchia (gộp 1 lượt Multi-Speaker).',
    Icon: Users,
  },
];

const MEDIA_PROGRESS_STEPS: Array<{ step: 1 | 2 | 3; shortLabel: string }> = [
  { step: 1, shortLabel: '1/3 Tách âm thanh' },
  { step: 2, shortLabel: '2/3 AI nghe & dịch Khmer' },
  { step: 3, shortLabel: '3/3 Điền thẻ thoại' },
];

export const ScriptTranslatorSection: React.FC<ScriptTranslatorSectionProps> = ({
  voiceMode,
  onChangeVoiceMode,
  activeTab,
  onChangeTab,
  vietnameseInput,
  onVietnameseInputChange,
  selectedContext,
  onSelectContext,
  onTranslate,
  isTranslating,
  validationError,
  scriptTitle,
  contextSummary,
  isCollapsed,
  onToggleCollapse,
  analysisModel,
  onChangeAnalysisModel,
  lastUsedAnalysisModel,
  availableAnalysisModels,
  isLoadingModels,
  onRefreshModels,
  aiSpeakerBadge,
  isDetectingSpeakers,
  onRescanSpeakers,
  mediaFile,
  mediaPreviewUrl,
  mediaDurationSec,
  onMediaDurationDetected,
  mediaError,
  mediaRawError,
  isAnalyzingMedia,
  mediaStepIndex,
  mediaStepLabel,
  autoAnalyzeOnDrop,
  onToggleAutoAnalyzeOnDrop,
  autoPilotEnabled = false,
  onToggleAutoPilot,
  onRunAutoPilot,
  isRunningAutoPilot = false,
  onSelectMediaFile,
  onClearMediaFile,
  onAnalyzeMedia,
  onRetryMediaAction,
  isCreationLocked = false,
  maxVideoDurationSec = null,
  onOpenUpgradeModal,
}) => {
  const [isDragging, setIsDragging] = useState(false);
  const [showMediaRawError, setShowMediaRawError] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const lastFilePickerOpenRef = useRef<number>(0);

  const openMediaFilePicker = (e?: React.SyntheticEvent) => {
    if (e) {
      e.preventDefault();
      e.stopPropagation();
    }
    if (isAnalyzingMedia) return;
    const now = Date.now();
    if (now - lastFilePickerOpenRef.current < 450) return;
    lastFilePickerOpenRef.current = now;
    fileInputRef.current?.click();
  };

  useEffect(() => {
    setShowMediaRawError(false);
  }, [mediaError, mediaRawError]);

  const activeContext =
    SCRIPT_CONTEXTS.find((c) => c.id === selectedContext) ?? SCRIPT_CONTEXTS[0];
  const modeSamples = SAMPLE_IDEAS.filter((preset) => preset.voiceMode === voiceMode);
  const isBusy = isTranslating || isAnalyzingMedia;
  const effectiveModelLabel =
    analysisModel === 'auto' ? lastUsedAnalysisModel : analysisModel;

  const isSelectedVideo = mediaFile
    ? isVideoMedia(mediaFile.name, mediaFile.type)
    : false;
  const willAutoExtract = Boolean(
    mediaFile && mediaFile.size > MEDIA_EXTRACT_THRESHOLD_BYTES
  );

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (!isDragging) setIsDragging(true);
  };

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setIsDragging(false);
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    if (isAnalyzingMedia) return;
    const dropped = e.dataTransfer.files?.[0];
    if (dropped) {
      onSelectMediaFile(dropped);
    }
  };

  return (
    <section
      id="step-1-script"
      aria-labelledby="heading-step-1"
      className="rounded-2xl bg-white dark:bg-slate-900/90 border border-slate-200 dark:border-white/10 shadow-sm dark:shadow-none overflow-hidden transition-colors"
    >
      {/* Step 1 Header with Collapse Control */}
      <div className="px-5 py-4 flex items-center justify-between gap-3 border-b border-slate-100 dark:border-white/5">
        <div className="flex items-center gap-3 min-w-0">
          <span className="w-7 h-7 rounded-lg bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border border-cyan-500/30 flex items-center justify-center text-xs font-bold shrink-0">
            1
          </span>
          <div className="min-w-0">
            <h2
              id="heading-step-1"
              className="text-sm sm:text-base font-bold text-slate-900 dark:text-slate-100 truncate"
            >
              Bước 1: Chế độ &amp; Tạo kịch bản Khmer
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
              {isCollapsed
                ? `${voiceMode === 'single' ? '1 Người nói' : '2 Người nói'} · ${activeContext.label}${scriptTitle ? ` · ${scriptTitle}` : ''}`
                : 'Nhập văn bản tiếng Việt hoặc kéo thả Video/Âm thanh để AI tự tách thoại & dịch khẩu ngữ Khmer'}
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={onToggleCollapse}
          aria-expanded={!isCollapsed}
          aria-controls="step-1-collapsible-body"
          title={isCollapsed ? 'Mở rộng khung nhập dịch' : 'Thu gọn khung nhập dịch'}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-white/10 bg-slate-50 dark:bg-slate-800/70 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-medium text-slate-700 dark:text-slate-200 transition-colors whitespace-nowrap shrink-0"
        >
          {isCollapsed ? (
            <>
              Mở rộng
              <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
            </>
          ) : (
            <>
              Thu gọn
              <ChevronUp className="w-3.5 h-3.5" aria-hidden="true" />
            </>
          )}
        </button>
      </div>

      {/* Collapsible Body */}
      {!isCollapsed ? (
        <div id="step-1-collapsible-body" className="p-5 space-y-5">
          {/* Voice Mode 2 Large Radio Cards */}
          <div
            role="radiogroup"
            aria-label="Chọn chế độ giọng đọc"
            className="grid grid-cols-1 sm:grid-cols-2 gap-3"
          >
            {MODE_CARDS.map((card) => {
              const active = voiceMode === card.id;
              const Icon = card.Icon;
              const activeBorder =
                card.id === 'single'
                  ? 'border-cyan-500 bg-cyan-50/70 dark:bg-cyan-500/10 ring-1 ring-cyan-500/30'
                  : 'border-amber-500 bg-amber-50/70 dark:bg-amber-500/10 ring-1 ring-amber-500/30';
              const iconBox =
                card.id === 'single'
                  ? active
                    ? 'bg-cyan-500 text-white dark:text-slate-950 border-cyan-400'
                    : 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 border-slate-200 dark:border-white/10'
                  : active
                    ? 'bg-amber-500 text-white dark:text-slate-950 border-amber-400'
                    : 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 border-slate-200 dark:border-white/10';

              const showAiBadge = Boolean(
                active && aiSpeakerBadge && aiSpeakerBadge.voiceMode === card.id
              );
              const badgeTooltip = showAiBadge && aiSpeakerBadge
                ? `${aiSpeakerBadge.reason}${
                    aiSpeakerBadge.speakerCount > 2
                      ? ` (Phát hiện ${aiSpeakerBadge.speakerCount} người nói, tự gom về 2 vai chính.)`
                      : ''
                  } Bấm thẻ còn lại để đổi thủ công.`
                : undefined;

              return (
                <button
                  key={card.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  data-testid={`voice-mode-${card.id}`}
                  onClick={() => onChangeVoiceMode(card.id)}
                  className={`rounded-xl p-3.5 text-left border transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 ${
                    active
                      ? activeBorder
                      : 'bg-slate-50/70 dark:bg-slate-800/50 border-slate-200 dark:border-white/10 hover:border-slate-300 dark:hover:border-white/20'
                  }`}
                >
                  <div className="flex items-start gap-3">
                    <div
                      className={`w-9 h-9 rounded-lg border flex items-center justify-center shrink-0 transition-colors ${iconBox}`}
                    >
                      <Icon className="w-4 h-4" aria-hidden={true} />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <div className="text-sm font-bold text-slate-900 dark:text-slate-100">
                          {card.title}
                        </div>
                      </div>
                      <div
                        className={`text-xs font-medium mt-0.5 ${
                          active
                            ? card.id === 'single'
                              ? 'text-cyan-700 dark:text-cyan-300'
                              : 'text-amber-700 dark:text-amber-300'
                            : 'text-slate-500 dark:text-slate-400'
                        }`}
                      >
                        {card.subtitle}
                      </div>
                      {showAiBadge && aiSpeakerBadge ? (
                        <div className="mt-2 relative group/aibadge">
                          <span
                            data-testid="ai-speaker-detection-badge"
                            title={badgeTooltip}
                            className="inline-flex items-center gap-1.5 max-w-full px-2 py-1 rounded-lg bg-emerald-500/15 dark:bg-emerald-500/15 border border-emerald-500/40 text-[11px] font-semibold text-emerald-800 dark:text-emerald-300 leading-snug"
                          >
                            <Sparkles
                              className="w-3 h-3 shrink-0 text-emerald-600 dark:text-emerald-400"
                              aria-hidden="true"
                            />
                            <span className="truncate">
                              {formatAiDetectionBadgeLabel(aiSpeakerBadge)}
                            </span>
                            <Info
                              className="w-3 h-3 shrink-0 opacity-75"
                              aria-hidden="true"
                            />
                          </span>
                          {/* Clean inline hover explanation popover */}
                          <div
                            role="tooltip"
                            className="pointer-events-none opacity-0 group-hover/aibadge:opacity-100 transition-opacity mt-1 text-[11px] leading-relaxed text-emerald-900 dark:text-emerald-100 bg-emerald-50 dark:bg-slate-900 border border-emerald-500/35 rounded-lg px-2.5 py-1.5 shadow-sm hidden group-hover/aibadge:block"
                          >
                            <span className="font-semibold">Lý do AI nhận diện:</span>{' '}
                            {aiSpeakerBadge.reason}
                          </div>
                        </div>
                      ) : null}
                      <p className="text-xs text-slate-600 dark:text-slate-400 mt-1.5 leading-relaxed">
                        {card.desc}
                      </p>
                    </div>
                  </div>
                </button>
              );
            })}
          </div>

          {/* Input Source Switcher: Tab 1 (Text) vs Tab 2 (Video / Audio Drag & Drop) */}
          <div
            role="tablist"
            aria-label="Nguồn đầu vào kịch bản"
            className="grid grid-cols-2 p-1 rounded-xl bg-slate-100 dark:bg-slate-800/80 border border-slate-200 dark:border-white/10 gap-1"
          >
            <button
              type="button"
              role="tab"
              id="tab-input-text"
              aria-selected={activeTab === 'text'}
              aria-controls="panel-input-text"
              onClick={() => onChangeTab('text')}
              className={`inline-flex items-center justify-center gap-2 px-3 py-2 rounded-lg text-xs font-semibold transition-all whitespace-nowrap ${
                activeTab === 'text'
                  ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-50 shadow-xs border border-slate-200/80 dark:border-white/10'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              <FileText className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>Nhập văn bản</span>
            </button>

            <button
              type="button"
              role="tab"
              id="tab-input-media"
              aria-selected={activeTab === 'media'}
              aria-controls="panel-input-media"
              onClick={() => onChangeTab('media')}
              className={`inline-flex items-center justify-center gap-2 px-3 py-2 rounded-lg text-xs font-semibold transition-all whitespace-nowrap ${
                activeTab === 'media'
                  ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-50 shadow-xs border border-slate-200/80 dark:border-white/10'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              <Film className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>Kéo thả Video / Âm thanh</span>
            </button>
          </div>

          {/* Shared Context Chips */}
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                Bối cảnh / Phong cách dịch Khmer
              </span>
              <span className="text-xs text-slate-500 dark:text-slate-400 font-khmer leading-relaxed">
                Xưng hô: {activeContext.pronounHint}
              </span>
            </div>
            <div
              role="radiogroup"
              aria-label="Chọn bối cảnh hội thoại"
              className="flex flex-wrap gap-1.5"
            >
              {SCRIPT_CONTEXTS.map((ctx) => {
                const active = ctx.id === selectedContext;
                return (
                  <button
                    key={ctx.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => onSelectContext(ctx.id)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors border whitespace-nowrap ${
                      active
                        ? 'bg-slate-900 text-white border-slate-900 dark:bg-amber-500/15 dark:text-amber-200 dark:border-amber-500/60'
                        : 'bg-slate-50 dark:bg-slate-800/60 border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white hover:border-slate-300 dark:hover:border-white/20'
                    }`}
                  >
                    {ctx.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Shared Analysis / Translation Model Picker Bar (Unified for Tab 1 & Tab 2 + Live Discovery) */}
          <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl bg-slate-50/90 dark:bg-slate-950/70 border border-slate-200 dark:border-white/10 px-3 py-2">
            <div className="flex flex-wrap items-center gap-2 min-w-0">
              <Cpu
                className="w-3.5 h-3.5 text-cyan-600 dark:text-amber-400 shrink-0"
                aria-hidden="true"
              />
              <label
                htmlFor="analysis-model-select"
                className="text-xs font-semibold text-slate-700 dark:text-slate-300 whitespace-nowrap"
              >
                Model dịch &amp; nghe video:
              </label>
              <span
                data-testid="active-analysis-model-label"
                className="inline-flex items-center text-[11px] font-mono text-cyan-700 dark:text-amber-300 bg-cyan-500/10 dark:bg-amber-500/10 border border-cyan-500/25 dark:border-amber-500/25 rounded-md px-1.5 py-0.5 truncate max-w-[230px]"
                title={`Model đang dùng: ${effectiveModelLabel}`}
              >
                Model đang dùng: {effectiveModelLabel}
              </span>
            </div>

            <div className="flex items-center gap-1.5 ml-auto">
              <select
                id="analysis-model-select"
                data-testid="analysis-model-select"
                value={analysisModel}
                onChange={(e) => onChangeAnalysisModel(e.target.value)}
                disabled={isBusy}
                aria-label="Chọn Model Gemini phân tích video và dịch kịch bản"
                className="rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-white/10 pl-2.5 pr-6 py-1 text-xs font-mono text-slate-800 dark:text-slate-200 focus:outline-none focus:border-cyan-500 dark:focus:border-amber-500/80 disabled:opacity-60 max-w-[240px]"
              >
                {availableAnalysisModels.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))}
              </select>

              <button
                type="button"
                onClick={onRefreshModels}
                disabled={isLoadingModels || isBusy}
                data-testid="refresh-models-button"
                title="Xóa cache cũ và dò lại danh sách Model Gemini sống của API Key đang dùng"
                aria-label="Làm mới danh sách Model Gemini khả dụng"
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-white/10 text-[11px] font-semibold text-slate-700 dark:text-slate-200 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${isLoadingModels ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
                <span>Làm mới Model</span>
              </button>
            </div>
          </div>

          {/* TAB 1: VIETNAMESE TEXT INPUT */}
          {activeTab === 'text' ? (
            <div
              id="panel-input-text"
              role="tabpanel"
              aria-labelledby="tab-input-text"
              className="space-y-4"
            >
              {/* Quick Sample Ideas */}
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs">
                <span className="text-slate-500 dark:text-slate-400 font-medium">
                  {voiceMode === 'single' ? 'Mẫu độc thoại:' : 'Mẫu hội thoại 2 vai:'}
                </span>
                {modeSamples.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => {
                      onSelectContext(preset.context);
                      onVietnameseInputChange(preset.vietnameseScript);
                    }}
                    className="text-cyan-700 dark:text-cyan-300 hover:text-cyan-600 dark:hover:text-cyan-200 underline underline-offset-4 decoration-cyan-500/40 transition-colors whitespace-nowrap"
                  >
                    {preset.title}
                  </button>
                ))}
              </div>

              {/* Vietnamese Script Input */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="vietnamese-script-input"
                    className="text-xs font-semibold text-slate-700 dark:text-slate-300"
                  >
                    {voiceMode === 'single'
                      ? 'Ý tưởng hoặc bài nói tiếng Việt (1 người nói)'
                      : 'Ý tưởng hoặc hội thoại tiếng Việt (2 người nói)'}
                  </label>
                  <span className="text-[11px] font-mono tabular-nums text-slate-400 dark:text-slate-500">
                    {vietnameseInput.trim().length} ký tự
                  </span>
                </div>
                <textarea
                  id="vietnamese-script-input"
                  rows={3}
                  value={vietnameseInput}
                  onChange={(e) => onVietnameseInputChange(e.target.value)}
                  placeholder={
                    voiceMode === 'single'
                      ? 'Nhập ý tưởng kể chuyện, review hoặc lời dẫn tiếng Việt để chuyển thể thành độc thoại tiếng Khmer bản xứ...'
                      : 'Nhập ý tưởng hoặc các câu đối đáp 2 người bằng tiếng Việt để chuyển thể sang tiếng Khmer khẩu ngữ...'
                  }
                  className="w-full rounded-xl bg-slate-50 dark:bg-slate-950/80 border border-slate-200 dark:border-white/10 px-3.5 py-2.5 text-sm text-slate-900 dark:text-slate-100 placeholder-slate-400 dark:placeholder-slate-500 focus:outline-none focus:border-cyan-500 dark:focus:border-amber-500/80 transition-colors resize-y"
                />
                {validationError ? (
                  <p role="alert" className="text-xs text-red-500 dark:text-red-400 pt-0.5">
                    {validationError}
                  </p>
                ) : null}
              </div>

              {/* Action Row */}
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pt-1">
                <p className="text-xs text-slate-500 dark:text-slate-400 flex-1 min-w-0 leading-relaxed">
                  {contextSummary ? (
                    <>
                      Ghi chú chuyển thể:{' '}
                      <span className="font-khmer text-slate-700 dark:text-slate-200">
                        {contextSummary}
                      </span>
                    </>
                  ) : (
                    <>
                      Tự động thêm từ đệm khẩu ngữ{' '}
                      <span className="font-khmer text-slate-700 dark:text-slate-200">
                        ណា, ហ្នឹង, ទៅ, ម៉េចដែរ
                      </span>
                    </>
                  )}
                </p>
                <button
                  type="button"
                  data-testid="translate-script-button"
                  onClick={onTranslate}
                  disabled={isBusy || isCreationLocked}
                  className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-gradient-to-r from-cyan-600 to-sky-600 hover:from-cyan-500 hover:to-sky-500 dark:from-amber-500 dark:to-orange-500 dark:hover:from-amber-400 dark:hover:to-orange-400 disabled:opacity-60 disabled:cursor-not-allowed text-white dark:text-slate-950 font-bold text-xs sm:text-sm shadow-sm transition-all whitespace-nowrap shrink-0"
                >
                  {isTranslating ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                      Đang dịch khẩu ngữ...
                    </>
                  ) : (
                    <>
                      <Languages className="w-4 h-4" aria-hidden="true" />
                      {isCreationLocked ? 'Gói đã hết hạn — Cần gia hạn' : 'Dịch & Chuyển thể tiếng Khmer'}
                    </>
                  )}
                </button>
              </div>
            </div>
          ) : (
            /* TAB 2: DRAG & DROP VIDEO / AUDIO AUTO-TRANSCRIBE & KHMER TRANSLATE */
            <div
              id="panel-input-media"
              role="tabpanel"
              aria-labelledby="tab-input-media"
              className="space-y-4"
            >
              <input
                ref={fileInputRef}
                type="file"
                accept={MEDIA_ACCEPT_ATTRIBUTE}
                aria-label="Chọn file Video hoặc Âm thanh từ máy"
                data-testid="media-file-input"
                className="hidden"
                onClick={(e) => e.stopPropagation()}
                onChange={(e) => {
                  const inputEl = e.currentTarget;
                  const chosen = inputEl.files?.[0] ?? null;
                  // Release focus & reset value immediately so native OS dialog (Windows Explorer) closes cleanly without freezing or re-opening
                  inputEl.blur();
                  inputEl.value = '';
                  lastFilePickerOpenRef.current = Date.now();
                  if (typeof window !== 'undefined') {
                    window.focus();
                  }
                  if (!chosen) return;
                  const scheduleFrame =
                    typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
                      ? window.requestAnimationFrame.bind(window)
                      : (cb: FrameRequestCallback) => window.setTimeout(cb, 0);
                  scheduleFrame(() => {
                    window.setTimeout(() => {
                      onSelectMediaFile(chosen);
                    }, 60);
                  });
                }}
              />

              {/* 1-Click Auto-Pilot Switch (Dịch -> Tạo giọng -> Mix -> Xuất file) */}
              {onToggleAutoPilot ? (
                <div
                  className={`flex items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 transition-colors ${
                    autoPilotEnabled
                      ? 'bg-gradient-to-r from-cyan-500/12 via-sky-500/8 to-amber-500/12 border-cyan-500/45 dark:border-amber-500/45'
                      : 'bg-slate-50/90 dark:bg-slate-950/60 border-slate-200 dark:border-white/10'
                  }`}
                >
                  <div className="flex items-start gap-2.5 min-w-0">
                    <span
                      className={`mt-0.5 w-6 h-6 rounded-lg flex items-center justify-center shrink-0 ${
                        autoPilotEnabled
                          ? 'bg-cyan-600 dark:bg-amber-500 text-white dark:text-slate-950'
                          : 'bg-slate-200/80 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                      }`}
                    >
                      <Zap className="w-3.5 h-3.5" aria-hidden="true" />
                    </span>
                    <div className="min-w-0">
                      <label
                        htmlFor="auto-pilot-pipeline-toggle"
                        className="text-xs font-bold text-slate-900 dark:text-slate-100 cursor-pointer block"
                      >
                        Chạy trọn gói tự động (Dịch → Tạo giọng → Mix → Xuất file)
                      </label>
                      <p className="text-[11px] text-slate-600 dark:text-slate-400 leading-snug">
                        {autoPilotEnabled
                          ? 'Đang bật Auto-Pilot: chỉ cần kéo thả video vào là hệ thống tự chạy liên hoàn 4 bước và tự lưu thành phẩm.'
                          : 'Bật để xử lý 1 chạm từ lúc thả video đến khi xuất xong MP4/WAV tự động.'}
                      </p>
                    </div>
                  </div>
                  <button
                    id="auto-pilot-pipeline-toggle"
                    type="button"
                    role="switch"
                    aria-checked={autoPilotEnabled}
                    data-testid="auto-pilot-toggle"
                    onClick={() => onToggleAutoPilot(!autoPilotEnabled)}
                    className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 ${
                      autoPilotEnabled
                        ? 'bg-cyan-600 dark:bg-amber-500 border-cyan-600 dark:border-amber-500'
                        : 'bg-slate-300 dark:bg-slate-700 border-slate-300 dark:border-slate-600'
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className={`pointer-events-none inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform ${
                        autoPilotEnabled ? 'translate-x-4' : 'translate-x-0.5'
                      }`}
                    />
                  </button>
                </div>
              ) : null}

              {/* Auto-Analyze On Drop / File Select Toggle */}
              <div className="flex items-center justify-between gap-3 rounded-xl bg-slate-50/90 dark:bg-slate-950/60 border border-slate-200 dark:border-white/10 px-3.5 py-2">
                <div className="min-w-0">
                  <label
                    htmlFor="auto-analyze-media-toggle"
                    className="text-xs font-semibold text-slate-800 dark:text-slate-200 cursor-pointer block"
                  >
                    Tự động nghe &amp; dịch ngay khi thả file
                  </label>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-snug">
                    {autoPilotEnabled
                      ? 'Auto-Pilot đang bật: thả file sẽ tự động chạy trọn gói cả 4 bước.'
                      : autoAnalyzeOnDrop
                        ? 'Đang bật: tách nhanh âm thanh Mono 16kHz & dịch khẩu ngữ Khmer ngay khi thả file.'
                        : 'Đang tắt: tự quét nhanh 1 hay 2 người nói ngay khi tải file, chờ bạn bấm nút mới dịch thoại.'}
                  </p>
                </div>
                <button
                  id="auto-analyze-media-toggle"
                  type="button"
                  role="switch"
                  aria-checked={autoAnalyzeOnDrop || autoPilotEnabled}
                  data-testid="auto-analyze-toggle"
                  onClick={() => onToggleAutoAnalyzeOnDrop(!autoAnalyzeOnDrop)}
                  className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 ${
                    autoAnalyzeOnDrop || autoPilotEnabled
                      ? 'bg-cyan-600 dark:bg-amber-500 border-cyan-600 dark:border-amber-500'
                      : 'bg-slate-300 dark:bg-slate-700 border-slate-300 dark:border-slate-600'
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className={`pointer-events-none inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform ${
                      autoAnalyzeOnDrop || autoPilotEnabled ? 'translate-x-4' : 'translate-x-0.5'
                    }`}
                  />
                </button>
              </div>

              {/* Free Trial 60s Video Limit Info Strip */}
              {maxVideoDurationSec !== null && !isCreationLocked ? (
                <div
                  data-testid="free-trial-video-limit-note"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-amber-50/90 dark:bg-amber-500/10 border border-amber-300/80 dark:border-amber-500/35 px-3 py-2 text-[11px] text-amber-900 dark:text-amber-200"
                >
                  <span>
                    Gói Dùng thử hỗ trợ phân tích Video / Âm thanh tối đa{' '}
                    <strong className="font-mono tabular-nums">{maxVideoDurationSec} giây</strong>.
                  </span>
                  {onOpenUpgradeModal ? (
                    <button
                      type="button"
                      onClick={onOpenUpgradeModal}
                      className="font-bold underline underline-offset-2 text-amber-800 dark:text-amber-300 hover:text-amber-950 dark:hover:text-amber-100 whitespace-nowrap"
                    >
                      Nâng cấp Pro không giới hạn
                    </button>
                  ) : null}
                </div>
              ) : null}

              {!mediaFile ? (
                /* Interactive Drag & Drop Dropzone */
                <div
                  role="button"
                  tabIndex={0}
                  data-testid="media-dropzone"
                  onDragOver={handleDragOver}
                  onDragEnter={handleDragOver}
                  onDragLeave={handleDragLeave}
                  onDrop={handleDrop}
                  onClick={(e) => openMediaFilePicker(e)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      openMediaFilePicker(e);
                    }
                  }}
                  className={`rounded-2xl border-2 border-dashed p-6 sm:p-7 text-center cursor-pointer transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 ${
                    isDragging
                      ? 'border-cyan-500 dark:border-amber-400 bg-cyan-500/10 dark:bg-amber-500/10 scale-[1.005]'
                      : 'border-slate-300 dark:border-white/15 bg-slate-50/70 dark:bg-slate-950/60 hover:border-cyan-500/70 dark:hover:border-amber-500/60 hover:bg-slate-100/70 dark:hover:bg-slate-900/80'
                  }`}
                >
                  <div className="w-12 h-12 rounded-2xl bg-cyan-500/15 dark:bg-amber-500/15 border border-cyan-500/30 dark:border-amber-500/30 text-cyan-600 dark:text-amber-400 flex items-center justify-center mx-auto mb-3">
                    <Upload className="w-5 h-5" aria-hidden="true" />
                  </div>
                  <p className="text-sm font-bold text-slate-900 dark:text-slate-100">
                    {isDragging
                      ? 'Thả file Video hoặc Âm thanh vào đây ngay'
                      : 'Kéo thả file Video / Âm thanh vào đây hoặc bấm để chọn từ máy'}
                  </p>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-1.5 max-w-md mx-auto leading-relaxed">
                    AI tự nghe mọi ngôn ngữ gốc (Việt, Trung, Anh, Thái...), tự phân biệt 1 hoặc 2 người nói, dịch khẩu ngữ Khmer và điền sẵn vào từng thẻ thoại có mốc thời gian.
                  </p>
                  <div className="flex flex-wrap items-center justify-center gap-1.5 mt-3 text-[11px] font-mono text-slate-500 dark:text-slate-400">
                    <span className="px-2 py-0.5 rounded-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-white/10">
                      Video: .mp4 .mov .webm .mkv
                    </span>
                    <span className="px-2 py-0.5 rounded-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-white/10">
                      Âm thanh: .mp3 .wav .m4a .ogg
                    </span>
                  </div>
                </div>
              ) : (
                /* Selected Media Preview Card */
                <div
                  data-testid="media-preview-card"
                  className="rounded-2xl bg-slate-50 dark:bg-slate-950/70 border border-slate-200 dark:border-white/10 p-4 space-y-3.5"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-3 min-w-0 flex-1">
                      <div className="w-10 h-10 rounded-xl bg-cyan-500/15 dark:bg-amber-500/15 border border-cyan-500/30 dark:border-amber-500/30 text-cyan-700 dark:text-amber-300 flex items-center justify-center shrink-0">
                        {isSelectedVideo ? (
                          <Film className="w-5 h-5" aria-hidden="true" />
                        ) : (
                          <FileAudio className="w-5 h-5" aria-hidden="true" />
                        )}
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="text-xs sm:text-sm font-bold text-slate-900 dark:text-slate-100 truncate">
                          {mediaFile.name}
                        </p>
                        <div className="flex flex-wrap items-center gap-2 mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                          <span className="font-mono tabular-nums font-medium">
                            {formatFileSize(mediaFile.size)}
                          </span>
                          <span>·</span>
                          <span>{isSelectedVideo ? 'File Video' : 'File Âm thanh'}</span>
                          {mediaDurationSec && mediaDurationSec > 0 ? (
                            <>
                              <span>·</span>
                              <span
                                data-testid="media-duration-badge"
                                className="font-mono tabular-nums font-semibold text-emerald-700 dark:text-emerald-300"
                              >
                                Thời lượng: {formatTimecode(mediaDurationSec)}
                              </span>
                            </>
                          ) : null}
                          {isSelectedVideo ? (
                            <>
                              <span>·</span>
                              <span className="text-cyan-700 dark:text-amber-300 font-medium">
                                Audio-First: Tách siêu nhẹ Mono 16kHz (~1.9 MB/phút)
                              </span>
                            </>
                          ) : willAutoExtract ? (
                            <>
                              <span>·</span>
                              <span className="text-cyan-700 dark:text-amber-300 font-medium">
                                &gt;10 MB: Tự nén âm thanh nhẹ (Mono 16kHz) trước khi gửi
                              </span>
                            </>
                          ) : (
                            <>
                              <span>·</span>
                              <span className="text-emerald-700 dark:text-emerald-300 font-medium">
                                File âm thanh nhẹ: Gửi trực tiếp
                              </span>
                            </>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-end gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={onRescanSpeakers}
                        disabled={isAnalyzingMedia || isDetectingSpeakers || isCreationLocked}
                        data-testid="rescan-speakers-button"
                        title="Chạy lại lệnh quét nhanh để nhận diện chính xác 1 người nói hay 2 người nói"
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-emerald-500/10 hover:bg-emerald-500/20 border border-emerald-500/30 text-emerald-700 dark:text-emerald-300 text-[11px] font-semibold disabled:opacity-50 transition-colors whitespace-nowrap"
                      >
                        {isDetectingSpeakers ? (
                          <>
                            <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                            Đang quét...
                          </>
                        ) : (
                          <>
                            <ScanSearch className="w-3.5 h-3.5" aria-hidden="true" />
                            Quét lại số người nói
                          </>
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={(e) => openMediaFilePicker(e)}
                        disabled={isAnalyzingMedia}
                        className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-white/10 text-[11px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 transition-colors whitespace-nowrap"
                      >
                        Đổi file
                      </button>
                      <button
                        type="button"
                        onClick={onClearMediaFile}
                        disabled={isAnalyzingMedia}
                        aria-label="Xóa file đang chọn"
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-red-500/10 hover:bg-red-500/20 border border-red-500/25 text-red-600 dark:text-red-400 text-[11px] font-semibold disabled:opacity-50 transition-colors whitespace-nowrap"
                      >
                        <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                        Xóa file
                      </button>
                    </div>
                  </div>

                  {/* Quick Speaker Detection Live Indicator (when Auto-Analyze is OFF or re-scanning) */}
                  {isDetectingSpeakers && !isAnalyzingMedia ? (
                    <div
                      role="status"
                      aria-live="polite"
                      data-testid="quick-speaker-scan-status"
                      className="flex items-center gap-2 rounded-xl bg-emerald-50/90 dark:bg-emerald-500/10 border border-emerald-500/35 px-3 py-2 text-xs font-medium text-emerald-800 dark:text-emerald-200"
                    >
                      <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" aria-hidden="true" />
                      <span>
                        AI đang quét nhanh âm thanh &amp; hình ảnh để tự chọn chế độ 1 Người nói hoặc 2 Người nói...
                      </span>
                    </div>
                  ) : null}

                  {/* Mini Embedded Video / Audio Preview Player */}
                  {mediaPreviewUrl ? (
                    isSelectedVideo ? (
                      <video
                        src={mediaPreviewUrl}
                        controls
                        playsInline
                        preload="metadata"
                        onLoadedMetadata={(e) => {
                          const dur = e.currentTarget.duration;
                          if (Number.isFinite(dur) && dur > 0) {
                            onMediaDurationDetected(dur);
                          }
                        }}
                        className="w-full max-h-56 rounded-xl bg-black border border-slate-200 dark:border-white/10"
                      />
                    ) : (
                      <audio
                        src={mediaPreviewUrl}
                        controls
                        preload="metadata"
                        onLoadedMetadata={(e) => {
                          const dur = e.currentTarget.duration;
                          if (Number.isFinite(dur) && dur > 0) {
                            onMediaDurationDetected(dur);
                          }
                        }}
                        className="w-full h-10"
                      />
                    )
                  ) : null}
                </div>
              )}

              {mediaError ? (
                <div
                  role="alert"
                  data-testid="media-error-box"
                  className="text-xs text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-500/10 border border-red-200 dark:border-red-500/30 rounded-xl px-3.5 py-2.5 space-y-2"
                >
                  <p className="font-medium leading-relaxed">{mediaError}</p>
                  <div className="flex flex-wrap items-center gap-2">
                    {mediaFile && !isAnalyzingMedia && !isDetectingSpeakers ? (
                      <button
                        type="button"
                        data-testid="retry-media-analysis-button"
                        onClick={() => (onRetryMediaAction ? onRetryMediaAction() : onAnalyzeMedia())}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-cyan-600 hover:bg-cyan-500 dark:bg-amber-500 dark:hover:bg-amber-400 text-white dark:text-slate-950 text-[11px] font-semibold transition-colors"
                      >
                        <RotateCcw className="w-3 h-3" aria-hidden="true" />
                        Thử lại ngay
                      </button>
                    ) : null}
                    {mediaRawError ? (
                      <button
                        type="button"
                        data-testid="toggle-media-raw-error"
                        onClick={() => setShowMediaRawError((v) => !v)}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white/80 dark:bg-slate-900/80 hover:bg-white dark:hover:bg-slate-800 border border-red-300/70 dark:border-red-500/40 text-[11px] font-semibold text-red-700 dark:text-red-200 transition-colors"
                      >
                        <Code2 className="w-3.5 h-3.5" aria-hidden="true" />
                        {showMediaRawError ? 'Ẩn chi tiết lỗi gốc' : 'Xem chi tiết lỗi gốc'}
                      </button>
                    ) : null}
                  </div>
                  {showMediaRawError && mediaRawError ? (
                    <pre
                      data-testid="media-raw-error-pre"
                      className="rounded-lg bg-slate-900 text-red-200 dark:bg-slate-950 border border-red-500/30 p-2.5 text-[11px] font-mono whitespace-pre-wrap break-words max-h-36 overflow-y-auto"
                    >
                      {mediaRawError}
                    </pre>
                  ) : null}
                </div>
              ) : null}

              {/* 3-Step Live Media Analysis Progress */}
              {isAnalyzingMedia && mediaStepIndex ? (
                <div
                  role="status"
                  aria-live="polite"
                  data-testid="media-analysis-progress"
                  className="rounded-xl bg-cyan-50/80 dark:bg-amber-500/10 border border-cyan-500/35 dark:border-amber-500/35 p-3.5 space-y-2.5"
                >
                  <div className="flex items-center gap-2 text-xs font-semibold text-cyan-800 dark:text-amber-200">
                    <Loader2 className="w-4 h-4 animate-spin shrink-0" aria-hidden="true" />
                    <span>{mediaStepLabel}</span>
                  </div>
                  <div className="grid grid-cols-3 gap-1.5">
                    {MEDIA_PROGRESS_STEPS.map((item) => {
                      const isDone = mediaStepIndex > item.step;
                      const isCurrent = mediaStepIndex === item.step;
                      return (
                        <div
                          key={item.step}
                          className={`rounded-lg px-2 py-1.5 text-[11px] font-medium text-center border truncate transition-colors ${
                            isCurrent
                              ? 'bg-cyan-600 dark:bg-amber-500 text-white dark:text-slate-950 border-transparent font-semibold'
                              : isDone
                                ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-700 dark:text-emerald-300'
                                : 'bg-white/70 dark:bg-slate-900/60 border-slate-200 dark:border-white/10 text-slate-500 dark:text-slate-400'
                          }`}
                        >
                          {item.shortLabel}
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              {/* Media Action Row */}
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pt-1">
                <p className="text-xs text-slate-500 dark:text-slate-400 flex-1 min-w-0 leading-relaxed">
                  Model đang dùng:{' '}
                  <span className="font-mono text-cyan-700 dark:text-amber-300 font-semibold">
                    {effectiveModelLabel}
                  </span>{' '}
                  · Phím tắt: <span className="font-mono">Ctrl+Enter</span> dịch ·{' '}
                  <span className="font-mono">Ctrl+Shift+G</span> tạo giọng ·{' '}
                  <span className="font-mono">Ctrl+Shift+E</span> xuất MP4
                </p>
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  {onRunAutoPilot && mediaFile ? (
                    <button
                      type="button"
                      onClick={onRunAutoPilot}
                      disabled={!mediaFile || isBusy || isRunningAutoPilot || isCreationLocked}
                      data-testid="run-auto-pilot-button"
                      title="Chạy tự động trọn gói 4 bước: Dịch -> Tạo giọng -> Mix -> Xuất file"
                      className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 dark:bg-emerald-500 dark:hover:bg-emerald-400 disabled:opacity-55 disabled:cursor-not-allowed text-white dark:text-slate-950 font-bold text-xs shadow-sm transition-all whitespace-nowrap"
                    >
                      {isRunningAutoPilot ? (
                        <>
                          <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                          Đang chạy trọn gói...
                        </>
                      ) : (
                        <>
                          <Zap className="w-3.5 h-3.5" aria-hidden="true" />
                          Chạy trọn gói 1 chạm
                        </>
                      )}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={onAnalyzeMedia}
                    disabled={!mediaFile || isBusy || isRunningAutoPilot || isCreationLocked}
                    data-testid="analyze-media-button"
                    className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-gradient-to-r from-cyan-600 to-sky-600 hover:from-cyan-500 hover:to-sky-500 dark:from-amber-500 dark:to-orange-500 dark:hover:from-amber-400 dark:hover:to-orange-400 disabled:opacity-55 disabled:cursor-not-allowed text-white dark:text-slate-950 font-bold text-xs sm:text-sm shadow-sm transition-all whitespace-nowrap shrink-0"
                  >
                    {isAnalyzingMedia ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                        Đang tách thoại &amp; dịch Khmer...
                      </>
                    ) : (
                      <>
                        <Sparkles className="w-4 h-4" aria-hidden="true" />
                        {isCreationLocked ? 'Gói đã hết hạn — Cần gia hạn' : 'AI Nghe & Tạo thẻ thoại tiếng Khmer'}
                      </>
                    )}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      ) : null}
    </section>
  );
};
