import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Loader2,
  Play,
  Search,
  Sparkles,
  Square,
  User,
  UserRound,
  Volume2,
  Wand2,
} from 'lucide-react';
import type {
  AgeGroupCode,
  CharacterProfile,
  GeminiVoiceId,
  GenderCode,
  VoiceMode,
} from '../types';
import { AGE_GROUP_OPTIONS, GEMINI_VOICES } from '../data/presets';
import {
  resolveCharacterLiveActingPrompt,
  resolveCharacterPreviewGreeting,
} from '../utils/scriptHelpers';
import {
  ageGroupCodeToVietnamese,
  genderCodeToVietnamese,
  getDefaultAgeRangeForGroup,
  normalizeAgeGroupCode,
  normalizeGenderCode,
  resolveCharacterVoiceProfile,
} from '../utils/voiceProfileEngine';
import {
  enrichGeminiVoice,
  filterVoiceGallery,
  isVoiceRecommendedForCharacter,
  VOICE_GALLERY_FILTERS,
  type VoiceGalleryFilterId,
} from '../utils/studioUiHelpers';

interface CharacterCastSectionProps {
  voiceMode: VoiceMode;
  characters: CharacterProfile[];
  relationshipSummary: string;
  contextSummary?: string;
  onUpdateCharacter: (id: string, patch: Partial<CharacterProfile>) => void;
  onAutoCast: () => void;
  isAutoCasting: boolean;
  castingRationale: string;
  onPreviewCharacterVoice: (
    char: CharacterProfile,
    voiceOverrideId?: GeminiVoiceId
  ) => void;
  previewingCharacterId: string | null;
  playingPreviewCharacterId: string | null;
  previewingVoiceId?: string | null;
  playingVoiceId?: string | null;
  cachedPreviewKeys: Set<string>;
  isCreationLocked?: boolean;
  isAdmin?: boolean;
  onProceedToStep3?: () => void;
}

export const CharacterCastSection: React.FC<CharacterCastSectionProps> = ({
  voiceMode,
  characters,
  relationshipSummary,
  contextSummary = '',
  onUpdateCharacter,
  onAutoCast,
  isAutoCasting,
  castingRationale,
  onPreviewCharacterVoice,
  previewingCharacterId,
  playingPreviewCharacterId,
  previewingVoiceId = null,
  playingVoiceId = null,
  cachedPreviewKeys,
  isCreationLocked = false,
  isAdmin = false,
  onProceedToStep3,
}) => {
  const [selectedCharacterId, setSelectedCharacterId] = useState<string>(
    characters[0]?.id ?? ''
  );
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [activeFilter, setActiveFilter] = useState<VoiceGalleryFilterId>('all');
  const [showAdvancedDrawer, setShowAdvancedDrawer] = useState<boolean>(false);

  useEffect(() => {
    if (!characters.some((c) => c.id === selectedCharacterId)) {
      setSelectedCharacterId(characters[0]?.id ?? '');
    }
  }, [characters, selectedCharacterId]);

  const selectedCharacter = useMemo(
    () => characters.find((c) => c.id === selectedCharacterId) ?? characters[0] ?? null,
    [characters, selectedCharacterId]
  );

  const selectedCharIndex = useMemo(
    () => Math.max(0, characters.findIndex((c) => c.id === selectedCharacter?.id)),
    [characters, selectedCharacter]
  );

  const filteredVoices = useMemo(
    () => filterVoiceGallery(GEMINI_VOICES, searchQuery, activeFilter),
    [searchQuery, activeFilter]
  );

  const handleGenderChange = (char: CharacterProfile, nextGender: GenderCode) => {
    const currentAge = normalizeAgeGroupCode(char.ageGroup, char.ageRange, char.socialRole);
    const otherVoices = characters
      .filter((c) => c.id !== char.id && c.voiceId)
      .map((c) => c.voiceId);
    const resolved = resolveCharacterVoiceProfile(
      {
        gender: nextGender,
        ageGroup: currentAge,
        ageRange: char.ageRange,
        socialRole: char.socialRole,
        toneStyle: char.toneStyle || char.defaultTone,
        voiceId: char.voiceId,
      },
      otherVoices,
      { forceReselectVoice: true }
    );
    onUpdateCharacter(char.id, {
      gender: genderCodeToVietnamese(nextGender),
      voiceId: resolved.voiceId,
      ttsActingPrompt: resolved.ttsActingPrompt,
      ageGroup: ageGroupCodeToVietnamese(currentAge),
      ageRange: char.ageRange?.trim() || getDefaultAgeRangeForGroup(currentAge),
    });
  };

  const handleAgeGroupChange = (char: CharacterProfile, nextAge: AgeGroupCode) => {
    const currentGender = normalizeGenderCode(char.gender);
    const nextAgeRange = getDefaultAgeRangeForGroup(nextAge);
    const otherVoices = characters
      .filter((c) => c.id !== char.id && c.voiceId)
      .map((c) => c.voiceId);
    const resolved = resolveCharacterVoiceProfile(
      {
        gender: currentGender,
        ageGroup: nextAge,
        ageRange: nextAgeRange,
        socialRole: char.socialRole,
        toneStyle: char.toneStyle || char.defaultTone,
        voiceId: char.voiceId,
      },
      otherVoices,
      { forceReselectVoice: true }
    );
    onUpdateCharacter(char.id, {
      ageGroup: ageGroupCodeToVietnamese(nextAge),
      ageRange: nextAgeRange,
      voiceId: resolved.voiceId,
      ttsActingPrompt: resolved.ttsActingPrompt,
    });
  };

  const handleAssignVoiceCard = (voiceId: GeminiVoiceId) => {
    if (!selectedCharacter) return;
    const voiceMeta = GEMINI_VOICES.find((v) => v.id === voiceId);
    const nextGenderCode: GenderCode = voiceMeta
      ? voiceMeta.genderCode
      : normalizeGenderCode(selectedCharacter.gender);
    const currentAge = normalizeAgeGroupCode(
      selectedCharacter.ageGroup,
      selectedCharacter.ageRange,
      selectedCharacter.socialRole
    );
    const resolved = resolveCharacterVoiceProfile(
      {
        gender: nextGenderCode,
        ageGroup: currentAge,
        ageRange: selectedCharacter.ageRange,
        socialRole: selectedCharacter.socialRole,
        toneStyle: selectedCharacter.toneStyle || selectedCharacter.defaultTone,
        voiceId,
      },
      [],
      { forceReselectVoice: false }
    );

    onUpdateCharacter(selectedCharacter.id, {
      voiceId,
      gender: voiceMeta ? voiceMeta.suggestedGender : selectedCharacter.gender,
      ttsActingPrompt: resolved.ttsActingPrompt,
    });
  };

  const selectedVoiceMeta = useMemo(() => {
    if (!selectedCharacter) return null;
    const raw =
      GEMINI_VOICES.find((v) => v.id === selectedCharacter.voiceId) ?? GEMINI_VOICES[0];
    return enrichGeminiVoice(raw);
  }, [selectedCharacter]);

  const speakerShortTag = (idx: number) => `Spk_${idx + 1}`;
  const allAssigned =
    characters.length > 0 && characters.every((c) => Boolean(c.voiceId));

  return (
    <section
      id="step-2-characters"
      aria-labelledby="heading-step-2"
      className="scroll-mt-20 space-y-4"
    >
      {/* 3-Column Pro Voice & Casting Studio */}
      <div className="grid grid-cols-1 xl:grid-cols-[315px_minmax(0,1fr)_300px] gap-5 items-start">
        {/* COLUMN 1 (LEFT): AI AUTO-CAST + CHARACTER ROSTER + SELECTED CONFIG */}
        <aside className="rounded-2xl bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-white/10 shadow-sm dark:shadow-[0_12px_36px_rgba(2,6,23,0.4)] p-4 space-y-4">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-[11px] font-extrabold uppercase tracking-wider text-cyan-700 dark:text-cyan-300">
                <Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
                AI TỰ ĐỘNG PHÂN VAI (AUTO-CAST)
              </span>
              <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/15 border border-emerald-500/35 text-emerald-700 dark:text-emerald-300 whitespace-nowrap">
                Phát hiện {characters.length} nhân vật
              </span>
            </div>
            <h2 id="heading-step-2" className="sr-only">
              Bước 2: Chọn giọng &amp; Nhân vật
            </h2>
            <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
              Chọn một nhân vật bên dưới rồi bấm vào thẻ giọng Gemini ở giữa để gán giọng ngay.
            </p>
          </div>

          {contextSummary || relationshipSummary ? (
            <div
              data-testid="relationship-summary-bar"
              className="rounded-xl bg-slate-50 dark:bg-[#0B1120] border border-slate-200 dark:border-white/10 p-3 space-y-1.5 text-xs"
            >
              {contextSummary ? (
                <p className="text-slate-700 dark:text-slate-300 leading-relaxed">
                  <span className="font-bold text-slate-900 dark:text-white">
                    Ngữ cảnh video:
                  </span>{' '}
                  {contextSummary}
                </p>
              ) : null}
              {relationshipSummary ? (
                <p className="text-cyan-800 dark:text-cyan-200/90 leading-relaxed">
                  <span className="font-bold">Quan hệ &amp; xưng hô:</span>{' '}
                  {relationshipSummary}
                </p>
              ) : null}
            </div>
          ) : null}

          <button
            type="button"
            onClick={onAutoCast}
            disabled={isAutoCasting || isCreationLocked}
            className="w-full inline-flex items-center justify-center gap-2 px-3.5 py-2.5 rounded-xl bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-500/40 text-cyan-800 dark:text-cyan-200 text-xs font-bold disabled:opacity-55 disabled:cursor-not-allowed transition-colors"
          >
            {isAutoCasting ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                AI đang phân vai &amp; chọn giọng...
              </>
            ) : (
              <>
                <Wand2 className="w-3.5 h-3.5" aria-hidden="true" />
                AI Tự chọn giọng (Auto-Cast)
              </>
            )}
          </button>

          {castingRationale ? (
            <p className="text-[11px] text-emerald-700 dark:text-emerald-300 bg-emerald-500/10 border border-emerald-500/30 rounded-xl px-3 py-2 leading-relaxed">
              {castingRationale}
            </p>
          ) : null}

          {/* Selectable Character Roster */}
          <div data-testid="character-cast-list" className="space-y-2">
            <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Danh sách nhân vật ({characters.length})
            </div>

            {characters.map((char, idx) => {
              const isSelected = selectedCharacter?.id === char.id;
              const genderCode = normalizeGenderCode(char.gender);
              const isFemale = genderCode === 'female';
              const assignedVoice =
                GEMINI_VOICES.find((v) => v.id === char.voiceId) ?? GEMINI_VOICES[0];

              return (
                <div
                  key={char.id}
                  data-testid="character-card"
                  role="button"
                  tabIndex={0}
                  onClick={() => setSelectedCharacterId(char.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setSelectedCharacterId(char.id);
                    }
                  }}
                  className={`rounded-xl border p-3 cursor-pointer transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400 ${
                    isSelected
                      ? 'bg-cyan-50/80 dark:bg-cyan-500/12 border-cyan-500 dark:border-cyan-400/70 shadow-[0_0_18px_rgba(34,211,238,0.14)]'
                      : 'bg-slate-50/80 dark:bg-[#16213A]/60 border-slate-200 dark:border-white/10 hover:border-slate-300 dark:hover:border-white/25'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span
                        className={`w-8 h-8 rounded-full flex items-center justify-center border shrink-0 ${
                          isFemale
                            ? 'bg-rose-500/15 border-rose-400/40 text-rose-600 dark:text-rose-300'
                            : 'bg-cyan-500/15 border-cyan-400/40 text-cyan-700 dark:text-cyan-300'
                        }`}
                      >
                        {isFemale ? (
                          <UserRound className="w-4 h-4" aria-hidden="true" />
                        ) : (
                          <User className="w-4 h-4" aria-hidden="true" />
                        )}
                      </span>
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="text-xs font-bold text-slate-900 dark:text-white truncate">
                            {speakerShortTag(idx)} · {char.name}
                          </span>
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                          Giọng:{' '}
                          <span className="font-semibold text-cyan-700 dark:text-cyan-300">
                            {assignedVoice.id}
                          </span>{' '}
                          ({assignedVoice.suggestedGender})
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-col items-end gap-1 shrink-0">
                      <span
                        data-testid="character-gender-badge"
                        className={`inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold border ${
                          isFemale
                            ? 'bg-rose-500/12 border-rose-500/30 text-rose-700 dark:text-rose-300'
                            : 'bg-sky-500/12 border-sky-500/30 text-sky-700 dark:text-sky-300'
                        }`}
                      >
                        {isFemale ? 'Nữ' : 'Nam'}
                      </span>
                      <span className="inline-flex items-center gap-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                        <Check className="w-2.5 h-2.5" aria-hidden="true" />
                        Đã phân vai
                      </span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Selected Character Inline Voice Configuration */}
          {selectedCharacter && selectedVoiceMeta ? (
            <div className="pt-3 border-t border-slate-200 dark:border-white/10 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  Cấu hình giọng đọc đã chọn
                </span>
                <span className="text-[11px] font-mono font-bold text-cyan-700 dark:text-cyan-300">
                  {speakerShortTag(selectedCharIndex)}
                </span>
              </div>

              {/* Active Voice Summary Mini-Card */}
              <div className="rounded-xl bg-slate-50 dark:bg-[#0B1120] border border-cyan-500/30 p-3 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-xs font-bold text-slate-900 dark:text-white truncate">
                      {selectedVoiceMeta.voice.id} · {selectedVoiceMeta.timbreLabel}
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                      {selectedVoiceMeta.voice.character}
                    </div>
                  </div>
                  <button
                    type="button"
                    data-testid="preview-character-voice-button"
                    onClick={() => onPreviewCharacterVoice(selectedCharacter)}
                    disabled={
                      (previewingCharacterId !== null &&
                        previewingCharacterId !== selectedCharacter.id) ||
                      isCreationLocked
                    }
                    className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-[11px] font-bold border transition-colors shrink-0 ${
                      playingPreviewCharacterId === selectedCharacter.id &&
                      (!playingVoiceId || playingVoiceId === selectedCharacter.voiceId)
                        ? 'bg-cyan-500 text-slate-950 border-transparent'
                        : 'bg-white dark:bg-[#16213A] border-slate-200 dark:border-white/15 text-slate-700 dark:text-cyan-200 hover:border-cyan-400'
                    }`}
                  >
                    {previewingCharacterId === selectedCharacter.id &&
                    (!previewingVoiceId || previewingVoiceId === selectedCharacter.voiceId) ? (
                      <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                    ) : playingPreviewCharacterId === selectedCharacter.id &&
                      (!playingVoiceId || playingVoiceId === selectedCharacter.voiceId) ? (
                      <Square className="w-3 h-3 fill-current" aria-hidden="true" />
                    ) : (
                      <Play className="w-3 h-3 fill-current" aria-hidden="true" />
                    )}
                    <span>Nghe thử</span>
                  </button>
                </div>

                {/* Decorative Mini Waveform */}
                <div className="flex items-end gap-1 h-5 px-0.5" aria-hidden="true">
                  {selectedVoiceMeta.waveformBars.map((h, i) => (
                    <span
                      key={i}
                      style={{ height: `${Math.max(22, h)}%` }}
                      className="flex-1 rounded-full bg-gradient-to-t from-cyan-500/45 to-cyan-400"
                    />
                  ))}
                </div>
              </div>

              {/* Character Name + Gender + Age Controls */}
              <div className="space-y-2.5">
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label
                      htmlFor="selected-char-name"
                      className="block text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1"
                    >
                      Tên nhân vật
                    </label>
                    <input
                      id="selected-char-name"
                      type="text"
                      value={selectedCharacter.name}
                      onChange={(e) =>
                        onUpdateCharacter(selectedCharacter.id, { name: e.target.value })
                      }
                      className="w-full rounded-lg bg-slate-50 dark:bg-[#0B1120] border border-slate-200 dark:border-white/10 px-2.5 py-1.5 text-xs font-semibold text-slate-900 dark:text-white focus:outline-none focus:border-cyan-400"
                    />
                  </div>
                  <div>
                    <span className="block text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">
                      Giới tính
                    </span>
                    <div className="grid grid-cols-2 gap-1 p-0.5 rounded-lg bg-slate-100 dark:bg-[#0B1120] border border-slate-200 dark:border-white/10">
                      {(['male', 'female'] as GenderCode[]).map((g) => {
                        const active = normalizeGenderCode(selectedCharacter.gender) === g;
                        return (
                          <button
                            key={g}
                            type="button"
                            onClick={() => handleGenderChange(selectedCharacter, g)}
                            className={`py-1 rounded-md text-[11px] font-bold transition-colors ${
                              active
                                ? g === 'male'
                                  ? 'bg-cyan-600 text-white'
                                  : 'bg-rose-600 text-white'
                                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                            }`}
                          >
                            {g === 'male' ? 'Nam' : 'Nữ'}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label
                      htmlFor="selected-char-age"
                      className="block text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1"
                    >
                      Nhóm tuổi
                    </label>
                    <select
                      id="selected-char-age"
                      data-testid="character-age-select"
                      value={normalizeAgeGroupCode(
                        selectedCharacter.ageGroup,
                        selectedCharacter.ageRange,
                        selectedCharacter.socialRole
                      )}
                      onChange={(e) =>
                        handleAgeGroupChange(
                          selectedCharacter,
                          e.target.value as AgeGroupCode
                        )
                      }
                      className="w-full rounded-lg bg-slate-50 dark:bg-[#0B1120] border border-slate-200 dark:border-white/10 px-2 py-1.5 text-xs text-slate-800 dark:text-slate-100 focus:outline-none focus:border-cyan-400"
                    >
                      {AGE_GROUP_OPTIONS.map((opt) => (
                        <option key={opt.code} value={opt.code}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label
                      htmlFor="selected-char-role"
                      className="block text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1"
                    >
                      Vai vế
                    </label>
                    <input
                      id="selected-char-role"
                      type="text"
                      value={selectedCharacter.socialRole || ''}
                      onChange={(e) =>
                        onUpdateCharacter(selectedCharacter.id, {
                          socialRole: e.target.value,
                        })
                      }
                      placeholder="VD: Người dẫn, Bạn thân..."
                      className="w-full rounded-lg bg-slate-50 dark:bg-[#0B1120] border border-slate-200 dark:border-white/10 px-2.5 py-1.5 text-xs text-slate-800 dark:text-slate-100 focus:outline-none focus:border-cyan-400"
                    />
                  </div>
                </div>

                <div>
                  <label
                    htmlFor="selected-char-tone"
                    className="block text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1"
                  >
                    Sắc thái / Cảm xúc đọc
                  </label>
                  <input
                    id="selected-char-tone"
                    type="text"
                    value={selectedCharacter.toneStyle || selectedCharacter.defaultTone}
                    onChange={(e) =>
                      onUpdateCharacter(selectedCharacter.id, {
                        toneStyle: e.target.value,
                        defaultTone: e.target.value,
                      })
                    }
                    placeholder="VD: Tự nhiên, thân thiện, truyền cảm..."
                    className="w-full rounded-lg bg-slate-50 dark:bg-[#0B1120] border border-slate-200 dark:border-white/10 px-2.5 py-1.5 text-xs text-slate-800 dark:text-slate-100 focus:outline-none focus:border-cyan-400"
                  />
                </div>

                {/* Collapsible Advanced Acting Prompt */}
                <div className="pt-1">
                  <button
                    type="button"
                    onClick={() => setShowAdvancedDrawer((v) => !v)}
                    className="w-full flex items-center justify-between text-[11px] font-semibold text-slate-500 dark:text-slate-400 hover:text-cyan-700 dark:hover:text-cyan-300 py-1 transition-colors"
                  >
                    <span>Tùy chỉnh nâng cao (Độ tuổi, hướng dẫn đọc)</span>
                    {showAdvancedDrawer ? (
                      <ChevronUp className="w-3.5 h-3.5" aria-hidden="true" />
                    ) : (
                      <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
                    )}
                  </button>

                  {showAdvancedDrawer ? (
                    <div className="mt-2 space-y-2 rounded-xl bg-slate-50 dark:bg-[#0B1120] border border-slate-200 dark:border-white/10 p-2.5">
                      <div>
                        <label
                          htmlFor="selected-char-age-range"
                          className="block text-[10px] font-medium text-slate-500 dark:text-slate-400 mb-1"
                        >
                          Khoảng tuổi chi tiết
                        </label>
                        <input
                          id="selected-char-age-range"
                          type="text"
                          value={
                            selectedCharacter.ageRange ||
                            getDefaultAgeRangeForGroup(
                              normalizeAgeGroupCode(
                                selectedCharacter.ageGroup,
                                selectedCharacter.ageRange,
                                selectedCharacter.socialRole
                              )
                            )
                          }
                          onChange={(e) =>
                            onUpdateCharacter(selectedCharacter.id, {
                              ageRange: e.target.value,
                            })
                          }
                          className="w-full rounded-lg bg-white dark:bg-[#16213A] border border-slate-200 dark:border-white/10 px-2 py-1 text-xs text-slate-800 dark:text-slate-100 focus:outline-none focus:border-cyan-400"
                        />
                      </div>
                      {isAdmin ? (
                        <div>
                          <span className="block text-[10px] font-semibold text-slate-500 dark:text-slate-400 mb-1">
                            Hướng dẫn diễn xuất TTS
                          </span>
                          <p
                            data-testid="character-tts-acting-prompt-box"
                            className="text-[11px] font-mono text-cyan-800 dark:text-cyan-200/85 bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-white/10 rounded-lg p-2 leading-relaxed"
                          >
                            {resolveCharacterLiveActingPrompt(selectedCharacter)}
                          </p>
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </div>
            </div>
          ) : null}
        </aside>

        {/* COLUMN 2 (CENTER): 2-COLUMN REAL GEMINI VOICE GALLERY */}
        <div className="rounded-2xl bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-white/10 shadow-sm dark:shadow-[0_12px_36px_rgba(2,6,23,0.4)] p-4 sm:p-5 space-y-4 min-w-0">
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white">
                  Thư viện giọng đọc bản xứ ({GEMINI_VOICES.length} giọng Gemini)
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Đang gán giọng cho:{' '}
                  <strong className="text-cyan-700 dark:text-cyan-300">
                    {selectedCharacter
                      ? `${speakerShortTag(selectedCharIndex)} (${selectedCharacter.name})`
                      : 'Nhân vật chính'}
                  </strong>
                </p>
              </div>
            </div>

            <div className="relative">
              <Search
                className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none"
                aria-hidden="true"
              />
              <input
                type="search"
                data-testid="voice-gallery-search-input"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Tìm kiếm giọng đọc (VD: Fenrir, Zephyr, trầm ấm, thuyết minh)..."
                className="w-full rounded-xl bg-slate-50 dark:bg-[#0B1120] border border-slate-200 dark:border-white/10 pl-10 pr-4 py-2.5 text-xs sm:text-sm text-slate-900 dark:text-white placeholder-slate-400 dark:placeholder-slate-500 focus:outline-none focus:border-cyan-400 transition-colors"
              />
            </div>

            <div
              role="tablist"
              aria-label="Lọc danh sách giọng đọc"
              className="flex flex-wrap items-center gap-1.5"
            >
              {VOICE_GALLERY_FILTERS.map((filter) => {
                const isActive = activeFilter === filter.id;
                return (
                  <button
                    key={filter.id}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    data-testid={`voice-filter-${filter.id}`}
                    onClick={() => setActiveFilter(filter.id)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors whitespace-nowrap ${
                      isActive
                        ? 'bg-cyan-600 text-white border-cyan-600 dark:bg-cyan-500/20 dark:text-cyan-200 dark:border-cyan-400/60 shadow-[0_0_12px_rgba(34,211,238,0.18)]'
                        : 'bg-slate-50 dark:bg-[#16213A]/70 border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-300 hover:border-slate-300 dark:hover:border-white/25'
                    }`}
                  >
                    {filter.label}
                  </button>
                );
              })}
            </div>
          </div>

          {filteredVoices.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-300 dark:border-white/15 p-8 text-center space-y-2">
              <p className="text-sm font-semibold text-slate-700 dark:text-slate-200">
                Không tìm thấy giọng đọc phù hợp với bộ lọc hiện tại
              </p>
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('');
                  setActiveFilter('all');
                }}
                className="px-3 py-1.5 rounded-lg bg-cyan-500/15 border border-cyan-500/35 text-xs font-bold text-cyan-700 dark:text-cyan-300"
              >
                Hiển thị tất cả {GEMINI_VOICES.length} giọng
              </button>
            </div>
          ) : (
            <div
              data-testid="voice-gallery-grid"
              className="grid grid-cols-1 md:grid-cols-2 gap-3.5"
            >
              {filteredVoices.map((card) => {
                const { voice, styleTags, timbreLabel, waveformBars } = card;
                const isSelectedVoice = selectedCharacter?.voiceId === voice.id;
                const isFemale = voice.genderCode === 'female';
                const recommended = isVoiceRecommendedForCharacter(
                  voice,
                  selectedCharacter
                );

                const isThisVoicePreviewing =
                  previewingVoiceId === voice.id ||
                  (previewingVoiceId === null &&
                    previewingCharacterId === selectedCharacter?.id &&
                    isSelectedVoice);
                const isThisVoicePlaying =
                  playingVoiceId === voice.id ||
                  (playingVoiceId === null &&
                    playingPreviewCharacterId === selectedCharacter?.id &&
                    isSelectedVoice);

                const greetingForCache = selectedCharacter
                  ? resolveCharacterPreviewGreeting({
                      gender: voice.suggestedGender,
                      previewGreetingKhmer: selectedCharacter.previewGreetingKhmer,
                    })
                  : '';
                const isVoiceCached =
                  greetingForCache !== '' &&
                  cachedPreviewKeys.has(
                    `${voice.id.trim().toLowerCase()}::${greetingForCache.trim().replace(/\s+/g, ' ')}`
                  );

                return (
                  <div
                    key={voice.id}
                    data-testid={`voice-card-${voice.id}`}
                    role="button"
                    tabIndex={0}
                    onClick={() => handleAssignVoiceCard(voice.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        handleAssignVoiceCard(voice.id);
                      }
                    }}
                    className={`relative rounded-xl border p-3.5 cursor-pointer transition-all flex flex-col justify-between gap-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400 ${
                      isSelectedVoice
                        ? 'bg-cyan-50/80 dark:bg-[#162744] border-cyan-500 dark:border-cyan-400 shadow-[0_0_22px_rgba(34,211,238,0.18)]'
                        : 'bg-slate-50/70 dark:bg-[#16213A]/75 border-slate-200 dark:border-white/10 hover:border-cyan-500/45 dark:hover:border-cyan-400/45'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2.5">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <div
                          className={`w-10 h-10 rounded-full flex items-center justify-center border shrink-0 font-bold text-xs ${
                            isFemale
                              ? 'bg-gradient-to-br from-rose-500/20 to-fuchsia-500/15 border-rose-400/40 text-rose-600 dark:text-rose-300'
                              : 'bg-gradient-to-br from-cyan-500/20 to-sky-500/15 border-cyan-400/40 text-cyan-700 dark:text-cyan-300'
                          }`}
                        >
                          {isFemale ? (
                            <UserRound className="w-5 h-5" aria-hidden="true" />
                          ) : (
                            <User className="w-5 h-5" aria-hidden="true" />
                          )}
                        </div>
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="text-sm font-bold text-slate-900 dark:text-white truncate">
                              {voice.id}
                            </span>
                            <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400 truncate">
                              · {voice.ageRangeLabel}
                            </span>
                          </div>
                          <p className="text-xs text-slate-600 dark:text-slate-300 truncate">
                            {voice.character}
                          </p>
                        </div>
                      </div>

                      {isSelectedVoice ? (
                        <span
                          aria-label="Đang được chọn"
                          className="w-6 h-6 rounded-full bg-cyan-500 text-slate-950 flex items-center justify-center shrink-0 shadow-sm"
                        >
                          <Check className="w-3.5 h-3.5 stroke-[3]" aria-hidden="true" />
                        </span>
                      ) : null}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {recommended ? (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-500/15 border border-emerald-500/35 text-[10px] font-bold text-emerald-700 dark:text-emerald-300">
                          <Sparkles className="w-2.5 h-2.5" aria-hidden="true" />
                          Khuyên dùng cho {speakerShortTag(selectedCharIndex)}
                        </span>
                      ) : null}
                      {styleTags.map((tag) => (
                        <span
                          key={tag}
                          className="px-2 py-0.5 rounded-md bg-white dark:bg-[#0B1120]/80 border border-slate-200 dark:border-white/10 text-[10px] font-semibold text-slate-600 dark:text-slate-300"
                        >
                          {tag}
                        </span>
                      ))}
                    </div>

                    <div className="flex items-center justify-between gap-2.5 pt-2 border-t border-slate-200/80 dark:border-white/10">
                      <button
                        type="button"
                        data-testid={`voice-preview-btn-${voice.id}`}
                        disabled={
                          (previewingCharacterId !== null && !isThisVoicePreviewing) ||
                          isCreationLocked
                        }
                        onClick={(e) => {
                          e.stopPropagation();
                          if (!selectedCharacter) return;
                          onPreviewCharacterVoice(
                            {
                              ...selectedCharacter,
                              voiceId: voice.id,
                              gender: voice.suggestedGender,
                            },
                            voice.id
                          );
                        }}
                        aria-label={`Nghe thử giọng ${voice.id}`}
                        title={
                          isVoiceCached
                            ? `Nghe thử giọng ${voice.id} (đã lưu bộ nhớ tạm)`
                            : `Nghe thử giọng ${voice.id}`
                        }
                        className={`w-8 h-8 rounded-full flex items-center justify-center shrink-0 border transition-all disabled:opacity-50 ${
                          isThisVoicePlaying
                            ? 'bg-cyan-500 text-slate-950 border-cyan-400 shadow-[0_0_12px_rgba(34,211,238,0.45)]'
                            : 'bg-white dark:bg-[#0B1120] border-slate-300 dark:border-cyan-400/35 text-cyan-700 dark:text-cyan-300 hover:bg-cyan-500 hover:text-slate-950 hover:border-cyan-400'
                        }`}
                      >
                        {isThisVoicePreviewing ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                        ) : isThisVoicePlaying ? (
                          <Square className="w-3 h-3 fill-current" aria-hidden="true" />
                        ) : (
                          <Play className="w-3.5 h-3.5 fill-current ml-0.5" aria-hidden="true" />
                        )}
                      </button>

                      <div
                        className="flex-1 flex items-end gap-0.5 h-5"
                        aria-hidden="true"
                      >
                        {waveformBars.map((bar, i) => (
                          <span
                            key={i}
                            style={{ height: `${Math.max(24, bar)}%` }}
                            className={`flex-1 rounded-full transition-colors ${
                              isSelectedVoice || isThisVoicePlaying
                                ? 'bg-cyan-500 dark:bg-cyan-400'
                                : 'bg-slate-300 dark:bg-slate-600/80'
                            }`}
                          />
                        ))}
                      </div>

                      <span className="text-[10px] font-semibold text-slate-500 dark:text-slate-400 whitespace-nowrap shrink-0">
                        {timbreLabel}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* COLUMN 3 (RIGHT): CASTING SUMMARY & PROCEED TO STEP 3 CTA */}
        <aside className="rounded-2xl bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-white/10 shadow-sm dark:shadow-[0_12px_36px_rgba(2,6,23,0.4)] p-4 space-y-4 xl:sticky xl:top-[76px]">
          <div className="space-y-1">
            <h3 className="text-sm font-bold text-slate-900 dark:text-white">
              Tổng quan phân vai &amp; Giọng lồng tiếng
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {voiceMode === 'dual'
                ? 'Chế độ hội thoại 2 nhân vật độc lập'
                : 'Chế độ 1 giọng đọc chính xuyên suốt'}
            </p>
          </div>

          <div className="space-y-2">
            {characters.map((char, idx) => {
              const voice = GEMINI_VOICES.find((v) => v.id === char.voiceId);
              return (
                <div
                  key={char.id}
                  className="rounded-xl bg-slate-50 dark:bg-[#0B1120] border border-slate-200 dark:border-white/10 px-3 py-2.5 flex items-center justify-between gap-2"
                >
                  <div className="min-w-0">
                    <div className="text-xs font-bold text-slate-900 dark:text-white truncate">
                      {speakerShortTag(idx)}: {char.name}
                    </div>
                    <div className="text-[11px] text-cyan-700 dark:text-cyan-300 font-semibold truncate">
                      {voice
                        ? `${voice.id} (${voice.suggestedGender} · ${voice.ageRangeLabel})`
                        : char.voiceId}
                    </div>
                  </div>
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/35 text-[10px] font-bold text-emerald-700 dark:text-emerald-300 whitespace-nowrap shrink-0">
                    <CheckCircle2 className="w-3 h-3" aria-hidden="true" />
                    Đã chọn
                  </span>
                </div>
              );
            })}
          </div>

          <div className="rounded-xl bg-slate-50/90 dark:bg-[#16213A]/70 border border-slate-200 dark:border-white/10 p-3 space-y-2 text-xs">
            <div className="flex items-center gap-1.5 font-bold text-slate-800 dark:text-slate-100">
              <Volume2 className="w-3.5 h-3.5 text-cyan-600 dark:text-cyan-400" aria-hidden="true" />
              <span>Chuẩn phòng thu lồng tiếng</span>
            </div>
            <ul className="space-y-1.5 text-[11px] text-slate-600 dark:text-slate-300">
              <li className="flex items-center gap-1.5">
                <Check className="w-3.5 h-3.5 text-emerald-500 shrink-0" aria-hidden="true" />
                <span>Giữ trọn nhạc nền &amp; tiếng động gốc</span>
              </li>
              <li className="flex items-center gap-1.5">
                <Check className="w-3.5 h-3.5 text-emerald-500 shrink-0" aria-hidden="true" />
                <span>Tự cân nhịp đọc khớp khẩu hình video</span>
              </li>
              {isAdmin ? (
                <li className="flex items-center gap-1.5 text-cyan-700 dark:text-cyan-300 font-mono text-[10px]">
                  <Check className="w-3.5 h-3.5 text-cyan-400 shrink-0" aria-hidden="true" />
                  <span>24kHz PCM · WSOLA Pitch-Lock · Demucs</span>
                </li>
              ) : (
                <li className="flex items-center gap-1.5">
                  <Check className="w-3.5 h-3.5 text-emerald-500 shrink-0" aria-hidden="true" />
                  <span>Âm thanh trong rõ, tự nhiên bản xứ</span>
                </li>
              )}
            </ul>
          </div>

          {onProceedToStep3 ? (
            <button
              type="button"
              data-testid="proceed-to-step-3-button"
              onClick={onProceedToStep3}
              disabled={!allAssigned}
              className="w-full inline-flex items-center justify-center gap-2 px-4 py-3 rounded-xl bg-gradient-to-r from-cyan-500 to-emerald-500 hover:from-cyan-400 hover:to-emerald-400 disabled:opacity-55 text-slate-950 font-extrabold text-xs sm:text-sm shadow-lg shadow-cyan-500/20 transition-all"
            >
              <span>Tiếp tục sang Bước 3: Chỉnh thoại &amp; Xuất MP4</span>
              <ArrowRight className="w-4 h-4 shrink-0" aria-hidden="true" />
            </button>
          ) : null}
        </aside>
      </div>
    </section>
  );
};
