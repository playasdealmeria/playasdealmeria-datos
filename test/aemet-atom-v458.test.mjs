import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {gunzipSync,gzipSync} from 'node:zlib';
const raw=readFileSync(new URL('../build-data.mjs',import.meta.url),'utf8');
const clip=(a,b)=>{const i=raw.indexOf(a),j=raw.indexOf(b,i);assert(i>0&&j>i,a);return raw.slice(i,j)};
const code=clip('const AEMET_DAYS','// v91.3 datos')+clip('const AEMET_COASTAL_ZONE_CODES','\n\n')+clip('function stripHTML','function decodeAemetText756')+clip('function aemetColorFromText','async function fetchAemetOpenDataAlerts')+clip('const feed458','async function fetchAemetAlerts');
const c={gunzipSync,TextDecoder,Buffer,process:{env:{}}};
runInNewContext(code,c);
const now=Date.parse('2027-01-01T14:00:00Z');
const stamp='20270101102927';
const link='https://www.aemet.es/documentos_d/eltiempo/prediccion/avisos/cap/Z_CAP_C_LEMM_'+stamp+'_AFAP6104.tar.gz';
const xml='<feed><updated>2027-01-01T10:29:27Z</updated><entry><title>Estado completo de avisos para Almería</title><summary>a 23:59 03-01-2027 CET</summary><link href="'+link+'"/></entry></feed>';
test('458 Atom exige provincia, enlace oficial, emisión, horizonte y feed completo',()=>{
 assert.equal(c.link458(xml,now).url,link);
 for(const x of ['6104','www.aemet.es',stamp,'03-01-2027','</feed>','Almería'])assert.throws(()=>c.link458(xml.replace(x,'otro'),now));
 assert.throws(()=>c.link458(xml,now-86400000));
});
test('458 solo dos sufijos C y sin extensión al interior',()=>{
 for(const [code,expected] of [['610403C','610403'],['610404C','610404'],['610402C','610402C'],['610403','610403'],['610404X','610404X']]){
  assert.equal(c.areaCode('<geocode><valueName>zona</valueName><value>'+code+'</value></geocode>'),expected);
 }
});
test('458 rechaza gzip roto, vacío, sin CAP o sin checksum',()=>{
 for(const x of [Buffer.from('html'),gzipSync(Buffer.alloc(1024)),gzipSync(Buffer.from('html')),gzipSync(Buffer.alloc(2048,65))])assert.throws(()=>c.package458(x,link,now));
});
test('458 orden de consulta y conservación del diagnóstico',async()=>{
 const fn=clip('async function fetchAemetAlerts','// ===== datos v91.12');
 const env={process:{env:{AEMET_API_KEY:'synthetic'}},sanitizeErrorMessage:x=>x,AEMET_DAYS:[],AEMET_ZONE_CODES:{},AEMET_OPENDATA_AREAS:['esp'],sanitizeAemetRecord:x=>x};
 const order=[];
 for(const phase of ['api','atom','html']){
  order.length=0;
  Object.assign(env,{fetchAemetOpenDataAlerts:async()=>{order.push('api');if(phase!=='api')throw Error('timeout');return {items:[],diagnostics:{areas:[],cap_messages:1}}},
  atom458:async()=>{order.push('atom');if(phase!=='atom')throw Error('invalid');return {method:'atom_cap',ok:true,warnings:[]}},
  fetchAemetHTMLAlerts:async()=>{order.push('html');return {items:[],errors:[],warnings:[]}}});
  const result=await runInNewContext(fn+';fetchAemetAlerts()',env);
  assert.equal(result.ok,phase!=='html');assert.deepEqual(order,['api','atom','html'].slice(0,['api','atom','html'].indexOf(phase)+1));
  if(phase==='atom')assert.match(result.warnings.join(' '),/timeout/);
 }
});
