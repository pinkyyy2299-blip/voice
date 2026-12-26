import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Code2,
  Gauge,
  KeyRound,
  Loader2,
  RotateCcw,
  X,
} from 'lucide-react';
import type { PipelineProgress, PipelineStage } from '../types';
import { formatCountdownMs } from '../utils/apiKeyManager';
import { formatPipelineTimingLine } from '../utils/pipelineTiming';

interface PipelineStatusBarProps {
  progress: PipelineProgress;
  onDismissError: () => void;
  onOpenApiKeyModal: (tab?: 'single' | 'bulk') => void;
  onRetry?: () => void;
  analysisStartedAtMs?: number | null;
  onCancelAnalysis?: () => void;
  isAdmin?: boolean;
}

const STEPS: Array<{ key: PipelineStage; label: string }> = [
  { key: 'translating', label: 'Đang dịch' },
  { key: 'synthesizing', label: 'Tạo giọng' },
  { key: 'mixing', label: 'Trộn nhạc' },
  { key: 'done', label: 'Hoàn tất' },
];

function getStepState(
  stepKey: PipelineStage,
  currentStage: PipelineStage
): 'done' | 'active' | 'pending' {
  const order: PipelineStage[] = ['translating', 'synthesizing', 'mixing', 'done'];
  if (currentStage === 'idle' || currentStage === 'error') {
    return 'pending';
  }
  if (currentStage === 'casting') {
    return stepKey === 'translating' ? 'done' : 'pending';
  }
  if (currentStage === 'done') {
    return 'done';
  }
  const currentIdx = order.indexOf(currentStage);
  const stepIdx = order.indexOf(stepKey);
  if (stepIdx < currentIdx) return 'done';
  if (stepIdx === currentIdx) return 'active';
  return 'pending';
}

export const PipelineStatusBar: React.FC<PipelineStatusBarProps> = ({
  progress,
  onDismissError,
  onOpenApiKeyModal,
  onRetry,
  analysisStartedAtMs,
  onCancelAnalysis,
  isAdmin = false,
}) => {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [showRawError, setShowRawError] = useState(false);

  useEffect(() => {
    setShowRawError(false);
  }, [progress.message, progress.rawError, progress.stage]);

  useEffect(() => {
    const needsRecoveryTick = progress.stage === 'error' && Boolean(progress.earliestRecoveryMs);
    const needsAnalysisElapsedTick =
      progress.stage === 'translating' && Boolean(analysisStartedAtMs);
    if (!needsRecoveryTick && !needsAnalysisElapsedTick) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [progress.stage, progress.earliestRecoveryMs, analysisStartedAtMs]);

  const isBusy =
    progress.stage === 'translating' ||
    progress.stage === 'casting' ||
    progress.stage === 'synthesizing' ||
    progress.stage === 'mixing';

  const remainingRecoveryMs =
    progress.earliestRecoveryMs && progress.earliestRecoveryMs > nowMs
      ? progress.earliestRecoveryMs - nowMs
      : 0;

  const analysisElapsedSec =
    progress.stage === 'translating' && analysisStartedAtMs
      ? Math.max(0, Math.floor((nowMs - analysisStartedAtMs) / 1000))
      : null;

  return (
    <section
      aria-label="Trạng thái xử lý phòng thu"
      className="rounded-2xl bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-white/10 shadow-sm dark:shadow-none p-4 space-y-3 transition-colors"
    >
      {/* 4-Step Progress Indicator */}
      <div className="grid grid-cols-4 gap-1.5">
        {STEPS.map((step, idx) => {
          const state = getStepState(step.key, progress.stage);
          return (
            <div
              key={step.key}
              className={`rounded-lg px-2 py-1.5 text-[11px] font-semibold border text-center truncate transition-colors ${
                state === 'active'
                  ? 'bg-cyan-500/15 border-cyan-500/60 text-cyan-700 dark:bg-amber-500/15 dark:border-amber-500/70 dark:text-amber-200'
                  : state === 'done'
                    ? 'bg-emerald-500/10 border-emerald-500/40 text-emerald-700 dark:text-emerald-300'
                    : 'bg-slate-50 dark:bg-slate-800/60 border-slate-200 dark:border-white/10 text-slate-500 dark:text-slate-400'
              }`}
            >
              {idx + 1}. {step.label}
            </div>
          );
        })}
      </div>

      {isAdmin && progress.activeKeyLabel && progress.activeModelName ? (
        <div
          data-testid="pipeline-active-key-model"
          className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-[11px] ${
            progress.activeModelTier === 'pro'
              ? 'bg-violet-500/8 dark:bg-violet-500/12 border-violet-500/30 text-violet-800 dark:text-violet-200'
              : 'bg-sky-500/8 dark:bg-sky-500/12 border-sky-500/30 text-sky-800 dark:text-sky-200'
          }`}
        >
          <span className="inline-flex items-center gap-1.5 truncate font-medium">
            <KeyRound className="w-3 h-3 shrink-0 opacity-80" aria-hidden="true" />
            <span className="truncate">
              {isBusy ? 'Đang chạy:' : 'Lần chạy gần nhất:'}{' '}
              <strong className="font-semibold">{progress.activeKeyLabel}</strong> ·{' '}
              <span className="font-mono">{progress.activeModelName}</span>
            </span>
          </span>
          <span
            className={`shrink-0 px-1.5 py-0.5 rounded text-[10px] font-bold uppercase ${
              progress.activeModelTier === 'pro'
                ? 'bg-violet-500/15 text-violet-700 dark:text-violet-300'
                : 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
            }`}
          >
            {progress.activeModelTier === 'pro' ? 'Pro' : 'Flash'}
          </span>
        </div>
      ) : null}

      {progress.stage === 'error' ? (
        <div
          role="alert"
          data-testid="pipeline-error-box"
          className="rounded-xl bg-red-50 dark:bg-red-500/10 border border-red-200 dark:border-red-500/40 px-3.5 py-3 text-xs space-y-2.5"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-start gap-2 min-w-0">
              <AlertCircle
                className="w-4 h-4 text-red-500 dark:text-red-400 shrink-0 mt-0.5"
                aria-hidden="true"
              />
              <div className="min-w-0">
                <p className="font-semibold text-red-800 dark:text-red-200 leading-relaxed">
                  {progress.message}
                </p>
                {progress.detail && progress.detail !== progress.message ? (
                  <p className="text-red-700/90 dark:text-red-300/85 mt-0.5 break-words leading-relaxed">
                    {progress.detail}
                  </p>
                ) : null}

                {isAdmin &&
                progress.isTransientOverload &&
                !progress.detail &&
                progress.triedModels &&
                progress.triedModels.length > 0 ? (
                  <p className="mt-1 text-[11px] font-mono text-red-700/85 dark:text-red-300/80 break-words">
                    Đã thử: {progress.triedModels.join(' → ')}
                  </p>
                ) : null}

                {progress.exhaustedPool || progress.isRateLimit ? (
                  <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] font-medium text-red-700 dark:text-red-300">
                    {progress.triedKeyCount && progress.triedKeyCount > 0 ? (
                      <span>Đã thử: {progress.triedKeyCount} Key</span>
                    ) : null}
                    {!progress.isQuotaUnallocated && remainingRecoveryMs > 0 ? (
                      <span className="inline-flex items-center gap-1 font-mono tabular-nums">
                        <Clock className="w-3 h-3" aria-hidden="true" />
                        Kiểm tra lại sau {formatCountdownMs(remainingRecoveryMs)}
                      </span>
                    ) : !progress.isQuotaUnallocated && progress.retryAfterSec ? (
                      <span className="inline-flex items-center gap-1 font-mono tabular-nums">
                        <Clock className="w-3 h-3" aria-hidden="true" />
                        Chờ ~{progress.retryAfterSec}s
                      </span>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </div>
            <button
              type="button"
              onClick={onDismissError}
              aria-label="Đóng thông báo lỗi"
              className="p-1 rounded-md text-red-500 dark:text-red-300 hover:bg-red-500/15 shrink-0"
            >
              <X className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2 pl-6">
            {onRetry ? (
              <button
                type="button"
                data-testid="retry-api-task-button"
                onClick={onRetry}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[11px] font-semibold transition-colors ${
                  progress.isTransientOverload
                    ? 'bg-cyan-600 hover:bg-cyan-500 dark:bg-amber-500 dark:hover:bg-amber-400 text-white dark:text-slate-950'
                    : 'bg-red-600 hover:bg-red-500 dark:bg-amber-500 dark:hover:bg-amber-400 text-white dark:text-slate-950'
                }`}
              >
                <RotateCcw className="w-3 h-3" aria-hidden="true" />
                {progress.isQuotaUnallocated ? 'Thử lại sau khi khắc phục quota' : 'Thử lại ngay'}
              </button>
            ) : null}

            {progress.isQuotaUnallocated && (
              <a href="https://aistudio.google.com/rate-limit?timeRange=last-28-days" target="_blank" rel="noopener noreferrer" className="text-red-700 dark:text-red-200 underline font-semibold">Kiểm tra quota Google AI Studio</a>
            )}
            <button
              type="button"
              onClick={() => onOpenApiKeyModal(progress.exhaustedPool ? 'bulk' : 'single')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[11px] font-semibold transition-colors ${
                progress.isTransientOverload && onRetry
                  ? 'bg-white/80 dark:bg-slate-900/80 hover:bg-white dark:hover:bg-slate-800 border border-red-300/70 dark:border-red-500/40 text-red-700 dark:text-red-200'
                  : 'bg-red-600 hover:bg-red-500 dark:bg-amber-500 dark:hover:bg-amber-400 text-white dark:text-slate-950'
              }`}
            >
              <KeyRound className="w-3 h-3" aria-hidden="true" />
              {progress.exhaustedPool ? 'Thêm API Key mới vào kho' : 'Mở Kho API Key'}
            </button>

            {isAdmin && progress.rawError ? (
              <button
                type="button"
                data-testid="toggle-pipeline-raw-error"
                onClick={() => setShowRawError((v) => !v)}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-white/80 dark:bg-slate-900/80 hover:bg-white dark:hover:bg-slate-800 border border-red-300/70 dark:border-red-500/40 text-red-700 dark:text-red-200 text-[11px] font-semibold transition-colors"
              >
                <Code2 className="w-3 h-3" aria-hidden="true" />
                {showRawError ? 'Ẩn chi tiết lỗi gốc' : 'Xem chi tiết lỗi gốc'}
              </button>
            ) : null}
          </div>

          {isAdmin && showRawError && progress.rawError ? (
            <div className="pl-6">
              <pre
                data-testid="pipeline-raw-error-pre"
                className="rounded-lg bg-slate-900 text-red-200 dark:bg-slate-950 border border-red-500/30 p-2.5 text-[11px] font-mono whitespace-pre-wrap break-words max-h-40 overflow-y-auto"
              >
                {progress.statusCode && !progress.rawError.includes(`HTTP ${progress.statusCode}`)
                  ? `[HTTP ${progress.statusCode}] ${progress.rawError}`
                  : progress.rawError}
              </pre>
            </div>
          ) : null}
        </div>
      ) : (
        <div className="flex items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-2 min-w-0 text-slate-600 dark:text-slate-300">
            {isBusy ? (
              <Loader2
                className="w-3.5 h-3.5 animate-spin text-cyan-600 dark:text-amber-400 shrink-0"
                aria-hidden="true"
              />
            ) : progress.stage === 'done' ? (
              <CheckCircle2
                className="w-3.5 h-3.5 text-emerald-500 shrink-0"
                aria-hidden="true"
              />
            ) : null}
            <span className="truncate">{progress.message}</span>
            {analysisElapsedSec !== null ? (
              <span
                data-testid="pipeline-analysis-elapsed"
                className="font-mono tabular-nums text-[11px] font-semibold text-cyan-700 dark:text-amber-300 shrink-0"
              >
                · {analysisElapsedSec}s
              </span>
            ) : null}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {progress.totalSteps && progress.totalSteps > 0 ? (
              <span className="font-mono tabular-nums text-[11px] font-semibold text-cyan-700 dark:text-amber-300">
                {progress.currentStep ?? 0}/{progress.totalSteps}
              </span>
            ) : null}
            {isBusy && onCancelAnalysis ? (
              <button
                type="button"
                data-testid="cancel-analysis-button"
                onClick={onCancelAnalysis}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-slate-100 hover:bg-red-50 dark:bg-slate-800 dark:hover:bg-red-500/20 border border-slate-200 hover:border-red-300 dark:border-white/10 dark:hover:border-red-500/40 text-slate-700 hover:text-red-700 dark:text-slate-200 dark:hover:text-red-300 text-[11px] font-semibold transition-colors"
                title="Hủy tác vụ đang chạy"
              >
                <X className="w-3 h-3" aria-hidden="true" />
                Hủy
              </button>
            ) : null}
          </div>
        </div>
      )}

      {isAdmin && progress.stage === 'done' && progress.timingSummary ? (
        <div
          data-testid="pipeline-timing-summary"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-emerald-500/8 dark:bg-emerald-500/12 border border-emerald-500/30 px-3 py-2 text-[11px] text-emerald-800 dark:text-emerald-200"
        >
          <span className="inline-flex items-start gap-1.5 font-mono tabular-nums font-medium leading-relaxed">
            <Gauge className="w-3.5 h-3.5 mt-0.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
            <span>{formatPipelineTimingLine(progress.timingSummary)}</span>
          </span>
          <span className="flex flex-wrap items-center gap-1.5 text-[10px] font-semibold">
            {progress.timingSummary.apiCallsSaved && progress.timingSummary.apiCallsSaved > 0 ? (
              <span className="px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-800 dark:text-emerald-200">
                Tiết kiệm {progress.timingSummary.apiCallsSaved} lượt API
              </span>
            ) : null}
            {progress.timingSummary.cacheHits && progress.timingSummary.cacheHits > 0 ? (
              <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">
                Cache {progress.timingSummary.cacheHits}
                {progress.timingSummary.totalLines ? `/${progress.timingSummary.totalLines}` : ''} câu
              </span>
            ) : null}
            {progress.timingSummary.muxMode === 'stream_copy' ? (
              <span className="px-1.5 py-0.5 rounded bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 font-mono">
                -c:v copy
              </span>
            ) : progress.timingSummary.muxMode === 'webcodecs_1pass' ? (
              <span className="px-1.5 py-0.5 rounded bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 font-mono">
                Hardsub GPU 1-Pass
              </span>
            ) : progress.timingSummary.muxMode === 'webcodecs_ffmpeg_mux' ? (
              <span className="px-1.5 py-0.5 rounded bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 font-mono">
                Hardsub GPU
              </span>
            ) : progress.timingSummary.muxMode === 'ffmpeg_hardsub' ? (
              <span className="px-1.5 py-0.5 rounded bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 font-mono">
                Hardsub FFmpeg
              </span>
            ) : null}
            {progress.timingSummary.isAutoPilot ? (
              <span className="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-800 dark:text-amber-300">
                Auto-Pilot
              </span>
            ) : null}
          </span>
        </div>
      ) : null}
    </section>
  );
};
