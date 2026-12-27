import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  AudioLines,
  Crown,
  Gauge,
  History,
  Loader2,
  Menu,
  Shield,
  Zap,
} from 'lucide-react';
import type {
  AccountSyncState,
  AiSpeakerDetectionBadge,
  ApiKeyState,
  AuthBackendMode,
  BuiltinBgmId,
  CharacterProfile,
  CustomAudioAsset,
  DialogueLine,
  ExportAspectRatio,
  GeminiVoiceId,
  GlossaryEntry,
  KeyPoolStatus,
  LineTimingMetrics,
  MediaAnalysisApiResponse,
  MixerSettings,
  PipelineProgress,
  PipelineTimingSummary,
  RecordingHistoryItem,
  RecordingTake,
  ScriptContextId,
  Step1InputTab,
  StoredApiKey,
  StoredRecordingRecord,
  SystemAnnouncement,
  ThemeMode,
  ToastItem,
  ToastTone,
  TtsModelId,
  UserProfile,
  VideoFitMode,
  VisualKeyframe,
  VoiceMode,
} from './types';
import {
  BUILTIN_BGM_LIST,
  GEMINI_VOICES,
  INITIAL_CHARACTERS,
  INITIAL_LINES,
  normalizeLegacyBgmId,
  SAMPLE_IDEAS,
  TTS_MODEL_OPTIONS,
} from './data/presets';
import {
  buildCastAndLinesFromMediaAnalysis,
  buildCastAndLinesFromTranslation,
  buildCharactersFromSpeakerDetection,
  buildCombinedMasterAudioCacheKey,
  buildCombinedSingleSpeakerStyle,
  buildSpeechStylePrompt,
  estimateTtsApiCalls,
  getVisibleCharactersForMode,
  parseTimestampToSeconds,
  reorderList,
  resolveCharacterLiveActingPrompt,
  resolveCharacterPreviewGreeting,
  resolveLineEffectiveVoice,
  syncLinesForVoiceMode,
} from './utils/scriptHelpers';
import {
  ageGroupCodeToVietnamese,
  buildTtsActingPrompt,
  genderCodeToVietnamese,
  getDefaultAgeRangeForGroup,
  normalizeAgeGroupCode,
  normalizeGenderCode,
  resolveCharacterVoiceProfile,
} from './utils/voiceProfileEngine';
import { mapVoiceModeToDetectedMode } from './utils/speakerDetection';
import { sanitizeGlossaryEntries } from './utils/glossary';
import {
  buildProjectDownloadFilename,
  buildProjectFileJson,
  parseProjectFileJson,
} from './utils/projectFile';
import {
  canUseBatchQueueAccess,
  enqueueBatchFiles,
  executeBatchQueue,
  MAX_BATCH_QUEUE_FILES,
  requeueFailedBatchItems,
  type BatchQueueItem,
} from './utils/batchQueue';
import {
  getDailyQuotaSnapshot,
  recordApiQuotaEvent,
  subscribeDailyQuota,
} from './utils/dailyQuotaTracker';
import {
  cloneLineTimingMetrics,
  cloneScriptSnapshot,
  enforceHistoryLimit,
  formatRecordingDurationMMSS,
  formatRecordingTimestamp,
  generateRecordingAutoTitle,
  MAX_RECORDING_HISTORY,
  sanitizeWavDownloadFilename,
} from './utils/recordingHistoryHelpers';
import {
  clearAllRecordingsFromDb,
  clearAutoSaveFolderHandle,
  deleteRecordingFromDb,
  loadAutoSaveFolderHandle,
  loadRecordingBlobsFromDb,
  loadRecordingHistoryMetaFromDb,
  renameRecordingInDb,
  saveAutoSaveFolderHandle,
  saveRecordingToDb,
  stripRecordingBlobs,
  updateRecordingScriptSnapshotInDb,
} from './utils/recordingHistoryDb';
import {
  buildDubbedVideoFilename,
  classifyFsError,
  detectDirectoryPickerEnvironment,
  IFRAME_BLOCKED_HINT,
  pickAutoSaveDirectory,
  requestFolderPermission,
  triggerBrowserDownload,
  verifyFolderPermission,
  writeBlobToDirectory,
  type ExportedVideoAsset,
  type FileSystemDirectoryHandleLike,
  type FolderPermissionState,
} from './utils/autoSaveFolder';
import {
  applySubtitlePreset,
  buildHardsubCues,
  buildSubtitlePresetOverridePatch,
  hasSubtitleStyleOverride,
  loadSubtitleStyleConfig,
  resolveSubtitleStyleForSegment,
  sanitizeSubtitleStyleConfig,
  saveSubtitleStyleConfig,
  type SubtitlePresetId,
  type SubtitleStyleConfig,
  type SubtitleStyleOverride,
} from './utils/khmerSubtitleRenderer';
import { exportHardsubbedVideo } from './services/hardsubExporter';
import {
  DEFAULT_API_KEY_STATE,
  DEFAULT_SYSTEM_KEY_META,
  formatCountdownMs,
  getActiveKeyCandidate,
  getEarliestCooldownRecoveryMs,
  getOrderedGroqApiKeys,
  resolvePoolStatus,
  sanitizeAzureSpeechKey,
  sanitizeAzureSpeechRegion,
  summarizeApiKeyVaultCounts,
  summarizePoolHealth,
  SYSTEM_KEY_ID,
  updatePoolKeyModelCooldown,
  updatePoolKeyStatus,
} from './utils/apiKeyManager';
import {
  clearAllKeyModelQuotas,
  clearDiscoveredModelsCache,
  clearKeyModelQuotasForKey,
  clearSessionTimeoutDeprioritizedModels,
  clearSessionZeroQuotaDeprioritizedModels,
  DEFAULT_ANALYSIS_PRO_MODEL,
  getCachedDiscoveredModelsForKey,
  hydrateKeyModelCooldownsFromVault,
  isMediaTimeoutProneModel,
  isShortTtsExclamation,
  PERSISTENT_COOLDOWN_SYNC_MIN_SEC,
  purgeLegacyModelDiscoveryCaches,
  setCachedDiscoveredModelsForKey,
} from './utils/geminiModelSelector';
import { evaluateAccountAccess } from './utils/authCrypto';
import {
  AUTHOR_SUPPORT_TELEGRAM_URL,
  AUTHOR_SUPPORT_ZALO_URL,
  checkVideoDurationAllowance,
  evaluateCommercialAccess,
  FORCED_LOGOUT_MESSAGE,
  SESSION_HEARTBEAT_INTERVAL_MS,
} from './utils/commercialPlan';
import {
  getCurrentUserProfile,
  resolveActiveAuthMode,
  shouldAcceptIncomingProfileUpdate,
  signOutAccount,
  subscribeSupabaseAuthChanges,
} from './services/authService';
import {
  getSupabaseConnectionDiagnostics,
  initializeSupabaseRuntimeConfig,
  type SupabaseConnectionDiagnostics,
} from './services/supabaseClient';
import {
  loadAccountVault,
  purgeLegacyUnscopedStorage,
  syncAccountVault,
} from './services/accountSyncService';
import {
  fetchActiveAnnouncement,
  logUsageEvent,
  validateActiveSession,
} from './services/commercialService';
import { voicePreviewCache } from './utils/voicePreviewCache';
import {
  analyzeMediaFileUpload,
  analyzeMediaInline,
  autoCastCharacters,
  detectMediaSpeakersFileUpload,
  detectMediaSpeakersInline,
  fetchAvailableAnalysisModels,
  fetchZeroConfigStatus,
  getPreferGroqLlmOffload,
  getPreferPersonalAzureTts,
  isAbortError,
  isZeroConfigTerminalError,
  registerApiKeyExecutionContext,
  setActiveZeroConfigJobId,
  setPreferGroqLlmOffload,
  setPreferPersonalAzureTts,
  setServerHasSystemApiKey,
  setFreeAiProviderAvailability,
  beginGeminiManagedVideoJob,
  type FreeAiProviderAvailability,
  type GeminiBudgetStatus,
  StudioApiError,
  SYSTEM_TRIAL_OVERLOAD_MESSAGE,
  QUOTA_UNALLOCATED_MESSAGE,
  QUOTA_UNALLOCATED_DETAIL,
  synthesizeMultiSpeakerTts,
  synthesizeSingleLineTts,
  TIMEOUT_MEDIA_CHUNK_MS,
  transcribeMediaAudioInline,
  translateTranscriptToKhmer,
  translateVietnameseToKhmer,
  type TranscribedMediaStageResult,
  type ZeroConfigTrialStatus,
} from './services/studioApi';
import {
  buildGroqTranscriptForGeminiStep1B,
  GROQ_MAX_AUDIO_BYTES,
  scrubGroqErrorText,
  transcribeAudioWithGroqKeyPool,
} from './services/groqSttClient';
import {
  buildInitialModelQueue,
  isRecoverableMediaFormatError,
  selectStableRescueModels,
} from './utils/modelSelector';
import {
  formatMediaDiagnosticsRawError,
  type MediaAnalysisAttemptDiagnostic,
} from './utils/mediaResponseParser';
import {
  computeTrialAwareConcurrency,
  computeTrialAwareLaunchStaggerMs,
  runAdaptiveParallelPool,
} from './utils/parallelPool';
import {
  buildPersistentTtsCacheKey,
  buildTtsSegmentCacheKey,
  TtsSegmentCache,
} from './utils/ttsSegmentCache';
import {
  base64ToArrayBuffer,
  buildAnalysisCacheKey,
  clearAllStudioCacheFromDb,
  getCachedAnalysisFromDb,
  getCachedTtsAudioFromDb,
  saveCachedAnalysisToDb,
  saveCachedTtsAudioToDb,
  type TranslationQualityMode,
} from './utils/studioCacheDb';
import { isSkippableTtsLine } from './utils/ttsLineMerger';
import {
  buildSpeakerBatchPlans,
  splitBatchAudioBufferIntoLineBuffers,
  type SpeakerBatchPlan,
} from './audio/ttsBatchSplitter';
import { trimAudioBufferSilence } from './audio/silenceTrimmer';
import {
  encodeWav16BitPcmAsync,
  terminateDspWorker,
} from './audio/dspWorkerClient';
import {
  LONG_MEDIA_CHUNK_THRESHOLD_SEC,
  mergeChunkedMediaResponses,
  snapSegmentsToSpeechOnset,
  splitMonoSamplesIntoWavChunksAsync,
  type AudioChunkSlice,
} from './audio/silenceChunker';
import {
  prewarmStudioBackgroundResources,
  prewarmWebAudioContext,
  triggerDeferredFfmpegPrewarm,
} from './audio/prewarm';
import {
  getBuiltinBgmBuffer,
  previewPlayer,
} from './audio/synthLibrary';
import {
  base64GeminiAudioToWavBlob,
  clearDecodedAudioCache,
  createSilentAudioBuffer,
  decodeArrayBufferGeminiAudio,
  decodeBase64GeminiAudio,
  decodeUploadedAudioFile,
  getOrDecodeCachedAudioBuffer,
  renderStudioMix,
  type MixVoiceSegment,
} from './audio/mixer';
import {
  clearInstrumentalTrackCache,
  extractInstrumentalTrack,
  getCachedInstrumentalTrack,
  type InstrumentalMode,
} from './audio/vocalRemover';
import {
  hasPronounceableContent,
  sanitizeTtsText,
} from './utils/ttsHelpers';
import {
  blobToBase64,
  extractMono16kWavFromFile,
  extractVideoFramesAtTimesBase64,
  extractVideoKeyframesBase64,
  isVideoMedia,
  MAX_DIRECT_INLINE_BYTES,
  MAX_ORIGINAL_VIDEO_RETRY_BYTES,
  prepareMediaPayloadForAnalysis,
  prepareOriginalMediaPayload,
  SilentMediaError,
  validateMediaFile,
  VERCEL_PROXY_SAFE_BINARY_BYTES,
  type PreparedMediaPayload,
} from './audio/mediaExtractor';
import { addDiagnosticLog } from './utils/diagnosticsLog';
import { muxVideoWithDubbedAudio } from './audio/videoMuxer';
import { ScriptTranslatorSection } from './components/ScriptTranslatorSection';
import { CharacterCastSection } from './components/CharacterCastSection';
import { DialogueTimelineSection } from './components/DialogueTimelineSection';
import { PipelineStatusBar } from './components/PipelineStatusBar';
import { RenderAndHistoryPanel } from './components/RenderAndHistoryPanel';
import type { WaveformPlaySignal } from './components/WaveformPlayerCard';
import type { ApiKeyModalTab } from './components/ApiKeyManagerModal';
import { ToastContainer } from './components/ToastContainer';
import { AuthGateScreen } from './components/AuthGateScreen';
import { AccountMenuHeader } from './components/AccountMenuHeader';
import { AccountStatusGate } from './components/AccountStatusGate';
import { SystemAnnouncementBanner } from './components/SystemAnnouncementBanner';
import {
  StudioStepperBar,
  type StudioStepNumber,
} from './components/StudioStepperBar';
import {
  StudioSidebar,
  type SidebarWorkspaceView,
} from './components/StudioSidebar';
import { Step3VideoPreviewStage } from './components/Step3VideoPreviewStage';
import { Step3StudioControlPanel } from './components/Step3StudioControlPanel';

const ApiKeyManagerModal = lazy(() =>
  import('./components/ApiKeyManagerModal').then((m) => ({
    default: m.ApiKeyManagerModal,
  }))
);
const SyncVideoPreviewModal = lazy(() =>
  import('./components/SyncVideoPreviewModal').then((m) => ({
    default: m.SyncVideoPreviewModal,
  }))
);
const DiagnosticsModal = lazy(() =>
  import('./components/DiagnosticsModal').then((m) => ({
    default: m.DiagnosticsModal,
  }))
);
const LicenseActivationModal = lazy(() =>
  import('./components/LicenseActivationModal').then((m) => ({
    default: m.LicenseActivationModal,
  }))
);
const AdminDashboardModal = lazy(() =>
  import('./components/AdminDashboardModal').then((m) => ({
    default: m.AdminDashboardModal,
  }))
);
const ClearCacheModal = lazy(() =>
  import('./components/ClearCacheModal').then((m) => ({
    default: m.ClearCacheModal,
  }))
);
const GlossaryModal = lazy(() =>
  import('./components/GlossaryModal').then((m) => ({
    default: m.GlossaryModal,
  }))
);

const THEME_STORAGE_KEY = 'khmer_studio_theme_v1';

const DEFAULT_MIXER_SETTINGS: MixerSettings = {
  bgmSelection: 'none',
  bgmVolume: 35,
  fadeInOut: true,
  autoDucking: true,
  playbackSpeed: 1.0,
  linePauseSec: 0.5,
  synthesisMode: 'seamless',
  ttsModel: 'auto',
  videoTimeSync: false,
  autoFitToSlot: true,
  keepOriginalVideoAudio: true,
  originalAudioVolume: 90,
  originalSpeechDuckLevel: 25,
  vocalRemovalMode: 'auto',
};

/**
 * Fast client-side duration probe for dropped <=10MB videos/audio so the Free 60s
 * ceiling is checked accurately before any Gemini API call even when Auto-Analyze is ON.
 */
function probeMediaFileDurationSec(file: File): Promise<number | null> {
  if (typeof document === 'undefined' || typeof URL === 'undefined') {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const isAudioOnly =
      file.type.startsWith('audio/') ||
      /\.(mp3|wav|m4a|ogg|aac|flac)$/i.test(file.name);
    const el = document.createElement(isAudioOnly ? 'audio' : 'video');
    el.preload = 'metadata';
    const objUrl = URL.createObjectURL(file);
    let settled = false;
    const finish = (val: number | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      el.onloadedmetadata = null;
      el.onerror = null;
      try {
        el.removeAttribute('src');
        el.load();
      } catch {
        // Ignore cleanup errors
      }
      URL.revokeObjectURL(objUrl);
      resolve(val);
    };
    const timer = window.setTimeout(() => finish(null), 1500);
    el.onloadedmetadata = () => {
      const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : null;
      finish(dur);
    };
    el.onerror = () => finish(null);
    el.src = objUrl;
  });
}
const AUTO_ANALYZE_MEDIA_STORAGE_KEY = 'khmer_studio_auto_analyze_media_v1';
const AUTO_PILOT_STORAGE_KEY = 'khmer_studio_auto_pilot_v1';
const AUTO_SAVE_VIDEO_STORAGE_KEY = 'khmer_studio_auto_save_video_v1';
const TRANSLATION_QUALITY_STORAGE_KEY = 'khmer_studio_translation_quality_v1';

function loadInitialTheme(): ThemeMode {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return 'dark';
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    return stored === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

function loadInitialAutoAnalyzeMedia(): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return true;
    const stored = window.localStorage.getItem(AUTO_ANALYZE_MEDIA_STORAGE_KEY);
    if (stored === 'false') return false;
    return true;
  } catch {
    return true;
  }
}

function loadInitialAutoPilot(): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return false;
    return window.localStorage.getItem(AUTO_PILOT_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

function loadInitialAutoSaveVideo(): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return true;
    const stored = window.localStorage.getItem(AUTO_SAVE_VIDEO_STORAGE_KEY);
    if (stored === 'false') return false;
    return true;
  } catch {
    return true;
  }
}

function loadInitialTranslationQuality(): TranslationQualityMode {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return 'fast';
    return window.localStorage.getItem(TRANSLATION_QUALITY_STORAGE_KEY) === 'pro'
      ? 'pro'
      : 'fast';
  } catch {
    return 'fast';
  }
}

export default function App() {
  // Theme (Light / Dark Mode)
  const [theme, setTheme] = useState<ThemeMode>(loadInitialTheme);

  // Auth & Account Sync State (2-mode: Supabase Cloud or Local Mode)
  const [authBackendMode, setAuthBackendMode] = useState<AuthBackendMode>(() =>
    resolveActiveAuthMode()
  );
  const [supabaseDiagnostics, setSupabaseDiagnostics] =
    useState<SupabaseConnectionDiagnostics>(() => getSupabaseConnectionDiagnostics());
  const [authLoading, setAuthLoading] = useState<boolean>(true);
  const [currentUser, setCurrentUser] = useState<UserProfile | null>(null);
  const [azureFallbackConsent, setAzureFallbackConsent] = useState(false);
  const currentUserRef = useRef<UserProfile | null>(currentUser);
  currentUserRef.current = currentUser;
  useEffect(() => {
    try { setAzureFallbackConsent(Boolean(currentUser?.id && localStorage.getItem('khmer_azure_consent_'+currentUser.id)==='1')); }
    catch { setAzureFallbackConsent(false); }
    setGeminiBudgetStatus(undefined);
  }, [currentUser?.id]);

  const [isPasswordRecoveryMode, setIsPasswordRecoveryMode] = useState<boolean>(false);
  const [forcedLogoutNotice, setForcedLogoutNotice] = useState<string | null>(null);
  const [isLicenseModalOpen, setIsLicenseModalOpen] = useState<boolean>(false);
  const [isAdminModalOpen, setIsAdminModalOpen] = useState<boolean>(false);
  const [isDiagnosticsModalOpen, setIsDiagnosticsModalOpen] = useState<boolean>(false);
  const [systemAnnouncement, setSystemAnnouncement] = useState<SystemAnnouncement | null>(null);
  const [dismissedAnnouncementKey, setDismissedAnnouncementKey] = useState<string | null>(null);
  const [accountSyncState, setAccountSyncState] = useState<AccountSyncState>('idle');
  const [lastSyncedAtIso, setLastSyncedAtIso] = useState<string | null>(null);
  const hydratedUserIdRef = useRef<string | null>(null);
  const lastSyncedFingerprintRef = useRef<string | null>(null);
  const syncDebounceTimerRef = useRef<number | null>(null);
  const ensureActionAllowedRef = useRef<
    (options?: {
      requiresProFeature?: boolean;
      videoDurationSec?: number | null;
    }) => Promise<boolean>
  >(async () => true);

  // BYOK API Key Pool State (always starts empty in RAM until authenticated account hydrates its vault)
  const [apiKeyState, setApiKeyState] = useState<ApiKeyState>(() => ({
    ...DEFAULT_API_KEY_STATE,
    keys: [],
    systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
  }));
  const [isApiKeyModalOpen, setIsApiKeyModalOpen] = useState(false);
  const [apiKeyModalInitialTab, setApiKeyModalInitialTab] =
    useState<ApiKeyModalTab>('single');
  const [apiKeyModalExpandGuide, setApiKeyModalExpandGuide] = useState(false);
  const [hasSystemEnvKey, setHasSystemEnvKey] = useState(false);
  const hasSystemEnvKeyRef = useRef(false);
  hasSystemEnvKeyRef.current = hasSystemEnvKey;
  const [geminiBudgetStatus, setGeminiBudgetStatus] = useState<GeminiBudgetStatus | undefined>(undefined);
  const [freeAiStatus, setFreeAiStatus] = useState<Partial<FreeAiProviderAvailability>>({});
  const [hasVocalRemovalApi, setHasVocalRemovalApi] = useState<boolean | undefined>(undefined);
  const [zeroConfigStatus, setZeroConfigStatus] = useState<ZeroConfigTrialStatus | null>(null);
  const zeroConfigStatusRef = useRef<ZeroConfigTrialStatus | null>(null);
  zeroConfigStatusRef.current = zeroConfigStatus;
  const AUTO_VIDEO_TTS_ROTATION: readonly TtsModelId[] = [
    'gemini-3.8-flash-tts',
    'gemini-2.5-flash-preview-tts',
    'gemini-3.8-flash-lite-tts',
  ];
  const videoTtsModelRotationRef = useRef<number>(Math.floor(Math.random() * 3));
  const pinnedTtsModelRef = useRef<TtsModelId | null>(null);

  const openApiKeyModal = useCallback(
    (tab: ApiKeyModalTab = 'single', options?: { expandGuide?: boolean }) => {
      setApiKeyModalInitialTab(tab);
      setApiKeyModalExpandGuide(Boolean(options?.expandGuide));
      setIsApiKeyModalOpen(true);
    },
    []
  );

  const refreshZeroConfigStatus = useCallback(async () => {
    try {
      const status = await fetchZeroConfigStatus();
      setZeroConfigStatus(status);
    } catch {
      // Ignore transient status fetch issues
    }
  }, []);

  // Custom Glossary (Synced per account via user_api_vault.settings.glossary)
  const [glossary, setGlossary] = useState<GlossaryEntry[]>([]);
  const glossaryRef = useRef<GlossaryEntry[]>(glossary);
  glossaryRef.current = glossary;
  const [isGlossaryModalOpen, setIsGlossaryModalOpen] = useState(false);
  const activeGlossaryCount = useMemo(
    () => glossary.filter((item) => item.enabled).length,
    [glossary]
  );

  // Toast Notifications
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastTimersRef = useRef<number[]>([]);

  const pushToast = useCallback(
    (
      tone: ToastTone,
      title: string,
      description?: string,
      action?: { label: string; onClick: () => void }
    ) => {
      const id = `toast_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      setToasts((prev) => [
        ...prev.slice(-3),
        {
          id,
          tone,
          title,
          description,
          actionLabel: action?.label,
          onAction: action?.onClick,
        },
      ]);
      const timerId = window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
        toastTimersRef.current = toastTimersRef.current.filter((t) => t !== timerId);
      }, 5200);
      toastTimersRef.current.push(timerId);
    },
    []
  );

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  // Step 1: Active Workspace View, Step, Voice Mode, Tabs (Media vs Text) & Script Translator
  const [workspaceView, setWorkspaceView] = useState<SidebarWorkspaceView>('studio');
  const [isMobileSidebarOpen, setIsMobileSidebarOpen] = useState(false);
  const [activeStep, setActiveStep] = useState<StudioStepNumber>(1);
  const [activeVideoLineId, setActiveVideoLineId] = useState<string | null>(null);
  const [voiceMode, setVoiceMode] = useState<VoiceMode>('dual');
  const [step1Tab, setStep1Tab] = useState<Step1InputTab>('media');
  const [isStep1Collapsed, setIsStep1Collapsed] = useState(false);
  const [vietnameseInput, setVietnameseInput] = useState<string>(
    SAMPLE_IDEAS[0].vietnameseScript
  );
  const [selectedContext, setSelectedContext] = useState<ScriptContextId>('daily_family');
  const [scriptTitle, setScriptTitle] = useState<string>('Quán cà phê sáng Phnom Penh');
  const [contextSummary, setContextSummary] = useState<string>(
    'Dùng cặp xưng hô បង / អូន thân mật kèm từ đệm khẩu ngữ ហ្នឹង, ណា, តើ tự nhiên.'
  );
  const [validationError, setValidationError] = useState<string | null>(null);

  // Step 1 Tab 2: Video/Audio Drag & Drop State + Unified Auto Model Discovery State
  const [lastUsedAnalysisModel, setLastUsedAnalysisModel] = useState<string>(() => {
    purgeLegacyModelDiscoveryCaches();
    return DEFAULT_ANALYSIS_PRO_MODEL;
  });
  const [discoveredModels, setDiscoveredModels] = useState<string[]>(
    () => getCachedDiscoveredModelsForKey(SYSTEM_KEY_ID)?.analysisModels ?? []
  );
  const discoveredModelsRef = useRef<string[]>(discoveredModels);
  discoveredModelsRef.current = discoveredModels;
  const [isLoadingModels, setIsLoadingModels] = useState(false);
  const [autoAnalyzeOnDrop, setAutoAnalyzeOnDrop] = useState<boolean>(
    loadInitialAutoAnalyzeMedia
  );
  const [autoPilotEnabled, setAutoPilotEnabled] = useState<boolean>(loadInitialAutoPilot);
  const autoPilotEnabledRef = useRef<boolean>(autoPilotEnabled);
  autoPilotEnabledRef.current = autoPilotEnabled;
  const [preferGroqLlmOffload, setPreferGroqLlmOffloadState] = useState<boolean>(() =>
    getPreferGroqLlmOffload()
  );
  const [preferPersonalAzureTts, setPreferPersonalAzureTtsState] = useState<boolean>(() =>
    getPreferPersonalAzureTts()
  );
  const [topBarQuotaSnapshot, setTopBarQuotaSnapshot] = useState(() => getDailyQuotaSnapshot());

  useEffect(() => {
    const syncQuota = () => setTopBarQuotaSnapshot(getDailyQuotaSnapshot());
    const unsub = subscribeDailyQuota(syncQuota);
    return () => unsub();
  }, []);
  const [translationQuality, setTranslationQuality] = useState<TranslationQualityMode>(
    loadInitialTranslationQuality
  );
  const translationQualityRef = useRef<TranslationQualityMode>(translationQuality);
  translationQualityRef.current = translationQuality;
  const [isRunningAutoPilot, setIsRunningAutoPilot] = useState<boolean>(false);
  const isRunningAutoPilotRef = useRef<boolean>(false);
  // Batch Queue (5-10 videos sequential processing for Pro / Agency / Admin)
  const [batchItems, setBatchItems] = useState<BatchQueueItem[]>([]);
  const batchItemsRef = useRef<BatchQueueItem[]>(batchItems);
  batchItemsRef.current = batchItems;
  const [isBatchRunning, setIsBatchRunning] = useState<boolean>(false);
  const isBatchRunningRef = useRef<boolean>(false);
  const [isBatchPaused, setIsBatchPaused] = useState<boolean>(false);
  const isBatchPausedRef = useRef<boolean>(false);
  const batchCancelRef = useRef<boolean>(false);
  const batchPauseResolversRef = useRef<Array<() => void>>([]);
  const resolveBatchPauseWaiters = useCallback(() => {
    const waiters = batchPauseResolversRef.current.splice(0);
    for (const resolve of waiters) {
      resolve();
    }
  }, []);
  const lastStageTimingRef = useRef<Partial<PipelineTimingSummary>>({});
  const [mediaFile, setMediaFile] = useState<File | null>(null);
  const [mediaPreviewUrl, setMediaPreviewUrl] = useState<string | null>(null);
  const [mediaDurationSec, setMediaDurationSec] = useState<number | null>(null);
  const [isSyncPreviewOpen, setIsSyncPreviewOpen] = useState(false);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const mediaErrorRef = useRef<string | null>(null);
  mediaErrorRef.current = mediaError;
  const [mediaRawError, setMediaRawError] = useState<string | null>(null);
  const [mediaStepIndex, setMediaStepIndex] = useState<1 | 2 | 3 | null>(null);
  const [mediaStepLabel, setMediaStepLabel] = useState<string>('');
  const [aiSpeakerBadge, setAiSpeakerBadge] = useState<AiSpeakerDetectionBadge | null>(null);
  const [isDetectingSpeakers, setIsDetectingSpeakers] = useState(false);
  const [poolClockMs, setPoolClockMs] = useState<number>(() => Date.now());
  const [hasRetryAction, setHasRetryAction] = useState(false);
  const lastFailedActionRef = useRef<(() => void) | null>(null);
  const lastMediaActionRef = useRef<(() => void) | null>(null);
  const isAnalyzingMediaRef = useRef(false);
  const analysisAbortRef = useRef<AbortController | null>(null);
  const ttsRenderAbortRef = useRef<AbortController | null>(null);
  const [analysisStartedAtMs, setAnalysisStartedAtMs] = useState<number | null>(null);
  const mediaJobSeqRef = useRef(0);
  const manualModeOverrideForMediaRef = useRef(false);
  const [isManualVoiceModeLocked, setIsManualVoiceModeLocked] = useState(false);
  const setManualVoiceModeLock = useCallback((locked: boolean) => {
    manualModeOverrideForMediaRef.current = locked;
    setIsManualVoiceModeLocked(locked);
  }, []);
  const preparedMediaCacheRef = useRef<{
    file: File;
    payload: PreparedMediaPayload;
    compactForServerProxy: boolean;
  } | null>(null);
  const visualKeyframesCacheRef = useRef<{
    file: File;
    frames: VisualKeyframe[];
  } | null>(null);
  const sawRateLimitInRenderRef = useRef(false);

  // Step 2 & 3: Cast, Dialogue Timeline & Per-Line Timing Metrics State
  const [characters, setCharacters] = useState<CharacterProfile[]>(INITIAL_CHARACTERS);
  const charactersRef = useRef<CharacterProfile[]>(characters);
  charactersRef.current = characters;
  const [relationshipSummary, setRelationshipSummary] = useState<string>(
    INITIAL_CHARACTERS[0]?.relationship || ''
  );
  const [lines, setLines] = useState<DialogueLine[]>(INITIAL_LINES);
  const [lineTimingMetrics, setLineTimingMetrics] = useState<
    Record<string, LineTimingMetrics>
  >({});
  const [cachedLineKeys, setCachedLineKeys] = useState<Set<string>>(() => new Set());
  const [castingRationale, setCastingRationale] = useState<string>('');

  // Right Column: Studio Mixer (Defaults to No BGM + Keep Original Video Audio + 1-Request Combined Mode)
  const [mixerSettings, setMixerSettings] = useState<MixerSettings>(() => ({
    ...DEFAULT_MIXER_SETTINGS,
  }));
  const [subtitleStyle, setSubtitleStyle] = useState<SubtitleStyleConfig>(() =>
    loadSubtitleStyleConfig()
  );
  const subtitleStyleRef = useRef<SubtitleStyleConfig>(subtitleStyle);
  subtitleStyleRef.current = subtitleStyle;

  const [subtitleEditScope, setSubtitleEditScope] = useState<'global' | 'segment'>('global');
  const subtitleEditScopeRef = useRef<'global' | 'segment'>(subtitleEditScope);
  subtitleEditScopeRef.current = subtitleEditScope;

  const [selectedSubtitleSegmentId, setSelectedSubtitleSegmentId] = useState<string | null>(null);
  const [previewSeekRequest, setPreviewSeekRequest] = useState<{
    timeSec: number;
    nonce: number;
  } | null>(null);

  const linesRef = useRef<DialogueLine[]>(lines);
  linesRef.current = lines;

  const effectiveSelectedSubtitleSegmentId = useMemo(() => {
    if (
      selectedSubtitleSegmentId &&
      lines.some((l) => l.id === selectedSubtitleSegmentId)
    ) {
      return selectedSubtitleSegmentId;
    }
    if (activeVideoLineId && lines.some((l) => l.id === activeVideoLineId)) {
      return activeVideoLineId;
    }
    return lines[0]?.id ?? null;
  }, [selectedSubtitleSegmentId, activeVideoLineId, lines]);

  const effectiveSelectedSubtitleSegmentIdRef = useRef<string | null>(
    effectiveSelectedSubtitleSegmentId
  );
  effectiveSelectedSubtitleSegmentIdRef.current = effectiveSelectedSubtitleSegmentId;

  const customSubtitleOverrideCount = useMemo(
    () => lines.filter((l) => hasSubtitleStyleOverride(l.subtitleStyleOverride)).length,
    [lines]
  );

  const activeRecordRef = useRef<RecordingHistoryItem | null>(null);
  const subtitleHistorySyncTimerRef = useRef<number | null>(null);

  const resetSubtitleEditScope = useCallback(() => {
    setSubtitleEditScope('global');
    setSelectedSubtitleSegmentId(null);
  }, []);

  const syncSubtitleOverridesToActiveRecord = useCallback((nextLines: DialogueLine[]) => {
    if (subtitleHistorySyncTimerRef.current !== null) {
      window.clearTimeout(subtitleHistorySyncTimerRef.current);
      subtitleHistorySyncTimerRef.current = null;
    }
    subtitleHistorySyncTimerRef.current = window.setTimeout(() => {
      subtitleHistorySyncTimerRef.current = null;
      const rec = activeRecordRef.current;
      if (!rec) return;
      if (!rec.scriptSnapshot.lines.some((sl) => nextLines.some((l) => l.id === sl.id))) {
        return;
      }
      const updatedSnapshot = cloneScriptSnapshot({
        ...rec.scriptSnapshot,
        lines: nextLines,
      });
      setHistory((prev) =>
        prev.map((item) =>
          item.id === rec.id ? { ...item, scriptSnapshot: updatedSnapshot } : item
        )
      );
      void updateRecordingScriptSnapshotInDb(rec.id, updatedSnapshot);
    }, 300);
  }, []);

  const handlePatchSubtitleStyle = useCallback(
    (patch: Partial<SubtitleStyleConfig>, explicitSegmentId?: string | null) => {
      // `enabled` always controls global Hardsub master switch
      if (typeof patch.enabled === 'boolean') {
        const enabledVal = patch.enabled;
        setSubtitleStyle((prev) => {
          const next = sanitizeSubtitleStyleConfig({ ...prev, enabled: enabledVal });
          subtitleStyleRef.current = next;
          saveSubtitleStyleConfig(next);
          return next;
        });
      }

      const restEntries = Object.entries(patch).filter(
        ([k, v]) => k !== 'enabled' && v !== undefined
      );
      if (restEntries.length === 0) return;

      const overridePatch = Object.fromEntries(restEntries) as SubtitleStyleOverride;
      const scope = subtitleEditScopeRef.current;
      const targetId =
        explicitSegmentId !== undefined
          ? explicitSegmentId
          : effectiveSelectedSubtitleSegmentIdRef.current;

      if (scope === 'segment' && targetId) {
        const nextLines = linesRef.current.map((line) => {
          if (line.id !== targetId) return line;
          const currentEffective = resolveSubtitleStyleForSegment(
            subtitleStyleRef.current,
            line.subtitleStyleOverride
          );
          const enrichedPatch: SubtitleStyleOverride = { ...overridePatch };
          if (
            enrichedPatch.bgColor !== undefined &&
            enrichedPatch.bgOpacity === undefined &&
            currentEffective.bgOpacity <= 0.01
          ) {
            enrichedPatch.bgOpacity = 0.9;
          }
          const nextOverride: SubtitleStyleOverride = {
            ...(line.subtitleStyleOverride ?? {}),
            ...enrichedPatch,
          };
          return {
            ...line,
            subtitleStyleOverride: nextOverride,
          };
        });
        linesRef.current = nextLines;
        setLines(nextLines);
        syncSubtitleOverridesToActiveRecord(nextLines);
        return;
      }

      setSubtitleStyle((prev) => {
        const enrichedPatch: Partial<SubtitleStyleConfig> = { ...overridePatch };
        if (
          enrichedPatch.bgColor !== undefined &&
          enrichedPatch.bgOpacity === undefined &&
          prev.bgOpacity <= 0.01
        ) {
          enrichedPatch.bgOpacity = 0.9;
        }
        const next = sanitizeSubtitleStyleConfig({ ...prev, ...enrichedPatch });
        subtitleStyleRef.current = next;
        saveSubtitleStyleConfig(next);
        return next;
      });
    },
    [syncSubtitleOverridesToActiveRecord]
  );

  const handleSelectSubtitlePresetScoped = useCallback(
    (preset: SubtitlePresetId, explicitSegmentId?: string | null) => {
      const scope = subtitleEditScopeRef.current;
      const targetId =
        explicitSegmentId !== undefined
          ? explicitSegmentId
          : effectiveSelectedSubtitleSegmentIdRef.current;

      if (scope === 'segment' && targetId) {
        const visualPatch = buildSubtitlePresetOverridePatch(preset);
        const nextLines = linesRef.current.map((line) => {
          if (line.id !== targetId) return line;
          return {
            ...line,
            subtitleStyleOverride: {
              ...(line.subtitleStyleOverride ?? {}),
              ...visualPatch,
            },
          };
        });
        linesRef.current = nextLines;
        setLines(nextLines);
        syncSubtitleOverridesToActiveRecord(nextLines);
        return;
      }

      setSubtitleStyle((prev) => {
        const next = applySubtitlePreset(prev, preset);
        subtitleStyleRef.current = next;
        saveSubtitleStyleConfig(next);
        return next;
      });
    },
    [syncSubtitleOverridesToActiveRecord]
  );

  const handleResetSegmentSubtitleStyle = useCallback(
    (segmentId: string) => {
      let changed = false;
      const nextLines = linesRef.current.map((line) => {
        if (line.id !== segmentId) return line;
        if (!line.subtitleStyleOverride) return line;
        changed = true;
        const { subtitleStyleOverride: _removed, ...rest } = line;
        return rest;
      });
      if (!changed) return;
      linesRef.current = nextLines;
      setLines(nextLines);
      syncSubtitleOverridesToActiveRecord(nextLines);
    },
    [syncSubtitleOverridesToActiveRecord]
  );

  const handleApplySegmentStyleToAll = useCallback(
    (segmentId: string) => {
      const seg = linesRef.current.find((l) => l.id === segmentId);
      const resolvedGlobal = resolveSubtitleStyleForSegment(
        subtitleStyleRef.current,
        seg?.subtitleStyleOverride
      );
      setSubtitleStyle(resolvedGlobal);
      subtitleStyleRef.current = resolvedGlobal;
      saveSubtitleStyleConfig(resolvedGlobal);
      const nextLines = linesRef.current.map((line) => {
        if (!line.subtitleStyleOverride) return line;
        const { subtitleStyleOverride: _removed, ...rest } = line;
        return rest;
      });
      linesRef.current = nextLines;
      setLines(nextLines);
      syncSubtitleOverridesToActiveRecord(nextLines);
      setSubtitleEditScope('global');
      pushToast(
        'success',
        'Đã đồng bộ kiểu phụ đề cho toàn bộ video',
        'Tất cả các câu thoại đã được áp dụng chung kiểu phụ đề này.'
      );
    },
    [pushToast, syncSubtitleOverridesToActiveRecord]
  );

  const handleResetAllSegmentSubtitleOverrides = useCallback(() => {
    const nextLines = linesRef.current.map((line) => {
      if (!line.subtitleStyleOverride) return line;
      const { subtitleStyleOverride: _removed, ...rest } = line;
      return rest;
    });
    linesRef.current = nextLines;
    setLines(nextLines);
    syncSubtitleOverridesToActiveRecord(nextLines);
    setSubtitleEditScope('global');
    pushToast(
      'info',
      'Đã đặt lại tất cả câu về đồng bộ chung',
      'Mọi câu thoại hiện đang sử dụng chung cấu hình phụ đề mặc định.'
    );
  }, [pushToast, syncSubtitleOverridesToActiveRecord]);

  const handleEditSegmentSubtitle = useCallback(
    (segmentId: string) => {
      setSelectedSubtitleSegmentId(segmentId);
      setSubtitleEditScope('segment');
      if (!subtitleStyleRef.current.enabled) {
        setSubtitleStyle((prev) => {
          const next = sanitizeSubtitleStyleConfig({ ...prev, enabled: true });
          subtitleStyleRef.current = next;
          saveSubtitleStyleConfig(next);
          return next;
        });
      }
      const cues = buildHardsubCues({
        lines: linesRef.current,
        lineTimingMetrics,
        defaultPauseSec: mixerSettings.linePauseSec,
      });
      const targetCue = cues.find((c) => c.lineId === segmentId);
      if (targetCue) {
        setPreviewSeekRequest({
          timeSec: targetCue.startSec + 0.05,
          nonce: Date.now(),
        });
      }
    },
    [lineTimingMetrics, mixerSettings.linePauseSec]
  );

  // Persisted Export Aspect Ratio (default 9:16 Reels/TikTok) & Fit Mode (default blur_pad)
  const [exportAspectRatio, setExportAspectRatio] = useState<ExportAspectRatio>(() => {
    try {
      const saved = window.localStorage.getItem('khmer_studio_export_aspect_ratio_v1');
      if (saved === '9:16' || saved === 'original' || saved === '16:9' || saved === '1:1') {
        return saved;
      }
    } catch {
      // Ignore storage access errors
    }
    return '9:16';
  });
  const exportAspectRatioRef = useRef<ExportAspectRatio>(exportAspectRatio);
  exportAspectRatioRef.current = exportAspectRatio;

  const handleChangeExportAspectRatio = useCallback((ratio: ExportAspectRatio) => {
    exportAspectRatioRef.current = ratio;
    setExportAspectRatio(ratio);
    try {
      window.localStorage.setItem('khmer_studio_export_aspect_ratio_v1', ratio);
    } catch {
      // Ignore storage errors
    }
  }, []);

  const [videoFitMode, setVideoFitMode] = useState<VideoFitMode>(() => {
    try {
      const saved = window.localStorage.getItem('khmer_studio_video_fit_mode_v1');
      if (saved === 'blur_pad' || saved === 'crop_fill') {
        return saved;
      }
    } catch {
      // Ignore storage access errors
    }
    return 'blur_pad';
  });
  const videoFitModeRef = useRef<VideoFitMode>(videoFitMode);
  videoFitModeRef.current = videoFitMode;

  const handleChangeVideoFitMode = useCallback((mode: VideoFitMode) => {
    videoFitModeRef.current = mode;
    setVideoFitMode(mode);
    try {
      window.localStorage.setItem('khmer_studio_video_fit_mode_v1', mode);
    } catch {
      // Ignore storage errors
    }
  }, []);

  const [customBgmList, setCustomBgmList] = useState<CustomAudioAsset[]>([]);
  const [uploadError, setUploadError] = useState<string | null>(null);

  // Preview Playback & Cache State
  const [playingAudioKey, setPlayingAudioKey] = useState<string | null>(null);
  const [previewingCharacterId, setPreviewingCharacterId] = useState<string | null>(null);
  const [playingPreviewCharacterId, setPlayingPreviewCharacterId] = useState<string | null>(null);
  const [previewingVoiceId, setPreviewingVoiceId] = useState<string | null>(null);
  const [playingVoiceId, setPlayingVoiceId] = useState<string | null>(null);
  const [previewingLineId, setPreviewingLineId] = useState<string | null>(null);
  const [playingLineId, setPlayingLineId] = useState<string | null>(null);
  const [cachedPreviewKeys, setCachedPreviewKeys] = useState<Set<string>>(() => new Set());
  const [isClearCacheModalOpen, setIsClearCacheModalOpen] = useState<boolean>(false);
  const [isClearingCache, setIsClearingCache] = useState<boolean>(false);
  const [cacheRevision, setCacheRevision] = useState<number>(0);

  // Pipeline & Persistent IndexedDB Takes History (Max 10)
  const [progress, setProgress] = useState<PipelineProgress>({
    stage: 'idle',
    message: 'Sẵn sàng biên kịch, phân vai và lồng tiếng Khmer bản xứ.',
  });
  const [history, setHistory] = useState<RecordingHistoryItem[]>([]);
  const [isLoadingHistory, setIsLoadingHistory] = useState<boolean>(true);
  const [activeTakeId, setActiveTakeId] = useState<string | null>(null);
  const [activeTakeBlobs, setActiveTakeBlobs] = useState<{
    takeId: string;
    audioBlob: Blob;
    voiceOnlyBlob?: Blob;
  } | null>(null);
  const [playingHistoryTakeId, setPlayingHistoryTakeId] = useState<string | null>(null);
  const [waveformPlaySignal, setWaveformPlaySignal] =
    useState<WaveformPlaySignal | null>(null);
  const [activeTakeUrls, setActiveTakeUrls] = useState<{
    takeId: string;
    mixedWavUrl: string;
    voiceOnlyWavUrl: string;
  } | null>(null);

  const historyRef = useRef<RecordingHistoryItem[]>([]);
  historyRef.current = history;

  const activeTakeBlobsRef = useRef<{
    takeId: string;
    audioBlob: Blob;
    voiceOnlyBlob?: Blob;
  } | null>(null);
  activeTakeBlobsRef.current = activeTakeBlobs;

  // Fallback RAM map used ONLY if IndexedDB is unavailable (e.g. strict Private/Incognito mode)
  const unavailableIdbBlobFallbackRef = useRef<
    Map<string, { audioBlob: Blob; voiceOnlyBlob?: Blob }>
  >(new Map());

  const activeTakeUrlsRef = useRef<{
    takeId: string;
    mixedWavUrl: string;
    voiceOnlyWavUrl: string;
  } | null>(null);
  activeTakeUrlsRef.current = activeTakeUrls;

  const playSignalSeqRef = useRef<number>(0);

  const mediaPreviewUrlRef = useRef<string | null>(null);
  mediaPreviewUrlRef.current = mediaPreviewUrl;

  // Video Muxing Export + Auto-Save Folder State
  const pickerEnv = useMemo(() => detectDirectoryPickerEnvironment(), []);
  const [autoSaveVideoEnabled, setAutoSaveVideoEnabled] = useState<boolean>(
    loadInitialAutoSaveVideo
  );
  const [autoSaveFolderHandle, setAutoSaveFolderHandle] =
    useState<FileSystemDirectoryHandleLike | null>(null);
  const [autoSaveFolderName, setAutoSaveFolderName] = useState<string | null>(null);
  const [folderPermission, setFolderPermission] =
    useState<FolderPermissionState>('unknown');
  const [iframeBlockedHintVisible, setIframeBlockedHintVisible] =
    useState<boolean>(false);
  const [exportTrackMode, setExportTrackMode] = useState<'mix' | 'voice'>('mix');
  const [originalAudioPercent, setOriginalAudioPercent] = useState<number>(0);
  const [forceCfrSync, setForceCfrSync] = useState<boolean>(false);
  const [isExportingVideo, setIsExportingVideo] = useState<boolean>(false);
  const [exportProgressPercent, setExportProgressPercent] = useState<number>(0);
  const [exportProgressLabel, setExportProgressLabel] = useState<string>('');
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportedVideo, setExportedVideo] = useState<ExportedVideoAsset | null>(null);
  const [isSavingVideoCopy, setIsSavingVideoCopy] = useState<boolean>(false);

  const autoSaveVideoEnabledRef = useRef<boolean>(autoSaveVideoEnabled);
  autoSaveVideoEnabledRef.current = autoSaveVideoEnabled;
  const autoSaveFolderHandleRef = useRef<FileSystemDirectoryHandleLike | null>(
    autoSaveFolderHandle
  );
  autoSaveFolderHandleRef.current = autoSaveFolderHandle;
  const exportedVideoUrlRef = useRef<string | null>(null);
  exportedVideoUrlRef.current = exportedVideo?.url ?? null;
  const videoExportAbortRef = useRef<AbortController | null>(null);

  const synthesizedLineCacheRef = useRef<TtsSegmentCache<AudioBuffer>>(
    new TtsSegmentCache<AudioBuffer>(300)
  );
  const [mergeAdjacentTtsEnabled, setMergeAdjacentTtsEnabled] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem('khmer_studio_merge_adjacent_tts_v2');
      return saved !== 'false';
    } catch {
      return true;
    }
  });
  const lastAnalysisApiStatsRef = useRef<{ apiCallsUsed: number; analysisCacheHit: boolean }>({
    apiCallsUsed: 0,
    analysisCacheHit: false,
  });

  const apiKeyStateRef = useRef<ApiKeyState>(apiKeyState);
  apiKeyStateRef.current = apiKeyState;

  // Synchronous pool updater so concurrent parallel TTS workers immediately see 429/403 status changes
  const updateApiKeyStateSync = useCallback(
    (updater: (prev: ApiKeyState) => ApiKeyState) => {
      const next = updater(apiKeyStateRef.current);
      apiKeyStateRef.current = next;
      setApiKeyState(next);
    },
    []
  );

  // Apply Dark/Light class to <html>
  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // Ignore storage errors
    }
  }, [theme]);

  // Bootstrap Runtime Public Config -> Auth Session -> Subscribe to Supabase Auth Events
  // Includes a hard 5s anti-hang timeout + finally guarantee so the app never stalls on a dark loading screen.
  useEffect(() => {
    let active = true;
    let finished = false;
    let unsubscribe: () => void = () => {};

    const finishBootstrap = () => {
      if (!active || finished) return;
      finished = true;
      setAuthLoading(false);
    };

    const safetyTimer = window.setTimeout(() => {
      finishBootstrap();
    }, 5000);

    (async () => {
      try {
        const diag = await initializeSupabaseRuntimeConfig();
        if (!active) return;
        setSupabaseDiagnostics(diag);
        setAuthBackendMode(resolveActiveAuthMode());

        try {
          unsubscribe = subscribeSupabaseAuthChanges({
            onPasswordRecovery: () => {
              if (!active) return;
              setIsPasswordRecoveryMode(true);
            },
            onSignedOut: () => {
              if (!active) return;
              hydratedUserIdRef.current = null;
              setCurrentUser(null);
            },
            onUserUpdated: (profile) => {
              if (!active) return;
              setCurrentUser((prev) =>
                shouldAcceptIncomingProfileUpdate(prev, profile) ? profile : prev
              );
            },
          });
        } catch {
          unsubscribe = () => {};
        }

        const profile = await getCurrentUserProfile();
        if (!active) return;
        setCurrentUser((prev) =>
          profile
            ? shouldAcceptIncomingProfileUpdate(prev, profile)
              ? profile
              : prev
            : null
        );
      } catch {
        if (!active) return;
        setCurrentUser(null);
      } finally {
        window.clearTimeout(safetyTimer);
        finishBootstrap();
      }
    })();

    return () => {
      active = false;
      window.clearTimeout(safetyTimer);
      unsubscribe();
    };
  }, []);

  // Hydrate isolated per-account API Key Vault & Settings upon sign-in
  useEffect(() => {
    if (!currentUser?.id) {
      hydratedUserIdRef.current = null;
      lastSyncedFingerprintRef.current = null;
      return;
    }
    let cancelled = false;
    const targetUserId = currentUser.id;
    hydratedUserIdRef.current = null;
    lastSyncedFingerprintRef.current = null;
    setAccountSyncState('syncing');

    const buildDurableKeyFingerprint = (keys: ApiKeyState['keys'], nowMs = Date.now()) => {
      const durableMinMs = PERSISTENT_COOLDOWN_SYNC_MIN_SEC * 1000;
      return keys.map((k) => {
        const durableStatus =
          k.status === 'invalid'
            ? 'invalid'
            : k.status === 'cooldown' && k.cooldownUntil && k.cooldownUntil - nowMs >= durableMinMs
              ? `cooldown:${k.cooldownUntil}`
              : 'ready';
        const durableModels = k.modelCooldowns
          ? Object.entries(k.modelCooldowns)
              .filter(([, until]) => until - nowMs >= durableMinMs)
              .sort(([a], [b]) => a.localeCompare(b))
          : [];
        return [k.id, k.label, k.key, durableStatus, durableModels];
      });
    };

    loadAccountVault(targetUserId)
      .then((vault) => {
        if (cancelled) return;
        apiKeyStateRef.current = vault.apiKeyState;
        setApiKeyState(vault.apiKeyState);
        hydrateKeyModelCooldownsFromVault(vault.apiKeyState.keys);
        if (vault.apiKeyState.keys.length === 0) {
          clearKeyModelQuotasForKey(SYSTEM_KEY_ID);
        }
        const resolvedAutoAnalyze =
          typeof vault.settings.autoAnalyzeOnDrop === 'boolean'
            ? vault.settings.autoAnalyzeOnDrop
            : autoAnalyzeOnDrop;
        const resolvedAutoSave =
          typeof vault.settings.autoSaveVideoEnabled === 'boolean'
            ? vault.settings.autoSaveVideoEnabled
            : autoSaveVideoEnabled;
        const resolvedGlossary = Array.isArray(vault.settings.glossary)
          ? sanitizeGlossaryEntries(vault.settings.glossary)
          : [];
        const resolvedPreferGroqLlm =
          typeof vault.settings.preferGroqLlmOffload === 'boolean'
            ? vault.settings.preferGroqLlmOffload
            : getPreferGroqLlmOffload();
        const resolvedPreferPersonalAzure =
          typeof vault.settings.preferPersonalAzureTts === 'boolean'
            ? vault.settings.preferPersonalAzureTts
            : getPreferPersonalAzureTts();

        if (typeof vault.settings.autoAnalyzeOnDrop === 'boolean') {
          setAutoAnalyzeOnDrop(resolvedAutoAnalyze);
        }
        if (typeof vault.settings.autoSaveVideoEnabled === 'boolean') {
          setAutoSaveVideoEnabled(resolvedAutoSave);
        }
        if (typeof vault.settings.preferGroqLlmOffload === 'boolean') {
          setPreferGroqLlmOffload(resolvedPreferGroqLlm);
          setPreferGroqLlmOffloadState(resolvedPreferGroqLlm);
        }
        if (typeof vault.settings.preferPersonalAzureTts === 'boolean') {
          setPreferPersonalAzureTts(resolvedPreferPersonalAzure);
          setPreferPersonalAzureTtsState(resolvedPreferPersonalAzure);
        }
        glossaryRef.current = resolvedGlossary;
        setGlossary(resolvedGlossary);

        // Snapshot hydrated fingerprint so newly registered accounts with 0 edits do NOT trigger a redundant upsert.
        // Intentionally omit `activeKeyId` and short (<5m) RPM cooldowns so routine rotation never spams `/api/vault`,
        // while durable invalid keys and daily RPD cooldowns (until 00:00 Pacific) DO sync across devices.
        lastSyncedFingerprintRef.current = JSON.stringify({
          userId: targetUserId,
          autoRotateOn429: vault.apiKeyState.autoRotateOn429,
          keys: buildDurableKeyFingerprint(vault.apiKeyState.keys),
          groqApiKeys: getOrderedGroqApiKeys(vault.apiKeyState),
          azureSpeechKey: vault.apiKeyState.azureSpeechKey || '',
          azureSpeechRegion: vault.apiKeyState.azureSpeechRegion || '',
          autoAnalyzeOnDrop: resolvedAutoAnalyze,
          autoSaveVideoEnabled: resolvedAutoSave,
          preferGroqLlmOffload: resolvedPreferGroqLlm,
          preferPersonalAzureTts: resolvedPreferPersonalAzure,
          theme,
          glossary: resolvedGlossary,
        });
        hydratedUserIdRef.current = targetUserId;
        setAccountSyncState('synced');
        setLastSyncedAtIso(vault.syncedAtIso ?? new Date().toISOString());
        addDiagnosticLog({
          level: 'info',
          category: 'supabase',
          message: `Đã nạp Kho API Key (${vault.apiKeyState.keys.length} Key · nguồn: ${vault.source})`,
        });

        // Silently pre-warm AudioContext and default BGM buffers in idle frames.
        // Skip proactive models.list() on login so startup keeps pinned 2-model plans with 0 extra requests.
        // Defer ~31MB FFmpeg WASM download until Step 1 completes on a video (or 8s idle fallback).
        prewarmStudioBackgroundResources({
          includeFfmpeg: false,
          onWarmModels: () => {
            const activeKeyId = apiKeyStateRef.current.activeKeyId;
            const cached = getCachedDiscoveredModelsForKey(activeKeyId)?.analysisModels ?? [];
            if (cached.length > 0) {
              setDiscoveredModels(cached);
            }
          },
        });
      })
      .catch((err) => {
        if (cancelled) return;
        hydratedUserIdRef.current = targetUserId;
        setAccountSyncState('error');
        addDiagnosticLog({
          level: 'error',
          category: 'supabase',
          message: 'Nạp Kho API Key thất bại',
          detail: err instanceof Error ? err.message : String(err),
        });
      });

    return () => {
      cancelled = true;
    };
  }, [currentUser?.id]);

  // Auto-Sync API Key Pool & Settings with 800ms debounce whenever modified by the signed-in account
  useEffect(() => {
    const userId = currentUser?.id;
    if (!userId || hydratedUserIdRef.current !== userId) {
      return;
    }

    const nowMs = Date.now();
    const durableMinMs = PERSISTENT_COOLDOWN_SYNC_MIN_SEC * 1000;
    const currentFingerprint = JSON.stringify({
      userId,
      autoRotateOn429: apiKeyState.autoRotateOn429,
      keys: apiKeyState.keys.map((k) => {
        const durableStatus =
          k.status === 'invalid'
            ? 'invalid'
            : k.status === 'cooldown' && k.cooldownUntil && k.cooldownUntil - nowMs >= durableMinMs
              ? `cooldown:${k.cooldownUntil}`
              : 'ready';
        const durableModels = k.modelCooldowns
          ? Object.entries(k.modelCooldowns)
              .filter(([, until]) => until - nowMs >= durableMinMs)
              .sort(([a], [b]) => a.localeCompare(b))
          : [];
        return [k.id, k.label, k.key, durableStatus, durableModels];
      }),
      groqApiKeys: getOrderedGroqApiKeys(apiKeyState),
      azureSpeechKey: apiKeyState.azureSpeechKey || '',
      azureSpeechRegion: apiKeyState.azureSpeechRegion || '',
      autoAnalyzeOnDrop,
      autoSaveVideoEnabled,
      preferGroqLlmOffload,
      preferPersonalAzureTts,
      theme,
      glossary,
    });

    if (lastSyncedFingerprintRef.current === currentFingerprint) {
      setAccountSyncState((prev) => (prev === 'syncing' ? 'synced' : prev));
      return;
    }

    if (syncDebounceTimerRef.current !== null) {
      window.clearTimeout(syncDebounceTimerRef.current);
      syncDebounceTimerRef.current = null;
    }

    setAccountSyncState('syncing');
    syncDebounceTimerRef.current = window.setTimeout(() => {
      syncDebounceTimerRef.current = null;
      if (hydratedUserIdRef.current !== userId) return;
      void syncAccountVault(userId, apiKeyStateRef.current, {
        autoAnalyzeOnDrop,
        autoSaveVideoEnabled,
        preferGroqLlmOffload,
        preferPersonalAzureTts,
        theme,
        glossary: glossaryRef.current,
      }).then((res) => {
        if (hydratedUserIdRef.current !== userId) return;
        if (res.ok) {
          lastSyncedFingerprintRef.current = currentFingerprint;
          setAccountSyncState('synced');
          if (res.syncedAtIso) setLastSyncedAtIso(res.syncedAtIso);
        } else {
          setAccountSyncState('error');
        }
      });
    }, 800);

    return () => {
      if (syncDebounceTimerRef.current !== null) {
        window.clearTimeout(syncDebounceTimerRef.current);
        syncDebounceTimerRef.current = null;
      }
    };
  }, [
    currentUser?.id,
    apiKeyState,
    autoAnalyzeOnDrop,
    autoSaveVideoEnabled,
    preferGroqLlmOffload,
    preferPersonalAzureTts,
    theme,
    glossary,
  ]);

  useEffect(() => {
    const cached = getCachedDiscoveredModelsForKey(apiKeyState.activeKeyId)?.analysisModels ?? [];
    setDiscoveredModels((prev) =>
      prev.length === cached.length && prev.every((m, idx) => m === cached[idx])
        ? prev
        : cached
    );
  }, [apiKeyState.activeKeyId]);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        AUTO_ANALYZE_MEDIA_STORAGE_KEY,
        autoAnalyzeOnDrop ? 'true' : 'false'
      );
    } catch {
      // Ignore storage errors
    }
  }, [autoAnalyzeOnDrop]);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        AUTO_PILOT_STORAGE_KEY,
        autoPilotEnabled ? 'true' : 'false'
      );
    } catch {
      // Ignore storage errors
    }
  }, [autoPilotEnabled]);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        TRANSLATION_QUALITY_STORAGE_KEY,
        translationQuality
      );
    } catch {
      // Ignore storage errors
    }
  }, [translationQuality]);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        'khmer_studio_merge_adjacent_tts_v2',
        mergeAdjacentTtsEnabled ? 'true' : 'false'
      );
    } catch {
      // Ignore storage errors
    }
  }, [mergeAdjacentTtsEnabled]);

  // Detect whether server has GEMINI_API_KEY & REPLICATE_API_TOKEN configured via /api/health
  useEffect(() => {
    let cancelled = false;
    fetch('/api/health', { cache: 'no-store' })
      .then((res) => (res.status === 200 ? res.json() : null))
      .then((data: { hasApiKey?: boolean; hasVocalRemovalApi?: boolean; freeAiProviders?: Partial<FreeAiProviderAvailability> } | null) => {
        if (cancelled) return;
        if (!data || typeof data !== 'object') {
          setHasSystemEnvKey(false);
          setServerHasSystemApiKey(false);
          setFreeAiProviderAvailability(null);
          setFreeAiStatus({});
          // Keep hasVocalRemovalApi as undefined so extractInstrumentalTrack still probes /api/remove-vocals
          return;
        }
        const available = Boolean(data.hasApiKey);
        setFreeAiProviderAvailability(data.freeAiProviders);
        setFreeAiStatus(data.freeAiProviders || {});
        setHasSystemEnvKey(available);
        setServerHasSystemApiKey(available);
        if (typeof data.hasVocalRemovalApi === 'boolean') {
          setHasVocalRemovalApi(data.hasVocalRemovalApi);
        }
      })
      .catch(() => {
        if (cancelled) return;
        setHasSystemEnvKey(false);
        setServerHasSystemApiKey(false);
        setFreeAiProviderAvailability(null);
        setFreeAiStatus({});
        // Keep hasVocalRemovalApi as undefined on network/404 errors so Tier 1 is not prematurely skipped
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Keep backend 0-Config trial status synced when user logs in, upgrades plan, or changes personal key pool
  useEffect(() => {
    if (!currentUser?.id) {
      setZeroConfigStatus(null);
      return;
    }
    void refreshZeroConfigStatus();
  }, [
    currentUser?.id,
    currentUser?.plan,
    currentUser?.role,
    hasSystemEnvKey,
    apiKeyState.keys.length,
    refreshZeroConfigStatus,
  ]);

  // Register live API Key Pool & Pro-First Auto-Failover context with studioApi
  useEffect(() => {
    registerApiKeyExecutionContext({
      getKeyState: () => apiKeyStateRef.current,
      autoDiscoverModels: true,
      allowAzureFallback: () => {
        try {const id=currentUserRef.current?.id;return Boolean(id&&localStorage.getItem('khmer_azure_consent_'+id)==='1');}
        catch{return false;}
      },
      onGeminiBudgetStatus: setGeminiBudgetStatus,
      isAdmin: () => currentUserRef.current?.role === 'admin',
      canUseServerFreeAi: () => {
        const user = currentUserRef.current;
        return Boolean(user && (user.role === 'admin' || user.plan === 'pro' || user.plan === 'agency'));
      },
      isPaidByokOnly: () => {
        const user = currentUserRef.current;
        return Boolean(
          user && user.role !== 'admin' && (user.plan === 'pro' || user.plan === 'agency')
        );
      },
      getAnalysisModelQueue: (preferredModel) =>
        buildInitialModelQueue(
          preferredModel,
          discoveredModelsRef.current.filter((m) => !isMediaTimeoutProneModel(m))
        ),
      getDiscoveredModels: () => discoveredModelsRef.current,
      onActiveExecution: ({ keyLabel, model, tier, kind }) => {
        if (kind === 'analysis') {
          setLastUsedAnalysisModel(model);
        }
        setProgress((prev) => ({
          ...prev,
          activeKeyLabel: keyLabel,
          activeModelName: model,
          activeModelTier: tier,
        }));
      },
      onTierDowngrade: ({ kind, toModel }) => {
        // Silent Rotation: update active model state quietly without popups/toasts/banners
        if (kind === 'analysis') {
          setLastUsedAnalysisModel(toModel);
        }
      },
      onRotateKey: ({ toKeyId, reason }) => {
        // Silent Rotation: switch active key & update internal pool status without interrupting the user
        updateApiKeyStateSync((prev) => ({
          ...prev,
          activeKeyId: toKeyId,
        }));
        if (reason === 'rate_limit') {
          sawRateLimitInRenderRef.current = true;
        }
      },
      onMarkKeyStatus: (keyId, status, options) => {
        updateApiKeyStateSync((prev) => updatePoolKeyStatus(prev, keyId, status, options));
      },
      onMarkKeyModelCooldown: (keyId, model, cooldownUntilMs) => {
        updateApiKeyStateSync((prev) =>
          updatePoolKeyModelCooldown(prev, keyId, model, cooldownUntilMs)
        );
      },
      onTransientStatus: (event) => {
        // Show 429 Auto-Wait & Resume countdown live in PipelineStatusBar (Cancel remains active);
        // keep transient 503/504 retries silent in UI.
        if (event.status === 429 && event.message) {
          setProgress((prev) => ({
            ...prev,
            message: event.message,
          }));
        }
      },
      onModelFailover: ({ kind, toModel }) => {
        // Silent failover: keep 'auto' intact so future requests still prioritize Pro first
        if (kind === 'analysis') {
          setLastUsedAnalysisModel(toModel);
          setDiscoveredModels((prev) => (prev.includes(toModel) ? prev : [toModel, ...prev]));
        }
      },
    });
  }, [updateApiKeyStateSync]);

  // Hydrate up to 10 persisted WAV metadata entries (WITHOUT keeping audio Blobs in RAM)
  useEffect(() => {
    if (!currentUser?.id) {
      setHistory([]);
      setActiveTakeId(null);
      setActiveTakeBlobs(null);
      unavailableIdbBlobFallbackRef.current.clear();
      setIsLoadingHistory(false);
      return;
    }
    let cancelled = false;
    setIsLoadingHistory(true);
    loadRecordingHistoryMetaFromDb(currentUser.id)
      .then((res) => {
        if (cancelled) return;
        if (res.ok && res.data.length > 0) {
          setHistory(res.data);
          setActiveTakeId(res.data[0].id);
        } else {
          setHistory([]);
          setActiveTakeId(null);
          setActiveTakeBlobs(null);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setIsLoadingHistory(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [currentUser?.id]);

  // Persist auto-save video toggle preference
  useEffect(() => {
    try {
      window.localStorage.setItem(
        AUTO_SAVE_VIDEO_STORAGE_KEY,
        autoSaveVideoEnabled ? 'true' : 'false'
      );
    } catch {
      // Ignore storage errors
    }
  }, [autoSaveVideoEnabled]);

  // Hydrate persisted Auto-Save Folder handle from IndexedDB (read-only permission check)
  useEffect(() => {
    let cancelled = false;
    loadAutoSaveFolderHandle()
      .then(async (res) => {
        if (cancelled || !res.ok || !res.data) return;
        const { handle, folderName } = res.data;
        const perm = await verifyFolderPermission(handle, 'readwrite');
        if (cancelled) return;
        setAutoSaveFolderHandle(handle);
        setAutoSaveFolderName(folderName || handle.name);
        setFolderPermission(perm);
      })
      .catch(() => {
        // Ignore IndexedDB hydration errors cleanly
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Cleanup media preview URLs, active take Object URLs, exported video URLs & pending timers on unmount / page unload
  useEffect(() => {
    const revokeLiveUrls = () => {
      if (videoExportAbortRef.current) {
        videoExportAbortRef.current.abort();
        videoExportAbortRef.current = null;
      }
      if (mediaPreviewUrlRef.current) {
        URL.revokeObjectURL(mediaPreviewUrlRef.current);
        mediaPreviewUrlRef.current = null;
      }
      if (activeTakeUrlsRef.current) {
        if (activeTakeUrlsRef.current.mixedWavUrl) {
          URL.revokeObjectURL(activeTakeUrlsRef.current.mixedWavUrl);
        }
        if (activeTakeUrlsRef.current.voiceOnlyWavUrl) {
          URL.revokeObjectURL(activeTakeUrlsRef.current.voiceOnlyWavUrl);
        }
        activeTakeUrlsRef.current = null;
      }
      if (exportedVideoUrlRef.current) {
        URL.revokeObjectURL(exportedVideoUrlRef.current);
        exportedVideoUrlRef.current = null;
      }
    };

    window.addEventListener('beforeunload', revokeLiveUrls);
    return () => {
      window.removeEventListener('beforeunload', revokeLiveUrls);
      previewPlayer.dispose();
      terminateDspWorker();
      toastTimersRef.current.forEach((timerId) => window.clearTimeout(timerId));
      toastTimersRef.current = [];
      if (subtitleHistorySyncTimerRef.current !== null) {
        window.clearTimeout(subtitleHistorySyncTimerRef.current);
        subtitleHistorySyncTimerRef.current = null;
      }
      revokeLiveUrls();
    };
  }, []);

  // Automatically refresh header pool badge right when the earliest key cooldown expires
  useEffect(() => {
    const earliest = getEarliestCooldownRecoveryMs(apiKeyState, Date.now());
    if (!earliest) return;
    const waitMs = Math.max(250, earliest - Date.now() + 250);
    const timer = window.setTimeout(() => {
      setPoolClockMs(Date.now());
    }, Math.min(waitMs, 60_000));
    return () => window.clearTimeout(timer);
  }, [apiKeyState, poolClockMs]);

  const visibleCharacters = useMemo(
    () => getVisibleCharactersForMode(characters, voiceMode),
    [characters, voiceMode]
  );

  const validLines = useMemo(
    () => lines.filter((l) => l.khmerText.trim().length > 0),
    [lines]
  );

  const apiEstimate = useMemo(
    () =>
      estimateTtsApiCalls({
        voiceMode,
        synthesisMode: mixerSettings.synthesisMode,
        validLines,
        visibleCharacters,
        videoTimeSync: mixerSettings.videoTimeSync,
        cachedKeys: cachedLineKeys,
        ttsModel: mixerSettings.ttsModel,
        speakingRate: mixerSettings.playbackSpeed,
        mergeAdjacentTtsEnabled,
      }),
    [
      voiceMode,
      mixerSettings.synthesisMode,
      mixerSettings.videoTimeSync,
      mixerSettings.ttsModel,
      mixerSettings.playbackSpeed,
      validLines,
      visibleCharacters,
      cachedLineKeys,
      mergeAdjacentTtsEnabled,
    ]
  );

  const cachedLineIds = useMemo(() => {
    const ids = new Set<string>();
    for (const line of lines) {
      if (!line.khmerText.trim()) continue;
      const resolved = resolveLineEffectiveVoice(line, voiceMode, visibleCharacters);
      const voiceProfileStyle = resolveCharacterLiveActingPrompt(resolved.character);
      const segKey = buildTtsSegmentCacheKey({
        khmerText: line.khmerText,
        voiceName: resolved.voiceId,
        speakingRate: mixerSettings.playbackSpeed,
        ttsModel: mixerSettings.ttsModel,
        emotion: line.emotion,
        actingNote: line.actingNote,
        voiceProfileStyle,
      });
      if (synthesizedLineCacheRef.current.has(segKey) || cachedLineKeys.has(segKey)) {
        ids.add(line.id);
      }
    }
    return ids;
  }, [
    lines,
    voiceMode,
    visibleCharacters,
    mixerSettings.ttsModel,
    mixerSettings.playbackSpeed,
    cachedLineKeys,
    cacheRevision,
  ]);

  const hasVideoSource = Boolean(
    mediaFile && mediaPreviewUrl && isVideoMedia(mediaFile.name, mediaFile.type)
  );

  const activeRecord = useMemo(
    () => history.find((t) => t.id === activeTakeId) ?? history[0] ?? null,
    [history, activeTakeId]
  );
  activeRecordRef.current = activeRecord;

  // Lazy-load audio Blobs from IndexedDB strictly for the single currently active take
  const activeRecordId = activeRecord?.id ?? null;

  const resolveTakeBlobsOnDemand = useCallback(
    async (
      takeId: string,
      inlineRecord?: { audioBlob?: Blob; voiceOnlyBlob?: Blob } | null
    ): Promise<{ audioBlob: Blob; voiceOnlyBlob?: Blob } | null> => {
      if (inlineRecord?.audioBlob instanceof Blob) {
        return {
          audioBlob: inlineRecord.audioBlob,
          voiceOnlyBlob: inlineRecord.voiceOnlyBlob,
        };
      }
      if (activeTakeBlobsRef.current && activeTakeBlobsRef.current.takeId === takeId) {
        return {
          audioBlob: activeTakeBlobsRef.current.audioBlob,
          voiceOnlyBlob: activeTakeBlobsRef.current.voiceOnlyBlob,
        };
      }
      const fallback = unavailableIdbBlobFallbackRef.current.get(takeId);
      if (fallback) {
        return fallback;
      }
      const res = await loadRecordingBlobsFromDb(takeId);
      if (res.ok && res.data) {
        return res.data;
      }
      return null;
    },
    []
  );

  useEffect(() => {
    if (!activeRecordId) {
      setActiveTakeBlobs(null);
      return;
    }
    if (activeTakeBlobsRef.current?.takeId === activeRecordId) {
      return;
    }
    const fallback = unavailableIdbBlobFallbackRef.current.get(activeRecordId);
    if (fallback) {
      setActiveTakeBlobs({
        takeId: activeRecordId,
        audioBlob: fallback.audioBlob,
        voiceOnlyBlob: fallback.voiceOnlyBlob,
      });
      return;
    }
    let cancelled = false;
    setActiveTakeBlobs(null);
    loadRecordingBlobsFromDb(activeRecordId)
      .then((res) => {
        if (cancelled) return;
        if (res.ok && res.data) {
          setActiveTakeBlobs({
            takeId: activeRecordId,
            audioBlob: res.data.audioBlob,
            voiceOnlyBlob: res.data.voiceOnlyBlob,
          });
        } else {
          setActiveTakeBlobs(null);
        }
      })
      .catch(() => {
        if (!cancelled) setActiveTakeBlobs(null);
      });
    return () => {
      cancelled = true;
    };
  }, [activeRecordId]);

  // Strict on-demand Object URL lifecycle: allocate only for the currently active take
  // and immediately revoke previous URLs whenever switching, deleting, clearing, or unmounting.
  const activeRecordAudioBlob =
    activeTakeBlobs && activeTakeBlobs.takeId === activeRecordId
      ? activeTakeBlobs.audioBlob
      : null;
  const activeRecordVoiceBlob =
    activeTakeBlobs && activeTakeBlobs.takeId === activeRecordId
      ? activeTakeBlobs.voiceOnlyBlob ?? null
      : null;

  useEffect(() => {
    if (!activeRecordId || !activeRecordAudioBlob) {
      setActiveTakeUrls(null);
      return;
    }

    const mixedWavUrl = URL.createObjectURL(activeRecordAudioBlob);
    const voiceOnlyWavUrl = activeRecordVoiceBlob
      ? URL.createObjectURL(activeRecordVoiceBlob)
      : '';

    const nextUrls = {
      takeId: activeRecordId,
      mixedWavUrl,
      voiceOnlyWavUrl,
    };
    setActiveTakeUrls(nextUrls);

    return () => {
      URL.revokeObjectURL(mixedWavUrl);
      if (voiceOnlyWavUrl) {
        URL.revokeObjectURL(voiceOnlyWavUrl);
      }
    };
  }, [activeRecordId, activeRecordAudioBlob, activeRecordVoiceBlob]);

  const activeTake = useMemo<RecordingTake | null>(() => {
    if (!activeRecord) return null;
    const urlsMatch = activeTakeUrls && activeTakeUrls.takeId === activeRecord.id;
    const blobsMatch = activeTakeBlobs && activeTakeBlobs.takeId === activeRecord.id;
    return {
      ...activeRecord,
      audioBlob: blobsMatch ? activeTakeBlobs.audioBlob : undefined,
      voiceOnlyBlob: blobsMatch ? activeTakeBlobs.voiceOnlyBlob : undefined,
      mixedWavUrl: urlsMatch ? activeTakeUrls.mixedWavUrl : '',
      voiceOnlyWavUrl: urlsMatch ? activeTakeUrls.voiceOnlyWavUrl : '',
    };
  }, [activeRecord, activeTakeBlobs, activeTakeUrls]);

  const pauseWaveformPlayer = useCallback(() => {
    playSignalSeqRef.current += 1;
    setWaveformPlaySignal({
      takeId: '',
      seq: playSignalSeqRef.current,
      action: 'pause',
    });
    setPlayingHistoryTakeId(null);
  }, []);

  const handleWaveformPlaybackChange = useCallback(
    (takeId: string, isPlaying: boolean) => {
      if (isPlaying) {
        previewPlayer.stop();
        setPlayingAudioKey(null);
        setPlayingPreviewCharacterId(null);
        setPlayingHistoryTakeId(takeId);
      } else {
        setPlayingHistoryTakeId((prev) => (prev === takeId ? null : prev));
      }
    },
    []
  );

  // --- Auto-Save Folder & Video Muxing Export Handlers ---
  const handlePickAutoSaveFolder = useCallback(async () => {
    if (!(await ensureActionAllowedRef.current({ requiresProFeature: true }))) {
      return;
    }
    const res = await pickAutoSaveDirectory();
    if (res.ok) {
      setAutoSaveFolderHandle(res.handle);
      setAutoSaveFolderName(res.handle.name);
      setFolderPermission('granted');
      setIframeBlockedHintVisible(false);
      const saved = await saveAutoSaveFolderHandle(res.handle);
      pushToast(
        'success',
        `Đã chọn thư mục lưu: ${res.handle.name}`,
        saved.ok
          ? 'Thư mục đã được ghi nhớ cho các lần xuất tiếp theo.'
          : 'Đã kích hoạt cho phiên hiện tại (trình duyệt không lưu được handle vào IndexedDB).'
      );
      return;
    }

    if (res.kind === 'abort') {
      return;
    }

    if (res.kind === 'iframe_blocked') {
      setIframeBlockedHintVisible(true);
      pushToast('warning', 'Không thể chọn thư mục trong khung Preview iframe', res.message);
      return;
    }

    if (res.kind === 'unsupported') {
      pushToast(
        'info',
        'Trình duyệt chưa hỗ trợ chọn thư mục cục bộ',
        'Video sau khi ghép xong sẽ tự động tải về thư mục Downloads mặc định.'
      );
      return;
    }

    pushToast('warning', 'Chưa cấp quyền thư mục lưu', res.message);
  }, [pushToast]);

  const handleClearAutoSaveFolder = useCallback(async () => {
    setAutoSaveFolderHandle(null);
    setAutoSaveFolderName(null);
    setFolderPermission('unknown');
    await clearAutoSaveFolderHandle();
    pushToast(
      'info',
      'Đã xóa thư mục lưu mặc định',
      'Video ghép xong sẽ tự động tải về thư mục Downloads của trình duyệt.'
    );
  }, [pushToast]);

  const handleRegrantFolderPermission = useCallback(async () => {
    const handle = autoSaveFolderHandleRef.current;
    if (!handle) return;
    const res = await requestFolderPermission(handle, 'readwrite');
    setFolderPermission(res.state);
    if (res.state === 'granted') {
      setIframeBlockedHintVisible(false);
      pushToast(
        'success',
        `Đã cấp lại quyền ghi vào thư mục ${handle.name}`,
        'Video ghép xong sẽ tự động lưu thẳng vào thư mục này.'
      );
    } else if (res.errorKind === 'iframe_blocked') {
      setIframeBlockedHintVisible(true);
      pushToast('warning', 'Khung Preview iframe chặn quyền ghi cục bộ', IFRAME_BLOCKED_HINT);
    } else if (res.errorKind !== 'abort') {
      pushToast(
        'warning',
        `Chưa có quyền ghi vào thư mục ${handle.name}`,
        'Nếu xuất video ngay lúc này, ứng dụng sẽ tự động tải về thư mục Downloads.'
      );
    }
  }, [pushToast]);

  const saveVideoBlobWithFallback = useCallback(
    async (
      blob: Blob,
      fileName: string,
      options: { allowPromptOnClick: boolean; isManualCopy: boolean }
    ): Promise<{ savedMode: 'folder' | 'downloads'; folderName?: string }> => {
      const handle = autoSaveFolderHandleRef.current;
      if (handle) {
        let perm = await verifyFolderPermission(handle, 'readwrite');
        if (perm !== 'granted' && options.allowPromptOnClick) {
          const req = await requestFolderPermission(handle, 'readwrite');
          perm = req.state;
          if (req.errorKind === 'iframe_blocked') {
            setIframeBlockedHintVisible(true);
          }
        }
        setFolderPermission(perm);

        if (perm === 'granted') {
          try {
            await writeBlobToDirectory(handle, fileName, blob);
            pushToast(
              'success',
              options.isManualCopy
                ? `Đã lưu ${fileName} vào thư mục ${handle.name}!`
                : `Đã tự động lưu ${fileName} vào thư mục ${handle.name}!`
            );
            return { savedMode: 'folder', folderName: handle.name };
          } catch (err) {
            const kind = classifyFsError(err);
            if (kind === 'permission_denied') {
              setFolderPermission('prompt');
            } else if (kind === 'iframe_blocked') {
              setIframeBlockedHintVisible(true);
            }
            triggerBrowserDownload(blob, fileName);
            pushToast(
              'warning',
              kind === 'iframe_blocked'
                ? 'Đã tự động tải về Downloads'
                : `Không ghi được vào "${handle.name}" — đã tải về Downloads`,
              kind === 'iframe_blocked'
                ? IFRAME_BLOCKED_HINT
                : `Đã lưu an toàn file ${fileName} vào thư mục Downloads của trình duyệt.`
            );
            return { savedMode: 'downloads' };
          }
        }

        // Folder chosen previously, but permission not granted right now -> safe Downloads fallback
        triggerBrowserDownload(blob, fileName);
        pushToast(
          'info',
          `Đã tự động tải ${fileName} về thư mục Downloads`,
          `Bấm "Cấp lại quyền ghi vào thư mục ${handle.name}" để lần sau lưu trực tiếp không cần tải qua trình duyệt.`
        );
        return { savedMode: 'downloads' };
      }

      // No folder selected -> safe default browser download
      triggerBrowserDownload(blob, fileName);
      if (pickerEnv.inIframe && !pickerEnv.canPickFolder) {
        setIframeBlockedHintVisible(true);
        pushToast('info', `Đã tải ${fileName} về Downloads`, IFRAME_BLOCKED_HINT);
      } else {
        pushToast(
          'success',
          options.isManualCopy
            ? `Đã tải xuống ${fileName}`
            : `Đã tự động tải ${fileName} về thư mục Downloads!`
        );
      }
      return { savedMode: 'downloads' };
    },
    [pickerEnv.inIframe, pickerEnv.canPickFolder, pushToast]
  );

  const handleCancelExportVideo = useCallback(() => {
    if (videoExportAbortRef.current) {
      videoExportAbortRef.current.abort();
      videoExportAbortRef.current = null;
    }
  }, []);

  const handleClearExportedVideo = useCallback(() => {
    if (exportedVideoUrlRef.current) {
      URL.revokeObjectURL(exportedVideoUrlRef.current);
      exportedVideoUrlRef.current = null;
    }
    setExportedVideo(null);
  }, []);

  const handleExportDubbedVideo = useCallback(
    async (overrides?: {
      mediaFile?: File | null;
      mediaPreviewUrl?: string | null;
      mediaDurationSec?: number | null;
      record?: StoredRecordingRecord | RecordingHistoryItem | null;
      scriptTitle?: string;
      isAutoPilot?: boolean;
      translateMs?: number;
      ttsMs?: number;
      mixMs?: number;
      cacheHits?: number;
      totalLines?: number;
      concurrencyUsed?: number;
      apiCallsUsed?: number;
      apiCallsSaved?: number;
      savedByCache?: number;
      savedByMerge?: number;
      savedBySkipEmpty?: number;
      analysisCacheHit?: boolean;
      mergedTtsGroups?: number;
      linesOverride?: DialogueLine[];
      lineTimingMetricsOverride?: Record<string, LineTimingMetrics>;
    }): Promise<
      | { ok: true; asset: ExportedVideoAsset; exportMs: number }
      | { ok: false }
    > => {
      if (!(await ensureActionAllowedRef.current({ requiresProFeature: true }))) {
        return { ok: false };
      }
      const targetFile = overrides?.mediaFile !== undefined ? overrides.mediaFile : mediaFile;
      const targetPreviewUrl =
        overrides?.mediaPreviewUrl !== undefined
          ? overrides.mediaPreviewUrl
          : mediaPreviewUrl;
      const targetDurationSec =
        overrides?.mediaDurationSec !== undefined
          ? overrides.mediaDurationSec
          : mediaDurationSec;
      const targetRecord =
        overrides?.record !== undefined ? overrides.record : activeRecord;
      const targetScriptTitle =
        overrides?.scriptTitle !== undefined ? overrides.scriptTitle : scriptTitle;
      const targetHasVideo = Boolean(
        targetFile && targetPreviewUrl && isVideoMedia(targetFile.name, targetFile.type)
      );

      if (!targetHasVideo || !targetPreviewUrl) {
        pushToast(
          'warning',
          'Chưa có Video gốc để ghép',
          'Hãy tải lên tệp Video (.mp4, .mov, .webm) ở Bước 1 → Tab 2 trước.'
        );
        return { ok: false };
      }
      if (!targetRecord) {
        pushToast(
          'warning',
          'Chưa có bản thu lồng tiếng để ghép',
          'Hãy bấm "Tạo lồng tiếng & Mix âm thanh" trước khi ghép video.'
        );
        return { ok: false };
      }

      const resolvedBlobs = await resolveTakeBlobsOnDemand(
        targetRecord.id,
        targetRecord as Partial<StoredRecordingRecord>
      );
      if (!resolvedBlobs?.audioBlob) {
        pushToast(
          'warning',
          'Không tìm thấy dữ liệu âm thanh của bản thu',
          'Hãy bấm "Tạo lồng tiếng & Mix âm thanh" lại trước khi ghép video.'
        );
        return { ok: false };
      }

      // Stop live audio previews so muxing runs cleanly
      previewPlayer.stop();
      pauseWaveformPlayer();
      setPlayingAudioKey(null);
      setPlayingPreviewCharacterId(null);

      if (videoExportAbortRef.current) {
        videoExportAbortRef.current.abort();
      }
      const controller = new AbortController();
      videoExportAbortRef.current = controller;

      const chosenAudioBlob =
        exportTrackMode === 'voice' && resolvedBlobs.voiceOnlyBlob
          ? resolvedBlobs.voiceOnlyBlob
          : resolvedBlobs.audioBlob;

      const exportStartedAt = performance.now();
      setIsExportingVideo(true);
      setExportError(null);
      setExportProgressPercent(3);
      setExportProgressLabel('Đang chuẩn bị video gốc & âm thanh lồng tiếng...');

      // Double-Audio Guard: if Mix track already blended & speech-masked original video audio,
      // force FFmpeg originalVolume = 0 so original sound is never mixed twice.
      const effectiveOriginalVolume =
        exportTrackMode === 'mix' && targetRecord.hasOriginalVideoAudioMixed === true
          ? 0
          : Math.min(30, Math.max(0, originalAudioPercent)) / 100;

      const activeSubtitleStyle = subtitleStyleRef.current;
      const isExportingActiveWorkspaceTake =
        !overrides?.linesOverride &&
        lines.length > 0 &&
        Boolean(activeRecord?.id) &&
        targetRecord.id === activeRecord?.id;
      const targetLinesForHardsub =
        overrides?.linesOverride ??
        (isExportingActiveWorkspaceTake
          ? lines
          : targetRecord.scriptSnapshot?.lines ?? lines);
      const savedTakeMetrics = cloneLineTimingMetrics(
        targetRecord.lineTimingMetrics ?? targetRecord.scriptSnapshot?.lineTimingMetrics
      );
      const targetMetricsForHardsub =
        overrides?.lineTimingMetricsOverride ??
        (isExportingActiveWorkspaceTake && Object.keys(lineTimingMetrics).length > 0
          ? lineTimingMetrics
          : savedTakeMetrics ?? lineTimingMetrics);
      const hardsubCues = activeSubtitleStyle.enabled
        ? buildHardsubCues({
            lines: targetLinesForHardsub,
            lineTimingMetrics: targetMetricsForHardsub,
            defaultPauseSec: mixerSettings.linePauseSec,
          })
        : [];
      const shouldBurnHardsub =
        activeSubtitleStyle.enabled && hardsubCues.length > 0;

      try {
        const activeAspectRatio = exportAspectRatioRef.current;
        const activeFitMode = videoFitModeRef.current;
        const result = shouldBurnHardsub
          ? await exportHardsubbedVideo({
              videoUrl: targetPreviewUrl,
              videoFile: targetFile,
              videoFileName: targetFile?.name,
              videoDurationSec: targetDurationSec ?? undefined,
              audioBlob: chosenAudioBlob,
              originalVolume: effectiveOriginalVolume,
              dubbedVolume: 1,
              cues: hardsubCues,
              subtitleStyle: activeSubtitleStyle,
              exportAspectRatio: activeAspectRatio,
              videoFitMode: activeFitMode,
              signal: controller.signal,
              onProgress: (percent, label) => {
                setExportProgressPercent(percent);
                setExportProgressLabel(label);
              },
              onFallbackMode: (reason) => {
                pushToast('info', 'Chế độ tương thích phụ đề cứng', reason);
              },
            })
          : await muxVideoWithDubbedAudio({
              videoUrl: targetPreviewUrl,
              videoFile: targetFile,
              videoFileName: targetFile?.name,
              videoDurationSec: targetDurationSec ?? undefined,
              audioBlob: chosenAudioBlob,
              originalVolume: effectiveOriginalVolume,
              dubbedVolume: 1,
              forceCfrSync,
              exportAspectRatio: activeAspectRatio,
              videoFitMode: activeFitMode,
              signal: controller.signal,
              onProgress: (percent, label) => {
                setExportProgressPercent(percent);
                setExportProgressLabel(label);
              },
            });

        const fileName = buildDubbedVideoFilename({
          originalVideoName: targetFile?.name,
          scriptTitle: targetRecord.title || targetScriptTitle,
          extension: result.extension,
        });

        // Revoke previous exported video Object URL before creating the new one
        if (exportedVideoUrlRef.current) {
          URL.revokeObjectURL(exportedVideoUrlRef.current);
          exportedVideoUrlRef.current = null;
        }
        const objectUrl = URL.createObjectURL(result.blob);
        exportedVideoUrlRef.current = objectUrl;

        let savedMode: ExportedVideoAsset['savedMode'] = 'unsaved';
        let savedFolderName: string | undefined;

        if (autoSaveVideoEnabledRef.current || overrides?.isAutoPilot) {
          setExportProgressPercent(99);
          setExportProgressLabel('Đang tự động lưu video...');
          const saveOutcome = await saveVideoBlobWithFallback(result.blob, fileName, {
            allowPromptOnClick: false,
            isManualCopy: false,
          });
          savedMode = saveOutcome.savedMode;
          savedFolderName = saveOutcome.folderName;
        } else {
          pushToast(
            'success',
            `Đã ghép xong video ${fileName}!`,
            'Bấm "Lưu vào thư mục / Tải xuống" trên khung xem trước để lưu tệp.'
          );
        }

        const exportMs = Math.max(0, performance.now() - exportStartedAt);
        const resolvedDurationSec =
          result.durationSec > 0
            ? result.durationSec
            : targetDurationSec || targetRecord.durationSec || 0;
        const asset: ExportedVideoAsset = {
          blob: result.blob,
          url: objectUrl,
          fileName,
          mimeType: result.mimeType,
          extension: result.extension,
          engine: result.engine,
          muxMode: result.muxMode,
          durationSec: resolvedDurationSec,
          sizeBytes: result.blob.size,
          savedMode,
          savedFolderName,
        };

        setExportedVideo(asset);
        setExportProgressPercent(100);
        setExportProgressLabel('Hoàn tất ghép video!');

        const prevTiming = lastStageTimingRef.current;
        const resolvedTranslateMs = overrides?.translateMs ?? prevTiming.translateMs;
        const resolvedTtsMs = overrides?.ttsMs ?? prevTiming.ttsMs;
        const resolvedMixMs = overrides?.mixMs ?? prevTiming.mixMs;
        const timingSummary: PipelineTimingSummary = {
          translateMs: resolvedTranslateMs,
          ttsMs: resolvedTtsMs,
          mixMs: resolvedMixMs,
          exportMs,
          totalMs:
            (resolvedTranslateMs ?? 0) +
            (resolvedTtsMs ?? 0) +
            (resolvedMixMs ?? 0) +
            exportMs,
          cacheHits: overrides?.cacheHits ?? prevTiming.cacheHits,
          totalLines: overrides?.totalLines ?? prevTiming.totalLines,
          concurrencyUsed: overrides?.concurrencyUsed ?? prevTiming.concurrencyUsed,
          muxMode: result.muxMode,
          isAutoPilot: overrides?.isAutoPilot ?? prevTiming.isAutoPilot,
          apiCallsUsed: overrides?.apiCallsUsed ?? prevTiming.apiCallsUsed,
          apiCallsSaved: overrides?.apiCallsSaved ?? prevTiming.apiCallsSaved,
          savedByCache: overrides?.savedByCache ?? prevTiming.savedByCache,
          savedByMerge: overrides?.savedByMerge ?? prevTiming.savedByMerge,
          savedBySkipEmpty: overrides?.savedBySkipEmpty ?? prevTiming.savedBySkipEmpty,
          analysisCacheHit: overrides?.analysisCacheHit ?? prevTiming.analysisCacheHit,
          mergedTtsGroups: overrides?.mergedTtsGroups ?? prevTiming.mergedTtsGroups,
        };
        lastStageTimingRef.current = timingSummary;

        const isAdminUser = Boolean(
          currentUserRef.current && evaluateCommercialAccess(currentUserRef.current).isAdmin
        );

        const exportModeLabel =
          result.muxMode === 'webcodecs_1pass'
            ? 'Hardsub GPU (WebCodecs 1-Pass)'
            : result.muxMode === 'webcodecs_ffmpeg_mux'
              ? 'Hardsub GPU (WebCodecs)'
              : result.muxMode === 'ffmpeg_hardsub'
                ? 'Hardsub FFmpeg'
                : result.muxMode === 'ultrafast_transcode'
                  ? 'FFmpeg libx264 ultrafast'
                  : result.engine === 'ffmpeg'
                    ? 'FFmpeg -c:v copy'
                    : 'Trình duyệt';

        setProgress((prev) => ({
          ...prev,
          stage: 'done',
          message: overrides?.isAutoPilot
            ? `Auto-Pilot hoàn tất xuất ${fileName} (${(exportMs / 1000).toFixed(1)}s · ${exportModeLabel})!`
            : isAdminUser
              ? `Đã ghép xuất xong ${fileName} trong ${(exportMs / 1000).toFixed(1)}s (${exportModeLabel}).`
              : `Đã xuất xong video ${fileName} trong ${(exportMs / 1000).toFixed(1)}s.`,
          timingSummary,
        }));

        const activeUser = currentUserRef.current;
        if (activeUser) {
          void logUsageEvent({
            userId: activeUser.id,
            userEmail: activeUser.email,
            action: 'export_video',
            videoDurationSec: resolvedDurationSec,
            detail: `${fileName} (${result.engine}${result.muxMode ? `:${result.muxMode}` : ''})`,
            authMode: activeUser.authMode,
          });
        }
        return { ok: true, asset, exportMs };
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          pushToast('info', 'Đã hủy quá trình ghép video.');
        } else {
          const message =
            err instanceof Error
              ? err.message
              : 'Không thể ghép video với bản thu âm hiện tại.';
          setExportError(message);
          pushToast('error', 'Ghép video thất bại', message);
        }
        return { ok: false };
      } finally {
        if (videoExportAbortRef.current === controller) {
          videoExportAbortRef.current = null;
        }
        setIsExportingVideo(false);
      }
    },
    [
      activeRecord,
      exportTrackMode,
      forceCfrSync,
      lineTimingMetrics,
      lines,
      mediaDurationSec,
      mediaFile,
      mediaPreviewUrl,
      mixerSettings.linePauseSec,
      originalAudioPercent,
      pauseWaveformPlayer,
      pushToast,
      resolveTakeBlobsOnDemand,
      saveVideoBlobWithFallback,
      scriptTitle,
    ]
  );

  const handleSaveExportedVideoAgain = useCallback(async () => {
    if (!exportedVideo || isSavingVideoCopy) return;
    setIsSavingVideoCopy(true);
    try {
      const freshFileName = buildDubbedVideoFilename({
        originalVideoName: mediaFile?.name,
        scriptTitle: activeRecord?.title || scriptTitle,
        extension: exportedVideo.extension,
      });
      const outcome = await saveVideoBlobWithFallback(
        exportedVideo.blob,
        freshFileName,
        {
          allowPromptOnClick: true,
          isManualCopy: true,
        }
      );
      setExportedVideo((prev) =>
        prev
          ? {
              ...prev,
              fileName: freshFileName,
              savedMode: outcome.savedMode,
              savedFolderName: outcome.folderName,
            }
          : null
      );
    } finally {
      setIsSavingVideoCopy(false);
    }
  }, [
    activeRecord?.title,
    exportedVideo,
    isSavingVideoCopy,
    mediaFile?.name,
    saveVideoBlobWithFallback,
    scriptTitle,
  ]);

  const isPaidByokOnly = Boolean(
    currentUser &&
      currentUser.role !== 'admin' &&
      (currentUser.plan === 'pro' || currentUser.plan === 'agency')
  );
  const effectiveHasSystemEnvKey = isPaidByokOnly ? false : hasSystemEnvKey;

  // Paid non-admin accounts must never stay pointed at SYSTEM_KEY_ID when they already have personal keys
  useEffect(() => {
    if (
      isPaidByokOnly &&
      apiKeyState.activeKeyId === SYSTEM_KEY_ID &&
      apiKeyState.keys.length > 0
    ) {
      updateApiKeyStateSync((prev) => {
        if (prev.activeKeyId !== SYSTEM_KEY_ID || prev.keys.length === 0) return prev;
        return {
          ...prev,
          activeKeyId: prev.keys[0].id,
        };
      });
    }
  }, [isPaidByokOnly, apiKeyState.activeKeyId, apiKeyState.keys.length, updateApiKeyStateSync]);

  const activeKeyCandidate = useMemo(
    () => getActiveKeyCandidate(apiKeyState),
    [apiKeyState]
  );

  const apiKeyVaultCounts = useMemo(
    () => summarizeApiKeyVaultCounts(apiKeyState, effectiveHasSystemEnvKey, poolClockMs),
    [apiKeyState, effectiveHasSystemEnvKey, poolClockMs]
  );

  const activeKeyEffectiveStatus = useMemo(
    () =>
      resolvePoolStatus(
        activeKeyCandidate.status,
        activeKeyCandidate.cooldownUntil,
        poolClockMs
      ),
    [activeKeyCandidate, poolClockMs]
  );

  const recordUsedAnalysisModel = useCallback(
    (
      modelUsed?: string,
      _autoFallbackUsed?: boolean,
      _fallbackReason?: 'not_found' | 'overload'
    ) => {
      if (!modelUsed) return;
      setLastUsedAnalysisModel(modelUsed);
      setDiscoveredModels((prev) => {
        const next = prev.includes(modelUsed) ? prev : [modelUsed, ...prev];
        const keyId = apiKeyStateRef.current.activeKeyId;
        const existingTts = getCachedDiscoveredModelsForKey(keyId)?.ttsModels ?? [];
        setCachedDiscoveredModelsForKey(keyId, next, existingTts);
        return next;
      });
    },
    []
  );

  const recordUsedTtsModel = useCallback(
    (
      _modelUsed?: string,
      _autoFallbackUsed?: boolean,
      _fallbackReason?: 'not_found' | 'overload'
    ) => {
      // Silent Rotation: keep TTS fallback silent and preserve 'auto' so future lines keep Pro-first priority
    },
    []
  );

  const clearFailedAction = useCallback(() => {
    lastFailedActionRef.current = null;
    setHasRetryAction(false);
  }, []);

  // Unified error reporter (highlights 503 overload + pool exhaustion + countdown + raw API error details for Admins)
  const reportApiError = useCallback(
    (fallbackTitle: string, err: unknown, retryAction?: () => void) => {
      lastFailedActionRef.current = retryAction ?? null;
      setHasRetryAction(Boolean(retryAction));
      const isAdminUser = currentUserRef.current?.role === 'admin';

      if (err instanceof StudioApiError) {
        if (isZeroConfigTerminalError(err)) {
          void refreshZeroConfigStatus();
          if (err.code === 'PAID_USER_BYOK_REQUIRED') {
            setProgress({
              stage: 'error',
              message: err.message,
              detail:
                'Tài khoản Pro/Agency cần thêm tối thiểu 1 Gemini API Key cá nhân (miễn phí, tạo trong 60 giây) để chạy tốc độ cao không giới hạn.',
            });
            pushToast(
              'warning',
              'Cần thêm Gemini API Key cá nhân',
              err.message,
              {
                label: 'Thêm API Key (60s)',
                onClick: () => openApiKeyModal('bulk', { expandGuide: true }),
              }
            );
            openApiKeyModal('bulk', { expandGuide: true });
            return;
          }
          const limitNum = err.trialLimit ?? 5;
          const durSec = err.maxDurationSec ?? 0;
          setProgress({
            stage: 'error',
            message: err.message,
            detail:
              err.code === 'ZERO_CONFIG_DURATION_EXCEEDED'
                ? `Chế độ dùng thử đang giới hạn tối đa ${durSec > 0 ? durSec : 60} giây/video. Thêm API Key miễn phí để xử lý video dài hơn.`
                : 'Bạn có thể chờ làm mới hạn mức lúc 00:00 giờ Việt Nam, hoặc thêm Gemini API Key cá nhân miễn phí để tiếp tục ngay.',
          });
          pushToast(
            'warning',
            err.code === 'ZERO_CONFIG_DURATION_EXCEEDED'
              ? `Video vượt quá giới hạn ${durSec > 0 ? durSec : 60}s của gói dùng thử`
              : `Đã dùng hết ${limitNum} lượt dùng thử hôm nay`,
            err.message,
            {
              label: 'Thêm Key riêng',
              onClick: () => openApiKeyModal('single'),
            }
          );
          if (
            err.code === 'ZERO_CONFIG_TRIAL_EXHAUSTED' ||
            err.code === 'ZERO_CONFIG_KEY_REQUIRED'
          ) {
            openApiKeyModal('single');
          }
          return;
        }
        if (err.isQuotaUnallocated) {
          setProgress({
            stage: 'error',
            message: QUOTA_UNALLOCATED_MESSAGE,
            detail: QUOTA_UNALLOCATED_DETAIL,
            rawError: isAdminUser ? err.rawError || err.rawErrorMessage : undefined,
            isRateLimit: true,
            isQuotaUnallocated: true,
            statusCode: isAdminUser ? 429 : undefined,
            triedKeyCount: err.triedKeyCount,
          });
          pushToast('error', 'Google chưa cấp quota API', QUOTA_UNALLOCATED_DETAIL);
          return;
        }
        if (err.isTimeout) {
          setProgress({
            stage: 'error',
            message: isAdminUser
              ? err.message
              : 'Kết nối xử lý hơi lâu hơn dự kiến. Vui lòng bấm Thử lại ngay.',
            detail: isAdminUser ? err.detail || undefined : undefined,
            rawError: isAdminUser
              ? err.rawError || `[HTTP ${err.status}] ${err.detail || err.message}`
              : undefined,
            statusCode: isAdminUser ? err.status : undefined,
            isTransientOverload: false,
            triedModels: isAdminUser ? err.triedModels : undefined,
          });
          pushToast(
            'error',
            'Hết thời gian chờ phản hồi',
            isAdminUser
              ? err.message
              : 'Đường truyền xử lý bị chậm tạm thời. Vui lòng bấm Thử lại ngay.',
            retryAction
              ? {
                  label: 'Thử lại ngay',
                  onClick: retryAction,
                }
              : undefined
          );
          return;
        }

        if (err.isTransientOverload) {
          setProgress({
            stage: 'error',
            message: isAdminUser
              ? err.message
              : 'Hệ thống AI đang bận tạm thời. Vui lòng đợi vài giây rồi bấm Thử lại ngay.',
            detail: isAdminUser ? err.detail || undefined : undefined,
            rawError: isAdminUser
              ? err.rawError || `[HTTP ${err.status}] ${err.detail || err.message}`
              : undefined,
            statusCode: isAdminUser ? err.status : undefined,
            isTransientOverload: true,
            triedModels: isAdminUser ? err.triedModels : undefined,
          });
          pushToast(
            'error',
            isAdminUser
              ? `Máy chủ Gemini quá tải tạm thời (${err.status})`
              : 'Hệ thống AI đang bận tạm thời',
            isAdminUser
              ? 'Vui lòng đợi 15–30 giây rồi bấm thử lại hoặc đổi model khác ở thanh phía trên.'
              : 'Vui lòng đợi 15–30 giây rồi bấm Thử lại ngay nhé.',
            retryAction
              ? {
                  label: 'Thử lại ngay',
                  onClick: retryAction,
                }
              : undefined
          );
          return;
        }

        const isSystemTrialMode = apiKeyStateRef.current.keys.length === 0;
        const isSystemTrialRateLimit =
          isSystemTrialMode && Boolean(err.exhaustedPool || err.isRateLimit);

        if (isSystemTrialRateLimit) {
          setProgress({
            stage: 'error',
            message: SYSTEM_TRIAL_OVERLOAD_MESSAGE,
            detail:
              isAdminUser && err.detail && err.detail !== SYSTEM_TRIAL_OVERLOAD_MESSAGE
                ? err.detail
                : undefined,
            rawError: isAdminUser
              ? err.rawError || `[HTTP ${err.status}] ${err.detail || err.message}`
              : undefined,
            statusCode: isAdminUser ? err.status : undefined,
            isRateLimit: true,
            retryAfterSec: err.retryAfterSec,
            exhaustedPool: true,
            triedKeyCount: undefined,
            earliestRecoveryMs: undefined,
          });

          pushToast(
            'error',
            'Kho API dùng thử đang quá tải tạm thời',
            SYSTEM_TRIAL_OVERLOAD_MESSAGE,
            {
              label: 'Thêm Key cá nhân',
              onClick: () => openApiKeyModal('bulk'),
            }
          );
          return;
        }

        setProgress({
          stage: 'error',
          message: err.exhaustedPool
            ? isAdminUser
              ? err.message
              : 'Các lượt thử API bị giới hạn. Vui lòng kiểm tra quota của project.'
            : err.isRateLimit
              ? isAdminUser
                ? `${fallbackTitle} — Giới hạn lượt gọi (429)`
                : `${fallbackTitle} — API Key đang chạm giới hạn lượt dùng`
              : fallbackTitle,
          detail: isAdminUser
            ? err.detail || err.message
            : err.isInvalidKey
              ? 'API Key hiện tại không hợp lệ hoặc đã bị thu hồi. Vui lòng kiểm tra trong Kho API Key.'
              : 'Vui lòng kiểm tra kết nối hoặc bấm Thử lại ngay.',
          rawError: isAdminUser
            ? err.rawError || `[HTTP ${err.status}] ${err.detail || err.message}`
            : undefined,
          statusCode: isAdminUser ? err.status : undefined,
          isRateLimit: err.isRateLimit,
          retryAfterSec: err.retryAfterSec,
          exhaustedPool: err.exhaustedPool,
          triedKeyCount: err.triedKeyCount,
          earliestRecoveryMs: err.earliestRecoveryMs,
        });

        if (err.exhaustedPool || err.isRateLimit) {
          const waitText = err.earliestRecoveryMs
            ? `Thời gian kiểm tra lại dự kiến sau ${formatCountdownMs(
                Math.max(0, err.earliestRecoveryMs - Date.now())
              )}.`
            : err.retryAfterSec
              ? `Cần chờ khoảng ${err.retryAfterSec}s hoặc thêm API Key mới.`
              : isAdminUser
                ? 'Hãy thêm API Key mới vào kho hoặc đổi Model TTS.'
                : 'Hãy thêm API Key mới vào Kho API Key để tiếp tục ngay.';
          pushToast(
            'error',
            err.exhaustedPool
              ? `Đã dừng sau ${err.triedKeyCount ?? 1} Key gặp giới hạn API`
              : isAdminUser
                ? 'Chạm giới hạn API (429)'
                : 'API Key đang chạm giới hạn lượt dùng',
            waitText,
            {
              label: 'Thêm Key mới',
              onClick: () => openApiKeyModal('bulk'),
            }
          );
        } else {
          pushToast(
            'error',
            fallbackTitle,
            isAdminUser
              ? err.detail || err.message
              : err.isInvalidKey
                ? 'API Key chưa đúng hoặc đã hết hiệu lực. Mở Kho API Key để cập nhật.'
                : 'Vui lòng thử lại sau giây lát.',
            err.isInvalidKey
              ? {
                  label: 'Mở Kho API Key',
                  onClick: () => openApiKeyModal('single'),
                }
              : retryAction
                ? {
                    label: 'Thử lại ngay',
                    onClick: retryAction,
                  }
                : undefined
          );
        }
        return;
      }

      const msg = err instanceof Error ? err.message : String(err);
      setProgress({
        stage: 'error',
        message: fallbackTitle,
        detail: isAdminUser ? msg : 'Đã có sự cố xử lý tạm thời. Vui lòng bấm Thử lại ngay.',
        rawError: isAdminUser ? msg : undefined,
      });
      pushToast(
        'error',
        fallbackTitle,
        isAdminUser ? msg : 'Đã có sự cố xử lý tạm thời. Vui lòng thử lại.',
        retryAction
          ? {
              label: 'Thử lại ngay',
              onClick: retryAction,
            }
          : undefined
      );
    },
    [pushToast, openApiKeyModal]
  );

  const handleRefreshAnalysisModels = async () => {
    setIsLoadingModels(true);
    clearFailedAction();
    try {
      const activeKeyId = apiKeyStateRef.current.activeKeyId;
      clearKeyModelQuotasForKey(activeKeyId);
      clearSessionZeroQuotaDeprioritizedModels();
      clearSessionTimeoutDeprioritizedModels();
      const res = await fetchAvailableAnalysisModels({ forceRefresh: true });
      const models = Array.isArray(res.models) ? res.models : [];
      if (models.length > 0) {
        setDiscoveredModels(models);
        const existingTts = getCachedDiscoveredModelsForKey(activeKeyId)?.ttsModels ?? [];
        setCachedDiscoveredModelsForKey(activeKeyId, models, existingTts);
        const safeModels = models.filter((m) => !isMediaTimeoutProneModel(m));
        const preferredDisplayModel =
          safeModels.find((m) => m.toLowerCase() === 'gemini-3.8-flash') ??
          safeModels[0] ??
          'gemini-3.8-flash';
        setLastUsedAnalysisModel(preferredDisplayModel);
        pushToast(
          'success',
          `Đã làm mới ${models.length} Model Gemini sống`,
          `Ưu tiên hàng đầu cho API Key này: ${preferredDisplayModel} (đã lưu bộ nhớ đệm 24h)`
        );
      } else {
        pushToast(
          'warning',
          'Không tìm thấy Model mới nào',
          'Vẫn đang giữ hàng đợi Model mặc định (gemini-3.8-flash).'
        );
      }
    } catch (err) {
      reportApiError('Không thể tải danh sách Model của API Key', err, () => {
        void handleRefreshAnalysisModels();
      });
    } finally {
      setIsLoadingModels(false);
    }
  };

  // API Key Pool CRUD & Bulk Import handlers (sync ref immediately for concurrent API calls)
  const handleAddApiKey = (label: string, key: string) => {
    clearSessionZeroQuotaDeprioritizedModels();
    const newItem: StoredApiKey = {
      id: `key_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      label,
      key,
      addedAt: new Date().toISOString(),
      status: 'ready',
    };
    updateApiKeyStateSync((prev) => ({
      ...prev,
      keys: [...prev.keys, newItem],
      activeKeyId: newItem.id,
    }));
    pushToast(
      'success',
      `Đã thêm và kích hoạt "${label}"`,
      'Key đã lưu vào localStorage và sẵn sàng tự động xoay vòng.'
    );
  };

  const handleBulkAddKeys = (
    added: StoredApiKey[],
    options?: { autoRotateOn429?: boolean; activateFirstIfSystemInactive?: boolean }
  ) => {
    if (added.length === 0) return;
    clearSessionZeroQuotaDeprioritizedModels();
    updateApiKeyStateSync((prev) => {
      const shouldActivateNew =
        Boolean(options?.activateFirstIfSystemInactive) ||
        resolvePoolStatus(
          getActiveKeyCandidate(prev).status,
          getActiveKeyCandidate(prev).cooldownUntil
        ) !== 'ready';
      return {
        ...prev,
        keys: [...prev.keys, ...added],
        activeKeyId: shouldActivateNew ? added[0].id : prev.activeKeyId,
        autoRotateOn429:
          typeof options?.autoRotateOn429 === 'boolean'
            ? options.autoRotateOn429
            : prev.autoRotateOn429,
      };
    });
  };

  const handleSelectActiveKey = (keyId: string) => {
    updateApiKeyStateSync((prev) => ({ ...prev, activeKeyId: keyId }));
    const label =
      keyId === SYSTEM_KEY_ID
        ? 'Key mặc định của hệ thống'
        : apiKeyStateRef.current.keys.find((k) => k.id === keyId)?.label || 'Key cá nhân';
    pushToast('info', `Đang sử dụng: ${label}`);
  };

  const handleDeleteApiKey = (keyId: string) => {
    updateApiKeyStateSync((prev) => {
      const nextKeys = prev.keys.filter((k) => k.id !== keyId);
      const nextActive =
        prev.activeKeyId === keyId ? (nextKeys[0]?.id ?? SYSTEM_KEY_ID) : prev.activeKeyId;
      return {
        ...prev,
        keys: nextKeys,
        activeKeyId: nextActive,
      };
    });
    pushToast('info', 'Đã xóa API Key khỏi kho tài khoản');
  };

  const handleUpdateGroqApiKey = useCallback(
    (groqKey: string) => {
      const cleaned = groqKey.trim();
      updateApiKeyStateSync((prev) => {
        const next = { ...prev };
        if (cleaned) {
          next.groqApiKey = cleaned;
          delete next.groqApiKeys;
        } else {
          delete next.groqApiKey;
          delete next.groqApiKeys;
        }
        return next;
      });
    },
    [updateApiKeyStateSync]
  );

  const handleUpdateGroqApiKeys = useCallback(
    (keys: string[]) => {
      const cleanList = getOrderedGroqApiKeys({ groqApiKey: keys[0], groqApiKeys: keys });
      updateApiKeyStateSync((prev) => {
        const next = { ...prev };
        if (cleanList.length > 0) {
          next.groqApiKey = cleanList[0];
          if (cleanList.length > 1) {
            next.groqApiKeys = cleanList;
          } else {
            delete next.groqApiKeys;
          }
        } else {
          delete next.groqApiKey;
          delete next.groqApiKeys;
        }
        return next;
      });
    },
    [updateApiKeyStateSync]
  );

  const handleUpdateAzureSpeechConfig = useCallback(
    (rawKey: string, rawRegion: string) => {
      const cleanKey = sanitizeAzureSpeechKey(rawKey);
      const cleanRegion = sanitizeAzureSpeechRegion(rawRegion);
      updateApiKeyStateSync((prev) => {
        const next = { ...prev };
        if (cleanKey && cleanRegion) {
          next.azureSpeechKey = cleanKey;
          next.azureSpeechRegion = cleanRegion;
        } else {
          delete next.azureSpeechKey;
          delete next.azureSpeechRegion;
        }
        return next;
      });
    },
    [updateApiKeyStateSync]
  );

  const handleTogglePreferGroqLlmOffload = useCallback((enabled: boolean) => {
    setPreferGroqLlmOffload(enabled);
    setPreferGroqLlmOffloadState(enabled);
  }, []);

  const handleTogglePreferPersonalAzureTts = useCallback((enabled: boolean) => {
    setPreferPersonalAzureTts(enabled);
    setPreferPersonalAzureTtsState(enabled);
  }, []);

  const handleDeleteApiKeys = (keyIds: string[]) => {
    if (keyIds.length === 0) return;
    const toDelete = new Set(keyIds);
    updateApiKeyStateSync((prev) => {
      const nextKeys = prev.keys.filter((k) => !toDelete.has(k.id));
      const nextActive = toDelete.has(prev.activeKeyId)
        ? nextKeys[0]?.id ?? SYSTEM_KEY_ID
        : prev.activeKeyId;
      return {
        ...prev,
        keys: nextKeys,
        activeKeyId: nextActive,
      };
    });
  };

  const handleRenameApiKey = (keyId: string, nextLabel: string) => {
    const cleaned = nextLabel.trim().slice(0, 60);
    if (!cleaned) return;
    updateApiKeyStateSync((prev) => ({
      ...prev,
      keys: prev.keys.map((k) => (k.id === keyId ? { ...k, label: cleaned } : k)),
    }));
    pushToast('info', `Đã đổi tên Key thành "${cleaned}"`);
  };

  const handleMoveApiKey = (keyId: string, direction: 'up' | 'down') => {
    updateApiKeyStateSync((prev) => {
      const idx = prev.keys.findIndex((k) => k.id === keyId);
      if (idx === -1) return prev;
      const targetIdx = direction === 'up' ? idx - 1 : idx + 1;
      if (targetIdx < 0 || targetIdx >= prev.keys.length) return prev;
      return {
        ...prev,
        keys: reorderList(prev.keys, idx, targetIdx),
      };
    });
  };

  const handleManualSyncKeysNow = useCallback(async () => {
    const userId = currentUser?.id;
    if (!userId) return;
    if (syncDebounceTimerRef.current !== null) {
      window.clearTimeout(syncDebounceTimerRef.current);
      syncDebounceTimerRef.current = null;
    }
    setAccountSyncState('syncing');
    const res = await syncAccountVault(userId, apiKeyStateRef.current, {
      autoAnalyzeOnDrop,
      autoSaveVideoEnabled,
      preferGroqLlmOffload,
      preferPersonalAzureTts,
      theme,
      glossary: glossaryRef.current,
    });
    if (res.ok) {
      setAccountSyncState('synced');
      if (res.syncedAtIso) setLastSyncedAtIso(res.syncedAtIso);
      pushToast(
        'success',
        res.mode === 'supabase'
          ? 'Đã đồng bộ Kho API Key lên Cloud'
          : 'Đã lưu mã hóa Kho API Key theo tài khoản',
        'Toàn bộ khóa API được mã hóa AES-GCM an toàn.'
      );
    } else {
      setAccountSyncState('error');
      pushToast('error', 'Đồng bộ API Key thất bại', res.error);
    }
  }, [
    autoAnalyzeOnDrop,
    autoSaveVideoEnabled,
    currentUser?.id,
    preferGroqLlmOffload,
    preferPersonalAzureTts,
    pushToast,
    theme,
  ]);

  const handleSignOut = useCallback(async () => {
    // 1. Cancel any pending debounced sync & prevent stray writes during teardown
    if (syncDebounceTimerRef.current !== null) {
      window.clearTimeout(syncDebounceTimerRef.current);
      syncDebounceTimerRef.current = null;
    }
    if (subtitleHistorySyncTimerRef.current !== null) {
      window.clearTimeout(subtitleHistorySyncTimerRef.current);
      subtitleHistorySyncTimerRef.current = null;
    }
    hydratedUserIdRef.current = null;

    // 2. Abort active analysis, TTS render, and video export tasks cleanly
    mediaJobSeqRef.current += 1;
    analysisAbortRef.current?.abort();
    analysisAbortRef.current = null;
    ttsRenderAbortRef.current?.abort();
    ttsRenderAbortRef.current = null;
    videoExportAbortRef.current?.abort();
    videoExportAbortRef.current = null;
    isAnalyzingMediaRef.current = false;
    isRunningAutoPilotRef.current = false;
    setIsRunningAutoPilot(false);
    batchCancelRef.current = true;
    isBatchPausedRef.current = false;
    isBatchRunningRef.current = false;
    resolveBatchPauseWaiters();
    batchItemsRef.current = [];
    setBatchItems([]);
    setIsBatchRunning(false);
    setIsBatchPaused(false);
    previewPlayer.stop();
    setPlayingAudioKey(null);
    setPlayingPreviewCharacterId(null);
    setPlayingHistoryTakeId(null);
    setPlayingLineId(null);
    setPreviewingLineId(null);
    setPlayingVoiceId(null);
    setPreviewingVoiceId(null);
    setActiveVideoLineId(null);
    setIsExportingVideo(false);
    setIsDetectingSpeakers(false);

    // 3. Revoke sensitive Blob URLs & clear in-memory audio/media caches
    if (mediaPreviewUrlRef.current) {
      URL.revokeObjectURL(mediaPreviewUrlRef.current);
    }
    if (exportedVideoUrlRef.current) {
      URL.revokeObjectURL(exportedVideoUrlRef.current);
    }
    if (activeTakeUrlsRef.current) {
      URL.revokeObjectURL(activeTakeUrlsRef.current.mixedWavUrl);
      if (activeTakeUrlsRef.current.voiceOnlyWavUrl !== activeTakeUrlsRef.current.mixedWavUrl) {
        URL.revokeObjectURL(activeTakeUrlsRef.current.voiceOnlyWavUrl);
      }
    }
    synthesizedLineCacheRef.current.clear();
    voicePreviewCache.clear();
    clearInstrumentalTrackCache();
    clearDecodedAudioCache();
    preparedMediaCacheRef.current = null;
    visualKeyframesCacheRef.current = null;
    pinnedTtsModelRef.current = null;
    lastFailedActionRef.current = null;
    lastMediaActionRef.current = null;

    // 4. Wipe all API keys, scripts, media & history from React RAM so next account sees zero previous data
    const cleanKeyState: ApiKeyState = {
      ...DEFAULT_API_KEY_STATE,
      keys: [],
      systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
    };
    apiKeyStateRef.current = cleanKeyState;
    setApiKeyState(cleanKeyState);
    setDiscoveredModels([]);
    glossaryRef.current = [];
    setGlossary([]);
    setIsGlossaryModalOpen(false);
    setIsApiKeyModalOpen(false);
    setIsLicenseModalOpen(false);
    setIsAdminModalOpen(false);
    setIsSyncPreviewOpen(false);
    setSystemAnnouncement(null);
    setHistory([]);
    setActiveTakeId(null);
    setActiveTakeBlobs(null);
    unavailableIdbBlobFallbackRef.current.clear();
    setActiveTakeUrls(null);
    setCharacters(INITIAL_CHARACTERS);
    setLines(INITIAL_LINES);
    resetSubtitleEditScope();
    setVietnameseInput(SAMPLE_IDEAS[0].vietnameseScript);
    setScriptTitle('Quán cà phê sáng Phnom Penh');
    setContextSummary('Dùng cặp xưng hô បង / អូន thân mật kèm từ đệm khẩu ngữ ហ្នឹង, ណា, តើ tự nhiên.');
    setRelationshipSummary(INITIAL_CHARACTERS[0]?.relationship || '');
    setVoiceMode('dual');
    setStep1Tab('media');
    setActiveStep(1);
    setMediaFile(null);
    setMediaPreviewUrl(null);
    setMediaDurationSec(null);
    setMediaError(null);
    setMediaRawError(null);
    setAiSpeakerBadge(null);
    setLineTimingMetrics({});
    setCachedLineKeys(new Set());
    setCachedPreviewKeys(new Set());
    setCastingRationale('');
    setMixerSettings({ ...DEFAULT_MIXER_SETTINGS });
    setCustomBgmList([]);
    setUploadError(null);
    setExportedVideo(null);
    setExportError(null);
    setProgress({
      stage: 'idle',
      message: 'Sẵn sàng biên kịch, phân vai và lồng tiếng Khmer bản xứ.',
    });
    setAccountSyncState('idle');
    setLastSyncedAtIso(null);
    setIsPasswordRecoveryMode(false);

    // 5. Purge legacy unscoped storage & clear session
    purgeLegacyUnscopedStorage();
    await signOutAccount();
    setCurrentUser(null);
  }, [resetSubtitleEditScope, resolveBatchPauseWaiters]);

  const handleForceSignOut = useCallback(
    async (noticeMessage?: string) => {
      await handleSignOut();
      setForcedLogoutNotice(noticeMessage || FORCED_LOGOUT_MESSAGE);
    },
    [handleSignOut]
  );

  // Commercial Pre-Action Guard: Single Active Session + Lock Check + Plan Expiry + Free 60s Video Limit
  const ensureActionAllowed = useCallback(
    async (options?: {
      requiresProFeature?: boolean;
      videoDurationSec?: number | null;
    }): Promise<boolean> => {
      const activeUser = currentUserRef.current;
      if (!activeUser) return false;

      let sessionCheck: Awaited<ReturnType<typeof validateActiveSession>> = { valid: true };
      try {
        sessionCheck = await validateActiveSession(activeUser);
      } catch {
        sessionCheck = { valid: true };
      }
      if (!sessionCheck.valid) {
        const msg = sessionCheck.message || FORCED_LOGOUT_MESSAGE;
        mediaErrorRef.current = msg;
        await handleForceSignOut(msg);
        return false;
      }

      const candidateProfile = sessionCheck.refreshedProfile ?? activeUser;
      const latestProfile = shouldAcceptIncomingProfileUpdate(activeUser, candidateProfile)
        ? candidateProfile
        : activeUser;
      if (
        latestProfile.plan !== activeUser.plan ||
        latestProfile.status !== activeUser.status ||
        latestProfile.expiresAt !== activeUser.expiresAt ||
        latestProfile.role !== activeUser.role
      ) {
        setCurrentUser((prev) =>
          shouldAcceptIncomingProfileUpdate(prev, latestProfile) ? latestProfile : prev
        );
      }

      const access = evaluateCommercialAccess(latestProfile);
      if (access.isLocked) {
        mediaErrorRef.current = FORCED_LOGOUT_MESSAGE;
        await handleForceSignOut(FORCED_LOGOUT_MESSAGE);
        return false;
      }

      if (access.isExpired) {
        mediaErrorRef.current =
          'Gói tài khoản đã hết hạn. Vui lòng nhập mã kích hoạt để tiếp tục tạo mới.';
        pushToast(
          'warning',
          'Gói tài khoản đã hết hạn',
          'Vui lòng nhập mã kích hoạt để tiếp tục tạo mới. Bạn vẫn có thể nghe & tải lại lịch sử bản thu cũ.',
          {
            label: 'Gia hạn ngay',
            onClick: () => setIsLicenseModalOpen(true),
          }
        );
        setIsLicenseModalOpen(true);
        return false;
      }

      if (options?.requiresProFeature && !access.canExportMp4) {
        mediaErrorRef.current =
          'Gói tài khoản đã hết hạn. Vui lòng gia hạn hoặc nhập mã kích hoạt để xuất Video .MP4.';
        pushToast(
          'warning',
          'Gói tài khoản đã hết hạn',
          'Vui lòng gia hạn hoặc nhập mã kích hoạt để tiếp tục ghép xuất Video .MP4 và tự động lưu vào thư mục.',
          {
            label: 'Gia hạn ngay',
            onClick: () => setIsLicenseModalOpen(true),
          }
        );
        setIsLicenseModalOpen(true);
        return false;
      }

      if (typeof options?.videoDurationSec === 'number' && options.videoDurationSec > 0) {
        const durCheck = checkVideoDurationAllowance(options.videoDurationSec, access);
        if (!durCheck.allowed) {
          const msg =
            durCheck.reason ||
            'Gói dịch vụ đã hết hạn. Vui lòng gia hạn gói để tiếp tục xử lý video.';
          mediaErrorRef.current = msg;
          setMediaError(msg);
          pushToast('warning', 'Không thể xử lý video', msg, {
            label: 'Gia hạn ngay',
            onClick: () => setIsLicenseModalOpen(true),
          });
          return false;
        }
      }

      const isPaidNonAdmin =
        latestProfile.role !== 'admin' &&
        (latestProfile.plan === 'pro' || latestProfile.plan === 'agency');
      if (isPaidNonAdmin && apiKeyStateRef.current.keys.length === 0) {
        mediaErrorRef.current =
          'Cần thêm Gemini API Key cá nhân (tài khoản Pro/Agency chạy bằng BYOK cá nhân).';
        pushToast(
          'warning',
          'Cần thêm Gemini API Key cá nhân',
          'Tài khoản Pro/Agency chạy hoàn toàn bằng Gemini API Key cá nhân (miễn phí, lấy trong 60 giây) để đạt tốc độ cao không giới hạn.',
          {
            label: 'Thêm API Key (60s)',
            onClick: () => openApiKeyModal('bulk', { expandGuide: true }),
          }
        );
        openApiKeyModal('bulk', { expandGuide: true });
        return false;
      }

      return true;
    },
    [handleForceSignOut, openApiKeyModal, pushToast]
  );
  ensureActionAllowedRef.current = ensureActionAllowed;

  // 60-Second Heartbeat: Enforce Single Active Session + Live Global Announcements
  useEffect(() => {
    if (!currentUser?.id) return;
    let cancelled = false;

    const runHeartbeat = async () => {
      try {
        const activeUser = currentUserRef.current;
        if (!activeUser || cancelled) return;

        const [sessionRes, announcement] = await Promise.all([
          validateActiveSession(activeUser).catch(() => ({ valid: true as const })),
          fetchActiveAnnouncement().catch(() => null),
        ]);

        if (cancelled) return;

        if (!sessionRes.valid) {
          void handleForceSignOut(sessionRes.message || FORCED_LOGOUT_MESSAGE);
          return;
        }

        if ('refreshedProfile' in sessionRes && sessionRes.refreshedProfile) {
          const next = sessionRes.refreshedProfile;
          if (
            shouldAcceptIncomingProfileUpdate(activeUser, next) &&
            (next.plan !== activeUser.plan ||
              next.status !== activeUser.status ||
              next.expiresAt !== activeUser.expiresAt ||
              next.role !== activeUser.role)
          ) {
            setCurrentUser((prev) =>
              shouldAcceptIncomingProfileUpdate(prev, next) ? next : prev
            );
          }
        }

        if (announcement !== null) {
          setSystemAnnouncement(announcement);
        }
      } catch {
        // Silent background check: transient errors must never interrupt translation or MP4 export
      }
    };

    void runHeartbeat();
    const intervalId = window.setInterval(() => {
      void runHeartbeat();
    }, SESSION_HEARTBEAT_INTERVAL_MS);

    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, [currentUser?.id, handleForceSignOut]);

  const handleToggleAutoRotate = (enabled: boolean) => {
    updateApiKeyStateSync((prev) => ({ ...prev, autoRotateOn429: enabled }));
  };

  const handleUpdateKeyStatus = (
    keyId: string,
    status: KeyPoolStatus,
    options?: { cooldownUntil?: number; lastError?: string; clearModelCooldowns?: boolean }
  ) => {
    // Metadata-only key checks must not erase model-specific quota evidence unless explicitly requested.
    updateApiKeyStateSync((prev) => updatePoolKeyStatus(prev, keyId, status, options));
  };

  const handleResetAllStatuses = () => {
    clearAllKeyModelQuotas();
    clearSessionZeroQuotaDeprioritizedModels();
    clearSessionTimeoutDeprioritizedModels();
    updateApiKeyStateSync((prev) => ({
      ...prev,
      systemKeyMeta: { ...DEFAULT_SYSTEM_KEY_META },
      keys: prev.keys.map((k) => ({
        ...k,
        status: 'ready',
        cooldownUntil: undefined,
        lastError: undefined,
        modelCooldowns: undefined,
      })),
    }));
  };

  // Switch cleanly between 1-speaker and 2-speaker modes (manual override hides AI auto-detected badge)
  const handleChangeVoiceMode = (nextMode: VoiceMode) => {
    // Cancel any in-flight background quick speaker scan so it cannot override user's manual selection
    mediaJobSeqRef.current += 1;
    setIsDetectingSpeakers(false);
    // Clicking either mode manually clears the "AI tự nhận diện" badge so user knows manual mode is active
    if (aiSpeakerBadge) {
      setAiSpeakerBadge(null);
    }
    // Lock user's explicit 1-speaker / 2-speaker choice even if chosen BEFORE dropping a video
    setManualVoiceModeLock(true);
    if (nextMode === voiceMode) return;

    previewPlayer.stop();
    pauseWaveformPlayer();
    setPlayingAudioKey(null);
    setPlayingPreviewCharacterId(null);

    const nextVisible = getVisibleCharactersForMode(characters, nextMode);
    if (nextMode === 'dual' && characters.length < 2) {
      setCharacters(nextVisible);
    }

    setVoiceMode(nextMode);
    setLines((prev) => syncLinesForVoiceMode(prev, nextMode, nextVisible));
    setCastingRationale('');
    setProgress({
      stage: 'idle',
      message:
        nextMode === 'single'
          ? 'Đã chuyển sang chế độ Độc thoại (Đơn thoại / Kể chuyện / Review).'
          : 'Đã chuyển sang chế độ Đối thoại (Hội thoại / Đối đáp 2–4 nhân vật).',
    });
  };

  // Unlock manual voice mode lock so AI can auto-detect speakers on the next video
  const handleUnlockManualVoiceMode = () => {
    setManualVoiceModeLock(false);
    pushToast(
      'info',
      'Đã mở khóa tự động nhận diện người nói',
      'Video tiếp theo sẽ để AI tự quét Độc thoại hay Đối thoại (2–4 nhân vật).'
    );
  };

  // 1-Click Step 3 action: collapse a 2-speaker script cleanly into a single chosen character
  const handleCollapseToSingleSpeaker = (keepCharacterId: string) => {
    const kept =
      characters.find((c) => c.id === keepCharacterId) ?? characters[0];
    if (!kept) return;

    mediaJobSeqRef.current += 1;
    setIsDetectingSpeakers(false);
    previewPlayer.stop();
    pauseWaveformPlayer();
    setPlayingAudioKey(null);
    setPlayingPreviewCharacterId(null);

    const nextCharacters: CharacterProfile[] = [kept];
    const nextLines: DialogueLine[] = lines.map((line) => {
      const { voiceOverride: _removedVoiceOverride, ...rest } = line;
      return {
        ...rest,
        characterId: kept.id,
        characterName: kept.name,
      };
    });

    setCharacters(nextCharacters);
    setVoiceMode('single');
    setManualVoiceModeLock(true);
    setLines(nextLines);
    setLineTimingMetrics({});
    setAiSpeakerBadge(null);
    setCastingRationale('');

    const rec = activeRecordRef.current;
    if (
      rec &&
      rec.scriptSnapshot.lines.some((sl) =>
        nextLines.some((l) => l.id === sl.id)
      )
    ) {
      const updatedSnapshot = cloneScriptSnapshot({
        ...rec.scriptSnapshot,
        voiceMode: 'single',
        characters: nextCharacters,
        lines: nextLines,
        lineTimingMetrics: {},
      });
      setHistory((prev) =>
        prev.map((item) =>
          item.id === rec.id
            ? { ...item, scriptSnapshot: updatedSnapshot, lineTimingMetrics: {} }
            : item
        )
      );
      void updateRecordingScriptSnapshotInDb(rec.id, updatedSnapshot);
    }

    pushToast(
      'success',
      `Đã gom toàn bộ ${nextLines.length} câu thoại về 1 giọng: ${kept.name} (${kept.gender}).`
    );
  };

  // Step 1: Translate Vietnamese -> Natural Spoken Khmer JSON
  const handleTranslate = async () => {
    setValidationError(null);
    if (!(await ensureActionAllowed())) return;
    if (!vietnameseInput.trim()) {
      setValidationError(
        'Vui lòng nhập ý tưởng hoặc đoạn hội thoại tiếng Việt trước khi dịch sang tiếng Khmer.'
      );
      return;
    }

    // Cancel any in-flight Tab 2 quick speaker scan so it cannot overwrite the freshly translated script
    mediaJobSeqRef.current += 1;
    setIsDetectingSpeakers(false);

    const translateStartedAt = performance.now();
    setActiveZeroConfigJobId(
      `zc_txt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
    );
    clearFailedAction();
    setProgress({
      stage: 'translating',
      message:
        voiceMode === 'single'
          ? 'Đang chuyển thể sang bài độc thoại tiếng Khmer khẩu ngữ...'
          : 'Đang dịch & chuyển thể sang đối thoại tiếng Khmer bản xứ...',
    });

    try {
      const result = await translateVietnameseToKhmer(
        vietnameseInput,
        selectedContext,
        voiceMode,
        'auto',
        undefined,
        glossaryRef.current
      );
      recordUsedAnalysisModel(
        result.modelUsed,
        result.autoFallbackUsed,
        result.fallbackReason
      );
      const {
        characters: nextChars,
        lines: nextLines,
        relationshipSummary: nextRel,
      } = buildCastAndLinesFromTranslation(
        result.lines,
        characters,
        voiceMode,
        result.characters,
        result.relationship
      );
      const translateMs = Math.max(0, performance.now() - translateStartedAt);
      lastStageTimingRef.current = { translateMs };
      setAiSpeakerBadge(null);
      setScriptTitle(result.title || 'Kịch bản Khmer mới');
      setContextSummary(result.contextSummary || '');
      setRelationshipSummary(nextRel || '');
      setCharacters(nextChars);
      setLines(nextLines);
      resetSubtitleEditScope();
      setLineTimingMetrics({});
      setMixerSettings((prev) =>
        prev.videoTimeSync ? { ...prev, videoTimeSync: false } : prev
      );
      setCastingRationale('');
      const translatedVisibleCount = getVisibleCharactersForMode(nextChars, voiceMode).length;
      setProgress({
        stage: 'idle',
        message:
          voiceMode === 'single'
            ? `Đã chuyển thể xong ${nextLines.length} đoạn độc thoại cho Nhân vật chính${result.modelUsed ? ` (${result.modelUsed})` : ''}.`
            : `Đã chuyển thể xong ${nextLines.length} lượt thoại đối đáp cho ${translatedVisibleCount} nhân vật${result.modelUsed ? ` (${result.modelUsed})` : ''}.`,
      });
      pushToast(
        'success',
        `Đã dịch xong ${nextLines.length} đoạn thoại Khmer`,
        'Đang chuyển sang Bước 3 để bạn chỉnh thoại & tạo bản lồng tiếng.'
      );
      setActiveStep(3);
      const activeUser = currentUserRef.current;
      if (activeUser) {
        void logUsageEvent({
          userId: activeUser.id,
          userEmail: activeUser.email,
          action: 'translate_script',
          detail: `${nextLines.length} câu (${voiceMode === 'single' ? 'Độc thoại' : `Đối thoại ${translatedVisibleCount} nhân vật`})${result.modelUsed ? ` · ${result.modelUsed}` : ''}`,
          authMode: activeUser.authMode,
        });
      }
    } catch (err) {
      reportApiError('Dịch kịch bản thất bại', err, () => {
        void handleTranslate();
      });
    } finally {
      if (apiKeyStateRef.current.keys.length === 0) {
        void refreshZeroConfigStatus();
      }
    }
  };

  // Helper: Reuse up to 3 lightweight JPEG keyframes per video file for visual character recognition
  const getOrExtractVisualKeyframes = async (
    targetFile: File
  ): Promise<VisualKeyframe[]> => {
    if (visualKeyframesCacheRef.current?.file === targetFile) {
      return visualKeyframesCacheRef.current.frames;
    }
    const frames = await extractVideoKeyframesBase64(targetFile, {
      maxWidth: 320,
      quality: 0.55,
      totalTimeoutMs: 2500,
    });
    visualKeyframesCacheRef.current = { file: targetFile, frames };
    return frames;
  };

  // Helper: Reuse prepared payload (inline base64 / extracted WAV / Files API blob) for the same file
  const getOrPrepareMediaPayload = async (
    targetFile: File,
    options?: { skipFullInlineEncodingForLongMedia?: boolean }
  ): Promise<PreparedMediaPayload> => {
    const compactForServerProxy = apiKeyStateRef.current.keys.length === 0;
    const skipFullInlineEncodingForLongMedia = Boolean(
      options?.skipFullInlineEncodingForLongMedia
    );
    if (
      preparedMediaCacheRef.current?.file === targetFile &&
      preparedMediaCacheRef.current.compactForServerProxy === compactForServerProxy
    ) {
      const cached = preparedMediaCacheRef.current.payload;
      if (
        !skipFullInlineEncodingForLongMedia &&
        cached.transport === 'inline' &&
        !cached.base64 &&
        cached.monoSamples &&
        cached.sampleRate
      ) {
        const wavAb = await encodeWav16BitPcmAsync([cached.monoSamples], cached.sampleRate);
        const wavBlob = new Blob([wavAb], { type: 'audio/wav' });
        const encodedBase64 = await blobToBase64(wavBlob);
        const hydrated: PreparedMediaPayload = {
          ...cached,
          base64: encodedBase64,
          payloadSizeBytes: wavBlob.size,
        };
        preparedMediaCacheRef.current = {
          file: targetFile,
          payload: hydrated,
          compactForServerProxy,
        };
        return hydrated;
      }
      return cached;
    }
    const prepared = await prepareMediaPayloadForAnalysis(targetFile, {
      compactForServerProxy,
      skipFullInlineEncodingForLongMedia,
    });
    preparedMediaCacheRef.current = {
      file: targetFile,
      payload: prepared,
      compactForServerProxy,
    };
    if (prepared.durationSec && prepared.durationSec > 0) {
      setMediaDurationSec(prepared.durationSec);
    }
    return prepared;
  };

  // Helper: Build compact WAV fallback payload when a raw video container/codec is rejected by Gemini
  const buildExtractedWavFallbackPayload = async (
    targetFile: File
  ): Promise<PreparedMediaPayload> => {
    const compactForServerProxy = apiKeyStateRef.current.keys.length === 0;
    const effectiveInlineCeilingBytes = compactForServerProxy
      ? VERCEL_PROXY_SAFE_BINARY_BYTES
      : MAX_DIRECT_INLINE_BYTES;
    const extracted = await extractMono16kWavFromFile(targetFile, {
      maxWavBytes: compactForServerProxy ? VERCEL_PROXY_SAFE_BINARY_BYTES : undefined,
    });
    if (extracted.durationSec && extracted.durationSec > 0) {
      setMediaDurationSec(extracted.durationSec);
    }
    const fallbackPayload: PreparedMediaPayload =
      extracted.sizeBytes <= effectiveInlineCeilingBytes
        ? {
            transport: 'inline',
            base64: await blobToBase64(extracted.wavBlob),
            mimeType: 'audio/wav',
            extractedAudio: true,
            originalSizeBytes: targetFile.size,
            payloadSizeBytes: extracted.sizeBytes,
            durationSec: extracted.durationSec,
            sampleRate: extracted.sampleRate,
            monoSamples: extracted.monoSamples,
            extractionMethod: 'webaudio_wav',
          }
        : {
            transport: 'files_api',
            blob: extracted.wavBlob,
            mimeType: 'audio/wav',
            fileName: 'extracted-audio.wav',
            extractedAudio: true,
            originalSizeBytes: targetFile.size,
            payloadSizeBytes: extracted.sizeBytes,
            durationSec: extracted.durationSec,
            sampleRate: extracted.sampleRate,
            monoSamples: extracted.monoSamples,
            extractionMethod: 'webaudio_wav',
          };
    preparedMediaCacheRef.current = {
      file: targetFile,
      payload: fallbackPayload,
      compactForServerProxy,
    };
    return fallbackPayload;
  };

  // Step 1 Tab 2 (Case 2: Auto-Analyze OFF or Re-scan button): Quick Audio+Visual Speaker Detection
  const handleQuickDetectSpeakers = async (
    fileOverride?: File,
    options?: { forceRescan?: boolean }
  ) => {
    if (isAnalyzingMediaRef.current) return;
    const targetFile = fileOverride ?? mediaFile;
    if (!targetFile) return;
    if (!(await ensureActionAllowed({ videoDurationSec: fileOverride ? null : mediaDurationSec }))) {
      return;
    }

    const jobSeq = ++mediaJobSeqRef.current;
    if (options?.forceRescan) {
      setManualVoiceModeLock(false);
    }

    setIsDetectingSpeakers(true);
    setMediaError(null);
    setMediaRawError(null);

    const sendDetectionPayload = (
      payload: PreparedMediaPayload,
      keyframes: VisualKeyframe[]
    ) =>
      payload.transport === 'inline'
        ? detectMediaSpeakersInline({
            mediaBase64: payload.base64,
            mimeType: payload.mimeType,
            analysisModel: 'auto',
            visualKeyframes: keyframes.length > 0 ? keyframes : undefined,
          })
        : detectMediaSpeakersFileUpload({
            blob: payload.blob,
            mimeType: payload.mimeType,
            fileName: payload.fileName,
            analysisModel: 'auto',
            visualKeyframes: keyframes.length > 0 ? keyframes : undefined,
          });

    try {
      const [prepared, visualKeyframes] = await Promise.all([
        getOrPrepareMediaPayload(targetFile),
        getOrExtractVisualKeyframes(targetFile),
      ]);
      if (jobSeq !== mediaJobSeqRef.current || isAnalyzingMediaRef.current) return;

      let result;
      try {
        result = await sendDetectionPayload(prepared, visualKeyframes);
      } catch (sendErr) {
        if (
          !prepared.extractedAudio &&
          isVideoMedia(targetFile.name, prepared.mimeType) &&
          isRecoverableMediaFormatError(sendErr)
        ) {
          const fallbackPayload = await buildExtractedWavFallbackPayload(targetFile);
          if (jobSeq !== mediaJobSeqRef.current || isAnalyzingMediaRef.current) return;
          result = await sendDetectionPayload(fallbackPayload, visualKeyframes);
        } else {
          throw sendErr;
        }
      }

      if (jobSeq !== mediaJobSeqRef.current || isAnalyzingMediaRef.current) return;

      recordUsedAnalysisModel(
        result.modelUsed,
        result.autoFallbackUsed,
        result.fallbackReason
      );
      const built = buildCharactersFromSpeakerDetection(result, charactersRef.current);
      const nextVisible = getVisibleCharactersForMode(built.characters, built.voiceMode);

      // Synchronized update order: voiceMode -> characters -> lines (never wiped) -> AI badge
      setManualVoiceModeLock(false);
      setVoiceMode(built.voiceMode);
      setCharacters(built.characters);
      setRelationshipSummary(built.relationshipSummary || '');
      setLines((prev) => syncLinesForVoiceMode(prev, built.voiceMode, nextVisible));
      setAiSpeakerBadge(built.detectionBadge);
      const quickModeLabel =
        built.voiceMode === 'single'
          ? 'Độc thoại'
          : `Đối thoại (${nextVisible.length} nhân vật)`;
      setProgress({
        stage: 'idle',
        message: `AI tự nhận diện ${quickModeLabel} (${built.detectionBadge.speakersSummary}) — sẵn sàng bấm dịch thoại tiếng Khmer.`,
      });

      pushToast(
        'success',
        `AI tự nhận diện: ${quickModeLabel}`,
        `${built.detectionBadge.speakersSummary} · ${built.detectionBadge.reason}`
      );
    } catch (err) {
      if (jobSeq !== mediaJobSeqRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      const rawDiag =
        err instanceof StudioApiError
          ? err.rawError || `[HTTP ${err.status}] ${err.detail || err.message}`
          : msg;
      const retryScan = () => {
        void handleQuickDetectSpeakers(targetFile, { forceRescan: true });
      };
      lastMediaActionRef.current = retryScan;
      setMediaError(msg);
      setMediaRawError(rawDiag);
      reportApiError('Quét nhanh số người nói thất bại', err, retryScan);
    } finally {
      if (jobSeq === mediaJobSeqRef.current) {
        setIsDetectingSpeakers(false);
      }
    }
  };

  // Step 1 Tab 2: Select, Clear & Analyze Video/Audio with Shared Model + 404 Auto-Fallback + Key Failover
  const handleSelectMediaFile = (file: File) => {
    if (isAnalyzingMediaRef.current || isRunningAutoPilotRef.current) return;
    prewarmWebAudioContext();
    setMediaError(null);
    setMediaRawError(null);
    const validation = validateMediaFile(file);
    if (!validation.ok) {
      setMediaError(validation.error);
      pushToast('error', 'File không hợp lệ', validation.error);
      return;
    }

    // Start prewarming FFmpeg WASM (~31MB) in background as soon as a valid video is dropped in Step 1
    if (isVideoMedia(file.name, file.type)) {
      triggerDeferredFfmpegPrewarm(true);
    }

    // Cancel any previous in-flight speaker scan or video muxing for an older file
    if (videoExportAbortRef.current) {
      videoExportAbortRef.current.abort();
      videoExportAbortRef.current = null;
      setIsExportingVideo(false);
    }
    handleClearExportedVideo();
    setExportError(null);
    mediaJobSeqRef.current += 1;
    setIsDetectingSpeakers(false);
    setAiSpeakerBadge(null);
    clearInstrumentalTrackCache(mediaFile);
    preparedMediaCacheRef.current = null;
    visualKeyframesCacheRef.current = null;
    pinnedTtsModelRef.current = null;

    if (mediaPreviewUrlRef.current) {
      URL.revokeObjectURL(mediaPreviewUrlRef.current);
    }
    const nextUrl = URL.createObjectURL(file);
    setMediaFile(file);
    setMediaPreviewUrl(nextUrl);
    setMediaDurationSec(null);
    resetSubtitleEditScope();

    if (autoPilotEnabledRef.current && !isAnalyzingMediaRef.current) {
      // Auto-Pilot 1-Click Mode: chain Step 1 -> Step 2/3 -> Step 4 automatically
      void handleRunAutoPilot(file, nextUrl);
    } else if (autoAnalyzeOnDrop && !isAnalyzingMediaRef.current) {
      // Case 1: Combined single Gemini API call (detect speakers + extract lines + translate Khmer)
      void handleAnalyzeMedia(file, { autoTriggered: true });
    } else if (!manualModeOverrideForMediaRef.current) {
      // Case 2: Quick speaker scan to pre-select 1-speaker or 2-speaker mode before user clicks translate
      void handleQuickDetectSpeakers(file);
    }
  };

  const handleClearMediaFile = () => {
    if (videoExportAbortRef.current) {
      videoExportAbortRef.current.abort();
      videoExportAbortRef.current = null;
      setIsExportingVideo(false);
    }
    handleClearExportedVideo();
    setExportError(null);
    mediaJobSeqRef.current += 1;
    setIsDetectingSpeakers(false);
    setAiSpeakerBadge(null);
    setManualVoiceModeLock(false);
    clearInstrumentalTrackCache(mediaFile);
    preparedMediaCacheRef.current = null;
    visualKeyframesCacheRef.current = null;
    pinnedTtsModelRef.current = null;
    if (mediaPreviewUrlRef.current) {
      URL.revokeObjectURL(mediaPreviewUrlRef.current);
    }
    setMediaFile(null);
    setMediaPreviewUrl(null);
    setMediaDurationSec(null);
    resetSubtitleEditScope();
    setIsSyncPreviewOpen(false);
    setMediaError(null);
    setMediaRawError(null);
  };

  const handleCancelActivePipeline = useCallback(() => {
    analysisAbortRef.current?.abort();
    analysisAbortRef.current = null;
    ttsRenderAbortRef.current?.abort();
    ttsRenderAbortRef.current = null;
    videoExportAbortRef.current?.abort();
    videoExportAbortRef.current = null;
    isAnalyzingMediaRef.current = false;
    isRunningAutoPilotRef.current = false;
    setIsRunningAutoPilot(false);
    setMediaStepIndex(null);
    setMediaStepLabel('');
    setAnalysisStartedAtMs(null);
    setProgress({
      stage: 'idle',
      message: 'Sẵn sàng biên kịch, phân vai và lồng tiếng Khmer bản xứ.',
    });
    pushToast('info', 'Đã hủy tác vụ đang chạy');
  }, [pushToast]);

  const handleAnalyzeMedia = async (
    fileOverride?: File,
    options?: { autoTriggered?: boolean; suppressScroll?: boolean }
  ): Promise<
    | {
        ok: true;
        built: ReturnType<typeof buildCastAndLinesFromMediaAnalysis>;
        translateMs: number;
        durationSec: number | null;
        apiCallsUsed: number;
        analysisCacheHit: boolean;
      }
    | { ok: false; errorMessage?: string; pauseReason?: string }
  > => {
    if (isAnalyzingMediaRef.current) {
      return { ok: false, errorMessage: 'Đang có tiến trình phân tích khác đang chạy.' };
    }
    prewarmWebAudioContext();
    const targetFile = fileOverride ?? mediaFile;
    if (!targetFile) {
      const msg = 'Vui lòng kéo thả hoặc chọn một file Video / Âm thanh trước.';
      mediaErrorRef.current = msg;
      setMediaError(msg);
      return { ok: false, errorMessage: msg };
    }
    if (
      !(await ensureActionAllowed({
        videoDurationSec: fileOverride ? null : mediaDurationSec,
      }))
    ) {
      return {
        ok: false,
        errorMessage:
          mediaErrorRef.current ||
          'Tài khoản chưa đủ điều kiện hoặc chưa cấu hình Gemini API Key cá nhân.',
      };
    }

    // Supersede any in-flight quick speaker scan cleanly
    mediaJobSeqRef.current += 1;
    setIsDetectingSpeakers(false);
    isAnalyzingMediaRef.current = true;
    setActiveZeroConfigJobId(
      `zc_med_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
    );
    const abortController = new AbortController();
    analysisAbortRef.current = abortController;
    const signal = abortController.signal;
    setAnalysisStartedAtMs(Date.now());
    setMediaError(null);
    setMediaRawError(null);
    previewPlayer.stop();
    pauseWaveformPlayer();
    setPlayingAudioKey(null);
    setPlayingPreviewCharacterId(null);

    const analysisStartedAt = performance.now();
    const forcedSpeakerMode = manualModeOverrideForMediaRef.current
      ? mapVoiceModeToDetectedMode(voiceMode)
      : undefined;
    const activeAnalysisModelLabel = 'auto';

    const sendPreparedPayload = (
      payload: PreparedMediaPayload,
      opts?: {
        responseFormat?: 'json_markdown' | 'plain_text';
        clientManagedRescue?: boolean;
        modelOverride?: string;
        excludeModels?: string[];
        preferStableFallbackModel?: boolean;
        forceFilesApiUpload?: boolean;
        visualKeyframes?: VisualKeyframe[];
        mediaDurationSec?: number;
        loadBalance?: 'round_robin';
      }
    ) => {
      const targetModel = opts?.modelOverride ?? 'auto';
      const safeFrames =
        opts?.visualKeyframes && opts.visualKeyframes.length > 0
          ? opts.visualKeyframes
          : undefined;
      const effectiveDurationSec =
        typeof opts?.mediaDurationSec === 'number' &&
        Number.isFinite(opts.mediaDurationSec) &&
        opts.mediaDurationSec > 0
          ? opts.mediaDurationSec
          : typeof payload.durationSec === 'number' &&
              Number.isFinite(payload.durationSec) &&
              payload.durationSec > 0
            ? payload.durationSec
            : undefined;
      if (opts?.forceFilesApiUpload || payload.transport === 'files_api') {
        const uploadBlob =
          payload.transport === 'files_api'
            ? payload.blob
            : payload.extractedAudio
              ? new Blob(
                  [Uint8Array.from(atob(payload.base64), (c) => c.charCodeAt(0))],
                  { type: payload.mimeType }
                )
              : targetFile;
        const uploadFileName =
          payload.transport === 'files_api'
            ? payload.fileName
            : payload.extractedAudio
              ? `${targetFile.name.replace(/\.[^.]+$/, '') || 'audio'}.wav`
              : targetFile.name;
        return analyzeMediaFileUpload({
          blob: uploadBlob,
          mimeType: payload.mimeType,
          fileName: uploadFileName,
          context: selectedContext,
          analysisModel: targetModel,
          forcedSpeakerMode,
          usedAudioExtraction: payload.extractedAudio,
          originalFileSizeBytes: payload.originalSizeBytes,
          responseFormat: opts?.responseFormat,
          clientManagedRescue: opts?.clientManagedRescue,
          excludeModels: opts?.excludeModels,
          preferStableFallbackModel: opts?.preferStableFallbackModel,
          visualKeyframes: safeFrames,
          mediaDurationSec: effectiveDurationSec,
          glossary: glossaryRef.current,
          signal,
        });
      }
      return analyzeMediaInline({
        mediaBase64: payload.base64,
        mimeType: payload.mimeType,
        context: selectedContext,
        analysisModel: targetModel,
        forcedSpeakerMode,
        usedAudioExtraction: payload.extractedAudio,
        originalFileSizeBytes: payload.originalSizeBytes,
        responseFormat: opts?.responseFormat,
        clientManagedRescue: opts?.clientManagedRescue,
        excludeModels: opts?.excludeModels,
        preferStableFallbackModel: opts?.preferStableFallbackModel,
        purpose: 'analyze_short_combined',
        visualKeyframes: safeFrames,
        mediaDurationSec: effectiveDurationSec,
        glossary: glossaryRef.current,
        loadBalance: opts?.loadBalance,
        signal,
      });
    };

    let activePayloadUsed: PreparedMediaPayload | null = null;
    const diagnosticAttempts: MediaAnalysisAttemptDiagnostic[] = [];
    const modelsTriedForEmpty = new Set<string>();

    const isRecoverableEmptyOrZeroError = (err: unknown): boolean => {
      if (!(err instanceof StudioApiError)) return false;
      if (err.isRateLimit || err.isInvalidKey || err.isTransientOverload || err.isTimeout) return false;
      return (
        err.status === 502 ||
        err.status === 422 ||
        Boolean(err.isEmptyModelResponse) ||
        isRecoverableMediaFormatError(err)
      );
    };

    const appendAttemptDiagnosticsFromError = (
      stepLabel: string,
      err: unknown,
      payloadUsed: PreparedMediaPayload,
      fallbackModel: string,
      transportOverride?: 'inline' | 'files_api'
    ) => {
      if (err instanceof StudioApiError) {
        if (err.modelAttempted) {
          modelsTriedForEmpty.add(err.modelAttempted);
        }
        if (Array.isArray(err.attempts) && err.attempts.length > 0) {
          for (const a of err.attempts) {
            if (a.model && a.model !== 'unknown') {
              modelsTriedForEmpty.add(a.model);
            }
            diagnosticAttempts.push({
              ...a,
              step: a.step || stepLabel,
              httpStatus: a.httpStatus ?? err.status,
              candidatesCount: a.candidatesCount ?? err.candidatesCount ?? null,
              rawErrorMessage: a.rawErrorMessage || err.rawErrorMessage || a.rawApiError || err.message,
              rawModelTextSnippet: a.rawModelTextSnippet || err.rawModelTextSnippet,
            });
          }
          return;
        }
        let parsedRawText: string | undefined = err.rawModelTextSnippet;
        let parsedRawApiError: string | undefined = err.rawErrorMessage;
        let parsedApiFinish: string | null = err.apiFinishReason ?? null;
        let parsedBlock: string | null = err.blockReason ?? null;
        let parsedCandidatesCount: number | null = err.candidatesCount ?? null;
        if (err.rawError) {
          try {
            const parsed = JSON.parse(err.rawError) as Record<string, unknown>;
            if (typeof parsed.rawModelTextSnippet === 'string' && parsed.rawModelTextSnippet.trim()) {
              parsedRawText = parsed.rawModelTextSnippet;
            } else if (typeof parsed.rawModelText === 'string') {
              parsedRawText = parsed.rawModelText;
            }
            if (typeof parsed.rawErrorMessage === 'string' && parsed.rawErrorMessage.trim()) {
              parsedRawApiError = parsed.rawErrorMessage;
            } else if (typeof parsed.rawApiError === 'string' && parsed.rawApiError.trim()) {
              parsedRawApiError = parsed.rawApiError;
            } else if (typeof parsed.sdkError === 'string' && parsed.sdkError.trim()) {
              parsedRawApiError = parsed.sdkError;
            }
            if (!parsedApiFinish && typeof parsed.finishReason === 'string') {
              parsedApiFinish = parsed.finishReason;
            } else if (!parsedApiFinish && typeof parsed.apiFinishReason === 'string') {
              parsedApiFinish = parsed.apiFinishReason;
            }
            if (!parsedBlock && typeof parsed.blockReason === 'string') {
              parsedBlock = parsed.blockReason;
            }
            if (parsedCandidatesCount === null && typeof parsed.candidatesCount === 'number') {
              parsedCandidatesCount = parsed.candidatesCount;
            }
          } catch {
            if (!parsedRawApiError) parsedRawApiError = err.rawError;
          }
        }
        if (!parsedRawApiError) {
          parsedRawApiError = err.detail || err.message;
        }
        diagnosticAttempts.push({
          step: stepLabel,
          model: err.modelAttempted || fallbackModel,
          httpStatus: err.status,
          transport: transportOverride ?? payloadUsed.transport,
          mimeType: payloadUsed.mimeType,
          usedAudioExtraction: payloadUsed.extractedAudio,
          fileSizeMB: payloadUsed.originalSizeBytes / (1024 * 1024),
          base64Chars:
            (transportOverride ?? payloadUsed.transport) === 'inline' &&
            payloadUsed.transport === 'inline'
              ? payloadUsed.base64.length
              : undefined,
          finishReason: parsedApiFinish,
          apiFinishReason: parsedApiFinish,
          blockReason: parsedBlock,
          candidatesCount: parsedCandidatesCount,
          parsedSegmentCount: 0,
          rawModelText: parsedRawText,
          rawModelTextSnippet: parsedRawText ? parsedRawText.slice(0, 300) : undefined,
          rawErrorMessage: parsedRawApiError,
          rawApiError: parsedRawApiError,
          error: parsedRawText ? undefined : err.message,
        });
        return;
      }

      const errMsg = err instanceof Error ? err.message : String(err);
      diagnosticAttempts.push({
        step: stepLabel,
        model: fallbackModel,
        httpStatus: null,
        transport: transportOverride ?? payloadUsed.transport,
        mimeType: payloadUsed.mimeType,
        usedAudioExtraction: payloadUsed.extractedAudio,
        finishReason: null,
        apiFinishReason: null,
        candidatesCount: null,
        parsedSegmentCount: 0,
        rawErrorMessage: errMsg,
        rawApiError: errMsg,
        error: errMsg,
      });
    };

    try {
      // Progress Step 1/3: Prepare file (<=10MB sent directly; >10MB extracts verified non-silent Mono 16kHz WAV)
      setMediaStepIndex(1);
      setMediaStepLabel('1/3: Đang chuẩn bị dữ liệu video/âm thanh...');
      setProgress({
        stage: 'translating',
        message: '1/3: Đang chuẩn bị dữ liệu video/âm thanh...',
        currentStep: 1,
        totalSteps: 3,
      });

      const isAdminUser = currentUserRef.current?.role === 'admin';
      const prepStartedAt = performance.now();
      let prepared = await getOrPrepareMediaPayload(targetFile, {
        skipFullInlineEncodingForLongMedia: true,
      });
      if (signal.aborted) return { ok: false };
      activePayloadUsed = prepared;

      // ALWAYS resolve accurate mediaDurationSec for ALL accounts (Free, Pro, Admin, BYOK)
      // before calling Gemini so the prompt always has an exact absolute duration anchor.
      let detectedSec = prepared.durationSec ?? (fileOverride ? null : mediaDurationSec);
      if (!detectedSec || !Number.isFinite(detectedSec) || detectedSec <= 0) {
        detectedSec = await probeMediaFileDurationSec(targetFile);
        if (signal.aborted) return { ok: false };
      }
      if (detectedSec && Number.isFinite(detectedSec) && detectedSec > 0) {
        setMediaDurationSec(detectedSec);
      }

      const isLongVideoForFramePrep =
        Boolean(detectedSec && detectedSec > LONG_MEDIA_CHUNK_THRESHOLD_SEC);
      let visualKeyframes: VisualKeyframe[] = [];
      if (!isLongVideoForFramePrep && isVideoMedia(targetFile.name, targetFile.type)) {
        visualKeyframes = await getOrExtractVisualKeyframes(targetFile);
        if (signal.aborted) return { ok: false };
      }

      addDiagnosticLog({
        level: 'info',
        category: 'media',
        message: `Bước 1/3 tách audio xong (${prepared.extractedAudio ? 'WAV 16kHz Mono' : prepared.mimeType} · ${(prepared.originalSizeBytes / (1024 * 1024)).toFixed(2)} MB${visualKeyframes.length > 0 ? ` · ${visualKeyframes.length} khung hình` : isLongVideoForFramePrep ? ' · tách khung hình theo đoạn' : ''})`,
        durationMs: Math.max(0, performance.now() - prepStartedAt),
      });

      if (detectedSec && detectedSec > 0 && currentUserRef.current) {
        const durCheck = checkVideoDurationAllowance(
          detectedSec,
          evaluateCommercialAccess(currentUserRef.current)
        );
        if (!durCheck.allowed) {
          const msg =
            durCheck.reason ||
            'Gói dịch vụ đã hết hạn. Vui lòng gia hạn gói để tiếp tục xử lý video.';
          mediaErrorRef.current = msg;
          setMediaError(msg);
          setProgress({
            stage: 'idle',
            message: msg,
          });
          pushToast('warning', 'Không thể xử lý video', msg, {
            label: 'Gia hạn ngay',
            onClick: () => setIsLicenseModalOpen(true),
          });
          return { ok: false, errorMessage: msg };
        }
      }

      // Step 1 Persistent IndexedDB Cache Check (SHA-256 of extracted audio/media bytes + context + mode + quality)
      const activeTranslationQuality: TranslationQualityMode = translationQualityRef.current;
      const selectEffectiveVisualKeyframes = (frames: VisualKeyframe[]): VisualKeyframe[] =>
        activeTranslationQuality === 'fast' || forcedSpeakerMode === 'single'
          ? frames.length >= 2
            ? frames.slice(1, 2)
            : frames.slice(0, 1)
          : frames;
      let effectiveVisualKeyframes = selectEffectiveVisualKeyframes(visualKeyframes);
      let analysisCacheKey = '';
      let analysisCacheHit = false;
      let analysisApiCallsUsed = 0;

      try {
        const bytesForHash: Uint8Array | Blob =
          prepared.transport === 'inline'
            ? prepared.base64
              ? new Uint8Array(base64ToArrayBuffer(prepared.base64))
              : prepared.monoSamples
                ? new Uint8Array(
                    prepared.monoSamples.buffer,
                    prepared.monoSamples.byteOffset,
                    prepared.monoSamples.byteLength
                  )
                : new Uint8Array(0)
            : prepared.blob;
        const activeGlossaryEntries = glossaryRef.current
          .filter((g) => g.enabled)
          .map((g) => ({
            source: g.source.trim(),
            target: g.target.trim(),
          }))
          .filter((g) => g.source.length > 0 && g.target.length > 0)
          .sort(
            (a, b) =>
              a.source.toLowerCase().localeCompare(b.source.toLowerCase()) ||
              a.target.localeCompare(b.target)
          );
        const glossaryFingerprint =
          activeGlossaryEntries.length > 0
            ? activeGlossaryEntries.map((g) => `${g.source}=>${g.target}`).join('|')
            : undefined;
        analysisCacheKey = await buildAnalysisCacheKey(bytesForHash, {
          context: selectedContext,
          forcedSpeakerMode: forcedSpeakerMode || 'auto',
          glossaryFingerprint,
          translationQuality: activeTranslationQuality,
        });
      } catch {
        analysisCacheKey = '';
      }
      if (signal.aborted) return { ok: false };

      let result: MediaAnalysisApiResponse | null = null;
      let built: ReturnType<typeof buildCastAndLinesFromMediaAnalysis> | null = null;
      let effectiveFinalForcedMode: 'single' | 'duo' | undefined = forcedSpeakerMode;
      let rescueWavPayload: PreparedMediaPayload | null = prepared.extractedAudio
        ? prepared
        : null;

      if (analysisCacheKey) {
        const cachedAnalysis = await getCachedAnalysisFromDb(analysisCacheKey);
        if (signal.aborted) return { ok: false };
        if (cachedAnalysis) {
          const builtFromCache = buildCastAndLinesFromMediaAnalysis(cachedAnalysis, {
            forcedSpeakerMode,
          });
          if (builtFromCache.lines.length > 0) {
            result = cachedAnalysis;
            built = builtFromCache;
            analysisCacheHit = true;
            analysisApiCallsUsed = 0;
            recordApiQuotaEvent({ provider: 'cacheHit', outcome: 'ok' });
            addDiagnosticLog({
              level: 'success',
              category: 'media',
              message: `Trúng Cache IndexedDB Bước 1 (${builtFromCache.lines.length} câu thoại · 0ms · 0 lượt API)`,
              durationMs: 0,
            });
          }
        }
      }

      const resolvedDurationForStrategy = detectedSec ?? prepared.durationSec ?? 0;

      const buildLockedSpeakerContextHint = (
        sliceRes: MediaAnalysisApiResponse,
        lockedSingleMode = false
      ): string => {
        const parts: string[] = [];
        const chars = Array.isArray(sliceRes.characters) ? sliceRes.characters : [];
        const isSingleSlice = lockedSingleMode;

        if (isSingleSlice) {
          const primary = chars[0];
          const genderCode = normalizeGenderCode(primary?.gender);
          const genderLabel = genderCode === 'male' ? 'Nam' : genderCode === 'female' ? 'Nữ' : 'không đổi';
          const politeSuffix = genderCode === 'male' ? 'បាទ' : 'ចាស៎';
          const bits = [
            `spk_1: ${primary?.name?.trim() || 'Người nói chính'}`,
            genderCode,
            primary?.ageGroup?.trim(),
            primary?.ageRange?.trim(),
            primary?.socialRole?.trim(),
            primary?.toneStyle?.trim(),
            primary?.voiceId?.trim() || primary?.voiceName?.trim(),
            `đuôi ${politeSuffix}`,
          ].filter(Boolean);
          parts.push(`KHÓA HỒ SƠ 1 NGƯỜI NÓI TỪ ĐOẠN 1: [${bits.join(' | ')}]`);
          if (sliceRes.contextSummary?.trim()) {
            parts.push(`Bối cảnh: ${sliceRes.contextSummary.trim()}`);
          }
          parts.push(
            `Video này CHỈ CÓ 1 NGƯỜI NÓI DUY NHẤT (spk_1, giới tính ${genderLabel}). BẮT BUỘC giữ detectedMode="single", speakerCount=1 và gán 100% câu thoại cho spk_1; TUYỆT ĐỐI KHÔNG tự tạo nhân vật thứ 2.`
          );
          return parts.join(' | ').replace(/\s+/g, ' ').trim().slice(0, 780);
        }

        if (chars.length > 0) {
          const castText = chars
            .slice(0, 4)
            .map((ch, i) => {
              const idTag = ch.id?.trim() || `spk_${i + 1}`;
              const genderCode = normalizeGenderCode(ch.gender);
              const politeSuffix = genderCode === 'male' ? 'បាទ' : 'ចាស៎';
              const bits = [
                `${idTag}: ${ch.name?.trim() || `Nhân vật ${i + 1}`}`,
                genderCode,
                ch.ageGroup?.trim(),
                ch.ageRange?.trim(),
                ch.socialRole?.trim(),
                ch.toneStyle?.trim(),
                ch.voiceId?.trim() || ch.voiceName?.trim(),
                `đuôi ${politeSuffix}`,
              ].filter(Boolean);
              return `[${bits.join(' | ')}]`;
            })
            .filter(Boolean)
            .join('; ');
          if (castText) parts.push(`HỒ SƠ NHÂN VẬT TỪ ĐOẠN 1: ${castText}`);
        }
        if (sliceRes.relationship?.trim()) {
          parts.push(`Mối quan hệ & xưng hô: ${sliceRes.relationship.trim()}`);
        }
        if (sliceRes.contextSummary?.trim()) {
          parts.push(`Bối cảnh: ${sliceRes.contextSummary.trim()}`);
        }
        parts.push(
          "Giữ nhất quán ID (spk_1..spk_4), giới tính & tông giọng cho nhân vật cũ từ Đoạn 1; NHƯNG nếu đoạn tiếp theo xuất hiện nhân vật mới khác giới tính hoặc khác rõ độ tuổi/vai vế đang nói trực tiếp (tối đa 4 nhân vật spk_1..spk_4), BẮT BUỘC khai báo thêm nhân vật mới (gender + ageGroup + socialRole + voiceId không trùng) thay vì ép gán vào giọng cũ."
        );
        return parts.join(' | ').replace(/\s+/g, ' ').trim().slice(0, 920);
      };

      const runProTwoTierInlineAnalysis = async (params: {
        mediaBase64: string;
        mimeType: string;
        speakerContextHint?: string;
        mediaDurationSec?: number;
        forcedSpeakerModeOverride?: 'single' | 'duo';
        visualKeyframes?: VisualKeyframe[];
        loadBalance?: 'round_robin';
        workerSignal?: AbortSignal;
        timeoutMs?: number;
      }): Promise<MediaAnalysisApiResponse> => {
        const activeSig = params.workerSignal ?? signal;
        analysisApiCallsUsed += 1;
        const transcript = await transcribeMediaAudioInline({
          mediaBase64: params.mediaBase64,
          mimeType: params.mimeType,
          analysisModel: 'auto',
          forcedSpeakerMode: params.forcedSpeakerModeOverride ?? forcedSpeakerMode,
          speakerContextHint: params.speakerContextHint,
          mediaDurationSec: params.mediaDurationSec,
          visualKeyframes: params.visualKeyframes,
          loadBalance: params.loadBalance,
          signal: activeSig,
          timeoutMs: params.timeoutMs,
        });
        if (activeSig.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }
        analysisApiCallsUsed += 1;
        return translateTranscriptToKhmer({
          transcript,
          context: selectedContext,
          analysisModel: 'auto',
          speakerContextHint: params.speakerContextHint,
          glossary: glossaryRef.current,
          loadBalance: params.loadBalance,
          signal: activeSig,
        });
      };

      // Progress Step 2/3 (Fastest 0-cost BYOK Hybrid Path):
      // Prioritize Groq Whisper BYOK (Step 1A) -> Gemini Step 1B (1-4 character inference + keyframes + Khmer translation)
      // whenever user has saved a personal Groq API key.
      // Step 1A and Step 1B have strictly separated try/catch blocks so terminal Gemini 1B errors NEVER fall back into heavy Gemini Audio retries.
      if (!built) {
        const personalGroqKeys = getOrderedGroqApiKeys(apiKeyStateRef.current).filter(
          (k) => k.length >= 20
        );
        const personalGroqKey = personalGroqKeys[0] || '';
        const hasAudioSourceForGroq =
          Boolean(prepared.monoSamples && prepared.sampleRate) ||
          (prepared.transport === 'inline' && Boolean(prepared.base64)) ||
          (prepared.transport === 'files_api' && Boolean(prepared.blob));

        if (personalGroqKeys.length > 0 && hasAudioSourceForGroq) {
          if (signal.aborted) return { ok: false };
          const groqTotalStartedAt = performance.now();
          let groqSttMs = 0;
          let groqLines: Array<{ s: string; e: string; text: string }> = [];
          let groqDetectedLang = 'unknown';
          let groqModelUsed = 'whisper-large-v3-turbo';
          let fetchedGroqKeyframes: VisualKeyframe[] = visualKeyframes;

          // --- STEP 1A: Groq Whisper STT (falls back silently to Gemini Audio on any Groq failure) ---
          try {
            setMediaStepIndex(2);
            setMediaStepLabel('2/3: Đang bóc băng siêu tốc bằng Groq Whisper...');
            setProgress({
              stage: 'translating',
              message: '2/3: Đang bóc băng siêu tốc bằng Groq Whisper...',
              currentStep: 2,
              totalSteps: 3,
            });

            const downsampleMonoLinear = (
              input: Float32Array,
              fromRate: number,
              toRate: number
            ): Float32Array => {
              if (toRate >= fromRate || input.length === 0) return input;
              const ratio = fromRate / toRate;
              const outLen = Math.max(1, Math.floor(input.length / ratio));
              const out = new Float32Array(outLen);
              for (let i = 0; i < outLen; i++) {
                const srcPos = i * ratio;
                const idx = Math.floor(srcPos);
                const frac = srcPos - idx;
                const a = input[idx] ?? 0;
                const b = input[Math.min(idx + 1, input.length - 1)] ?? a;
                out[i] = a + (b - a) * frac;
              }
              return out;
            };

            const buildGroqAudioBlob = async (): Promise<{ blob: Blob; fileName: string } | null> => {
              if (prepared.monoSamples && prepared.sampleRate) {
                let targetRate = prepared.sampleRate;
                let samplesToEncode = prepared.monoSamples;
                const estBytesAtCurrent = samplesToEncode.length * 2 + 44;
                if (estBytesAtCurrent > GROQ_MAX_AUDIO_BYTES) {
                  for (const candidateRate of [12000, 8000]) {
                    if (candidateRate < targetRate) {
                      const downsampled = downsampleMonoLinear(
                        prepared.monoSamples,
                        prepared.sampleRate,
                        candidateRate
                      );
                      if (downsampled.length * 2 + 44 <= GROQ_MAX_AUDIO_BYTES) {
                        samplesToEncode = downsampled;
                        targetRate = candidateRate;
                        break;
                      }
                    }
                  }
                }
                if (samplesToEncode.length * 2 + 44 > GROQ_MAX_AUDIO_BYTES) {
                  return null;
                }
                const wavAb = await encodeWav16BitPcmAsync([samplesToEncode], targetRate);
                return {
                  blob: new Blob([wavAb], { type: 'audio/wav' }),
                  fileName: 'audio_mono.wav',
                };
              }
              if (prepared.transport === 'inline' && prepared.base64) {
                const ab = base64ToArrayBuffer(prepared.base64);
                if (ab.byteLength === 0 || ab.byteLength > GROQ_MAX_AUDIO_BYTES) return null;
                return {
                  blob: new Blob([ab], { type: prepared.mimeType || 'audio/wav' }),
                  fileName: 'audio_inline.wav',
                };
              }
              if (
                prepared.transport === 'files_api' &&
                prepared.blob &&
                prepared.blob.size > 0 &&
                prepared.blob.size <= GROQ_MAX_AUDIO_BYTES
              ) {
                return {
                  blob: prepared.blob,
                  fileName: targetFile.name || 'media_audio.mp4',
                };
              }
              return null;
            };

            const needGroqKeyframes =
              isVideoMedia(targetFile.name, targetFile.type) && visualKeyframes.length === 0;
            const [groqAudioAsset, nextGroqKeyframes] = await Promise.all([
              buildGroqAudioBlob(),
              needGroqKeyframes
                ? getOrExtractVisualKeyframes(targetFile).catch(() => [] as VisualKeyframe[])
                : Promise.resolve(visualKeyframes),
            ]);
            if (signal.aborted) return { ok: false };

            fetchedGroqKeyframes = nextGroqKeyframes;
            if (fetchedGroqKeyframes.length > 0 && visualKeyframes.length === 0) {
              visualKeyframes = fetchedGroqKeyframes;
              effectiveVisualKeyframes = selectEffectiveVisualKeyframes(visualKeyframes);
            }

            if (groqAudioAsset) {
              const groqSttStartedAt = performance.now();
              const groqRes = await transcribeAudioWithGroqKeyPool({
                apiKeys: personalGroqKeys,
                audioBlob: groqAudioAsset.blob,
                fileName: groqAudioAsset.fileName,
                signal,
              });
              if (signal.aborted) return { ok: false };
              groqSttMs = Math.max(0, performance.now() - groqSttStartedAt);
              groqDetectedLang = groqRes.language || 'unknown';
              groqModelUsed = groqRes.modelUsed;
              groqLines = buildGroqTranscriptForGeminiStep1B(groqRes);
              if (groqLines.length === 0) {
                addDiagnosticLog({
                  level: 'warn',
                  category: 'media',
                  message:
                    'Groq Whisper không nhận diện được câu thoại nào — tự động chuyển về luồng Gemini chuẩn.',
                });
              }
            } else {
              addDiagnosticLog({
                level: 'warn',
                category: 'media',
                message:
                  'Âm thanh vượt giới hạn 24 MB của Groq Whisper — tự động chuyển mượt sang luồng Gemini chuẩn.',
              });
            }
          } catch (groqErr) {
            if (signal.aborted || isAbortError(groqErr)) {
              return { ok: false };
            }
            const safeErrMsg = scrubGroqErrorText(
              groqErr instanceof Error ? groqErr.message : String(groqErr ?? 'Lỗi không xác định'),
              personalGroqKey
            );
            addDiagnosticLog({
              level: 'warn',
              category: 'media',
              message:
                'Groq Whisper tạm gián đoạn — tự động chuyển mượt về luồng phân tích Gemini chuẩn.',
              detail: safeErrMsg,
              durationMs: Math.max(0, performance.now() - groqTotalStartedAt),
            });
            groqLines = [];
          }

          // --- STEP 1B: Gemini Character Inference + Colloquial Khmer Translation ---
          // Terminal Gemini errors (rate limit, exhaustedPool, invalidKey, timeout, policy) MUST propagate directly
          // without falling back into heavy Gemini Audio retries.
          if (groqLines.length >= 1) {
            try {
              setMediaStepLabel(
                `2/3: Đã khóa mốc giờ (${groqLines.length} câu) — AI đang phân vai & dịch khẩu ngữ Khmer...`
              );
              setProgress({
                stage: 'translating',
                message: `2/3: Đã khóa mốc giờ (${groqLines.length} câu) — AI đang phân vai & dịch khẩu ngữ Khmer...`,
                currentStep: 2,
                totalSteps: 3,
              });

              const groqTranscriptPayload: TranscribedMediaStageResult = {
                detectedMode: forcedSpeakerMode ?? 'single',
                speakerCount: 1,
                speakersSummary: '',
                detectedLanguage: groqDetectedLang,
                title: targetFile.name.replace(/\.[^.]+$/, '') || 'Kịch bản lồng tiếng',
                contextSummary: '',
                relationship: '',
                characters: [],
                segments: groqLines.map((row) => ({
                  s: row.s,
                  e: row.e,
                  p: 'spk_1',
                  v: row.text,
                })),
                modelUsed: groqModelUsed,
              };

              analysisApiCallsUsed += 1;
              const step1BStartedAt = performance.now();
              const groqTranslated = await translateTranscriptToKhmer({
                transcript: groqTranscriptPayload,
                context: selectedContext,
                analysisModel: 'auto',
                inferCharactersFromTranscript: true,
                forcedSpeakerMode,
                visualKeyframes:
                  fetchedGroqKeyframes.length > 0 ? fetchedGroqKeyframes.slice(0, 3) : undefined,
                glossary: glossaryRef.current,
                loadBalance:
                  !resolvedDurationForStrategy ||
                  resolvedDurationForStrategy <= LONG_MEDIA_CHUNK_THRESHOLD_SEC
                    ? 'round_robin'
                    : undefined,
                signal,
              });
              if (signal.aborted) return { ok: false };
              const step1BMs = Math.max(0, performance.now() - step1BStartedAt);

              const builtFromGroq = buildCastAndLinesFromMediaAnalysis(groqTranslated, {
                forcedSpeakerMode,
              });
              if (builtFromGroq.lines.length > 0) {
                result = groqTranslated;
                built = builtFromGroq;
                addDiagnosticLog({
                  level: 'success',
                  category: 'media',
                  message: `Hybrid Groq Whisper → Gemini Step 1B thành công (${builtFromGroq.lines.length} câu · ${builtFromGroq.characters.length} vai · Groq ${(groqSttMs / 1000).toFixed(1)}s + Dịch ${(step1BMs / 1000).toFixed(1)}s)`,
                  durationMs: Math.max(0, performance.now() - groqTotalStartedAt),
                });
              } else {
                addDiagnosticLog({
                  level: 'warn',
                  category: 'media',
                  message:
                    'Groq Whisper → Gemini Step 1B trả về 0 câu hợp lệ — tự động chuyển về luồng Gemini chuẩn.',
                });
              }
            } catch (step1BErr) {
              if (signal.aborted || isAbortError(step1BErr)) {
                return { ok: false };
              }
              const errRec =
                step1BErr && typeof step1BErr === 'object'
                  ? (step1BErr as {
                      status?: number;
                      isRateLimit?: boolean;
                      exhaustedPool?: boolean;
                      isInvalidKey?: boolean;
                      isTimeout?: boolean;
                      isEmptyModelResponse?: boolean;
                    })
                  : null;
              const isTerminalGeminiError =
                isZeroConfigTerminalError(step1BErr) ||
                Boolean(
                  errRec?.isRateLimit ||
                    errRec?.exhaustedPool ||
                    errRec?.isInvalidKey ||
                    errRec?.isTimeout
                );
              const isEmptyStep1BResponse =
                !isTerminalGeminiError &&
                (errRec?.status === 502 || errRec?.isEmptyModelResponse === true);

              if (!isEmptyStep1BResponse) {
                throw step1BErr;
              }

              addDiagnosticLog({
                level: 'warn',
                category: 'media',
                message:
                  'Gemini Step 1B trả về JSON rỗng (502) — tự động chuyển về luồng phân tích Gemini chuẩn.',
                detail: step1BErr instanceof Error ? step1BErr.message : String(step1BErr ?? ''),
                durationMs: Math.max(0, performance.now() - groqTotalStartedAt),
              });
            }
          }
        }
      }

      // Progress Step 2/3: Long-video Chunk-0 Character Lock + Parallel Remaining Chunks (>40s)
      // OR forced 12kHz WAV inline chunking in 0-BYOK Trial mode (Vercel serverless has no /api/analyze-media/upload)
      const isSystemTrialPoolForMedia = apiKeyStateRef.current.keys.length === 0;
      const forceTrialInlineChunking =
        isSystemTrialPoolForMedia && prepared.transport === 'files_api';

      if (!built) {
        if (signal.aborted) return { ok: false };
        setMediaStepIndex(2);
        const isLongChunkable =
          (resolvedDurationForStrategy > LONG_MEDIA_CHUNK_THRESHOLD_SEC ||
            forceTrialInlineChunking) &&
          Boolean(prepared.monoSamples && prepared.sampleRate);

        if (isLongChunkable && prepared.monoSamples && prepared.sampleRate) {
          const chunks: AudioChunkSlice[] = await splitMonoSamplesIntoWavChunksAsync(
            prepared.monoSamples,
            prepared.sampleRate
          );
          // If 0-BYOK Trial mode had a files_api payload (>2.6MB) that fits inside 1 compact 12kHz WAV chunk (~500KB),
          // replace `prepared` with that inline 12kHz WAV so Attempt 1/Rescues NEVER call /api/analyze-media/upload (404 on Vercel).
          if (forceTrialInlineChunking && chunks.length === 1) {
            const compactBase64 = await blobToBase64(chunks[0].wavBlob);
            prepared = {
              transport: 'inline',
              base64: compactBase64,
              mimeType: chunks[0].mimeType,
              extractedAudio: true,
              originalSizeBytes: prepared.originalSizeBytes,
              payloadSizeBytes: chunks[0].wavBlob.size,
              durationSec: prepared.durationSec ?? chunks[0].durationSeconds,
              monoSamples: prepared.monoSamples,
              sampleRate: prepared.sampleRate,
            };
            activePayloadUsed = prepared;
          }
          if (chunks.length >= 2) {
            const isSystemTrialPool = isSystemTrialPoolForMedia;
            const livePool = summarizePoolHealth(apiKeyStateRef.current, Date.now());
            const effectiveChunkReady = isSystemTrialPool
              ? Math.max(1, zeroConfigStatusRef.current?.poolKeyCount ?? livePool.ready)
              : livePool.ready;
            const chunkConcurrency = 1; // conservatively pace one request until actual project quota is configured
            const chunkStaggerMs = Math.max(2000, computeTrialAwareLaunchStaggerMs(effectiveChunkReady, isSystemTrialPool));

            setMediaStepLabel(
              isAdminUser
                ? `2/3: Video dài (${Math.round(resolvedDurationForStrategy)}s${activeTranslationQuality === 'pro' ? ' · Khẩu ngữ Pro' : ''}) -> Khóa hồ sơ nhân vật đoạn 1/${chunks.length}, sau đó chạy song song ${chunks.length - 1} đoạn (${chunkConcurrency} luồng)...`
                : `2/3: Đang nhận diện nhân vật & dịch phần 1/${chunks.length} của video...`
            );
            setProgress({
              stage: 'translating',
              message: isAdminUser
                ? `2/3: Đang phân tích & khóa nhân vật đoạn 1/${chunks.length}...`
                : `2/3: Đang nhận diện nhân vật & dịch phần 1/${chunks.length}...`,
              currentStep: 2,
              totalSteps: 3,
            });

            sawRateLimitInRenderRef.current = false;

            try {
              const isVideoFile = isVideoMedia(targetFile.name, targetFile.type);
              const chunk0 = chunks[0];
              const remainingChunks = chunks.slice(1);
              const chunk0MidTime = chunk0.offsetSeconds + chunk0.durationSeconds * 0.5;
              const remainingMidTimes = remainingChunks.map(
                (c) => c.offsetSeconds + c.durationSeconds * 0.5
              );

              // Phase A Prep: Extract ONLY Chunk 0's mid-frame + base64 first so Chunk 0 launches immediately
              const chunk0StartedAt = performance.now();
              const [chunk0FrameArr, chunk0Base64] = await Promise.all([
                isVideoFile
                  ? extractVideoFramesAtTimesBase64(targetFile, [chunk0MidTime])
                  : Promise.resolve<[VisualKeyframe | null]>([null]),
                blobToBase64(chunk0.wavBlob),
              ]);
              if (signal.aborted) return { ok: false };

              // Launch Phase B mid-frame extraction (Chunks 2..N) in parallel with Chunk 0's Gemini request
              // so Phase B video-seek latency is 100% hidden behind Chunk 0's network round-trip.
              const phaseBFramesPromise: Promise<Array<VisualKeyframe | null>> =
                isVideoFile && remainingMidTimes.length > 0
                  ? extractVideoFramesAtTimesBase64(targetFile, remainingMidTimes).catch(() =>
                      remainingMidTimes.map(() => null)
                    )
                  : Promise.resolve(remainingMidTimes.map(() => null));

              const chunk0VisualFrames = chunk0FrameArr[0]
                ? [chunk0FrameArr[0]]
                : effectiveVisualKeyframes;
              let chunk0UsedVisualFrames = chunk0VisualFrames.length > 0;
              const chunk0RequestPromise = (async (): Promise<MediaAnalysisApiResponse> => {
                if (activeTranslationQuality === 'pro') {
                  try {
                    return await runProTwoTierInlineAnalysis({
                      mediaBase64: chunk0Base64,
                      mimeType: chunk0.mimeType,
                      mediaDurationSec: chunk0.durationSeconds,
                      visualKeyframes:
                        chunk0VisualFrames.length > 0 ? chunk0VisualFrames : undefined,
                      loadBalance: 'round_robin',
                      workerSignal: signal,
                      timeoutMs: TIMEOUT_MEDIA_CHUNK_MS,
                    });
                  } catch (chunk0ProErr) {
                    if (
                      !signal.aborted &&
                      !isAbortError(chunk0ProErr) &&
                      chunk0ProErr instanceof StudioApiError &&
                      chunk0ProErr.isTransientOverload &&
                      chunk0VisualFrames.length > 0
                    ) {
                      chunk0UsedVisualFrames = false;
                      addDiagnosticLog({
                        level: 'warn',
                        category: 'media',
                        message: `Đoạn 1/${chunks.length} (Pro) gặp quá tải 503 khi kèm ${chunk0VisualFrames.length} khung hình → tự động gỡ ảnh để cứu hộ thuần âm thanh`,
                        detail: chunk0ProErr.rawError || chunk0ProErr.message,
                      });
                      return await runProTwoTierInlineAnalysis({
                        mediaBase64: chunk0Base64,
                        mimeType: chunk0.mimeType,
                        mediaDurationSec: chunk0.durationSeconds,
                        visualKeyframes: undefined,
                        loadBalance: 'round_robin',
                        workerSignal: signal,
                        timeoutMs: TIMEOUT_MEDIA_CHUNK_MS,
                      });
                    }
                    throw chunk0ProErr;
                  }
                }

                analysisApiCallsUsed += 1;
                try {
                  return await analyzeMediaInline({
                    mediaBase64: chunk0Base64,
                    mimeType: chunk0.mimeType,
                    context: selectedContext,
                    analysisModel: 'auto',
                    forcedSpeakerMode,
                    usedAudioExtraction: true,
                    responseFormat: 'json_markdown',
                    purpose: 'analyze_short_combined',
                    visualKeyframes:
                      chunk0VisualFrames.length > 0 ? chunk0VisualFrames : undefined,
                    mediaDurationSec: chunk0.durationSeconds,
                    glossary: glossaryRef.current,
                    loadBalance: 'round_robin',
                    signal,
                    timeoutMs: TIMEOUT_MEDIA_CHUNK_MS,
                  });
                } catch (chunk0Err) {
                  if (
                    !signal.aborted &&
                    !isAbortError(chunk0Err) &&
                    chunk0Err instanceof StudioApiError &&
                    chunk0Err.isTransientOverload &&
                    chunk0VisualFrames.length > 0
                  ) {
                    chunk0UsedVisualFrames = false;
                    addDiagnosticLog({
                      level: 'warn',
                      category: 'media',
                      message: `Đoạn 1/${chunks.length} gặp quá tải 503 khi kèm ${chunk0VisualFrames.length} khung hình → tự động gỡ ảnh để cứu hộ thuần âm thanh`,
                      detail: chunk0Err.rawError || chunk0Err.message,
                    });
                    setMediaStepLabel(
                      isAdminUser
                        ? `2/3: Đoạn 1/${chunks.length} gặp 503 -> Tự gỡ ${chunk0VisualFrames.length} khung hình, đang cứu hộ thuần âm thanh...`
                        : `2/3: Đang tối ưu tốc độ nhận diện phần 1/${chunks.length}...`
                    );
                    setProgress({
                      stage: 'translating',
                      message: isAdminUser
                        ? `2/3: Cứu hộ 503 đoạn 1/${chunks.length} ở chế độ thuần âm thanh (không kèm khung hình)...`
                        : `2/3: Đang tối ưu tốc độ nhận diện phần 1/${chunks.length}...`,
                      currentStep: 2,
                      totalSteps: 3,
                    });
                    analysisApiCallsUsed += 1;
                    return await analyzeMediaInline({
                      mediaBase64: chunk0Base64,
                      mimeType: chunk0.mimeType,
                      context: selectedContext,
                      analysisModel: 'auto',
                      forcedSpeakerMode,
                      usedAudioExtraction: true,
                      responseFormat: 'json_markdown',
                      purpose: 'analyze_short_combined',
                      visualKeyframes: undefined,
                      mediaDurationSec: chunk0.durationSeconds,
                      glossary: glossaryRef.current,
                      loadBalance: 'round_robin',
                      signal,
                      timeoutMs: TIMEOUT_MEDIA_CHUNK_MS,
                    });
                  }
                  throw chunk0Err;
                }
              })();

              const [chunk0Res, remainingFrames] = await Promise.all([
                chunk0RequestPromise,
                phaseBFramesPromise,
              ]);
              if (signal.aborted) return { ok: false };

              // Only lock Phase B when user explicitly locked speaker mode at Step 1; leave undefined in Auto mode
              // so female/male speakers appearing in later chunks of long skits are never forced into Chunk 0's single voice.
              const effectivePhaseBForcedMode: 'single' | 'duo' | undefined = forcedSpeakerMode;

              const firstChunkContextHint = buildLockedSpeakerContextHint(
                chunk0Res,
                effectivePhaseBForcedMode === 'single'
              );
              addDiagnosticLog({
                level: 'success',
                category: 'media',
                message: `Đoạn 1/${chunks.length} (Khóa nhân vật${activeTranslationQuality === 'pro' ? ' · Khẩu ngữ Pro 2 tầng' : ''}${chunk0UsedVisualFrames ? ` + ${chunk0VisualFrames.length} khung hình` : ' · thuần âm thanh'}) hoàn tất bằng ${chunk0Res.modelUsed || 'auto'}`,
                durationMs: Math.max(0, performance.now() - chunk0StartedAt),
              });

              const chunk0Outcome = {
                offsetSeconds: chunk0.offsetSeconds,
                durationSeconds: chunk0.durationSeconds,
                response: chunk0Res,
              };

              setMediaStepLabel(
                isAdminUser
                  ? `2/3: Đã khóa nhân vật đoạn 1/${chunks.length} -> Đang dịch song song ${chunks.length - 1} đoạn còn lại (${chunkConcurrency} luồng)...`
                  : `2/3: Đang dịch tiếp các phần còn lại (1/${chunks.length})...`
              );
              setProgress({
                stage: 'translating',
                message: isAdminUser
                  ? `2/3: Đã xong 1/${chunks.length} đoạn — đang dịch song song các đoạn còn lại (${chunkConcurrency} luồng)...`
                  : `2/3: Đã dịch 1/${chunks.length} phần của video...`,
                currentStep: 2,
                totalSteps: 3,
              });

              // Phase B: Run remaining Chunks 1..N in parallel with 1 mid-chunk keyframe each (+ 503 pure-audio rescue & local empty-chunk rescue)
              const hasChunkSpokenContent = (
                res: MediaAnalysisApiResponse | null | undefined
              ): boolean => {
                if (!res) return false;
                const segs = Array.isArray(res.segments) ? res.segments : [];
                const lines = Array.isArray(res.lines) ? res.lines : [];
                return segs.length > 0 || lines.length > 0;
              };

              const restOutcome = await runAdaptiveParallelPool(
                remainingChunks,
                async (slice, sliceIdx, workerSignal) => {
                  const sliceStartedAt = performance.now();
                  const sliceBase64 = await blobToBase64(slice.wavBlob);
                  const sliceFrame = remainingFrames[sliceIdx] ?? null;
                  const sliceVisualFrames = sliceFrame ? [sliceFrame] : undefined;
                  const buildEmptyChunkOutcome = (modelUsed?: string) => ({
                    offsetSeconds: slice.offsetSeconds,
                    durationSeconds: slice.durationSeconds,
                    response: {
                      detectedMode: 'single' as const,
                      speakerCount: 1,
                      characters: [],
                      segments: [],
                      lines: [],
                      ...(modelUsed ? { modelUsed } : {}),
                    },
                  });

                  const runLocalPlainTextSliceRescue = async (
                    reasonDetail: string
                  ): Promise<{
                    offsetSeconds: number;
                    durationSeconds: number;
                    response: MediaAnalysisApiResponse;
                  }> => {
                    addDiagnosticLog({
                      level: 'warn',
                      category: 'media',
                      message: `Đoạn ${slice.chunkIndex + 1}/${chunks.length} trả về rỗng/0 thoại → thử cứu hộ 1 lượt plain_text thuần âm thanh`,
                      detail: reasonDetail,
                    });
                    try {
                      analysisApiCallsUsed += 1;
                      const rescuedRes = await analyzeMediaInline({
                        mediaBase64: sliceBase64,
                        mimeType: slice.mimeType,
                        context: selectedContext,
                        analysisModel: 'auto',
                        forcedSpeakerMode: effectivePhaseBForcedMode,
                        usedAudioExtraction: true,
                        responseFormat: 'plain_text',
                        purpose: 'analyze_short_combined',
                        speakerContextHint: firstChunkContextHint || undefined,
                        visualKeyframes: undefined,
                        mediaDurationSec: slice.durationSeconds,
                        glossary: glossaryRef.current,
                        loadBalance: 'round_robin',
                        signal: workerSignal,
                        timeoutMs: TIMEOUT_MEDIA_CHUNK_MS,
                      });
                      if (!hasChunkSpokenContent(rescuedRes)) {
                        addDiagnosticLog({
                          level: 'warn',
                          category: 'media',
                          message: `Đoạn ${slice.chunkIndex + 1}/${chunks.length} không có lời thoại sau cứu hộ (nhạc nền/im lặng) → giữ đoạn rỗng để ghép trọn video`,
                        });
                        return buildEmptyChunkOutcome(rescuedRes.modelUsed);
                      }
                      addDiagnosticLog({
                        level: 'success',
                        category: 'media',
                        message: `Đoạn ${slice.chunkIndex + 1}/${chunks.length} cứu hộ plain_text thành công bằng ${rescuedRes.modelUsed || 'auto'}`,
                        durationMs: Math.max(0, performance.now() - sliceStartedAt),
                      });
                      return {
                        offsetSeconds: slice.offsetSeconds,
                        durationSeconds: slice.durationSeconds,
                        response: rescuedRes,
                      };
                    } catch (plainRescueErr) {
                      if (
                        workerSignal.aborted ||
                        signal.aborted ||
                        isAbortError(plainRescueErr) ||
                        !isRecoverableEmptyOrZeroError(plainRescueErr)
                      ) {
                        throw plainRescueErr;
                      }
                      addDiagnosticLog({
                        level: 'warn',
                        category: 'media',
                        message: `Đoạn ${slice.chunkIndex + 1}/${chunks.length} không có lời thoại (nhạc nền/im lặng) → bỏ qua đoạn rỗng để không làm hỏng các đoạn khác`,
                        detail:
                          plainRescueErr instanceof Error
                            ? plainRescueErr.message
                            : String(plainRescueErr),
                      });
                      return buildEmptyChunkOutcome();
                    }
                  };

                  let sliceRes: MediaAnalysisApiResponse;
                  try {
                    if (activeTranslationQuality === 'pro') {
                      try {
                        sliceRes = await runProTwoTierInlineAnalysis({
                          mediaBase64: sliceBase64,
                          mimeType: slice.mimeType,
                          speakerContextHint: firstChunkContextHint || undefined,
                          mediaDurationSec: slice.durationSeconds,
                          forcedSpeakerModeOverride: effectivePhaseBForcedMode,
                          visualKeyframes: sliceVisualFrames,
                          loadBalance: 'round_robin',
                          workerSignal,
                          timeoutMs: TIMEOUT_MEDIA_CHUNK_MS,
                        });
                      } catch (sliceProErr) {
                        if (
                          !workerSignal.aborted &&
                          !signal.aborted &&
                          !isAbortError(sliceProErr) &&
                          sliceProErr instanceof StudioApiError &&
                          sliceProErr.isTransientOverload &&
                          sliceVisualFrames &&
                          sliceVisualFrames.length > 0
                        ) {
                          addDiagnosticLog({
                            level: 'warn',
                            category: 'media',
                            message: `Đoạn ${slice.chunkIndex + 1}/${chunks.length} (Pro) gặp quá tải 503 khi kèm khung hình → tự động gỡ ảnh để cứu hộ thuần âm thanh`,
                            detail: sliceProErr.rawError || sliceProErr.message,
                          });
                          sliceRes = await runProTwoTierInlineAnalysis({
                            mediaBase64: sliceBase64,
                            mimeType: slice.mimeType,
                            speakerContextHint: firstChunkContextHint || undefined,
                            mediaDurationSec: slice.durationSeconds,
                            forcedSpeakerModeOverride: effectivePhaseBForcedMode,
                            visualKeyframes: undefined,
                            loadBalance: 'round_robin',
                            workerSignal,
                            timeoutMs: TIMEOUT_MEDIA_CHUNK_MS,
                          });
                        } else {
                          throw sliceProErr;
                        }
                      }
                    } else {
                      analysisApiCallsUsed += 1;
                      try {
                        sliceRes = await analyzeMediaInline({
                          mediaBase64: sliceBase64,
                          mimeType: slice.mimeType,
                          context: selectedContext,
                          analysisModel: 'auto',
                          forcedSpeakerMode: effectivePhaseBForcedMode,
                          usedAudioExtraction: true,
                          responseFormat: 'json_markdown',
                          purpose: 'analyze_short_combined',
                          speakerContextHint: firstChunkContextHint || undefined,
                          visualKeyframes: sliceVisualFrames,
                          mediaDurationSec: slice.durationSeconds,
                          glossary: glossaryRef.current,
                          loadBalance: 'round_robin',
                          signal: workerSignal,
                          timeoutMs: TIMEOUT_MEDIA_CHUNK_MS,
                        });
                      } catch (sliceErr) {
                        if (
                          !workerSignal.aborted &&
                          !signal.aborted &&
                          !isAbortError(sliceErr) &&
                          sliceErr instanceof StudioApiError &&
                          sliceErr.isTransientOverload &&
                          sliceVisualFrames &&
                          sliceVisualFrames.length > 0
                        ) {
                          addDiagnosticLog({
                            level: 'warn',
                            category: 'media',
                            message: `Đoạn ${slice.chunkIndex + 1}/${chunks.length} gặp quá tải 503 khi kèm khung hình → tự động gỡ ảnh để cứu hộ thuần âm thanh`,
                            detail: sliceErr.rawError || sliceErr.message,
                          });
                          analysisApiCallsUsed += 1;
                          sliceRes = await analyzeMediaInline({
                            mediaBase64: sliceBase64,
                            mimeType: slice.mimeType,
                            context: selectedContext,
                            analysisModel: 'auto',
                            forcedSpeakerMode: effectivePhaseBForcedMode,
                            usedAudioExtraction: true,
                            responseFormat: 'json_markdown',
                            purpose: 'analyze_short_combined',
                            speakerContextHint: firstChunkContextHint || undefined,
                            visualKeyframes: undefined,
                            mediaDurationSec: slice.durationSeconds,
                            glossary: glossaryRef.current,
                            loadBalance: 'round_robin',
                            signal: workerSignal,
                            timeoutMs: TIMEOUT_MEDIA_CHUNK_MS,
                          });
                        } else {
                          throw sliceErr;
                        }
                      }
                    }
                  } catch (sliceOuterErr) {
                    if (
                      workerSignal.aborted ||
                      signal.aborted ||
                      isAbortError(sliceOuterErr) ||
                      !isRecoverableEmptyOrZeroError(sliceOuterErr)
                    ) {
                      throw sliceOuterErr;
                    }
                    return await runLocalPlainTextSliceRescue(
                      sliceOuterErr instanceof Error ? sliceOuterErr.message : String(sliceOuterErr)
                    );
                  }

                  if (!hasChunkSpokenContent(sliceRes)) {
                    return await runLocalPlainTextSliceRescue('0 segments/lines returned');
                  }

                  addDiagnosticLog({
                    level: 'success',
                    category: 'media',
                    message: `Đoạn ${slice.chunkIndex + 1}/${chunks.length} hoàn tất bằng ${sliceRes.modelUsed || 'auto'}`,
                    durationMs: Math.max(0, performance.now() - sliceStartedAt),
                  });
                  return {
                    offsetSeconds: slice.offsetSeconds,
                    durationSeconds: slice.durationSeconds,
                    response: sliceRes,
                  };
                },
                {
                  initialConcurrency: chunkConcurrency,
                  launchStaggerMs: chunkStaggerMs,
                  signal,
                  getDynamicConcurrencyCap: () => {
                    const liveReady = summarizePoolHealth(apiKeyStateRef.current, Date.now()).ready;
                    if (apiKeyStateRef.current.keys.length === 0) {
                      return computeTrialAwareConcurrency(
                        Math.max(1, zeroConfigStatusRef.current?.poolKeyCount ?? liveReady),
                        true
                      );
                    }
                    return liveReady;
                  },
                  shouldThrottle: () => {
                    if (sawRateLimitInRenderRef.current) {
                      sawRateLimitInRenderRef.current = false;
                      return true;
                    }
                    return false;
                  },
                  isRateLimitError: (err) =>
                    err instanceof StudioApiError ? err.isRateLimit || err.status === 429 : false,
                  onItemComplete: (doneCount) => {
                    if (signal.aborted) return;
                    const completedTotal = doneCount + 1;
                    setProgress({
                      stage: 'translating',
                      message: isAdminUser
                        ? `2/3: Đã dịch song song ${completedTotal}/${chunks.length} đoạn âm thanh...`
                        : `2/3: Đã dịch ${completedTotal}/${chunks.length} phần của video...`,
                      currentStep: 2,
                      totalSteps: 3,
                    });
                  },
                }
              );

              if (signal.aborted) return { ok: false };
              const stitched = mergeChunkedMediaResponses(
                [chunk0Outcome, ...restOutcome.results],
                { forcedSpeakerMode: effectivePhaseBForcedMode }
              );
              const builtStitched = buildCastAndLinesFromMediaAnalysis(stitched, {
                forcedSpeakerMode: effectivePhaseBForcedMode,
              });
              if (builtStitched.lines.length > 0) {
                result = stitched;
                built = builtStitched;
                effectiveFinalForcedMode = effectivePhaseBForcedMode;
              }
            } catch (chunkErr) {
              if (isAbortError(chunkErr) || signal.aborted) {
                throw chunkErr;
              }
              if (!isRecoverableEmptyOrZeroError(chunkErr)) {
                throw chunkErr;
              }
              appendAttemptDiagnosticsFromError(
                'Phân tích chia đoạn song song (Silence Chunking)',
                chunkErr,
                prepared,
                activeAnalysisModelLabel
              );
            }
          }
        }
      }

      // --- ATTEMPT 1: Combined 1-Call Analysis (<= 40s) or 2-Tier Pro Translation ---
      if (!built) {
        if (signal.aborted) return { ok: false };
        // Lazily hydrate visual keyframes & full inline WAV base64 if we fell through from a >60s skipped-encode path
        if (
          effectiveVisualKeyframes.length === 0 &&
          isVideoMedia(targetFile.name, targetFile.type)
        ) {
          visualKeyframes = await getOrExtractVisualKeyframes(targetFile);
          if (signal.aborted) return { ok: false };
          effectiveVisualKeyframes = selectEffectiveVisualKeyframes(visualKeyframes);
        }
        if (
          prepared.transport === 'inline' &&
          !prepared.base64 &&
          prepared.monoSamples &&
          prepared.sampleRate
        ) {
          const wavAb = await encodeWav16BitPcmAsync([prepared.monoSamples], prepared.sampleRate);
          if (signal.aborted) return { ok: false };
          const wavBlob = new Blob([wavAb], { type: 'audio/wav' });
          const fullBase64 = await blobToBase64(wavBlob);
          if (signal.aborted) return { ok: false };
          prepared = {
            ...prepared,
            base64: fullBase64,
            payloadSizeBytes: wavBlob.size,
          };
          activePayloadUsed = prepared;
          if (prepared.extractedAudio) {
            rescueWavPayload = prepared;
          }
          preparedMediaCacheRef.current = {
            file: targetFile,
            payload: prepared,
            compactForServerProxy: apiKeyStateRef.current.keys.length === 0,
          };
        }

        setMediaStepIndex(2);
        const useSingleShotProTwoTier =
          activeTranslationQuality === 'pro' && prepared.transport === 'inline';
        setMediaStepLabel(
          isAdminUser
            ? useSingleShotProTwoTier
              ? '2/3: Chế độ Khẩu ngữ Pro (2 tầng: Flash nghe chuẩn mốc giờ → Gemini Pro dịch khẩu ngữ Khmer)...'
              : '2/3: AI đang nhận diện người nói, nghe & dịch tiếng Khmer (1 lượt gọn)...'
            : useSingleShotProTwoTier
              ? '2/3: AI đang nghe & tinh chỉnh khẩu ngữ Khmer Pro...'
              : '2/3: AI đang nhận diện nhân vật & dịch tiếng Khmer...'
        );
        setProgress({
          stage: 'translating',
          message: useSingleShotProTwoTier
            ? '2/3: AI đang nghe & tinh chỉnh khẩu ngữ Khmer Pro...'
            : '2/3: AI đang nhận diện nhân vật & dịch tiếng Khmer...',
          currentStep: 2,
          totalSteps: 3,
        });

        try {
          let res1: MediaAnalysisApiResponse;
          const shortVideoLoadBalance =
            !resolvedDurationForStrategy ||
            resolvedDurationForStrategy <= LONG_MEDIA_CHUNK_THRESHOLD_SEC
              ? ('round_robin' as const)
              : undefined;
          if (useSingleShotProTwoTier && prepared.transport === 'inline') {
            res1 = await runProTwoTierInlineAnalysis({
              mediaBase64: prepared.base64,
              mimeType: prepared.mimeType,
              mediaDurationSec:
                resolvedDurationForStrategy > 0 ? resolvedDurationForStrategy : undefined,
              visualKeyframes:
                effectiveVisualKeyframes.length > 0 ? effectiveVisualKeyframes : undefined,
              loadBalance: shortVideoLoadBalance,
              workerSignal: signal,
            });
          } else {
            analysisApiCallsUsed += 1;
            res1 = await sendPreparedPayload(prepared, {
              responseFormat: 'json_markdown',
              clientManagedRescue: true,
              visualKeyframes: effectiveVisualKeyframes,
              mediaDurationSec:
                resolvedDurationForStrategy > 0 ? resolvedDurationForStrategy : undefined,
              loadBalance: shortVideoLoadBalance,
            });
          }
          const built1 = buildCastAndLinesFromMediaAnalysis(res1, { forcedSpeakerMode });
          if (built1.lines.length > 0) {
            result = res1;
            built = built1;
          } else {
            if (res1.modelUsed) modelsTriedForEmpty.add(res1.modelUsed);
            diagnosticAttempts.push({
              step: `Lần 1: Phân tích ${prepared.extractedAudio ? 'Âm thanh nhẹ' : 'Video/Media gốc'} (JSON gọn)`,
              model: res1.modelUsed || activeAnalysisModelLabel,
              transport: prepared.transport,
              mimeType: prepared.mimeType,
              usedAudioExtraction: prepared.extractedAudio,
              fileSizeMB: prepared.originalSizeBytes / (1024 * 1024),
              base64Chars:
                prepared.transport === 'inline' ? prepared.base64.length : undefined,
              apiFinishReason: res1.apiFinishReason ?? null,
              blockReason: res1.blockReason ?? null,
              parsedSegmentCount: 0,
              rawModelText: res1.rawModelText || JSON.stringify(res1).slice(0, 600),
            });
          }
        } catch (err1) {
          if (
            !signal.aborted &&
            !isAbortError(err1) &&
            err1 instanceof StudioApiError &&
            err1.isTransientOverload &&
            effectiveVisualKeyframes.length > 0
          ) {
            addDiagnosticLog({
              level: 'warn',
              category: 'media',
              message: `Video ngắn gặp quá tải 503 khi kèm ${effectiveVisualKeyframes.length} khung hình → tự động cứu hộ thuần âm thanh trên gemini-2.5-flash-lite / gemini-2.5-flash`,
              detail: err1.rawError || err1.message,
            });
            setMediaStepLabel(
              isAdminUser
                ? `2/3: Gặp quá tải 503 -> Tự gỡ ${effectiveVisualKeyframes.length} khung hình, đang cứu hộ thuần âm thanh (gemini-2.5-flash-lite / gemini-2.5-flash)...`
                : '2/3: Đang tối ưu tốc độ nhận diện lời thoại...'
            );
            setProgress({
              stage: 'translating',
              message: isAdminUser
                ? '2/3: Cứu hộ 503 thuần âm thanh trên gemini-2.5-flash-lite / gemini-2.5-flash...'
                : '2/3: Đang tối ưu tốc độ nhận diện lời thoại...',
              currentStep: 2,
              totalSteps: 3,
            });
            try {
              analysisApiCallsUsed += 1;
              const resAudioOnlyRescue = await sendPreparedPayload(prepared, {
                responseFormat: 'json_markdown',
                clientManagedRescue: true,
                modelOverride: 'gemini-2.5-flash-lite',
                visualKeyframes: [],
                mediaDurationSec:
                  resolvedDurationForStrategy > 0 ? resolvedDurationForStrategy : undefined,
              });
              const builtAudioOnly = buildCastAndLinesFromMediaAnalysis(resAudioOnlyRescue, {
                forcedSpeakerMode,
              });
              if (builtAudioOnly.lines.length > 0) {
                result = resAudioOnlyRescue;
                built = builtAudioOnly;
              } else {
                if (resAudioOnlyRescue.modelUsed) {
                  modelsTriedForEmpty.add(resAudioOnlyRescue.modelUsed);
                }
                diagnosticAttempts.push({
                  step: 'Cứu hộ 503 thuần âm thanh (không kèm khung hình)',
                  model: resAudioOnlyRescue.modelUsed || 'gemini-2.5-flash-lite',
                  transport: prepared.transport,
                  mimeType: prepared.mimeType,
                  usedAudioExtraction: prepared.extractedAudio,
                  fileSizeMB: prepared.originalSizeBytes / (1024 * 1024),
                  base64Chars:
                    prepared.transport === 'inline' ? prepared.base64.length : undefined,
                  apiFinishReason: resAudioOnlyRescue.apiFinishReason ?? null,
                  blockReason: resAudioOnlyRescue.blockReason ?? null,
                  parsedSegmentCount: 0,
                  rawModelText:
                    resAudioOnlyRescue.rawModelText ||
                    JSON.stringify(resAudioOnlyRescue).slice(0, 600),
                });
              }
            } catch (rescueOverloadErr) {
              if (!isRecoverableEmptyOrZeroError(rescueOverloadErr)) {
                throw rescueOverloadErr;
              }
              appendAttemptDiagnosticsFromError(
                'Cứu hộ 503 thuần âm thanh (không kèm khung hình)',
                rescueOverloadErr,
                prepared,
                'gemini-2.5-flash-lite'
              );
            }
          } else {
            if (!isRecoverableEmptyOrZeroError(err1)) {
              throw err1;
            }
            appendAttemptDiagnosticsFromError(
              `Lần 1: Phân tích ${prepared.extractedAudio ? 'Âm thanh nhẹ' : 'Video/Media gốc'} (JSON gọn)`,
              err1,
              prepared,
              activeAnalysisModelLabel
            );
          }
        }
      }

      // --- BƯỚC CỨU 1 (BẮT BUỘC): Chuyển sang âm thanh WAV Mono 16kHz chuẩn PCM nếu Lần 1 dùng audio/mpeg hoặc video gốc ---
      if (!built || built.lines.length === 0) {
        if (signal.aborted) return { ok: false };
        const attempt1UsedNonWavAudio =
          prepared.mimeType === 'audio/mpeg' ||
          (prepared.extractedAudio && prepared.mimeType !== 'audio/wav');

        setMediaStepIndex(2);
        setMediaStepLabel(
          isAdminUser
            ? attempt1UsedNonWavAudio
              ? '2/3: Bước cứu 1 — Chuyển từ audio/mpeg sang audio/wav chuẩn (16kHz Mono PCM) & thử lại...'
              : '2/3: Bước cứu 1 — Đang tách nhanh âm thanh WAV nhẹ (Mono 16kHz) & thử lại định dạng văn bản thuần...'
            : '2/3: Đang tối ưu âm thanh và phân tích lại lời thoại...'
        );
        setProgress({
          stage: 'translating',
          message: isAdminUser
            ? attempt1UsedNonWavAudio
              ? '2/3: Bước cứu 1 — Tự chuyển sang audio/wav (16kHz Mono PCM) & trích xuất văn bản thuần...'
              : '2/3: Bước cứu 1 — Tách âm thanh WAV nhẹ (Mono 16kHz) & trích xuất văn bản thuần...'
            : '2/3: Đang tối ưu âm thanh và phân tích lại lời thoại...',
          currentStep: 2,
          totalSteps: 3,
        });

        let step1Payload: PreparedMediaPayload = prepared;
        if (!prepared.extractedAudio || attempt1UsedNonWavAudio) {
          try {
            rescueWavPayload = await buildExtractedWavFallbackPayload(targetFile);
            step1Payload = rescueWavPayload;
            if (attempt1UsedNonWavAudio) {
              // Fresh clean audio/wav payload -> allow stable primary models to run cleanly on it
              modelsTriedForEmpty.clear();
              addDiagnosticLog({
                level: 'warn',
                category: 'media',
                message: 'Tự chuyển định dạng audio/mpeg → audio/wav (16kHz Mono PCM) cho Bước cứu 1',
                detail: `WAV size=${(rescueWavPayload.originalSizeBytes / (1024 * 1024)).toFixed(2)} MB`,
              });
            }
          } catch (extractErr) {
            // If browser cannot decode exotic video audio track, still run Plain-Text rescue on original media
            diagnosticAttempts.push({
              step: 'Bước cứu 1 (Chuẩn bị WAV Mono 16kHz)',
              model: activeAnalysisModelLabel,
              mimeType: targetFile.type || 'video/mp4',
              usedAudioExtraction: true,
              apiFinishReason: null,
              error:
                extractErr instanceof Error
                  ? `Không thể tách WAV trong trình duyệt (${extractErr.message}) — tiếp tục gửi media gốc ở chế độ văn bản thuần.`
                  : 'Không thể tách WAV — tiếp tục gửi media gốc ở chế độ văn bản thuần.',
            });
            step1Payload = prepared;
          }
        } else if (targetFile.size <= MAX_ORIGINAL_VIDEO_RETRY_BYTES) {
          // If Attempt 1 already used extracted WAV, try original media (captures on-screen subtitles too!)
          try {
            step1Payload = await prepareOriginalMediaPayload(targetFile);
          } catch {
            step1Payload = prepared;
          }
        }

        activePayloadUsed = step1Payload;

        try {
          analysisApiCallsUsed += 1;
          const resRescue1 = await sendPreparedPayload(step1Payload, {
            responseFormat: 'plain_text',
            clientManagedRescue: true,
            visualKeyframes: effectiveVisualKeyframes,
            mediaDurationSec:
              resolvedDurationForStrategy > 0 ? resolvedDurationForStrategy : undefined,
          });
          const builtRescue1 = buildCastAndLinesFromMediaAnalysis(resRescue1, {
            forcedSpeakerMode,
          });
          if (builtRescue1.lines.length > 0) {
            result = resRescue1;
            built = builtRescue1;
          } else {
            if (resRescue1.modelUsed) modelsTriedForEmpty.add(resRescue1.modelUsed);
            diagnosticAttempts.push({
              step: `Bước cứu 1: ${step1Payload.extractedAudio ? 'Âm thanh WAV Mono 16kHz' : 'Media gốc'} (Plain-Text)`,
              model: resRescue1.modelUsed || activeAnalysisModelLabel,
              transport: step1Payload.transport,
              mimeType: step1Payload.mimeType,
              usedAudioExtraction: step1Payload.extractedAudio,
              fileSizeMB: step1Payload.originalSizeBytes / (1024 * 1024),
              base64Chars:
                step1Payload.transport === 'inline'
                  ? step1Payload.base64.length
                  : undefined,
              apiFinishReason: resRescue1.apiFinishReason ?? null,
              blockReason: resRescue1.blockReason ?? null,
              parsedSegmentCount: 0,
              rawModelText:
                resRescue1.rawModelText || JSON.stringify(resRescue1).slice(0, 600),
            });
          }
        } catch (errRescue1) {
          if (!isRecoverableEmptyOrZeroError(errRescue1)) {
            throw errRescue1;
          }
          appendAttemptDiagnosticsFromError(
            `Bước cứu 1: ${step1Payload.extractedAudio ? 'Âm thanh WAV Mono 16kHz' : 'Media gốc'} (Plain-Text)`,
            errRescue1,
            step1Payload,
            activeAnalysisModelLabel
          );
        }
      }

      // --- BƯỚC CỨU 2 (BẮT BUỘC): Tự đổi sang Model Flash ổn định khác + tải file qua Gemini Files API (ai.files.upload) ---
      if (!built || built.lines.length === 0) {
        if (signal.aborted) return { ok: false };
        const excludedList = Array.from(modelsTriedForEmpty);
        const safeDiscoveredForRescue = discoveredModels.filter(
          (m) => !isMediaTimeoutProneModel(m)
        );
        const stableCandidates = selectStableRescueModels(
          safeDiscoveredForRescue,
          excludedList
        );
        const rescueModelCandidate = stableCandidates.find(
          (m) => !isMediaTimeoutProneModel(m)
        );
        const rescueModel = rescueModelCandidate || 'auto';
        const step2Payload = rescueWavPayload ?? prepared;
        activePayloadUsed = step2Payload;

        setMediaStepIndex(2);
        setMediaStepLabel(
          isAdminUser
            ? `2/3: Bước cứu 2 — Đang tự đổi sang model ổn định (${rescueModel === 'auto' ? 'Flash ổn định khác' : rescueModel}) & tải qua Files API...`
            : '2/3: Đang thử phương án nhận diện dự phòng cho video...'
        );
        setProgress({
          stage: 'translating',
          message: isAdminUser
            ? `2/3: Bước cứu 2 — Đổi model ổn định (${rescueModel === 'auto' ? 'tự chọn' : rescueModel}) + Files API...`
            : '2/3: Đang thử phương án nhận diện dự phòng cho video...',
          currentStep: 2,
          totalSteps: 3,
        });

        const allowFilesApiRescue = apiKeyStateRef.current.keys.length > 0;
        try {
          analysisApiCallsUsed += 1;
          const resRescue2 = await sendPreparedPayload(step2Payload, {
            responseFormat: 'plain_text',
            clientManagedRescue: true,
            modelOverride: rescueModel,
            excludeModels: excludedList,
            preferStableFallbackModel: true,
            forceFilesApiUpload: allowFilesApiRescue,
            visualKeyframes: effectiveVisualKeyframes,
            mediaDurationSec:
              resolvedDurationForStrategy > 0 ? resolvedDurationForStrategy : undefined,
          });
          const builtRescue2 = buildCastAndLinesFromMediaAnalysis(resRescue2, {
            forcedSpeakerMode,
          });
          if (builtRescue2.lines.length > 0) {
            result = resRescue2;
            built = builtRescue2;
          } else {
            diagnosticAttempts.push({
              step: allowFilesApiRescue
                ? 'Bước cứu 2: Đổi Model Flash ổn định + Files API (Plain-Text)'
                : 'Bước cứu 2: Đổi Model Flash ổn định (Plain-Text Inline)',
              model: resRescue2.modelUsed || rescueModel,
              transport: allowFilesApiRescue ? 'files_api' : step2Payload.transport,
              mimeType: step2Payload.mimeType,
              usedAudioExtraction: step2Payload.extractedAudio,
              fileSizeMB: step2Payload.originalSizeBytes / (1024 * 1024),
              apiFinishReason: resRescue2.apiFinishReason ?? null,
              blockReason: resRescue2.blockReason ?? null,
              parsedSegmentCount: 0,
              rawModelText:
                resRescue2.rawModelText || JSON.stringify(resRescue2).slice(0, 600),
            });
          }
        } catch (errRescue2) {
          if (!isRecoverableEmptyOrZeroError(errRescue2)) {
            throw errRescue2;
          }
          appendAttemptDiagnosticsFromError(
            allowFilesApiRescue
              ? 'Bước cứu 2: Đổi Model Flash ổn định + Files API (Plain-Text)'
              : 'Bước cứu 2: Đổi Model Flash ổn định (Plain-Text Inline)',
            errRescue2,
            step2Payload,
            rescueModel,
            allowFilesApiRescue ? 'files_api' : step2Payload.transport
          );
        }
      }

      if (!result || !built || built.lines.length === 0) {
        const lastAttempt = diagnosticAttempts[diagnosticAttempts.length - 1];
        const lastWithApiFinish = [...diagnosticAttempts]
          .reverse()
          .find((a) => Boolean(a.apiFinishReason || a.finishReason));
        const firstAttempt = diagnosticAttempts[0];
        const realApiFinishReason =
          lastWithApiFinish?.apiFinishReason ?? lastWithApiFinish?.finishReason ?? null;
        const realBlockReason =
          [...diagnosticAttempts].reverse().find((a) => Boolean(a.blockReason))
            ?.blockReason ?? null;
        const reportedModel =
          lastWithApiFinish?.model || lastAttempt?.model || firstAttempt?.model || activeAnalysisModelLabel;
        const lastRawApiError =
          [...diagnosticAttempts]
            .reverse()
            .find((a) => Boolean(a.rawErrorMessage || a.rawApiError || a.error))?.rawErrorMessage ||
          [...diagnosticAttempts]
            .reverse()
            .find((a) => Boolean(a.rawApiError || a.error))?.rawApiError ||
          [...diagnosticAttempts].reverse().find((a) => Boolean(a.error))?.error;
        const lastHttpStatus =
          [...diagnosticAttempts].reverse().find((a) => typeof a.httpStatus === 'number')
            ?.httpStatus ?? 502;
        const lastCandidatesCount =
          [...diagnosticAttempts].reverse().find((a) => typeof a.candidatesCount === 'number')
            ?.candidatesCount ?? null;
        const rawSnippet =
          [...diagnosticAttempts]
            .reverse()
            .find((a) => Boolean(a.rawModelTextSnippet || a.rawModelText))?.rawModelTextSnippet ||
          firstAttempt?.rawModelText ||
          '(empty response.text)';

        const realDiag = formatMediaDiagnosticsRawError({
          model: reportedModel,
          httpStatus: lastHttpStatus,
          finishReason: realApiFinishReason,
          apiFinishReason: realApiFinishReason,
          blockReason: realBlockReason,
          candidatesCount: lastCandidatesCount,
          rawErrorMessage: lastRawApiError || 'AI không tách được câu thoại nào sau 3 bước phân tích.',
          rawModelTextSnippet: rawSnippet.slice(0, 300),
          sentPayload: {
            mimeType: activePayloadUsed.mimeType,
            fileSizeMB: activePayloadUsed.originalSizeBytes / (1024 * 1024),
            base64Chars:
              activePayloadUsed.transport === 'inline'
                ? activePayloadUsed.base64.length
                : undefined,
            usedAudioExtraction: activePayloadUsed.extractedAudio,
            transport: activePayloadUsed.transport,
          },
          rawModelText: rawSnippet,
          rawApiError: lastRawApiError,
          attempts: diagnosticAttempts,
        });

        throw new StudioApiError({
          message: isAdminUser
            ? 'AI không tách được câu thoại nào từ file này sau cả 3 bước phân tích & tự phục hồi. Vui lòng bấm "Xem chi tiết lỗi gốc" để xem log từng bước từ Gemini.'
            : 'Không tìm thấy lời thoại rõ ràng trong file này. Vui lòng kiểm tra âm thanh video hoặc thử lại.',
          status: 502,
          detail: isAdminUser
            ? `Đã thử ${diagnosticAttempts.length} bước (finishReason: ${realApiFinishReason ?? 'UNKNOWN'}${realBlockReason ? `, blockReason: ${realBlockReason}` : ''}).`
            : 'Video có thể chỉ có nhạc nền hoặc âm thanh quá nhỏ.',
          rawError: realDiag,
          rawErrorMessage: lastRawApiError,
          modelAttempted: reportedModel,
          apiFinishReason: realApiFinishReason,
          blockReason: realBlockReason,
          candidatesCount: lastCandidatesCount,
          rawModelTextSnippet: rawSnippet.slice(0, 300),
          attempts: diagnosticAttempts,
        });
      }

      recordUsedAnalysisModel(
        result.modelUsed,
        result.autoFallbackUsed,
        result.fallbackReason
      );

      // Progress Step 3/3: Populate voiceMode -> characters -> dialogue cards atomically + auto-enable Video Time-Sync
      setMediaStepIndex(3);
      setMediaStepLabel('3/3: Đang điền nhân vật & thẻ thoại...');
      setProgress({
        stage: 'translating',
        message: '3/3: Đang điền nhân vật & thẻ thoại...',
        currentStep: 3,
        totalSteps: 3,
      });

      // Reset session-pinned TTS model whenever a newly analyzed script commits
      pinnedTtsModelRef.current = null;

      // Post-process AI timestamps against real mono PCM waveform (VAD onset snap within ±1.2s)
      const vadMonoSamples = prepared.monoSamples ?? rescueWavPayload?.monoSamples;
      const vadSampleRate = prepared.sampleRate ?? rescueWavPayload?.sampleRate;
      if (!analysisCacheHit && vadMonoSamples && vadSampleRate && vadSampleRate > 0) {
        const snappedSegments =
          Array.isArray(result.segments) && result.segments.length > 0
            ? snapSegmentsToSpeechOnset(result.segments, vadMonoSamples, vadSampleRate)
            : result.segments;
        const snappedLines =
          Array.isArray(result.lines) && result.lines.length > 0
            ? snapSegmentsToSpeechOnset(result.lines, vadMonoSamples, vadSampleRate)
            : result.lines;
        const snappedResult: MediaAnalysisApiResponse = {
          ...result,
          ...(snappedSegments ? { segments: snappedSegments } : {}),
          ...(snappedLines ? { lines: snappedLines } : {}),
        };
        const rebuiltSnapped = buildCastAndLinesFromMediaAnalysis(snappedResult, {
          forcedSpeakerMode: effectiveFinalForcedMode,
        });
        if (rebuiltSnapped.lines.length > 0) {
          result = snappedResult;
          built = rebuiltSnapped;
        }
      }

      // Normalize cached result to strictly 1 speaker when single-speaker lock was active
      if (!analysisCacheHit && result && effectiveFinalForcedMode === 'single') {
        const primaryRawChar =
          Array.isArray(result.characters) && result.characters.length > 0
            ? result.characters[0]
            : undefined;
        const builtPrimaryChar = built.characters[0];
        const primarySpeakerId =
          primaryRawChar?.id?.trim() || builtPrimaryChar?.id || 'spk_1';
        const primarySpeakerName =
          primaryRawChar?.name?.trim() || builtPrimaryChar?.name || 'Người thuyết minh';
        const normalizedSingleChar = primaryRawChar
          ? { ...primaryRawChar, id: primarySpeakerId, name: primarySpeakerName }
          : {
              id: primarySpeakerId,
              name: primarySpeakerName,
              gender: builtPrimaryChar?.gender === 'Nam' ? 'male' : 'female',
              ageGroup: 'young',
              voiceId: builtPrimaryChar?.voiceId || 'Kore',
            };
        result = {
          ...result,
          detectedMode: 'single',
          speakerCount: 1,
          characters: [normalizedSingleChar],
          ...(Array.isArray(result.segments)
            ? {
                segments: result.segments.map((seg) => ({
                  ...seg,
                  speakerId: primarySpeakerId,
                  characterName: primarySpeakerName,
                })),
              }
            : {}),
          ...(Array.isArray(result.lines)
            ? {
                lines: result.lines.map((line) => ({
                  ...line,
                  speakerId: primarySpeakerId,
                  characterName: primarySpeakerName,
                })),
              }
            : {}),
        };
      }

      // Persist fresh analysis result to IndexedDB for 0ms repeat hits (0 API calls)
      if (!analysisCacheHit && analysisCacheKey && result) {
        await saveCachedAnalysisToDb(analysisCacheKey, result).catch(()=>undefined);
      }
      lastAnalysisApiStatsRef.current = {
        apiCallsUsed: analysisApiCallsUsed,
        analysisCacheHit,
      };

      const translateMs = Math.max(0, performance.now() - analysisStartedAt);
      const elapsedSec = (translateMs / 1000).toFixed(1);
      lastStageTimingRef.current = {
        translateMs,
        apiCallsUsed: analysisApiCallsUsed,
        analysisCacheHit,
        apiCallsSaved: analysisCacheHit ? 1 : 0,
        savedByCache: analysisCacheHit ? 1 : 0,
      };

      // Exact synchronous order: voiceMode -> characters -> lines -> AI badge (zero useEffect conflicts)
      setVoiceMode(built.voiceMode);
      setCharacters(built.characters);
      setRelationshipSummary(built.relationshipSummary || '');
      setLines(built.lines);
      resetSubtitleEditScope();
      setAiSpeakerBadge(forcedSpeakerMode ? null : built.detectionBadge);
      setLineTimingMetrics({});
      setScriptTitle(built.title);
      setContextSummary(built.contextSummary);
      setMixerSettings((prev) => ({
        ...prev,
        videoTimeSync: true,
      }));
      const detectedVisibleCount = getVisibleCharactersForMode(
        built.characters,
        built.voiceMode
      ).length;
      const detectedModeDisplay =
        built.voiceMode === 'single'
          ? 'Độc thoại'
          : `Đối thoại (${detectedVisibleCount} nhân vật)`;

      setCastingRationale(
        isAdminUser
          ? `${
              forcedSpeakerMode ? 'Chế độ chọn tay' : 'AI tự nhận diện'
            } ${detectedModeDisplay} (${
              built.detectionBadge.speakersSummary
            } · ${built.detectedLanguage}) và đã tự bật chế độ Khớp mốc thời gian Video${
              analysisCacheHit
                ? ' · Trúng Cache IndexedDB (0 lượt API)'
                : result.modelUsed
                  ? ` · Model: ${result.modelUsed}`
                  : ''
            }.`
          : `${
              forcedSpeakerMode ? 'Chế độ chọn tay' : 'AI tự nhận diện'
            } ${detectedModeDisplay} (${
              built.detectionBadge.speakersSummary
            } · ${built.detectedLanguage}) và đã tự bật chế độ Khớp mốc thời gian Video.`
      );
      clearFailedAction();
      // Now that Step 1 succeeded on a video file, warm FFmpeg WASM in background so Step 3 MP4 mux is instant
      if (isVideoMedia(targetFile.name, targetFile.type)) {
        triggerDeferredFfmpegPrewarm(true);
      }
      setProgress({
        stage: 'idle',
        message: isAdminUser
          ? analysisCacheHit
            ? `Đã nạp tức thì ${built.lines.length} câu thoại từ Cache IndexedDB (0 lượt API) cho "${targetFile.name}".`
            : `Đã tách ${built.lines.length} câu thoại trong ${elapsedSec}s từ "${targetFile.name}"${result.modelUsed ? ` (${result.modelUsed})` : ''}.`
          : `Đã tách & dịch xong ${built.lines.length} câu thoại cho "${targetFile.name}".`,
      });

      pushToast(
        'success',
        isAdminUser
          ? analysisCacheHit
            ? `Nạp tức thì ${built.lines.length} câu thoại từ Cache (0 lượt API)`
            : `Đã tách ${built.lines.length} câu thoại trong ${elapsedSec}s`
          : `Đã tách & dịch xong ${built.lines.length} câu thoại`,
        isAdminUser
          ? `${
              forcedSpeakerMode
                ? `Chế độ ${detectedModeDisplay}`
                : `AI nhận diện: ${detectedModeDisplay} (${built.detectionBadge.speakersSummary})`
            }${result.rescueStepUsed ? ` · ${result.rescueStepUsed}` : result.usedPlainTextFallback ? ' · Đã phục hồi văn bản thuần' : ''} · Đã bật Khớp mốc thời gian Video`
          : `${
              forcedSpeakerMode
                ? `Chế độ ${detectedModeDisplay}`
                : `Nhận diện: ${detectedModeDisplay} (${built.detectionBadge.speakersSummary})`
            } · Đã bật Khớp mốc thời gian Video`
      );

      addDiagnosticLog({
        level: 'success',
        category: 'media',
        message: `Đã tách ${built.lines.length} câu thoại từ "${targetFile.name}" (${analysisCacheHit ? 'IndexedDB Cache' : result.modelUsed || activeAnalysisModelLabel})`,
        durationMs: translateMs,
      });

      const resolvedDurationSec = prepared.durationSec ?? detectedSec ?? mediaDurationSec ?? null;
      const activeUser = currentUserRef.current;
      if (activeUser) {
        void logUsageEvent({
          userId: activeUser.id,
          userEmail: activeUser.email,
          action: 'analyze_video',
          videoDurationSec: resolvedDurationSec,
          detail: `${targetFile.name} · ${built.lines.length} câu (${built.voiceMode === 'single' ? 'Độc thoại' : `Đối thoại ${built.characters.length} nhân vật`})`,
          authMode: activeUser.authMode,
        });
      }

      if (!options?.suppressScroll) {
        // Auto-switch smoothly into Step 3 Dialogue & MP4 Studio
        setActiveStep(3);
        window.setTimeout(() => {
          window.scrollTo({ top: 0, behavior: 'smooth' });
        }, 80);
      }

      return {
        ok: true,
        built,
        translateMs,
        durationSec: resolvedDurationSec,
        apiCallsUsed: analysisApiCallsUsed,
        analysisCacheHit,
      };
    } catch (err) {
      if (isAbortError(err) || signal.aborted) {
        return { ok: false };
      }
      const msg =
        err instanceof SilentMediaError
          ? err.message
          : err instanceof Error
            ? err.message
            : String(err);
      const rawDiag =
        err instanceof StudioApiError && err.rawError
          ? err.rawError
          : formatMediaDiagnosticsRawError({
              model:
                (err instanceof StudioApiError && err.modelAttempted) ||
                activeAnalysisModelLabel,
              httpStatus: err instanceof StudioApiError ? err.status : null,
              finishReason:
                err instanceof StudioApiError ? err.apiFinishReason ?? null : null,
              apiFinishReason:
                err instanceof StudioApiError ? err.apiFinishReason ?? null : null,
              blockReason:
                err instanceof StudioApiError ? err.blockReason ?? null : null,
              candidatesCount:
                err instanceof StudioApiError ? err.candidatesCount ?? null : null,
              rawErrorMessage:
                err instanceof StudioApiError
                  ? err.rawErrorMessage || err.detail || err.message
                  : msg,
              rawModelTextSnippet:
                err instanceof StudioApiError ? err.rawModelTextSnippet : undefined,
              sentPayload: {
                mimeType: activePayloadUsed?.mimeType || targetFile.type || 'video/mp4',
                fileSizeMB: targetFile.size / (1024 * 1024),
                base64Chars:
                  activePayloadUsed?.transport === 'inline'
                    ? activePayloadUsed.base64.length
                    : undefined,
                usedAudioExtraction: Boolean(activePayloadUsed?.extractedAudio),
                transport: activePayloadUsed?.transport,
              },
              attempts: diagnosticAttempts.length > 0 ? diagnosticAttempts : undefined,
              sdkError: msg,
              rawApiError:
                err instanceof StudioApiError
                  ? err.rawErrorMessage || err.detail || err.message
                  : msg,
            });
      addDiagnosticLog({
        level: 'error',
        category: 'media',
        message: `Phân tích media thất bại: ${msg}`,
        durationMs: Math.max(0, performance.now() - analysisStartedAt),
        detail: rawDiag,
      });
      const retryAnalyze = () => {
        void handleAnalyzeMedia(targetFile, options);
      };
      lastMediaActionRef.current = retryAnalyze;
      mediaErrorRef.current = msg;
      setMediaError(msg);
      setMediaRawError(rawDiag);
      reportApiError('Phân tích Video / Âm thanh thất bại', err, retryAnalyze);
      return { ok: false, errorMessage: msg, pauseReason: err instanceof StudioApiError && (err.isRateLimit || err.status === 429 || err.code === 'GEMINI_BUDGET_UNKNOWN_PROJECT' || err.code === 'GEMINI_BUDGET_UNAVAILABLE') ? (err.code?.startsWith('GEMINI_') ? err.message : err.isQuotaUnallocated ? QUOTA_UNALLOCATED_MESSAGE : 'API bị giới hạn (429). Kiểm tra quota trước khi chạy lại.') : undefined };
    } finally {
      if (analysisAbortRef.current === abortController) {
        analysisAbortRef.current = null;
        isAnalyzingMediaRef.current = false;
        setMediaStepIndex(null);
        setMediaStepLabel('');
        setAnalysisStartedAtMs(null);
      }
      if (apiKeyStateRef.current.keys.length === 0) {
        void refreshZeroConfigStatus();
      }
    }
  };

  // Step 2: Smart Auto-Casting
  const handleAutoCast = async () => {
    if (!(await ensureActionAllowed())) return;
    if (lines.length === 0) {
      setProgress({
        stage: 'error',
        message: 'Chưa có đoạn thoại để phân vai',
        detail: 'Vui lòng dịch kịch bản hoặc thêm ít nhất 1 đoạn thoại trước.',
      });
      return;
    }

    // Cancel any in-flight Tab 2 quick speaker scan so it cannot race with AI Auto-Cast
    mediaJobSeqRef.current += 1;
    setIsDetectingSpeakers(false);

    clearFailedAction();
    setProgress({
      stage: 'casting',
      message:
        voiceMode === 'single'
          ? 'AI đang chọn giọng phù hợp nhất cho Nhân vật chính...'
          : `AI đang phân tích vai vế để phối giọng đối đáp cho ${visibleCharacters.length} nhân vật...`,
    });

    try {
      const targetNames = visibleCharacters.map((c) => c.name);
      const result = await autoCastCharacters(
        lines,
        selectedContext,
        voiceMode,
        targetNames,
        'auto'
      );
      recordUsedAnalysisModel(
        result.modelUsed,
        result.autoFallbackUsed,
        result.fallbackReason
      );

      const usedVoices = new Set<string>();
      const sharedRel =
        (result.relationship || '').trim() ||
        result.characters?.map((rc) => (rc.relationship || '').trim()).find(Boolean) ||
        relationshipSummary;

      const updatedVisible: CharacterProfile[] = visibleCharacters.map((existing, idx) => {
        const match =
          result.characters?.find(
            (rc) => rc.name.trim().toLowerCase() === existing.name.trim().toLowerCase()
          ) ?? result.characters?.[idx];
        if (!match) {
          usedVoices.add(existing.voiceId);
          return existing;
        }
        const resolved = resolveCharacterVoiceProfile(
          {
            name: existing.name,
            gender: match.gender || existing.gender,
            ageGroup: match.ageGroup || existing.ageGroup,
            ageRange: match.ageRange,
            socialRole: match.socialRole || existing.socialRole,
            relationship: match.relationship || sharedRel,
            toneStyle: match.toneStyle || match.defaultTone || existing.toneStyle || existing.defaultTone,
            voiceId: match.voiceId,
          },
          usedVoices
        );
        usedVoices.add(resolved.voiceId);
        return {
          ...existing,
          voiceId: resolved.voiceId,
          gender: resolved.gender,
          ageGroup: resolved.ageGroup,
          ageRange: resolved.ageRange,
          socialRole: resolved.socialRole || existing.socialRole,
          relationship: (match.relationship || sharedRel || '').trim() || existing.relationship,
          toneStyle: resolved.toneStyle,
          analysisReason: (match.analysisReason || '').trim() || existing.analysisReason,
          ttsActingPrompt: resolved.ttsActingPrompt,
          defaultTone: resolved.toneStyle,
          actingDirection: match.actingDirection || existing.actingDirection,
          previewGreetingKhmer:
            match.previewGreetingKhmer || existing.previewGreetingKhmer,
          previewGreetingVi: match.previewGreetingVi || existing.previewGreetingVi,
        };
      });

      setCharacters((prev) => {
        if (voiceMode === 'single') {
          return [updatedVisible[0], ...prev.slice(1)];
        }
        return updatedVisible;
      });
      if (sharedRel) {
        setRelationshipSummary(sharedRel);
      }
      setCastingRationale(result.castingRationale || '');
      setProgress({
        stage: 'idle',
        message:
          voiceMode === 'single'
            ? `Đã chọn giọng ${updatedVisible[0]?.voiceId} cho Nhân vật chính.`
            : `Đã hoàn tất phân vai ${updatedVisible.length} giọng đối đáp (${updatedVisible.map((c) => c.name).join(' · ')}).`,
      });
      pushToast(
        'success',
        'AI đã tự chọn giọng phù hợp',
        result.castingRationale || undefined
      );
    } catch (err) {
      reportApiError('AI phân vai tự động gặp sự cố', err, () => {
        void handleAutoCast();
      });
    }
  };

  // Character Update with Strict Profile-to-Voice Engine & live sync to Step 3 + IndexedDB history
  const handleUpdateCharacter = (id: string, patch: Partial<CharacterProfile>) => {
    const currentChars = charactersRef.current;
    const targetChar = currentChars.find((ch) => ch.id === id);
    if (!targetChar) return;

    const genderOrAgeChanged =
      (patch.gender !== undefined && patch.gender !== targetChar.gender) ||
      (patch.ageGroup !== undefined && patch.ageGroup !== targetChar.ageGroup);

    let nextChar: CharacterProfile;

    if (genderOrAgeChanged) {
      const nextGender = patch.gender ?? targetChar.gender;
      const nextAgeGroup = patch.ageGroup ?? targetChar.ageGroup;
      const nextAgeGroupCode = normalizeAgeGroupCode(nextAgeGroup);
      const nextAgeRange =
        patch.ageRange !== undefined
          ? patch.ageRange
          : patch.ageGroup !== undefined
            ? getDefaultAgeRangeForGroup(nextAgeGroupCode)
            : targetChar.ageRange;

      const excludeVoiceIds =
        voiceMode === 'dual'
          ? visibleCharacters
              .filter((c) => c.id !== id)
              .map((c) => c.voiceId)
          : [];

      const resolved = resolveCharacterVoiceProfile(
        {
          ...targetChar,
          ...patch,
          gender: nextGender,
          ageGroup: nextAgeGroup,
          ageRange: nextAgeRange,
        },
        excludeVoiceIds,
        {
          forceReselectVoice: patch.voiceId === undefined,
          refreshSuggestedTone: true,
        }
      );

      const genderChanged = patch.gender !== undefined && patch.gender !== targetChar.gender;
      const nextGreetingKhmer = genderChanged
        ? resolved.gender === 'Nam'
          ? targetChar.previewGreetingKhmer.replace(/^ចាស៎\s*/u, 'បាទ ')
          : targetChar.previewGreetingKhmer.replace(/^បាទ\s*/u, 'ចាស៎ ')
        : targetChar.previewGreetingKhmer;

      nextChar = {
        ...targetChar,
        ...patch,
        gender: resolved.gender,
        ageGroup: resolved.ageGroup,
        ageRange: resolved.ageRange,
        voiceId: resolved.voiceId,
        toneStyle: resolved.toneStyle,
        defaultTone: resolved.toneStyle,
        ttsActingPrompt: resolved.ttsActingPrompt,
        previewGreetingKhmer: nextGreetingKhmer,
      };
    } else {
      const merged: CharacterProfile = {
        ...targetChar,
        ...patch,
      };
      if (patch.toneStyle !== undefined && patch.defaultTone === undefined) {
        merged.defaultTone = patch.toneStyle;
      } else if (patch.defaultTone !== undefined && patch.toneStyle === undefined) {
        merged.toneStyle = patch.defaultTone;
      }
      const needsActingPromptRefresh =
        patch.socialRole !== undefined ||
        patch.toneStyle !== undefined ||
        patch.defaultTone !== undefined ||
        patch.ageRange !== undefined ||
        patch.voiceId !== undefined;
      if (needsActingPromptRefresh) {
        const genderCode = normalizeGenderCode(merged.gender);
        const ageGroupCode = normalizeAgeGroupCode(
          merged.ageGroup,
          merged.ageRange,
          merged.socialRole
        );
        merged.ttsActingPrompt = buildTtsActingPrompt({
          genderCode,
          ageGroupCode,
          ageRange: merged.ageRange,
          socialRole: merged.socialRole,
          toneStyle: merged.toneStyle || merged.defaultTone,
        });
      }
      nextChar = merged;
    }

    const nextChars = currentChars.map((ch) => (ch.id === id ? nextChar : ch));
    setCharacters(nextChars);

    let nextLines = lines;
    if (patch.name !== undefined) {
      nextLines = lines.map((line) =>
        line.characterId === id ? { ...line, characterName: patch.name! } : line
      );
      setLines(nextLines);
    }

    const voiceOrDeliveryChanged =
      genderOrAgeChanged ||
      patch.voiceId !== undefined ||
      patch.toneStyle !== undefined ||
      patch.defaultTone !== undefined ||
      patch.socialRole !== undefined ||
      patch.ageRange !== undefined ||
      patch.actingDirection !== undefined;

    if (voiceOrDeliveryChanged) {
      const affectedLineIds = new Set(
        lines.filter((line) => line.characterId === id).map((line) => line.id)
      );
      if (affectedLineIds.size > 0) {
        setLineTimingMetrics((prev) => {
          let changed = false;
          const next = { ...prev };
          for (const lineId of affectedLineIds) {
            if (next[lineId]) {
              delete next[lineId];
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      }
    }

    // Live sync into active IndexedDB history take ONLY when its scriptSnapshot genuinely matches the current script
    if (
      activeRecord &&
      activeRecord.scriptSnapshot.characters.some((c) => c.id === id) &&
      activeRecord.scriptSnapshot.lines.some((sl) => nextLines.some((l) => l.id === sl.id))
    ) {
      const updatedSnapshot = cloneScriptSnapshot({
        ...activeRecord.scriptSnapshot,
        voiceMode,
        scriptTitle,
        contextSummary,
        relationshipSummary: relationshipSummary || undefined,
        characters: nextChars,
        lines: nextLines,
      });
      setHistory((prev) =>
        prev.map((item) =>
          item.id === activeRecord.id
            ? { ...item, scriptSnapshot: updatedSnapshot }
            : item
        )
      );
      void updateRecordingScriptSnapshotInDb(activeRecord.id, updatedSnapshot);
    }
  };

  // Preview single character voice (or direct voice card in Step 2 gallery) with RAM AudioBlob cache
  const handlePreviewCharacterVoice = async (
    char: CharacterProfile,
    voiceOverrideId?: GeminiVoiceId
  ) => {
    const effectiveVoiceId = voiceOverrideId || char.voiceId;
    const isSamePlaying =
      playingPreviewCharacterId === char.id &&
      (!voiceOverrideId || playingVoiceId === effectiveVoiceId);

    if (isSamePlaying) {
      previewPlayer.stop();
      setPlayingPreviewCharacterId(null);
      setPlayingVoiceId(null);
      setPlayingAudioKey(null);
      return;
    }
    if (!(await ensureActionAllowed())) return;

    previewPlayer.stop();
    pauseWaveformPlayer();
    setPlayingAudioKey(null);
    setPlayingPreviewCharacterId(null);
    setPlayingVoiceId(null);

    const previewChar: CharacterProfile =
      voiceOverrideId && voiceOverrideId !== char.voiceId
        ? { ...char, voiceId: voiceOverrideId }
        : char;
    const greeting = resolveCharacterPreviewGreeting(previewChar);

    // Check browser memory cache first — zero Gemini API calls on repeat previews!
    const cached = voicePreviewCache.get(effectiveVoiceId, greeting);
    if (cached) {
      setPlayingPreviewCharacterId(char.id);
      setPlayingVoiceId(effectiveVoiceId);
      previewPlayer.playBuffer(`char:${char.id}:${effectiveVoiceId}`, cached.buffer, {
        loop: false,
        volume: 0.95,
        onEnded: () => {
          setPlayingPreviewCharacterId(null);
          setPlayingVoiceId(null);
        },
      });
      pushToast(
        'info',
        `Đang phát giọng ${effectiveVoiceId} từ bộ nhớ tạm`,
        'Phát trực tiếp từ âm thanh đã lưu — không tốn lượt gọi mới.'
      );
      return;
    }

    setPreviewingCharacterId(char.id);
    setPreviewingVoiceId(effectiveVoiceId);
    clearFailedAction();
    try {
      const style = buildSpeechStylePrompt(previewChar, 'Thân thiện');
      const res = await synthesizeSingleLineTts({
        text: greeting,
        voiceName: effectiveVoiceId,
        gender: previewChar.gender,
        style,
        ttsModel: mixerSettings.ttsModel,
      });
      recordUsedTtsModel(res.modelUsed, res.autoFallbackUsed, res.fallbackReason);

      const blob = base64GeminiAudioToWavBlob(res.audioBase64, res.mimeType, res.sampleRate);
      const buffer = decodeBase64GeminiAudio(res.audioBase64, res.sampleRate);
      const entry = voicePreviewCache.set(effectiveVoiceId, greeting, blob, buffer);
      setCachedPreviewKeys((prev) => {
        const next = new Set(prev);
        next.add(entry.cacheKey);
        return next;
      });

      setPlayingPreviewCharacterId(char.id);
      setPlayingVoiceId(effectiveVoiceId);
      previewPlayer.playBuffer(`char:${char.id}:${effectiveVoiceId}`, buffer, {
        loop: false,
        volume: 0.95,
        onEnded: () => {
          setPlayingPreviewCharacterId(null);
          setPlayingVoiceId(null);
        },
      });
    } catch (err) {
      reportApiError(`Không thể nghe thử giọng ${effectiveVoiceId}`, err, () => {
        void handlePreviewCharacterVoice(char, voiceOverrideId);
      });
    } finally {
      setPreviewingCharacterId(null);
      setPreviewingVoiceId(null);
    }
  };

  // Preview a single dialogue line from Step 3 (RAM cache -> IndexedDB cache -> on-demand single-line TTS)
  const handlePreviewDialogueLine = async (line: DialogueLine) => {
    if (playingLineId === line.id) {
      previewPlayer.stop();
      setPlayingLineId(null);
      setPlayingAudioKey(null);
      return;
    }

    const cleanText = sanitizeTtsText(line.khmerText) || line.khmerText.trim();
    if (!cleanText || !hasPronounceableContent(cleanText)) {
      pushToast(
        'warning',
        'Câu thoại chưa có chữ Khmer',
        'Vui lòng nhập lời thoại tiếng Khmer trước khi nghe thử.'
      );
      return;
    }

    previewPlayer.stop();
    pauseWaveformPlayer();
    setPlayingAudioKey(null);
    setPlayingPreviewCharacterId(null);
    setPlayingLineId(null);

    const resolved = resolveLineEffectiveVoice(line, voiceMode, visibleCharacters);
    const voiceProfileStyle = resolveCharacterLiveActingPrompt(resolved.character);
    const segCacheKey = buildTtsSegmentCacheKey({
      khmerText: line.khmerText,
      voiceName: resolved.voiceId,
      speakingRate: mixerSettings.playbackSpeed,
      ttsModel: mixerSettings.ttsModel,
      emotion: line.emotion,
      actingNote: line.actingNote,
      voiceProfileStyle,
    });
    const persistentCacheKey = buildPersistentTtsCacheKey({
      khmerText: line.khmerText,
      voiceName: resolved.voiceId,
      ttsModel: mixerSettings.ttsModel,
      emotion: line.emotion,
      actingNote: line.actingNote,
      voiceProfileStyle,
    });

    const isAdminUser = Boolean(
      currentUserRef.current && evaluateCommercialAccess(currentUserRef.current).isAdmin
    );

    const playResolvedBuffer = (buffer: AudioBuffer) => {
      setPlayingLineId(line.id);
      previewPlayer.playBuffer(`line:${line.id}`, buffer, {
        loop: false,
        volume: 0.96,
        onEnded: () => setPlayingLineId((curr) => (curr === line.id ? null : curr)),
      });
    };

    // 1. RAM LRU cache hit
    const cachedRam = synthesizedLineCacheRef.current.get(segCacheKey);
    if (cachedRam) {
      playResolvedBuffer(cachedRam.buffer);
      return;
    }

    // 2. Persistent IndexedDB cache hit
    const cachedIdb = await getCachedTtsAudioFromDb(persistentCacheKey);
    if (cachedIdb) {
      try {
        const decoded = decodeArrayBufferGeminiAudio(
          cachedIdb.audioBufferBytes,
          cachedIdb.sampleRate
        );
        synthesizedLineCacheRef.current.set(segCacheKey, decoded, cachedIdb.modelUsed);
        setCachedLineKeys((prev) => {
          const next = new Set(prev);
          next.add(segCacheKey);
          return next;
        });
        setCacheRevision((n) => n + 1);
        playResolvedBuffer(decoded);
        return;
      } catch {
        // Corrupt cache entry -> synthesize cleanly below
      }
    }

    // 3. On-demand single-line TTS (persisted to both RAM & IndexedDB so full Render reuses it!)
    if (!(await ensureActionAllowed())) return;

    setPreviewingLineId(line.id);
    clearFailedAction();
    try {
      const style = buildSpeechStylePrompt(
        resolved.character,
        line.emotion,
        line.actingNote
      );
      const effectivePreviewTtsModel: TtsModelId =
        mixerSettings.ttsModel === 'auto'
          ? (pinnedTtsModelRef.current ??
            (pinnedTtsModelRef.current =
              AUTO_VIDEO_TTS_ROTATION[
                videoTtsModelRotationRef.current++ % AUTO_VIDEO_TTS_ROTATION.length
              ]))
          : mixerSettings.ttsModel;
      const res = await synthesizeSingleLineTts({
        text: cleanText,
        voiceName: resolved.voiceId,
        gender: resolved.character.gender,
        style,
        ttsModel: effectivePreviewTtsModel,
        preferFlashTts: false,
      });
      if (
        mixerSettings.ttsModel === 'auto' &&
        res.modelUsed &&
        TTS_MODEL_OPTIONS.some((opt) => opt.id === res.modelUsed && opt.id !== 'auto')
      ) {
        pinnedTtsModelRef.current = res.modelUsed as TtsModelId;
      }
      recordUsedTtsModel(res.modelUsed, res.autoFallbackUsed, res.fallbackReason);

      const rawDecoded = decodeBase64GeminiAudio(res.audioBase64, res.sampleRate);
      const trimmedBuffer = trimAudioBufferSilence(rawDecoded, { threshold: 0.01 });
      const trimmedWavBytes = await encodeWav16BitPcmAsync(
        [trimmedBuffer.getChannelData(0)],
        trimmedBuffer.sampleRate
      );
      synthesizedLineCacheRef.current.set(segCacheKey, trimmedBuffer, res.modelUsed);
      setCachedLineKeys((prev) => {
        const next = new Set(prev);
        next.add(segCacheKey);
        return next;
      });
      setCacheRevision((n) => n + 1);
      void saveCachedTtsAudioToDb(
        persistentCacheKey,
        trimmedWavBytes,
        trimmedBuffer.sampleRate,
        res.modelUsed
      );

      playResolvedBuffer(trimmedBuffer);
      if (isAdminUser) {
        pushToast(
          'success',
          `Đang phát câu thoại (${resolved.voiceId})`,
          'Đã lưu vào bộ nhớ đệm — lần xuất bản hoàn chỉnh sẽ tái sử dụng không tốn thêm lượt API.'
        );
      }
    } catch (err) {
      reportApiError('Không thể nghe thử câu thoại này', err, () => {
        void handlePreviewDialogueLine(line);
      });
    } finally {
      setPreviewingLineId((curr) => (curr === line.id ? null : curr));
    }
  };

  const handleSelectStudioStep = (step: StudioStepNumber) => {
    setWorkspaceView('studio');
    if (step === 1 && isStep1Collapsed) {
      setIsStep1Collapsed(false);
    }
    setActiveStep(step);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleClearAllStudioCache = async () => {
    const isRenderingNow =
      progress.stage === 'synthesizing' || progress.stage === 'mixing';
    if (
      isAnalyzingMediaRef.current ||
      isRenderingNow ||
      isExportingVideo ||
      isRunningAutoPilotRef.current
    ) {
      pushToast(
        'warning',
        'Đang có tác vụ xử lý',
        'Vui lòng đợi tác vụ hiện tại hoàn tất trước khi xóa bộ nhớ đệm.'
      );
      return;
    }

    setIsClearingCache(true);
    try {
      previewPlayer.stop();
      setPlayingAudioKey(null);
      setPlayingPreviewCharacterId(null);
      setPlayingLineId(null);
      setPreviewingLineId(null);
      setPlayingVoiceId(null);
      setPreviewingVoiceId(null);

      const clearedDb = await clearAllStudioCacheFromDb();
      const clearedRamVoices = synthesizedLineCacheRef.current.size;
      synthesizedLineCacheRef.current.clear();
      setCachedLineKeys(new Set());

      voicePreviewCache.clear();
      setCachedPreviewKeys(new Set());

      clearInstrumentalTrackCache();
      clearDecodedAudioCache();
      clearDiscoveredModelsCache();
      clearSessionTimeoutDeprioritizedModels();
      clearSessionZeroQuotaDeprioritizedModels();
      setLineTimingMetrics({});
      preparedMediaCacheRef.current = null;
      visualKeyframesCacheRef.current = null;
      pinnedTtsModelRef.current = null;
      setCacheRevision((n) => n + 1);

      const isAdminUser = Boolean(
        currentUserRef.current && evaluateCommercialAccess(currentUserRef.current).isAdmin
      );

      addDiagnosticLog({
        level: 'info',
        category: 'system',
        message: 'Người dùng đã xóa toàn bộ bộ nhớ đệm (Cache)',
        detail: `IndexedDB analysis=${clearedDb.clearedAnalysis}, tts=${clearedDb.clearedTts}, RAM voices=${clearedRamVoices}`,
      });

      setIsClearCacheModalOpen(false);
      pushToast(
        'success',
        'Đã xóa sạch bộ nhớ đệm (Cache)',
        isAdminUser
          ? `Đã dọn ${clearedDb.clearedAnalysis} phân tích, ${Math.max(clearedDb.clearedTts, clearedRamVoices)} giọng TTS, tách nền & nghe thử. Lịch sử bản thu và API Key giữ nguyên.`
          : 'Dữ liệu tạm đã được làm mới hoàn toàn. Tài khoản, kịch bản hiện tại và lịch sử bản thu vẫn được giữ nguyên.'
      );
    } catch (err) {
      pushToast(
        'error',
        'Không thể xóa bộ nhớ đệm',
        err instanceof Error ? err.message : 'Vui lòng thử lại sau.'
      );
    } finally {
      setIsClearingCache(false);
    }
  };

  // Dialogue Line CRUD
  const handleAddLine = () => {
    const defaultChar =
      voiceMode === 'single'
        ? visibleCharacters[0]
        : visibleCharacters[lines.length % visibleCharacters.length];
    const newLine: DialogueLine = {
      id: `line_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      characterId: defaultChar?.id ?? 'char_1',
      characterName: defaultChar?.name ?? 'Nhân vật 1',
      khmerText: '',
      vietnameseMeaning: '',
      emotion: 'Tự nhiên',
      actingNote: '',
      voiceOverride: '',
    };
    setLines((prev) => [...prev, newLine]);
  };

  const handleUpdateLine = (id: string, patch: Partial<DialogueLine>) => {
    setLines((prev) => prev.map((l) => (l.id === id ? { ...l, ...patch } : l)));
    const speechChanged =
      patch.khmerText !== undefined ||
      patch.characterId !== undefined ||
      patch.voiceOverride !== undefined ||
      patch.emotion !== undefined ||
      patch.actingNote !== undefined;
    if (speechChanged) {
      setLineTimingMetrics((prev) => {
        if (!prev[id]) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
    }
  };

  const handleDeleteLine = (id: string) => {
    setLines((prev) => prev.filter((l) => l.id !== id));
    setLineTimingMetrics((prev) => {
      if (!prev[id]) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
  };

  const handleMoveLine = (index: number, direction: 'up' | 'down') => {
    const target = direction === 'up' ? index - 1 : index + 1;
    setLines((prev) => reorderList(prev, index, target));
  };

  // Built-in & Custom BGM Audition
  const handleAuditionBgm = async (bgmId: string) => {
    const key = `bgm:${bgmId}`;
    if (playingAudioKey === key) {
      previewPlayer.stop();
      setPlayingAudioKey(null);
      return;
    }

    setUploadError(null);
    pauseWaveformPlayer();
    setPlayingPreviewCharacterId(null);
    try {
      const custom = customBgmList.find((c) => c.id === bgmId);
      const buffer = custom
        ? custom.buffer
        : await getBuiltinBgmBuffer(bgmId as BuiltinBgmId);
      if (!buffer) return;
      setPlayingAudioKey(key);
      previewPlayer.playBuffer(key, buffer, {
        loop: true,
        volume: Math.max(0.15, (mixerSettings.bgmVolume / 100) * 0.75),
        onEnded: () => setPlayingAudioKey(null),
      });
    } catch (err) {
      setUploadError(
        err instanceof Error ? err.message : 'Không thể phát thử nhạc nền này.'
      );
    }
  };

  // Custom Audio Upload Handlers
  const handleUploadBgm = async (file: File) => {
    setUploadError(null);
    try {
      const buffer = await decodeUploadedAudioFile(file);
      const asset: CustomAudioAsset = {
        id: `custom_bgm_${Date.now()}`,
        name: file.name,
        duration: buffer.duration,
        buffer,
      };
      setCustomBgmList((prev) => [...prev, asset]);
      setMixerSettings((prev) => ({ ...prev, bgmSelection: asset.id }));
      pushToast('success', 'Đã tải nhạc nền mới', file.name);
    } catch {
      setUploadError(
        `Không thể giải mã file nhạc nền "${file.name}". Vui lòng chọn file MP3 hoặc WAV hợp lệ.`
      );
    }
  };

  // Full Render & Mix Pipeline — Multi-Key Parallel Pool + Segment RAM Cache + Ultra-Fast OfflineAudioContext
  const handleRenderMix = async (overrides?: {
    voiceMode?: VoiceMode;
    characters?: CharacterProfile[];
    lines?: DialogueLine[];
    scriptTitle?: string;
    contextSummary?: string;
    relationshipSummary?: string;
    videoTimeSync?: boolean;
    mediaFile?: File | null;
    mediaDurationSec?: number | null;
    isAutoPilot?: boolean;
    translateMs?: number;
    analysisApiCalls?: number;
    analysisCacheHit?: boolean;
  }): Promise<
    | {
        ok: true;
        record: StoredRecordingRecord;
        ttsMs: number;
        mixMs: number;
        cacheHits: number;
        totalLines: number;
        concurrencyUsed: number;
        apiCallsUsed: number;
        apiCallsSaved: number;
        savedByCache: number;
        savedByMerge: number;
        savedBySkipEmpty: number;
        analysisCacheHit: boolean;
        mergedTtsGroups: number;
        lineTimingMetrics: Record<string, LineTimingMetrics>;
      }
    | { ok: false; errorMessage?: string; pauseReason?: string }
  > => {
    if (!(await ensureActionAllowed())) {
      return {
        ok: false,
        errorMessage:
          mediaErrorRef.current ||
          'Tài khoản chưa đủ điều kiện hoặc chưa cấu hình Gemini API Key cá nhân.',
      };
    }

    const effectiveVoiceMode = overrides?.voiceMode ?? voiceMode;
    const effectiveAllChars = overrides?.characters ?? characters;
    const effectiveVisibleChars = getVisibleCharactersForMode(
      effectiveAllChars,
      effectiveVoiceMode
    );
    const effectiveAllLines = overrides?.lines ?? lines;
    const effectiveValidLines = effectiveAllLines.filter(
      (l) => l.khmerText.trim().length > 0
    );
    const effectiveScriptTitle = overrides?.scriptTitle ?? scriptTitle;
    const effectiveContextSummary = overrides?.contextSummary ?? contextSummary;
    const effectiveRelationshipSummary =
      overrides?.relationshipSummary ?? relationshipSummary;
    const effectiveMediaFile =
      overrides?.mediaFile !== undefined ? overrides.mediaFile : mediaFile;
    const effectiveMediaDurationSec =
      overrides?.mediaDurationSec !== undefined
        ? overrides.mediaDurationSec
        : mediaDurationSec;
    const effectiveMixerSettings: MixerSettings =
      overrides?.videoTimeSync !== undefined
        ? { ...mixerSettings, videoTimeSync: overrides.videoTimeSync }
        : mixerSettings;

    if (effectiveValidLines.length === 0) {
      const emptyMsg = 'Chưa có nội dung lời thoại tiếng Khmer.';
      setProgress({
        stage: 'error',
        message: 'Chưa có nội dung lời thoại tiếng Khmer',
        detail: 'Vui lòng nhập hoặc dịch ít nhất 1 đoạn thoại có chữ Khmer trước khi tạo bản thu.',
      });
      return { ok: false, errorMessage: emptyMsg };
    }

    previewPlayer.stop();
    pauseWaveformPlayer();
    setPlayingAudioKey(null);
    setPlayingPreviewCharacterId(null);

    ttsRenderAbortRef.current?.abort();
    const renderAbortController = new AbortController();
    ttsRenderAbortRef.current = renderAbortController;
    const renderSignal = renderAbortController.signal;

    const renderStartedAt = performance.now();
    const voiceSegments: MixVoiceSegment[] = [];
    const { strategy } = estimateTtsApiCalls({
      voiceMode: effectiveVoiceMode,
      synthesisMode: effectiveMixerSettings.synthesisMode,
      validLines: effectiveValidLines,
      visibleCharacters: effectiveVisibleChars,
      videoTimeSync: effectiveMixerSettings.videoTimeSync,
      cachedKeys: cachedLineKeys,
      ttsModel: effectiveMixerSettings.ttsModel,
      speakingRate: effectiveMixerSettings.playbackSpeed,
      mergeAdjacentTtsEnabled,
    });
    let modelUsed = '';
    let cacheHits = 0;
    let concurrencyUsed = 1;
    let ttsApiCallsUsed = 0;
    let savedByMerge = 0;
    let savedBySkipEmpty = 0;
    let mergedTtsGroupsCount = 0;
    const groupLineIdsBySegmentId = new Map<string, string[]>();

    // Start Smart Vocal Removal (Demucs / Browser DSP) IN PARALLEL with TTS synthesis so total wait time drops by 30-50%!
    interface ParallelVocalRemovalOutcome {
      originalVideoAudioBuffer: AudioBuffer | null;
      rawOriginalAudioBufferForVad: AudioBuffer | null;
      instrumentalMode?: InstrumentalMode;
      speechOnlySkipped?: boolean;
      demucsRateLimited?: boolean;
      fallbackReason?: string;
      effectiveVocalRemovalMode?: 'auto' | 'demucs' | 'browser';
      error?: unknown;
    }

    const parallelVocalRemovalPromise: Promise<ParallelVocalRemovalOutcome> | null =
      effectiveMediaFile && effectiveMixerSettings.keepOriginalVideoAudio === true
        ? (async (): Promise<ParallelVocalRemovalOutcome> => {
            const effectiveVocalRemovalMode = effectiveMixerSettings.vocalRemovalMode ?? 'auto';
            try {
              const decodedOriginal = await getOrDecodeCachedAudioBuffer(effectiveMediaFile);
              if (renderSignal.aborted) {
                return {
                  originalVideoAudioBuffer: null,
                  rawOriginalAudioBufferForVad: null,
                  effectiveVocalRemovalMode,
                };
              }
              const precomputedSpeechMasks: Array<{ start: number; end: number }> = [];
              for (const line of effectiveValidLines) {
                const startSec = parseTimestampToSeconds(line.startTime);
                const endSec = parseTimestampToSeconds(line.endTime);
                if (
                  typeof startSec === 'number' &&
                  typeof endSec === 'number' &&
                  Number.isFinite(startSec) &&
                  Number.isFinite(endSec) &&
                  endSec > startSec
                ) {
                  precomputedSpeechMasks.push({ start: startSec, end: endSec });
                }
              }

              const extracted = await extractInstrumentalTrack(effectiveMediaFile, decodedOriginal, {
                preferAiDemucs: effectiveVocalRemovalMode !== 'browser',
                vocalRemovalMode: effectiveVocalRemovalMode,
                speechMasks: precomputedSpeechMasks,
                hasVocalRemovalApi,
                signal: renderSignal,
              });
              if (renderSignal.aborted) {
                return {
                  originalVideoAudioBuffer: null,
                  rawOriginalAudioBufferForVad: null,
                  effectiveVocalRemovalMode,
                };
              }
              return {
                originalVideoAudioBuffer: extracted.buffer,
                rawOriginalAudioBufferForVad: decodedOriginal,
                instrumentalMode: extracted.mode,
                speechOnlySkipped: extracted.speechOnlySkipped,
                demucsRateLimited: extracted.demucsRateLimited,
                fallbackReason: extracted.fallbackReason,
                effectiveVocalRemovalMode,
              };
            } catch (decodeErr) {
              return {
                originalVideoAudioBuffer: null,
                rawOriginalAudioBufferForVad: null,
                effectiveVocalRemovalMode,
                error: decodeErr,
              };
            }
          })().catch(() => ({
            originalVideoAudioBuffer: null,
            rawOriginalAudioBufferForVad: null,
          }))
        : null;

    try {
      if (strategy === 'single_combined') {
        const firstResolved = resolveLineEffectiveVoice(
          effectiveValidLines[0],
          effectiveVoiceMode,
          effectiveVisibleChars
        );
        const masterCacheKey = buildCombinedMasterAudioCacheKey({
          strategy: 'single_combined',
          voiceMode: effectiveVoiceMode,
          validLines: effectiveValidLines,
          visibleCharacters: effectiveVisibleChars,
          ttsModel: effectiveMixerSettings.ttsModel,
        });
        const cachedMaster = synthesizedLineCacheRef.current.get(masterCacheKey);
        const idbMaster = cachedMaster ? null : await getCachedTtsAudioFromDb(masterCacheKey);
        let buffer: AudioBuffer;

        if (cachedMaster || idbMaster) {
          cacheHits = effectiveValidLines.length;
          savedByMerge = Math.max(0, effectiveValidLines.length - 1);
          recordApiQuotaEvent({ provider: 'cacheHit', outcome: 'ok' });
          modelUsed = cachedMaster?.modelUsed || idbMaster?.modelUsed || effectiveMixerSettings.ttsModel;
          buffer = cachedMaster
            ? cachedMaster.buffer
            : decodeArrayBufferGeminiAudio(idbMaster!.audioBufferBytes, idbMaster!.sampleRate);
          if (!cachedMaster && idbMaster) {
            synthesizedLineCacheRef.current.set(masterCacheKey, buffer, modelUsed);
          }
          setProgress({
            stage: 'synthesizing',
            message: 'Tái sử dụng giọng đọc từ Cache — 0 lượt gọi API...',
            currentStep: 1,
            totalSteps: 1,
          });
        } else {
          savedByMerge = Math.max(0, effectiveValidLines.length - 1);
          setProgress({
            stage: 'synthesizing',
            message: `Đang gộp ${effectiveValidLines.length} đoạn vào 1 lượt gọi API (${firstResolved.character.name} — ${firstResolved.voiceId})...`,
            currentStep: 1,
            totalSteps: 1,
          });

          const combinedText = effectiveValidLines.map((l) => l.khmerText.trim()).join('\n\n');
          const style = buildCombinedSingleSpeakerStyle(
            firstResolved.character,
            effectiveValidLines
          );

          const res = await synthesizeSingleLineTts({
            text: combinedText,
            voiceName: firstResolved.voiceId,
            gender: firstResolved.character.gender,
            style,
            ttsModel: effectiveMixerSettings.ttsModel,
            signal: renderSignal,
          });
          ttsApiCallsUsed += 1;
          recordUsedTtsModel(res.modelUsed, res.autoFallbackUsed, res.fallbackReason);
          modelUsed = res.modelUsed;
          buffer = decodeBase64GeminiAudio(res.audioBase64, res.sampleRate);

          const resolvedMasterKey = buildCombinedMasterAudioCacheKey({
            strategy: 'single_combined',
            voiceMode: effectiveVoiceMode,
            validLines: effectiveValidLines,
            visibleCharacters: effectiveVisibleChars,
            ttsModel:
              res.modelUsed &&
              TTS_MODEL_OPTIONS.some((opt) => opt.id === res.modelUsed)
                ? (res.modelUsed as TtsModelId)
                : effectiveMixerSettings.ttsModel,
          });
          const keysToCache =
            resolvedMasterKey === masterCacheKey
              ? [masterCacheKey]
              : [masterCacheKey, resolvedMasterKey];
          const rawBytes = base64ToArrayBuffer(res.audioBase64);
          for (const k of keysToCache) {
            synthesizedLineCacheRef.current.set(k, buffer, res.modelUsed);
            void saveCachedTtsAudioToDb(k, rawBytes, res.sampleRate, res.modelUsed);
          }
          setCachedLineKeys((prev) => {
            if (keysToCache.every((k) => prev.has(k))) return prev;
            const next = new Set(prev);
            for (const k of keysToCache) next.add(k);
            return next;
          });
        }

        voiceSegments.push({
          id: 'single_combined_master',
          buffer,
        });
      } else if (strategy === 'dual_multispeaker') {
        const masterCacheKey = buildCombinedMasterAudioCacheKey({
          strategy: 'dual_multispeaker',
          voiceMode: effectiveVoiceMode,
          validLines: effectiveValidLines,
          visibleCharacters: effectiveVisibleChars,
          ttsModel: effectiveMixerSettings.ttsModel,
        });
        const cachedMaster = synthesizedLineCacheRef.current.get(masterCacheKey);
        const idbMaster = cachedMaster ? null : await getCachedTtsAudioFromDb(masterCacheKey);
        let buffer: AudioBuffer;

        if (cachedMaster || idbMaster) {
          cacheHits = effectiveValidLines.length;
          savedByMerge = Math.max(0, effectiveValidLines.length - 1);
          recordApiQuotaEvent({ provider: 'cacheHit', outcome: 'ok' });
          modelUsed = cachedMaster?.modelUsed || idbMaster?.modelUsed || effectiveMixerSettings.ttsModel;
          buffer = cachedMaster
            ? cachedMaster.buffer
            : decodeArrayBufferGeminiAudio(idbMaster!.audioBufferBytes, idbMaster!.sampleRate);
          if (!cachedMaster && idbMaster) {
            synthesizedLineCacheRef.current.set(masterCacheKey, buffer, modelUsed);
          }
          setProgress({
            stage: 'synthesizing',
            message: 'Tái sử dụng hội thoại 2 vai từ Cache — 0 lượt gọi API...',
            currentStep: 1,
            totalSteps: 1,
          });
        } else {
          savedByMerge = Math.max(0, effectiveValidLines.length - 1);
          setProgress({
            stage: 'synthesizing',
            message: 'Đang gộp hội thoại 2 nhân vật vào 1 lượt gọi Multi-Speaker...',
            currentStep: 1,
            totalSteps: 1,
          });

          const char1 = effectiveVisibleChars[0];
          const char2 = effectiveVisibleChars[1];
          const speaker1Label = char1.name.trim() || 'Nhân vật 1';
          const speaker2Label =
            char2.name.trim() &&
            char2.name.trim().toLowerCase() !== speaker1Label.toLowerCase()
              ? char2.name.trim()
              : `${char2.name.trim() || 'Nhân vật'} 2`;

          const payloadLines = effectiveValidLines.map((line) => {
            const resolved = resolveLineEffectiveVoice(line, 'dual', effectiveVisibleChars);
            const speakerLabel =
              resolved.character.id === char2.id ? speaker2Label : speaker1Label;
            return {
              speaker: speakerLabel,
              text: line.khmerText.trim(),
              style: buildSpeechStylePrompt(resolved.character, line.emotion, line.actingNote),
            };
          });

          const res = await synthesizeMultiSpeakerTts({
            lines: payloadLines,
            speakers: [
              { speaker: speaker1Label, voiceName: char1.voiceId, gender: char1.gender },
              { speaker: speaker2Label, voiceName: char2.voiceId, gender: char2.gender },
            ],
            ttsModel: effectiveMixerSettings.ttsModel,
            signal: renderSignal,
          });
          ttsApiCallsUsed += 1;
          recordUsedTtsModel(res.modelUsed, res.autoFallbackUsed, res.fallbackReason);
          modelUsed = res.modelUsed;
          buffer = decodeBase64GeminiAudio(res.audioBase64, res.sampleRate);

          const resolvedMasterKey = buildCombinedMasterAudioCacheKey({
            strategy: 'dual_multispeaker',
            voiceMode: effectiveVoiceMode,
            validLines: effectiveValidLines,
            visibleCharacters: effectiveVisibleChars,
            ttsModel:
              res.modelUsed &&
              TTS_MODEL_OPTIONS.some((opt) => opt.id === res.modelUsed)
                ? (res.modelUsed as TtsModelId)
                : effectiveMixerSettings.ttsModel,
          });
          const keysToCache =
            resolvedMasterKey === masterCacheKey
              ? [masterCacheKey]
              : [masterCacheKey, resolvedMasterKey];
          const rawBytes = base64ToArrayBuffer(res.audioBase64);
          for (const k of keysToCache) {
            synthesizedLineCacheRef.current.set(k, buffer, res.modelUsed);
            void saveCachedTtsAudioToDb(k, rawBytes, res.sampleRate, res.modelUsed);
          }
          setCachedLineKeys((prev) => {
            if (keysToCache.every((k) => prev.has(k))) return prev;
            const next = new Set(prev);
            for (const k of keysToCache) next.add(k);
            return next;
          });
        }

        voiceSegments.push({
          id: 'dual_multispeaker_master',
          buffer,
        });
      } else {
        // Segmented / Video Time-Sync mode:
        // Per-line RAM & IndexedDB Cache check FIRST -> Smart Batch TTS + Guided RMS Silence Auto-Split ->
        // Write back individual trimmed WAV slices to per-line cache + automatic Batch Fallback.
        const activeTtsModel: TtsModelId = effectiveMixerSettings.ttsModel;
        const activeSpeakingRate = effectiveMixerSettings.playbackSpeed;

        const totalLinesCount = effectiveValidLines.length;
        const orderedSegments = new Array<MixVoiceSegment>(totalLinesCount);

        interface UncachedLineTtsTask {
          lineIndex: number;
          lineId: string;
          line: DialogueLine;
          speakerKey: string;
          khmerText: string;
          isShortExclamation: boolean;
          character: CharacterProfile;
          voiceId: CharacterProfile['voiceId'];
          gender: string;
          characterName: string;
          voiceProfileStyle: string;
          style: string;
          segCacheKey: string;
          persistentCacheKey: string;
          targetStartSec?: number;
          targetEndSec?: number;
        }

        interface SynthesizedLineOutcome {
          task: UncachedLineTtsTask;
          buffer: AudioBuffer;
          modelUsed: string;
          alreadyTrimmed: boolean;
        }

        const uncachedTasks: UncachedLineTtsTask[] = [];
        const skippedSilentLineNumbers: number[] = [];
        let reusedFromCache = 0;
        let pronounceableLineCount = 0;

        const computeFallbackSilenceSec = (
          startSec?: number | null,
          endSec?: number | null
        ): number => {
          if (
            typeof startSec === 'number' &&
            typeof endSec === 'number' &&
            endSec > startSec
          ) {
            return Math.max(0.4, Math.min(8, endSec - startSec));
          }
          return 1.2;
        };

        // 1. Check per-line Cache (RAM + IndexedDB) FIRST for every line in effectiveValidLines
        for (let i = 0; i < totalLinesCount; i++) {
          const line = effectiveValidLines[i];
          const targetStartSec = parseTimestampToSeconds(line.startTime);
          const targetEndSec = parseTimestampToSeconds(line.endTime);
          groupLineIdsBySegmentId.set(line.id, [line.id]);

          // Skip unpronounceable lines (stage notes like [nhạc], [cười], punctuation-only) with 0 API calls
          if (isSkippableTtsLine(line.khmerText) || !hasPronounceableContent(sanitizeTtsText(line.khmerText))) {
            savedBySkipEmpty += 1;
            orderedSegments[i] = {
              id: line.id,
              buffer: createSilentAudioBuffer(
                computeFallbackSilenceSec(targetStartSec, targetEndSec),
                24000
              ),
              targetStartSec,
              targetEndSec,
              alreadyTrimmed: true,
            };
            continue;
          }

          pronounceableLineCount += 1;
          const resolved = resolveLineEffectiveVoice(
            line,
            effectiveVoiceMode,
            effectiveVisibleChars
          );
          const voiceProfileStyle = resolveCharacterLiveActingPrompt(resolved.character);
          const isShortLine = isShortTtsExclamation(line.khmerText);

          const segCacheKey = buildTtsSegmentCacheKey({
            khmerText: line.khmerText,
            voiceName: resolved.voiceId,
            speakingRate: activeSpeakingRate,
            ttsModel: activeTtsModel,
            emotion: line.emotion,
            actingNote: line.actingNote,
            voiceProfileStyle,
          });
          const persistentCacheKey = buildPersistentTtsCacheKey({
            khmerText: line.khmerText,
            voiceName: resolved.voiceId,
            ttsModel: activeTtsModel,
            emotion: line.emotion,
            actingNote: line.actingNote,
            voiceProfileStyle,
          });

          // 1a) Fast RAM LRU Cache check
          const cachedSegment = synthesizedLineCacheRef.current.get(segCacheKey);
          if (cachedSegment) {
            reusedFromCache++;
            modelUsed = cachedSegment.modelUsed || modelUsed;
            orderedSegments[i] = {
              id: line.id,
              buffer: cachedSegment.buffer,
              targetStartSec,
              targetEndSec,
              alreadyTrimmed: true,
            };
            continue;
          }

          // 1b) Persistent IndexedDB LRU 300 Cache check (survives page reloads & BGM edits!)
          const cachedIdb = await getCachedTtsAudioFromDb(persistentCacheKey);
          if (cachedIdb) {
            try {
              const decodedBuf = decodeArrayBufferGeminiAudio(
                cachedIdb.audioBufferBytes,
                cachedIdb.sampleRate
              );
              synthesizedLineCacheRef.current.set(segCacheKey, decodedBuf, cachedIdb.modelUsed);
              reusedFromCache++;
              modelUsed = cachedIdb.modelUsed || modelUsed;
              orderedSegments[i] = {
                id: line.id,
                buffer: decodedBuf,
                targetStartSec,
                targetEndSec,
                alreadyTrimmed: true,
              };
              continue;
            } catch {
              // Corrupt cache entry -> synthesize cleanly below
            }
          }

          uncachedTasks.push({
            lineIndex: i,
            lineId: line.id,
            line,
            speakerKey: `${resolved.character.id}::${resolved.voiceId}`,
            khmerText: line.khmerText.trim(),
            isShortExclamation: isShortLine,
            character: resolved.character,
            voiceId: resolved.voiceId,
            gender: resolved.character.gender,
            characterName: resolved.character.name,
            voiceProfileStyle,
            style: buildSpeechStylePrompt(
              resolved.character,
              line.emotion,
              line.actingNote
            ),
            segCacheKey,
            persistentCacheKey,
            targetStartSec: targetStartSec ?? undefined,
            targetEndSec: targetEndSec ?? undefined,
          });
        }

        cacheHits = reusedFromCache;
        if (reusedFromCache > 0) {
          recordApiQuotaEvent({ provider: 'cacheHit', outcome: 'ok', count: reusedFromCache });
        }
        const activeLineTotal = Math.max(1, pronounceableLineCount);

        if (uncachedTasks.length === 0) {
          concurrencyUsed = 0;
          mergedTtsGroupsCount = reusedFromCache;
          setProgress({
            stage: 'synthesizing',
            message: `Tái sử dụng 100% Cache (${reusedFromCache}/${activeLineTotal} câu thoại) — 0 lượt API...`,
            currentStep: activeLineTotal,
            totalSteps: activeLineTotal,
          });
        } else {
          // 2. Group remaining uncached lines into speaker batches:
          //    - In 0-Key System Trial Pool mode, cap at maxBatchLines=3 & adjacent same-speaker lines only
          //      to minimize RMS split failures and avoid wasting double API calls (1 batch + N retries).
          const isSystemTrialPool = apiKeyStateRef.current.keys.length === 0;
          // Pin ONE consistent TTS model for all batches/lines of this script session (shared with single-line preview)
          // so tone/timbre never shifts between preview & full render, while spreading first-video load across all 3 Flash TTS models
          let pinnedVideoTtsModel: TtsModelId =
            activeTtsModel === 'auto'
              ? (pinnedTtsModelRef.current ??
                (pinnedTtsModelRef.current =
                  AUTO_VIDEO_TTS_ROTATION[
                    videoTtsModelRotationRef.current++ % AUTO_VIDEO_TTS_ROTATION.length
                  ]))
              : activeTtsModel;
          const syncPinnedVideoTtsModel = (resolvedModel?: string) => {
            if (
              resolvedModel &&
              TTS_MODEL_OPTIONS.some((opt) => opt.id === resolvedModel && opt.id !== 'auto')
            ) {
              if (resolvedModel !== pinnedVideoTtsModel) {
                pinnedVideoTtsModel = resolvedModel as TtsModelId;
              }
              if (activeTtsModel === 'auto') {
                pinnedTtsModelRef.current = resolvedModel as TtsModelId;
              }
            }
          };

          const useSpeakerBatching = mergeAdjacentTtsEnabled || isSystemTrialPool;
          const batchPlans: SpeakerBatchPlan<UncachedLineTtsTask>[] = useSpeakerBatching
            ? buildSpeakerBatchPlans(
                uncachedTasks,
                isSystemTrialPool
                  ? { maxBatchLines: 3, maxBatchChars: 260, adjacentOnly: true }
                  : undefined
              )
            : uncachedTasks.map((task, idx) => ({
                batchId: `tts_single_${idx + 1}_${task.lineId}`,
                speakerKey: task.speakerKey,
                tasks: [task],
                lineTexts: [task.khmerText],
                mergedBatchText: task.khmerText,
                isAllShortExclamations: task.isShortExclamation,
                savedCallsCount: 0,
              }));

          mergedTtsGroupsCount = batchPlans.length;
          let consecutiveBatchFailures = 0;
          let batchingDisabledForRender = false;

          const liveHealth = summarizePoolHealth(apiKeyStateRef.current, Date.now());
          const effectiveReadyCount = isSystemTrialPool
            ? Math.max(1, zeroConfigStatusRef.current?.poolKeyCount ?? liveHealth.ready)
            : liveHealth.ready;
          const concurrency = 1; // quotas are per project/model; key count is not capacity
          const launchStaggerMs = Math.max(2000, computeTrialAwareLaunchStaggerMs(effectiveReadyCount, isSystemTrialPool));
          concurrencyUsed = concurrency;
          sawRateLimitInRenderRef.current = false;
          let completedLines = reusedFromCache;
          let completedBatches = 0;
          const newlyCachedKeys: string[] = [];

          const storeSliceToPerLineCache = (
            task: UncachedLineTtsTask,
            sliceBuffer: AudioBuffer,
            usedModel: string
          ) => {
            const effectiveModelName = usedModel || activeTtsModel;
            const resolvedCacheKey = buildTtsSegmentCacheKey({
              khmerText: task.khmerText,
              voiceName: task.voiceId,
              speakingRate: activeSpeakingRate,
              ttsModel: effectiveModelName,
              emotion: task.line.emotion,
              actingNote: task.line.actingNote,
              voiceProfileStyle: task.voiceProfileStyle,
            });
            const ramKeys =
              resolvedCacheKey === task.segCacheKey
                ? [task.segCacheKey]
                : [task.segCacheKey, resolvedCacheKey];

            for (const k of ramKeys) {
              synthesizedLineCacheRef.current.set(k, sliceBuffer, effectiveModelName);
              newlyCachedKeys.push(k);
            }

            // Offload trimmed individual mono channel 16-bit WAV encoding to DSP Web Worker for IndexedDB cache
            const resolvedPersistentKey = buildPersistentTtsCacheKey({
              khmerText: task.khmerText,
              voiceName: task.voiceId,
              ttsModel: effectiveModelName,
              emotion: task.line.emotion,
              actingNote: task.line.actingNote,
              voiceProfileStyle: task.voiceProfileStyle,
            });
            const primaryPersistentKey = task.persistentCacheKey;
            const sliceRate = sliceBuffer.sampleRate;
            void encodeWav16BitPcmAsync([sliceBuffer.getChannelData(0)], sliceRate).then(
              (wavBytes) => {
                void saveCachedTtsAudioToDb(
                  primaryPersistentKey,
                  wavBytes,
                  sliceRate,
                  effectiveModelName
                );
                if (resolvedPersistentKey !== primaryPersistentKey) {
                  void saveCachedTtsAudioToDb(
                    resolvedPersistentKey,
                    wavBytes,
                    sliceRate,
                    effectiveModelName
                  );
                }
              }
            );
          };

          const synthesizeIndividualLine = async (
            task: UncachedLineTtsTask,
            taskSignal?: AbortSignal
          ): Promise<SynthesizedLineOutcome> => {
            const activeSignal = taskSignal ?? renderSignal;
            try {
              const res = await synthesizeSingleLineTts({
                text: task.khmerText,
                voiceName: task.voiceId,
                gender: task.gender,
                style: task.style,
                ttsModel: pinnedVideoTtsModel,
                preferFlashTts: false,
                loadBalance: 'round_robin',
                signal: activeSignal,
              });
              ttsApiCallsUsed += 1;
              syncPinnedVideoTtsModel(res.modelUsed);
              recordUsedTtsModel(res.modelUsed, res.autoFallbackUsed, res.fallbackReason);
              const decoded = decodeBase64GeminiAudio(res.audioBase64, res.sampleRate);
              const trimmed = trimAudioBufferSilence(decoded, { threshold: 0.01 });
              storeSliceToPerLineCache(task, trimmed, res.modelUsed);

              return {
                task,
                buffer: trimmed,
                modelUsed: res.modelUsed,
                alreadyTrimmed: true,
              };
            } catch (lineErr) {
              if (isAbortError(lineErr) || activeSignal.aborted || renderSignal.aborted) {
                throw lineErr;
              }
              const isNonFatalEmptyTts =
                lineErr instanceof StudioApiError &&
                !lineErr.isRateLimit &&
                !lineErr.isInvalidKey &&
                !lineErr.isTransientOverload &&
                (lineErr.isTtsEmptyAudio || lineErr.status === 502);

              if (isNonFatalEmptyTts && activeLineTotal > 1) {
                skippedSilentLineNumbers.push(task.lineIndex + 1);
                return {
                  task,
                  buffer: createSilentAudioBuffer(
                    computeFallbackSilenceSec(task.targetStartSec, task.targetEndSec),
                    24000
                  ),
                  modelUsed: modelUsed || activeTtsModel,
                  alreadyTrimmed: true,
                };
              }
              throw lineErr;
            }
          };

          const isAdminRenderUser = currentUserRef.current?.role === 'admin';
          const plannedSavedByBatch = Math.max(0, uncachedTasks.length - batchPlans.length);
          const batchHint =
            mergeAdjacentTtsEnabled && plannedSavedByBatch > 0
              ? ` (${batchPlans.length} cụm gộp · dự kiến tiết kiệm ${plannedSavedByBatch} lượt)`
              : '';

          setProgress({
            stage: 'synthesizing',
            message: isAdminRenderUser
              ? `Đã tạo ${completedLines} / ${activeLineTotal} câu${batchHint} · ${concurrency} luồng`
              : `Đang tạo giọng lồng tiếng (${completedLines} / ${activeLineTotal} câu)...`,
            currentStep: completedLines,
            totalSteps: activeLineTotal,
          });

          // Helper: Parallel per-line fallback when a speaker batch fails split/empty or circuit-breaker trips
          const synthesizeBatchMembersFallback = async (
            tasks: UncachedLineTtsTask[],
            workerSignal: AbortSignal
          ): Promise<SynthesizedLineOutcome[]> => {
            if (concurrency > 1 && tasks.length > 1) {
              const subPool = await runAdaptiveParallelPool(
                tasks,
                async (memberTask, _i, subSignal) =>
                  synthesizeIndividualLine(memberTask, subSignal),
                {
                  initialConcurrency: Math.min(tasks.length, concurrency),
                  launchStaggerMs,
                  signal: workerSignal,
                  isRateLimitError: (err) =>
                    err instanceof StudioApiError
                      ? err.isRateLimit || err.status === 429
                      : false,
                }
              );
              return subPool.results;
            }
            const sequentialOutcomes: SynthesizedLineOutcome[] = [];
            for (const memberTask of tasks) {
              if (workerSignal.aborted || renderSignal.aborted) break;
              const itemOut = await synthesizeIndividualLine(memberTask, workerSignal);
              sequentialOutcomes.push(itemOut);
            }
            return sequentialOutcomes;
          };

          // 3. Execute speaker batches in parallel through runAdaptiveParallelPool
          const poolOutcome = await runAdaptiveParallelPool(
            batchPlans,
            async (batch, _batchIdx, workerSignal): Promise<SynthesizedLineOutcome[]> => {
              // Single-line batch -> synthesize directly without splitting overhead
              if (batch.tasks.length <= 1) {
                const singleOut = await synthesizeIndividualLine(batch.tasks[0], workerSignal);
                return [singleOut];
              }

              // Circuit-breaker: if 2 consecutive batches failed split/empty-audio, skip batching
              // for the rest of this render pass so we never waste double API calls (1 + N).
              if (batchingDisabledForRender) {
                return synthesizeBatchMembersFallback(batch.tasks, workerSignal);
              }

              const leadTask = batch.tasks[0];
              const batchStyle = buildCombinedSingleSpeakerStyle(
                leadTask.character,
                batch.tasks.map((t) => t.line)
              );

              let shouldFallbackToPerLine = false;
              let fallbackReason = '';

              try {
                const batchStartMs = performance.now();
                const res = await synthesizeSingleLineTts({
                  text: batch.mergedBatchText,
                  voiceName: leadTask.voiceId,
                  gender: leadTask.gender,
                  style: batchStyle,
                  ttsModel: pinnedVideoTtsModel,
                  preferFlashTts: false,
                  loadBalance: 'round_robin',
                  signal: workerSignal,
                });
                ttsApiCallsUsed += 1;
                syncPinnedVideoTtsModel(res.modelUsed);
                recordUsedTtsModel(res.modelUsed, res.autoFallbackUsed, res.fallbackReason);

                const batchBuffer = decodeBase64GeminiAudio(res.audioBase64, res.sampleRate);
                const splitResult = splitBatchAudioBufferIntoLineBuffers(
                  batchBuffer,
                  batch.lineTexts
                );

                if (
                  splitResult.splitValid &&
                  splitResult.buffers.length === batch.tasks.length
                ) {
                  consecutiveBatchFailures = 0;
                  const savedForThisBatch = batch.tasks.length - 1;
                  savedByMerge += savedForThisBatch;

                  addDiagnosticLog({
                    level: 'info',
                    category: 'tts',
                    message: `Đọc gộp & tự cắt cụm ${batch.tasks.length} câu (${leadTask.characterName}) thành công — tiết kiệm ${savedForThisBatch} lượt API`,
                    durationMs: Math.max(0, Math.round(performance.now() - batchStartMs)),
                    detail: `model=${res.modelUsed}, splitPoints=[${splitResult.splitPointsSec.join('s, ')}s]`,
                  });

                  const outcomes: SynthesizedLineOutcome[] = [];
                  for (let idx = 0; idx < batch.tasks.length; idx++) {
                    const memberTask = batch.tasks[idx];
                    const sliceBuffer = splitResult.buffers[idx];
                    storeSliceToPerLineCache(memberTask, sliceBuffer, res.modelUsed);
                    outcomes.push({
                      task: memberTask,
                      buffer: sliceBuffer,
                      modelUsed: res.modelUsed,
                      alreadyTrimmed: true,
                    });
                  }
                  return outcomes;
                }

                shouldFallbackToPerLine = true;
                fallbackReason = splitResult.reason || 'split_validation_failed';
              } catch (batchErr) {
                if (isAbortError(batchErr) || workerSignal.aborted || renderSignal.aborted) {
                  throw batchErr;
                }
                const isNonFatalBatchEmpty =
                  batchErr instanceof StudioApiError &&
                  !batchErr.isRateLimit &&
                  !batchErr.isInvalidKey &&
                  !batchErr.isTransientOverload &&
                  (batchErr.isTtsEmptyAudio || batchErr.status === 502);

                if (isNonFatalBatchEmpty) {
                  shouldFallbackToPerLine = true;
                  fallbackReason = batchErr.message || `HTTP ${batchErr.status}`;
                } else {
                  throw batchErr;
                }
              }

              // 4. Safe Batch Fallback: synthesize each member line (in parallel when concurrency > 1) so no dialogue is lost
              if (shouldFallbackToPerLine) {
                consecutiveBatchFailures += 1;
                if (consecutiveBatchFailures >= 2 && !batchingDisabledForRender) {
                  batchingDisabledForRender = true;
                  addDiagnosticLog({
                    level: 'warn',
                    category: 'tts',
                    message:
                      'Tự động tắt gộp cụm TTS cho phần còn lại của lần xuất này sau 2 cụm liên tiếp lỗi tách/rỗng audio để tránh lãng phí lượt API',
                    detail: `reason=${fallbackReason}`,
                  });
                } else {
                  addDiagnosticLog({
                    level: 'warn',
                    category: 'tts',
                    message: `Cụm ${batch.tasks.length} câu (${leadTask.characterName}) chuyển sang đọc lẻ từng câu dự phòng`,
                    detail: `reason=${fallbackReason}`,
                  });
                }

                return synthesizeBatchMembersFallback(batch.tasks, workerSignal);
              }

              return [];
            },
            {
              initialConcurrency: concurrency,
              launchStaggerMs,
              signal: renderSignal,
              getDynamicConcurrencyCap: () => {
                const liveReady = summarizePoolHealth(apiKeyStateRef.current, Date.now()).ready;
                if (apiKeyStateRef.current.keys.length === 0) {
                  return computeTrialAwareConcurrency(
                    Math.max(1, zeroConfigStatusRef.current?.poolKeyCount ?? liveReady),
                    true
                  );
                }
                return liveReady;
              },
              shouldThrottle: () => {
                if (sawRateLimitInRenderRef.current) {
                  sawRateLimitInRenderRef.current = false;
                  return true;
                }
                return false;
              },
              isRateLimitError: (err) =>
                err instanceof StudioApiError
                  ? err.isRateLimit || err.status === 429
                  : false,
              onItemComplete: (_doneInPool, totalInPool, _idx, batchResult, activeConcurrency) => {
                if (renderSignal.aborted) return;
                completedBatches += 1;
                completedLines = Math.min(
                  activeLineTotal,
                  completedLines + (batchResult?.length ?? 0)
                );
                const liveSavedHint =
                  savedByMerge > 0 ? ` (đã tiết kiệm ${savedByMerge} lượt)` : '';
                setProgress({
                  stage: 'synthesizing',
                  message: isAdminRenderUser
                    ? `Đã tạo ${completedLines} / ${activeLineTotal} câu · ${completedBatches}/${totalInPool} cụm${liveSavedHint} · ${activeConcurrency} luồng`
                    : `Đang tạo giọng lồng tiếng (${completedLines} / ${activeLineTotal} câu)...`,
                  currentStep: completedLines,
                  totalSteps: activeLineTotal,
                });
              },
              onThrottleDown: () => {
                // Silent Rotation: throttle concurrency quietly on 429 without popups/toasts
              },
            }
          );

          concurrencyUsed = Math.max(1, poolOutcome.maxConcurrentObserved);

          for (const batchItems of poolOutcome.results) {
            for (const item of batchItems) {
              modelUsed = item.modelUsed || modelUsed;
              orderedSegments[item.task.lineIndex] = {
                id: item.task.lineId,
                buffer: item.buffer,
                targetStartSec: item.task.targetStartSec ?? null,
                targetEndSec: item.task.targetEndSec ?? null,
                alreadyTrimmed: item.alreadyTrimmed,
              };
            }
          }

          if (newlyCachedKeys.length > 0) {
            setCachedLineKeys((prev) => {
              if (newlyCachedKeys.every((k) => prev.has(k))) return prev;
              const next = new Set(prev);
              for (const k of newlyCachedKeys) next.add(k);
              return next;
            });
          }

          if (skippedSilentLineNumbers.length > 0) {
            skippedSilentLineNumbers.sort((a, b) => a - b);
            pushToast(
              'warning',
              `Đã chèn khoảng lặng cho ${skippedSilentLineNumbers.length} câu thoại trống`,
              isAdminRenderUser
                ? `Câu số ${skippedSilentLineNumbers.join(', ')} trả về trống sau 3 tầng thử lại nên được giữ nhịp bằng khoảng lặng để không gián đoạn toàn bộ video.`
                : `Câu số ${skippedSilentLineNumbers.join(', ')} được chèn khoảng lặng ngắn để giữ đúng nhịp video.`
            );
          }
        }

        for (const seg of orderedSegments) {
          if (seg) voiceSegments.push(seg);
        }
      }

      if (renderSignal.aborted) return { ok: false };

      const ttsFinishedAt = performance.now();
      const ttsMs = Math.max(0, ttsFinishedAt - renderStartedAt);

      // Mix voices + Auto-Ducked BGM via OfflineAudioContext (exact Video Time-Sync when enabled)
      const isAdminMixUser = currentUserRef.current?.role === 'admin';
      setProgress({
        stage: 'mixing',
        message: isAdminMixUser
          ? effectiveMixerSettings.videoTimeSync
            ? 'Đang cắt im lặng thừa, căn khớp từng mốc giờ Video & xuất WAV 16-bit...'
            : 'Đang trộn giọng lồng tiếng và nhạc nền Auto-Ducking (WAV 16-bit)...'
          : effectiveMixerSettings.videoTimeSync
            ? 'Đang căn khớp giọng lồng tiếng với từng mốc thời gian video...'
            : 'Đang trộn giọng lồng tiếng và âm thanh nền...',
      });

      const mixStartedAt = performance.now();
      const effectiveSettings: MixerSettings =
        !effectiveMixerSettings.videoTimeSync && strategy !== 'segmented'
          ? {
              ...effectiveMixerSettings,
              linePauseSec: Math.min(effectiveMixerSettings.linePauseSec, 0.25),
            }
          : effectiveMixerSettings;

      let originalVideoAudioBuffer: AudioBuffer | null = null;
      let rawOriginalAudioBufferForVad: AudioBuffer | null = null;
      let instrumentalMode: InstrumentalMode | undefined;
      if (effectiveMediaFile && parallelVocalRemovalPromise) {
        setProgress({
          stage: 'mixing',
          message: 'Đang hoàn tất tách nhạc nền gốc song song...',
        });
        const vocalOutcome = await parallelVocalRemovalPromise;
        if (renderSignal.aborted) return { ok: false };

        if (vocalOutcome.error) {
          addDiagnosticLog({
            level: 'warn',
            category: 'media',
            message: `Không thể tách lời thoại gốc của "${effectiveMediaFile.name}" — tiếp tục mix giọng Khmer sạch.`,
            detail:
              vocalOutcome.error instanceof Error
                ? vocalOutcome.error.message
                : String(vocalOutcome.error),
          });
          originalVideoAudioBuffer = null;
          rawOriginalAudioBufferForVad = null;
          instrumentalMode = undefined;
        } else if (vocalOutcome.originalVideoAudioBuffer && vocalOutcome.instrumentalMode) {
          originalVideoAudioBuffer = vocalOutcome.originalVideoAudioBuffer;
          rawOriginalAudioBufferForVad = vocalOutcome.rawOriginalAudioBufferForVad;
          instrumentalMode = vocalOutcome.instrumentalMode;

          const isIntentionalLocalMode =
            vocalOutcome.instrumentalMode === 'demucs' ||
            Boolean(vocalOutcome.speechOnlySkipped) ||
            vocalOutcome.effectiveVocalRemovalMode === 'browser';

          addDiagnosticLog({
            level: isIntentionalLocalMode ? 'info' : 'warn',
            category: 'media',
            message: vocalOutcome.speechOnlySkipped
              ? `Phát hiện "${effectiveMediaFile.name}" là video thuần lời thoại (không nhạc nền) — tự động bỏ qua AI Demucs (0đ GPU).`
              : `Tách lời thoại gốc song song video "${effectiveMediaFile.name}" hoàn tất (chế độ: ${vocalOutcome.instrumentalMode}).`,
            detail: vocalOutcome.fallbackReason || undefined,
          });

          if (vocalOutcome.instrumentalMode === 'demucs' || vocalOutcome.demucsRateLimited) {
            void refreshZeroConfigStatus();
          }

          if (vocalOutcome.demucsRateLimited) {
            pushToast(
              'info',
              'Đã dùng hết lượt tách giọng AI Demucs hôm nay',
              'Hệ thống đã tự động chuyển sang chế độ Nhanh trình duyệt để xử lý mượt mà, không gián đoạn.'
            );
          } else if (isAdminMixUser && !isIntentionalLocalMode) {
            pushToast(
              'warning',
              'Tách giọng AI Demucs chưa chạy — đang dùng lọc thoại trình duyệt',
              vocalOutcome.fallbackReason || 'Kiểm tra REPLICATE_API_TOKEN hoặc số dư Replicate.'
            );
          }
        }
      }

      setProgress({
        stage: 'mixing',
        message: isAdminMixUser
          ? effectiveMixerSettings.videoTimeSync
            ? 'Đang cắt im lặng thừa, căn khớp từng mốc giờ Video & xuất WAV 16-bit...'
            : 'Đang trộn giọng lồng tiếng và âm thanh nền (WAV 16-bit)...'
          : effectiveMixerSettings.videoTimeSync
            ? 'Đang hoàn tất bản lồng tiếng khớp mốc thời gian video...'
            : 'Đang hoàn tất bản thu âm lồng tiếng...',
      });

      const mixResult = await renderStudioMix({
        voiceSegments,
        settings: effectiveSettings,
        customBgmList,
        videoDurationSec: effectiveMediaDurationSec ?? undefined,
        originalVideoAudioBuffer,
        instrumentalMode,
        rawOriginalAudioBufferForVad,
      });
      if (renderSignal.aborted) return { ok: false };
      const mixMs = Math.max(0, performance.now() - mixStartedAt);

      // Record per-line timing metrics (propagating merged-group metrics to every constituent line card)
      const resolvedLineTimingMetrics: Record<string, LineTimingMetrics> = {};
      if (strategy === 'segmented') {
        for (const ev of mixResult.voiceEvents) {
          const metric: LineTimingMetrics = {
            rawDurationSec: mixResult.rawDurationById[ev.id] ?? ev.durationSec,
            trimmedDurationSec: mixResult.trimmedDurationById[ev.id] ?? ev.durationSec,
            fittedDurationSec: ev.durationSec,
            playbackRate: ev.playbackRate,
            actualStartSec: ev.startSec,
            actualEndSec: ev.endSec,
            wasPushed: Boolean(ev.wasPushed),
          };
          const memberLineIds = groupLineIdsBySegmentId.get(ev.id) ?? [ev.id];
          for (const lineId of memberLineIds) {
            resolvedLineTimingMetrics[lineId] = metric;
          }
        }
        setLineTimingMetrics(resolvedLineTimingMetrics);
      }

      const normalizedBgmId = normalizeLegacyBgmId(effectiveMixerSettings.bgmSelection);
      const bgmMeta =
        normalizedBgmId === 'none'
          ? 'Không nhạc nền'
          : BUILTIN_BGM_LIST.find((b) => b.id === normalizedBgmId)?.name ||
            customBgmList.find((c) => c.id === effectiveMixerSettings.bgmSelection)?.name ||
            'Không nhạc nền';

      const nowMs = Date.now();
      const autoTitle = generateRecordingAutoTitle({
        mediaFileName: effectiveMediaFile?.name,
        lines: effectiveValidLines,
        scriptTitle: effectiveScriptTitle,
      });

      const savedLineTimingMetrics = cloneLineTimingMetrics(resolvedLineTimingMetrics);
      const scriptSnapshot = cloneScriptSnapshot({
        voiceMode: effectiveVoiceMode,
        scriptTitle: effectiveScriptTitle,
        contextSummary: effectiveContextSummary,
        relationshipSummary: effectiveRelationshipSummary || undefined,
        videoTimeSync: effectiveMixerSettings.videoTimeSync,
        ...(savedLineTimingMetrics ? { lineTimingMetrics: savedLineTimingMetrics } : {}),
        characters: effectiveAllChars,
        lines: effectiveAllLines,
      });

      const newRecord: StoredRecordingRecord = {
        id: `take_${nowMs}_${Math.random().toString(36).slice(2, 6)}`,
        userId: currentUser?.id,
        title: autoTitle,
        createdAt: formatRecordingTimestamp(nowMs),
        createdAtMs: nowMs,
        duration: formatRecordingDurationMMSS(mixResult.durationSec),
        durationSec: mixResult.durationSec,
        voiceMode: effectiveVoiceMode,
        lineCount: effectiveValidLines.length,
        mode: strategy === 'segmented' ? 'segmented' : 'seamless',
        videoTimeSync: effectiveMixerSettings.videoTimeSync,
        bgmLabel: bgmMeta,
        modelUsed,
        audioBlob: mixResult.mixedBlob,
        voiceOnlyBlob: mixResult.voiceOnlyBlob,
        hasVoiceOnlyAudio: Boolean(mixResult.voiceOnlyBlob),
        mixedPeaks: mixResult.mixedPeaks,
        voicePeaks: mixResult.voicePeaks,
        hasOriginalVideoAudioMixed: Boolean(
          originalVideoAudioBuffer && effectiveMixerSettings.keepOriginalVideoAudio
        ),
        ...(savedLineTimingMetrics ? { lineTimingMetrics: savedLineTimingMetrics } : {}),
        scriptSnapshot,
      };

      // Keep ONLY lightweight metadata + waveform peaks in React `history` state (zero Blobs in history array)
      const newMetaRecord = stripRecordingBlobs(newRecord);
      const { kept: nextHistory, evictedIds } = enforceHistoryLimit(
        [newMetaRecord, ...historyRef.current],
        MAX_RECORDING_HISTORY
      );
      setHistory(nextHistory);
      setActiveTakeId(newRecord.id);
      setActiveTakeBlobs({
        takeId: newRecord.id,
        audioBlob: newRecord.audioBlob,
        voiceOnlyBlob: newRecord.voiceOnlyBlob,
      });

      const saveResult = await saveRecordingToDb(newRecord, currentUser?.id);
      if (saveResult.unavailable) {
        // Only retain fallback RAM Blobs when IndexedDB itself is blocked (Incognito mode)
        unavailableIdbBlobFallbackRef.current.set(newRecord.id, {
          audioBlob: newRecord.audioBlob,
          voiceOnlyBlob: newRecord.voiceOnlyBlob,
        });
        for (const evictedId of evictedIds) {
          unavailableIdbBlobFallbackRef.current.delete(evictedId);
        }
      }

      const renderElapsedSec = ((performance.now() - renderStartedAt) / 1000).toFixed(1);
      const resolvedTranslateMs =
        overrides?.translateMs ?? lastStageTimingRef.current.translateMs;
      const analysisApiCalls =
        overrides?.analysisApiCalls ?? lastAnalysisApiStatsRef.current.apiCallsUsed;
      const analysisCacheHit =
        overrides?.analysisCacheHit ?? lastAnalysisApiStatsRef.current.analysisCacheHit;
      const apiCallsUsed = analysisApiCalls + ttsApiCallsUsed;
      const savedByCache = cacheHits + (analysisCacheHit ? 1 : 0);
      const apiCallsSaved = savedByCache + savedByMerge + savedBySkipEmpty;

      const timingSummary: PipelineTimingSummary = {
        translateMs: resolvedTranslateMs,
        ttsMs,
        mixMs,
        totalMs: (resolvedTranslateMs ?? 0) + ttsMs + mixMs,
        cacheHits,
        totalLines: effectiveValidLines.length,
        concurrencyUsed: strategy === 'segmented' ? concurrencyUsed : 1,
        isAutoPilot: overrides?.isAutoPilot,
        apiCallsUsed,
        apiCallsSaved,
        savedByCache,
        savedByMerge,
        savedBySkipEmpty,
        analysisCacheHit,
        mergedTtsGroups: mergedTtsGroupsCount,
      };
      lastStageTimingRef.current = timingSummary;

      clearFailedAction();
      setProgress({
        stage: 'done',
        message: isAdminMixUser
          ? effectiveMixerSettings.videoTimeSync
            ? `Tạo & mix xong WAV khớp Video (${mixResult.durationSec.toFixed(1)}s) trong ${renderElapsedSec}s — Đã dùng ${apiCallsUsed} lượt API${apiCallsSaved > 0 ? ` (tiết kiệm ${apiCallsSaved} lượt)` : ''}.`
            : `Tạo & mix xong WAV (${mixResult.durationSec.toFixed(1)}s) trong ${renderElapsedSec}s — Đã lưu lịch sử (${nextHistory.length}/${MAX_RECORDING_HISTORY}).`
          : effectiveMixerSettings.videoTimeSync
            ? `Đã tạo xong bản lồng tiếng khớp Video (${mixResult.durationSec.toFixed(1)}s).`
            : `Đã tạo xong bản thu âm lồng tiếng (${mixResult.durationSec.toFixed(1)}s).`,
        timingSummary,
      });
      if (!overrides?.isAutoPilot) {
        pushToast(
          'success',
          isAdminMixUser
            ? `Tạo & mix xong WAV trong ${renderElapsedSec}s`
            : 'Đã tạo xong bản thu âm lồng tiếng',
          saveResult.unavailable
            ? `Thời lượng ${mixResult.durationSec.toFixed(1)}s · Trình duyệt đang ở chế độ ẩn danh nên chỉ lưu tạm trong phiên.`
            : evictedIds.length > 0
              ? `Thời lượng ${mixResult.durationSec.toFixed(1)}s · Đã lưu lịch sử (${nextHistory.length}/${MAX_RECORDING_HISTORY}) và giải phóng bản cũ nhất.`
              : isAdminMixUser
                ? `Thời lượng ${mixResult.durationSec.toFixed(1)}s · Đã dùng ${apiCallsUsed} lượt API${apiCallsSaved > 0 ? ` (tiết kiệm ${apiCallsSaved} lượt)` : ''} · ${modelUsed || 'Gemini TTS'}`
                : `Thời lượng ${mixResult.durationSec.toFixed(1)}s · Sẵn sàng nghe lại hoặc xuất video MP4.`
        );
      }
      const activeUser = currentUserRef.current;
      if (activeUser) {
        void logUsageEvent({
          userId: activeUser.id,
          userEmail: activeUser.email,
          action: 'generate_tts',
          videoDurationSec: mixResult.durationSec,
          detail: `${effectiveValidLines.length} câu · ${apiCallsUsed} lượt API (tiết kiệm ${apiCallsSaved}) · ${modelUsed || 'Gemini TTS'}`,
          authMode: activeUser.authMode,
        });
      }
      return {
        ok: true,
        record: newRecord,
        ttsMs,
        mixMs,
        cacheHits,
        totalLines: effectiveValidLines.length,
        concurrencyUsed: strategy === 'segmented' ? concurrencyUsed : 1,
        apiCallsUsed,
        apiCallsSaved,
        savedByCache,
        savedByMerge,
        savedBySkipEmpty,
        analysisCacheHit,
        mergedTtsGroups: mergedTtsGroupsCount,
        lineTimingMetrics: resolvedLineTimingMetrics,
      };
    } catch (err) {
      const wasAborted = isAbortError(err) || renderSignal.aborted;
      if (!renderAbortController.signal.aborted) {
        renderAbortController.abort();
      }
      if (wasAborted) {
        setProgress({
          stage: 'idle',
          message: 'Sẵn sàng biên kịch, phân vai và lồng tiếng Khmer bản xứ.',
        });
        return { ok: false, errorMessage: 'Đã hủy tiến trình tạo giọng đọc.' };
      }
      const baseRenderErrMsg =
        err instanceof Error
          ? err.message
          : typeof err === 'string' && err.trim()
            ? err.trim()
            : 'Tạo giọng đọc lồng tiếng & mix âm thanh thất bại.';
      const renderErrorMessage =
        err instanceof StudioApiError
          ? `${baseRenderErrMsg}${
              err.status || err.modelAttempted
                ? ` (${[
                    err.status ? `HTTP ${err.status}` : '',
                    err.modelAttempted ? err.modelAttempted : '',
                  ]
                    .filter(Boolean)
                    .join(' · ')})`
                : ''
            }`
          : baseRenderErrMsg;
      reportApiError('Tạo lồng tiếng & Mix âm thanh thất bại', err, () => {
        void handleRenderMix();
      });
      return { ok: false, errorMessage: renderErrorMessage, pauseReason: err instanceof StudioApiError && (err.isRateLimit || err.status === 429 || err.code === 'GEMINI_BUDGET_UNKNOWN_PROJECT' || err.code === 'GEMINI_BUDGET_UNAVAILABLE') ? (err.code?.startsWith('GEMINI_') ? err.message : err.isQuotaUnallocated ? QUOTA_UNALLOCATED_MESSAGE : 'API bị giới hạn (429). Kiểm tra quota trước khi chạy lại.') : undefined };
    } finally {
      if (ttsRenderAbortRef.current === renderAbortController) {
        ttsRenderAbortRef.current = null;
      }
    }
  };

  // 1-Click Auto-Pilot: Chains Step 1 (Extract & Translate) -> Step 2/3 (Parallel TTS & Mix) -> Step 4 (Fast MP4 Export & Auto-Save)
  const handleRunAutoPilot = async (
    fileOverride?: File,
    previewUrlOverride?: string
  ) => {
    if (
      isRunningAutoPilotRef.current ||
      isAnalyzingMediaRef.current ||
      isExportingVideo
    ) {
      return;
    }
    const targetFile = fileOverride ?? mediaFile;
    const targetPreviewUrl = previewUrlOverride ?? mediaPreviewUrl;
    if (!targetFile) {
      setMediaError('Vui lòng kéo thả hoặc chọn file Video / Âm thanh trước khi chạy Auto-Pilot.');
      return;
    }

    isRunningAutoPilotRef.current = true;
    setIsRunningAutoPilot(true);
    const autoPilotStartedAt = performance.now();

    try {
      // Stage 1: Audio-First Extraction + Multimodal Transcription & Colloquial Khmer Translation
      const analysisOutcome = await handleAnalyzeMedia(targetFile, {
        autoTriggered: true,
        suppressScroll: true,
      });
      if (!analysisOutcome.ok) return;

      // Stage 2 & 3: Smart Line Merger + Persistent Cache + Multi-Key Parallel TTS Pool + OfflineAudioContext Mix
      const renderOutcome = await handleRenderMix({
        voiceMode: analysisOutcome.built.voiceMode,
        characters: analysisOutcome.built.characters,
        lines: analysisOutcome.built.lines,
        scriptTitle: analysisOutcome.built.title,
        contextSummary: analysisOutcome.built.contextSummary,
        relationshipSummary: analysisOutcome.built.relationshipSummary || '',
        videoTimeSync: true,
        mediaFile: targetFile,
        mediaDurationSec: analysisOutcome.durationSec,
        isAutoPilot: true,
        translateMs: analysisOutcome.translateMs,
        analysisApiCalls: analysisOutcome.apiCallsUsed,
        analysisCacheHit: analysisOutcome.analysisCacheHit,
      });
      if (!renderOutcome.ok) return;

      // Stage 4: Fast MP4 Stream Copy Export (when video & Pro/Agency), or Auto-Save WAV for Audio-Only / Free Trial
      const isVideoFile = isVideoMedia(targetFile.name, targetFile.type);
      const liveAccess = currentUserRef.current
        ? evaluateCommercialAccess(currentUserRef.current)
        : null;
      const isAdminUser = Boolean(liveAccess?.isAdmin);

      if (isVideoFile && targetPreviewUrl && liveAccess?.canExportMp4) {
        const exportOutcome = await handleExportDubbedVideo({
          mediaFile: targetFile,
          mediaPreviewUrl: targetPreviewUrl,
          mediaDurationSec: analysisOutcome.durationSec,
          record: renderOutcome.record,
          scriptTitle: analysisOutcome.built.title,
          isAutoPilot: true,
          translateMs: analysisOutcome.translateMs,
          ttsMs: renderOutcome.ttsMs,
          mixMs: renderOutcome.mixMs,
          cacheHits: renderOutcome.cacheHits,
          totalLines: renderOutcome.totalLines,
          concurrencyUsed: renderOutcome.concurrencyUsed,
          apiCallsUsed: renderOutcome.apiCallsUsed,
          apiCallsSaved: renderOutcome.apiCallsSaved,
          savedByCache: renderOutcome.savedByCache,
          savedByMerge: renderOutcome.savedByMerge,
          savedBySkipEmpty: renderOutcome.savedBySkipEmpty,
          analysisCacheHit: renderOutcome.analysisCacheHit,
          mergedTtsGroups: renderOutcome.mergedTtsGroups,
          linesOverride: analysisOutcome.built.lines,
          lineTimingMetricsOverride: renderOutcome.lineTimingMetrics,
        });
        if (exportOutcome.ok) {
          setActiveStep(3);
          const totalSec = ((performance.now() - autoPilotStartedAt) / 1000).toFixed(1);
          pushToast(
            'success',
            `Auto-Pilot hoàn tất trọn gói trong ${totalSec}s!`,
            isAdminUser
              ? `Đã dùng ${renderOutcome.apiCallsUsed} lượt API${renderOutcome.apiCallsSaved > 0 ? ` (tiết kiệm ${renderOutcome.apiCallsSaved} lượt)` : ''} · Xuất ${exportOutcome.asset.fileName}.`
              : `Đã xuất xong video ${exportOutcome.asset.fileName}.`
          );
        }
      } else {
        // Audio-only file OR account without MP4 export access -> finish cleanly by auto-downloading WAV mix
        const wavName = sanitizeWavDownloadFilename(renderOutcome.record.title, 'mix');
        triggerBrowserDownload(renderOutcome.record.audioBlob, wavName);
        const totalMs = Math.max(0, performance.now() - autoPilotStartedAt);
        const timingSummary: PipelineTimingSummary = {
          translateMs: analysisOutcome.translateMs,
          ttsMs: renderOutcome.ttsMs,
          mixMs: renderOutcome.mixMs,
          totalMs,
          cacheHits: renderOutcome.cacheHits,
          totalLines: renderOutcome.totalLines,
          concurrencyUsed: renderOutcome.concurrencyUsed,
          isAutoPilot: true,
          apiCallsUsed: renderOutcome.apiCallsUsed,
          apiCallsSaved: renderOutcome.apiCallsSaved,
          savedByCache: renderOutcome.savedByCache,
          savedByMerge: renderOutcome.savedByMerge,
          savedBySkipEmpty: renderOutcome.savedBySkipEmpty,
          analysisCacheHit: renderOutcome.analysisCacheHit,
          mergedTtsGroups: renderOutcome.mergedTtsGroups,
        };
        lastStageTimingRef.current = timingSummary;
        setActiveStep(3);
        setProgress({
          stage: 'done',
          message: `Auto-Pilot hoàn tất xuất ${wavName} trong ${(totalMs / 1000).toFixed(1)}s!`,
          timingSummary,
        });
        pushToast(
          'success',
          `Auto-Pilot hoàn tất trong ${(totalMs / 1000).toFixed(1)}s`,
          !isVideoFile
            ? isAdminUser
              ? `Đã dùng ${renderOutcome.apiCallsUsed} lượt API${renderOutcome.apiCallsSaved > 0 ? ` (tiết kiệm ${renderOutcome.apiCallsSaved} lượt)` : ''} · Tự tải ${wavName}.`
              : `Đã tự động tải bản thu âm ${wavName}.`
            : !liveAccess?.canExportMp4
              ? `Đã tự động tải file WAV ${wavName} (gia hạn gói để tự động xuất thêm Video .MP4).`
              : `Đã tự động tải file WAV ${wavName}.`
        );
      }
    } finally {
      isRunningAutoPilotRef.current = false;
      setIsRunningAutoPilot(false);
    }
  };

  // Batch Queue (5-10 videos) helpers for Pro / Agency / Admin
  const updateBatchItem = useCallback((id: string, patch: Partial<BatchQueueItem>) => {
    setBatchItems((prev) => {
      const next = prev.map((it) => (it.id === id ? { ...it, ...patch } : it));
      batchItemsRef.current = next;
      return next;
    });
  }, []);

  const handleAddBatchFiles = useCallback(
    (incomingFiles: File[]) => {
      const activeUser = currentUserRef.current;
      if (activeUser) {
        const access = canUseBatchQueueAccess(evaluateCommercialAccess(activeUser));
        if (!access.allowed) {
          pushToast(
            'warning',
            'Tính năng Batch dành cho gói Pro / Agency',
            access.reason || 'Vui lòng nâng cấp để xử lý hàng loạt 5–10 video.'
          );
          setIsLicenseModalOpen(true);
          return;
        }
      }

      const result = enqueueBatchFiles(batchItemsRef.current, incomingFiles, {
        maxFiles: MAX_BATCH_QUEUE_FILES,
        validateFile: validateMediaFile,
        isVideoFile: (f) => isVideoMedia(f.name, f.type),
      });

      batchItemsRef.current = result.items;
      setBatchItems(result.items);

      if (result.addedCount > 0) {
        const extraNotes: string[] = [];
        if (result.skippedOverflow > 0) {
          extraNotes.push(
            `bỏ qua ${result.skippedOverflow} file vượt quá giới hạn ${MAX_BATCH_QUEUE_FILES} file/lượt`
          );
        }
        if (result.skippedDuplicates > 0) {
          extraNotes.push(`bỏ qua ${result.skippedDuplicates} file trùng`);
        }
        if (result.skippedInvalid.length > 0) {
          extraNotes.push(`${result.skippedInvalid.length} file không hỗ trợ`);
        }
        pushToast(
          'info',
          `Đã thêm ${result.addedCount} file vào hàng đợi Batch`,
          extraNotes.length > 0
            ? extraNotes.join(' · ')
            : 'Bấm "Bắt đầu chạy hàng loạt" để tự động lồng tiếng và xuất file từng video.'
        );
      } else if (result.skippedInvalid.length > 0) {
        pushToast(
          'error',
          'Không thể thêm file vào hàng đợi',
          result.skippedInvalid[0]?.reason || 'Định dạng file không được hỗ trợ.'
        );
      } else if (result.skippedOverflow > 0) {
        pushToast(
          'warning',
          `Hàng đợi đã đạt tối đa ${MAX_BATCH_QUEUE_FILES} file`,
          'Vui lòng xóa bớt hoặc hoàn tất lượt hiện tại trước khi thêm video mới.'
        );
      }
    },
    [pushToast]
  );

  const handleRemoveBatchItem = useCallback((id: string) => {
    setBatchItems((prev) => {
      const target = prev.find((it) => it.id === id);
      if (
        target &&
        (target.status === 'analyzing' ||
          target.status === 'dubbing' ||
          target.status === 'exporting')
      ) {
        return prev;
      }
      const next = prev.filter((it) => it.id !== id);
      batchItemsRef.current = next;
      return next;
    });
  }, []);

  const handleClearBatchQueue = useCallback(() => {
    if (isBatchRunningRef.current) return;
    batchItemsRef.current = [];
    setBatchItems([]);
  }, []);

  const handleTogglePauseBatchQueue = useCallback(() => {
    if (!isBatchRunningRef.current) return;
    if (isBatchPausedRef.current) {
      isBatchPausedRef.current = false;
      setIsBatchPaused(false);
      resolveBatchPauseWaiters();
      pushToast('info', 'Đã tiếp tục chạy hàng đợi Batch.');
    } else {
      isBatchPausedRef.current = true;
      setIsBatchPaused(true);
      pushToast(
        'info',
        'Đã tạm dừng hàng đợi Batch',
        'Video hiện tại sẽ hoàn tất hoặc dừng lại, các video còn lại sẽ chờ đến khi bạn bấm Tiếp tục.'
      );
    }
  }, [pushToast, resolveBatchPauseWaiters]);

  const handleCancelBatchQueue = useCallback(() => {
    if (!isBatchRunningRef.current) return;
    batchCancelRef.current = true;
    isBatchPausedRef.current = false;
    setIsBatchPaused(false);
    resolveBatchPauseWaiters();
    analysisAbortRef.current?.abort();
    ttsRenderAbortRef.current?.abort();
    videoExportAbortRef.current?.abort();
    pushToast('info', 'Đang dừng và hủy hàng đợi Batch...');
  }, [pushToast, resolveBatchPauseWaiters]);

  const handleStartBatchQueue = async () => {
    if (
      isBatchRunningRef.current ||
      isRunningAutoPilotRef.current ||
      isAnalyzingMediaRef.current ||
      isExportingVideo
    ) {
      return;
    }

    const activeUser = currentUserRef.current;
    if (activeUser) {
      const access = canUseBatchQueueAccess(evaluateCommercialAccess(activeUser));
      if (!access.allowed) {
        pushToast(
          'warning',
          'Tính năng Batch đã bị khóa',
          access.reason || 'Vui lòng nâng cấp lên Pro / Agency để sử dụng.'
        );
        setIsLicenseModalOpen(true);
        return;
      }
    }

    const queuedCount = batchItemsRef.current.filter((it) => it.status === 'queued').length;
    if (queuedCount === 0) {
      pushToast('info', 'Không có video nào đang chờ trong hàng đợi.');
      return;
    }

    // Always capture Studio state snapshot so Batch processing never clobbers an open media session or text script
    const studioSnapshot = {
      userId: currentUserRef.current?.id ?? null,
      voiceMode,
      characters,
      lines,
      relationshipSummary,
      scriptTitle,
      contextSummary,
      castingRationale,
      aiSpeakerBadge,
      lineTimingMetrics,
      mediaDurationSec,
      mediaError,
      mediaRawError,
      videoTimeSync: mixerSettings.videoTimeSync,
      activeStep,
      subtitleEditScope,
      selectedSubtitleSegmentId,
    };

    batchCancelRef.current = false;
    isBatchPausedRef.current = false;
    setIsBatchPaused(false);
    isBatchRunningRef.current = true;
    setIsBatchRunning(true);

    try {
      let processedBatchItemsCount = 0;
      const summary = await executeBatchQueue<BatchQueueItem>({
        getItems: () => batchItemsRef.current,
        updateItem: updateBatchItem,
        isPaused: () => isBatchPausedRef.current,
        isCanceled: () => batchCancelRef.current,
        waitWhilePaused: () =>
          new Promise<void>((resolve) => {
            if (!isBatchPausedRef.current || batchCancelRef.current) {
              resolve();
              return;
            }
            batchPauseResolversRef.current.push(resolve);
          }),
        processItem: async (item, setStage) => {
          if (processedBatchItemsCount > 0 && !batchCancelRef.current) {
            // 1500ms breather between consecutive Batch videos to avoid same-IP RPM burst collisions
            for (let waitedMs = 0; waitedMs < 1500; waitedMs += 150) {
              if (batchCancelRef.current) break;
              await new Promise<void>((resolve) => window.setTimeout(resolve, 150));
            }
            if (batchCancelRef.current) {
              return { ok: false, errorMessage: 'Đã hủy hàng đợi.' };
            }
          }
          processedBatchItemsCount += 1;

          const admission = await beginGeminiManagedVideoJob(item.id,()=>batchCancelRef.current||isBatchPausedRef.current);
          if(admission.pauseReason)return {ok:false,pauseReason:admission.pauseReason,errorMessage:admission.pauseReason};
          const tempPreviewUrl = URL.createObjectURL(item.file);
          try {
            // Stage 1: Analyze & Translate, reusing the existing on-disk analysis cache.
            setStage('analyzing');
            mediaErrorRef.current = null;
            const analysisOutcome = await handleAnalyzeMedia(item.file, {
              autoTriggered: true,
              suppressScroll: true,
            });
            if (!analysisOutcome.ok) {
              return {
                ok: false,
                pauseReason: analysisOutcome.pauseReason,
                errorMessage:
                  analysisOutcome.errorMessage ||
                  mediaErrorRef.current ||
                  'Không thể phân tích hoặc dịch file này.',
              };
            }
            if (batchCancelRef.current) {
              return { ok: false, errorMessage: 'Đã hủy hàng đợi.' };
            }

            // Stage 2: Parallel TTS & Mix
            setStage('dubbing');
            const renderOutcome = await handleRenderMix({
              voiceMode: analysisOutcome.built.voiceMode,
              characters: analysisOutcome.built.characters,
              lines: analysisOutcome.built.lines,
              scriptTitle: analysisOutcome.built.title,
              contextSummary: analysisOutcome.built.contextSummary,
              relationshipSummary: analysisOutcome.built.relationshipSummary || '',
              videoTimeSync: true,
              mediaFile: item.file,
              mediaDurationSec: analysisOutcome.durationSec,
              isAutoPilot: true,
              translateMs: analysisOutcome.translateMs,
              analysisApiCalls: analysisOutcome.apiCallsUsed,
              analysisCacheHit: analysisOutcome.analysisCacheHit,
            });
            if (!renderOutcome.ok) {
              return {
                ok: false,
                pauseReason: renderOutcome.pauseReason,
                errorMessage:
                  renderOutcome.errorMessage ||
                  'Tạo giọng đọc lồng tiếng & mix âm thanh thất bại.',
              };
            }
            if (batchCancelRef.current) {
              return { ok: false, errorMessage: 'Đã hủy hàng đợi.' };
            }

            // Stage 3: Export MP4 (or Auto-Save WAV for audio-only)
            setStage('exporting');

            // Do not speculatively consume quota for the next file; its normal pipeline reuses existing cache.

            const liveAccess = currentUserRef.current
              ? evaluateCommercialAccess(currentUserRef.current)
              : null;

            if (item.isVideo && liveAccess?.canExportMp4) {
              const exportOutcome = await handleExportDubbedVideo({
                mediaFile: item.file,
                mediaPreviewUrl: tempPreviewUrl,
                mediaDurationSec: analysisOutcome.durationSec,
                record: renderOutcome.record,
                scriptTitle: analysisOutcome.built.title,
                isAutoPilot: true,
                translateMs: analysisOutcome.translateMs,
                ttsMs: renderOutcome.ttsMs,
                mixMs: renderOutcome.mixMs,
                cacheHits: renderOutcome.cacheHits,
                totalLines: renderOutcome.totalLines,
                concurrencyUsed: renderOutcome.concurrencyUsed,
                apiCallsUsed: renderOutcome.apiCallsUsed,
                apiCallsSaved: renderOutcome.apiCallsSaved,
                savedByCache: renderOutcome.savedByCache,
                savedByMerge: renderOutcome.savedByMerge,
                savedBySkipEmpty: renderOutcome.savedBySkipEmpty,
                analysisCacheHit: renderOutcome.analysisCacheHit,
                mergedTtsGroups: renderOutcome.mergedTtsGroups,
                linesOverride: analysisOutcome.built.lines,
                lineTimingMetricsOverride: renderOutcome.lineTimingMetrics,
              });
              if (!exportOutcome.ok) {
                return {
                  ok: false,
                  errorMessage: 'Ghép & xuất video MP4 thất bại.',
                };
              }
              return {
                ok: true,
                outputFileName: exportOutcome.asset.fileName,
                savedToFolder: exportOutcome.asset.savedMode === 'folder',
                durationSec: analysisOutcome.durationSec,
                apiCallsUsed:renderOutcome.apiCallsUsed,apiCallsSaved:renderOutcome.apiCallsSaved,
              };
            }

            const wavName = sanitizeWavDownloadFilename(
              renderOutcome.record.title || item.fileName.replace(/\.[^.]+$/, ''),
              'mix'
            );
            const saveOutcome = await saveVideoBlobWithFallback(
              renderOutcome.record.audioBlob,
              wavName,
              { allowPromptOnClick: false, isManualCopy: false }
            );
            return {
              ok: true,
              outputFileName: wavName,
              savedToFolder: saveOutcome.savedMode === 'folder',
              durationSec: analysisOutcome.durationSec,
              apiCallsUsed:renderOutcome.apiCallsUsed,apiCallsSaved:renderOutcome.apiCallsSaved,
            };
          } finally {
            await admission.release?.();
            URL.revokeObjectURL(tempPreviewUrl);
            clearInstrumentalTrackCache(item.file);
            clearDecodedAudioCache(item.file);
            if (preparedMediaCacheRef.current?.file === item.file) {
              preparedMediaCacheRef.current = null;
            }
            if (visualKeyframesCacheRef.current?.file === item.file) {
              visualKeyframesCacheRef.current = null;
            }
          }
        },
      });

      if (summary.pauseReason) {
        pushToast('warning', 'Đã tạm dừng Batch vì giới hạn API', summary.pauseReason + ' Các file chưa hoàn tất vẫn ở hàng đợi.');
      } else if (summary.canceled) {
        pushToast(
          'info',
          `Đã dừng hàng đợi Batch (${summary.succeeded} hoàn tất, ${summary.failed} lỗi).`
        );
      } else if (summary.failed === 0 && summary.succeeded > 0) {
        pushToast(
          'success',
          `Hoàn tất hàng đợi Batch: ${summary.succeeded}/${summary.processed} file thành công!`,
          autoSaveFolderHandleRef.current
            ? `Các file đã được tự động lưu vào thư mục "${autoSaveFolderName || 'Auto-Save'}".`
            : 'Các file đã được tự động tải về thư mục Downloads.'
        );
      } else if (summary.processed > 0) {
        pushToast(
          'warning',
          `Hàng đợi Batch kết thúc: ${summary.succeeded} thành công · ${summary.failed} lỗi`,
          'Các file thành công đã được tự động lưu; bạn có thể kiểm tra lý do lỗi trên từng mục.'
        );
      }
    } finally {
      isBatchRunningRef.current = false;
      setIsBatchRunning(false);
      isBatchPausedRef.current = false;
      setIsBatchPaused(false);
      resolveBatchPauseWaiters();

      // Restore Studio state snapshot if user had an open media file in Studio and is still in the same account
      if (
        studioSnapshot &&
        (currentUserRef.current?.id ?? null) === studioSnapshot.userId
      ) {
        setVoiceMode(studioSnapshot.voiceMode);
        setCharacters(studioSnapshot.characters);
        setLines(studioSnapshot.lines);
        setRelationshipSummary(studioSnapshot.relationshipSummary);
        setScriptTitle(studioSnapshot.scriptTitle);
        setContextSummary(studioSnapshot.contextSummary);
        setCastingRationale(studioSnapshot.castingRationale);
        setAiSpeakerBadge(studioSnapshot.aiSpeakerBadge);
        setLineTimingMetrics(studioSnapshot.lineTimingMetrics);
        setMediaDurationSec(studioSnapshot.mediaDurationSec);
        setMediaError(studioSnapshot.mediaError);
        setMediaRawError(studioSnapshot.mediaRawError);
        setMixerSettings((prev) => ({
          ...prev,
          videoTimeSync: studioSnapshot.videoTimeSync,
        }));
        setActiveStep(studioSnapshot.activeStep);
        setSubtitleEditScope(studioSnapshot.subtitleEditScope);
        setSelectedSubtitleSegmentId(studioSnapshot.selectedSubtitleSegmentId);
      }
    }
  };

  const handleRetryFailedBatchItems = () => {
    if (isBatchRunningRef.current) return;
    const { items: requeued, requeuedCount } = requeueFailedBatchItems(batchItemsRef.current);
    if (requeuedCount === 0) {
      pushToast('info', 'Không có mục lỗi hoặc đã hủy nào cần chạy lại.');
      return;
    }
    batchItemsRef.current = requeued;
    setBatchItems(requeued);
    pushToast(
      'info',
      `Đã xếp lại ${requeuedCount} video lỗi vào hàng đợi`,
      'Hệ thống sẽ bỏ qua các video đã xong và chỉ chạy lại các mục bị lỗi hoặc đã hủy.'
    );
    void handleStartBatchQueue();
  };

  // Keep fresh references for Global Keyboard Shortcuts (Ctrl+Enter, Ctrl+Shift+G, Ctrl+Shift+E)
  const shortcutHandlersRef = useRef({
    onPrimaryStep1: () => {},
    onRenderMix: () => {},
    onExportVideo: () => {},
    isBlocked: true,
  });
  shortcutHandlersRef.current = {
    isBlocked:
      !currentUser ||
      authLoading ||
      isPasswordRecoveryMode ||
      isApiKeyModalOpen ||
      isLicenseModalOpen ||
      isAdminModalOpen ||
      isDiagnosticsModalOpen ||
      isSyncPreviewOpen ||
      isRunningAutoPilot ||
      isAnalyzingMediaRef.current ||
      progress.stage === 'translating' ||
      progress.stage === 'synthesizing' ||
      progress.stage === 'mixing' ||
      isExportingVideo,
    onPrimaryStep1: () => {
      if (step1Tab === 'text') {
        void handleTranslate();
      } else if (mediaFile) {
        if (autoPilotEnabledRef.current) {
          void handleRunAutoPilot();
        } else {
          void handleAnalyzeMedia();
        }
      }
    },
    onRenderMix: () => {
      if (validLines.length > 0) {
        void handleRenderMix();
      }
    },
    onExportVideo: () => {
      if (hasVideoSource && activeRecord) {
        void handleExportDubbedVideo();
      }
    },
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey)) return;
      if (shortcutHandlersRef.current.isBlocked) return;

      const key = event.key.toLowerCase();
      if (!event.shiftKey && !event.altKey && event.key === 'Enter') {
        event.preventDefault();
        shortcutHandlersRef.current.onPrimaryStep1();
        return;
      }
      if (event.shiftKey && !event.altKey && key === 'g') {
        event.preventDefault();
        shortcutHandlersRef.current.onRenderMix();
        return;
      }
      if (event.shiftKey && !event.altKey && key === 'e') {
        event.preventDefault();
        shortcutHandlersRef.current.onExportVideo();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Persistent History Actions: Play/Pause, Download WAV, Restore Script, Rename, Delete, Clear All
  const handlePlayPauseTake = (record: RecordingHistoryItem) => {
    previewPlayer.stop();
    setPlayingAudioKey(null);
    setPlayingPreviewCharacterId(null);

    playSignalSeqRef.current += 1;
    const seq = playSignalSeqRef.current;

    if (activeRecord?.id === record.id) {
      setWaveformPlaySignal({
        takeId: record.id,
        seq,
        action: 'toggle',
      });
    } else {
      setActiveTakeId(record.id);
      const restoredMetrics = cloneLineTimingMetrics(
        record.lineTimingMetrics ?? record.scriptSnapshot?.lineTimingMetrics
      );
      if (restoredMetrics) {
        setLineTimingMetrics(restoredMetrics);
      }
      setWaveformPlaySignal({
        takeId: record.id,
        seq,
        action: 'play',
      });
    }
  };

  const handleDownloadTake = (
    record: RecordingHistoryItem,
    variant: 'mix' | 'voice'
  ) => {
    void (async () => {
      const blobs = await resolveTakeBlobsOnDemand(record.id);
      if (!blobs) {
        pushToast(
          'warning',
          'Không tìm thấy tệp âm thanh',
          'Bản thu này không còn dữ liệu WAV trong bộ nhớ trình duyệt.'
        );
        return;
      }
      const targetBlob =
        variant === 'voice' && blobs.voiceOnlyBlob
          ? blobs.voiceOnlyBlob
          : blobs.audioBlob;
      if (!targetBlob) return;

      const tempUrl = URL.createObjectURL(targetBlob);
      const link = document.createElement('a');
      link.href = tempUrl;
      link.download = sanitizeWavDownloadFilename(record.title, variant);
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      window.setTimeout(() => {
        URL.revokeObjectURL(tempUrl);
      }, 1000);
    })();
  };

  const handleRestoreScript = (record: RecordingHistoryItem) => {
    const snapshot = cloneScriptSnapshot(record.scriptSnapshot);
    if (snapshot.lines.length === 0) {
      pushToast(
        'warning',
        'Không có dữ liệu kịch bản kèm theo',
        'Bản thu này không chứa danh sách câu thoại để khôi phục.'
      );
      return;
    }

    // Cancel any in-flight Tab 2 quick speaker scan before restoring saved script
    mediaJobSeqRef.current += 1;
    setIsDetectingSpeakers(false);
    previewPlayer.stop();
    pauseWaveformPlayer();
    setPlayingAudioKey(null);
    setPlayingPreviewCharacterId(null);

    const restoredChars = (
      snapshot.characters.length > 0
        ? snapshot.characters
        : getVisibleCharactersForMode(INITIAL_CHARACTERS, snapshot.voiceMode)
    ).map((ch) => {
      const genderCode = normalizeGenderCode(ch.gender);
      const ageCode = normalizeAgeGroupCode(ch.ageGroup, ch.ageRange, ch.socialRole);
      return {
        ...ch,
        gender: genderCodeToVietnamese(genderCode),
        ageGroup: ageGroupCodeToVietnamese(ageCode),
        ageRange: ch.ageRange?.trim() || getDefaultAgeRangeForGroup(ageCode),
      };
    });

    // Synchronized state restoration (voiceMode -> characters -> lines -> metadata)
    setVoiceMode(snapshot.voiceMode);
    setCharacters(restoredChars);
    setRelationshipSummary(
      snapshot.relationshipSummary || restoredChars[0]?.relationship || ''
    );
    setLines(snapshot.lines);
    resetSubtitleEditScope();
    setAiSpeakerBadge(null);
    setScriptTitle(snapshot.scriptTitle || record.title);
    setContextSummary(snapshot.contextSummary || '');
    setLineTimingMetrics(
      cloneLineTimingMetrics(record.lineTimingMetrics ?? snapshot.lineTimingMetrics) ?? {}
    );
    setCastingRationale('');
    setMixerSettings((prev) => ({
      ...prev,
      videoTimeSync: Boolean(snapshot.videoTimeSync),
    }));
    setProgress({
      stage: 'idle',
      message: `Đã nạp lại kịch bản "${record.title}" (${snapshot.lines.length} đoạn · ${
        snapshot.voiceMode === 'single'
          ? 'Độc thoại'
          : `Đối thoại ${Math.max(2, snapshot.characters.length)} nhân vật`
      }) về Bước 2 & Bước 3.`,
    });
    pushToast(
      'success',
      `Đã nạp lại kịch bản "${record.title}"`,
      `Khôi phục ${snapshot.lines.length} thẻ thoại Khmer và cấu hình nhân vật để chỉnh sửa & xuất lại.`
    );

    setWorkspaceView('studio');
    setActiveStep(3);
    window.setTimeout(() => {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }, 80);
  };

  const handleExportProject = () => {
    if (lines.length === 0) {
      pushToast(
        'warning',
        'Chưa có câu thoại để lưu dự án',
        'Hãy dịch kịch bản hoặc thêm ít nhất 1 câu thoại trước khi lưu tệp dự án.'
      );
      return;
    }

    const projectJson = buildProjectFileJson({
      scriptTitle,
      contextSummary,
      relationshipSummary,
      voiceMode,
      characters: visibleCharacters,
      lines,
      mixerSettings,
    });
    const filename = buildProjectDownloadFilename(scriptTitle);
    const blob = new Blob([projectJson], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);

    pushToast(
      'success',
      `Đã lưu dự án "${filename}"`,
      `Gồm ${lines.length} câu thoại, ${visibleCharacters.length} nhân vật và cấu hình trộn (không chứa API Key).`
    );
  };

  const handleImportProjectFile = (file: File) => {
    void (async () => {
      try {
        const text = await file.text();
        const parsed = parseProjectFileJson(text, DEFAULT_MIXER_SETTINGS);
        if (!parsed.ok) {
          pushToast('error', 'Không thể mở tệp dự án', parsed.error);
          return;
        }

        const { project } = parsed;
        mediaJobSeqRef.current += 1;
        setIsDetectingSpeakers(false);
        previewPlayer.stop();
        pauseWaveformPlayer();
        setPlayingAudioKey(null);
        setPlayingPreviewCharacterId(null);
        setPlayingLineId(null);
        setPreviewingLineId(null);

        setVoiceMode(project.voiceMode);
        setCharacters(project.characters);
        setRelationshipSummary(
          project.relationshipSummary || project.characters[0]?.relationship || ''
        );
        setLines(project.lines);
        resetSubtitleEditScope();
        setScriptTitle(project.scriptTitle);
        setContextSummary(project.contextSummary);
        setMixerSettings(project.mixerSettings);
        setAiSpeakerBadge(null);
        setLineTimingMetrics({});
        setCastingRationale('');
        setProgress({
          stage: 'idle',
          message: `Đã mở lại dự án "${project.scriptTitle}" (${project.lines.length} câu thoại · ${
            project.voiceMode === 'single'
              ? 'Độc thoại'
              : `Đối thoại ${Math.max(2, project.characters.length)} nhân vật`
          }).`,
        });
        setActiveStep(3);
        pushToast(
          'success',
          `Đã mở lại dự án "${project.scriptTitle}"`,
          `Khôi phục ${project.lines.length} câu thoại Khmer, ${project.characters.length} nhân vật và cấu hình mixer.`
        );
      } catch {
        pushToast(
          'error',
          'Đọc tệp dự án thất bại',
          'Vui lòng chọn tệp .khmerproj.json hợp lệ.'
        );
      }
    })();
  };

  const handleRenameTake = (id: string, nextTitle: string) => {
    const trimmed = nextTitle.trim();
    if (!trimmed) return;
    setHistory((prev) =>
      prev.map((item) => (item.id === id ? { ...item, title: trimmed } : item))
    );
    void renameRecordingInDb(id, trimmed);
    pushToast('info', 'Đã đổi tên bản thu', trimmed);
  };

  const handleDeleteTake = (id: string) => {
    if (playingHistoryTakeId === id) {
      pauseWaveformPlayer();
    }
    unavailableIdbBlobFallbackRef.current.delete(id);
    const nextHistory = historyRef.current.filter((t) => t.id !== id);
    setHistory(nextHistory);
    if (activeTakeId === id) {
      setActiveTakeId(nextHistory[0]?.id ?? null);
      if (activeTakeBlobsRef.current?.takeId === id) {
        setActiveTakeBlobs(null);
      }
    }
    void deleteRecordingFromDb(id);
    pushToast('info', 'Đã xóa bản thu khỏi lịch sử');
  };

  const handleClearAllTakes = () => {
    pauseWaveformPlayer();
    unavailableIdbBlobFallbackRef.current.clear();
    setHistory([]);
    setActiveTakeId(null);
    setActiveTakeBlobs(null);
    setPlayingHistoryTakeId(null);
    void clearAllRecordingsFromDb(currentUser?.id);
    pushToast('info', 'Đã xóa toàn bộ lịch sử bản thu của tài khoản này');
  };

  const handleUpdateMixerSettings = (patch: Partial<MixerSettings>) => {
    if (
      patch.bgmSelection !== undefined &&
      patch.bgmSelection !== mixerSettings.bgmSelection &&
      playingAudioKey?.startsWith('bgm:')
    ) {
      previewPlayer.stop();
      setPlayingAudioKey(null);
    }
    setMixerSettings((prev) => ({ ...prev, ...patch }));
  };

  const isRendering =
    progress.stage === 'synthesizing' || progress.stage === 'mixing';

  // Gate 1: Auth session bootstrap loading state
  if (authLoading) {
    return (
      <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-700 dark:text-slate-300 flex items-center justify-center p-4">
        <div className="inline-flex items-center gap-2.5 text-sm font-medium">
          <Loader2 className="w-4 h-4 animate-spin text-cyan-600 dark:text-cyan-400" aria-hidden="true" />
          <span>Đang tải phiên tài khoản Khmer AI Voice Studio Pro...</span>
        </div>
      </div>
    );
  }

  // Gate 2: Unauthenticated or Supabase Password Recovery flow
  if (!currentUser || isPasswordRecoveryMode) {
    return (
      <AuthGateScreen
        theme={theme}
        onToggleTheme={() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
        authMode={authBackendMode}
        supabaseDiagnostics={supabaseDiagnostics}
        isPasswordRecoveryMode={isPasswordRecoveryMode}
        sessionNotice={forcedLogoutNotice}
        onDismissSessionNotice={() => setForcedLogoutNotice(null)}
        onCompleteRecovery={() => {
          setIsPasswordRecoveryMode(false);
          void getCurrentUserProfile().then((p) => {
            if (p) setCurrentUser(p);
          });
        }}
        onAuthenticated={(profile) => {
          setForcedLogoutNotice(null);
          setCurrentUser(profile);
          pushToast(
            'success',
            `Xin chào ${profile.fullName}!`,
            profile.authMode === 'supabase'
              ? 'Đang tự động đồng bộ Kho API Key mã hóa từ Cloud.'
              : 'Đã nạp Kho API Key & lịch sử bản thu riêng của tài khoản.'
          );
        }}
      />
    );
  }

  // Gate 3: Commercial Account Status Check
  // Strictly lock full-screen ONLY when account is manually locked (`status === 'locked'`).
  // Expired accounts stay signed in so users can still play/download IndexedDB history & manage API Keys!
  const commercialAccess = evaluateCommercialAccess(currentUser);
  if (commercialAccess.isLocked) {
    const lockedEval = evaluateAccountAccess(currentUser);
    return (
      <AccountStatusGate
        profile={currentUser}
        evaluation={lockedEval}
        theme={theme}
        onToggleTheme={() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
        onSignOut={handleSignOut}
      />
    );
  }

  const isCreationLocked = !commercialAccess.canCreateNewContent;
  const batchAccess = canUseBatchQueueAccess(commercialAccess);
  const step1Done = validLines.length > 0 || Boolean(mediaFile);
  const step2Done =
    visibleCharacters.length > 0 && visibleCharacters.every((c) => Boolean(c.voiceId));
  const step3Done = Boolean(activeTake) || Boolean(exportedVideo);

  const selectedCustomBgmName =
    customBgmList.find((b) => b.id === mixerSettings.bgmSelection)?.name ?? null;

  const videoExportPanelProps = {
    videoFileName: mediaFile?.name,
    autoSaveEnabled: autoSaveVideoEnabled,
    onToggleAutoSave: setAutoSaveVideoEnabled,
    folderName: autoSaveFolderName,
    folderPermission,
    canPickFolderInEnv: pickerEnv.canPickFolder,
    isIframeEnv: pickerEnv.inIframe,
    iframeBlockedHintVisible,
    onPickFolder: handlePickAutoSaveFolder,
    onClearFolder: handleClearAutoSaveFolder,
    onRegrantFolderPermission: handleRegrantFolderPermission,
    exportTrackMode,
    onChangeExportTrackMode: setExportTrackMode,
    originalAudioPercent,
    onChangeOriginalAudioPercent: setOriginalAudioPercent,
    forceCfrSync,
    onToggleForceCfrSync: setForceCfrSync,
    isExportingVideo,
    exportProgressPercent,
    exportProgressLabel,
    exportError,
    onExportVideo: () => void handleExportDubbedVideo(),
    onCancelExport: handleCancelExportVideo,
    exportedVideo,
    isSavingCopy: isSavingVideoCopy,
    onSaveExportedVideoAgain: handleSaveExportedVideoAgain,
    onClearExportedVideo: handleClearExportedVideo,
  };

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-[#0B1120] text-slate-900 dark:text-slate-100 flex transition-colors">
      {/* ZONE 1: LEFT NAVIGATION SIDEBAR (Desktop Fixed Rail + Mobile Drawer) */}
      <StudioSidebar
        activeView={workspaceView}
        onSelectView={(nextView) => {
          setWorkspaceView(nextView);
          window.scrollTo({ top: 0, behavior: 'smooth' });
        }}
        mobileOpen={isMobileSidebarOpen}
        onCloseMobile={() => setIsMobileSidebarOpen(false)}
        batchCount={batchItems.length}
        historyCount={history.length}
        activeGlossaryCount={activeGlossaryCount}
        poolReadyCount={apiKeyVaultCounts.readyCount}
        poolTotalCount={apiKeyVaultCounts.totalCount}
        activeKeyEffectiveStatus={activeKeyEffectiveStatus}
        commercialAccess={commercialAccess}
        onOpenGlossaryModal={() => setIsGlossaryModalOpen(true)}
        onOpenApiKeyModal={() => openApiKeyModal('single')}
        onOpenAdminModal={() => setIsAdminModalOpen(true)}
        onOpenLicenseModal={() => setIsLicenseModalOpen(true)}
      />

      {/* RIGHT CONTENT SHELL (Top Bar + Main Workspace + Footer) */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* ZONE 2: SLIM TOP BAR (3-Step Progress Center + Auto-Pilot & Account Right) */}
        <header className="sticky top-0 z-30 bg-white/95 dark:bg-[#0D1629]/95 backdrop-blur-md border-b border-slate-200 dark:border-white/10">
          <div className="max-w-[1440px] mx-auto px-3 sm:px-5 h-14 flex items-center justify-between gap-2 sm:gap-3">
            {/* LEFT: Mobile Sidebar Toggle + Mobile Brand / Desktop View Context */}
            <div className="flex items-center gap-2 min-w-0 shrink-0">
              <button
                type="button"
                data-testid="mobile-sidebar-toggle"
                onClick={() => setIsMobileSidebarOpen(true)}
                aria-label="Mở thanh điều hướng"
                className="lg:hidden p-2 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-[#16213A] dark:hover:bg-[#1e2d4f] border border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-200 transition-colors"
              >
                <Menu className="w-4 h-4" aria-hidden="true" />
              </button>

              <button
                type="button"
                onClick={() => handleSelectStudioStep(1)}
                className="lg:hidden inline-flex items-center gap-2 text-left min-w-0"
              >
                <span className="w-7 h-7 rounded-lg bg-gradient-to-br from-cyan-400 via-sky-500 to-violet-500 flex items-center justify-center text-slate-950 shrink-0">
                  <AudioLines className="w-4 h-4" aria-hidden="true" />
                </span>
                <span className="text-xs font-extrabold tracking-tight text-slate-900 dark:text-white truncate">
                  KhmerVoiceAI
                </span>
              </button>

              <div className="hidden lg:flex items-center gap-2 text-xs font-semibold text-slate-500 dark:text-slate-400 min-w-[120px]">
                {workspaceView === 'batch' ? (
                  <span className="text-slate-900 dark:text-white font-bold">
                    Batch 10 video
                  </span>
                ) : workspaceView === 'history' ? (
                  <span className="text-slate-900 dark:text-white font-bold">
                    Lịch sử xuất
                  </span>
                ) : (
                  <span className="text-cyan-700 dark:text-[#22D3EE] font-bold">
                    Studio AI
                  </span>
                )}
              </div>
            </div>

            {/* CENTER (Desktop lg+): 3-Step Workspace Progress */}
            <div className="hidden lg:flex items-center justify-center shrink-0">
              <StudioStepperBar
                variant="header"
                activeStep={activeStep}
                onSelectStep={handleSelectStudioStep}
                hasStep1Done={step1Done}
                hasStep2Done={step2Done}
                hasStep3Done={step3Done}
                voiceMode={voiceMode}
                lineCount={lines.length}
                hasMediaFile={Boolean(mediaFile)}
              />
            </div>

            {/* RIGHT: Live Quota Pill + Auto-Pilot (1 chạm) Switch + Account Menu (with Theme & Cache inside) */}
            <div className="flex items-center gap-2 min-w-0 shrink-0">
              {topBarQuotaSnapshot.geminiCallsToday > 0 ||
              topBarQuotaSnapshot.totalSavedFromGemini > 0 ? (
                (() => {
                  const hasHighQuotaWarning =
                    topBarQuotaSnapshot.gemini429Today >= 3 ||
                    topBarQuotaSnapshot.models.some((m) => m.usagePct >= 80);
                  return (
                    <button
                      type="button"
                      data-testid="topbar-quota-pill"
                      onClick={() => openApiKeyModal('single')}
                      title={`Đo Quota Ngày (reset 00:00 PT): ${topBarQuotaSnapshot.geminiCallsToday} lượt Gemini (${topBarQuotaSnapshot.gemini429Today} lần 429) · Giảm tải ${topBarQuotaSnapshot.totalSavedFromGemini} lượt (${topBarQuotaSnapshot.offloadRatioPct}%). Bấm để xem chi tiết.`}
                      className={`hidden md:inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border text-[11px] font-mono tabular-nums font-bold transition-colors whitespace-nowrap shrink-0 ${
                        hasHighQuotaWarning
                          ? 'bg-amber-500/15 border-amber-500/50 text-amber-800 dark:text-amber-200 hover:bg-amber-500/25'
                          : 'bg-slate-100 hover:bg-slate-200 dark:bg-[#16213A] dark:hover:bg-[#1e2d4f] border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-200'
                      }`}
                    >
                      <Gauge
                        className={`w-3.5 h-3.5 shrink-0 ${
                          hasHighQuotaWarning
                            ? 'text-amber-600 dark:text-amber-300'
                            : 'text-cyan-600 dark:text-[#22D3EE]'
                        }`}
                        aria-hidden="true"
                      />
                      <span>{topBarQuotaSnapshot.geminiCallsToday} API</span>
                      {topBarQuotaSnapshot.offloadRatioPct > 0 ? (
                        <span className="text-emerald-700 dark:text-emerald-300">
                          · -{topBarQuotaSnapshot.offloadRatioPct}%
                        </span>
                      ) : null}
                      {topBarQuotaSnapshot.gemini429Today > 0 ? (
                        <span className="text-amber-700 dark:text-amber-300">
                          · {topBarQuotaSnapshot.gemini429Today}×429
                        </span>
                      ) : null}
                    </button>
                  );
                })()
              ) : null}

              <button
                type="button"
                role="switch"
                aria-checked={autoPilotEnabled}
                data-testid="topbar-autopilot-toggle"
                onClick={() => setAutoPilotEnabled((prev) => !prev)}
                title="Bật Auto-Pilot (1 chạm): tự động phân tích, chọn giọng và tạo lồng tiếng"
                className={`inline-flex items-center gap-2 px-2.5 py-1.5 rounded-xl border text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                  autoPilotEnabled
                    ? 'bg-cyan-50 dark:bg-cyan-500/12 border-cyan-500/50 text-cyan-800 dark:text-[#22D3EE]'
                    : 'bg-slate-100 dark:bg-[#16213A] border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-300 hover:border-slate-300 dark:hover:border-white/20'
                }`}
              >
                <Zap
                  className={`w-3.5 h-3.5 shrink-0 ${
                    autoPilotEnabled
                      ? 'text-cyan-600 dark:text-[#22D3EE]'
                      : 'text-slate-400 dark:text-slate-500'
                  }`}
                  aria-hidden="true"
                />
                <span className="hidden sm:inline">Auto-Pilot (1 chạm)</span>
                <span className="sm:hidden">Auto</span>
                <span
                  aria-hidden="true"
                  className={`relative inline-flex h-4 w-7 shrink-0 items-center rounded-full border transition-colors ${
                    autoPilotEnabled
                      ? 'bg-[#22D3EE] border-cyan-400'
                      : 'bg-slate-300 dark:bg-slate-700 border-slate-300 dark:border-slate-600'
                  }`}
                >
                  <span
                    className={`inline-block h-2.5 w-2.5 rounded-full bg-white transition-transform ${
                      autoPilotEnabled ? 'translate-x-3.5' : 'translate-x-0.5'
                    }`}
                  />
                </span>
              </button>

              <AccountMenuHeader
                profile={currentUser}
                isAdmin={commercialAccess.isAdmin}
                theme={theme}
                onToggleTheme={() =>
                  setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))
                }
                syncState={accountSyncState}
                lastSyncedAtIso={lastSyncedAtIso}
                onSyncNow={handleManualSyncKeysNow}
                onOpenLicenseModal={() => setIsLicenseModalOpen(true)}
                onOpenClearCache={() => setIsClearCacheModalOpen(true)}
                onOpenDiagnosticsModal={() => setIsDiagnosticsModalOpen(true)}
                onSignOut={handleSignOut}
                onNotify={(tone, title, desc) => pushToast(tone, title, desc)}
              />
            </div>
          </div>

          {/* Mobile / Tablet Compact 3-Step Switcher Row (< lg) when in Studio AI */}
          {workspaceView === 'studio' ? (
            <div className="lg:hidden">
              <StudioStepperBar
                variant="mobile-bar"
                activeStep={activeStep}
                onSelectStep={handleSelectStudioStep}
                hasStep1Done={step1Done}
                hasStep2Done={step2Done}
                hasStep3Done={step3Done}
                voiceMode={voiceMode}
                lineCount={lines.length}
                hasMediaFile={Boolean(mediaFile)}
                onOpenClearCache={() => setIsClearCacheModalOpen(true)}
                isClearingCache={isClearingCache}
              />
            </div>
          ) : null}
        </header>

        {/* Global System Announcement Banner (Managed by Admin) */}
        <SystemAnnouncementBanner
          announcement={systemAnnouncement}
          dismissedKey={dismissedAnnouncementKey}
          onDismiss={setDismissedAnnouncementKey}
        />

        {/* Local Preview Demo Admin Indicator Bar */}
        {currentUser.authMode === 'local' && currentUser.role === 'admin' ? (
          <div
            data-testid="local-demo-admin-bar"
            className="w-full bg-slate-100 dark:bg-[#111A2E]/90 border-b border-slate-200 dark:border-white/10"
          >
            <div className="max-w-[1440px] mx-auto px-4 sm:px-6 py-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-600 dark:text-slate-300">
              <span className="inline-flex items-center gap-1.5">
                <Shield className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0" aria-hidden="true" />
                <span>Chế độ Demo Cục bộ — Đã cấp quyền Admin để test</span>
              </span>
              <button
                type="button"
                onClick={() => setIsAdminModalOpen(true)}
                className="font-semibold text-amber-700 dark:text-amber-300 hover:underline whitespace-nowrap"
              >
                Mở Quản trị (Admin)
              </button>
            </div>
          </div>
        ) : null}

        {/* ZONE 3: MAIN WORKSPACE */}
        <main className="flex-1 max-w-[1380px] w-full mx-auto px-3 sm:px-6 pt-5 sm:pt-6 pb-16 space-y-5">
          {/* Expired Plan Banner */}
          {commercialAccess.isExpired ? (
            <div
              role="alert"
              data-testid="expired-plan-banner"
              className="rounded-2xl bg-amber-50 dark:bg-amber-500/10 border border-amber-300 dark:border-amber-500/40 px-4 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
            >
              <div className="flex items-start gap-2.5 min-w-0">
                <AlertTriangle
                  className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5"
                  aria-hidden="true"
                />
                <div className="min-w-0">
                  <p className="text-xs sm:text-sm font-bold text-amber-950 dark:text-amber-100">
                    Gói sử dụng của tài khoản đã hết hạn
                    {commercialAccess.expiresAtFormatted
                      ? ` (hết hạn ngày ${commercialAccess.expiresAtFormatted})`
                      : ''}
                  </p>
                  <p className="text-xs text-amber-800/90 dark:text-amber-200/85 mt-0.5 leading-relaxed">
                    Các nút tạo mới tạm khóa. Bạn vẫn có thể xem, nghe, tải lại toàn bộ lịch sử bản thu cũ và quản lý Kho API Key bình thường.
                  </p>
                </div>
              </div>
              <button
                type="button"
                data-testid="expired-banner-renew-button"
                onClick={() => setIsLicenseModalOpen(true)}
                className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-bold transition-colors whitespace-nowrap shrink-0"
              >
                <Crown className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Nhập mã kích hoạt / Gia hạn ngay</span>
              </button>
            </div>
          ) : null}

          {/* Active Pipeline Status Banner (when busy or error outside Step 3) */}
          {(workspaceView !== 'studio' || activeStep !== 3) && progress.stage !== 'idle' ? (
            <div className="max-w-5xl mx-auto">
              <PipelineStatusBar
                progress={progress}
                isAdmin={commercialAccess.isAdmin}
                analysisStartedAtMs={analysisStartedAtMs}
                onCancelAnalysis={
                  mediaStepIndex !== null || isRendering || isRunningAutoPilot
                    ? handleCancelActivePipeline
                    : undefined
                }
                onDismissError={() => {
                  clearFailedAction();
                  setProgress({
                    stage: 'idle',
                    message: 'Sẵn sàng biên kịch, phân vai và lồng tiếng Khmer bản xứ.',
                  });
                }}
                onOpenApiKeyModal={(tab) => openApiKeyModal(tab ?? 'single')}
                onRetry={
                  hasRetryAction
                    ? () => {
                        lastFailedActionRef.current?.();
                      }
                    : undefined
                }
              />
            </div>
          ) : null}

          {/* VIEW: BATCH 10 VIDEO */}
          {workspaceView === 'batch' ? (
            <ScriptTranslatorSection
              viewMode="batch"
              voiceMode={voiceMode}
              onChangeVoiceMode={handleChangeVoiceMode}
              isManualVoiceModeLocked={isManualVoiceModeLocked}
              onUnlockManualVoiceMode={handleUnlockManualVoiceMode}
              activeTab={step1Tab}
              onChangeTab={setStep1Tab}
              vietnameseInput={vietnameseInput}
              onVietnameseInputChange={(val) => {
                setVietnameseInput(val);
                if (validationError) setValidationError(null);
              }}
              selectedContext={selectedContext}
              onSelectContext={setSelectedContext}
              onTranslate={handleTranslate}
              isTranslating={progress.stage === 'translating' && mediaStepIndex === null}
              validationError={validationError}
              scriptTitle={scriptTitle}
              contextSummary={contextSummary}
              isCollapsed={false}
              onToggleCollapse={() => setIsStep1Collapsed((v) => !v)}
              lastUsedAnalysisModel={lastUsedAnalysisModel}
              isLoadingModels={isLoadingModels}
              onRefreshModels={handleRefreshAnalysisModels}
              aiSpeakerBadge={aiSpeakerBadge}
              isDetectingSpeakers={isDetectingSpeakers}
              onRescanSpeakers={() =>
                void handleQuickDetectSpeakers(undefined, { forceRescan: true })
              }
              mediaFile={mediaFile}
              mediaPreviewUrl={mediaPreviewUrl}
              mediaDurationSec={mediaDurationSec}
              onMediaDurationDetected={(dur) => {
                setMediaDurationSec(dur);
                if (currentUserRef.current) {
                  const durCheck = checkVideoDurationAllowance(
                    dur,
                    evaluateCommercialAccess(currentUserRef.current)
                  );
                  if (!durCheck.allowed && durCheck.reason) {
                    setMediaError(durCheck.reason);
                  }
                }
              }}
              mediaError={mediaError}
              mediaRawError={mediaRawError}
              isAnalyzingMedia={mediaStepIndex !== null}
              mediaStepIndex={mediaStepIndex}
              mediaStepLabel={mediaStepLabel}
              autoAnalyzeOnDrop={autoAnalyzeOnDrop}
              onToggleAutoAnalyzeOnDrop={setAutoAnalyzeOnDrop}
              autoPilotEnabled={autoPilotEnabled}
              onToggleAutoPilot={setAutoPilotEnabled}
              onRunAutoPilot={() => void handleRunAutoPilot()}
              isRunningAutoPilot={isRunningAutoPilot}
              smartVocalRemovalEnabled={mixerSettings.keepOriginalVideoAudio}
              onToggleSmartVocalRemoval={(enabled) =>
                handleUpdateMixerSettings({ keepOriginalVideoAudio: enabled })
              }
              translationQuality={translationQuality}
              onTranslationQualityChange={setTranslationQuality}
              onSelectMediaFile={handleSelectMediaFile}
              onClearMediaFile={handleClearMediaFile}
              onAnalyzeMedia={() => void handleAnalyzeMedia()}
              onRetryMediaAction={() => {
                if (lastMediaActionRef.current) {
                  lastMediaActionRef.current();
                } else {
                  void handleAnalyzeMedia();
                }
              }}
              isCreationLocked={isCreationLocked}
              maxVideoDurationSec={commercialAccess.maxVideoDurationSec}
              onOpenUpgradeModal={() => setIsLicenseModalOpen(true)}
              isAdmin={commercialAccess.isAdmin}
              zeroConfigStatus={zeroConfigStatus}
              hasPersonalApiKey={apiKeyState.keys.length > 0}
              effectiveReadyKeyCount={apiKeyVaultCounts.readyCount}
              onOpenApiKeyModal={() => openApiKeyModal('single')}
              onOpenApiKeyGuide={() => openApiKeyModal('bulk', { expandGuide: true })}
              batchAccessAllowed={batchAccess.allowed}
              batchAccessReason={batchAccess.reason}
              batchItems={batchItems}
              isBatchRunning={isBatchRunning}
              isBatchPaused={isBatchPaused}
              autoSaveFolderName={autoSaveFolderName}
              onAddBatchFiles={handleAddBatchFiles}
              onRemoveBatchItem={handleRemoveBatchItem}
              onClearBatchQueue={handleClearBatchQueue}
              onStartBatchQueue={() => void handleStartBatchQueue()}
              onRetryFailedBatchItems={handleRetryFailedBatchItems}
              onTogglePauseBatchQueue={handleTogglePauseBatchQueue}
              onCancelBatchQueue={handleCancelBatchQueue}
              lineCount={lines.length}
              onGoToStep2={() => handleSelectStudioStep(2)}
              onGoToStep3={() => handleSelectStudioStep(3)}
            />
          ) : null}

          {/* VIEW: LỊCH SỬ XUẤT */}
          {workspaceView === 'history' ? (
            <div data-testid="history-workspace-view" className="max-w-4xl mx-auto space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2.5">
                  <span className="w-9 h-9 rounded-xl bg-cyan-500/12 border border-cyan-500/25 text-cyan-600 dark:text-[#22D3EE] flex items-center justify-center shrink-0">
                    <History className="w-4 h-4" aria-hidden="true" />
                  </span>
                  <div>
                    <h1 className="text-base font-bold text-slate-900 dark:text-white">
                      Lịch sử xuất &amp; Bản thu đã lưu
                    </h1>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Nghe lại, tải file .WAV, khôi phục kịch bản cũ hoặc ghép xuất lại Video .MP4
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setWorkspaceView('studio')}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-white dark:bg-[#111A2E] hover:bg-slate-100 dark:hover:bg-[#16213A] border border-slate-200 dark:border-white/10 text-xs font-bold text-slate-700 dark:text-slate-200 transition-colors"
                >
                  <span>Quay lại Studio AI</span>
                </button>
              </div>

              <RenderAndHistoryPanel
                collapsibleInStep3={false}
                voiceMode={voiceMode}
                theme={theme}
                isAdmin={commercialAccess.isAdmin}
                settings={mixerSettings}
                apiEstimate={apiEstimate}
                mediaDurationSec={mediaDurationSec}
                hasVideoSource={hasVideoSource}
                onOpenSyncVideoPreview={() => {
                  previewPlayer.stop();
                  pauseWaveformPlayer();
                  setPlayingAudioKey(null);
                  setPlayingPreviewCharacterId(null);
                  setPlayingVoiceId(null);
                  setIsSyncPreviewOpen(true);
                }}
                onUpdateSettings={handleUpdateMixerSettings}
                onRenderMix={() => void handleRenderMix()}
                isRendering={isRendering}
                canRender={validLines.length > 0}
                statusMessage={progress.message}
                activeTake={activeTake}
                history={history}
                isLoadingHistory={isLoadingHistory}
                playingHistoryTakeId={playingHistoryTakeId}
                waveformPlaySignal={waveformPlaySignal}
                onWaveformPlaybackChange={handleWaveformPlaybackChange}
                onSelectTake={(take) => {
                  setActiveTakeId(take.id);
                  const restoredMetrics = cloneLineTimingMetrics(
                    take.lineTimingMetrics ?? take.scriptSnapshot?.lineTimingMetrics
                  );
                  if (restoredMetrics) {
                    setLineTimingMetrics(restoredMetrics);
                  }
                }}
                onPlayPauseTake={handlePlayPauseTake}
                onDownloadTake={handleDownloadTake}
                onRestoreScript={handleRestoreScript}
                onRenameTake={handleRenameTake}
                onDeleteTake={handleDeleteTake}
                onClearAllTakes={handleClearAllTakes}
                isCreationLocked={isCreationLocked}
                canExportMp4={commercialAccess.canExportMp4}
                canUseAutoSaveFolder={commercialAccess.canUseAutoSaveFolder}
                isPlanExpired={commercialAccess.isExpired}
                onOpenUpgradeModal={() => setIsLicenseModalOpen(true)}
                videoExport={videoExportPanelProps}
              />
            </div>
          ) : null}

          {/* VIEW: STUDIO AI (3-Step Progressive Disclosure Workspace) */}
          {workspaceView === 'studio' && activeStep === 1 ? (
            <ScriptTranslatorSection
              viewMode="studio"
              voiceMode={voiceMode}
              onChangeVoiceMode={handleChangeVoiceMode}
              isManualVoiceModeLocked={isManualVoiceModeLocked}
              onUnlockManualVoiceMode={handleUnlockManualVoiceMode}
              activeTab={step1Tab}
              onChangeTab={setStep1Tab}
              vietnameseInput={vietnameseInput}
              onVietnameseInputChange={(val) => {
                setVietnameseInput(val);
                if (validationError) setValidationError(null);
              }}
              selectedContext={selectedContext}
              onSelectContext={setSelectedContext}
              onTranslate={handleTranslate}
              isTranslating={progress.stage === 'translating' && mediaStepIndex === null}
              validationError={validationError}
              scriptTitle={scriptTitle}
              contextSummary={contextSummary}
              isCollapsed={false}
              onToggleCollapse={() => setIsStep1Collapsed((v) => !v)}
              lastUsedAnalysisModel={lastUsedAnalysisModel}
              isLoadingModels={isLoadingModels}
              onRefreshModels={handleRefreshAnalysisModels}
              aiSpeakerBadge={aiSpeakerBadge}
              isDetectingSpeakers={isDetectingSpeakers}
              onRescanSpeakers={() =>
                void handleQuickDetectSpeakers(undefined, { forceRescan: true })
              }
              mediaFile={mediaFile}
              mediaPreviewUrl={mediaPreviewUrl}
              mediaDurationSec={mediaDurationSec}
              onMediaDurationDetected={(dur) => {
                setMediaDurationSec(dur);
                if (currentUserRef.current) {
                  const durCheck = checkVideoDurationAllowance(
                    dur,
                    evaluateCommercialAccess(currentUserRef.current)
                  );
                  if (!durCheck.allowed && durCheck.reason) {
                    setMediaError(durCheck.reason);
                  }
                }
              }}
              mediaError={mediaError}
              mediaRawError={mediaRawError}
              isAnalyzingMedia={mediaStepIndex !== null}
              mediaStepIndex={mediaStepIndex}
              mediaStepLabel={mediaStepLabel}
              autoAnalyzeOnDrop={autoAnalyzeOnDrop}
              onToggleAutoAnalyzeOnDrop={setAutoAnalyzeOnDrop}
              autoPilotEnabled={autoPilotEnabled}
              onToggleAutoPilot={setAutoPilotEnabled}
              onRunAutoPilot={() => void handleRunAutoPilot()}
              isRunningAutoPilot={isRunningAutoPilot}
              smartVocalRemovalEnabled={mixerSettings.keepOriginalVideoAudio}
              onToggleSmartVocalRemoval={(enabled) =>
                handleUpdateMixerSettings({ keepOriginalVideoAudio: enabled })
              }
              translationQuality={translationQuality}
              onTranslationQualityChange={setTranslationQuality}
              onOpenBatchView={() => setWorkspaceView('batch')}
              onSelectMediaFile={handleSelectMediaFile}
              onClearMediaFile={handleClearMediaFile}
              onAnalyzeMedia={() => void handleAnalyzeMedia()}
              onRetryMediaAction={() => {
                if (lastMediaActionRef.current) {
                  lastMediaActionRef.current();
                } else {
                  void handleAnalyzeMedia();
                }
              }}
              isCreationLocked={isCreationLocked}
              maxVideoDurationSec={commercialAccess.maxVideoDurationSec}
              onOpenUpgradeModal={() => setIsLicenseModalOpen(true)}
              isAdmin={commercialAccess.isAdmin}
              zeroConfigStatus={zeroConfigStatus}
              hasPersonalApiKey={apiKeyState.keys.length > 0}
              effectiveReadyKeyCount={apiKeyVaultCounts.readyCount}
              onOpenApiKeyModal={() => openApiKeyModal('single')}
              onOpenApiKeyGuide={() => openApiKeyModal('bulk', { expandGuide: true })}
              batchAccessAllowed={batchAccess.allowed}
              batchAccessReason={batchAccess.reason}
              batchItems={batchItems}
              isBatchRunning={isBatchRunning}
              isBatchPaused={isBatchPaused}
              autoSaveFolderName={autoSaveFolderName}
              onAddBatchFiles={handleAddBatchFiles}
              onRemoveBatchItem={handleRemoveBatchItem}
              onClearBatchQueue={handleClearBatchQueue}
              onStartBatchQueue={() => void handleStartBatchQueue()}
              onRetryFailedBatchItems={handleRetryFailedBatchItems}
              onTogglePauseBatchQueue={handleTogglePauseBatchQueue}
              onCancelBatchQueue={handleCancelBatchQueue}
              lineCount={lines.length}
              onGoToStep2={() => handleSelectStudioStep(2)}
              onGoToStep3={() => handleSelectStudioStep(3)}
            />
          ) : null}

          {/* STEP 2 WORKSPACE: Voice & Character Casting */}
          {workspaceView === 'studio' && activeStep === 2 ? (
            <CharacterCastSection
              voiceMode={voiceMode}
              characters={visibleCharacters}
              relationshipSummary={relationshipSummary}
              contextSummary={contextSummary}
              onUpdateCharacter={handleUpdateCharacter}
              onAutoCast={handleAutoCast}
              isAutoCasting={progress.stage === 'casting'}
              castingRationale={castingRationale}
              onPreviewCharacterVoice={handlePreviewCharacterVoice}
              previewingCharacterId={previewingCharacterId}
              playingPreviewCharacterId={playingPreviewCharacterId}
              previewingVoiceId={previewingVoiceId}
              playingVoiceId={playingVoiceId}
              cachedPreviewKeys={cachedPreviewKeys}
              isCreationLocked={isCreationLocked}
              isAdmin={commercialAccess.isAdmin}
              onProceedToStep3={() => handleSelectStudioStep(3)}
            />
          ) : null}

          {/* STEP 3 WORKSPACE: Left = Bilingual Dialogue Cards | Right = Video Preview + Tabbed Control Panel */}
          {workspaceView === 'studio' && activeStep === 3 ? (
            <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,55%)_minmax(360px,45%)] gap-5 items-start">
              {/* LEFT COLUMN: Spacious Bilingual Dialogue Cards */}
              <div className="min-w-0">
                <DialogueTimelineSection
                  voiceMode={voiceMode}
                  lines={lines}
                  characters={visibleCharacters}
                  videoTimeSync={mixerSettings.videoTimeSync}
                  lineTimingMetrics={lineTimingMetrics}
                  mergeAdjacentTtsEnabled={mergeAdjacentTtsEnabled}
                  onToggleMergeAdjacentTts={setMergeAdjacentTtsEnabled}
                  onAddLine={handleAddLine}
                  onUpdateLine={handleUpdateLine}
                  onDeleteLine={handleDeleteLine}
                  onMoveLine={handleMoveLine}
                  onPreviewLine={(line) => void handlePreviewDialogueLine(line)}
                  previewingLineId={previewingLineId}
                  playingLineId={playingLineId}
                  cachedLineIds={cachedLineIds}
                  activeVideoLineId={activeVideoLineId}
                  selectedSubtitleSegmentId={
                    subtitleEditScope === 'segment'
                      ? effectiveSelectedSubtitleSegmentId
                      : null
                  }
                  onEditSegmentSubtitle={handleEditSegmentSubtitle}
                  onResetSegmentSubtitleStyle={handleResetSegmentSubtitleStyle}
                  isCreationLocked={isCreationLocked}
                  isAdmin={commercialAccess.isAdmin}
                  scriptTitle={scriptTitle}
                  defaultPauseSec={mixerSettings.linePauseSec}
                  onExportProject={handleExportProject}
                  onImportProjectFile={handleImportProjectFile}
                  onCollapseToSingleSpeaker={handleCollapseToSingleSpeaker}
                  onNotify={(tone, title, desc) => pushToast(tone, title, desc)}
                />
              </div>

              {/* RIGHT STICKY COLUMN: Video Preview Top + Tabbed Control Panel Below */}
              <aside className="space-y-3.5 lg:sticky lg:top-[72px] lg:max-h-[calc(100vh-88px)] lg:overflow-y-auto studio-scroll lg:pr-0.5 pb-12 min-w-0">
                <Step3VideoPreviewStage
                  compactStageOnly
                  videoUrl={mediaPreviewUrl}
                  videoFileName={mediaFile?.name}
                  hasVideoSource={hasVideoSource}
                  mediaDurationSec={mediaDurationSec}
                  activeTake={activeTake}
                  lines={lines}
                  characters={visibleCharacters}
                  voiceMode={voiceMode}
                  mixerSettings={mixerSettings}
                  isRendering={isRendering}
                  canRender={validLines.length > 0}
                  renderStatusMessage={progress.message}
                  isCreationLocked={isCreationLocked}
                  onRenderMix={() => void handleRenderMix()}
                  isExportingVideo={isExportingVideo}
                  exportProgressPercent={exportProgressPercent}
                  exportProgressLabel={exportProgressLabel}
                  canExportMp4={commercialAccess.canExportMp4}
                  onExportVideo={() => void handleExportDubbedVideo()}
                  onOpenUpgradeModal={() => setIsLicenseModalOpen(true)}
                  onOpenSyncVideoPreview={() => {
                    previewPlayer.stop();
                    pauseWaveformPlayer();
                    setPlayingAudioKey(null);
                    setPlayingPreviewCharacterId(null);
                    setPlayingVoiceId(null);
                    setIsSyncPreviewOpen(true);
                  }}
                  onGoToStep1={() => handleSelectStudioStep(1)}
                  onActiveLineChange={setActiveVideoLineId}
                  hasVocalRemovalApi={hasVocalRemovalApi}
                  isAdmin={commercialAccess.isAdmin}
                  customBgmName={selectedCustomBgmName}
                  subtitleStyle={subtitleStyle}
                  onChangeSubtitleStyle={handlePatchSubtitleStyle}
                  onSelectSubtitlePreset={handleSelectSubtitlePresetScoped}
                  subtitleEditScope={subtitleEditScope}
                  onChangeSubtitleEditScope={setSubtitleEditScope}
                  selectedSubtitleSegmentId={effectiveSelectedSubtitleSegmentId}
                  onSelectSubtitleSegmentId={setSelectedSubtitleSegmentId}
                  onResetSegmentSubtitleStyle={handleResetSegmentSubtitleStyle}
                  onApplySegmentStyleToAll={handleApplySegmentStyleToAll}
                  externalSeekRequest={previewSeekRequest}
                  lineTimingMetrics={lineTimingMetrics}
                  exportAspectRatio={exportAspectRatio}
                  onChangeExportAspectRatio={handleChangeExportAspectRatio}
                  videoFitMode={videoFitMode}
                  onChangeVideoFitMode={handleChangeVideoFitMode}
                />

                {progress.stage !== 'idle' ? (
                  <PipelineStatusBar
                    progress={progress}
                    isAdmin={commercialAccess.isAdmin}
                    analysisStartedAtMs={analysisStartedAtMs}
                    onCancelAnalysis={
                      mediaStepIndex !== null || isRendering || isRunningAutoPilot
                        ? handleCancelActivePipeline
                        : undefined
                    }
                    onDismissError={() => {
                      clearFailedAction();
                      setProgress({
                        stage: 'idle',
                        message: 'Sẵn sàng biên kịch, phân vai và lồng tiếng Khmer bản xứ.',
                      });
                    }}
                    onOpenApiKeyModal={(tab) => openApiKeyModal(tab ?? 'single')}
                    onRetry={
                      hasRetryAction
                        ? () => {
                            lastFailedActionRef.current?.();
                          }
                        : undefined
                    }
                  />
                ) : null}

                <Step3StudioControlPanel
                  voiceMode={voiceMode}
                  theme={theme}
                  lines={lines}
                  lineTimingMetrics={lineTimingMetrics}
                  scriptTitle={scriptTitle}
                  settings={mixerSettings}
                  onUpdateSettings={handleUpdateMixerSettings}
                  apiEstimate={apiEstimate}
                  mediaDurationSec={mediaDurationSec}
                  hasVideoSource={hasVideoSource}
                  hasSourceMedia={Boolean(mediaFile)}
                  hasVocalRemovalApi={hasVocalRemovalApi}
                  customBgmList={customBgmList}
                  customBgmName={selectedCustomBgmName}
                  onUploadBgm={handleUploadBgm}
                  onAuditionBgm={handleAuditionBgm}
                  playingAudioKey={playingAudioKey}
                  uploadError={uploadError}
                  onRenderMix={() => void handleRenderMix()}
                  isRendering={isRendering}
                  canRender={validLines.length > 0}
                  statusMessage={progress.message}
                  activeTake={activeTake}
                  historyCount={history.length}
                  waveformPlaySignal={waveformPlaySignal}
                  onWaveformPlaybackChange={handleWaveformPlaybackChange}
                  onDownloadTake={(take, variant) =>
                    handleDownloadTake(
                      history.find((h) => h.id === take.id) ?? take,
                      variant
                    )
                  }
                  onOpenHistoryView={() => setWorkspaceView('history')}
                  videoExport={videoExportPanelProps}
                  isCreationLocked={isCreationLocked}
                  canExportMp4={commercialAccess.canExportMp4}
                  canUseAutoSaveFolder={commercialAccess.canUseAutoSaveFolder}
                  isPlanExpired={commercialAccess.isExpired}
                  onOpenUpgradeModal={() => setIsLicenseModalOpen(true)}
                  isAdmin={commercialAccess.isAdmin}
                  onNotify={(tone, title, desc) => pushToast(tone, title, desc)}
                  subtitleStyle={subtitleStyle}
                  onChangeSubtitleStyle={handlePatchSubtitleStyle}
                  onSelectSubtitlePreset={handleSelectSubtitlePresetScoped}
                  subtitleEditScope={subtitleEditScope}
                  onChangeSubtitleEditScope={setSubtitleEditScope}
                  selectedSubtitleSegmentId={effectiveSelectedSubtitleSegmentId}
                  customSubtitleOverrideCount={customSubtitleOverrideCount}
                  onResetSegmentSubtitleStyle={handleResetSegmentSubtitleStyle}
                  onApplySegmentStyleToAll={handleApplySegmentStyleToAll}
                  onResetAllSegmentSubtitleOverrides={handleResetAllSegmentSubtitleOverrides}
                  exportAspectRatio={exportAspectRatio}
                  onChangeExportAspectRatio={handleChangeExportAspectRatio}
                  videoFitMode={videoFitMode}
                  onChangeVideoFitMode={handleChangeVideoFitMode}
                />
              </aside>
            </div>
          ) : null}
        </main>

        {/* Subtle Refined Studio Footer */}
        <footer className="border-t border-slate-200/80 dark:border-white/10 bg-white/70 dark:bg-[#0D1629]/80">
          <div className="max-w-[1440px] w-full mx-auto px-4 sm:px-6 py-2.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <span className="font-semibold text-slate-700 dark:text-slate-200">
                KhmerVoiceAI Studio Pro
              </span>
              <span>•</span>
              <span>
                {commercialAccess.isTrialActive
                  ? 'Dùng thử miễn phí 3 ngày • Đầy đủ tính năng • Xuất MP4: Sẵn sàng'
                  : commercialAccess.isExpired
                    ? 'Gói đã hết hạn • Hỗ trợ nghe & tải lại lịch sử bản thu'
                    : `${commercialAccess.planDisplayLabel} • Đầy đủ tính năng • Xuất MP4: Sẵn sàng`}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <div
                data-testid="footer-support-links"
                className="inline-flex items-center gap-1.5 text-[11px] text-slate-600 dark:text-slate-300"
              >
                <span className="font-semibold">Hỗ trợ 24/7:</span>
                <a
                  href={AUTHOR_SUPPORT_ZALO_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-testid="footer-zalo-support-link"
                  className="font-semibold text-[#0068FF] dark:text-sky-400 hover:underline"
                >
                  Zalo
                </a>
                <span className="text-slate-300 dark:text-slate-600 select-none" aria-hidden="true">
                  |
                </span>
                <a
                  href={AUTHOR_SUPPORT_TELEGRAM_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-testid="footer-telegram-support-link"
                  className="font-semibold text-[#0EA5E9] dark:text-cyan-400 hover:underline"
                >
                  Telegram
                </a>
              </div>

              {commercialAccess.isAdmin ? (
                <span className="hidden md:inline font-mono text-[10px] text-cyan-700 dark:text-cyan-300/80">
                  {hasVocalRemovalApi ? 'Demucs AI' : 'VAD+Stereo'} • WSOLA • FFmpeg Copy
                </span>
              ) : null}
            </div>
          </div>
        </footer>
      </div>

      {/* Lazy-Loaded Heavy Studio Modals (fetched on demand via React.lazy + Suspense) */}
      <Suspense
        fallback={
          isApiKeyModalOpen ||
          isGlossaryModalOpen ||
          isLicenseModalOpen ||
          (commercialAccess.isAdmin && isAdminModalOpen) ||
          isSyncPreviewOpen ||
          (commercialAccess.isAdmin && isDiagnosticsModalOpen) ||
          isClearCacheModalOpen ? (
            <div
              role="status"
              aria-live="polite"
              className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs"
            >
              <div className="flex items-center gap-2.5 rounded-xl border border-white/10 bg-[#111A2E] px-4 py-3 text-xs font-medium text-slate-200 shadow-2xl">
                <Loader2 className="h-4 w-4 animate-spin text-cyan-400" aria-hidden="true" />
                <span>Đang tải bảng điều khiển…</span>
              </div>
            </div>
          ) : null
        }
      >
        {/* API Key Pool & Auto-Failover Modal */}
        {isApiKeyModalOpen ? (
          <ApiKeyManagerModal
            open={isApiKeyModalOpen}
            initialTab={apiKeyModalInitialTab}
            expandGuideOnOpen={apiKeyModalExpandGuide}
            onClose={() => {
              setIsApiKeyModalOpen(false);
              setApiKeyModalExpandGuide(false);
            }}
            apiKeyState={apiKeyState}
            hasSystemEnvKey={effectiveHasSystemEnvKey}
            isPaidByokRequired={isPaidByokOnly}
            guideVideoUrl={zeroConfigStatus?.guideVideoUrl ?? null}
            onUpdateGroqApiKey={handleUpdateGroqApiKey}
            onUpdateGroqApiKeys={handleUpdateGroqApiKeys}
            onUpdateAzureSpeechConfig={handleUpdateAzureSpeechConfig}
            preferGroqLlmOffload={preferGroqLlmOffload}
            onTogglePreferGroqLlmOffload={handleTogglePreferGroqLlmOffload}
            preferPersonalAzureTts={preferPersonalAzureTts}
            onTogglePreferPersonalAzureTts={handleTogglePreferPersonalAzureTts}
            onAddKey={handleAddApiKey}
            onBulkAddKeys={handleBulkAddKeys}
            onSelectActiveKey={handleSelectActiveKey}
            onDeleteKey={handleDeleteApiKey}
            onDeleteKeys={handleDeleteApiKeys}
            onRenameKey={handleRenameApiKey}
            onMoveKey={handleMoveApiKey}
            onToggleAutoRotate={handleToggleAutoRotate}
            freeAiStatus={freeAiStatus}
            geminiBudgetStatus={geminiBudgetStatus}
            azureFallbackConsent={azureFallbackConsent}
            onAzureFallbackConsent={(enabled)=>{
              const id=currentUserRef.current?.id; if(!id)return;
              try{localStorage.setItem('khmer_azure_consent_'+id,enabled?'1':'0');setAzureFallbackConsent(enabled);}catch{setAzureFallbackConsent(false);}
            }}
            onUpdateKeyStatus={handleUpdateKeyStatus}
            onResetAllStatuses={handleResetAllStatuses}
            syncState={accountSyncState}
            authMode={currentUser.authMode}
            isAdmin={commercialAccess.isAdmin}
            onNotify={(tone, title, desc) => pushToast(tone, title, desc)}
          />
        ) : null}

        {/* Custom Glossary Brand & Terminology Modal */}
        {isGlossaryModalOpen ? (
          <GlossaryModal
            open={isGlossaryModalOpen}
            onClose={() => setIsGlossaryModalOpen(false)}
            entries={glossary}
            onChangeEntries={(nextEntries) => {
              const cleaned = sanitizeGlossaryEntries(nextEntries);
              glossaryRef.current = cleaned;
              setGlossary(cleaned);
            }}
            syncState={accountSyncState}
            authMode={currentUser.authMode}
            onNotify={(tone, title, desc) => pushToast(tone, title, desc)}
          />
        ) : null}

        {/* License Key Activation & Plan Upgrade Modal */}
        {isLicenseModalOpen ? (
          <LicenseActivationModal
            open={isLicenseModalOpen}
            onClose={() => setIsLicenseModalOpen(false)}
            profile={currentUser}
            onActivated={(updatedProfile, message) => {
              setCurrentUser(updatedProfile);
              pushToast('success', 'Kích hoạt gói thành công!', message);
            }}
          />
        ) : null}

        {/* Commercial Admin Dashboard Modal (Rendered strictly ONLY when role === 'admin') */}
        {commercialAccess.isAdmin && isAdminModalOpen ? (
          <AdminDashboardModal
            open={isAdminModalOpen}
            onClose={() => setIsAdminModalOpen(false)}
            adminUser={currentUser}
            onAnnouncementUpdated={(nextAnn) => {
              setSystemAnnouncement(nextAnn);
              setDismissedAnnouncementKey(null);
            }}
            onSelfProfileUpdated={(updated) => setCurrentUser(updated)}
            onNotify={(tone, title, desc) => pushToast(tone, title, desc)}
          />
        ) : null}

        {/* Synchronized Original Video + Dubbed WAV NLE Preview Modal */}
        {isSyncPreviewOpen ? (
          <SyncVideoPreviewModal
            open={isSyncPreviewOpen}
            onClose={() => setIsSyncPreviewOpen(false)}
            videoUrl={mediaPreviewUrl}
            videoFileName={mediaFile?.name || 'Video gốc'}
            take={activeTake}
            lines={lines}
            characters={visibleCharacters}
            voiceMode={voiceMode}
            lineTimingMetrics={lineTimingMetrics}
            originalSpeechDuckLevel={mixerSettings.originalSpeechDuckLevel}
            isExportingVideo={isExportingVideo}
            exportProgressPercent={exportProgressPercent}
            canExportMp4={commercialAccess.canExportMp4}
            onExportVideo={() => void handleExportDubbedVideo()}
            onOpenUpgradeModal={() => setIsLicenseModalOpen(true)}
            subtitleStyle={subtitleStyle}
            onChangeSubtitleStyle={handlePatchSubtitleStyle}
            onSelectSubtitlePreset={handleSelectSubtitlePresetScoped}
            subtitleEditScope={subtitleEditScope}
            onChangeSubtitleEditScope={setSubtitleEditScope}
            selectedSubtitleSegmentId={effectiveSelectedSubtitleSegmentId}
            onSelectSubtitleSegmentId={setSelectedSubtitleSegmentId}
            onResetSegmentSubtitleStyle={handleResetSegmentSubtitleStyle}
            onApplySegmentStyleToAll={handleApplySegmentStyleToAll}
            exportAspectRatio={exportAspectRatio}
            videoFitMode={videoFitMode}
          />
        ) : null}

        {/* Session Diagnostics & Activity Log Modal (Admin only) */}
        {commercialAccess.isAdmin && isDiagnosticsModalOpen ? (
          <DiagnosticsModal
            open={isDiagnosticsModalOpen}
            onClose={() => setIsDiagnosticsModalOpen(false)}
            authMode={currentUser.authMode}
            activeModel={lastUsedAnalysisModel}
            onNotify={(tone, title, desc) => pushToast(tone, title, desc)}
          />
        ) : null}

        {/* Clear Cache Confirmation Modal */}
        {isClearCacheModalOpen ? (
          <ClearCacheModal
            open={isClearCacheModalOpen}
            onClose={() => setIsClearCacheModalOpen(false)}
            onConfirmClear={handleClearAllStudioCache}
            isClearing={isClearingCache}
            inMemoryVoiceCount={synthesizedLineCacheRef.current.size}
            inMemoryPreviewCount={cachedPreviewKeys.size}
            hasInstrumentalCache={Boolean(getCachedInstrumentalTrack(mediaFile))}
            isAdmin={commercialAccess.isAdmin}
          />
        ) : null}
      </Suspense>

      {/* Corner Toast Notifications */}
      <ToastContainer toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}
