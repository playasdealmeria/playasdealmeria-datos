import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const src=readFileSync(new URL('../build-data.mjs',import.meta.url),'utf8');
const anchor=readFileSync(new URL('../anclar-viento.mjs',import.meta.url),'utf8');
function part(s,start,end){
  const a=s.indexOf(start),b=s.indexOf(end,a);
  assert(a>=0&&b>a);
  return s.slice(a,b);
}
function harness(fetch,extra={}){
  const ctx=vm.createContext({fetch,URL,meter445:{operation:()=>1,fetch:(fn,url,options)=>fn(url,options)},console:{error(){},warn(){},log(){}},sanitizeURLForLog:()=>'',setTimeout, ...extra});
  vm.runInContext(part(src,'let forecastRetriesRemaining','// ===== v91.9')+
    part(src,'async function mapLimit','function validNum')+
    'async function pair(b){'+part(src,'    const pair=await','    {const _id=String(b.id)')+'return [sc,aq]}',ctx);
  return ctx;
}
const url='https://api.open-meteo.com/v1/forecast';
const ok={ok:true,status:200,json:async()=>1};
test('437: no asignar más playas ni abrir mar tras el límite, aunque lo absorba la fuente',async()=>{
  let calls=0,assigned=0;
  const ctx=harness(async()=>++calls===1?{status:429}:ok);
  await assert.rejects(ctx.mapLimit(Array(58),5,async()=>{
    assigned++;
    await ctx.getJSON(url).catch(()=>null);
    await ctx.getJSON('https://marine-api.open-meteo.com/v1/marine').catch(()=>null);
  }),/429/);
  assert.equal(assigned,5);assert.equal(calls,5);
});
test('437: el último aire puede cerrar el lote incluso si ya falló la previsión',async()=>{
  let release;
  const ctx=harness(()=>new Promise(resolve=>{release=resolve}));
  ctx.scenariosAt=async()=>{throw Error('otra causa')};
  ctx.airAt=()=>ctx.getJSON('https://air-quality-api.open-meteo.com/v1/air-quality').catch(()=>null);
  const batch=ctx.mapLimit([{}],1,ctx.pair);
  await new Promise(resolve=>setImmediate(resolve));
  release({status:429});
  await assert.rejects(batch,/429/);
  assert(src.indexOf('await mapLimit(catalog')<src.indexOf('await appendFlagHistory(beaches'));
});
test('437: el límite durante la espera cancela el reintento',async()=>{
  let calls=0,resume;
  const ctx=harness(async()=>({status:++calls===1?503:429}),{setTimeout:fn=>{resume=fn}});
  const retry=ctx.getJSON(url);
  await assert.rejects(ctx.getJSON(url),/429/);
  resume();await assert.rejects(retry,/429/);assert.equal(calls,2);
});
test('437: sin límite se mantienen resultados y reintento',async()=>{
  let n=0;
  const ctx=harness(async()=>++n===1?{status:503}:ok,{setTimeout:fn=>fn()});
  ctx.scenariosAt=()=>ctx.getJSON(url);ctx.airAt=async()=>2;
  assert.deepEqual(Array.from(await ctx.pair({})),[1,2]);assert.equal(n,2);
});
test('437: solo el 429 del ancla Open-Meteo detiene el arranque',async()=>{
  for(const provider of ['api.open-meteo.com','opendata.aemet.es']){
    const calls=[];
    const ctx=harness(null,{process:{env:{AEMET_API_KEY:'mock'}},ANCHOR_CFG:{TZ:'Europe/Madrid'},
      getRaw:async u=>{calls.push(new URL(u).hostname);return calls.at(-1)===provider?{status:429}:{ok:true,buffer:'{}'}}});
    vm.runInContext(part(anchor,'async function getJSON','export function pickAemetLatest')+
      part(anchor,'async function fetchAnchorBias','// ───────── self-test')+
      'const __ANCHOR_ON=true;let __ANCHOR_BIAS;async function start(){'+part(src,'  if(__ANCHOR_ON){ try{ __ANCHOR_BIAS','  const beaches={},air={};')+'}',ctx);
    if(provider.startsWith('api.'))await assert.rejects(ctx.start(),/429/);
    else await ctx.start();
    assert.equal(calls.at(-1),provider);
  }
});
