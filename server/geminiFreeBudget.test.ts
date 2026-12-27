import test from 'node:test';
import assert from 'node:assert/strict';
import {parseGeminiFreeBudgets,getGeminiFreeBudgetStatus,reserveGeminiFreeBudget} from './geminiFreeBudget.ts';
import {FreeAiProviderError} from './freeAiProviders.ts';
import type {ActiveUserAuthSuccess} from './adminAuthGuard.ts';
const hash='a'.repeat(64), hash2='b'.repeat(64);
const project={projectId:'approved-project',keySha256:[hash,hash2],models:[{model:'gemini-3.5-flash-lite',rpd:500,rpm:15,baselineDate:'2026-12-25',baselineUsed:2}]};
const env={GEMINI_FREE_QUOTA_CONFIRMED:'1',GEMINI_FREE_QUOTA_PROJECTS_JSON:JSON.stringify([project]),VITE_SUPABASE_URL:'https://unit.supabase.co',SUPABASE_SERVICE_ROLE_KEY:'test-secret'};
const auth:ActiveUserAuthSuccess={ok:true,userId:'employee',email:'test@example.invalid',role:'user',plan:'pro',mode:'supabase'};
const json=(value:unknown,status=200)=>new Response(JSON.stringify(value),{status});
test('budget mapping is disabled if unconfirmed or duplicate hash maps to two projects',()=>{
  assert.equal(parseGeminiFreeBudgets(env).length,1);
  assert.equal(parseGeminiFreeBudgets({...env,GEMINI_FREE_QUOTA_CONFIRMED:''}).length,0);
  assert.equal(parseGeminiFreeBudgets({...env,GEMINI_FREE_QUOTA_PROJECTS_JSON:JSON.stringify([project,{...project,projectId:'other'}])}).length,0);
});
test('different keys mapped to same project share the central project-model counter',async()=>{
  const captured:unknown[]=[];
  const mock=async (_url:string|URL|Request,init?:RequestInit)=>{captured.push(JSON.parse(String(init?.body)));return json({allowed:true});};
  await reserveGeminiFreeBudget(auth,hash,'gemini-3.5-flash-lite',env,mock as typeof fetch);
  await reserveGeminiFreeBudget(auth,hash2,'gemini-3.5-flash-lite',env,mock as typeof fetch);
  assert.deepEqual(captured[0],captured[1]);
});
test('unknown fingerprint stays unknown and unapproved model cannot reserve',async()=>{
  let calls=0;const mock=(async()=>{calls++;return json({allowed:true});}) as typeof fetch;
  const status=await getGeminiFreeBudgetStatus(auth,'c'.repeat(64),env,mock);
  assert.equal(status.managed,false);
  await assert.rejects(()=>reserveGeminiFreeBudget(auth,hash,'gemini-2.5-pro',env,mock),(err:unknown)=>err instanceof FreeAiProviderError&&err.code==='GEMINI_MODEL_NOT_IN_FREE_BUDGET');
  assert.equal(calls,0);
});
test('RPD budget denial is explicit and fails closed if RPC unavailable',async()=>{
  await assert.rejects(()=>reserveGeminiFreeBudget(auth,hash,'gemini-3.5-flash-lite',env,(async()=>json({allowed:false,reason:'daily_budget'})) as typeof fetch),(err:unknown)=>err instanceof FreeAiProviderError&&err.code==='GEMINI_BUDGET_RPD');
  await assert.rejects(()=>reserveGeminiFreeBudget(auth,hash,'gemini-3.5-flash-lite',env,(async()=>json({},500)) as typeof fetch),(err:unknown)=>err instanceof FreeAiProviderError&&err.code==='GEMINI_BUDGET_UNAVAILABLE');
});

test('quota status returns only supplied fingerprints from the same mapped project',async()=>{
  const models=[{model:'gemini-3.5-flash-lite',rpd:500,rpm:15,remainingDay:498,remainingMinute:14}];
  const other='c'.repeat(64);
  const configured={...env,GEMINI_FREE_QUOTA_PROJECTS_JSON:JSON.stringify([project,{...project,projectId:'other-project',keySha256:[other]}])};
  const result=await getGeminiFreeBudgetStatus(auth,hash,configured,(async()=>json(models)) as typeof fetch,[hash2,other]);
  assert.deepEqual(result.matchingKeySha256,[hash2]);
});

test('operational controls use shared project block and user quota in reservation RPC',async()=>{
  const enabled={...env, GEMINI_OPS_CONFIRMED:'1',GEMINI_OPS_USER_ANALYSIS_RPD:'50'};
  let called='';
  const result=await reserveGeminiFreeBudget(auth,hash,'gemini-3.5-flash-lite',enabled,(async(url:string|URL|Request,init?:RequestInit)=>{
    called=String(url);const body=JSON.parse(String(init?.body));assert.equal(body.p_user_limit,50);
    return json({allowed:true,remainingDay:499});
  }) as typeof fetch);
  assert.equal(result.allowed,true);assert.match(called,/reserve_gemini_operational_quota$/);
  await assert.rejects(()=>reserveGeminiFreeBudget(auth,hash,'gemini-3.5-flash-lite',enabled,(async()=>json({allowed:false,reason:'project_blocked'})) as typeof fetch),(e:unknown)=>e instanceof FreeAiProviderError&&e.code==='GEMINI_PROJECT_SHARED_BLOCK');
  await assert.rejects(()=>reserveGeminiFreeBudget(auth,hash,'gemini-3.5-flash-lite',enabled,(async()=>json({allowed:false,reason:'user_daily_budget'})) as typeof fetch),(e:unknown)=>e instanceof FreeAiProviderError&&e.code==='GEMINI_USER_DAILY_BUDGET');
});

test('only admins can change shared project block; slots remain scoped to the registered project/user',async()=>{
  const {setGeminiProjectOpsBlock,manageGeminiJobSlot}=await import('./geminiFreeBudget.ts');
  const enabled={...env,GEMINI_OPS_CONFIRMED:'1'};
  let calls=0;
  const mock=(async(_url:string|URL|Request,init?:RequestInit)=>{calls++;const b=JSON.parse(String(init?.body));assert.equal(b.p_project,'approved-project');assert.equal(b.p_user_id,'employee');return json(b.p_blocked!==undefined?{blocked:b.p_blocked}:{allowed:false,reason:'waiting',position:2});}) as typeof fetch;
  await assert.rejects(()=>setGeminiProjectOpsBlock(auth,hash,true,enabled,mock),(e:unknown)=>e instanceof FreeAiProviderError&&e.status===403);
  assert.equal(calls,0);
  assert.equal((await setGeminiProjectOpsBlock({...auth,role:'admin'},hash,true,enabled,mock)).blocked,true);
  const slot=await manageGeminiJobSlot(auth,hash,'batch_test_1','acquire',enabled,mock);
  assert.equal(slot.position,2);
  await assert.rejects(()=>manageGeminiJobSlot(auth,'f'.repeat(64),'batch_test_1','acquire',enabled,mock),(e:unknown)=>e instanceof FreeAiProviderError&&e.code==='GEMINI_BUDGET_UNKNOWN_PROJECT');
});

test('initial lookup matches supplied keys from one approved project, rejects ambiguous projects without checking their quotas',async()=>{
  const other='c'.repeat(64), unknown='d'.repeat(64);
  const configured={...env,GEMINI_FREE_QUOTA_PROJECTS_JSON:JSON.stringify([project,{...project,projectId:'other-project',keySha256:[other]}])};
  let calls=0;
  const mock=(async()=>{calls++;return json([{model:'gemini-3.5-flash-lite',rpd:500,rpm:15,remainingDay:498,remainingMinute:14}]);}) as typeof fetch;
  const ambiguous=await getGeminiFreeBudgetStatus(auth,undefined,configured,mock,[hash,other]);
  assert.equal(ambiguous.managed,false);assert.equal(ambiguous.selectionRequired,true);assert.equal(calls,0);
  const result=await getGeminiFreeBudgetStatus(auth,undefined,configured,mock,[unknown,hash2]);
  assert.equal(result.managed,true);assert.deepEqual(result.matchingKeySha256,[hash2]);assert.equal(calls,1);
  const explicitUnknown=await getGeminiFreeBudgetStatus(auth,unknown,configured,mock,[hash2]);
  assert.equal(explicitUnknown.managed,false);assert.equal(calls,1);
});

test('isStrictGeminiBudgetEnforcementEnabled defaults to false unless GEMINI_FREE_QUOTA_ENFORCE_STRICT=1 is explicitly set', async () => {
  const { isStrictGeminiBudgetEnforcementEnabled } = await import('./geminiFreeBudget.ts');
  assert.equal(isStrictGeminiBudgetEnforcementEnabled(env), false);
  assert.equal(isStrictGeminiBudgetEnforcementEnabled({ ...env, GEMINI_FREE_QUOTA_ENFORCE_STRICT: '0' }), false);
  assert.equal(isStrictGeminiBudgetEnforcementEnabled({ ...env, GEMINI_FREE_QUOTA_ENFORCE_STRICT: '1' }), true);
});

