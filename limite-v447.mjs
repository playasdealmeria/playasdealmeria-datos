import {existsSync,writeFileSync,writeSync} from 'node:fs';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import {deadline,saveDeadline} from './espera-openmeteo.mjs';

const reasons=new Map([
 ['Minutely API request limit exceeded. Please try again in one minute.','minute'],
 ['Hourly API request limit exceeded. Please try again in the next hour.','hour'],
 ['Daily API request limit exceeded. Please try again tomorrow.','day']
]);
export function classify447(headers,reason){
  function number(key){
    try{
      const value=headers?.get?headers.get(key):headers?.[key];
      if(typeof value==='string'&&/^(0|[1-9]\d{0,15})$/.test(value)&&Number.isSafeInteger(+value))return +value;
    }catch{}
    return null;
  }
  const raw=number('x-ratelimit-window');
  const label=new Map([[60,'minute'],[3600,'hour'],[86400,'day']]).get(raw);
  const body=reasons.get(reason);
  const limit=number('x-ratelimit-limit'),remaining=number('x-ratelimit-remaining');
  const conflict=(raw!==null&&!label)||(label&&body&&label!==body)||(remaining!==null&&limit!==null&&remaining>limit);
  return {window:label?raw:null,limit,remaining,reset:number('x-ratelimit-reset'),
    retryAfter:number('retry-after'),reason:conflict?'unknown':label||body||'unknown'};
}

// Sin checkout ni persistencia entre trabajos. El marcador no contiene datos del proveedor.
function jobFile(){
  if(process.env.NODE_TEST_CONTEXT)return;
  const {GITHUB_ACTIONS,GITHUB_RUN_ID:id,GITHUB_RUN_ATTEMPT:attempt,RUNNER_TEMP:dir}=process.env;
  if(GITHUB_ACTIONS==='true'&&dir&&/^\d+$/.test(id)&&/^\d+$/.test(attempt))
    return join(dir,'pda-429-'+id+'-'+attempt);
}

async function readReason(stream){
  if(!stream)return;
  const parts=[];
  let size=0;
  for await(const chunk of stream){
    size+=chunk.length;
    if(size>4096)return;
    parts.push(Buffer.from(chunk));
  }
  const json=JSON.parse(Buffer.concat(parts).toString('utf8'));
  if(json?.error===true)return json.reason;
}

export function protect447(meter,routes,{file=jobFile(),write=line=>writeSync(2,line)}={}){
  let paused=false;
  function family(url){
    const u=new URL(url);
    return routes.get(u.origin+u.pathname);
  }
  function stopped(){return paused||Boolean(file&&existsSync(file))}
  async function reject429(service,headers,stream){
    if(paused)return;
    paused=true;
    const utc=new Date().toISOString();
    try {
      saveDeadline(process.env.PDA_429_STATE, deadline(headers));
      if (process.env.PDA_429_NEW) writeFileSync(process.env.PDA_429_NEW, '429', {mode:0o600});
    }
    catch { write('::error::No se pudo guardar la espera compartida de Open-Meteo.\n'); }
    if(file){
      try{writeFileSync(file,'429',{flag:'wx',mode:0o600})}
      catch(e){if(e.code==='EEXIST')return}
    }
    let timer,reason;
    try{
      reason=await Promise.race([readReason(stream),new Promise(resolve=>{timer=setTimeout(resolve,750)})]);
    }catch{}finally{clearTimeout(timer)}
    try{write('OM447 '+JSON.stringify({service,utc,status:429,...classify447(headers,reason)})+'\n')}catch{}
  }
  return {
    ...meter,
    async fetch(transport,url,...rest){
      const service=family(url);
      if(service&&stopped())return {status:429};
      const response=await meter.fetch(transport,url,...rest);
      if(service&&response.status===429){
        const body=response.body;
        let stream;
        try{stream=body?.getReader?Readable.fromWeb(body):body}catch{}
        await reject429(service,response.headers,stream);
        stream?.destroy?.();
      }
      return response;
    },
    get(https,via,url,options,callback){
      const service=family(url);
      if(service&&stopped())throw Object.assign(new Error('HTTP 429'),{status:429});
      return meter.get(https,via,url,options,response=>{
        if(!service||response.statusCode!==429)return callback(response);
        // No pasar el cuerpo original a los lectores de ancla y rachas.
        reject429(service,response.headers,response).then(()=>{
          callback(Object.assign(Readable.from([]),{statusCode:429,headers:{}}));
          response.destroy();
        });
      });
    }
  };
}
