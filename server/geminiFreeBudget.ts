import type { ActiveUserAuthSuccess } from './adminAuthGuard.ts';
import { cleanEnvString, resolveSupabasePublicEnv } from '../src/utils/supabaseEnv.ts';
import { buildSupabaseServiceHeaders } from './supabaseServerAuth.ts';
import { canUseFreeAiProviders, FreeAiProviderError } from './freeAiProviders.ts';

type Env = Record<string, unknown>;
export interface ModelBudget { model:string; rpd:number; rpm:number; baselineDate?:string; baselineUsed?:number; }
interface ProjectBudget { projectId:string; keySha256:string[]; models:ModelBudget[] }

// Actual limits are configured by the administrator for authorized Free Tier projects.
// A Gemini API key cannot reveal its project/model RPD allocation; unknown stays unknown.
export function parseGeminiFreeBudgets(env:Env=process.env): ProjectBudget[] {
  if(cleanEnvString(env.GEMINI_FREE_QUOTA_CONFIRMED)!=='1') return [];
  try {
    const raw=JSON.parse(cleanEnvString(env.GEMINI_FREE_QUOTA_PROJECTS_JSON));
    if(!Array.isArray(raw)||raw.length>50) return [];
    const hashes=new Set<string>(), projects=new Set<string>();
    const result:ProjectBudget[]=[];
    for(const p of raw) {
      if(!p||typeof p.projectId!=='string'||!/^[a-z0-9-]{1,100}$/i.test(p.projectId)||projects.has(p.projectId)||
        !Array.isArray(p.keySha256)||p.keySha256.length<1||!Array.isArray(p.models)||p.models.length<1||p.models.length>20) return [];
      const keys:string[]=[];
      for(const k of p.keySha256) {
        if(typeof k!=='string'||!(/^[a-f0-9]{64}$/i.test(k))||hashes.has(k.toLowerCase())) return [];
        hashes.add(k.toLowerCase()); keys.push(k.toLowerCase());
      }
      const models:ModelBudget[]=[];const modelNames=new Set<string>();
      for(const m of p.models) {
        if(!m||typeof m.model!=='string'||!/^gemini-[a-z0-9.-]{1,90}$/.test(m.model)||modelNames.has(m.model)||
          !Number.isInteger(m.rpd)||m.rpd<0||m.rpd>100000||!Number.isInteger(m.rpm)||m.rpm<0||m.rpm>1000) return [];
        if(m.baselineDate!==undefined&&(!/^\d{4}-\d{2}-\d{2}$/.test(m.baselineDate)||!Number.isInteger(m.baselineUsed)||m.baselineUsed<0||m.baselineUsed>100000)) return [];
        modelNames.add(m.model); models.push({model:m.model,rpd:m.rpd,rpm:m.rpm,baselineDate:m.baselineDate,baselineUsed:m.baselineUsed});
      }
      projects.add(p.projectId);result.push({projectId:p.projectId,keySha256:keys,models});
    }
    return result;
  } catch { return []; }
}

export function hasConfiguredGeminiFreeBudget(env:Env=process.env):boolean {
  return parseGeminiFreeBudgets(env).length>0 && Boolean(resolveSupabasePublicEnv(env).supabaseUrl && cleanEnvString(env.SUPABASE_SERVICE_ROLE_KEY));
}
function projectForHash(hash:unknown,env:Env):ProjectBudget|undefined {
  if(typeof hash!=='string'||!(/^[a-f0-9]{64}$/i.test(hash))) return undefined;
  return parseGeminiFreeBudgets(env).find(p=>p.keySha256.includes(hash.toLowerCase()));
}
async function budgetRpc(name:string,body:Record<string,unknown>,auth:ActiveUserAuthSuccess,env:Env,fetchImpl:typeof fetch) {
  if(!canUseFreeAiProviders(auth)) throw new FreeAiProviderError(403,'FREE_PROVIDER_DENIED','Không có quyền truy cập nguồn quota dùng chung.');
  const {supabaseUrl}=resolveSupabasePublicEnv(env);const secret=cleanEnvString(env.SUPABASE_SERVICE_ROLE_KEY);
  if(!supabaseUrl||!secret) throw new FreeAiProviderError(503,'GEMINI_BUDGET_UNAVAILABLE','Chưa cấu hình bộ đếm quota Gemini.');
  let res:Response;
  try {
    res=await fetchImpl(supabaseUrl.replace(/\/$/,'')+'/rest/v1/rpc/'+name,{
      method:'POST',headers:buildSupabaseServiceHeaders(secret,{'Content-Type':'application/json'}),body:JSON.stringify(body),signal:AbortSignal.timeout(8000)
    });
  }catch{throw new FreeAiProviderError(503,'GEMINI_BUDGET_UNAVAILABLE','Không thể xác nhận ngân sách Gemini. Dừng trước khi gọi model.');}
  if(!res.ok) throw new FreeAiProviderError(503,'GEMINI_BUDGET_UNAVAILABLE','Cần chạy migration quota Gemini trong Supabase.');
  return res.json().catch(()=>null);
}
export async function getGeminiFreeBudgetStatus(auth:ActiveUserAuthSuccess,hash:unknown,env:Env=process.env,fetchImpl:typeof fetch=fetch,candidateHashes?:unknown) {
  const project=projectForHash(hash,env); if(!project) return {managed:false,source:'unknown'};
  const models=await budgetRpc('gemini_free_quota_status',{p_project:project.projectId,p_models:project.models},auth,env,fetchImpl);
  if(!Array.isArray(models)||!models.every(m=>m&&typeof m.model==='string'&&Number.isInteger(m.remainingDay)&&Number.isInteger(m.remainingMinute)))
    throw new FreeAiProviderError(503,'GEMINI_BUDGET_UNAVAILABLE','Bộ đếm Gemini không trả dữ liệu hợp lệ.');
  const matchingKeySha256 = Array.isArray(candidateHashes) ? [...new Set(candidateHashes.slice(0,100).filter((h):h is string=>typeof h==='string' && project.keySha256.includes(h.toLowerCase())).map(h=>h.toLowerCase()))] : undefined;
  return {managed:true,source:'app_budget_estimate',models,matchingKeySha256};
}
export async function reserveGeminiFreeBudget(auth:ActiveUserAuthSuccess,hash:unknown,model:unknown,env:Env=process.env,fetchImpl:typeof fetch=fetch) {
  const project=projectForHash(hash,env);
  if(!project) throw new FreeAiProviderError(403,'GEMINI_BUDGET_UNKNOWN_PROJECT','Project chưa được đăng ký ngân sách.');
  const m=project.models.find(x=>x.model===model);
  if(!m) throw new FreeAiProviderError(429,'GEMINI_MODEL_NOT_IN_FREE_BUDGET','Model chưa có quota miễn phí được xác nhận.');
  const data=await budgetRpc('reserve_gemini_free_quota',{
    p_project:project.projectId,p_model:m.model,p_user_id:auth.userId,p_rpd:m.rpd,p_rpm:m.rpm,
    p_baseline_used:m.baselineUsed??0,p_baseline_date:m.baselineDate??null,
  },auth,env,fetchImpl) as {allowed?:boolean;reason?:string;retryAfterSec?:number;remainingDay?:number}|null;
  if(data?.allowed===true)return {allowed:true,remainingDay:typeof data.remainingDay==='number'?data.remainingDay:undefined};
  if(data?.allowed!==false) throw new FreeAiProviderError(503,'GEMINI_BUDGET_UNAVAILABLE','Không thể giữ chỗ quota Gemini.');
  if(data.reason==='zero_allocation') throw new FreeAiProviderError(429,'GEMINI_BUDGET_ZERO','Model có quota được cấu hình limit: 0.');
  if(data.reason==='daily_budget') throw new FreeAiProviderError(429,'GEMINI_BUDGET_RPD','Đã chạm ngân sách RPD (lượt/ngày) của project.');
  throw new FreeAiProviderError(429,'GEMINI_BUDGET_RPM','Đã chạm ngân sách RPM (lượt/phút) của project.',data.retryAfterSec??65);
}
