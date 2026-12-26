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
