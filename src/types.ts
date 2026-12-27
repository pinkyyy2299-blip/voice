import type { SubtitleStyleOverride } from './utils/khmerSubtitleRenderer';

export type ScriptContextId =
  | 'daily_family'
  | 'market_sales'
  | 'close_friends'
  | 'folktale'
  | 'friendly_review';

export type GeminiVoiceId =
  | 'Puck'
  | 'Charon'
  | 'Kore'
  | 'Fenrir'
  | 'Aoede'
  | 'Zephyr'
  | 'Leda'
  | 'Orus';

export type CharacterGender = 'Nam' | 'Nữ';
export type GenderCode = 'male' | 'female';

export type CharacterAgeGroup =
  | 'Trẻ em'
  | 'Thanh niên'
  | 'Trung niên'
  | 'Lớn tuổi';
export type AgeGroupCode = 'child' | 'young' | 'middle' | 'elder';

export type LineEmotion =
  | 'Tự nhiên'
  | 'Vui vẻ'
  | 'Thân thiện'
  | 'Ngạc nhiên'
  | 'Trầm lắng'
  | 'Cười nhẹ'
  | 'Hào hứng'
  | 'Ấm áp'
  | 'Hài hước';

export type BgmCategoryId = 'trending_sales' | 'product_review' | 'story_lifestyle';

export type BuiltinBgmId =
  | 'none'
  | 'tiktok_unboxing_pop'
  | 'flash_sale_energy'
  | 'viral_fast_hook'
  | 'skincare_aesthetic_lofi'
  | 'tech_gadget_clean'
  | 'food_lifestyle_funk'
  | 'luxury_fashion_lounge'
  | 'cozy_home_acoustic'
  | 'warm_rhodes_story'
  | 'cinematic_trust';

export type VoiceMode = 'single' | 'dual';

export type Step1InputTab = 'text' | 'media';

export type ThemeMode = 'dark' | 'light';

export type ExportAspectRatio = '9:16' | 'original' | '16:9' | '1:1';

export type VideoFitMode = 'blur_pad' | 'crop_fill';

export type TtsModelId =
  | 'auto'
  | 'gemini-3.8-flash-lite-tts'
  | 'gemini-3.8-flash-tts'
  | 'gemini-2.5-flash-preview-tts'
  | 'gemini-2.5-pro-preview-tts';

export type KeyPoolStatus = 'ready' | 'cooldown' | 'invalid';

export type KeyEffectiveVisualState = 'active' | 'ready' | 'cooldown' | 'invalid';

export interface SystemKeyMeta {
  status: KeyPoolStatus;
  cooldownUntil?: number; // epoch ms
  lastError?: string;
}

export interface StoredApiKey {
  id: string;
  label: string;
  key: string;
  addedAt: string;
  status: KeyPoolStatus;
  cooldownUntil?: number; // epoch ms when 429 cooldown ends
  lastError?: string;
  /** Persistent per-model cooldown expiry timestamps (epoch ms, e.g. next 00:00 Pacific Time for RPD) */
  modelCooldowns?: Record<string, number>;
}

export interface ApiKeyState {
  keys: StoredApiKey[];
  activeKeyId: string; // 'system' | StoredApiKey.id
  autoRotateOn429: boolean;
  systemKeyMeta: SystemKeyMeta;
  /** Optional primary personal Groq API key (gsk_...) for Whisper STT & LLM Khmer offload, encrypted inside Vault */
  groqApiKey?: string;
  /** Optional additional personal Groq API keys (up to 5 total including groqApiKey) for automatic 429 rotation */
  groqApiKeys?: string[];
  /** Optional personal Azure Speech F0 subscription key (BYOK) for Khmer TTS offloading, encrypted inside Vault */
  azureSpeechKey?: string;
  /** Optional personal Azure Speech F0 region slug (e.g. 'southeastasia', 'eastus'), encrypted inside Vault */
  azureSpeechRegion?: string;
}

export interface CharacterProfile {
  id: string;
  name: string;
  voiceId: GeminiVoiceId;
  gender: CharacterGender;
  ageGroup: CharacterAgeGroup;
  ageRange?: string; // e.g. "22–28 tuổi", "55–65 tuổi"
  socialRole?: string; // e.g. "Cô nhân viên bán hàng", "Chú lớn tuổi (Khách hàng)"
  relationship?: string; // e.g. "Chú lớn tuổi (bề trên) nói chuyện với Cô bán hàng trẻ (bề dưới, lễ phép)"
  toneStyle?: string; // e.g. "Tươi sáng, lễ phép, niềm nở, nhịp nhanh vừa"
  analysisReason?: string; // 1 short sentence explaining AI's multi-signal detection
  ttsActingPrompt?: string; // Auto-generated TTS acting directive injected into Gemini TTS
  defaultTone: string;
  actingDirection: string;
  previewGreetingKhmer: string;
  previewGreetingVi: string;
}

export interface DialogueLine {
  id: string;
  characterId: string;
  characterName: string;
  khmerText: string;
  vietnameseMeaning: string;
  emotion: LineEmotion;
  actingNote: string;
  startTime?: string; // e.g. '00:05'
  endTime?: string;   // e.g. '00:11'
  voiceOverride?: GeminiVoiceId | '';
  /** Optional per-segment Hardsub style override (inherits global subtitleStyle when unset) */
  subtitleStyleOverride?: SubtitleStyleOverride;
  /** @deprecated Legacy field kept optional for backward compatibility with old IndexedDB snapshots */
  sfxBefore?: string;
  /** @deprecated Legacy field kept optional for backward compatibility with old IndexedDB snapshots */
  sfxAfter?: string;
}

export interface AnalyzedMediaCharacter {
  id?: string;
  name: string;
  gender: string;
  ageGroup: string;
  ageRange?: string;
  socialRole?: string;
  relationship?: string;
  toneStyle?: string;
  analysisReason?: string;
  voiceId?: string;
  voiceName?: string;
  defaultTone?: string;
  actingDirection?: string;
  previewGreetingKhmer?: string;
  previewGreetingVi?: string;
}

export interface AnalyzedMediaSegment {
  speakerId?: string;
  characterName?: string;
  startTime?: string;
  endTime?: string;
  khmerText: string;
  vietnameseText?: string;
  vietnameseMeaning?: string;
  emotion?: string;
  actingNote?: string;
}

export interface AnalyzedMediaLine {
  speakerId?: string;
  characterName: string;
  startTime?: string;
  endTime?: string;
  khmerText: string;
  vietnameseText?: string;
  vietnameseMeaning: string;
  emotion?: string;
  actingNote?: string;
}

export type SpeakerDetectionMode = 'single' | 'duo';

export interface SpeakerDetectionProfile {
  name?: string;
  gender?: string;
  ageGroup?: string;
  ageRange?: string;
  socialRole?: string;
  relationship?: string;
  toneStyle?: string;
  analysisReason?: string;
  voiceName?: string;
  voiceId?: string;
}

export interface SpeakerDetectionApiResponse {
  detectedMode: SpeakerDetectionMode;
  speakerCount: number;
  speakersSummary: string;
  relationship?: string;
  reason: string;
  speakers?: SpeakerDetectionProfile[];
  modelUsed?: string;
  autoFallbackUsed?: boolean;
  fallbackReason?: 'not_found' | 'overload';
}

export interface AiSpeakerDetectionBadge {
  voiceMode: VoiceMode;
  detectedMode: SpeakerDetectionMode;
  speakerCount: number;
  speakersSummary: string;
  reason: string;
  source: 'quick_scan' | 'full_analysis';
}

export interface MediaAnalysisApiResponse {
  speakerMode?: SpeakerDetectionMode;
  detectedMode?: SpeakerDetectionMode;
  speakerCount?: number;
  speakersSummary?: string;
  relationship?: string;
  reason?: string;
  title?: string;
  contextSummary?: string;
  detectedLanguage?: string;
  characters: AnalyzedMediaCharacter[];
  segments?: AnalyzedMediaSegment[];
  lines?: AnalyzedMediaLine[];
  usedPlainTextFallback?: boolean;
  rescueStepUsed?: string;
  apiFinishReason?: string | null;
  blockReason?: string | null;
  rawModelText?: string;
  modelUsed?: string;
  autoFallbackUsed?: boolean;
  fallbackReason?: 'not_found' | 'overload';
}

export interface CustomAudioAsset {
  id: string;
  name: string;
  duration: number;
  buffer: AudioBuffer;
}

export type SynthesisMode = 'segmented' | 'seamless';

export type VocalRemovalMode = 'auto' | 'demucs' | 'browser';

export interface MixerSettings {
  bgmSelection: string; // BuiltinBgmId | custom bgm id
  bgmVolume: number; // 0 to 100
  /** @deprecated Legacy field kept optional for backward compatibility with old saved settings */
  sfxVolume?: number;
  fadeInOut: boolean;
  autoDucking: boolean;
  playbackSpeed: number; // 0.85 to 1.25
  linePauseSec: number; // 0.2 to 1.5
  synthesisMode: SynthesisMode;
  ttsModel: TtsModelId;
  videoTimeSync: boolean;
  autoFitToSlot: boolean;
  keepOriginalVideoAudio: boolean; // default true — keep original video audio outside speech slots
  originalAudioVolume: number; // 0 to 100, default 90
  originalSpeechDuckLevel: number; // 0 to 50, default 25
  vocalRemovalMode?: VocalRemovalMode; // default 'auto' — Smart Speech-Only Skip + AI Demucs / browser
}

export interface VisualKeyframe {
  base64: string;
  mimeType: 'image/jpeg';
}

export interface LineTimingMetrics {
  rawDurationSec: number;
  trimmedDurationSec: number;
  fittedDurationSec: number;
  playbackRate: number;
  actualStartSec: number;
  actualEndSec: number;
  wasPushed: boolean;
}

export type PipelineStage =
  | 'idle'
  | 'translating'
  | 'casting'
  | 'synthesizing'
  | 'mixing'
  | 'done'
  | 'error';

export interface PipelineTimingSummary {
  translateMs?: number;
  ttsMs?: number;
  mixMs?: number;
  exportMs?: number;
  totalMs: number;
  cacheHits?: number;
  totalLines?: number;
  concurrencyUsed?: number;
  muxMode?:
    | 'stream_copy'
    | 'ultrafast_transcode'
    | 'browser_recorder'
    | 'webcodecs_1pass'
    | 'webcodecs_ffmpeg_mux'
    | 'ffmpeg_hardsub';
  isAutoPilot?: boolean;
  apiCallsUsed?: number;
  apiCallsSaved?: number;
  savedByCache?: number;
  savedByMerge?: number;
  savedBySkipEmpty?: number;
  analysisCacheHit?: boolean;
  mergedTtsGroups?: number;
}

export interface PipelineProgress {
  stage: PipelineStage;
  message: string;
  detail?: string;
  rawError?: string;
  statusCode?: number;
  currentStep?: number;
  totalSteps?: number;
  isRateLimit?: boolean;
  isQuotaUnallocated?: boolean;
  isTransientOverload?: boolean;
  triedModels?: string[];
  retryAfterSec?: number;
  exhaustedPool?: boolean;
  triedKeyCount?: number;
  earliestRecoveryMs?: number;
  activeKeyLabel?: string;
  activeModelName?: string;
  activeModelTier?: 'pro' | 'flash' | 'compat';
  timingSummary?: PipelineTimingSummary;
}

export interface RecordingScriptSnapshot {
  voiceMode: VoiceMode;
  scriptTitle: string;
  contextSummary: string;
  relationshipSummary?: string;
  characters: CharacterProfile[];
  lines: DialogueLine[];
  videoTimeSync?: boolean;
  lineTimingMetrics?: Record<string, LineTimingMetrics>;
}

export interface StoredRecordingRecord {
  id: string;
  userId?: string;
  title: string;
  createdAt: string; // HH:mm · DD/MM/YYYY
  createdAtMs: number;
  duration: string; // MM:SS
  durationSec: number;
  voiceMode: VoiceMode;
  lineCount: number;
  mode: SynthesisMode;
  videoTimeSync?: boolean;
  bgmLabel: string;
  modelUsed?: string;
  audioBlob: Blob;
  voiceOnlyBlob?: Blob;
  hasVoiceOnlyAudio?: boolean;
  voiceOnlySameAsMixed?: boolean;
  mixedPeaks: number[];
  voicePeaks: number[];
  hasOriginalVideoAudioMixed?: boolean;
  lineTimingMetrics?: Record<string, LineTimingMetrics>;
  scriptSnapshot: RecordingScriptSnapshot;
}

/**
 * Lightweight recording history metadata stored in React state (no audioBlob/voiceOnlyBlob in RAM).
 * Blobs are hydrated on-demand from IndexedDB strictly for the active take, downloads, or MP4 muxing.
 */
export interface RecordingHistoryItem
  extends Omit<StoredRecordingRecord, 'audioBlob' | 'voiceOnlyBlob'> {
  hasVoiceOnlyAudio: boolean;
}

export interface RecordingTake extends RecordingHistoryItem {
  audioBlob?: Blob;
  voiceOnlyBlob?: Blob;
  mixedWavUrl: string;
  voiceOnlyWavUrl: string;
}

export type ToastTone = 'info' | 'success' | 'warning' | 'error';

export interface ToastItem {
  id: string;
  tone: ToastTone;
  title: string;
  description?: string;
  actionLabel?: string;
  onAction?: () => void;
}

export type AuthBackendMode = 'supabase' | 'local';

export type AccountRole = 'user' | 'admin';

export type AccountPlan = 'free' | 'pro' | 'agency';

export type AccountStatus = 'active' | 'locked';

export interface UserProfile {
  id: string;
  email: string;
  fullName: string;
  role: AccountRole;
  plan: AccountPlan;
  expiresAt: string | null; // ISO date string or null for non-expiring
  status: AccountStatus;
  createdAt: string;
  authMode: AuthBackendMode;
  activeSessionToken?: string | null;
  /** Safe boolean session indicator returned by admin_list_profiles_paginated RPC (never exposes raw token). */
  hasActiveSession?: boolean;
  /** True when synthesized from local cache or auth metadata due to a transient DB error. */
  isFallbackProfile?: boolean;
}

export type AccountSyncState = 'idle' | 'syncing' | 'synced' | 'error';

export interface GlossaryEntry {
  id: string;
  source: string;
  target: string;
  enabled: boolean;
  note?: string;
}

export type SubtitleFormat = 'srt' | 'vtt';

export type SubtitleLanguageMode = 'khmer' | 'vietnamese' | 'bilingual';

export interface KhmerStudioProjectFile {
  schemaVersion: 1;
  app: string;
  exportedAt: string;
  scriptTitle: string;
  contextSummary: string;
  relationshipSummary?: string;
  voiceMode: VoiceMode;
  characters: CharacterProfile[];
  lines: DialogueLine[];
  mixerSettings: MixerSettings;
}

export interface AccountSettingsSnapshot {
  analysisModel?: string;
  autoAnalyzeOnDrop?: boolean;
  autoSaveVideoEnabled?: boolean;
  theme?: ThemeMode;
  glossary?: GlossaryEntry[];
  preferGroqLlmOffload?: boolean;
  preferPersonalAzureTts?: boolean;
}

export type AnnouncementTone = 'info' | 'warning' | 'success';

export interface SystemAnnouncement {
  id: string;
  message: string;
  tone: AnnouncementTone;
  isActive: boolean;
  updatedAt: string;
  updatedBy?: string | null;
}

export type LicensePlanType = 'pro' | 'agency';

export interface LicenseKeyRecord {
  id: string;
  code: string;
  plan: LicensePlanType;
  durationDays: number;
  note: string;
  isUsed: boolean;
  usedByUserId?: string | null;
  usedByEmail?: string | null;
  usedAt?: string | null;
  createdAt: string;
  createdBy?: string | null;
}

export type UsageActionType =
  | 'analyze_video'
  | 'translate_script'
  | 'generate_tts'
  | 'export_video';

export interface UsageLogEntry {
  id: string;
  userId: string;
  userEmail: string;
  action: UsageActionType;
  videoDurationSec?: number | null;
  detail?: string;
  createdAt: string;
}

export interface AdminAuditLogEntry {
  id: string;
  adminId: string | null;
  adminEmail: string;
  action: string;
  targetType: string;
  targetId: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export type VietQrBankCode =
  | 'MB'
  | 'VCB'
  | 'ACB'
  | 'TCB'
  | 'TPB'
  | 'BIDV'
  | 'ICB'
  | 'VPB'
  | 'VIB'
  | 'OCB';

export interface PaymentSettings {
  id: string;
  bankCode: VietQrBankCode;
  accountNumber: string;
  accountName: string;
  isEnabled: boolean;
  updatedAt: string;
  updatedBy?: string | null;
}

export interface PricingPlanRecord {
  id: string;
  name: string;
  plan: AccountPlan;
  durationDays: number;
  priceVnd: number;
  badge: string;
  description: string;
  isActive: boolean;
  sortOrder: number;
  updatedAt?: string;
}

export type PaymentOrderStatus = 'pending' | 'paid' | 'expired';

export interface PaymentOrderRecord {
  id: string;
  orderCode: string;
  userId: string;
  userEmail: string;
  planId: string;
  planName: string;
  plan: AccountPlan;
  durationDays: number;
  amountVnd: number;
  status: PaymentOrderStatus;
  createdAt: string;
  expiresAt: string;
  paidAt?: string | null;
  approvedBy?: string | null;
}

export interface RevenueSummary {
  monthRevenueVnd: number;
  totalRevenueVnd: number;
  paidOrdersCount: number;
  pendingOrdersCount: number;
}
