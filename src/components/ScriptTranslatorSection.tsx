import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  Code2,
  Cpu,
  FileAudio,
  FileText,
  Film,
  FolderCheck,
  Info,
  KeyRound,
  Languages,
  Layers,
  Loader2,
  Lock,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  ScanSearch,
  Sparkles,
  Square,
  Trash2,
  Upload,
  User,
  Users,
  X,
  Zap,
} from 'lucide-react';
import type {
  AiSpeakerDetectionBadge,
  ScriptContextId,
  Step1InputTab,
  VoiceMode,
} from '../types';
import { SAMPLE_IDEAS, SCRIPT_CONTEXTS } from '../data/presets';
import {
  formatFileSize,
  isVideoMedia,
  MEDIA_ACCEPT_ATTRIBUTE,
  MEDIA_EXTRACT_THRESHOLD_BYTES,
} from '../audio/mediaExtractor';
import { formatTimecode } from '../utils/scriptHelpers';
import { formatAiDetectionBadgeLabel } from '../utils/speakerDetection';
import {
  BATCH_STATUS_META,
  MAX_BATCH_QUEUE_FILES,
  summarizeBatchQueue,
  type BatchQueueItem,
} from '../utils/batchQueue';
import type { ZeroConfigTrialStatus } from '../services/studioApi';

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
  // Shared Analysis / Translation Active Model Display
  lastUsedAnalysisModel: string;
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
  isAdmin?: boolean;
  // 0-Config 3-Video Free Trial (server GEMINI_API_KEY only)
  zeroConfigStatus?: ZeroConfigTrialStatus | null;
  hasPersonalApiKey?: boolean;
  onOpenApiKeyModal?: () => void;
  // Batch Queue (5-10 videos for Pro / Agency / Admin)
  batchAccessAllowed?: boolean;
  batchAccessReason?: string;
  batchItems?: BatchQueueItem[];
  isBatchRunning?: boolean;
  isBatchPaused?: boolean;
  autoSaveFolderName?: string | null;
  onAddBatchFiles?: (files: File[]) => void;
  onRemoveBatchItem?: (id: string) => void;
  onClearBatchQueue?: () => void;
  onStartBatchQueue?: () => void;
  onTogglePauseBatchQueue?: () => void;
  onCancelBatchQueue?: () => void;
  // Workspace Stepper Shortcuts
  lineCount?: number;
  onGoToStep2?: () => void;
  onGoToStep3?: () => void;
}

const MODE_CARDS: Array<{
  id: VoiceMode;
  title: string;
  subtitle: string;
  desc: string;
  adminDesc: string;
  Icon: React.ComponentType<{ className?: string; 'aria-hidden'?: boolean }>;
}> = [
  {
    id: 'single',
    title: '1 Người nói',
    subtitle: 'Đơn thoại · Kể chuyện · Review',
    desc: 'Một giọng đọc xuyên suốt, hỗ trợ đổi sắc thái hoặc giọng riêng cho từng đoạn.',
    adminDesc:
      'Một giọng đọc xuyên suốt (1 lượt API), hỗ trợ đổi sắc thái hoặc giọng riêng từng đoạn.',
    Icon: User,
  },
  {
    id: 'dual',
    title: '2 Người nói',
    subtitle: 'Hội thoại · Đối đáp',
    desc: 'Hai nhân vật tương tác tự nhiên, phân vai rõ ràng chuẩn xưng hô Campuchia.',
    adminDesc:
      'Hai nhân vật tương tác tự nhiên chuẩn vai vế Campuchia (gộp 1 lượt Multi-Speaker).',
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
  lastUsedAnalysisModel,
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
  isAdmin = false,
  zeroConfigStatus = null,
  hasPersonalApiKey = false,
  onOpenApiKeyModal,
  batchAccessAllowed = false,
  batchAccessReason,
  batchItems = [],
  isBatchRunning = false,
  isBatchPaused = false,
  autoSaveFolderName = null,
  onAddBatchFiles,
  onRemoveBatchItem,
  onClearBatchQueue,
  onStartBatchQueue,
  onTogglePauseBatchQueue,
  onCancelBatchQueue,
  lineCount = 0,
  onGoToStep2,
  onGoToStep3,
}) => {
  const [isDragging, setIsDragging] = useState(false);
  const [showMediaRawError, setShowMediaRawError] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const batchFileInputRef = useRef<HTMLInputElement | null>(null);
  const lastFilePickerOpenRef = useRef<number>(0);

  const openMediaFilePicker = (e?: React.SyntheticEvent) => {
    if (e) {
      e.preventDefault();
      e.stopPropagation();
    }
    if (isAnalyzingMedia || isBatchRunning) return;
    const now = Date.now();
    if (now - lastFilePickerOpenRef.current < 450) return;
    lastFilePickerOpenRef.current = now;
    fileInputRef.current?.click();
  };

  const openBatchFilePicker = (e?: React.SyntheticEvent) => {
    if (e) {
      e.preventDefault();
      e.stopPropagation();
    }
    if (!batchAccessAllowed) {
      onOpenUpgradeModal?.();
      return;
    }
    batchFileInputRef.current?.click();
  };

  useEffect(() => {
    setShowMediaRawError(false);
  }, [mediaError, mediaRawError]);

  const activeContext =
    SCRIPT_CONTEXTS.find((c) => c.id === selectedContext) ?? SCRIPT_CONTEXTS[0];
  const modeSamples = SAMPLE_IDEAS.filter((preset) => preset.voiceMode === voiceMode);
  const isBusy = isTranslating || isAnalyzingMedia || isBatchRunning;
  const effectiveModelLabel = lastUsedAnalysisModel;
  const batchSummary = summarizeBatchQueue(batchItems);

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
    if (isAnalyzingMedia || isBatchRunning) return;
    const droppedFiles = Array.from(e.dataTransfer.files ?? []);
    if (droppedFiles.length === 0) return;
    if ((droppedFiles.length > 1 || batchItems.length > 0) && onAddBatchFiles) {
      onAddBatchFiles(droppedFiles);
      return;
    }
    onSelectMediaFile(droppedFiles[0]);
  };

  const showZeroConfigBanner = Boolean(
    !hasPersonalApiKey &&
      !isAdmin &&
      zeroConfigStatus &&
      zeroConfigStatus.enabled &&
      !zeroConfigStatus.exempt
  );

  return (
    <section
      id="step-1-script"
      aria-labelledby="heading-step-1"
      className="max-w-5xl mx-auto w-full rounded-2xl bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-white/10 shadow-sm dark:shadow-[0_12px_40px_rgba(2,6,23,0.45)] overflow-hidden transition-colors"
    >
      {/* Top Studio Header Bar */}
      <div className="px-5 sm:px-6 py-4 flex flex-wrap items-center justify-between gap-3 border-b border-slate-200/80 dark:border-white/10 bg-slate-50/70 dark:bg-[#16213A]/70">
        <div className="flex items-center gap-3 min-w-0">
          <span className="w-8 h-8 rounded-xl bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border border-cyan-500/35 flex items-center justify-center text-xs font-bold shrink-0">
            1
          </span>
          <div className="min-w-0">
            <h2
              id="heading-step-1"
              className="text-sm sm:text-base font-bold text-slate-900 dark:text-white truncate"
            >
              Bước 1: Nhập kịch bản hoặc Kéo thả Video / Âm thanh
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
              Tải Video/Audio để AI tự tách lời thoại theo mốc thời gian hoặc nhập văn bản tiếng Việt để chuyển thể khẩu ngữ Khmer
            </p>
          </div>
        </div>

        {lineCount > 0 && (onGoToStep2 || onGoToStep3) ? (
          <div className="flex items-center gap-2 shrink-0">
            {onGoToStep2 ? (
              <button
                type="button"
                onClick={onGoToStep2}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-white/15 bg-white dark:bg-[#16213A] hover:border-cyan-500/50 text-xs font-semibold text-slate-700 dark:text-slate-200 transition-colors whitespace-nowrap"
              >
                <span>Chọn giọng ({voiceMode === 'dual' ? '2 vai' : '1 vai'})</span>
                <ArrowRight className="w-3.5 h-3.5 text-cyan-600 dark:text-cyan-400" aria-hidden="true" />
              </button>
            ) : null}
            {onGoToStep3 ? (
              <button
                type="button"
                onClick={onGoToStep3}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-500 dark:bg-cyan-500/20 dark:hover:bg-cyan-500/30 border border-transparent dark:border-cyan-400/40 text-xs font-bold text-white dark:text-cyan-200 transition-colors whitespace-nowrap"
              >
                <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Chỉnh {lineCount} câu thoại</span>
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      <div id="step-1-collapsible-body" className="p-5 sm:p-6 space-y-5">
        {/* Input Source Switcher: Video / Audio (Primary) vs Vietnamese Text */}
        <div
          role="tablist"
          aria-label="Nguồn đầu vào kịch bản"
          className="grid grid-cols-2 p-1 rounded-xl bg-slate-100 dark:bg-[#0B1120] border border-slate-200 dark:border-white/10 gap-1"
        >
          <button
            type="button"
            role="tab"
            id="tab-input-media"
            aria-selected={activeTab === 'media'}
            aria-controls="panel-input-media"
            onClick={() => onChangeTab('media')}
            className={`min-w-0 inline-flex items-center justify-center gap-2 px-3 py-2.5 rounded-lg text-xs sm:text-sm font-bold transition-all whitespace-nowrap ${
              activeTab === 'media'
                ? 'bg-white dark:bg-[#16213A] text-cyan-700 dark:text-cyan-200 shadow-xs border border-cyan-500/35 dark:border-cyan-400/40'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 border border-transparent'
            }`}
          >
            <Film className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span className="truncate">Video / Âm thanh</span>
          </button>

          <button
            type="button"
            role="tab"
            id="tab-input-text"
            aria-selected={activeTab === 'text'}
            aria-controls="panel-input-text"
            onClick={() => onChangeTab('text')}
            className={`min-w-0 inline-flex items-center justify-center gap-2 px-3 py-2.5 rounded-lg text-xs sm:text-sm font-bold transition-all whitespace-nowrap ${
              activeTab === 'text'
                ? 'bg-white dark:bg-[#16213A] text-cyan-700 dark:text-cyan-200 shadow-xs border border-cyan-500/35 dark:border-cyan-400/40'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 border border-transparent'
            }`}
          >
            <FileText className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span className="truncate">Văn bản tiếng Việt</span>
          </button>
        </div>

        {/* Voice Mode 2 Cards */}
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
                ? 'border-cyan-500 dark:border-cyan-400/70 bg-cyan-50/70 dark:bg-cyan-500/10 shadow-[0_0_20px_rgba(34,211,238,0.1)]'
                : 'border-emerald-500 dark:border-emerald-400/70 bg-emerald-50/70 dark:bg-emerald-500/10 shadow-[0_0_20px_rgba(16,185,129,0.1)]';
            const iconBox =
              card.id === 'single'
                ? active
                  ? 'bg-cyan-600 dark:bg-cyan-400 text-white dark:text-slate-950 border-cyan-400'
                  : 'bg-slate-100 dark:bg-[#16213A] text-slate-500 dark:text-slate-400 border-slate-200 dark:border-white/10'
                : active
                  ? 'bg-emerald-600 dark:bg-emerald-400 text-white dark:text-slate-950 border-emerald-400'
                  : 'bg-slate-100 dark:bg-[#16213A] text-slate-500 dark:text-slate-400 border-slate-200 dark:border-white/10';

            const showAiBadge = Boolean(
              active && aiSpeakerBadge && aiSpeakerBadge.voiceMode === card.id
            );
            const badgeTooltip =
              showAiBadge && aiSpeakerBadge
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
                className={`rounded-xl p-3.5 text-left border transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400 ${
                  active
                    ? activeBorder
                    : 'bg-slate-50/80 dark:bg-[#16213A]/60 border-slate-200 dark:border-white/10 hover:border-slate-300 dark:hover:border-white/20'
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
                      <div className="text-sm font-bold text-slate-900 dark:text-white">
                        {card.title}
                      </div>
                      {active ? (
                        <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border border-cyan-500/30">
                          Đang chọn
                        </span>
                      ) : null}
                    </div>
                    <div
                      className={`text-xs font-medium mt-0.5 ${
                        active
                          ? card.id === 'single'
                            ? 'text-cyan-700 dark:text-cyan-300'
                            : 'text-emerald-700 dark:text-emerald-300'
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
                          className="inline-flex items-center gap-1.5 max-w-full px-2 py-1 rounded-lg bg-emerald-500/15 border border-emerald-500/40 text-[11px] font-semibold text-emerald-800 dark:text-emerald-300 leading-snug"
                        >
                          <Sparkles
                            className="w-3 h-3 shrink-0 text-emerald-600 dark:text-emerald-400"
                            aria-hidden="true"
                          />
                          <span className="truncate">
                            {formatAiDetectionBadgeLabel(aiSpeakerBadge)}
                          </span>
                          <Info className="w-3 h-3 shrink-0 opacity-75" aria-hidden="true" />
                        </span>
                        <div
                          role="tooltip"
                          className="pointer-events-none opacity-0 group-hover/aibadge:opacity-100 transition-opacity mt-1 text-[11px] leading-relaxed text-emerald-900 dark:text-emerald-100 bg-emerald-50 dark:bg-[#0B1120] border border-emerald-500/35 rounded-lg px-2.5 py-1.5 shadow-sm hidden group-hover/aibadge:block"
                        >
                          <span className="font-semibold">Lý do AI nhận diện:</span>{' '}
                          {aiSpeakerBadge.reason}
                        </div>
                      </div>
                    ) : null}
                    <p className="text-xs text-slate-600 dark:text-slate-400 mt-1.5 leading-relaxed">
                      {isAdmin ? card.adminDesc : card.desc}
                    </p>
                  </div>
                </div>
              </button>
            );
          })}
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
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors border whitespace-nowrap ${
                    active
                      ? 'bg-cyan-600 text-white border-cyan-600 dark:bg-cyan-500/18 dark:text-cyan-200 dark:border-cyan-400/60'
                      : 'bg-slate-50 dark:bg-[#16213A]/70 border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white hover:border-slate-300 dark:hover:border-white/25'
                  }`}
                >
                  {ctx.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Shared Active AI Model Bar (Admin Only) */}
        {isAdmin ? (
          <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl bg-slate-50 dark:bg-[#0B1120]/90 border border-slate-200 dark:border-white/10 px-3.5 py-2">
            <div className="flex flex-wrap items-center gap-2 min-w-0">
              <Cpu
                className="w-3.5 h-3.5 text-cyan-600 dark:text-cyan-400 shrink-0"
                aria-hidden="true"
              />
              <span className="text-xs font-semibold text-slate-700 dark:text-slate-300 whitespace-nowrap">
                Model AI tự động:
              </span>
              <span
                data-testid="active-analysis-model-label"
                className="inline-flex items-center text-[11px] font-mono text-cyan-700 dark:text-cyan-300 bg-cyan-500/10 border border-cyan-500/30 rounded-md px-1.5 py-0.5 truncate max-w-[280px]"
                title={`Model đang dùng: ${effectiveModelLabel}`}
              >
                Model đang dùng: {effectiveModelLabel}
              </span>
            </div>

            <button
              type="button"
              onClick={onRefreshModels}
              disabled={isLoadingModels || isBusy}
              data-testid="refresh-models-button"
              title="Xóa cache cũ và dò lại danh sách Model Gemini sống của API Key đang dùng"
              aria-label="Làm mới danh sách Model Gemini khả dụng"
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white dark:bg-[#16213A] hover:bg-slate-100 dark:hover:bg-[#1e2d4f] border border-slate-200 dark:border-white/10 text-[11px] font-semibold text-slate-700 dark:text-slate-200 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${isLoadingModels ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>Làm mới Model</span>
            </button>
          </div>
        ) : null}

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
                rows={4}
                value={vietnameseInput}
                onChange={(e) => onVietnameseInputChange(e.target.value)}
                placeholder={
                  voiceMode === 'single'
                    ? 'Nhập ý tưởng kể chuyện, review hoặc lời dẫn tiếng Việt để chuyển thể thành độc thoại tiếng Khmer bản xứ...'
                    : 'Nhập ý tưởng hoặc các câu đối đáp 2 người bằng tiếng Việt để chuyển thể sang tiếng Khmer khẩu ngữ...'
                }
                className="w-full rounded-xl bg-slate-50 dark:bg-[#0B1120] border border-slate-200 dark:border-white/10 px-4 py-3 text-sm text-slate-900 dark:text-slate-100 placeholder-slate-400 dark:placeholder-slate-500 focus:outline-none focus:border-cyan-500 dark:focus:border-cyan-400 transition-colors resize-y"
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
                className="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl bg-gradient-to-r from-cyan-500 to-emerald-500 hover:from-cyan-400 hover:to-emerald-400 disabled:opacity-60 disabled:cursor-not-allowed text-slate-950 font-bold text-xs sm:text-sm shadow-md shadow-cyan-500/20 transition-all whitespace-nowrap shrink-0"
              >
                {isTranslating ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                    Đang dịch khẩu ngữ...
                  </>
                ) : (
                  <>
                    <Languages className="w-4 h-4" aria-hidden="true" />
                    {isCreationLocked
                      ? 'Gói đã hết hạn — Cần gia hạn'
                      : 'Dịch & Chuyển thể tiếng Khmer'}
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
              multiple={Boolean(onAddBatchFiles)}
              accept={MEDIA_ACCEPT_ATTRIBUTE}
              aria-label="Chọn file Video hoặc Âm thanh từ máy"
              data-testid="media-file-input"
              className="hidden"
              onClick={(e) => e.stopPropagation()}
              onChange={(e) => {
                const inputEl = e.currentTarget;
                const chosenFiles = Array.from(inputEl.files ?? []);
                inputEl.blur();
                inputEl.value = '';
                lastFilePickerOpenRef.current = Date.now();
                if (typeof window !== 'undefined') {
                  window.focus();
                }
                if (chosenFiles.length === 0) return;
                const scheduleFrame =
                  typeof window !== 'undefined' &&
                  typeof window.requestAnimationFrame === 'function'
                    ? window.requestAnimationFrame.bind(window)
                    : (cb: FrameRequestCallback) => window.setTimeout(cb, 0);
                scheduleFrame(() => {
                  window.setTimeout(() => {
                    if ((chosenFiles.length > 1 || batchItems.length > 0) && onAddBatchFiles) {
                      onAddBatchFiles(chosenFiles);
                    } else {
                      onSelectMediaFile(chosenFiles[0]);
                    }
                  }, 60);
                });
              }}
            />

            {/* Dedicated multi-file Batch Queue picker */}
            <input
              ref={batchFileInputRef}
              type="file"
              multiple
              accept={MEDIA_ACCEPT_ATTRIBUTE}
              aria-label="Chọn nhiều file Video hoặc Âm thanh cho hàng đợi Batch"
              data-testid="batch-media-file-input"
              className="hidden"
              onClick={(e) => e.stopPropagation()}
              onChange={(e) => {
                const inputEl = e.currentTarget;
                const chosenFiles = Array.from(inputEl.files ?? []);
                inputEl.value = '';
                if (chosenFiles.length > 0 && onAddBatchFiles) {
                  onAddBatchFiles(chosenFiles);
                }
              }}
            />

            {/* 0-Config 3-Video Free Trial Banner (only when 0 personal keys and server has GEMINI_API_KEY) */}
            {showZeroConfigBanner && zeroConfigStatus ? (
              <div
                data-testid="zero-config-trial-banner"
                className={`flex flex-wrap items-center justify-between gap-2.5 rounded-xl border px-3.5 py-2.5 text-xs ${
                  zeroConfigStatus.exhausted
                    ? 'bg-amber-50/95 dark:bg-amber-500/12 border-amber-300 dark:border-amber-500/40 text-amber-900 dark:text-amber-100'
                    : 'bg-emerald-50/90 dark:bg-emerald-500/10 border-emerald-300/80 dark:border-emerald-500/35 text-emerald-900 dark:text-emerald-100'
                }`}
              >
                <div className="flex items-start gap-2 min-w-0 flex-1">
                  <Sparkles className="w-4 h-4 shrink-0 mt-0.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                  <div className="min-w-0">
                    {zeroConfigStatus.exhausted ? (
                      <>
                        <p className="font-bold">
                          Đã dùng hết {zeroConfigStatus.used}/{zeroConfigStatus.limit} lượt dùng thử không cần API Key
                        </p>
                        <p className="text-[11px] opacity-90 mt-0.5">
                          Thêm Gemini API Key cá nhân miễn phí chỉ trong 60 giây để mở khóa không giới hạn số video &amp; thời lượng.
                        </p>
                      </>
                    ) : (
                      <>
                        <p className="font-bold">
                          Chế độ dùng thử ngay (0-Config): Còn{' '}
                          <span className="font-mono tabular-nums">
                            {zeroConfigStatus.remaining}/{zeroConfigStatus.limit}
                          </span>{' '}
                          video ngắn (≤ {zeroConfigStatus.maxDurationSec} giây) không cần nhập Key
                        </p>
                        <p className="text-[11px] opacity-90 mt-0.5">
                          Trải nghiệm ngay lập tức — sau đó bạn có thể gắn Gemini API Key miễn phí để dùng không giới hạn.
                        </p>
                      </>
                    )}
                  </div>
                </div>
                {onOpenApiKeyModal ? (
                  <button
                    type="button"
                    data-testid="zero-config-add-key-button"
                    onClick={onOpenApiKeyModal}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[11px] font-bold transition-colors whitespace-nowrap shrink-0 ${
                      zeroConfigStatus.exhausted
                        ? 'bg-amber-600 hover:bg-amber-500 text-white'
                        : 'bg-white dark:bg-[#0B1120] border border-emerald-500/40 text-emerald-800 dark:text-emerald-200 hover:bg-emerald-100/70 dark:hover:bg-emerald-500/20'
                    }`}
                  >
                    <KeyRound className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>
                      {zeroConfigStatus.exhausted
                        ? 'Hướng dẫn lấy Key 60 giây'
                        : 'Thêm Key riêng (60s)'}
                    </span>
                  </button>
                ) : null}
              </div>
            ) : null}

            {/* 2 Compact Toggles Side-by-Side: Auto-Pilot & Auto-Analyze */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {onToggleAutoPilot ? (
                <div
                  className={`flex items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 transition-colors ${
                    autoPilotEnabled
                      ? 'bg-gradient-to-r from-cyan-500/15 to-emerald-500/12 border-cyan-500/45 dark:border-cyan-400/50'
                      : 'bg-slate-50/90 dark:bg-[#16213A]/60 border-slate-200 dark:border-white/10'
                  }`}
                >
                  <div className="flex items-start gap-2.5 min-w-0">
                    <span
                      className={`mt-0.5 w-6 h-6 rounded-lg flex items-center justify-center shrink-0 ${
                        autoPilotEnabled
                          ? 'bg-cyan-500 text-slate-950'
                          : 'bg-slate-200/80 dark:bg-[#0B1120] text-slate-600 dark:text-slate-300'
                      }`}
                    >
                      <Zap className="w-3.5 h-3.5" aria-hidden="true" />
                    </span>
                    <div className="min-w-0">
                      <label
                        htmlFor="auto-pilot-pipeline-toggle"
                        className="text-xs font-bold text-slate-900 dark:text-white cursor-pointer block"
                      >
                        Auto-Pilot (Trọn gói 1 chạm)
                      </label>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-snug">
                        Tự chạy Dịch → Tạo giọng → Mix → Xuất file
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
                    className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400 ${
                      autoPilotEnabled
                        ? 'bg-cyan-500 border-cyan-400'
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

              <div className="flex items-center justify-between gap-3 rounded-xl bg-slate-50/90 dark:bg-[#16213A]/60 border border-slate-200 dark:border-white/10 px-3.5 py-2.5">
                <div className="min-w-0">
                  <label
                    htmlFor="auto-analyze-media-toggle"
                    className="text-xs font-bold text-slate-900 dark:text-white cursor-pointer block"
                  >
                    Tự động tách thoại khi thả file
                  </label>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-snug">
                    {autoPilotEnabled
                      ? 'Auto-Pilot đang bật: thả file sẽ tự xử lý toàn bộ.'
                      : autoAnalyzeOnDrop
                        ? 'Tự nghe & tạo thẻ thoại Khmer ngay khi thả file.'
                        : 'Chỉ quét nhanh số người nói, chờ bấm nút mới dịch.'}
                  </p>
                </div>
                <button
                  id="auto-analyze-media-toggle"
                  type="button"
                  role="switch"
                  aria-checked={autoAnalyzeOnDrop || autoPilotEnabled}
                  data-testid="auto-analyze-toggle"
                  onClick={() => onToggleAutoAnalyzeOnDrop(!autoAnalyzeOnDrop)}
                  className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400 ${
                    autoAnalyzeOnDrop || autoPilotEnabled
                      ? 'bg-cyan-500 border-cyan-400'
                      : 'bg-slate-300 dark:bg-slate-700 border-slate-300 dark:border-slate-600'
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className={`pointer-events-none inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform ${
                      autoAnalyzeOnDrop || autoPilotEnabled
                        ? 'translate-x-4'
                        : 'translate-x-0.5'
                    }`}
                  />
                </button>
              </div>
            </div>

            {/* Free Trial Video Limit Info Strip (only if applicable) */}
            {maxVideoDurationSec !== null && !isCreationLocked ? (
              <div
                data-testid="free-trial-video-limit-note"
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-amber-50/90 dark:bg-amber-500/10 border border-amber-300/80 dark:border-amber-500/35 px-3.5 py-2 text-[11px] text-amber-900 dark:text-amber-200"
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
              /* Spacious Cyan-Glow Drag & Drop Dropzone */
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
                className={`rounded-2xl border-2 border-dashed p-8 sm:p-10 text-center cursor-pointer transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400 ${
                  isDragging
                    ? 'border-cyan-400 bg-cyan-500/12 shadow-[0_0_32px_rgba(34,211,238,0.22)] scale-[1.005]'
                    : 'border-slate-300 dark:border-cyan-500/25 bg-slate-50/80 dark:bg-[#0B1120]/80 hover:border-cyan-500 dark:hover:border-cyan-400/60 hover:bg-cyan-50/40 dark:hover:bg-[#16213A]/60'
                }`}
              >
                <div className="w-14 h-14 rounded-2xl bg-gradient-to-br from-cyan-500/20 to-emerald-500/15 border border-cyan-500/35 text-cyan-600 dark:text-cyan-300 flex items-center justify-center mx-auto mb-4 shadow-[0_0_24px_rgba(34,211,238,0.16)]">
                  <Upload className="w-6 h-6" aria-hidden="true" />
                </div>
                <p className="text-sm sm:text-base font-bold text-slate-900 dark:text-white">
                  {isDragging
                    ? 'Thả file Video hoặc Âm thanh vào đây ngay'
                    : 'Kéo thả file Video / Âm thanh vào đây hoặc bấm để chọn từ máy'}
                </p>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-2 max-w-lg mx-auto leading-relaxed">
                  AI tự nghe mọi ngôn ngữ gốc (Việt, Trung, Anh, Thái...), tự nhận diện 1 hay 2 nhân vật, dịch khẩu ngữ Khmer tự nhiên và căn sẵn mốc thời gian.
                </p>
                <div className="flex flex-wrap items-center justify-center gap-2 mt-4 text-[11px] font-mono">
                  <span className="px-2.5 py-1 rounded-lg bg-white dark:bg-[#16213A] border border-slate-200 dark:border-cyan-500/25 text-slate-700 dark:text-cyan-200 font-semibold">
                    .MP4
                  </span>
                  <span className="px-2.5 py-1 rounded-lg bg-white dark:bg-[#16213A] border border-slate-200 dark:border-cyan-500/25 text-slate-700 dark:text-cyan-200 font-semibold">
                    .MOV / .WEBM
                  </span>
                  <span className="px-2.5 py-1 rounded-lg bg-white dark:bg-[#16213A] border border-slate-200 dark:border-emerald-500/25 text-slate-700 dark:text-emerald-200 font-semibold">
                    .MP3 / .WAV
                  </span>
                </div>
              </div>
            ) : (
              /* Selected Media Preview Card */
              <div
                data-testid="media-preview-card"
                className="rounded-2xl bg-slate-50 dark:bg-[#0B1120]/90 border border-slate-200 dark:border-white/10 p-4 space-y-3.5"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0 flex-1">
                    <div className="w-10 h-10 rounded-xl bg-cyan-500/15 border border-cyan-500/35 text-cyan-700 dark:text-cyan-300 flex items-center justify-center shrink-0">
                      {isSelectedVideo ? (
                        <Film className="w-5 h-5" aria-hidden="true" />
                      ) : (
                        <FileAudio className="w-5 h-5" aria-hidden="true" />
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="text-xs sm:text-sm font-bold text-slate-900 dark:text-white truncate">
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
                        {isAdmin ? (
                          isSelectedVideo ? (
                            <>
                              <span>·</span>
                              <span className="text-cyan-700 dark:text-cyan-300 font-medium">
                                Audio-First: Tách siêu nhẹ Mono 12kHz
                              </span>
                            </>
                          ) : willAutoExtract ? (
                            <>
                              <span>·</span>
                              <span className="text-cyan-700 dark:text-cyan-300 font-medium">
                                &gt;10 MB: Tự nén âm thanh nhẹ trước khi gửi
                              </span>
                            </>
                          ) : (
                            <>
                              <span>·</span>
                              <span className="text-emerald-700 dark:text-emerald-300 font-medium">
                                File âm thanh nhẹ: Gửi trực tiếp
                              </span>
                            </>
                          )
                        ) : null}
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
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-emerald-500/10 hover:bg-emerald-500/20 border border-emerald-500/35 text-emerald-700 dark:text-emerald-300 text-[11px] font-semibold disabled:opacity-50 transition-colors whitespace-nowrap"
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
                      className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-[#16213A] border border-slate-200 dark:border-white/10 text-[11px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#1e2d4f] disabled:opacity-50 transition-colors whitespace-nowrap"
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
                      className="w-full max-h-64 rounded-xl bg-black border border-slate-200 dark:border-white/10"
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
                      onClick={() =>
                        onRetryMediaAction ? onRetryMediaAction() : onAnalyzeMedia()
                      }
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white text-[11px] font-semibold transition-colors"
                    >
                      <RotateCcw className="w-3 h-3" aria-hidden="true" />
                      Thử lại ngay
                    </button>
                  ) : null}
                  {isAdmin && mediaRawError ? (
                    <button
                      type="button"
                      data-testid="toggle-media-raw-error"
                      onClick={() => setShowMediaRawError((v) => !v)}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white/80 dark:bg-[#0B1120] hover:bg-white dark:hover:bg-[#16213A] border border-red-300/70 dark:border-red-500/40 text-[11px] font-semibold text-red-700 dark:text-red-200 transition-colors"
                    >
                      <Code2 className="w-3.5 h-3.5" aria-hidden="true" />
                      {showMediaRawError ? 'Ẩn chi tiết lỗi gốc' : 'Xem chi tiết lỗi gốc'}
                    </button>
                  ) : null}
                </div>
                {isAdmin && showMediaRawError && mediaRawError ? (
                  <pre
                    data-testid="media-raw-error-pre"
                    className="rounded-lg bg-slate-900 text-red-200 dark:bg-[#0B1120] border border-red-500/30 p-2.5 text-[11px] font-mono whitespace-pre-wrap break-words max-h-36 overflow-y-auto"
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
                className="rounded-xl bg-cyan-50/80 dark:bg-cyan-500/10 border border-cyan-500/35 p-3.5 space-y-2.5"
              >
                <div className="flex items-center gap-2 text-xs font-semibold text-cyan-800 dark:text-cyan-200">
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
                            ? 'bg-cyan-500 text-slate-950 border-transparent font-bold'
                            : isDone
                              ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-700 dark:text-emerald-300'
                              : 'bg-white/70 dark:bg-[#0B1120]/70 border-slate-200 dark:border-white/10 text-slate-500 dark:text-slate-400'
                        }`}
                      >
                        {item.shortLabel}
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : null}

            {/* Batch Queue Panel (Up to 10 Videos for Pro / Agency / Admin) */}
            {onAddBatchFiles ? (
              !batchAccessAllowed ? (
                <div
                  data-testid="batch-queue-locked-banner"
                  className="rounded-xl border border-amber-300/80 dark:border-amber-500/35 bg-amber-50/75 dark:bg-amber-500/10 px-4 py-3 flex flex-wrap items-center justify-between gap-3"
                >
                  <div className="flex items-start gap-2.5 min-w-0 flex-1">
                    <span className="w-8 h-8 rounded-lg bg-amber-500/15 border border-amber-500/30 text-amber-700 dark:text-amber-300 flex items-center justify-center shrink-0">
                      <Lock className="w-4 h-4" aria-hidden="true" />
                    </span>
                    <div className="min-w-0">
                      <p className="text-xs font-bold text-slate-900 dark:text-white">
                        Hàng đợi xử lý hàng loạt (Batch 5–10 video) · Dành cho Pro / Agency
                      </p>
                      <p className="text-[11px] text-amber-900/90 dark:text-amber-200/90 mt-0.5 leading-snug">
                        {batchAccessReason ||
                          'Nâng cấp lên gói Pro hoặc Agency để kéo thả và xử lý tự động tới 10 video liên tiếp.'}
                      </p>
                    </div>
                  </div>
                  {onOpenUpgradeModal ? (
                    <button
                      type="button"
                      data-testid="batch-upgrade-button"
                      onClick={onOpenUpgradeModal}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-amber-600 hover:bg-amber-500 text-white text-xs font-bold transition-colors whitespace-nowrap shrink-0"
                    >
                      <Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>Nâng cấp mở khóa Batch</span>
                    </button>
                  ) : null}
                </div>
              ) : batchItems.length === 0 ? (
                <div
                  data-testid="batch-queue-empty-bar"
                  className="rounded-xl border border-slate-200 dark:border-white/10 bg-slate-50/80 dark:bg-[#0B1120]/70 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2.5"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <Layers className="w-4 h-4 text-cyan-600 dark:text-cyan-400 shrink-0" aria-hidden="true" />
                    <div className="min-w-0">
                      <p className="text-xs font-bold text-slate-800 dark:text-slate-100">
                        Xử lý hàng loạt (Batch tối đa {MAX_BATCH_QUEUE_FILES} video)
                      </p>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                        Kéo thả nhiều file cùng lúc hoặc chọn nhiều video · Tự động lưu vào{' '}
                        {autoSaveFolderName ? `thư mục "${autoSaveFolderName}"` : 'Downloads'}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    data-testid="batch-select-files-button"
                    onClick={openBatchFilePicker}
                    disabled={isBusy}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-cyan-500/40 bg-cyan-500/10 hover:bg-cyan-500/20 text-cyan-800 dark:text-cyan-200 text-xs font-bold disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
                  >
                    <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Chọn nhiều video (2–10)</span>
                  </button>
                </div>
              ) : (
                <div
                  data-testid="batch-queue-panel"
                  className="rounded-2xl border border-cyan-500/35 dark:border-cyan-400/30 bg-slate-50/90 dark:bg-[#0B1120]/90 overflow-hidden"
                >
                  {/* Batch Queue Header & Controls */}
                  <div className="px-4 py-3 border-b border-slate-200/80 dark:border-white/10 bg-white/80 dark:bg-[#16213A]/70 flex flex-wrap items-center justify-between gap-2.5">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span className="w-8 h-8 rounded-lg bg-cyan-500/15 border border-cyan-500/35 text-cyan-700 dark:text-cyan-300 flex items-center justify-center shrink-0">
                        <Layers className="w-4 h-4" aria-hidden="true" />
                      </span>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="text-xs sm:text-sm font-bold text-slate-900 dark:text-white">
                            Hàng đợi xử lý hàng loạt ({batchItems.length}/{MAX_BATCH_QUEUE_FILES})
                          </h3>
                          <span className="text-[11px] font-mono tabular-nums text-emerald-700 dark:text-emerald-300 font-semibold">
                            {batchSummary.done} xong
                          </span>
                          {batchSummary.error > 0 ? (
                            <span className="text-[11px] font-mono tabular-nums text-rose-600 dark:text-rose-400 font-semibold">
                              · {batchSummary.error} lỗi
                            </span>
                          ) : null}
                          {isBatchPaused ? (
                            <span className="text-[11px] font-semibold text-amber-700 dark:text-amber-300">
                              · Đang tạm dừng
                            </span>
                          ) : null}
                        </div>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400 flex items-center gap-1 mt-0.5">
                          <FolderCheck className="w-3 h-3 text-emerald-600 dark:text-emerald-400 shrink-0" aria-hidden="true" />
                          <span className="truncate">
                            Xuất xong tự lưu vào{' '}
                            {autoSaveFolderName ? `Auto-Save (${autoSaveFolderName})` : 'thư mục Downloads'} · Lỗi 1 file không dừng hàng đợi
                          </span>
                        </p>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                      {!isBatchRunning ? (
                        <>
                          {batchItems.length < MAX_BATCH_QUEUE_FILES ? (
                            <button
                              type="button"
                              data-testid="batch-add-more-button"
                              onClick={openBatchFilePicker}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-white/10 bg-white dark:bg-[#0B1120] hover:bg-slate-100 dark:hover:bg-[#1e2d4f] text-[11px] font-semibold text-slate-700 dark:text-slate-200 transition-colors"
                            >
                              <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                              <span>Thêm file</span>
                            </button>
                          ) : null}
                          {onClearBatchQueue ? (
                            <button
                              type="button"
                              data-testid="batch-clear-button"
                              onClick={onClearBatchQueue}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-white/10 bg-white dark:bg-[#0B1120] hover:text-rose-600 dark:hover:text-rose-400 text-[11px] font-semibold text-slate-600 dark:text-slate-300 transition-colors"
                            >
                              <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                              <span>Xóa hết</span>
                            </button>
                          ) : null}
                          {onStartBatchQueue && batchSummary.queued > 0 ? (
                            <button
                              type="button"
                              data-testid="batch-start-button"
                              onClick={onStartBatchQueue}
                              disabled={isAnalyzingMedia || isTranslating || isCreationLocked}
                              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-gradient-to-r from-cyan-500 to-emerald-500 hover:from-cyan-400 hover:to-emerald-400 disabled:opacity-55 text-slate-950 text-xs font-bold shadow-xs transition-all"
                            >
                              <Play className="w-3.5 h-3.5" aria-hidden="true" />
                              <span>Bắt đầu chạy hàng loạt ({batchSummary.queued})</span>
                            </button>
                          ) : null}
                        </>
                      ) : (
                        <>
                          {onTogglePauseBatchQueue ? (
                            <button
                              type="button"
                              data-testid="batch-pause-resume-button"
                              onClick={onTogglePauseBatchQueue}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-amber-400/50 bg-amber-500/15 hover:bg-amber-500/25 text-amber-800 dark:text-amber-200 text-xs font-bold transition-colors"
                            >
                              {isBatchPaused ? (
                                <>
                                  <Play className="w-3.5 h-3.5" aria-hidden="true" />
                                  <span>Tiếp tục</span>
                                </>
                              ) : (
                                <>
                                  <Pause className="w-3.5 h-3.5" aria-hidden="true" />
                                  <span>Tạm dừng</span>
                                </>
                              )}
                            </button>
                          ) : null}
                          {onCancelBatchQueue ? (
                            <button
                              type="button"
                              data-testid="batch-cancel-button"
                              onClick={onCancelBatchQueue}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-rose-500/40 bg-rose-500/15 hover:bg-rose-500/25 text-rose-700 dark:text-rose-300 text-xs font-bold transition-colors"
                            >
                              <Square className="w-3 h-3" aria-hidden="true" />
                              <span>Hủy</span>
                            </button>
                          ) : null}
                        </>
                      )}
                    </div>
                  </div>

                  {/* Queue Items List */}
                  <div className="divide-y divide-slate-200/70 dark:divide-white/5 max-h-72 overflow-y-auto">
                    {batchItems.map((item, idx) => {
                      const meta = BATCH_STATUS_META[item.status];
                      const badgeToneClass =
                        meta.tone === 'emerald'
                          ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/35'
                          : meta.tone === 'cyan'
                            ? 'bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border-cyan-500/35'
                            : meta.tone === 'indigo'
                              ? 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border-indigo-500/35'
                              : meta.tone === 'amber'
                                ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/35'
                                : meta.tone === 'rose'
                                  ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/35'
                                  : 'bg-slate-200/70 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-300 dark:border-white/10';
                      const canRemoveItem = !meta.isActive && onRemoveBatchItem;

                      return (
                        <div
                          key={item.id}
                          data-testid="batch-queue-item"
                          className="px-4 py-2.5 flex items-center justify-between gap-3 text-xs hover:bg-white/60 dark:hover:bg-white/[0.02]"
                        >
                          <div className="flex items-center gap-2.5 min-w-0 flex-1">
                            <span className="text-[11px] font-mono tabular-nums text-slate-400 w-5 shrink-0">
                              #{idx + 1}
                            </span>
                            <span className="w-7 h-7 rounded-lg bg-slate-200/70 dark:bg-[#16213A] text-slate-600 dark:text-cyan-300 flex items-center justify-center shrink-0">
                              {item.isVideo ? (
                                <Film className="w-3.5 h-3.5" aria-hidden="true" />
                              ) : (
                                <FileAudio className="w-3.5 h-3.5" aria-hidden="true" />
                              )}
                            </span>
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-2">
                                <span className="font-semibold text-slate-900 dark:text-slate-100 truncate">
                                  {item.fileName}
                                </span>
                                <span className="text-[10px] font-mono tabular-nums text-slate-400 shrink-0">
                                  {formatFileSize(item.fileSizeBytes)}
                                </span>
                              </div>
                              {item.status === 'error' && item.errorMessage ? (
                                <p className="text-[11px] text-rose-600 dark:text-rose-400 truncate mt-0.5" title={item.errorMessage}>
                                  {item.errorMessage}
                                </p>
                              ) : item.status === 'done' && item.outputFileName ? (
                                <p className="text-[11px] text-emerald-700 dark:text-emerald-300 truncate mt-0.5">
                                  {item.savedToFolder ? 'Đã lưu Auto-Save: ' : 'Đã tải về: '}
                                  {item.outputFileName}
                                  {typeof item.elapsedMs === 'number'
                                    ? ` (${(item.elapsedMs / 1000).toFixed(1)}s)`
                                    : ''}
                                </p>
                              ) : null}
                            </div>
                          </div>

                          <div className="flex items-center gap-2 shrink-0">
                            <span
                              data-testid="batch-item-status"
                              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[11px] font-semibold whitespace-nowrap ${badgeToneClass}`}
                            >
                              {meta.isActive ? (
                                <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                              ) : item.status === 'done' ? (
                                <CheckCircle2 className="w-3 h-3" aria-hidden="true" />
                              ) : null}
                              <span>{meta.label}</span>
                            </span>
                            {canRemoveItem ? (
                              <button
                                type="button"
                                onClick={() => onRemoveBatchItem(item.id)}
                                aria-label={`Xóa ${item.fileName} khỏi hàng đợi`}
                                className="p-1 rounded-md text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-slate-200/60 dark:hover:bg-white/10 transition-colors"
                              >
                                <X className="w-3.5 h-3.5" aria-hidden="true" />
                              </button>
                            ) : null}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )
            ) : null}

            {/* Media Action Row */}
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pt-1">
              <p className="text-xs text-slate-500 dark:text-slate-400 flex-1 min-w-0 leading-relaxed">
                {scriptTitle ? (
                  <>
                    Kịch bản hiện tại:{' '}
                    <span className="font-semibold text-slate-700 dark:text-slate-200">
                      {scriptTitle}
                    </span>
                    {' · '}
                  </>
                ) : null}
                Phím tắt: <span className="font-mono">Ctrl+Enter</span> dịch ·{' '}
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
                  className="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl bg-gradient-to-r from-cyan-500 to-emerald-500 hover:from-cyan-400 hover:to-emerald-400 disabled:opacity-55 disabled:cursor-not-allowed text-slate-950 font-bold text-xs sm:text-sm shadow-md shadow-cyan-500/20 transition-all whitespace-nowrap shrink-0"
                >
                  {isAnalyzingMedia ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                      Đang tách thoại &amp; dịch Khmer...
                    </>
                  ) : (
                    <>
                      <Sparkles className="w-4 h-4" aria-hidden="true" />
                      {isCreationLocked
                        ? 'Gói đã hết hạn — Cần gia hạn'
                        : 'AI Nghe & Tạo thẻ thoại tiếng Khmer'}
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </section>
  );
};
