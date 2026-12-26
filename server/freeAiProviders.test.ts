import test from 'node:test';
import assert from 'node:assert/strict';
import { azureTranslateTranscript, azureSynthesizeKhmer, buildAzureKhmerSsml, getFreeAiProviderAvailability, getFreeAiQuotaStatus, FreeAiProviderError } from './freeAiProviders.ts';
import type { ActiveUserAuthSuccess } from './adminAuthGuard.ts';
import type { TranscribedMediaStageResult } from './geminiEngine.ts';

const auth: ActiveUserAuthSuccess = { ok:true,userId:'employee1',email:'test@example.invalid',role:'user',plan:'pro',mode:'supabase' };
const env = { AZURE_FREE_F0_CONFIRMED:'1',AZURE_TRANSLATOR_KEY:'dummy',AZURE_TRANSLATOR_REGION:'eastus',AZURE_SPEECH_KEY:'dummy-speech',AZURE_SPEECH_REGION:'eastus',VITE_SUPABASE_URL:'https://unit.supabase.co',SUPABASE_SERVICE_ROLE_KEY:'test-secret' };
const transcript:TranscribedMediaStageResult={detectedMode:'duo',speakerCount:2,speakersSummary:'',detectedLanguage:'vi',title:'test',contextSummary:'',characters:[{id:'spk_1',name:'A',gender:'female',ageGroup:'adult'},{id:'spk_2',name:'B',gender:'male',ageGroup:'adult'}],segments:[{p:'spk_1',s:'00:00.0',e:'00:02.0',v:'Xin chào'},{p:'spk_2',s:'00:04.0',e:'00:06.0',v:'99'}],modelUsed:'test'};
const json=(value:unknown,status=200)=>new Response(JSON.stringify(value),{status});

test('Azure providers disabled until administrator confirms F0 and configured database',()=>{
  assert.deepEqual(getFreeAiProviderAvailability({...env,AZURE_FREE_F0_CONFIRMED:''}),{azureTranslate:false,azureSpeech:false,azureSpeechFirst:false});
  assert.equal(getFreeAiProviderAvailability(env).azureTranslate,true);
  assert.equal(getFreeAiProviderAvailability({...env,SUPABASE_SERVICE_ROLE_KEY:''}).azureSpeech,false);
});

test('Azure Translator reserves central budget before provider call and keeps exact transcript order, timestamps and speakers',async()=>{
  let count=0;
  const fetchMock=async (url: string|URL|Request,init?:RequestInit)=>{
    count++;
    if(count===1){assert.match(String(url),/reserve_free_ai_quota/);assert.equal(JSON.parse(String(init?.body)).p_provider,'azure_translate');return json({allowed:true});}
    assert.match(String(url),/api.cognitive.microsofttranslator.com/);
    assert.deepEqual(JSON.parse(String(init?.body)),[{Text:'Xin chào'},{Text:'99'}]);
    return json([{translations:[{to:'km',text:'សួស្តី'}]},{translations:[{to:'km',text:'99'}]}]);
  };
  const result=await azureTranslateTranscript(auth,transcript,env,fetchMock as typeof fetch);
  assert.equal(count,2);assert.equal(result.modelUsed,'azure-translator-f0');
  assert.deepEqual(result.segments?.map(s=>[s.startTime,s.endTime,s.speakerId]),[['00:00.0','00:02.0','spk_1'],['00:04.0','00:06.0','spk_2']]);
});
test('Azure never calls provider if central budget rejects or database is unavailable',async()=>{
  let calls=0;
  await assert.rejects(()=>azureTranslateTranscript(auth,transcript,env,(async()=>{calls++;return json({allowed:false,reason:'monthly_budget'});}) as typeof fetch),(err:unknown)=>err instanceof FreeAiProviderError&&err.code==='FREE_PROVIDER_MONTHLY_LIMIT');
  assert.equal(calls,1);
  await assert.rejects(()=>azureSynthesizeKhmer(auth,[{text:'សួស្តី'}],env,(async()=>json({},404)) as typeof fetch),(err:unknown)=>err instanceof FreeAiProviderError&&err.code==='FREE_PROVIDER_BUDGET_UNAVAILABLE');
});
test('Azure translation rejects partial output instead of silently losing timeline segments',async()=>{
  let calls=0;
  await assert.rejects(()=>azureTranslateTranscript(auth,transcript,env,(async()=>++calls===1?json({allowed:true}):json([{translations:[{to:'km',text:'សួស្តី'}]}])) as typeof fetch),(err:unknown)=>err instanceof FreeAiProviderError&&err.code==='INCOMPLETE_TRANSLATION');
});
test('Azure Khmer speech uses approved stock voices, escaped text and bounded PCM output',async()=>{
  const ssml=buildAzureKhmerSsml([{text:'សួស្តី <voice>&',gender:'female'},{text:'រីករាយ',gender:'male'}]);
  assert.match(ssml,/km-KH-SreymomNeural/);assert.match(ssml,/km-KH-PisethNeural/);assert.match(ssml,/&lt;voice&gt;&amp;/);
  let calls=0;
  const fetchMock=async (url:string|URL|Request,init?:RequestInit)=>{
    calls++; if(calls===1)return json({allowed:true});
    assert.match(String(url),/^https:\/\/eastus\.tts\.speech\.microsoft\.com/);
    assert.match(String(init?.body),/km-KH-SreymomNeural/);
    return new Response(new Uint8Array([1,0,2,0]));
  };
  const out=await azureSynthesizeKhmer(auth,[{text:'សួស្តី',gender:'female'}],env,fetchMock as typeof fetch);
  assert.equal(calls,2);assert.equal(out.sampleRate,24000);assert.deepEqual(Buffer.from(out.audioBase64,'base64'),Buffer.from([1,0,2,0]));
});
test('shared provider denied for local/demo and free plan accounts before any network call',async()=>{
  let calls=0;
  for(const testAuth of [{...auth,mode:'local' as const},{...auth,plan:'free' as const}]){
    await assert.rejects(()=>azureSynthesizeKhmer(testAuth,[{text:'សួស្តី'}],env,(async()=>{calls++;return json({allowed:true});}) as typeof fetch),(err:unknown)=>err instanceof FreeAiProviderError&&err.status===403);
  }
  assert.equal(calls,0);
});

test('getFreeAiQuotaStatus returns structured monthly/daily/RPM buckets and fails gracefully when RPC is absent',async()=>{
  const status = await getFreeAiQuotaStatus(
    auth,
    env,
    (async (url: string | URL | Request) => {
      assert.match(String(url), /free_ai_quota_status/);
      return json({
        configured: true,
        azureTranslate: {
          monthlyUsed: 12000,
          monthlyLimit: 1800000,
          monthlyRemaining: 1788000,
          userDailyUsed: 1500,
          userDailyLimit: 80000,
          userDailyRemaining: 78500,
          rpmUsed: 2,
          rpmLimit: 30,
        },
        azureSpeech: {
          monthlyUsed: 4000,
          monthlyLimit: 450000,
          monthlyRemaining: 446000,
          userDailyUsed: 300,
          userDailyLimit: 20000,
          userDailyRemaining: 19700,
          rpmUsed: 1,
          rpmLimit: 18,
        },
      });
    }) as typeof fetch
  );
  assert.equal(status.configured, true);
  assert.equal(status.azureTranslate?.monthlyUsed, 12000);
  assert.equal(status.azureTranslate?.monthlyRemaining, 1788000);
  assert.equal(status.azureTranslate?.userDailyUsed, 1500);
  assert.equal(status.azureSpeech?.monthlyUsed, 4000);
  assert.equal(status.azureSpeech?.rpmUsed, 1);

  const missingRpc = await getFreeAiQuotaStatus(auth, env, (async () => json({}, 404)) as typeof fetch);
  assert.deepEqual(missingRpc, { configured: false });

  const disabledEnv = await getFreeAiQuotaStatus(auth, { ...env, AZURE_FREE_F0_CONFIRMED: '' });
  assert.deepEqual(disabledEnv, { configured: false });
});
