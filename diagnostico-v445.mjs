import {writeSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {basename} from 'node:path';

const routes=new Map([
 ['https://api.open-meteo.com/v1/forecast','forecast'],
 ['https://marine-api.open-meteo.com/v1/marine','marine'],
 ['https://air-quality-api.open-meteo.com/v1/air-quality','air']
]);
// Contador de llamadas al transporte. No almacena los parámetros ni el cuerpo.
export function diagnostic445({start,now=Date.now,write,run=randomUUID()}){
 const from=Date.parse(start),until=from+86400000;
 const valid=Number.isFinite(from)&&new Date(from).toISOString()===start;
 let op=0,count=0,broken=false;
 function emit(fields){
  try{write('OM445 '+JSON.stringify([run,...fields])+'\n')}catch{broken=true}
 }
 function begin(url,via,ordinal,operation){
  try{
   const time=now();
   if(!valid||time<from||time>=until)return;
   const u=new URL(url),service=routes.get(u.origin+u.pathname);
   if(!service||!['general','recovery','anchor','gust'].includes(via))return;
   const id=++count;
   if(id>256){broken=true;return}
   emit(['start',id,time,via,service,ordinal===2?2:1,Number.isSafeInteger(operation)?operation:++op]);
   let done=false;
   return status=>{
    if(done)return;
    done=true;
    emit(['end',id,now(),Number.isInteger(status)&&status>=100&&status<=599?status:0]);
   };
  }catch{broken=true}
 }
 return {
  operation(){return ++op},
  async fetch(transport,url,options,ordinal,via='general',operation){
   const end=begin(url,via,ordinal,operation);
   try{const response=await transport(url,options);end?.(response.status);return response}
   catch(error){end?.(0);throw error}
  },
  get(https,via,url,options,callback){
   const end=begin(url,via,1);
   if(!end)return https.get(url,options,callback);
   try{
    const req=https.get(url,options,res=>{end(res.statusCode);callback(res)});
    req.once('error',()=>end(0));
    return req;
   }catch(error){end(0);throw error}
  },
  close(){if(valid&&(count||now()>=from&&now()<until))emit(['close',count,broken])}
 };
}
const eligible=process.env.GITHUB_ACTIONS==='true'&&process.env.GITHUB_REF==='refs/heads/main'&&
 process.env.GITHUB_REPOSITORY==='playasdealmeria/playasdealmeria-datos'&&
 ['build-data.mjs','validar-rachas.mjs'].includes(basename(process.argv[1]||''))&&
 !process.env.NODE_TEST_CONTEXT;
const active=eligible&&process.env.PDA_DIAG_445_UTC;
const observe=eligible&&process.env.PDA_OBSERVE_448==='1'&&
 /^\d{1,12}$/.test(process.env.GITHUB_RUN_ID||'')&&/^[1-9]\d*$/.test(process.env.GITHUB_RUN_ATTEMPT||'');
const scope=basename(process.argv[1]||'')==='build-data.mjs'?'general':'gust';
function receipt(line){
 const out=observe?'OM276 '+process.env.GITHUB_RUN_ID+' '+process.env.GITHUB_RUN_ATTEMPT+' '+scope+' '+line.slice(6):line;
 if(writeSync(1,out)!==Buffer.byteLength(out))throw Error('recibo incompleto');
}
import {protect447} from './limite-v447.mjs';
export const meter445=protect447(diagnostic445({start:observe?new Date().toISOString():active||'',write:receipt}),routes);
if(observe||active)process.once('exit',()=>meter445.close());
