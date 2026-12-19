import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {diagnostic445} from '../diagnostico-v445.mjs';

const start='2026-12-19T13:00:00.000Z',t=Date.parse(start);
const url='https://api.open-meteo.com/v1/forecast?latitude=secreto&apikey=secreto';
test('445: reintento, 429 en vuelo y ancla y rachas sin parámetros',async()=>{
 const log=[];let calls=0;
 const meter=diagnostic445({start,now:()=>t,write:x=>log.push(x)});
 const error=new Error('secreto');
 await assert.rejects(meter.fetch(async()=>{calls++;throw error},url,{},1),e=>e===error);
 const ok={status:200},retry=await meter.fetch(async()=>{calls++;return ok},url,{},2);
 assert.equal(retry,ok);
 const limit={status:429};
 assert.equal(await meter.fetch(async()=>{calls++;return limit},url,{},1,'recovery'),limit);
 const fake={get(u,o,cb){calls++;const r=new EventEmitter();r.on('error',()=>{});cb({statusCode:200});return r}};
 for(const kind of ['anchor','gust'])meter.get(fake,kind,url,{},()=>{}).emit('error',error);
 meter.get(fake,'anchor','https://opendata.aemet.es/secreto',{},()=>{});
 meter.close();
 assert.equal(calls,6);
 assert(!log.join('').includes('secreto'));
 const records=log.map(x=>JSON.parse(x.slice(6)));
 assert.deepEqual(records.filter(x=>x[1]==='start').map(x=>[x[4],x[6]]),[['general',1],['general',2],['recovery',1],['anchor',1],['gust',1]]);
 assert.deepEqual(records.filter(x=>x[1]==='end').map(x=>x[4]),[0,200,429,200,200]);
 assert.deepEqual(records.at(-1).slice(1),['close',5,false]);
});
test('445: caducidad, fallo de registro y ausencia de reenvío',async()=>{
 let calls=0;
 for(const [stamp,ms] of [['',t],[start,t-1],[start,t+86400000],['inválida',t]]){
  const logs=[];
  const m=diagnostic445({start:stamp,now:()=>ms,write:x=>logs.push(x)});
  await m.fetch(async()=>{calls++;return {status:200}},url,{},1);
  m.close();assert.equal(logs.length,0);
 }
 const m=diagnostic445({start,now:()=>t,write:()=>{throw Error('fallo')}});
 assert.equal((await m.fetch(async()=>{calls++;return {status:503}},url,{},1)).status,503);
 m.close();assert.equal(calls,5);
});
