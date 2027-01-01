import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
const s=readFileSync(new URL('../build-data.mjs',import.meta.url),'utf8');
function run(sequence) {
 const calls=[];
 const ctx={AbortSignal,process:{env:{AEMET_API_KEY:'synthetic'}},AEMET_OPENDATA_ENDPOINT:'endpoint',AEMET_OPENDATA_AREAS:['esp'],console:{warn(){}},setTimeout:f=>f(),dedupeAemet:x=>x,
 aemetGetRaw:async(url,accept,depth,retry)=>{
  calls.push([url==='package'?'cap':'json',!!retry]);
  const v=sequence.shift();
  if(v==='timeout')throw Error('timeout tras 20000 ms');
  if(typeof v==='number')return {ok:false,status:v};
  return {ok:true,buffer:Buffer.from(v==='json'?'{"datos":"package"}':v)};
 },decodeAemetPayload:b=>[b.toString()],parseAemetCAP:x=>({capMessages:x==='good'?1:0,items:[],minorMessages:0,warningMessages:0})};
 const chunk=(a,b)=>s.slice(s.indexOf(a),s.indexOf(b,s.indexOf(a)));
 const fn=runInNewContext(chunk('async function request457','function aemetDayFromURL')+chunk('async function fetchAemetOpenDataAlerts','async function fetchAemetHTMLAlerts')+'\nfetchAemetOpenDataAlerts',ctx);
 return {calls,result:fn()};
}
for(const phase of ['json','cap'])test('457 recupera solo '+phase,async()=>{
 const {calls,result}=run(phase==='json'?['timeout','json','good']:['json','timeout','good']);
 assert.equal((await result).diagnostics.cap_messages,1);
 assert.deepEqual(calls,phase==='json'?[['json',false],['json',true],['cap',false]]:[['json',false],['cap',false],['cap',true]]);
});
for(const [seq,n,reason] of [
 [['timeout','timeout'],2,/consulta.*timeout/],[['timeout','json','timeout'],3,/CAP.*timeout/],[[401],1,/401/],[['json',403],2,/403/],[[429,500,503],3,/503/],[['json','html'],2,/sin mensajes CAP/]
])test('457 '+seq.join(' '),async()=>{
 const {calls,result}=run([...seq]);await assert.rejects(result,e=>reason.test(e.message)&&!e.message.includes('synthetic'));assert.equal(calls.length,n);
});
