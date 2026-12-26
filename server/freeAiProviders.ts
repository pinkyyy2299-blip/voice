import type { ActiveUserAuthSuccess } from './adminAuthGuard.ts';
import type { TranscribedMediaStageResult } from './geminiEngine.ts';
import type { MediaAnalysisApiResponse, AnalyzedMediaCharacter } from '../src/types.ts';
import { cleanEnvString, resolveSupabasePublicEnv } from '../src/utils/supabaseEnv.ts';
import { buildSupabaseServiceHeaders } from './supabaseServerAuth.ts';

type Env = Record<string, unknown>;
type Provider = 'azure_translate' | 'azure_speech';
export class FreeAiProviderError extends Error {
  constructor(public status: number, public code: string, message: string, public retryAfterSec?: number) {
    super(message); this.name = 'FreeAiProviderError';
  }
}

export function getFreeAiProviderAvailability(env: Env = process.env) {
  const ready = cleanEnvString(env.AZURE_FREE_F0_CONFIRMED) === '1' &&
    Boolean(resolveSupabasePublicEnv(env).supabaseUrl && cleanEnvString(env.SUPABASE_SERVICE_ROLE_KEY));
  const validRegion = (v: unknown) => /^[a-z0-9-]{2,40}$/.test(cleanEnvString(v));
  const azureTranslate = ready && Boolean(cleanEnvString(env.AZURE_TRANSLATOR_KEY)) &&
    validRegion(env.AZURE_TRANSLATOR_REGION);
  const azureSpeech = ready && Boolean(cleanEnvString(env.AZURE_SPEECH_KEY)) &&
    validRegion(env.AZURE_SPEECH_REGION);
  return { azureTranslate, azureSpeech,
    azureSpeechFirst: azureSpeech && cleanEnvString(env.AZURE_FREE_TTS_FIRST) === '1' };
}

export function canUseFreeAiProviders(auth: ActiveUserAuthSuccess): boolean {
  // Server-managed fallback is limited to authenticated active commercial accounts.
  // Existing free/trial entitlements remain unchanged; no local-demo access to shared credentials.
  return auth.mode === 'supabase' && !auth.isExpired &&
    (auth.role === 'admin' || auth.plan === 'pro' || auth.plan === 'agency');
}

async function reserve(provider: Provider, auth: ActiveUserAuthSuccess, units: number, env: Env, fetchImpl: typeof fetch) {
  const { supabaseUrl } = resolveSupabasePublicEnv(env);
  const secret = cleanEnvString(env.SUPABASE_SERVICE_ROLE_KEY);
  if (!secret || !supabaseUrl || !canUseFreeAiProviders(auth)) {
    throw new FreeAiProviderError(403, 'FREE_PROVIDER_DENIED', 'Nguồn API dự phòng chỉ dành cho tài khoản thương mại đã xác thực.');
  }
  let response: Response;
  try {
    response = await fetchImpl(supabaseUrl.replace(/\/$/, '') + '/rest/v1/rpc/reserve_free_ai_quota', {
      method: 'POST',
      headers: buildSupabaseServiceHeaders(secret, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ p_provider: provider, p_user_id: auth.userId, p_units: units }),
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    throw new FreeAiProviderError(503, 'FREE_PROVIDER_BUDGET_UNAVAILABLE', 'Chưa thể kiểm tra hạn mức dùng chung. Không gọi API khi không xác nhận được ngân sách.');
  }
  if (!response.ok) throw new FreeAiProviderError(503, 'FREE_PROVIDER_BUDGET_UNAVAILABLE', 'Cần cấu hình migration hạn mức Supabase trước khi bật nguồn API miễn phí.');
  const value = await response.json().catch(() => null) as {allowed?: boolean; reason?: string; retryAfterSec?: number} | null;
  if (value?.allowed === true) return;
  if (value?.allowed === false) {
    const monthly = value.reason === 'monthly_budget';
    const daily = value.reason === 'user_daily_budget';
    throw new FreeAiProviderError(429, monthly ? 'FREE_PROVIDER_MONTHLY_LIMIT' : daily ? 'FREE_PROVIDER_DAILY_LIMIT' : 'FREE_PROVIDER_RATE_LIMIT',
      monthly ? 'Đã chạm ngân sách miễn phí tháng của nguồn Azure.' : daily ? 'Đã chạm hạn mức miễn phí ngày của tài khoản.' : 'Nguồn Azure đang chạm nhịp gọi chung; thử lại sau.', value.retryAfterSec);
  }
  throw new FreeAiProviderError(503, 'FREE_PROVIDER_BUDGET_UNAVAILABLE', 'Không xác nhận được hạn mức; đã dừng gọi API.');
}

export interface AzureProviderQuotaBucket {
  monthlyUsed: number;
  monthlyLimit: number;
  monthlyRemaining: number;
  userDailyUsed: number;
  userDailyLimit: number;
  userDailyRemaining: number;
  rpmUsed: number;
  rpmLimit: number;
}

export interface FreeAiQuotaStatusResponse {
  configured: boolean;
  azureTranslate?: AzureProviderQuotaBucket;
  azureSpeech?: AzureProviderQuotaBucket;
}

/**
 * Read-only Azure F0 quota status check (zero external Azure calls).
 * Gracefully returns `{ configured: false }` if the hardening migration has not been applied yet.
 */
export async function getFreeAiQuotaStatus(
  auth: ActiveUserAuthSuccess,
  env: Env = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<FreeAiQuotaStatusResponse> {
  const availability = getFreeAiProviderAvailability(env);
  if (!availability.azureTranslate && !availability.azureSpeech) {
    return { configured: false };
  }
  const { supabaseUrl } = resolveSupabasePublicEnv(env);
  const secret = cleanEnvString(env.SUPABASE_SERVICE_ROLE_KEY);
  if (!secret || !supabaseUrl || !canUseFreeAiProviders(auth)) {
    return { configured: false };
  }
  try {
    const response = await fetchImpl(
      supabaseUrl.replace(/\/$/, '') + '/rest/v1/rpc/free_ai_quota_status',
      {
        method: 'POST',
        headers: buildSupabaseServiceHeaders(secret, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ p_user_id: auth.userId }),
        signal: AbortSignal.timeout(6000),
      }
    );
    if (!response.ok) return { configured: false };
    const value = (await response.json().catch(() => null)) as FreeAiQuotaStatusResponse | null;
    if (!value || value.configured !== true) return { configured: false };
    return {
      configured: true,
      ...(availability.azureTranslate && value.azureTranslate
        ? { azureTranslate: value.azureTranslate }
        : {}),
      ...(availability.azureSpeech && value.azureSpeech
        ? { azureSpeech: value.azureSpeech }
        : {}),
    };
  } catch {
    return { configured: false };
  }
}

function ensureAvailable(provider: Provider, env: Env) {
  const available = getFreeAiProviderAvailability(env);
  if (!(provider === 'azure_translate' ? available.azureTranslate : available.azureSpeech))
    throw new FreeAiProviderError(503, 'FREE_PROVIDER_NOT_CONFIGURED', 'Nguồn Azure F0 chưa được quản trị viên cấu hình.');
}

function providerFetchError(res: Response, provider: string): never {
  const retry = Number(res.headers.get('retry-after'));
  const status = res.status === 429 ? 429 : res.status >= 500 ? 503 : 502;
  throw new FreeAiProviderError(status, status === 429 ? 'FREE_PROVIDER_RATE_LIMIT' : 'FREE_PROVIDER_UPSTREAM',
    `${provider} trả lỗi HTTP ${res.status}. Kiểm tra cấu hình F0 hoặc hạn mức nhà cung cấp.`, Number.isFinite(retry) && retry > 0 ? Math.min(retry, 3600) : undefined);
}

export async function azureTranslateTranscript(
  auth: ActiveUserAuthSuccess,
  transcript: TranscribedMediaStageResult,
  env: Env = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<MediaAnalysisApiResponse> {
  ensureAvailable('azure_translate', env);
  if (!transcript || !Array.isArray(transcript.segments) || transcript.segments.length < 1 || transcript.segments.length > 500)
    throw new FreeAiProviderError(400, 'INVALID_TRANSCRIPT', 'Danh sách lời thoại không hợp lệ (tối đa 500 câu).');
  const source = transcript.segments;
  if (source.some(s => !s || typeof s.v !== 'string' || !s.v.trim() || typeof s.s !== 'string' || typeof s.e !== 'string' || typeof s.p !== 'string' || !s.p.trim()))
    throw new FreeAiProviderError(400, 'INVALID_TRANSCRIPT', 'Mỗi câu phải có nội dung, người nói và mốc thời gian.');
  const units = source.reduce((sum, s) => sum + s.v.length, 0);
  if (units < 1 || units > 20000) throw new FreeAiProviderError(400, 'INVALID_TRANSCRIPT', 'Lời thoại vượt giới hạn 20.000 ký tự mỗi lần.');
  await reserve('azure_translate', auth, units, env, fetchImpl);
  const res = await fetchImpl('https://api.cognitive.microsofttranslator.com/translate?api-version=3.0&to=km&textType=plain', {
    method: 'POST', headers: {
      'Content-Type': 'application/json',
      'Ocp-Apim-Subscription-Key': cleanEnvString(env.AZURE_TRANSLATOR_KEY),
      ...(cleanEnvString(env.AZURE_TRANSLATOR_REGION)!=='global'?{'Ocp-Apim-Subscription-Region':cleanEnvString(env.AZURE_TRANSLATOR_REGION)}:{}),
    }, body: JSON.stringify(source.map(s => ({Text: s.v}))), signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) providerFetchError(res,'Azure Translator');
  const rows = await res.json() as Array<{translations?: Array<{to?: string; text?: string}>}>;
  if (!Array.isArray(rows) || rows.length !== source.length) throw new FreeAiProviderError(502, 'INCOMPLETE_TRANSLATION', 'Azure trả thiếu câu; không sử dụng bản dịch chưa đầy đủ.');
  const translated = rows.map(row => row?.translations?.find(t => t.to === 'km')?.text?.trim());
  if (translated.some(text => !text) || (source.some(s=>/\p{L}/u.test(s.v)) && !translated.some(text => /[\u1780-\u17ff]/u.test(text || '')))) throw new FreeAiProviderError(502, 'INCOMPLETE_TRANSLATION', 'Một hoặc nhiều câu không có chữ Khmer; cần kiểm tra lại.');
  const ids = [...new Set(source.map(s=>s.p))];
  const known = Array.isArray(transcript.characters) ? transcript.characters : [];
  const chars: AnalyzedMediaCharacter[] = ids.map((id,index) => known.find(c=>c.id===id) ||
    ({id, name:`Người nói ${index+1}`, gender:'male', ageGroup:'adult', voiceName:'Puck'}));
  const isVietnamese = /^(vi|vi-vn|vietnamese|tiếng việt)$/i.test(transcript.detectedLanguage || '');
  return {
    detectedMode: ids.length > 1 ? 'duo' : 'single', speakerMode: ids.length > 1 ? 'duo' : 'single',
    speakerCount: ids.length, speakersSummary: transcript.speakersSummary,
    title: transcript.title, contextSummary: transcript.contextSummary, relationship: transcript.relationship,
    detectedLanguage: transcript.detectedLanguage,
    characters: chars,
    segments: source.map((s,i) => ({
      speakerId:s.p, characterName:chars.find(c=>c.id===s.p)?.name,
      startTime:s.s, endTime:s.e, khmerText:translated[i]!,
      vietnameseText:isVietnamese ? s.v : undefined,
      vietnameseMeaning:isVietnamese ? s.v : undefined,
    })),
    modelUsed:'azure-translator-f0', autoFallbackUsed:true,
    reason:'Dịch máy dự phòng; giữ nguyên câu, người nói và mốc giờ, dùng giọng mặc định nếu thiếu hồ sơ nhân vật.',
  };
}

function xmlText(text: string) {
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g,'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&apos;');
}
export function buildAzureKhmerSsml(lines: Array<{text:string; gender?:string}>) {
  return '<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="km-KH">' +
    lines.map(line => {
      const voice = /female|nữ|woman/i.test(line.gender || '') ? 'km-KH-SreymomNeural' : 'km-KH-PisethNeural';
      return '<voice name="' + voice + '">' + xmlText(line.text) + '</voice>';
    }).join('') + '</speak>';
}

export async function azureSynthesizeKhmer(
  auth: ActiveUserAuthSuccess,
  lines: Array<{text:string; gender?:string}>,
  env: Env = process.env,
  fetchImpl: typeof fetch = fetch,
) {
  ensureAvailable('azure_speech', env);
  if (!Array.isArray(lines) || lines.length < 1 || lines.length > 30 || lines.some(l=>!l || typeof l.text !== 'string' || !l.text.trim()))
    throw new FreeAiProviderError(400,'INVALID_SPEECH','Lời thoại không hợp lệ.');
  const units = lines.reduce((sum,line)=>sum+line.text.length,0);
  if (units > 600) throw new FreeAiProviderError(413,'FREE_PROVIDER_AUDIO_TOO_LONG','Chia lời thoại thành các đoạn nhỏ (tối đa 600 ký tự cho một lần TTS Azure).');
  await reserve('azure_speech',auth,units,env,fetchImpl);
  const region = cleanEnvString(env.AZURE_SPEECH_REGION);
  const res = await fetchImpl(`https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`,{
    method:'POST', headers:{
      'Ocp-Apim-Subscription-Key':cleanEnvString(env.AZURE_SPEECH_KEY),
      'Content-Type':'application/ssml+xml','X-Microsoft-OutputFormat':'raw-24khz-16bit-mono-pcm',
      'User-Agent':'KhmerVoicePro',
    },body:buildAzureKhmerSsml(lines),signal:AbortSignal.timeout(30000),
  });
  if (!res.ok) providerFetchError(res,'Azure Speech');
  const declaredLength = Number(res.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > 3*1024*1024) throw new FreeAiProviderError(413,'FREE_PROVIDER_AUDIO_INVALID','Audio Azure vượt dung lượng cho phép.');
  const pcm = Buffer.from(await res.arrayBuffer());
  if (pcm.length < 2 || pcm.length % 2 !== 0 || pcm.length > 3*1024*1024)
    throw new FreeAiProviderError(502,'FREE_PROVIDER_AUDIO_INVALID','Audio Azure không hợp lệ hoặc vượt dung lượng cho phép.');
  return {audioBase64:pcm.toString('base64'),mimeType:'audio/pcm;rate=24000',sampleRate:24000,modelUsed:'azure-speech-f0',autoFallbackUsed:true};
}
