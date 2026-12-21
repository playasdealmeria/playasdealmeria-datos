import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {mkdtempSync,readFileSync,unlinkSync,rmdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {diagnostic445} from '../diagnostico-v445.mjs';
import {protect447,classify447} from '../limite-v447.mjs';

const url='https://api.open-meteo.com/v1/forecast',marine='https://marine-api.open-meteo.com/v1/marine';
const routes=new Map([[url,'forecast'],[marine,'marine']]);
const reason='Daily API request limit exceeded. Please try again tomorrow.';
const make=(logs,file=null)=>protect447(diagnostic445({start:''}),routes,{file,write:x=>logs.push(x)});
test('447: evidencia cerrada, sin inferir por espera ni aceptar contradicciones',()=>{
  const header={'retry-after':'60','x-ratelimit-reset':'123','x-ratelimit-limit':'600','x-ratelimit-remaining':'0'};
  assert.deepEqual(classify447(header),{retryAfter:60,limit:600,remaining:0,reset:123,window:null,reason:'unknown'});
  assert.equal(classify447(header,reason).reason,'day');
  for(const [value,name] of [['60','minute'],['3600','hour'],['86400','day']]){
    const h=new Headers({'X-RateLimit-Window':value});
    assert.equal(classify447(h).reason,name);
    assert.equal(classify447(h,reason).reason,name==='day'?'day':'unknown');
  }
  for(const x of ['1, 2','1e3','1.2','-1','9007199254740992','60\nsecret']){
    const c=classify447({'retry-after':x},reason+' secret');
    assert.equal(c.retryAfter,null);assert.equal(c.reason,'unknown');
  }
});
test('447: primer rechazo en vuelo, sin URL, parámetros, cuerpo ni cabeceras ajenas',async()=>{
  const log=[],m=make(log);let calls=0;
  const fail=async()=>{calls++;return new Response('secret',{status:429,headers:{'X-RateLimit-Window':'3600','x-secret':'secret'}})};
  await Promise.all([m.fetch(fail,marine+'?secret'),m.fetch(fail,url)]);
  assert.equal((await m.fetch(fail,url)).status,429);
  assert.equal(calls,2);assert.equal(log.length,1);assert(!log[0].includes('secret'));
  const entry=JSON.parse(log[0].slice(6));
  assert.equal(entry.service,'marine');assert.equal(entry.reason,'hour');assert.equal(entry.status,429);
  assert.equal(new Date(entry.utc).toISOString(),entry.utc);
});
test('447: ancla y rachas, pausa entre instancias y AEMET independiente',async()=>{
  for(const via of ['anchor','gust']){
    const dir=mkdtempSync(join(tmpdir(),'om447-')),file=join(dir,'pause');
    const log=[],m=make(log,file);
    let count=0;
    const fake={get(u,o,cb){
      count++;
      cb(Object.assign(Readable.from([Buffer.from(JSON.stringify({error:true,reason,secret:'secret'}))]),{statusCode:429,headers:{}}));
    }};
    const res=await new Promise(resolve=>m.get(fake,via,url+'?secret',{},resolve));
    assert.equal(res.statusCode,429);assert.equal(readFileSync(file,'utf8'),'429');
    const fresh=make(log,file);
    assert.throws(()=>fresh.get(fake,via,url,{},()=>{}),{status:429});
    assert.equal((await fresh.fetch(()=>assert.fail(),marine)).status,429);
    fresh.get(fake,via,'https://opendata.aemet.es/secret',{},r=>r.resume());
    assert.equal(count,2);assert.equal(log.length,1);assert(!log[0].includes('secret'));
    assert.equal(JSON.parse(log[0].slice(6)).reason,'day');
    unlinkSync(file);rmdirSync(dir);
  }
});
