import fs from'node:fs';import vm from'node:vm';import test from'node:test';import assert from'node:assert/strict';
const code=fs.readFileSync(new URL('../build-data.mjs',import.meta.url),'utf8');
function grab(name){const start=code.indexOf('function '+name+'(');assert(start>=0);let i=code.indexOf('{',start),depth=0;for(;i<code.length;i++){if(code[i]==='{')depth++;else if(code[i]==='}'&&!--depth)break;}return code.slice(start,i+1);}
const ctx={validNum:x=>typeof x==='number'&&Number.isFinite(x)};vm.createContext(ctx);for(const n of ['validGust403','windSource403','avg','maxv','mode','meanDir','codeEstado','gustPart453','summarizePart','marineDailyAt382','marineTimeMs382','marineCurrent455'])vm.runInContext(grab(n),ctx);
ctx.marineMembers=()=>[];ctx.aggregateWaveModels=()=>[];ctx.normalizeMarineResponse=x=>x;
test('403: zero is real, missing/invalid gust stays absent in daily and part fallback',()=>{for(const v of [null,undefined,'',false,NaN,Infinity,-1])assert.equal(ctx.validGust403(v),null);assert.equal(ctx.validGust403(0),0);const h={time:['2026-10-31T09:00'],wind_speed_10m:[10],wind_gusts_10m:[null],weather_code:[1]};assert.equal(ctx.summarizePart('2026-10-31',7,14,h,{}).gustK,null);
  h.wind_gusts_10m=[0];
  assert.equal(ctx.summarizePart('2026-10-31',7,14,h,{}).gustK,null);
  h.time=Array.from({length:8},(_,i)=>'2026-10-31T'+String(i+7).padStart(2,'0')+':00');
  h.wind_gusts_10m=[46,0,0,0,0,0,0,0];
  assert.equal(ctx.summarizePart('2026-10-31',7,14,h,{}).gustK,0);
  h.wind_gusts_10m[7]=40;
  assert.equal(ctx.summarizePart('2026-10-31',7,14,h,{}).gustK,40);
  h.wind_gusts_10m[3]=null;
  const part=ctx.summarizePart('2026-10-31',7,14,h,{});
  assert.equal(part.gustK,null);
  assert.equal(part.gustObservedMax,40);
  assert.equal(part.gustHours,6);

  assert.equal(part.gustExpected,7);
  assert(code.includes('rachas:validGust403(d.wind_gusts_10m_max?.[i])'));assert(!code.includes('spd*1.3'));});
test('403: returned grid and request coordinates are distinct; no invented model issue time',()=>{const x=ctx.windSource403({latitude:36.8,longitude:-2.5,elevation:3,timezone:'Europe/Madrid',utc_offset_seconds:3600,hourly_units:{wind_speed_10m:'km/h',wind_gusts_10m:'km/h'}},36.7,-2.6,'2026-10-31T08:00Z');assert.equal(x.requested_lat,36.7);assert.equal(x.grid_lat,36.8);assert.equal(x.model_selection,'best_match');assert.equal(x.model_issue_time,null);assert.equal(x.gust_time_basis,'preceding-hour-maximum');assert.equal(x.wind_unit,'km/h');assert.equal(ctx.windSource403({},0,0,'date').grid_lat,null);assert(code.includes('return {days:out,hourly,water,windSource};'));});
test('403: complete mocked weather ingestion preserves raw hourly intervals and returns provenance without extra requests',async()=>{for(const n of ['windType','dayLabel','precipitationMm897'])vm.runInContext(grab(n),ctx);Object.assign(ctx,{FORECAST_DAYS:1,MARINE_MODELS:'best_match',__ANCHOR_ON:false});const requests=[],wx={latitude:36.8,longitude:-2.5,timezone:'Europe/Madrid',hourly_units:{wind_speed_10m:'km/h',wind_gusts_10m:'km/h'},daily:{time:['2026-10-31'],wind_speed_10m_max:[10],wind_gusts_10m_max:[null]},hourly:{time:['2026-10-31T09:00','2026-10-31T10:00'],wind_speed_10m:[5,6],wind_gusts_10m:[10,12],weather_code:[1,1]}};ctx.getJSON=async url=>{requests.push(url);if(url.includes('marine-api'))throw Error('offline marine');return wx;};vm.runInContext('async '+grab('scenariosAt'),ctx);const x=await ctx.scenariosAt(36.7,-2.6);assert.equal(requests.length,2);assert.equal(x.days[0].rachas,null);assert.equal(x.hourly.gust[0],10);assert.equal(x.hourly.gust[1],12);assert.equal(x.windSource.requested_lat,36.7);assert.equal(x.windSource.grid_lat,36.8);assert.equal(x.windSource.model_issue_time,null);assert(requests[0].includes('wind_speed_unit=kmh'));});

test('455: máxima de tramo, cobertura horaria y máxima conocida de provincia',()=>{
  const date='2026-10-31';
  const h={time:Array.from({length:24},(_,i)=>date+'T'+String(i).padStart(2,'0')+':00'),wind_gusts_10m:Array(24).fill(14)};
  h.wind_gusts_10m[7]=85;
  h.wind_gusts_10m[9]=51;
  h.wind_gusts_10m[22]=60;
  const am=()=>ctx.summarizePart(date,7,14,h,{});
  const first=am(),pm=ctx.summarizePart(date,14,22,h,{});
  assert.deepEqual([first.gustK,first.gustHours,first.gustExpected],[51,7,7]);
  assert.deepEqual([pm.gustK,pm.gustHours,pm.gustExpected],[60,8,8]);
  h.wind_gusts_10m[12]=null;
  const partial=am();
  assert.deepEqual([partial.gustK,partial.gustObservedMax,partial.gustHours,partial.gustExpected],[null,51,6,7]);
  for(const name of ['roundAvg','roundMax','common','aggregatePart'])vm.runInContext(grab(name),ctx);
  const all=ctx.aggregatePart([first,first]),some=ctx.aggregatePart([partial,{...first,gustK:14,gustObservedMax:14}]);
  assert.deepEqual([all.gustK,all.gustObservedMax,all.gustBeaches,all.gustTotal],[51,51,2,2]);
  assert.deepEqual([some.gustK,some.gustObservedMax,some.gustBeaches,some.gustTotal],[null,51,1,2]);
  h.wind_gusts_10m[12]=14;
  h.time[12]=h.time[11];
  assert.equal(am().gustK,null);
});
