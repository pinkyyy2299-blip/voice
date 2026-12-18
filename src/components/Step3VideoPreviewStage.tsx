import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AudioWaveform,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  Film,
  Loader2,
  Maximize2,
  Mic,
  Pause,
  Play,
  SlidersHorizontal,
  Sparkles,
  Subtitles,
  Upload,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type {
  CharacterProfile,
  DialogueLine,
  ExportAspectRatio,
  LineTimingMetrics,
  MixerSettings,
  RecordingTake,
  VideoFitMode,
  VoiceMode,
} from '../types';
import { BUILTIN_BGM_LIST, normalizeLegacyBgmId } from '../data/presets';
import { formatTimecode } from '../utils/scriptHelpers';
import {
  buildNleTimelineBlocks,
  findActiveLineIdAtTime,
} from '../utils/studioUiHelpers';
import {
  QUICK_SUBTITLE_PRESETS,
  SUBTITLE_BG_COLOR_SWATCHES,
  SUBTITLE_PRESET_META,
  SUBTITLE_TEXT_COLOR_SWATCHES,
  buildHardsubCues,
  findActiveHardsubCue,
  hasSubtitleStyleOverride,
  resolveSubtitleStyleForSegment,
  type SubtitlePresetId,
  type SubtitleStyleConfig,
} from '../utils/khmerSubtitleRenderer';
import { SubtitlePreviewOverlay } from './SubtitlePreviewOverlay';

interface Step3VideoPreviewStageProps {
  videoUrl: string | null;
  videoFileName?: string;
  hasVideoSource: boolean;
  mediaDurationSec: number | null;
  activeTake: RecordingTake | null;
  lines: DialogueLine[];
  characters: CharacterProfile[];
  voiceMode: VoiceMode;
  mixerSettings: MixerSettings;
  isRendering: boolean;
  canRender: boolean;
  renderStatusMessage?: string;
  isCreationLocked?: boolean;
  onRenderMix: () => void;
  // Video export props
  isExportingVideo: boolean;
  exportProgressPercent: number;
  exportProgressLabel: string;
  canExportMp4: boolean;
  onExportVideo: () => void;
  onOpenUpgradeModal?: () => void;
  // Controls & callbacks
  onOpenSyncVideoPreview: () => void;
  onGoToStep1?: () => void;
  onActiveLineChange?: (lineId: string | null) => void;
  hasVocalRemovalApi?: boolean;
  isAdmin?: boolean;
  /** Optional custom BGM name resolver */
  customBgmName?: string | null;
  /** Collapsible AudioMixerPanel rendered inside the Mixer drawer */
  mixerDrawerContent?: React.ReactNode;
  /** When true, hides duplicate mixer drawer & render/export CTAs (owned by Step3StudioControlPanel) */
  compactStageOnly?: boolean;
  /** Optional Hardsub configuration + updaters for interactive preview drag & drop */
  subtitleStyle?: SubtitleStyleConfig;
  onChangeSubtitleStyle?: (patch: Partial<SubtitleStyleConfig>) => void;
  onSelectSubtitlePreset?: (preset: SubtitlePresetId) => void;
  subtitleEditScope?: 'global' | 'segment';
  onChangeSubtitleEditScope?: (scope: 'global' | 'segment') => void;
  selectedSubtitleSegmentId?: string | null;
  onSelectSubtitleSegmentId?: (segmentId: string | null) => void;
  onResetSegmentSubtitleStyle?: (segmentId: string) => void;
  onApplySegmentStyleToAll?: (segmentId: string) => void;
  externalSeekRequest?: { timeSec: number; nonce: number } | null;
  lineTimingMetrics?: Record<string, LineTimingMetrics>;
  /** Target aspect ratio & fit mode (defaults to 9:16 Reels/TikTok + blur_pad) */
  exportAspectRatio?: ExportAspectRatio;
  onChangeExportAspectRatio?: (ratio: ExportAspectRatio) => void;
  videoFitMode?: VideoFitMode;
  onChangeVideoFitMode?: (mode: VideoFitMode) => void;
}

const DEFAULT_TRACK1_BARS = [
  32, 48, 42, 66, 54, 38, 60, 44, 36, 58, 70, 52, 40, 62, 48, 34, 56, 68, 46,
  38, 54, 62, 42, 36, 52, 64, 48, 34, 58, 44, 38, 50,
];

const DEFAULT_TRACK2_BARS = [
  16, 18, 72, 88, 64, 82, 48, 20, 14, 78, 92, 70, 56, 84, 32, 16, 68, 90, 74,
  58, 86, 62, 22, 16, 76, 88, 66, 52, 80, 46, 18, 14,
];

export const Step3VideoPreviewStage: React.FC<Step3VideoPreviewStageProps> = ({
  videoUrl,
  videoFileName,
  hasVideoSource,
  mediaDurationSec,
  activeTake,
  lines,
  characters,
  voiceMode,
  mixerSettings,
  isRendering,
  canRender,
  renderStatusMessage,
  isCreationLocked = false,
  onRenderMix,
  isExportingVideo,
  exportProgressPercent,
  exportProgressLabel,
  canExportMp4,
  onExportVideo,
  onOpenUpgradeModal,
  onOpenSyncVideoPreview,
  onGoToStep1,
  onActiveLineChange,
  hasVocalRemovalApi = false,
  isAdmin = false,
  customBgmName = null,
  mixerDrawerContent,
  compactStageOnly = false,
  subtitleStyle,
  onChangeSubtitleStyle,
  onSelectSubtitlePreset,
  subtitleEditScope = 'global',
  onChangeSubtitleEditScope,
  selectedSubtitleSegmentId = null,
  onSelectSubtitleSegmentId,
  onResetSegmentSubtitleStyle,
  onApplySegmentStyleToAll,
  externalSeekRequest = null,
  lineTimingMetrics,
  exportAspectRatio = '9:16',
  onChangeExportAspectRatio,
  videoFitMode = 'blur_pad',
  onChangeVideoFitMode,
}) => {
  const stageBoxRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const bgVideoRef = useRef<HTMLVideoElement | null>(null);
  const dubAudioRef = useRef<HTMLAudioElement | null>(null);
  const lastVolumeBeforeMuteRef = useRef<number>(95);

  const [audioSource, setAudioSource] = useState<'dub' | 'original'>(
    activeTake ? 'dub' : 'original'
  );
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(
    Math.max(1, mediaDurationSec ?? activeTake?.durationSec ?? 0)
  );
  const [volume, setVolume] = useState(95);
  const [isMixerOpen, setIsMixerOpen] = useState(false);
  const [dubAudioUrl, setDubAudioUrl] = useState<string | null>(null);
  const [videoNaturalDimensions, setVideoNaturalDimensions] = useState<{
    width: number;
    height: number;
  } | null>(null);

  useEffect(() => {
    if (activeTake?.mixedWavUrl) {
      setDubAudioUrl(activeTake.mixedWavUrl);
      return;
    }
    if (!activeTake?.audioBlob) {
      setDubAudioUrl(null);
      return;
    }
    const url = URL.createObjectURL(activeTake.audioBlob);
    setDubAudioUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [activeTake?.id, activeTake?.mixedWavUrl, activeTake?.audioBlob]);

  // Switch automatically to 'dub' whenever a fresh take finishes rendering
  const prevTakeIdRef = useRef<string | null>(activeTake?.id ?? null);
  useEffect(() => {
    if (activeTake && activeTake.id !== prevTakeIdRef.current) {
      setAudioSource('dub');
    } else if (!activeTake && audioSource === 'dub') {
      setAudioSource('original');
    }
    prevTakeIdRef.current = activeTake?.id ?? null;
  }, [activeTake, audioSource]);

  const effectiveAudioSource: 'dub' | 'original' = activeTake
    ? audioSource
    : 'original';

  // Enforce strict mutual exclusion: NEVER let original video & dubbed audio play together
  const applyExclusiveAudioRouting = (
    mode: 'dub' | 'original',
    volPercent: number
  ) => {
    const vid = videoRef.current;
    const aud = dubAudioRef.current;
    const normVol = Math.max(0, Math.min(1, volPercent / 100));

    if (mode === 'dub' && activeTake) {
      if (vid) {
        vid.muted = true;
        vid.volume = 0;
      }
      if (aud) {
        aud.muted = false;
        aud.volume = normVol;
      }
    } else {
      if (aud) {
        aud.muted = true;
        aud.volume = 0;
      }
      if (vid) {
        vid.muted = false;
        vid.volume = normVol;
      }
    }
  };

  useEffect(() => {
    applyExclusiveAudioRouting(effectiveAudioSource, volume);
  }, [effectiveAudioSource, volume, activeTake]);

  // Reset playback state when media URL changes
  useEffect(() => {
    setIsPlaying(false);
    setCurrentTime(0);
    setVideoNaturalDimensions(null);
    if (mediaDurationSec && mediaDurationSec > 0) {
      setDuration(mediaDurationSec);
    } else if (activeTake?.durationSec && activeTake.durationSec > 0) {
      setDuration(activeTake.durationSec);
    }
  }, [videoUrl, mediaDurationSec, activeTake?.durationSec]);

  const hardsubCues = useMemo(
    () =>
      buildHardsubCues({
        lines,
        lineTimingMetrics,
        defaultPauseSec: mixerSettings.linePauseSec,
      }),
    [lines, lineTimingMetrics, mixerSettings.linePauseSec]
  );

  // Compute NLE blocks for real-time subtitle + active line highlight
  const effectiveDuration = Math.max(
    1,
    duration,
    mediaDurationSec ?? 0,
    activeTake?.durationSec ?? 0
  );
  const timelineBlocks = useMemo(
    () => buildNleTimelineBlocks(lines, characters, effectiveDuration, voiceMode),
    [lines, characters, effectiveDuration, voiceMode]
  );

  const activeLineId = useMemo(
    () => findActiveLineIdAtTime(timelineBlocks, currentTime),
    [timelineBlocks, currentTime]
  );

  const activeLine = useMemo(
    () =>
      lines.find((l) => l.id === activeLineId) ??
      (lines.length > 0 && currentTime === 0 ? lines[0] : null),
    [lines, activeLineId, currentTime]
  );

  useEffect(() => {
    onActiveLineChange?.(isPlaying || currentTime > 0 ? activeLineId : null);
  }, [activeLineId, isPlaying, currentTime, onActiveLineChange]);

  const AV_SYNC_DRIFT_THRESHOLD_SEC = 0.06;

  const waitForMediaReady = (
    media: HTMLMediaElement | null | undefined,
    timeoutMs = 1500
  ): Promise<void> => {
    if (!media || media.readyState >= 2) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        media.removeEventListener('canplay', done);
        media.removeEventListener('loadeddata', done);
        media.removeEventListener('error', done);
        resolve();
      };
      const timer = window.setTimeout(done, timeoutMs);
      media.addEventListener('canplay', done, { once: true });
      media.addEventListener('loadeddata', done, { once: true });
      media.addEventListener('error', done, { once: true });
    });
  };

  const syncDubAudioToVideo = (forceResume = false) => {
    const vid = videoRef.current;
    const bgVid = bgVideoRef.current;
    const aud = dubAudioRef.current;
    if (!hasVideoSource || !vid) return;
    const t = vid.currentTime;
    setCurrentTime(t);
    if (bgVid && Math.abs(bgVid.currentTime - t) > 0.12) {
      bgVid.currentTime = t;
    }
    if (effectiveAudioSource === 'dub' && aud && activeTake) {
      if (vid.seeking || vid.readyState < 2) {
        if (!aud.paused) aud.pause();
        return;
      }
      const audDur = Number.isFinite(aud.duration) && aud.duration > 0 ? aud.duration : Infinity;
      if (t < audDur && Math.abs(aud.currentTime - t) > AV_SYNC_DRIFT_THRESHOLD_SEC) {
        aud.currentTime = t;
      }
      if (forceResume && !vid.paused && !vid.seeking && vid.readyState >= 3 && aud.paused && t < audDur - 0.05) {
        void aud.play().catch(() => {});
      }
    }
  };

  // Smooth RAF sync loop while playing (locked to 0.06s drift tolerance)
  useEffect(() => {
    if (!isPlaying) return;
    let rafId = 0;
    const tick = () => {
      const vid = videoRef.current;
      const bgVid = bgVideoRef.current;
      const aud = dubAudioRef.current;

      if (hasVideoSource && vid) {
        const t = vid.currentTime;
        setCurrentTime(t);
        if (bgVid && Math.abs(bgVid.currentTime - t) > 0.12) {
          bgVid.currentTime = t;
        }
        if (effectiveAudioSource === 'dub' && aud && activeTake) {
          const audDur = Number.isFinite(aud.duration) && aud.duration > 0 ? aud.duration : Infinity;
          if (vid.seeking || vid.readyState < 3) {
            if (!aud.paused) aud.pause();
          } else {
            if (Math.abs(aud.currentTime - t) > AV_SYNC_DRIFT_THRESHOLD_SEC && t < audDur) {
              aud.currentTime = t;
            }
            if (!vid.paused && aud.paused && t < audDur - 0.05) {
              void aud.play().catch(() => {});
            }
          }
        }
      } else if (aud) {
        setCurrentTime(aud.currentTime);
      }
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [isPlaying, hasVideoSource, effectiveAudioSource, activeTake]);

  const handleTogglePlay = async () => {
    const vid = videoRef.current;
    const bgVid = bgVideoRef.current;
    const aud = dubAudioRef.current;

    if (isPlaying) {
      vid?.pause();
      bgVid?.pause();
      aud?.pause();
      setIsPlaying(false);
      return;
    }

    applyExclusiveAudioRouting(effectiveAudioSource, volume);

    try {
      if (hasVideoSource && vid) {
        if (vid.ended || vid.currentTime >= effectiveDuration - 0.08) {
          vid.currentTime = 0;
          if (bgVid) bgVid.currentTime = 0;
          if (aud) aud.currentTime = 0;
        }
        await Promise.all([
          waitForMediaReady(vid),
          aud && activeTake ? waitForMediaReady(aud) : Promise.resolve(),
        ]);
        const targetStartSec = vid.currentTime;
        if (bgVid) {
          bgVid.currentTime = targetStartSec;
          void bgVid.play().catch(() => {});
        }
        if (aud && activeTake) {
          const maxAud = Number.isFinite(aud.duration) && aud.duration > 0 ? aud.duration : targetStartSec;
          aud.currentTime = Math.min(targetStartSec, maxAud);
          await Promise.allSettled([vid.play(), aud.play()]);
        } else {
          await vid.play();
        }
        setIsPlaying(true);
      } else if (aud && activeTake) {
        if (aud.ended || aud.currentTime >= (aud.duration || effectiveDuration) - 0.08) {
          aud.currentTime = 0;
        }
        await waitForMediaReady(aud);
        await aud.play();
        setIsPlaying(true);
      }
    } catch {
      setIsPlaying(false);
    }
  };

  const handleSeek = (nextSec: number, clearManualSelection = false) => {
    const clamped = Math.max(0, Math.min(effectiveDuration, nextSec));
    setCurrentTime(clamped);
    if (videoRef.current) {
      videoRef.current.currentTime = clamped;
    }
    if (bgVideoRef.current) {
      bgVideoRef.current.currentTime = clamped;
    }
    if (dubAudioRef.current) {
      const maxAud = dubAudioRef.current.duration || clamped;
      dubAudioRef.current.currentTime = Math.min(clamped, maxAud);
    }
    if (clearManualSelection) {
      onSelectSubtitleSegmentId?.(null);
    }
  };

  // Honor external seek requests (e.g. clicking "Chỉnh riêng" on a card in DialogueTimelineSection)
  const lastSeekNonceRef = useRef<number | null>(null);
  useEffect(() => {
    if (!externalSeekRequest) return;
    if (lastSeekNonceRef.current === externalSeekRequest.nonce) return;
    lastSeekNonceRef.current = externalSeekRequest.nonce;
    handleSeek(externalSeekRequest.timeSec, false);
  }, [externalSeekRequest]);

  // Resolve the cue & segment currently displayed on the preview overlay
  const activeTimeHardsubCue = useMemo(
    () => findActiveHardsubCue(hardsubCues, currentTime),
    [hardsubCues, currentTime]
  );

  const selectedSegmentCue = useMemo(() => {
    if (!selectedSubtitleSegmentId) return null;
    const foundCue = hardsubCues.find((c) => c.lineId === selectedSubtitleSegmentId);
    if (foundCue) return foundCue;
    const foundLineIdx = lines.findIndex((l) => l.id === selectedSubtitleSegmentId);
    if (foundLineIdx >= 0) {
      const line = lines[foundLineIdx];
      return {
        index: foundLineIdx + 1,
        lineId: line.id,
        startSec: 0,
        endSec: 2,
        khmerText: line.khmerText,
        vietnameseText: line.vietnameseMeaning,
        styleOverride: line.subtitleStyleOverride,
      };
    }
    return null;
  }, [selectedSubtitleSegmentId, hardsubCues, lines]);

  const displayedHardsubCue = useMemo(() => {
    if (isPlaying) {
      return activeTimeHardsubCue ?? hardsubCues[0] ?? null;
    }
    if (selectedSegmentCue) {
      return selectedSegmentCue;
    }
    if (activeTimeHardsubCue) {
      return activeTimeHardsubCue;
    }
    if (hardsubCues[0]) {
      return hardsubCues[0];
    }
    if (lines[0]) {
      return {
        index: 1,
        lineId: lines[0].id,
        startSec: 0,
        endSec: 2,
        khmerText: lines[0].khmerText,
        vietnameseText: lines[0].vietnameseMeaning,
        styleOverride: lines[0].subtitleStyleOverride,
      };
    }
    return null;
  }, [isPlaying, activeTimeHardsubCue, selectedSegmentCue, hardsubCues, lines]);

  const displayedSegmentLine = useMemo(() => {
    if (displayedHardsubCue?.lineId) {
      const found = lines.find((l) => l.id === displayedHardsubCue.lineId);
      if (found) return found;
    }
    return lines[0] ?? null;
  }, [displayedHardsubCue, lines]);

  const displayedSegmentIndex = useMemo(() => {
    if (!displayedSegmentLine) return 1;
    const idx = lines.findIndex((l) => l.id === displayedSegmentLine.id);
    return idx >= 0 ? idx + 1 : 1;
  }, [displayedSegmentLine, lines]);

  const hasDisplayedSegmentOverride = useMemo(
    () => hasSubtitleStyleOverride(displayedSegmentLine?.subtitleStyleOverride),
    [displayedSegmentLine?.subtitleStyleOverride]
  );

  const effectiveControlsStyle = useMemo(() => {
    if (!subtitleStyle) return undefined;
    if (subtitleEditScope === 'segment' && displayedSegmentLine) {
      return resolveSubtitleStyleForSegment(
        subtitleStyle,
        displayedSegmentLine.subtitleStyleOverride
      );
    }
    return subtitleStyle;
  }, [subtitleStyle, subtitleEditScope, displayedSegmentLine]);

  const handleNavigateSubtitleSegment = (delta: -1 | 1) => {
    if (lines.length === 0) return;
    const currentIdx = displayedSegmentLine
      ? Math.max(0, lines.findIndex((l) => l.id === displayedSegmentLine.id))
      : 0;
    const nextIdx = (currentIdx + delta + lines.length) % lines.length;
    const nextLine = lines[nextIdx];
    if (!nextLine) return;
    onSelectSubtitleSegmentId?.(nextLine.id);
    const targetCue = hardsubCues.find((c) => c.lineId === nextLine.id);
    if (!isPlaying && targetCue) {
      handleSeek(targetCue.startSec + 0.05, false);
    }
  };

  const handleSwitchAudioSource = (nextMode: 'dub' | 'original') => {
    if (nextMode === 'dub' && !activeTake) return;
    setAudioSource(nextMode);
    applyExclusiveAudioRouting(nextMode, volume);
  };

  // Waveform bars for Track 2 (real take peaks downsampled to 32 bars if available)
  const track2Bars = useMemo(() => {
    if (activeTake?.voicePeaks && activeTake.voicePeaks.length > 0) {
      const src = activeTake.voicePeaks;
      const count = 32;
      const out: number[] = [];
      for (let i = 0; i < count; i++) {
        const idx = Math.min(src.length - 1, Math.floor((i / count) * src.length));
        out.push(Math.max(14, Math.min(96, Math.round(src[idx] * 100))));
      }
      return out;
    }
    return DEFAULT_TRACK2_BARS;
  }, [activeTake]);

  // Human-readable BGM summary label
  const bgmLabel = useMemo(() => {
    const normalized = normalizeLegacyBgmId(mixerSettings.bgmSelection);
    if (normalized === 'none') return 'Không';
    if (customBgmName) return customBgmName;
    const builtIn = BUILTIN_BGM_LIST.find((b) => b.id === normalized);
    return builtIn ? builtIn.name : 'Đã chọn';
  }, [mixerSettings.bgmSelection, customBgmName]);

  const progressRatio = Math.max(
    0,
    Math.min(1, effectiveDuration > 0 ? currentTime / effectiveDuration : 0)
  );

  const canClickExport =
    hasVideoSource && Boolean(activeTake) && !isExportingVideo && !isCreationLocked;

  return (
    <div
      data-testid="step3-video-preview-stage"
      className="rounded-2xl bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-white/10 shadow-sm dark:shadow-[0_14px_40px_rgba(2,6,23,0.45)] overflow-hidden"
    >
      {/* Hidden synced dubbed audio element */}
      {activeTake && dubAudioUrl ? (
        <audio
          ref={dubAudioRef}
          src={dubAudioUrl}
          preload="auto"
          onLoadedMetadata={(e) => {
            if (!hasVideoSource && Number.isFinite(e.currentTarget.duration)) {
              setDuration(e.currentTarget.duration);
            }
          }}
          onEnded={() => {
            if (!hasVideoSource) setIsPlaying(false);
          }}
        />
      ) : null}

      {/* 0. COMPACT ASPECT RATIO & FIT MODE HEADER BAR */}
      <div
        data-testid="preview-aspect-toolbar"
        className="px-3 py-2 bg-slate-50 dark:bg-[#0D1629] border-b border-slate-200 dark:border-white/10 flex flex-wrap items-center justify-between gap-2"
      >
        <div
          role="radiogroup"
          aria-label="Chọn tỷ lệ khung hình xem trước và xuất"
          className="inline-flex flex-wrap items-center gap-1"
        >
          {(
            [
              { id: '9:16', label: '9:16 Reels/TikTok', testId: 'preview-aspect-9-16' },
              { id: '16:9', label: '16:9', testId: 'preview-aspect-16-9' },
              { id: '1:1', label: '1:1', testId: 'preview-aspect-1-1' },
              { id: 'original', label: 'Gốc', testId: 'preview-aspect-original' },
            ] as const
          ).map((opt) => {
            const active = exportAspectRatio === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={active}
                data-testid={opt.testId}
                onClick={() => onChangeExportAspectRatio?.(opt.id)}
                className={`px-2 py-1 rounded-md text-[11px] font-bold border transition-colors whitespace-nowrap ${
                  active
                    ? 'bg-cyan-600 dark:bg-[#22D3EE] text-white dark:text-slate-950 border-cyan-600 dark:border-[#22D3EE]'
                    : 'bg-white dark:bg-[#111A2E] text-slate-600 dark:text-slate-300 border-slate-200 dark:border-white/10 hover:border-cyan-400/60'
                }`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>

        {exportAspectRatio !== 'original' ? (
          <div
            role="radiogroup"
            aria-label="Kiểu lấp khung video"
            className="inline-flex items-center rounded-lg bg-white dark:bg-[#111A2E] p-0.5 border border-slate-200 dark:border-white/10"
          >
            {(
              [
                { id: 'blur_pad', label: 'Nền mờ đủ khung', testId: 'preview-fit-blur_pad' },
                { id: 'crop_fill', label: 'Cắt đầy khung', testId: 'preview-fit-crop_fill' },
              ] as const
            ).map((opt) => {
              const active = videoFitMode === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  data-testid={opt.testId}
                  onClick={() => onChangeVideoFitMode?.(opt.id)}
                  className={`px-2 py-0.5 rounded-md text-[10px] font-bold transition-colors whitespace-nowrap ${
                    active
                      ? 'bg-slate-900 dark:bg-cyan-500/20 text-white dark:text-[#22D3EE]'
                      : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        ) : null}
      </div>

      {/* 1. TARGET ASPECT RATIO VIDEO PREVIEW STAGE (9:16 Reels/TikTok default) */}
      <div className="relative bg-[#060A14] border-b border-slate-200 dark:border-white/10 px-2.5 py-2.5 flex items-center justify-center overflow-hidden">
        {(() => {
          const effectiveHardsubCue = displayedHardsubCue;
          const isPlaceholderCue = Boolean(
            !activeTimeHardsubCue && !selectedSegmentCue && effectiveHardsubCue
          );

          const stageFrameClass =
            exportAspectRatio === '9:16'
              ? 'aspect-[9/16] h-[390px] sm:h-[470px] xl:h-[520px] max-h-[540px] xl:max-h-[580px] w-auto mx-auto'
              : exportAspectRatio === '1:1'
                ? 'aspect-square w-full max-w-[380px] sm:max-w-[440px] max-h-[460px] mx-auto'
                : 'aspect-video w-full';

          const useBlurBackdrop =
            hasVideoSource &&
            Boolean(videoUrl) &&
            exportAspectRatio !== 'original' &&
            videoFitMode === 'blur_pad';
          const useCropCover =
            hasVideoSource &&
            Boolean(videoUrl) &&
            exportAspectRatio !== 'original' &&
            videoFitMode === 'crop_fill';

          return (
            <div
              ref={stageBoxRef}
              data-testid="step3-preview-aspect-frame"
              data-aspect-ratio={exportAspectRatio}
              data-fit-mode={videoFitMode}
              className={`relative bg-black rounded-xl border border-white/10 shadow-[0_8px_28px_rgba(0,0,0,0.55)] group ${stageFrameClass}`}
            >
              <div className="absolute inset-0 overflow-hidden rounded-xl">
                {hasVideoSource && videoUrl ? (
                  <>
                    {useBlurBackdrop ? (
                      <video
                        ref={bgVideoRef}
                        src={videoUrl}
                        muted
                        playsInline
                        preload="metadata"
                        aria-hidden="true"
                        className="absolute inset-0 w-full h-full object-cover scale-110 blur-xl opacity-65 brightness-75 pointer-events-none"
                      />
                    ) : null}
                    <video
                      ref={videoRef}
                      src={videoUrl}
                      playsInline
                      muted={effectiveAudioSource === 'dub'}
                      preload="auto"
                      onLoadedMetadata={(e) => {
                        const dur = e.currentTarget.duration;
                        if (Number.isFinite(dur) && dur > 0) setDuration(dur);
                        if (e.currentTarget.videoWidth > 0 && e.currentTarget.videoHeight > 0) {
                          setVideoNaturalDimensions({
                            width: e.currentTarget.videoWidth,
                            height: e.currentTarget.videoHeight,
                          });
                        }
                        applyExclusiveAudioRouting(effectiveAudioSource, volume);
                      }}
                      onTimeUpdate={() => syncDubAudioToVideo(false)}
                      onPlaying={() => syncDubAudioToVideo(true)}
                      onSeeking={() => {
                        bgVideoRef.current?.pause();
                        dubAudioRef.current?.pause();
                      }}
                      onSeeked={() => syncDubAudioToVideo(true)}
                      onWaiting={() => {
                        bgVideoRef.current?.pause();
                        dubAudioRef.current?.pause();
                      }}
                      onEnded={() => {
                        setIsPlaying(false);
                        bgVideoRef.current?.pause();
                        dubAudioRef.current?.pause();
                      }}
                      onClick={() => void handleTogglePlay()}
                      className={`relative z-10 w-full h-full cursor-pointer ${
                        useCropCover ? 'object-cover' : 'object-contain'
                      }`}
                    />
                  </>
                ) : subtitleStyle?.enabled ? (
                  /* Clean Dark Target-Aspect Preview Backdrop so WYSIWYG Hardsub pops clearly */
                  <div className="w-full h-full relative bg-gradient-to-br from-[#070B14] via-[#0E1729] to-[#081222]">
                    <div
                      className="absolute inset-0 opacity-20 pointer-events-none"
                      style={{
                        backgroundImage:
                          'radial-gradient(circle at 1px 1px, rgba(148,163,184,0.35) 1px, transparent 0)',
                        backgroundSize: '20px 20px',
                      }}
                    />
                  </div>
                ) : (
                  /* Clean Text-Only Studio Stage */
                  <div className="w-full h-full flex flex-col items-center justify-center p-5 text-center bg-gradient-to-br from-[#0B1120] via-[#111A2E] to-[#0E1E36]">
                    <div className="w-11 h-11 rounded-2xl bg-cyan-500/15 border border-cyan-400/35 text-cyan-300 flex items-center justify-center mb-3 shadow-[0_0_24px_rgba(34,211,238,0.2)]">
                      <AudioWaveform className="w-5 h-5" aria-hidden="true" />
                    </div>
                    <p className="text-xs sm:text-sm font-bold text-white">
                      {activeTake
                        ? 'Phòng thu Audio (Chưa có Video gốc)'
                        : 'Chưa tải Video gốc'}
                    </p>
                    <p className="text-[11px] text-slate-400 mt-1 max-w-[220px]">
                      {activeTake
                        ? 'Phát bản thu Khmer bên dưới hoặc tải video ở Bước 1 để ghép MP4.'
                        : 'Tải Video ở Bước 1 hoặc bấm Tạo lồng tiếng để xuất WAV.'}
                    </p>
                    {onGoToStep1 ? (
                      <button
                        type="button"
                        onClick={onGoToStep1}
                        className="mt-3 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-400/40 text-xs font-bold text-cyan-200 transition-colors"
                      >
                        <Upload className="w-3.5 h-3.5" aria-hidden="true" />
                        Tải Video
                      </button>
                    ) : null}
                  </div>
                )}
              </div>

              {/* Interactive WYSIWYG Hardsub Drag & Resize Overlay */}
              {subtitleStyle?.enabled && onChangeSubtitleStyle ? (
                <SubtitlePreviewOverlay
                  stageRef={stageBoxRef}
                  videoDimensions={hasVideoSource ? videoNaturalDimensions : null}
                  cue={effectiveHardsubCue}
                  styleConfig={subtitleStyle}
                  onChangeStyle={onChangeSubtitleStyle}
                  exportAspectRatio={exportAspectRatio}
                  isPreviewPlaceholder={isPlaceholderCue}
                  activeSegmentIndex={displayedSegmentIndex}
                  totalSegments={lines.length}
                  editScope={subtitleEditScope}
                  hasSegmentOverride={hasDisplayedSegmentOverride}
                  onChangeEditScope={onChangeSubtitleEditScope}
                  onResetSegmentOverride={
                    displayedSegmentLine && onResetSegmentSubtitleStyle
                      ? () => onResetSegmentSubtitleStyle(displayedSegmentLine.id)
                      : undefined
                  }
                  onApplySegmentStyleToAll={
                    displayedSegmentLine && onApplySegmentStyleToAll
                      ? () => onApplySegmentStyleToAll(displayedSegmentLine.id)
                      : undefined
                  }
                  onNavigateSegment={handleNavigateSubtitleSegment}
                />
              ) : null}

              {/* Top-Left Compact Video Filename Pill */}
              <div className="absolute top-2 left-2 right-2 z-10 flex items-center justify-between gap-1.5 pointer-events-none">
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-950/75 backdrop-blur-md border border-white/10 text-[10px] font-semibold text-slate-100 max-w-[85%] truncate">
                  <Film className="w-3 h-3 text-cyan-400 shrink-0" aria-hidden="true" />
                  <span className="truncate">
                    {videoFileName || (hasVideoSource ? 'Video gốc' : 'Khung 9:16 Khmer')}
                  </span>
                </span>
              </div>

              {/* Synced Floating Subtitle Overlay when Hardsub is OFF (Khmer-only unless showVietnamese is ON) */}
              {activeLine && hasVideoSource && !subtitleStyle?.enabled ? (
                <div className="absolute bottom-3 left-2.5 right-2.5 z-10 pointer-events-none flex justify-center">
                  <div className="max-w-[94%] rounded-xl bg-slate-950/80 backdrop-blur-sm border border-white/10 px-3 py-1.5 text-center shadow-lg">
                    <p className="font-khmer text-xs sm:text-sm font-bold text-white leading-snug line-clamp-2">
                      {activeLine.khmerText}
                    </p>
                    {subtitleStyle?.showVietnamese && activeLine.vietnameseMeaning ? (
                      <p className="text-[11px] text-cyan-200/90 mt-0.5 line-clamp-1">
                        {activeLine.vietnameseMeaning}
                      </p>
                    ) : null}
                  </div>
                </div>
              ) : null}
            </div>
          );
        })()}
      </div>

      {/* Compact Video Transport Bar — placed cleanly BELOW the video frame (never covers bottom subtitles) */}
      <div
        data-testid="step3-video-transport-bar"
        className="px-3.5 py-2.5 bg-slate-50 dark:bg-[#0D1629] border-b border-slate-200 dark:border-white/10 flex items-center gap-2"
      >
        <button
          type="button"
          data-testid="step3-stage-play-button"
          onClick={() => void handleTogglePlay()}
          disabled={!hasVideoSource && !activeTake}
          aria-label={isPlaying ? 'Tạm dừng' : 'Phát'}
          className="w-8 h-8 rounded-full bg-cyan-600 dark:bg-cyan-500 hover:bg-cyan-500 dark:hover:bg-cyan-400 disabled:opacity-40 text-white dark:text-slate-950 flex items-center justify-center shrink-0 transition-colors shadow-sm"
        >
          {isPlaying ? (
            <Pause className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
          ) : (
            <Play className="w-3.5 h-3.5 fill-current ml-0.5" aria-hidden="true" />
          )}
        </button>

        <span className="text-[11px] font-mono tabular-nums font-semibold text-slate-700 dark:text-slate-200 whitespace-nowrap shrink-0">
          {formatTimecode(currentTime)} / {formatTimecode(effectiveDuration)}
        </span>

        <input
          type="range"
          aria-label="Thanh tua video"
          min={0}
          max={effectiveDuration}
          step={0.05}
          value={Math.min(currentTime, effectiveDuration)}
          onChange={(e) => handleSeek(Number(e.target.value), true)}
          disabled={!hasVideoSource && !activeTake}
          className="flex-1 studio-slider min-w-0"
        />

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            aria-label={volume === 0 ? 'Bật tiếng xem trước' : 'Tắt tiếng xem trước'}
            onClick={() => {
              if (volume === 0) {
                setVolume(lastVolumeBeforeMuteRef.current || 95);
              } else {
                lastVolumeBeforeMuteRef.current = volume;
                setVolume(0);
              }
            }}
            className="p-1.5 rounded-lg text-slate-500 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-white/10 transition-colors"
          >
            {volume === 0 ? (
              <VolumeX className="w-3.5 h-3.5 text-slate-400" aria-hidden="true" />
            ) : (
              <Volume2 className="w-3.5 h-3.5 text-cyan-600 dark:text-cyan-400" aria-hidden="true" />
            )}
          </button>
          <input
            type="range"
            aria-label="Âm lượng phát xem trước"
            min={0}
            max={100}
            step={1}
            value={volume}
            onChange={(e) => setVolume(Number(e.target.value))}
            className="hidden sm:block w-16 studio-slider"
          />
        </div>

        {hasVideoSource && activeTake ? (
          <button
            type="button"
            data-testid="open-sync-video-preview-button"
            onClick={onOpenSyncVideoPreview}
            title="Mở trình xem đồng bộ toàn màn hình (Sync Preview)"
            aria-label="Mở trình xem đồng bộ toàn màn hình"
            className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg bg-white dark:bg-[#16213A] hover:bg-cyan-500 hover:text-slate-950 border border-slate-200 dark:border-white/15 hover:border-cyan-400 text-[11px] font-bold text-cyan-700 dark:text-cyan-200 transition-colors shrink-0"
          >
            <Maximize2 className="w-3.5 h-3.5" aria-hidden="true" />
            <span className="hidden xl:inline">Sync</span>
          </button>
        ) : null}
      </div>

      {/* Body Controls */}
      <div className={compactStageOnly ? 'p-3 space-y-2.5' : 'p-4 space-y-3.5'}>
        {/* 2. TWO PARALLEL MUTUALLY EXCLUSIVE AUDIO SOURCE TOGGLES */}
        <div
          role="radiogroup"
          aria-label="Chọn nguồn âm thanh phát xem trước"
          className="grid grid-cols-2 gap-2.5"
        >
          <button
            type="button"
            role="radio"
            aria-checked={effectiveAudioSource === 'dub'}
            data-testid="step3-audio-source-dub"
            disabled={!activeTake}
            onClick={() => handleSwitchAudioSource('dub')}
            className={`rounded-xl border px-3 py-2.5 text-left transition-all flex items-center justify-between gap-2 disabled:opacity-50 disabled:cursor-not-allowed ${
              effectiveAudioSource === 'dub'
                ? 'bg-cyan-50 dark:bg-cyan-500/12 border-cyan-500 dark:border-cyan-400/70 shadow-[0_0_16px_rgba(34,211,238,0.14)]'
                : 'bg-slate-50 dark:bg-[#16213A]/70 border-slate-200 dark:border-white/10 hover:border-slate-300 dark:hover:border-white/25'
            }`}
          >
            <div className="min-w-0">
              <div className="text-xs font-bold text-slate-900 dark:text-white truncate">
                Bản lồng tiếng (Khmer)
              </div>
              <div
                className={`text-[10px] font-semibold mt-0.5 ${
                  effectiveAudioSource === 'dub'
                    ? 'text-cyan-700 dark:text-cyan-300'
                    : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                {!activeTake
                  ? 'Chưa tạo bản thu'
                  : effectiveAudioSource === 'dub'
                    ? '• Đang bật'
                    : '• Tắt'}
              </div>
            </div>
            <span
              aria-hidden="true"
              className={`relative inline-flex h-4.5 w-8 shrink-0 items-center rounded-full border transition-colors ${
                effectiveAudioSource === 'dub'
                  ? 'bg-cyan-500 border-cyan-400'
                  : 'bg-slate-300 dark:bg-slate-700 border-slate-300 dark:border-slate-600'
              }`}
            >
              <span
                className={`inline-block h-3 w-3 rounded-full bg-white transition-transform ${
                  effectiveAudioSource === 'dub' ? 'translate-x-4' : 'translate-x-0.5'
                }`}
              />
            </span>
          </button>

          <button
            type="button"
            role="radio"
            aria-checked={effectiveAudioSource === 'original'}
            data-testid="step3-audio-source-original"
            disabled={!hasVideoSource}
            onClick={() => handleSwitchAudioSource('original')}
            className={`rounded-xl border px-3 py-2.5 text-left transition-all flex items-center justify-between gap-2 disabled:opacity-50 disabled:cursor-not-allowed ${
              effectiveAudioSource === 'original' && hasVideoSource
                ? 'bg-emerald-50 dark:bg-emerald-500/12 border-emerald-500 dark:border-emerald-400/70'
                : 'bg-slate-50 dark:bg-[#16213A]/70 border-slate-200 dark:border-white/10 hover:border-slate-300 dark:hover:border-white/25'
            }`}
          >
            <div className="min-w-0">
              <div className="text-xs font-bold text-slate-900 dark:text-white truncate">
                Video gốc
              </div>
              <div
                className={`text-[10px] font-semibold mt-0.5 ${
                  effectiveAudioSource === 'original' && hasVideoSource
                    ? 'text-emerald-700 dark:text-emerald-300'
                    : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                {!hasVideoSource
                  ? 'Chưa có Video'
                  : effectiveAudioSource === 'original'
                    ? '• Đang bật'
                    : '• Tắt'}
              </div>
            </div>
            <span
              aria-hidden="true"
              className={`relative inline-flex h-4.5 w-8 shrink-0 items-center rounded-full border transition-colors ${
                effectiveAudioSource === 'original' && hasVideoSource
                  ? 'bg-emerald-500 border-emerald-400'
                  : 'bg-slate-300 dark:bg-slate-700 border-slate-300 dark:border-slate-600'
              }`}
            >
              <span
                className={`inline-block h-3 w-3 rounded-full bg-white transition-transform ${
                  effectiveAudioSource === 'original' && hasVideoSource
                    ? 'translate-x-4'
                    : 'translate-x-0.5'
                }`}
              />
            </span>
          </button>
        </div>

        {/* 2b. INSTANT HARDSUB TOGGLE & QUICK PRESET STRIP RIGHT UNDER PREVIEW */}
        {subtitleStyle && onChangeSubtitleStyle ? (
          <div
            data-testid="preview-hardsub-card"
            className={`rounded-xl border transition-colors p-2.5 space-y-2 ${
              subtitleStyle.enabled
                ? 'bg-cyan-50/60 dark:bg-cyan-500/10 border-cyan-400/70 dark:border-cyan-400/45 shadow-[0_0_16px_rgba(34,211,238,0.1)]'
                : 'bg-slate-50 dark:bg-[#16213A]/70 border-slate-200 dark:border-white/10'
            }`}
          >
            <button
              type="button"
              role="switch"
              aria-checked={subtitleStyle.enabled}
              data-testid="preview-hardsub-toggle"
              onClick={() =>
                onChangeSubtitleStyle({ enabled: !subtitleStyle.enabled })
              }
              className="w-full flex items-center justify-between gap-2 text-left"
            >
              <div className="flex items-center gap-2 min-w-0">
                <Subtitles
                  className={`w-4 h-4 shrink-0 ${
                    subtitleStyle.enabled
                      ? 'text-cyan-600 dark:text-[#22D3EE]'
                      : 'text-slate-500 dark:text-slate-400'
                  }`}
                  aria-hidden="true"
                />
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="text-xs font-bold text-slate-900 dark:text-white truncate">
                      Phụ đề cứng (Hardsub)
                    </span>
                    {subtitleStyle.enabled && effectiveControlsStyle ? (
                      <span
                        className={`px-1.5 py-0.5 rounded text-[9px] font-extrabold whitespace-nowrap ${
                          subtitleEditScope === 'segment'
                            ? 'bg-amber-500/20 text-amber-800 dark:text-amber-300'
                            : 'bg-cyan-500/20 text-cyan-800 dark:text-[#22D3EE]'
                        }`}
                      >
                        {SUBTITLE_PRESET_META[effectiveControlsStyle.preset].label}
                      </span>
                    ) : null}
                  </div>
                  <div
                    className={`text-[10px] font-semibold mt-0.5 truncate ${
                      subtitleStyle.enabled
                        ? 'text-cyan-700 dark:text-cyan-300'
                        : 'text-slate-500 dark:text-slate-400'
                    }`}
                  >
                    {subtitleStyle.enabled
                      ? '• Đang bật — kéo trực tiếp khung chữ & 4 mép trên video'
                      : '• Đang tắt — bật nhanh để chọn mẫu che sub gốc'}
                  </div>
                </div>
              </div>
              <span
                aria-hidden="true"
                className={`relative inline-flex h-4.5 w-8 shrink-0 items-center rounded-full border transition-colors ${
                  subtitleStyle.enabled
                    ? 'bg-cyan-500 border-cyan-400'
                    : 'bg-slate-300 dark:bg-slate-700 border-slate-300 dark:border-slate-600'
                }`}
              >
                <span
                  className={`inline-block h-3 w-3 rounded-full bg-white transition-transform ${
                    subtitleStyle.enabled ? 'translate-x-4' : 'translate-x-0.5'
                  }`}
                />
              </span>
            </button>

            {subtitleStyle.enabled && effectiveControlsStyle ? (
              <div
                data-testid="preview-hardsub-quick-strip"
                className="pt-2 border-t border-cyan-200/70 dark:border-white/10 space-y-2"
              >
                {/* Scope Status Row: "Áp dụng: Tất cả câu" vs "Áp dụng riêng: Câu #N" */}
                {onChangeSubtitleEditScope ? (
                  <div
                    data-testid="preview-hardsub-scope-row"
                    className={`flex flex-wrap items-center justify-between gap-1.5 rounded-lg px-2 py-1.5 border ${
                      subtitleEditScope === 'segment'
                        ? 'bg-amber-500/12 border-amber-500/45'
                        : 'bg-white/80 dark:bg-[#0D1629] border-slate-200 dark:border-white/10'
                    }`}
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        data-testid="preview-hardsub-scope-label"
                        className={`text-[10px] font-extrabold ${
                          subtitleEditScope === 'segment'
                            ? 'text-amber-800 dark:text-amber-300'
                            : 'text-cyan-800 dark:text-[#22D3EE]'
                        }`}
                      >
                        {subtitleEditScope === 'segment'
                          ? `Áp dụng riêng: Câu #${displayedSegmentIndex}`
                          : 'Áp dụng: Tất cả câu'}
                      </span>

                      <div className="inline-flex items-center rounded bg-slate-200/70 dark:bg-white/10 p-0.5">
                        <button
                          type="button"
                          onClick={() => onChangeSubtitleEditScope('global')}
                          className={`px-1.5 py-0.5 rounded text-[9px] font-bold transition-colors ${
                            subtitleEditScope === 'global'
                              ? 'bg-cyan-600 dark:bg-[#22D3EE] text-white dark:text-slate-950'
                              : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                          }`}
                        >
                          Tất cả câu
                        </button>
                        <button
                          type="button"
                          onClick={() => onChangeSubtitleEditScope('segment')}
                          className={`px-1.5 py-0.5 rounded text-[9px] font-bold transition-colors ${
                            subtitleEditScope === 'segment'
                              ? 'bg-[#F59E0B] text-slate-950'
                              : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                          }`}
                        >
                          Chỉ câu #{displayedSegmentIndex}
                        </button>
                      </div>

                      {lines.length > 1 ? (
                        <div className="inline-flex items-center gap-0.5">
                          <button
                            type="button"
                            data-testid="preview-segment-prev"
                            aria-label="Câu thoại trước"
                            onClick={() => handleNavigateSubtitleSegment(-1)}
                            className="px-1.5 py-0.5 rounded bg-slate-200/80 dark:bg-white/10 hover:bg-slate-300 dark:hover:bg-white/20 text-[10px] font-bold text-slate-700 dark:text-slate-200"
                          >
                            &lt;
                          </button>
                          <button
                            type="button"
                            data-testid="preview-segment-next"
                            aria-label="Câu thoại tiếp theo"
                            onClick={() => handleNavigateSubtitleSegment(1)}
                            className="px-1.5 py-0.5 rounded bg-slate-200/80 dark:bg-white/10 hover:bg-slate-300 dark:hover:bg-white/20 text-[10px] font-bold text-slate-700 dark:text-slate-200"
                          >
                            &gt;
                          </button>
                        </div>
                      ) : null}
                    </div>

                    {displayedSegmentLine &&
                    (subtitleEditScope === 'segment' || hasDisplayedSegmentOverride) ? (
                      <div className="flex items-center gap-1">
                        {hasDisplayedSegmentOverride && onResetSegmentSubtitleStyle ? (
                          <button
                            type="button"
                            data-testid="preview-reset-segment-style"
                            onClick={() =>
                              onResetSegmentSubtitleStyle(displayedSegmentLine.id)
                            }
                            className="px-1.5 py-0.5 rounded bg-amber-500/20 hover:bg-amber-500/35 border border-amber-500/40 text-[9px] font-bold text-amber-800 dark:text-amber-200 transition-colors whitespace-nowrap"
                          >
                            Đặt lại theo chung
                          </button>
                        ) : null}
                        {onApplySegmentStyleToAll ? (
                          <button
                            type="button"
                            data-testid="preview-apply-segment-to-all"
                            onClick={() =>
                              onApplySegmentStyleToAll(displayedSegmentLine.id)
                            }
                            className="px-1.5 py-0.5 rounded bg-cyan-500/18 hover:bg-cyan-500/30 border border-cyan-500/40 text-[9px] font-bold text-cyan-800 dark:text-cyan-200 transition-colors whitespace-nowrap"
                          >
                            Áp dụng cho tất cả
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {/* 6 Quick Subtitle Presets */}
                <div className="flex flex-wrap items-center gap-1">
                  {QUICK_SUBTITLE_PRESETS.map((presetId) => {
                    const meta = SUBTITLE_PRESET_META[presetId];
                    const active = effectiveControlsStyle.preset === presetId;
                    return (
                      <button
                        key={presetId}
                        type="button"
                        data-testid={`preview-hardsub-preset-${presetId}`}
                        aria-pressed={active}
                        onClick={() =>
                          onSelectSubtitlePreset
                            ? onSelectSubtitlePreset(presetId)
                            : onChangeSubtitleStyle({
                                preset: presetId,
                                bgOpacity: meta.defaultBgOpacity,
                                showVietnamese: meta.defaultShowVietnamese,
                              })
                        }
                        className={`px-2 py-1 rounded-md text-[10px] font-bold border transition-colors whitespace-nowrap ${
                          active
                            ? subtitleEditScope === 'segment'
                              ? 'bg-[#F59E0B] text-slate-950 border-[#F59E0B]'
                              : 'bg-cyan-600 dark:bg-[#22D3EE] text-white dark:text-slate-950 border-cyan-600 dark:border-[#22D3EE]'
                            : 'bg-white dark:bg-[#0D1629] text-slate-700 dark:text-slate-200 border-slate-200 dark:border-white/10 hover:border-cyan-400/60'
                        }`}
                      >
                        {meta.label}
                      </button>
                    );
                  })}
                </div>

                {/* Compact Text Color & Background Color Swatches + Native Color Inputs */}
                <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                  <div className="flex items-center gap-1">
                    <span className="text-[10px] font-semibold text-slate-600 dark:text-slate-300 mr-0.5">
                      Màu chữ
                    </span>
                    {SUBTITLE_TEXT_COLOR_SWATCHES.map((hex) => {
                      const active =
                        effectiveControlsStyle.textColor.toUpperCase() === hex;
                      return (
                        <button
                          key={hex}
                          type="button"
                          data-testid={`preview-text-swatch-${hex.slice(1)}`}
                          aria-label={`Chọn màu chữ ${hex}`}
                          onClick={() => onChangeSubtitleStyle({ textColor: hex })}
                          style={{ backgroundColor: hex }}
                          className={`w-4 h-4 rounded-full border transition-transform ${
                            active
                              ? 'ring-2 ring-offset-1 ring-cyan-400 dark:ring-offset-[#0D1629] scale-110 border-white'
                              : 'border-slate-400/70 hover:scale-105'
                          }`}
                        />
                      );
                    })}
                    <input
                      type="color"
                      data-testid="preview-text-color-picker"
                      aria-label="Chọn màu chữ tùy chỉnh"
                      value={effectiveControlsStyle.textColor}
                      onChange={(e) =>
                        onChangeSubtitleStyle({
                          textColor: e.target.value.toUpperCase(),
                        })
                      }
                      className="w-4.5 h-4.5 p-0 border border-slate-300 dark:border-white/20 rounded cursor-pointer bg-transparent"
                    />
                  </div>

                  <div className="flex items-center gap-1">
                    <span className="text-[10px] font-semibold text-slate-600 dark:text-slate-300 mr-0.5">
                      Màu nền
                    </span>
                    {SUBTITLE_BG_COLOR_SWATCHES.map((hex) => {
                      const active =
                        effectiveControlsStyle.bgColor.toUpperCase() === hex &&
                        (SUBTITLE_PRESET_META[effectiveControlsStyle.preset]
                          .usesBackgroundBox ||
                          effectiveControlsStyle.bgOpacity > 0.01);
                      return (
                        <button
                          key={hex}
                          type="button"
                          data-testid={`preview-bg-swatch-${hex.slice(1)}`}
                          aria-label={`Chọn màu nền ${hex}`}
                          onClick={() => onChangeSubtitleStyle({ bgColor: hex })}
                          style={{ backgroundColor: hex }}
                          className={`w-4 h-4 rounded-full border transition-transform ${
                            active
                              ? 'ring-2 ring-offset-1 ring-amber-400 dark:ring-offset-[#0D1629] scale-110 border-white'
                              : 'border-slate-400/70 hover:scale-105'
                          }`}
                        />
                      );
                    })}
                    <input
                      type="color"
                      data-testid="preview-bg-color-picker"
                      aria-label="Chọn màu nền tùy chỉnh"
                      value={effectiveControlsStyle.bgColor}
                      onChange={(e) =>
                        onChangeSubtitleStyle({
                          bgColor: e.target.value.toUpperCase(),
                        })
                      }
                      className="w-4.5 h-4.5 p-0 border border-slate-300 dark:border-white/20 rounded cursor-pointer bg-transparent"
                    />
                  </div>
                </div>

                {/* Compact Background Opacity Slider + Compact Vietnamese Toggle */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  {SUBTITLE_PRESET_META[effectiveControlsStyle.preset]
                    .usesBackgroundBox || effectiveControlsStyle.bgOpacity > 0.01 ? (
                    <div className="flex items-center gap-1.5 flex-1 min-w-[155px]">
                      <span className="text-[10px] font-semibold text-slate-600 dark:text-slate-300 whitespace-nowrap">
                        Độ đục nền
                      </span>
                      <input
                        type="range"
                        data-testid="preview-hardsub-opacity-slider"
                        aria-label="Độ đục nền phụ đề"
                        min={0}
                        max={100}
                        step={5}
                        value={Math.round(effectiveControlsStyle.bgOpacity * 100)}
                        onChange={(e) =>
                          onChangeSubtitleStyle({
                            bgOpacity: Number(e.target.value) / 100,
                          })
                        }
                        className="flex-1 studio-slider min-w-[60px]"
                      />
                      <span className="text-[10px] font-mono font-bold text-cyan-700 dark:text-[#22D3EE] w-8 text-right shrink-0">
                        {Math.round(effectiveControlsStyle.bgOpacity * 100)}%
                      </span>
                    </div>
                  ) : (
                    <span className="text-[10px] text-slate-500 dark:text-slate-400">
                      Chữ viền nổi (không nền)
                    </span>
                  )}

                  <button
                    type="button"
                    role="switch"
                    aria-checked={effectiveControlsStyle.showVietnamese}
                    data-testid="preview-hardsub-vietnamese-toggle"
                    onClick={() =>
                      onChangeSubtitleStyle({
                        showVietnamese: !effectiveControlsStyle.showVietnamese,
                      })
                    }
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold border transition-colors whitespace-nowrap shrink-0 ${
                      effectiveControlsStyle.showVietnamese
                        ? 'bg-cyan-500/18 border-cyan-400/70 text-cyan-800 dark:text-[#22D3EE]'
                        : 'bg-white dark:bg-[#0D1629] border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-300 hover:border-cyan-400/50'
                    }`}
                  >
                    <span>Tiếng Việt:</span>
                    <strong>{effectiveControlsStyle.showVietnamese ? 'Bật' : 'Tắt'}</strong>
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        ) : null}

        {/* 3. COMPACT 1-LINE MIXER SUMMARY + COLLAPSIBLE MIXER DRAWER */}
        {!compactStageOnly ? (
          <div className="rounded-xl bg-slate-50 dark:bg-[#0B1120] border border-slate-200 dark:border-white/10 overflow-hidden">
            <div className="px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-[11px]">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-slate-600 dark:text-slate-300 min-w-0">
                <span className="font-bold text-slate-800 dark:text-slate-100">
                  Cài đặt âm lượng:
                </span>
                <span>
                  Âm lượng gốc (
                  <strong className="font-mono text-emerald-700 dark:text-emerald-300">
                    {Math.round(mixerSettings.originalAudioVolume)}%
                  </strong>
                  )
                </span>
                <span className="text-slate-400">|</span>
                <span>
                  Giảm âm khi lồng tiếng (
                  <strong className="font-mono text-cyan-700 dark:text-cyan-300">
                    {Math.round(mixerSettings.originalSpeechDuckLevel)}%
                  </strong>
                  )
                </span>
                <span className="text-slate-400">|</span>
                <span>
                  Nhạc nền BGM:{' '}
                  <strong className="text-slate-800 dark:text-white">{bgmLabel}</strong>
                </span>
              </div>

              {mixerDrawerContent ? (
                <button
                  type="button"
                  data-testid="toggle-step3-mixer-drawer"
                  onClick={() => setIsMixerOpen((v) => !v)}
                  aria-expanded={isMixerOpen}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white dark:bg-[#16213A] hover:bg-slate-100 dark:hover:bg-[#1d2c4d] border border-slate-200 dark:border-white/15 text-[11px] font-bold text-cyan-700 dark:text-cyan-300 transition-colors whitespace-nowrap shrink-0"
                >
                  <SlidersHorizontal className="w-3 h-3" aria-hidden="true" />
                  <span>Tùy chỉnh Mixer</span>
                  {isMixerOpen ? (
                    <ChevronUp className="w-3 h-3" aria-hidden="true" />
                  ) : (
                    <ChevronDown className="w-3 h-3" aria-hidden="true" />
                  )}
                </button>
              ) : null}
            </div>

            {isMixerOpen && mixerDrawerContent ? (
              <div className="border-t border-slate-200 dark:border-white/10 p-3 bg-white dark:bg-[#111A2E]">
                {mixerDrawerContent}
              </div>
            ) : null}
          </div>
        ) : null}

        {/* 4. VISUAL 2-TRACK WAVEFORM BOX (collapsed in compact Hardsub mode to keep preview + controls visible together) */}
        {!(compactStageOnly && subtitleStyle?.enabled) ? (
          <div className="rounded-xl bg-slate-50 dark:bg-[#0B1120] border border-slate-200 dark:border-white/10 p-3 space-y-2.5">
            {/* Track 1: Original Audio & BGM */}
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[10px] font-semibold">
                <span className="text-slate-600 dark:text-slate-300">
                  Track 1: Nhạc nền &amp; Tiếng gốc
                </span>
                <span className="font-mono text-slate-400 dark:text-slate-500">
                  {mixerSettings.keepOriginalVideoAudio
                    ? `${Math.round(mixerSettings.originalAudioVolume)}% / ${Math.round(mixerSettings.originalSpeechDuckLevel)}%`
                    : 'Đã tắt gốc'}
                </span>
              </div>
              <div className="flex items-end gap-0.5 h-6 px-1 rounded-lg bg-slate-200/60 dark:bg-[#16213A]/80 py-1">
                {DEFAULT_TRACK1_BARS.map((h, i) => {
                  const passed = i / DEFAULT_TRACK1_BARS.length <= progressRatio;
                  return (
                    <span
                      key={i}
                      style={{ height: `${h}%` }}
                      className={`flex-1 rounded-full transition-colors ${
                        passed
                          ? 'bg-indigo-500 dark:bg-sky-400/80'
                          : 'bg-slate-400/70 dark:bg-slate-600/80'
                      }`}
                    />
                  );
                })}
              </div>
            </div>

            {/* Track 2: Khmer AI Voice Over */}
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[10px] font-semibold">
                <span className="text-cyan-700 dark:text-cyan-300">
                  Track 2: Lồng tiếng Khmer ({lines.length} câu)
                </span>
                <span className="font-mono text-cyan-600 dark:text-cyan-400">
                  {activeTake ? activeTake.duration : 'Chờ tạo giọng'}
                </span>
              </div>
              <div className="flex items-end gap-0.5 h-7 px-1 rounded-lg bg-cyan-500/8 dark:bg-cyan-500/10 border border-cyan-500/20 py-1">
                {track2Bars.map((h, i) => {
                  const passed = i / track2Bars.length <= progressRatio;
                  return (
                    <span
                      key={i}
                      style={{ height: `${h}%` }}
                      className={`flex-1 rounded-full transition-colors ${
                        activeTake
                          ? passed
                            ? 'bg-cyan-500 dark:bg-cyan-300'
                            : 'bg-cyan-600/55 dark:bg-cyan-500/60'
                          : 'bg-cyan-500/25 dark:bg-cyan-500/20'
                      }`}
                    />
                  );
                })}
              </div>
            </div>
          </div>
        ) : null}

        {/* 5. TWO SIDE-BY-SIDE PRIMARY ACTION BUTTONS */}
        {!compactStageOnly ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-0.5">
            {/* Left CTA: Render Mix (Cyan -> Emerald) */}
            <button
              type="button"
              data-testid="step3-render-mix-button"
              onClick={onRenderMix}
              disabled={isRendering || !canRender || isCreationLocked}
              className="flex flex-col items-center justify-center gap-0.5 px-4 py-3 rounded-xl bg-gradient-to-r from-cyan-500 to-emerald-500 hover:from-cyan-400 hover:to-emerald-400 disabled:opacity-50 disabled:cursor-not-allowed text-slate-950 font-extrabold shadow-lg shadow-cyan-500/20 transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400"
            >
              <span className="inline-flex items-center gap-1.5 text-xs sm:text-sm">
                {isRendering ? (
                  <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Mic className="w-4 h-4" aria-hidden="true" />
                )}
                <span>{isRendering ? 'Đang tạo lồng tiếng...' : 'Tạo lồng tiếng & Mix'}</span>
              </span>
              <span className="text-[10px] font-bold text-slate-950/75 truncate max-w-full">
                {isRendering
                  ? renderStatusMessage || 'Đang xử lý...'
                  : activeTake
                    ? 'Đã có bản thu • Bấm tạo lại'
                    : 'Sẵn sàng'}
              </span>
            </button>

            {/* Right CTA: Export MP4 (Amber -> Orange #F59E0B -> #EA580C) */}
            <button
              type="button"
              data-testid="step3-export-mp4-button"
              onClick={() => {
                if (!canExportMp4 && onOpenUpgradeModal) {
                  onOpenUpgradeModal();
                  return;
                }
                onExportVideo();
              }}
              disabled={!canClickExport && canExportMp4}
              className="flex flex-col items-center justify-center gap-0.5 px-4 py-3 rounded-xl bg-gradient-to-r from-[#F59E0B] to-[#EA580C] hover:from-amber-400 hover:to-orange-500 disabled:opacity-50 disabled:cursor-not-allowed text-slate-950 font-extrabold shadow-lg shadow-orange-500/25 transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
            >
              <span className="inline-flex items-center gap-1.5 text-xs sm:text-sm">
                {isExportingVideo ? (
                  <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Download className="w-4 h-4" aria-hidden="true" />
                )}
                <span>
                  {isExportingVideo
                    ? `Đang xuất MP4 (${exportProgressPercent}%)`
                    : 'Ghép & Xuất Video (.MP4)'}
                </span>
              </span>
              <span className="text-[10px] font-bold text-slate-950/75 truncate max-w-full">
                {isExportingVideo
                  ? exportProgressLabel || 'Đang đóng gói...'
                  : !hasVideoSource
                    ? 'Cần tải Video ở Bước 1'
                    : !activeTake
                      ? 'Tạo lồng tiếng trước'
                      : 'Sẵn sàng xuất'}
              </span>
            </button>
          </div>
        ) : null}

        {/* Emerald Status Line */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-[11px]">
          <span className="inline-flex items-center gap-1.5 font-semibold text-emerald-700 dark:text-emerald-300">
            {activeTake ? (
              <>
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span>
                  Đã đồng bộ 100%
                  {isAdmin && hasVocalRemovalApi ? ' • AI Demucs' : ''}
                </span>
              </>
            ) : (
              <>
                <Sparkles className="w-3.5 h-3.5 text-cyan-600 dark:text-cyan-400 shrink-0" aria-hidden="true" />
                <span className="text-slate-600 dark:text-slate-300">
                  Sẵn sàng tổng hợp {lines.length} câu thoại tiếng Khmer
                </span>
              </>
            )}
          </span>

          {hasVideoSource && activeTake ? (
            <button
              type="button"
              onClick={onOpenSyncVideoPreview}
              className="text-cyan-700 dark:text-cyan-300 hover:underline font-semibold"
            >
              Mở trình xem đồng bộ →
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
};
