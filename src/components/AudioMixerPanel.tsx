import React, { useRef } from 'react';
import {
  Check,
  Cpu,
  Film,
  Gauge,
  Music,
  Play,
  Square,
  Upload,
  VolumeX,
} from 'lucide-react';
import type {
  CustomAudioAsset,
  MixerSettings,
  TtsModelId,
  VocalRemovalMode,
} from '../types';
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
  hasSourceMedia?: boolean;
  hasVocalRemovalApi?: boolean;
  isAdmin?: boolean;
  embedded?: boolean;
}

const CATEGORY_BADGE_STYLES: Record<string, string> = {
  trending_sales:
    'bg-rose-500/15 text-rose-600 dark:text-rose-300 border-rose-500/30',
  product_review:
    'bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border-cyan-500/30',
  story_lifestyle:
    'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30',
};

export const AudioMixerPanel: React.FC<AudioMixerPanelProps> = React.memo(({
  settings,
  onUpdateSettings,
  customBgmList,
  onUploadBgm,
  onAuditionBgm,
  playingAudioKey,
  uploadError,
  hasSourceMedia = false,
  hasVocalRemovalApi = false,
  isAdmin = false,
  embedded = false,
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
      className={
        embedded
          ? 'space-y-3.5 transition-colors'
          : 'rounded-2xl bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-white/10 shadow-sm dark:shadow-none p-4 space-y-4 transition-colors'
      }
    >
      {!embedded ? (
        <div className="flex items-center justify-between gap-2">
          <div>
            <h2
              id="heading-mixer"
              className="text-sm font-bold text-slate-900 dark:text-slate-100"
            >
              Phòng thu &amp; Mixer
            </h2>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              {isAdmin
                ? 'Nhạc nền Auto-Ducking, tốc độ đọc & Model TTS'
                : 'Âm thanh nền, nhạc nền & tốc độ đọc'}
            </p>
          </div>
        </div>
      ) : (
        <h2 id="heading-mixer" className="sr-only">
          Phòng thu &amp; Mixer
        </h2>
      )}

      {uploadError ? (
        <p
          role="alert"
          className="text-xs text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-500/10 border border-red-200 dark:border-red-500/30 rounded-lg px-3 py-2"
        >
          {uploadError}
        </p>
      ) : null}

      {/* Card 0 (Source Media Present): Keep Original Video Audio + Replace Speech Only */}
      {hasSourceMedia ? (
        <div
          data-testid="original-video-audio-card"
          className={`rounded-xl border p-3.5 space-y-3 transition-colors ${
            settings.keepOriginalVideoAudio
              ? 'bg-emerald-50/70 dark:bg-emerald-500/10 border-emerald-400/50 dark:border-emerald-500/35'
              : 'bg-slate-50/80 dark:bg-slate-800/60 border-slate-200 dark:border-white/10'
          }`}
        >
          <div className="flex items-start justify-between gap-2.5">
            <div className="min-w-0 flex-1">
              <label
                htmlFor="keep-original-video-audio-toggle"
                className="flex items-center gap-1.5 text-xs font-bold text-slate-900 dark:text-slate-100 cursor-pointer"
              >
                <Film
                  className={`w-3.5 h-3.5 shrink-0 ${
                    settings.keepOriginalVideoAudio
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-slate-400 dark:text-slate-500'
                  }`}
                  aria-hidden="true"
                />
                <span>
                  {isAdmin
                    ? 'Âm thanh gốc của Video (Giữ nền, thay lời thoại)'
                    : 'Giữ âm thanh nền gốc, thay lời thoại mới'}
                </span>
              </label>
              {isAdmin ? (
                <div className="mt-1 flex flex-wrap items-center gap-1.5">
                  <span
                    data-testid="vocal-removal-mode-badge"
                    className={`inline-flex items-center px-2 py-0.5 rounded-md border text-[10px] font-semibold leading-tight ${
                      hasVocalRemovalApi
                        ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/35'
                        : 'bg-cyan-500/10 text-cyan-700 dark:text-cyan-300 border-cyan-500/30'
                    }`}
                  >
                    {hasVocalRemovalApi
                      ? 'Tách giọng AI Demucs (Sạch 99%)'
                      : 'Lọc thoại trình duyệt (VAD + Stereo)'}
                  </span>
                </div>
              ) : null}
              <p className="text-[11px] text-slate-600 dark:text-slate-400 mt-1 leading-snug">
                {isAdmin
                  ? hasVocalRemovalApi
                    ? 'AI Demucs tách sạch lời thoại gốc xuyên suốt video, giữ nguyên nhạc nền & tiếng động và tự hạ xuống mức nền đã chọn khi có giọng Khmer.'
                    : 'Giữ nguyên nhạc nền & tiếng động video gốc; tự quét giọng nói thực tế (VAD 300–3200Hz), triệt kênh giữa Stereo hoặc lọc dải tần thoại để thay sạch bằng giọng Khmer.'
                  : 'Giữ lại nhạc nền và tiếng động tự nhiên của video gốc, tự động thay thế phần lời thoại bằng giọng Khmer mới.'}
              </p>
            </div>
            <button
              id="keep-original-video-audio-toggle"
              type="button"
              role="switch"
              aria-checked={settings.keepOriginalVideoAudio}
              data-testid="keep-original-audio-toggle"
              onClick={() =>
                onUpdateSettings({
                  keepOriginalVideoAudio: !settings.keepOriginalVideoAudio,
                })
              }
              className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors mt-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 ${
                settings.keepOriginalVideoAudio
                  ? 'bg-emerald-600 dark:bg-emerald-500 border-emerald-600 dark:border-emerald-400'
                  : 'bg-slate-300 dark:bg-slate-700 border-slate-300 dark:border-slate-600'
              }`}
            >
              <span
                aria-hidden="true"
                className={`pointer-events-none inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform ${
                  settings.keepOriginalVideoAudio ? 'translate-x-4' : 'translate-x-0.5'
                }`}
              />
            </button>
          </div>

          {settings.keepOriginalVideoAudio ? (
            <div className="pt-2 border-t border-emerald-500/20 dark:border-emerald-400/20 space-y-2.5">
              {/* 3-Mode Vocal Removal Selector */}
              <div className="space-y-1">
                <div className="flex items-center justify-between text-xs">
                  <span className="text-slate-700 dark:text-slate-200 font-medium">
                    Chế độ tách giọng gốc
                  </span>
                  <span className="text-[10px] text-emerald-700 dark:text-emerald-300 font-medium">
                    {(settings.vocalRemovalMode ?? 'auto') === 'auto'
                      ? 'Tiết kiệm GPU'
                      : (settings.vocalRemovalMode ?? 'auto') === 'demucs'
                        ? 'Chất lượng cao nhất'
                        : '0đ · Tức thì'}
                  </span>
                </div>
                <div
                  role="radiogroup"
                  aria-label="Chọn chế độ tách giọng gốc"
                  data-testid="vocal-removal-mode-selector"
                  className="grid grid-cols-3 gap-1 p-1 rounded-lg bg-white/80 dark:bg-slate-900/70 border border-slate-200 dark:border-white/10"
                >
                  {(
                    [
                      {
                        id: 'auto' as VocalRemovalMode,
                        label: 'Tự động thông minh',
                        hint: 'Tự bỏ qua AI Demucs khi video thuần giọng nói không nhạc nền (tiết kiệm 50–70% GPU).',
                      },
                      {
                        id: 'demucs' as VocalRemovalMode,
                        label: 'Luôn AI Demucs',
                        hint: 'Luôn gửi qua máy chủ AI Demucs để tách nhạc nền tối ưu cho mọi video.',
                      },
                      {
                        id: 'browser' as VocalRemovalMode,
                        label: 'Nhanh trình duyệt',
                        hint: 'Xử lý hoàn toàn trên trình duyệt (Stereo/VAD), không gọi máy chủ AI.',
                      },
                    ] as const
                  ).map((opt) => {
                    const active = (settings.vocalRemovalMode ?? 'auto') === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        data-testid={`vocal-mode-${opt.id}`}
                        title={opt.hint}
                        onClick={() => onUpdateSettings({ vocalRemovalMode: opt.id })}
                        className={`px-2 py-1.5 rounded-md text-[11px] font-semibold leading-tight text-center transition-colors cursor-pointer ${
                          active
                            ? 'bg-emerald-600 dark:bg-emerald-500 text-white dark:text-slate-950 shadow-xs'
                            : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                        }`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
                {!isAdmin && settings.vocalRemovalMode === 'demucs' ? (
                  <p className="text-[10px] text-amber-700 dark:text-amber-300/90 leading-snug pt-0.5">
                    Mẹo: Chọn Tự động thông minh để tự bỏ qua AI với video thuần lời nói, giúp tiết kiệm hạn mức tách giọng.
                  </p>
                ) : null}
              </div>

              <div>
                <div className="flex items-center justify-between text-xs mb-1">
                  <label
                    htmlFor="original-audio-volume-slider"
                    className="text-slate-700 dark:text-slate-200 font-medium"
                  >
                    Âm lượng gốc đoạn không thoại
                  </label>
                  <span className="font-mono tabular-nums font-semibold text-emerald-700 dark:text-emerald-300">
                    {Math.round(settings.originalAudioVolume)}%
                  </span>
                </div>
                <input
                  id="original-audio-volume-slider"
                  data-testid="original-audio-volume-slider"
                  type="range"
                  min={0}
                  max={100}
                  step={1}
                  value={settings.originalAudioVolume}
                  onChange={(e) =>
                    onUpdateSettings({ originalAudioVolume: Number(e.target.value) })
                  }
                  className="w-full studio-slider"
                />
              </div>

              <div>
                <div className="flex items-center justify-between text-xs mb-1">
                  <label
                    htmlFor="original-speech-duck-slider"
                    className="text-slate-700 dark:text-slate-200 font-medium"
                  >
                    Giữ nền gốc khi đang nói
                  </label>
                  <span className="font-mono tabular-nums font-semibold text-emerald-700 dark:text-emerald-300">
                    {Math.round(settings.originalSpeechDuckLevel)}%
                  </span>
                </div>
                <input
                  id="original-speech-duck-slider"
                  data-testid="original-speech-duck-slider"
                  type="range"
                  min={0}
                  max={50}
                  step={1}
                  value={settings.originalSpeechDuckLevel}
                  onChange={(e) =>
                    onUpdateSettings({
                      originalSpeechDuckLevel: Number(e.target.value),
                    })
                  }
                  className="w-full studio-slider"
                />
                <p className="text-[10px] text-slate-500 dark:text-slate-400 mt-1 leading-snug">
                  {isAdmin
                    ? 'Mặc định 25% trên nền gốc 90%: Demucs/Stereo hạ mượt về mức này, còn dự phòng Mono VAD luôn tắt sạch 0% trong vùng thoại mở rộng để tuyệt đối không lọt tiếng gốc.'
                    : 'Mặc định 25% để giữ không gian nền tự nhiên khi có giọng đọc; kéo về 0% để tắt hẳn tiếng gốc lúc đang nói.'}
                </p>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Card 1: Categorized BGM Library + Quick Audition + Auto-Ducking + Volume */}
      <div className="rounded-xl bg-slate-50/80 dark:bg-slate-800/60 border border-slate-200 dark:border-white/10 p-3.5 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-800 dark:text-slate-100 min-w-0">
            <Music className="w-3.5 h-3.5 text-cyan-600 dark:text-amber-400 shrink-0" aria-hidden="true" />
            <span className="truncate">Kho Nhạc nền (BGM)</span>
            <span className="text-[10px] font-medium text-slate-500 dark:text-slate-400 shrink-0">
              · {normalizedBgmSelection === 'none' ? 'Đang tắt' : '10 bài bán hàng'}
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
          {/* Option: No BGM (Strict Default) */}
          <button
            type="button"
            role="radio"
            aria-checked={normalizedBgmSelection === 'none'}
            data-testid="bgm-option-none"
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
                <div className="text-xs font-semibold text-slate-800 dark:text-slate-100 truncate">
                  Không nhạc nền (Chỉ thêm khi chọn)
                </div>
                <div className="text-[10px] text-slate-500 dark:text-slate-400 truncate">
                  Mặc định không chèn nhạc nền tự động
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
              {isAdmin ? 'Auto-Ducking' : 'Tự hạ nhạc khi nói'}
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

        {/* TTS Model Selector Dropdown (Admin Only) */}
        {isAdmin ? (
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
        ) : null}
      </div>
    </section>
  );
});
AudioMixerPanel.displayName = 'AudioMixerPanel';
