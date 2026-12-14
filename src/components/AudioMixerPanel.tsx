import React, { useRef } from 'react';
import {
  Check,
  Cpu,
  Gauge,
  Music,
  Play,
  Square,
  Upload,
  VolumeX,
} from 'lucide-react';
import type { CustomAudioAsset, MixerSettings, TtsModelId } from '../types';
import {
  BUILTIN_BGM_CATEGORIES,
  BUILTIN_BGM_LIST,
  normalizeLegacyBgmId,
  TTS_MODEL_OPTIONS,
} from '../data/presets';

interface AudioMixerPanelProps {
  settings: MixerSettings;
  onUpdateSettings: (patch: Partial<MixerSettings>) => void;
  customBgmList: CustomAudioAsset[];
  onUploadBgm: (file: File) => void;
  onAuditionBgm: (bgmId: string) => void;
  playingAudioKey: string | null;
  uploadError: string | null;
}

const CATEGORY_BADGE_STYLES: Record<string, string> = {
  trending_sales:
    'bg-rose-500/15 text-rose-600 dark:text-rose-300 border-rose-500/30',
  product_review:
    'bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border-cyan-500/30',
  story_lifestyle:
    'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30',
};

export const AudioMixerPanel: React.FC<AudioMixerPanelProps> = ({
  settings,
  onUpdateSettings,
  customBgmList,
  onUploadBgm,
  onAuditionBgm,
  playingAudioKey,
  uploadError,
}) => {
  const bgmInputRef = useRef<HTMLInputElement | null>(null);
  const lastPickerOpenRef = useRef<number>(0);

  const openPickerSafely = (
    ref: React.RefObject<HTMLInputElement | null>,
    e?: React.MouseEvent
  ) => {
    if (e) {
      e.preventDefault();
      e.stopPropagation();
    }
    const now = Date.now();
    if (now - lastPickerOpenRef.current < 450) return;
    lastPickerOpenRef.current = now;
    ref.current?.click();
  };

  const handleDeferredFileChange = (
    e: React.ChangeEvent<HTMLInputElement>,
    onFile: (file: File) => void
  ) => {
    const inputEl = e.currentTarget;
    const file = inputEl.files?.[0] ?? null;
    inputEl.blur();
    inputEl.value = '';
    lastPickerOpenRef.current = Date.now();
    if (typeof window !== 'undefined') {
      window.focus();
    }
    if (!file) return;
    const scheduleFrame =
      typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
        ? window.requestAnimationFrame.bind(window)
        : (cb: FrameRequestCallback) => window.setTimeout(cb, 0);
    scheduleFrame(() => {
      window.setTimeout(() => {
        onFile(file);
      }, 60);
    });
  };

  const selectedModelMeta =
    TTS_MODEL_OPTIONS.find((m) => m.id === settings.ttsModel) ?? TTS_MODEL_OPTIONS[0];

  const normalizedBgmSelection = normalizeLegacyBgmId(settings.bgmSelection);

  return (
    <section
      id="studio-mixer"
      aria-labelledby="heading-mixer"
      className="rounded-2xl bg-white dark:bg-slate-900/90 border border-slate-200 dark:border-white/10 shadow-sm dark:shadow-none p-4 space-y-4 transition-colors"
    >
      <div className="flex items-center justify-between gap-2">
        <div>
          <h2
            id="heading-mixer"
            className="text-sm font-bold text-slate-900 dark:text-slate-100"
          >
            Phòng thu &amp; Mixer
          </h2>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            Nhạc nền Auto-Ducking, tốc độ đọc &amp; Model TTS
          </p>
        </div>
      </div>

      {uploadError ? (
        <p
          role="alert"
          className="text-xs text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-500/10 border border-red-200 dark:border-red-500/30 rounded-lg px-3 py-2"
        >
          {uploadError}
        </p>
      ) : null}

      {/* Card 1: Categorized BGM Library + Quick Audition + Auto-Ducking + Volume */}
      <div className="rounded-xl bg-slate-50/80 dark:bg-slate-800/60 border border-slate-200 dark:border-white/10 p-3.5 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-800 dark:text-slate-100">
            <Music className="w-3.5 h-3.5 text-cyan-600 dark:text-amber-400" aria-hidden="true" />
            <span>Kho Nhạc nền (BGM)</span>
            <span className="text-[10px] font-medium text-slate-500 dark:text-slate-400">
              · 10 bài chuẩn bán hàng
            </span>
          </div>
          <input
            ref={bgmInputRef}
            type="file"
            accept=".mp3,.wav,audio/mpeg,audio/wav"
            className="hidden"
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => handleDeferredFileChange(e, onUploadBgm)}
          />
          <button
            type="button"
            onClick={(e) => openPickerSafely(bgmInputRef, e)}
            title="Tải file nhạc nền MP3 hoặc WAV từ máy"
            className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-700 border border-slate-200 dark:border-white/10 text-[11px] font-medium text-slate-700 dark:text-slate-200 transition-colors whitespace-nowrap"
          >
            <Upload className="w-3 h-3" aria-hidden="true" />
            Tải MP3/WAV
          </button>
        </div>

        {/* Categorized BGM Track List with Inline Quick Audition */}
        <div
          role="radiogroup"
          aria-label="Chọn nhạc nền"
          className="max-h-72 overflow-y-auto space-y-2.5 pr-1"
        >
          {/* Option: No BGM */}
          <button
            type="button"
            role="radio"
            aria-checked={normalizedBgmSelection === 'none'}
            onClick={() => onUpdateSettings({ bgmSelection: 'none' })}
            className={`w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg border text-left transition-colors ${
              normalizedBgmSelection === 'none'
                ? 'bg-cyan-50 dark:bg-amber-500/15 border-cyan-500/70 dark:border-amber-500/60'
                : 'bg-white dark:bg-slate-900/80 border-slate-200 dark:border-white/10 hover:border-slate-300 dark:hover:border-white/20'
            }`}
          >
            <div className="flex items-center gap-2 min-w-0">
              <VolumeX
                className="w-3.5 h-3.5 text-slate-400 shrink-0"
                aria-hidden="true"
              />
              <div className="min-w-0">
                <div className="text-xs font-medium text-slate-800 dark:text-slate-100 truncate">
                  Không dùng nhạc nền
                </div>
                <div className="text-[10px] text-slate-500 dark:text-slate-400 truncate">
                  Giữ nguyên giọng thu sạch
                </div>
              </div>
            </div>
            {normalizedBgmSelection === 'none' ? (
              <Check className="w-3.5 h-3.5 text-cyan-600 dark:text-amber-400 shrink-0" aria-hidden="true" />
            ) : null}
          </button>

          {/* Custom Uploaded BGM Tracks (if any) */}
          {customBgmList.length > 0 ? (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between px-0.5">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  Nhạc nền tự tải
                </span>
                <span className="text-[10px] px-1.5 py-0.5 rounded border bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/30 font-medium">
                  MP3/WAV
                </span>
              </div>
              {customBgmList.map((asset) => {
                const isSelected = normalizedBgmSelection === asset.id;
                const isPlaying = playingAudioKey === `bgm:${asset.id}`;
                return (
                  <div
                    key={asset.id}
                    className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border transition-colors ${
                      isSelected
                        ? 'bg-cyan-50 dark:bg-amber-500/15 border-cyan-500/70 dark:border-amber-500/60'
                        : 'bg-white dark:bg-slate-900/80 border-slate-200 dark:border-white/10 hover:border-slate-300 dark:hover:border-white/20'
                    }`}
                  >
                    <button
                      type="button"
                      role="radio"
                      aria-checked={isSelected}
                      onClick={() => onUpdateSettings({ bgmSelection: asset.id })}
                      className="flex-1 min-w-0 text-left"
                    >
                      <div className="text-xs font-medium text-slate-800 dark:text-slate-100 truncate">
                        {asset.name}
                      </div>
                      <div className="text-[10px] text-slate-500 dark:text-slate-400">
                        Tự tải · {asset.duration.toFixed(1)}s
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => onAuditionBgm(asset.id)}
                      aria-label={isPlaying ? `Dừng ${asset.name}` : `Nghe thử ${asset.name}`}
                      title={isPlaying ? 'Dừng nghe thử' : 'Nghe thử nhanh'}
                      className={`p-1.5 rounded-md border transition-colors shrink-0 ${
                        isPlaying
                          ? 'bg-cyan-600 dark:bg-amber-500 text-white dark:text-slate-950 border-transparent'
                          : 'bg-slate-50 dark:bg-slate-800 text-slate-700 dark:text-slate-200 border-slate-200 dark:border-white/10 hover:border-cyan-500/60 dark:hover:border-amber-500/60'
                      }`}
                    >
                      {isPlaying ? (
                        <Square className="w-3 h-3 fill-current" aria-hidden="true" />
                      ) : (
                        <Play className="w-3 h-3 fill-current" aria-hidden="true" />
                      )}
                    </button>
                  </div>
                );
              })}
            </div>
          ) : null}

          {/* 3 Built-in Categories */}
          {BUILTIN_BGM_CATEGORIES.map((category) => {
            const tracks = BUILTIN_BGM_LIST.filter((t) => t.category === category.id);
            return (
              <div key={category.id} className="space-y-1.5">
                <div className="flex items-center justify-between px-0.5 pt-0.5">
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    {category.label}
                  </span>
                  <span
                    className={`text-[10px] px-1.5 py-0.5 rounded border font-medium ${
                      CATEGORY_BADGE_STYLES[category.id] ?? ''
                    }`}
                  >
                    {category.badge}
                  </span>
                </div>

                {tracks.map((track) => {
                  const isSelected = normalizedBgmSelection === track.id;
                  const isPlaying = playingAudioKey === `bgm:${track.id}`;
                  return (
                    <div
                      key={track.id}
                      className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border transition-colors ${
                        isSelected
                          ? 'bg-cyan-50 dark:bg-amber-500/15 border-cyan-500/70 dark:border-amber-500/60'
                          : 'bg-white dark:bg-slate-900/80 border-slate-200 dark:border-white/10 hover:border-slate-300 dark:hover:border-white/20'
                      }`}
                    >
                      <button
                        type="button"
                        role="radio"
                        aria-checked={isSelected}
                        onClick={() => onUpdateSettings({ bgmSelection: track.id })}
                        className="flex-1 min-w-0 text-left"
                      >
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="text-xs font-medium text-slate-800 dark:text-slate-100 truncate">
                            {track.name}
                          </span>
                          {track.bpm ? (
                            <span className="font-mono text-[10px] text-slate-500 dark:text-slate-400 shrink-0">
                              {track.bpm} BPM
                            </span>
                          ) : null}
                        </div>
                        <div className="text-[10px] text-slate-500 dark:text-slate-400 truncate">
                          {track.mood}
                        </div>
                      </button>

                      <button
                        type="button"
                        onClick={() => onAuditionBgm(track.id)}
                        aria-label={isPlaying ? `Dừng ${track.name}` : `Nghe thử ${track.name}`}
                        title={isPlaying ? 'Dừng nghe thử' : 'Nghe thử nhanh'}
                        className={`p-1.5 rounded-md border transition-colors shrink-0 ${
                          isPlaying
                            ? 'bg-cyan-600 dark:bg-amber-500 text-white dark:text-slate-950 border-transparent'
                            : 'bg-slate-50 dark:bg-slate-800 text-slate-700 dark:text-slate-200 border-slate-200 dark:border-white/10 hover:border-cyan-500/60 dark:hover:border-amber-500/60'
                        }`}
                      >
                        {isPlaying ? (
                          <Square className="w-3 h-3 fill-current" aria-hidden="true" />
                        ) : (
                          <Play className="w-3 h-3 fill-current" aria-hidden="true" />
                        )}
                      </button>
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>

        {/* BGM Volume Slider */}
        <div className="pt-1 border-t border-slate-200/80 dark:border-white/10">
          <div className="flex items-center justify-between text-xs mb-1">
            <label htmlFor="bgm-volume-slider" className="text-slate-600 dark:text-slate-300">
              Âm lượng nhạc nền
            </label>
            <span className="font-mono tabular-nums font-semibold text-cyan-700 dark:text-amber-300">
              {settings.bgmVolume}%
            </span>
          </div>
          <input
            id="bgm-volume-slider"
            type="range"
            min={0}
            max={100}
            step={1}
            value={settings.bgmVolume}
            onChange={(e) => onUpdateSettings({ bgmVolume: Number(e.target.value) })}
            className="w-full studio-slider"
          />
        </div>

        {/* Auto-Ducking & Fade Toggles */}
        <div className="grid grid-cols-2 gap-2">
          <label className="flex items-center justify-between gap-2 rounded-lg bg-white dark:bg-slate-900/70 border border-slate-200 dark:border-white/10 px-2.5 py-1.5 cursor-pointer">
            <span className="text-[11px] font-medium text-slate-700 dark:text-slate-200 truncate">
              Fade-in/out
            </span>
            <input
              type="checkbox"
              checked={settings.fadeInOut}
              onChange={(e) => onUpdateSettings({ fadeInOut: e.target.checked })}
              className="h-3.5 w-3.5 accent-cyan-600 dark:accent-amber-500 rounded shrink-0"
            />
          </label>
          <label className="flex items-center justify-between gap-2 rounded-lg bg-white dark:bg-slate-900/70 border border-slate-200 dark:border-white/10 px-2.5 py-1.5 cursor-pointer">
            <span className="text-[11px] font-medium text-slate-700 dark:text-slate-200 truncate">
              Auto-Ducking
            </span>
            <input
              type="checkbox"
              checked={settings.autoDucking}
              onChange={(e) => onUpdateSettings({ autoDucking: e.target.checked })}
              className="h-3.5 w-3.5 accent-cyan-600 dark:accent-amber-500 rounded shrink-0"
            />
          </label>
        </div>
      </div>

      {/* Card 2: Speed, Pause & Flexible TTS Model Selector */}
      <div className="rounded-xl bg-slate-50/80 dark:bg-slate-800/60 border border-slate-200 dark:border-white/10 p-3.5 space-y-3">
        <div className="grid grid-cols-2 gap-3">
          <div>
            <div className="flex items-center justify-between text-xs mb-1">
              <label
                htmlFor="speed-slider"
                className="inline-flex items-center gap-1 text-slate-600 dark:text-slate-300"
              >
                <Gauge className="w-3 h-3 text-cyan-600 dark:text-amber-400" aria-hidden="true" />
                Tốc độ
              </label>
              <span className="font-mono tabular-nums font-semibold text-cyan-700 dark:text-amber-300">
                {Math.round(settings.playbackSpeed * 100)}%
              </span>
            </div>
            <input
              id="speed-slider"
              type="range"
              min={0.85}
              max={1.25}
              step={0.05}
              value={settings.playbackSpeed}
              onChange={(e) =>
                onUpdateSettings({ playbackSpeed: Number(e.target.value) })
              }
              className="w-full studio-slider"
            />
          </div>

          <div>
            <div className="flex items-center justify-between text-xs mb-1">
              <label htmlFor="pause-slider" className="text-slate-600 dark:text-slate-300">
                Nghỉ giữa câu
              </label>
              <span className="font-mono tabular-nums font-semibold text-cyan-700 dark:text-amber-300">
                {settings.linePauseSec.toFixed(1)}s
              </span>
            </div>
            <input
              id="pause-slider"
              type="range"
              min={0.2}
              max={1.5}
              step={0.1}
              value={settings.linePauseSec}
              onChange={(e) =>
                onUpdateSettings({ linePauseSec: Number(e.target.value) })
              }
              className="w-full studio-slider"
            />
          </div>
        </div>

        {/* TTS Model Selector Dropdown */}
        <div className="pt-2 border-t border-slate-200 dark:border-white/10 space-y-1">
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor="tts-model-select"
              className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200"
            >
              <Cpu className="w-3.5 h-3.5 text-cyan-600 dark:text-amber-400" aria-hidden="true" />
              Model TTS Gemini
            </label>
            <span className="text-[10px] text-slate-500 dark:text-slate-400">
              Đổi khi chạm hạn mức ngày
            </span>
          </div>
          <select
            id="tts-model-select"
            value={settings.ttsModel}
            onChange={(e) =>
              onUpdateSettings({ ttsModel: e.target.value as TtsModelId })
            }
            className="w-full rounded-lg bg-white dark:bg-slate-950 border border-slate-200 dark:border-white/10 px-2.5 py-1.5 text-xs text-slate-800 dark:text-slate-100 focus:outline-none focus:border-cyan-500 dark:focus:border-amber-500"
          >
            {TTS_MODEL_OPTIONS.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.label}
              </option>
            ))}
          </select>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            {selectedModelMeta.hint}
          </p>
        </div>
      </div>
    </section>
  );
};
