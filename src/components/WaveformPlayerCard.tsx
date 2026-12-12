import React, { useEffect, useRef, useState } from 'react';
import { Download, Film, Pause, Play } from 'lucide-react';
import type { RecordingTake, ThemeMode } from '../types';
import { formatTimecode } from '../utils/scriptHelpers';
import { sanitizeWavDownloadFilename } from '../utils/recordingHistoryHelpers';

export interface WaveformPlaySignal {
  takeId: string;
  seq: number;
  action: 'play' | 'pause' | 'toggle';
}

interface WaveformPlayerCardProps {
  take: RecordingTake;
  theme: ThemeMode;
  hasVideoSource?: boolean;
  onOpenSyncVideoPreview?: () => void;
  externalPlaySignal?: WaveformPlaySignal | null;
  onPlaybackStateChange?: (takeId: string, isPlaying: boolean) => void;
}

export const WaveformPlayerCard: React.FC<WaveformPlayerCardProps> = ({
  take,
  theme,
  hasVideoSource,
  onOpenSyncVideoPreview,
  externalPlaySignal,
  onPlaybackStateChange,
}) => {
  const [trackMode, setTrackMode] = useState<'mixed' | 'voice'>('mixed');
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(take.durationSec);
  const [resizeTick, setResizeTick] = useState(0);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const lastHandledSeqRef = useRef<number>(0);
  const onPlaybackChangeRef = useRef(onPlaybackStateChange);
  onPlaybackChangeRef.current = onPlaybackStateChange;

  const hasVoiceOnly = Boolean(take.voiceOnlyWavUrl);
  const effectiveTrackMode: 'mixed' | 'voice' =
    trackMode === 'voice' && hasVoiceOnly ? 'voice' : 'mixed';
  const activeUrl =
    effectiveTrackMode === 'mixed' ? take.mixedWavUrl : take.voiceOnlyWavUrl;
  const rawPeaks =
    effectiveTrackMode === 'mixed' ? take.mixedPeaks : take.voicePeaks;
  const activePeaks = Array.isArray(rawPeaks) ? rawPeaks : [];

  useEffect(() => {
    setIsPlaying(false);
    setCurrentTime(0);
    setDuration(take.durationSec);
    onPlaybackChangeRef.current?.(take.id, false);
  }, [take.id, effectiveTrackMode, take.durationSec]);

  useEffect(() => {
    return () => {
      onPlaybackChangeRef.current?.(take.id, false);
    };
  }, [take.id]);

  // Handle external Play / Pause / Toggle commands triggered from the History cards
  useEffect(() => {
    if (!externalPlaySignal) return;
    if (externalPlaySignal.seq === lastHandledSeqRef.current) return;

    const audio = audioRef.current;
    if (!audio) return;

    if (externalPlaySignal.action === 'pause') {
      lastHandledSeqRef.current = externalPlaySignal.seq;
      audio.pause();
      return;
    }

    if (externalPlaySignal.takeId !== take.id || !activeUrl) return;
    lastHandledSeqRef.current = externalPlaySignal.seq;

    if (externalPlaySignal.action === 'toggle') {
      if (!audio.paused) {
        audio.pause();
      } else {
        audio.play().catch(() => {
          setIsPlaying(false);
          onPlaybackChangeRef.current?.(take.id, false);
        });
      }
      return;
    }

    // action === 'play'
    audio.currentTime = 0;
    audio.play().catch(() => {
      setIsPlaying(false);
      onPlaybackChangeRef.current?.(take.id, false);
    });
  }, [externalPlaySignal, take.id, activeUrl]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setResizeTick((t) => t + 1));
    ro.observe(canvas);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    const width = canvas.clientWidth || 380;
    const height = canvas.clientHeight || 68;
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
    ctx.scale(dpr, dpr);

    ctx.clearRect(0, 0, width, height);

    const bars = activePeaks.length > 0 ? activePeaks : [0.2, 0.4, 0.6, 0.3];
    const progressRatio = duration > 0 ? Math.min(1, currentTime / duration) : 0;
    const gap = 2;
    const barWidth = Math.max(2, (width - gap * (bars.length - 1)) / bars.length);
    const centerY = height / 2;

    const activeColor = theme === 'dark' ? '#F59E0B' : '#0891B2';
    const idleColor = theme === 'dark' ? '#334155' : '#CBD5E1';
    const playheadColor = theme === 'dark' ? '#FDE68A' : '#0F172A';

    bars.forEach((peak, idx) => {
      const x = idx * (barWidth + gap);
      const barH = Math.max(4, peak * (height - 12));
      const barRatio = idx / bars.length;
      ctx.fillStyle = barRatio <= progressRatio ? activeColor : idleColor;
      ctx.beginPath();
      ctx.roundRect(x, centerY - barH / 2, barWidth, barH, 1.5);
      ctx.fill();
    });

    const playheadX = progressRatio * width;
    ctx.fillStyle = playheadColor;
    ctx.fillRect(Math.max(0, playheadX - 0.75), 2, 1.5, height - 4);
  }, [activePeaks, currentTime, duration, theme, resizeTick]);

  const togglePlay = () => {
    const audio = audioRef.current;
    if (!audio || !activeUrl) return;
    if (isPlaying) {
      audio.pause();
    } else {
      audio.play().catch(() => {
        setIsPlaying(false);
        onPlaybackChangeRef.current?.(take.id, false);
      });
    }
  };

  const handleSeek = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const audio = audioRef.current;
    const canvas = canvasRef.current;
    if (!audio || !canvas || duration <= 0) return;
    const rect = canvas.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    audio.currentTime = ratio * duration;
    setCurrentTime(audio.currentTime);
  };

  const mixDownloadName = sanitizeWavDownloadFilename(take.title, 'mix');
  const voiceDownloadName = sanitizeWavDownloadFilename(take.title, 'voice');

  return (
    <div
      data-testid="waveform-player-card"
      className="rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-white/10 p-3.5 space-y-3"
    >
      <audio
        ref={audioRef}
        src={activeUrl || undefined}
        onPlay={() => {
          setIsPlaying(true);
          onPlaybackChangeRef.current?.(take.id, true);
        }}
        onPause={() => {
          setIsPlaying(false);
          onPlaybackChangeRef.current?.(take.id, false);
        }}
        onEnded={() => {
          setIsPlaying(false);
          setCurrentTime(0);
          onPlaybackChangeRef.current?.(take.id, false);
        }}
        onLoadedMetadata={(e) => {
          const el = e.currentTarget;
          if (Number.isFinite(el.duration) && el.duration > 0) {
            setDuration(el.duration);
          }
        }}
        onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
      />

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          <p
            data-testid="active-take-title"
            className="text-xs font-bold text-slate-900 dark:text-slate-100 truncate"
          >
            {take.title}
          </p>
          <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
            {take.createdAt} · {take.voiceMode === 'single' ? '1 giọng' : '2 giọng'} · {take.lineCount} đoạn · {take.bgmLabel}
          </p>
        </div>

        {/* Mix vs Voice-only switcher */}
        <div
          className="inline-flex items-center p-0.5 rounded-lg bg-slate-200/80 dark:bg-slate-900 border border-slate-200 dark:border-white/10 shrink-0"
          role="tablist"
          aria-label="Chọn bản nghe thử"
        >
          <button
            type="button"
            role="tab"
            aria-selected={effectiveTrackMode === 'mixed'}
            onClick={() => setTrackMode('mixed')}
            className={`px-2 py-1 rounded-md text-[11px] font-semibold transition-colors whitespace-nowrap ${
              effectiveTrackMode === 'mixed'
                ? 'bg-white dark:bg-amber-500 text-slate-900 dark:text-slate-950 shadow-xs'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
            }`}
          >
            Bản Mix
          </button>
          {hasVoiceOnly ? (
            <button
              type="button"
              role="tab"
              aria-selected={effectiveTrackMode === 'voice'}
              onClick={() => setTrackMode('voice')}
              className={`px-2 py-1 rounded-md text-[11px] font-semibold transition-colors whitespace-nowrap ${
                effectiveTrackMode === 'voice'
                  ? 'bg-white dark:bg-amber-500 text-slate-900 dark:text-slate-950 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              Chỉ giọng đọc
            </button>
          ) : null}
        </div>
      </div>

      {/* Waveform Canvas */}
      <div className="space-y-2">
        <canvas
          ref={canvasRef}
          onClick={handleSeek}
          data-testid="waveform-canvas"
          aria-label="Sóng âm bản thu — bấm để tua"
          className="w-full h-[68px] rounded-lg bg-white dark:bg-slate-950 border border-slate-200 dark:border-white/10 cursor-pointer block"
        />

        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            data-testid="waveform-play-button"
            onClick={togglePlay}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 dark:bg-slate-700 dark:hover:bg-slate-600 text-white text-xs font-semibold transition-colors whitespace-nowrap"
          >
            {isPlaying ? (
              <>
                <Pause className="w-3.5 h-3.5" aria-hidden="true" />
                Tạm dừng
              </>
            ) : (
              <>
                <Play className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
                Nghe bản thu
              </>
            )}
          </button>

          <span className="text-xs font-mono tabular-nums text-slate-600 dark:text-slate-300">
            {formatTimecode(currentTime)} / {formatTimecode(duration)}
          </span>
        </div>
      </div>

      {/* Large WAV Export & Sync Video Preview Buttons */}
      <div className="space-y-2 pt-2 border-t border-slate-200 dark:border-white/10">
        {hasVideoSource && onOpenSyncVideoPreview ? (
          <button
            type="button"
            data-testid="open-sync-video-preview-button"
            onClick={() => {
              audioRef.current?.pause();
              setIsPlaying(false);
              onOpenSyncVideoPreview();
            }}
            className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-gradient-to-r from-cyan-600 to-sky-600 hover:from-cyan-500 hover:to-sky-500 dark:from-cyan-500 dark:to-sky-500 dark:hover:from-cyan-400 dark:hover:to-sky-400 text-white dark:text-slate-950 text-xs font-bold shadow-xs transition-all whitespace-nowrap"
          >
            <Film className="w-4 h-4" aria-hidden="true" />
            Xem thử khớp với Video gốc
          </button>
        ) : null}

        <a
          href={take.mixedWavUrl}
          download={mixDownloadName}
          className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold shadow-xs transition-colors whitespace-nowrap"
        >
          <Download className="w-4 h-4" aria-hidden="true" />
          Tải file hoàn chỉnh (.WAV 16-bit)
        </a>
        {hasVoiceOnly ? (
          <a
            href={take.voiceOnlyWavUrl}
            download={voiceDownloadName}
            className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-200 text-xs font-medium transition-colors whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5" aria-hidden="true" />
            Tải riêng giọng đọc (.WAV)
          </a>
        ) : null}
      </div>
    </div>
  );
};
