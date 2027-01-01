#!/usr/bin/env node
import {meter445} from './diagnostico-v445.mjs';
/* v91.378: partes 07-14 y 14-22; dia completo 07-22 */
/**
 * build-data.mjs — Genera datos_playas.json para playasdealmeria.es
 *
 * Pide a Open-Meteo (clima + marine + calidad del aire) UNA vez por playa
 * desde un servidor/cron, en lugar de hacerlo desde el navegador de cada
 * visitante. La app lee un único datos_playas.json y se ahorra ~80-120
 * llamadas por visita.
 *
 * Replica fielmente la transformación que la app hace en fetchScenariosAt().
 * Ejecutar:  node build-data.mjs   (requiere Node 18+, fetch global)
 */
import { readFile, writeFile, appendFile } from 'node:fs/promises';
import { gunzipSync, unzipSync } from 'node:zlib';
import { flagIsCurrent, roquetasFlag, completeWorstFlag, mergeOfficialFlag, flagMetrics } from './flag-integrity.mjs'; // v91.386
import { collectNewMunicipalFlags, veraGroups391 } from './municipal-altas.mjs';
import https from 'node:https'; // v91.11 datos: TLS 1.2 para la Junta
import { applyWindAnchor, fetchAnchorBias, ANCHOR_CFG } from './anclar-viento.mjs'; // parche a (email El Zapillo): ancla de observacion
const __ANCHOR_ON=process.env.WIND_ANCHOR==='1'; let __ANCHOR_BIAS=null;

const FORECAST_DAYS = 7;
const CONCURRENCY = 5;
const PROVINCE = { lat: 36.84, lng: -2.46 };
const AEMET_DAYS = [
  {key:'hoy', day:0, label:'hoy'},
  {key:'mna', day:1, label:'mañana'},
  {key:'pmna', day:2, label:'pasado mañana'}
];
const AEMET_ZONE_CODES = {
  '610403': {zone:'Poniente y Almería Capital', web_zones:['Poniente','Capital']},
  '610404': {zone:'Levante almeriense', web_zones:['Cabo de Gata','Levante']}
};
// v90: las URL RSS directas /es/rss/avisos/... devuelven 404.
// Usamos las páginas oficiales de avisos, que AEMET expone por comunidad/zona y día.
// Importante: no añadir p=04 a la vista autonómica, porque puede devolver una página sin detalle.
const AEMET_HTML_URLS = [
  ...AEMET_DAYS.map(d => `https://www.aemet.es/es/eltiempo/prediccion/avisos?k=and&w=${d.key}`),
  ...Object.keys(AEMET_ZONE_CODES).flatMap(code => AEMET_DAYS.map(d => `https://www.aemet.es/es/eltiempo/prediccion/avisos?l=${code}&w=${d.key}`))
];
const AEMET_ZONE_NAMES = ['Poniente y Almería Capital','Levante almeriense','Valle del Almanzora y Los Vélez','Nacimiento y Campo de Tabernas','Poniente y Almería Capital - Costa','Levante almeriense - Costa'];
const AEMET_PHENOMENA = ['Fenómenos costeros','Temperaturas máximas','Temperaturas mínimas','Vientos','Lluvias','Tormentas','Nevadas','Nieblas','Polvo en suspensión','Rissagas','Aludes'];
const AEMET_OPENDATA_ENDPOINT = 'https://opendata.aemet.es/opendata/api/avisos_cap/ultimoelaborado/area';
const AEMET_OPENDATA_AREAS = String(process.env.AEMET_OPENDATA_AREA||'esp').split(',').map(x=>x.trim()).filter(Boolean);
// v91.3 datos: AEMET se cachea internamente para evitar rate-limit.
// El workflow puede seguir actualizando tiempo/mar cada hora, pero OpenData no se golpea en cada ejecución.
const AEMET_CACHE_HOURS = Math.max(1, Number(process.env.AEMET_CACHE_HOURS||3));
const AEMET_FAIL_CACHE_MINUTES = Math.max(0, Number(process.env.AEMET_FAIL_CACHE_MINUTES||25)); // datos v91.10: TTL corto para registros FALLIDOS
const AEMET_COASTAL_ZONE_CODES = new Set(Object.keys(AEMET_ZONE_CODES));


// ---- helpers portados 1:1 desde la app ----
function avg(arr){const v=(arr||[]).filter(x=>x!=null&&!Number.isNaN(x));return v.length?v.reduce((a,b)=>a+b,0)/v.length:null;}
function maxv(arr){const v=(arr||[]).filter(x=>x!=null&&!Number.isNaN(x));return v.length?Math.max(...v):null;}
function mode(arr){const v=(arr||[]).filter(x=>x!=null);if(!v.length)return null;const m=new Map();v.forEach(x=>m.set(x,(m.get(x)||0)+1));return [...m.entries()].sort((a,b)=>b[1]-a[1])[0][0];}
function windType(dir,spd){if(spd==null||typeof spd==='boolean'||String(spd).trim()===''||!Number.isFinite(Number(spd))||Number(spd)<0)return 'desconocido';if(Number(spd)>=12&&(dir==null||typeof dir==='boolean'||String(dir).trim()===''||!Number.isFinite(Number(dir))))return 'desconocido';if(spd<12)return 'flojo';if(dir>=45&&dir<=135)return 'levante';if(dir>135&&dir<200)return 'sur';if(dir>=200&&dir<=330)return 'poniente';return 'terral';}
function precipitationMm897(value){return typeof value==='number'&&Number.isFinite(value)&&value>=0?Math.round(value*10)/10:null;}
function codeEstado(c){const unknown={estado:'desconocido',estadoTxt:'sin dato',ico:'—'};if(typeof c!=='number'||!Number.isInteger(c))return unknown;if(c===0)return{estado:'sol',estadoTxt:'despejado',ico:'☀️'};if([1,2].includes(c))return{estado:'variable',estadoTxt:'parcialmente nublado',ico:'⛅'};if(c===3)return{estado:'nubes',estadoTxt:'nublado',ico:'☁️'};if([45,48].includes(c))return{estado:'nubes',estadoTxt:'niebla',ico:'🌫️'};if([51,53,55].includes(c))return{estado:'nubes',estadoTxt:'llovizna',ico:'🌧️'};if([56,57].includes(c))return{estado:'nubes',estadoTxt:'llovizna helada',ico:'🌧️'};if([61,63,65].includes(c))return{estado:'nubes',estadoTxt:'lluvia',ico:'🌧️'};if([66,67].includes(c))return{estado:'nubes',estadoTxt:'lluvia helada',ico:'🌧️'};if([71,73,75,77].includes(c))return{estado:'nubes',estadoTxt:'nieve',ico:'❄️'};if([80,81,82].includes(c))return{estado:'nubes',estadoTxt:'chubascos',ico:'🌦️'};if([85,86].includes(c))return{estado:'nubes',estadoTxt:'chubascos de nieve',ico:'🌨️'};if([95,96,97,99].includes(c))return{estado:'nubes',estadoTxt:'tormenta',ico:'⛈️'};return unknown;}
const MARINE_MODELS = 'best_match,meteofrance_wave,dwd_ewam,ecmwf_wam';
const MARINE_BEST_SUFFIX = 'marine_best_match';
const MARINE_COMPARE_SUFFIXES = ['meteofrance_wave','dwd_ewam','ecmwf_wam'];
function marineSeries(block,name,suffix){const a=block&&block[name+'_'+suffix];return Array.isArray(a)?a:[];}
function marineMembers(block,index,heightName,dirName,periodName){const number=v=>typeof v==='number'&&Number.isFinite(v)&&v>=0?v:null;return MARINE_COMPARE_SUFFIXES.map(m=>{const h=number(marineSeries(block,heightName,m)[index]),d=number(marineSeries(block,dirName,m)[index]),p=periodName?number(marineSeries(block,periodName,m)[index]):null;if(h==null)return null;const out={m,h};if(d!=null&&d<=360)out.d=d;if(p!=null)out.p=p;return out;}).filter(Boolean);}
function aggregateWaveModels(rows){const groups={},valid=v=>typeof v==='number'&&Number.isFinite(v)&&v>=0;(rows||[]).forEach(row=>(row&&row.waveModels||[]).forEach(x=>{if(!x||!x.m||!valid(x.h))return;(groups[x.m]=groups[x.m]||[]).push(x);}));return MARINE_COMPARE_SUFFIXES.map(m=>{const list=groups[m]||[];if(!list.length)return null;const h=avg(list.map(x=>x.h)),ds=list.map(x=>x.d).filter(valid),ps=list.map(x=>x.p).filter(valid),d=ds.length?meanDir(ds):null,p=ps.length?avg(ps):null;const out={m,h:Math.round(h*100)/100};if(d!=null)out.d=Math.round(d);if(p!=null)out.p=Math.round(p*10)/10;return out;}).filter(Boolean);}
function normalizeMarineResponse(mar){
  const h=mar&&mar.hourly||{},d=mar&&mar.daily||{},ht=Array.isArray(h.time)?h.time:[],dt=Array.isArray(d.time)?d.time:[];
  const hBest=(name)=>{const a=marineSeries(h,name,MARINE_BEST_SUFFIX);return a.length?a:(Array.isArray(h[name])?h[name]:[]);};
  const dBest=(name)=>{const a=marineSeries(d,name,MARINE_BEST_SUFFIX);return a.length?a:(Array.isArray(d[name])?d[name]:[]);};
  return {current:mar&&mar.current||null,latitude:mar&&mar.latitude,longitude:mar&&mar.longitude,
    hourly:{time:ht,wave_height:hBest('wave_height'),wave_direction:hBest('wave_direction'),sea_surface_temperature:hBest('sea_surface_temperature'),
      wave_period:hBest('wave_period'),wave_models:ht.map((_,i)=>marineMembers(h,i,'wave_height','wave_direction','wave_period'))},
    daily:{time:dt,wave_height_max:dBest('wave_height_max'),wave_direction_dominant:dBest('wave_direction_dominant'),
      wave_models:dt.map((_,i)=>marineMembers(d,i,'wave_height_max','wave_direction_dominant',null))}};
}
function dayLabel(iso,i){if(i===0)return 'Hoy';if(i===1)return 'Mañana';const d=new Date(iso);return ['Domingo','Lunes','Martes','Miércoles','Jueves','Viernes','Sábado'][d.getDay()];}
/* v91.382: el agua es un modelo superficial con historia y vigencia */
function marineTimeMs382(value){
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value))return NaN;
  const civil=Date.parse(value+':00Z');
  if(!Number.isFinite(civil))return NaN;
  const fmt=marineTimeMs382.format??=new Intl.DateTimeFormat('sv-SE',{
    timeZone:'Europe/Madrid',year:'numeric',month:'2-digit',day:'2-digit',
    hour:'2-digit',minute:'2-digit',hourCycle:'h23'
  });
  // Las dos posibilidades peninsulares actuales. Omitir el salto y la hora repetida.
  const matches=[civil-36e5,civil-72e5].filter(ms=>{
    const f=Object.fromEntries(fmt.formatToParts(ms).map(p=>[p.type,p.value]));
    return f.year+'-'+f.month+'-'+f.day+'T'+f.hour+':'+f.minute===value;
  });
  return matches.length===1?matches[0]:NaN;
}
function marineCurrent455(mar){
  const c=mar?.current;
  return c&&Object.hasOwn(c,'sea_surface_temperature')?c.sea_surface_temperature:c?.sea_surface_temperature_marine_best_match;
}
function marineWaterTrend382(mar){
  const h=mar&&mar.hourly||{},times=Array.isArray(h.time)?h.time:[],values=Array.isArray(h.sea_surface_temperature)?h.sea_surface_temperature:[];
  const raw=marineCurrent455(mar),time=mar&&mar.current&&mar.current.time;
  const now=marineTimeMs382(time),current=Number.isFinite(raw)&&Number.isFinite(now)?raw:NaN;
  const out={kind:'model',source:'Météo-France SST via Open-Meteo Marine',status:Number.isFinite(current)?'current':'unavailable',current:Number.isFinite(current)?Math.round(current*10)/10:null,time:Number.isFinite(current)?time:null,grid_lat:Number.isFinite(mar?.latitude)?mar.latitude:null,grid_lng:Number.isFinite(mar?.longitude)?mar.longitude:null,resolution_km:8,native_hours:6,update_hours:24,change_72h:null,change_7d:null};
  if(!Number.isFinite(current)||!Number.isFinite(now))return out;
  function previous(hours){const target=now-hours*36e5;let best=null,gap=Infinity;times.forEach((t,i)=>{const ms=marineTimeMs382(t),rawValue=values[i],v=Number.isFinite(rawValue)?rawValue:NaN,d=Math.abs(ms-target);if(Number.isFinite(ms)&&Number.isFinite(v)&&d<gap){best=v;gap=d;}});return gap<=4*36e5?best:null;}
  const p72=previous(72),p7=previous(168);
  if(p72!=null)out.change_72h=Math.round((current-p72)*10)/10;
  if(p7!=null)out.change_7d=Math.round((current-p7)*10)/10;
  out.rapid=out.change_72h!=null&&Math.abs(out.change_72h)>=2;
  out.recent=out.change_7d!=null&&Math.abs(out.change_7d)>=3;
  return out;
}
function marineDailyAt382(block,date,name){if(!block||!Array.isArray(block.time))return null;const i=block.time.indexOf(date);return i>=0&&Array.isArray(block[name])?block[name][i]:null;}

// La racha con marca h+1 cubre el intervalo h a h+1.
// Las franjas 07–14 y 14–22 quedan fuera de la hora del cambio de reloj.
function gustPart453(date,start,end,h){
  const slot=new Map(),values=[];
  for(const [i,t] of h.time.entries())if(typeof t==='string'&&t.startsWith(date+'T')){
    slot.set(t,slot.has(t)?null:i);
  }
  const key=k=>date+'T'+String(k).padStart(2,'0')+':00';
  for(let k=start;k<end;k++){
    const i=slot.get(key(k)),j=slot.get(key(k+1));
    if(i==null||j!==i+1)continue;
    const g=validGust403(h.wind_gusts_10m?.[j]);
    if(g!=null)values.push(g);
  }
  const gustObservedMax=values.length?Math.max(...values):null;
  return {gustK:values.length===end-start?gustObservedMax:null,
    gustObservedMax,gustHours:values.length,gustExpected:end-start};
}
function summarizePart(dateStr,startHour,endHour,wh,mh){
  if(!wh||!Array.isArray(wh.time))return null;
  const marineByTime={};
  if(mh&&Array.isArray(mh.time))mh.time.forEach((t,i)=>{marineByTime[t]={waveH:mh.wave_height?.[i],waveDir:mh.wave_direction?.[i],wavePeriod:mh.wave_period?.[i],waveModels:mh.wave_models?.[i]||[]};});
  const idxs=[];
  wh.time.forEach((t,i)=>{if(String(t).slice(0,10)!==dateStr)return;const hh=parseInt(String(t).slice(11,13),10);if(hh>=startHour&&hh<endHour)idxs.push(i);});
  if(!idxs.length)return null;
  const times=idxs.map(i=>wh.time[i]);
  const code=mode(idxs.map(i=>wh.weather_code?.[i]));
  const e=codeEstado(code);
  const spd=avg(idxs.map(i=>wh.wind_speed_10m?.[i]));
  const gust=gustPart453(dateStr,startHour,endHour,wh);
  const dir=meanDir(idxs.map(i=>wh.wind_direction_10m?.[i]));
  const waveH=avg(times.map(t=>marineByTime[t]?.waveH));
  const waveDir=meanDir(times.map(t=>marineByTime[t]?.waveDir));
  const wavePeriod=avg(times.map(t=>marineByTime[t]?.wavePeriod)),waveModels=aggregateWaveModels(times.map(t=>marineByTime[t]));
  const temp=avg(idxs.map(i=>wh.temperature_2m?.[i]));
  return {ico:e.ico,estadoTxt:e.estadoTxt,temp:temp!=null?Math.round(temp):null,windK:spd!=null?Math.round(spd):null,...gust,windDir:dir!=null?Math.round(dir):null,waveH:waveH!=null?Math.round(waveH*10)/10:null,waveDir:waveDir!=null?Math.round(waveDir):null,wavePeriod:wavePeriod!=null?Math.round(wavePeriod*10)/10:null,waveModels};
}

let forecastRetriesRemaining=3;
// Las fuentes opcionales pueden absorber errores. El límite afecta a todo este proceso.
let limited437=false;
function check437(){
  if(limited437)throw new Error('Open-Meteo HTTP 429: recogida detenida, se conserva la entrega anterior');
}
async function getJSON(url){
  const operation445=meter445.operation();
  const forecast=new URL(url).hostname==='api.open-meteo.com';
  for(let attempt=0;attempt<(forecast?2:1);attempt++){
    check437();
    let response;
    try{response=await meter445.fetch(fetch,url,{headers:{'user-agent':'playasdealmeria.es datos/1.0'}},attempt+1,'general',operation445);}
    catch(error){
      const code=String(error.cause?.code||error.name||'network').replace(/[^a-zA-Z0-9_-]/g,'').slice(0,48);
      if(!forecast||attempt>0||!['ECONNRESET','ETIMEDOUT','UND_ERR_CONNECT_TIMEOUT','UND_ERR_SOCKET'].includes(code)||forecastRetriesRemaining<=0)throw new Error('Fallo de red '+new URL(url).hostname+' '+code);
      forecastRetriesRemaining--;
      console.warn('Previsión no disponible, reintento de red ('+code+')');
      await new Promise(resolve=>setTimeout(resolve,1000));
      continue;
    }
    if(response.status===429)limited437=true;
    check437();
    if(response.ok)return response.json();
    if(forecast&&attempt===0&&response.status>=500&&forecastRetriesRemaining>0){
      forecastRetriesRemaining--;
      console.warn('Previsión HTTP '+response.status+', un reintento');
      await new Promise(resolve=>setTimeout(resolve,1000));
      continue;
    }
    throw new Error('HTTP '+response.status+' '+sanitizeURLForLog(url));
  }
}

// ===== v91.9 datos: banderas y ocupación OFICIALES (Junta de Andalucía) — ACTIVO desde 9 jul 2026 =====
// Autorización: el IECA (ref. _7738) traslada que andalucia.org, fuente del dato, no pone
// inconveniente a la reutilización siempre que se cite la fuente. Guardar ese correo.
// Uso declarado por escrito a andalucia.org: ~40 playas cada 30 min (~80 peticiones/hora),
// con caché, User-Agent identificado y espera ante 429/5xx.
// APAGADO DE EMERGENCIA SIN DEPLOY: definir JUNTA_OFICIAL=false en el workflow.
const JUNTA_OFICIAL   = String(process.env.JUNTA_OFICIAL ?? 'true').toLowerCase() !== 'false';
const JUNTA_BASE      = process.env.JUNTA_BASE || 'https://maps.andalucia.org/rest-turistico/rest/beach/get/';
const JUNTA_PAUSE_MS  = Math.max(0, Number(process.env.JUNTA_PAUSE_MS || 150));
const JUNTA_TIMEOUT_MS= Math.max(1000, Number(process.env.JUNTA_TIMEOUT_MS || 6000));
const JUNTA_BUDGET_MS = Math.max(10000, Number(process.env.JUNTA_BUDGET_MS || 120000));
const JUNTA_UA        = process.env.JUNTA_UA || 'playasdealmeria-datos/1.0 (+https://playasdealmeria.es; contacto: playasdealmeria.es@gmail.com)';
const JUNTA_ATTR      = 'Junta de Andalucía · andalucia.org';
const JUNTA_URL_PUB   = 'https://www.andalucia.org/';
// Mapeo COMPLETO 40/40: generado el 3 jul y depurado/completado A MANO por el propietario el mismo día.
// Nota: Mojácar Playa usa "Playa Descargador" como tramo representativo (no hay entrada única de Mojácar en el servicio).
const JUNTA_MAP={
  '61':16251, // Cala del Cuervo, BOJA 115; bandera sin fecha no se trata como actual.
  '55':16557, '53':28727, '54':16303, '56':16523, '57':16452, '58':16447, '59':28726, '60':16384, // v91.391: identidad y coordenadas contrastadas con BOJA y API.
  '10':16540, // Playa del Zapillo (id confirmado a mano 3 jul)
  '18':16465, // Los Genoveses (a mano 3 jul)
  '19':16247, // Playa del Mónsul (a mano 3 jul)
  '20':16234, // Barronal (a mano 3 jul)
  '28':16254, // Cala del Plomo (a mano 3 jul)
  '30':16469, // Playa de los Muertos (a mano 3 jul)
  '34':16286, // Playa de Macenas (a mano 3 jul)
  '35':16354, // El Sombrerico (a mano 3 jul)
  '43':16236, // Los Cocedores (a mano 3 jul)
  '1':16541, // Playa de San Nicolás (610m)
  '2':16226, // Playa de Balanegra (corregida a mano 3 jul)
  '3':16460, // Los Baños / Guardias Viejas / Punta Culo de Perro
  '50':16222, // Playa de Balerma
  '51':16255, // Cala Higuera
  '52':16331, // Playa el Embarcadero
  '4':16210, // Poniente Almerimar beach (968m)
  '5':16596, // Punta Entinas - Sabinar beach (1463m)
  '6':16204, // Playa de Aguadulce (1129m)
  '7':16431, // Playa de la Romanilla (779m)
  '8':16548, // Playa Serena / Urbanización de Roquetas (FIX 21jul: 16384 era 'Playa de la Bajadilla')
  '9':33967, // Playa de San Miguel (432m)
  '11':16487, // Playa de Nueva Almería (2034m)
  '12':16297, // Costacabana beach (954m)
  '13':16355, // El Toyo beach (627m)
  '14':16539, // Playa de San Miguel de Cabo de Gata (1444m)
  '15':16407, // La Fabriquilla beach (127m)
  '16':16410, // La Garrofa beach (1326m)
  '17':16538, // San José beach (337m)
  '21':16260, // Cala Rajá (487m)
  '22':16307, // Arco and el Esparto beaches (129m)
  '23':16495, // Plage Peñón Blanco (203m)
  '24':16511, // Playazo de Rodalquilar (2263m)
  '25':16449, // Las Negras beach (1069m)
  '26':16261, // Cala San Pedro (860m)
  '27':16241, // Cala de Enmedio (507m)
  '29':16206, // Aguamarga beach (427m)
  '31':16461, // Playa de los Barquicos-Los Cocones (236m)
  '32':16329, // Playa Descargador — tramo central de Mojácar Playa (elegida a mano 3 jul)
  '33':16477, // Playa Marina de la Torre (330m)
  '36':33955, // Playa Pósito Garrucha (153m)
  '37':16591, // El Playazo (1458m)
  '38':16512, // Playazo de Villaricos (FIX 21jul: 30489 era 'Cala Verde')

  '44':16451, // Las Salinas de Cabo de Gata (mapa 21jul)
  '45':16340, // Playa del Palmer (mapa 21jul)
  '47':16243, // Cala de la Media Luna (mapa 21jul)
  '48':16232, // Cala Arena (mapa 21jul)
  '49':16211, // Playa del Corralete (mapa 21jul)
};
const JUNTA_FLAG={BAPLAVERDE:'verde',BAPLAAMARILLA:'amarilla',BAPLAROJA:'roja',BAPLANEGRA:'negra'};
const JUNTA_SEA={ASPPLATRANQ:'tranquilo',ASPPLAOLEAMODE:'moderado',ASPPLAOLEAFUER:'fuerte',ASPPLAVENTO:'ventoso'};
/* v91.380: fuentes oficiales con frescura demostrable */
const JUNTA_FLAG_QUARANTINE = new Set(['26']); // Incidencia histórica: rojo persistente. Revisión 2026-09-12: amarillo sin fecha; cuarentena mantenida por falta de vigencia acreditada.
const JUNTA_SEA_OPERATIONAL = false; // 46/46 series sin un solo cambio: se observa, pero no se publica como estado actual.
// [label ES, código estable]. El código viaja al JSON para que la web traduzca sin comparar cadenas.
const JUNTA_OCU={
  OCUPLABAJA:['Baja','baja'],
  OCUPLAMEDBAJA:['Media-baja','media_baja'],
  OCUPLAMEDIA:['Media','media'],
  OCUPLAMEDALTA:['Media-alta','media_alta'],
  OCUPLAALTA:['Alta','alta'],
};
const juntaSleep=ms=>new Promise(r=>setTimeout(r,ms));
/* ===== v91.11 datos: TLS 1.2 para la Junta =====
   Medido en el runner de GitHub (9 jul 2026), contra la MISMA IP y en el MISMO segundo:
     TCP puro                  ✓ 88 ms
     curl -4 / openssl (TLS13) ✓ http=200
     node, TLS por defecto     ✗ TIMEOUT 12,1 s
     node, TLS 1.2             ✓ http=200 en 413 ms
   Node 24 manda un ClientHello grande (grupos post-cuánticos de OpenSSL); se parte en dos
   segmentos TCP y un balanceador delante de la Junta descarta el segundo. Con TLS 1.2 el
   saludo cabe en un segmento y pasa.
   Solo se aplica a la Junta. AEMET y Open-Meteo siguen con fetch: no tienen el problema.
   Si algún día arreglan el balanceador: JUNTA_TLS_MAX=TLSv1.3, sin tocar código. */
const JUNTA_TLS_MAX = process.env.JUNTA_TLS_MAX || 'TLSv1.2';
const juntaAgent = new https.Agent({
  keepAlive: true,          // 40 peticiones seguidas al mismo host: se reaprovecha la conexión
  maxSockets: 1,            // en serie, como hasta ahora: sin ráfagas contra un servicio público
  minVersion: 'TLSv1.2',
  maxVersion: JUNTA_TLS_MAX,
});
// Devuelve un objeto con la forma mínima de una Response: {ok, status, json()}.
// Así el resto de fetchJuntaOficial() no cambia ni una línea.
function juntaFetchOnce(url){
  return new Promise((resolve,reject)=>{
    const req=https.get(url,{
      agent:juntaAgent,
      timeout:JUNTA_TIMEOUT_MS,
      headers:{'Accept':'application/json','Accept-Language':'es','User-Agent':JUNTA_UA}
    },res=>{
      const trozos=[];
      res.on('data',c=>trozos.push(c));
      res.on('end',()=>{
        const cuerpo=Buffer.concat(trozos).toString('utf8');
        resolve({
          ok:res.statusCode>=200&&res.statusCode<300,
          status:res.statusCode,
          json:async()=>JSON.parse(cuerpo)
        });
      });
      res.on('error',reject);
    });
    // 'timeout' es inactividad del socket: hay que destruirlo a mano o la promesa cuelga.
    req.on('timeout',()=>{req.destroy(new Error('timeout tras '+JUNTA_TIMEOUT_MS+' ms'));});
    req.on('error',reject);
  });
}
// Un reintento con espera ante 429/5xx o error de red. Nunca más: si el servicio va mal, se cede el turno.
async function juntaFetch(url){
  let last=null;
  for(let i=0;i<2;i++){
    try{
      const r=await juntaFetchOnce(url);
      if((r.status===429||r.status>=500)&&i===0){await juntaSleep(3000);continue;}
      return r;
    }catch(e){ last=e; if(i===0){await juntaSleep(3000);continue;} }
  }
  throw last||new Error('juntaFetch agotado');
}
async function fetchJuntaOficial(){
  const meta={
    enabled:JUNTA_OFICIAL,
    source:'Catálogo General de Playas de Andalucía · visor "Playas Seguras de Andalucía"',
    attribution:JUNTA_ATTR,
    url:JUNTA_URL_PUB,
    license_note:'Reutilización autorizada citando la fuente (respuesta del IECA, ref. _7738, 9 jul 2026).',
    fetched_at:new Date().toISOString(),
    requested:0, count:0, count_flags:0, count_flags_verified:0, count_sea:0, count_sea_observed:0,
    sea_operational:JUNTA_SEA_OPERATIONAL, quarantined_flags:[],
    tls:JUNTA_TLS_MAX, // v91.11 datos: TLS 1.2 para la Junta: con TLS 1.3 el balanceador de la Junta descarta el ClientHello de Node
    ok:false, truncated:false, elapsed_ms:0, errors:[]
  };
  if(!JUNTA_OFICIAL){ console.log('· Datos oficiales Junta: DESACTIVADOS (JUNTA_OFICIAL=false)'); return {data:{},meta}; }
  const out={};
  const t0=Date.now();
  const entries=Object.entries(JUNTA_MAP);
  meta.requested=entries.length;
  for(const [ourId,jid] of entries){
    if(Date.now()-t0>JUNTA_BUDGET_MS){ meta.truncated=true; break; }
    try{
      const r=await juntaFetch(JUNTA_BASE+jid);
      if(r.ok){
        const j=await r.json();const p=(j&&j.payload)||{};const rec={};
        const f=p.beach_flag&&p.beach_flag.code;
        if(f&&JUNTA_FLAG[f]){if(JUNTA_FLAG_QUARANTINE.has(String(ourId)))meta.quarantined_flags.push(String(ourId));else rec.oflag=JUNTA_FLAG[f];}
        const sea=p.sea_condition&&p.sea_condition.code;if(sea&&JUNTA_SEA[sea])meta.count_sea_observed++;
        /* datos v91.11: RETIRADA la lectura del antiguo campo de ocupación de la Junta.
           Veredicto del 13 jul sobre 368 commits/7 días: las 40 playas SIEMPRE en el mismo
           valor ("media-baja"), 0 cambios, 0 intradía — con jid distintos y verificados por
           playa, eso descarta un bug nuestro; es un dato que la fuente no mantiene en la
           práctica (a diferencia de la bandera, que sí varía y es obligación del socorrismo).
           Ver AUDITORIA/PENDIENTES. La web ya lo ignoraba (OCUPACION_VISIBLE=false); esto
           solo deja de pedirlo y de escribirlo. */
        if(p.beach_state&&p.beach_state.code)rec.abierta=(p.beach_state.code==='ESPLASABIERTA');
        if(rec.oflag||rec.abierta!=null){
          const checkedAt=new Date().toISOString();
          if(rec.oflag){
            /* v91.381: la consulta no demuestra la vigencia de la fuente */
            rec.oflagSource=JUNTA_ATTR;rec.oflagSectorIds=[String(jid)];
            rec.oflagCheckedAt=checkedAt;
            rec.oflagFreshness='unknown'; // la API no publica fecha ni hora propias
          }
          out[ourId]=rec;
        }
      } else if(meta.errors.length<3){ meta.errors.push('HTTP '+r.status+' en playa '+ourId); }
      await juntaSleep(JUNTA_PAUSE_MS); // pausa respetuosa entre peticiones
    }catch(e){
      if(meta.errors.length<3)meta.errors.push('playa '+ourId+': '+String(e&&e.message||e).slice(0,80));
      // sin dato oficial para esta playa: la web usa la bandera orientativa
    }
  }
  // v91.10 datos: desglose banderas/ocupación: 'count' es "playas con ALGO". Lo que de verdad interesa vigilar es cada cosa por su lado.
  const __recs__=Object.values(out);
  meta.count=__recs__.length;
  meta.count_flags=__recs__.filter(r=>r.oflag).length;
  meta.count_sea=0; // cuarentena: la API no aporta timestamp y todas las series observadas fueron invariantes
  meta.elapsed_ms=Date.now()-t0;
  meta.ok=meta.count>0 && !meta.truncated;
  console.log('· Datos oficiales Junta: '+meta.count+'/'+meta.requested+' playas · '+meta.count_flags+' colores publicados · '+meta.count_flags_verified+' vigencias acreditadas en '+meta.elapsed_ms+' ms'+(meta.truncated?' (presupuesto agotado)':''));
  // Igual que AEMET: el run NO se pone rojo. Solo avisa. Si se repite varios días, mirar el servicio.
  // Igual que AEMET: el run NO se pone rojo. Solo avisa.
  // Ojo: NO se vigila 'count_flags' con un porcentaje. La cobertura de banderas de la Junta es
  // irregular por diseño (hay playas que nunca la publican: el propio visor las pinta en gris).
  // Lo que sí es anómalo es que NO haya ninguna: eso huele a cambio en el servicio.
  if(meta.count_flags===0 && meta.requested>0) console.log('::warning::CERO banderas oficiales en las '+meta.requested+' playas. ¿Ha cambiado el servicio de la Junta? La web mostrará bandera orientativa en todas.');
  return {data:out,meta};
}
const __OFI_RES__=await fetchJuntaOficial();
const __OFI__=__OFI_RES__.data;
const __OFI_META__=__OFI_RES__.meta;
// ===== El Ejido: banderas oficiales del Ayuntamiento (rellenan las que la Junta no publica) =====
// El Ejido gestiona su propio socorrismo y publica la bandera diaria en su API pública
// (elejido.es/playas/api). La Junta tiene estas playas en su catálogo pero NO recibe su bandera.
// Dato público de una administración; se cita la fuente y se cachea. Kill-switch: EJIDO_OFICIAL=false.
const EJIDO_OFICIAL = String(process.env.EJIDO_OFICIAL ?? 'true').toLowerCase() !== 'false';
const EJIDO_URL     = process.env.EJIDO_URL || 'https://elejido.es/playas/api/?url=infoplayas';
const EJIDO_ATTR    = 'Ayuntamiento de El Ejido';
const EJIDO_TIMEOUT_MS = Math.max(1000, Number(process.env.EJIDO_TIMEOUT_MS || 6000));
// nuestro_id <- [ids de El Ejido] (muchos-a-uno). Se toma la PEOR bandera entre las sub-playas.
const EJIDO_MAP = { '3':[6,8], '4':[2,3], '50':[4] }; // Guardias(6)+Piedra del Moro(8) · Almerimar Levante/Poniente(2,3) · Balerma(4)
const EJIDO_SEV = { verde:1, amarilla:2, roja:3, negra:4 };
function ejidoNorm(s){ s=String(s||'').toLowerCase().trim(); if(s==='amarillo')s='amarilla'; if(s==='rojo')s='roja'; return s; }
function ejidoWorse(a,b){ return (EJIDO_SEV[b]||0)>(EJIDO_SEV[a]||0)?b:a; }
function madridMunicipalTimestamp(value){
  const m=String(value||'').trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/);if(!m)return null;
  const wanted=Date.UTC(+m[1],+m[2]-1,+m[3],+m[4],+m[5],+m[6]);let guess=wanted;
  const fmt=new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/Madrid',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
  for(let i=0;i<3;i++){const p={};for(const x of fmt.formatToParts(new Date(guess)))p[x.type]=x.value;const seen=Date.UTC(+p.year,+p.month-1,+p.day,+p.hour,+p.minute,+p.second);guess+=wanted-seen;}
  const check={};for(const x of fmt.formatToParts(new Date(guess)))check[x.type]=x.value;
  if([check.year,check.month,check.day,check.hour,check.minute,check.second].join('-')!==[m[1],m[2],m[3],m[4],m[5],m[6]].join('-'))return null;
  return new Date(guess).toISOString();
}
async function fetchEjidoOficial(){
  const meta={enabled:EJIDO_OFICIAL, source:EJIDO_ATTR, requested:Object.keys(EJIDO_MAP).length, count:0, count_flags:0, count_flags_verified:0, elapsed_ms:0, errors:[]};
  if(!EJIDO_OFICIAL){ console.log('· Datos oficiales El Ejido: DESACTIVADOS (EJIDO_OFICIAL=false)'); return {data:{},meta}; }
  const t0=Date.now(); const out={};
  try{
    const ctrl=new AbortController(); const to=setTimeout(()=>ctrl.abort(), EJIDO_TIMEOUT_MS);
    let arr;
    try{ arr=await fetch(EJIDO_URL,{headers:{'User-Agent':JUNTA_UA,'Accept':'application/json'},signal:ctrl.signal}).then(r=>{if(!r.ok)throw new Error('HTTP '+r.status);return r.json();}); }
    finally{ clearTimeout(to); }
    if(!Array.isArray(arr)) throw new Error('respuesta no es un array');
    const byId={}; for(const b of arr) byId[b.id]=b;
    for(const [ourId,subIds] of Object.entries(EJIDO_MAP)){
      let flag=null;const timestamps=[];const service=[];
      for(const sid of subIds){
        const sb=byId[sid];if(!sb){flag=null;break;}
        const f=ejidoNorm(sb.bandera),at=madridMunicipalTimestamp(sb.actualizado);if(!EJIDO_SEV[f]||!at){flag=null;break;}
        flag=flag?ejidoWorse(flag,f):f;timestamps.push(Date.parse(at));
        service.push(sb.isSocorrismo===0||sb.isSocorrismo==='0'?false:sb.isSocorrismo===1||sb.isSocorrismo==='1'?true:null);

      }
      if(flag&&timestamps.length===subIds.length){
        const sourceAt=new Date(Math.min(...timestamps)).toISOString(),checkedAt=new Date().toISOString();
        const serviceActive=service.includes(false)?false:service.every(value=>value===true)?true:null;
        const record={oflag:flag,oflagSource:EJIDO_ATTR,ofiAt:null,oflagCheckedAt:checkedAt,oflagSourceAt:sourceAt,oflagSourceDay:madridDayISO(sourceAt),oflagFreshness:serviceActive===false?'unknown':'source-time',oflagMunicipality:'El Ejido',oflagSectorIds:subIds,oflagServiceActive:serviceActive};
        if(flagIsCurrent(record))record.ofiAt=sourceAt;
        out[ourId]=record;meta.count++;
      }
    }
  }catch(e){ meta.errors.push(String(e&&e.message||e).slice(0,120)); console.log('! El Ejido oficial: '+meta.errors[0]); }
  meta.elapsed_ms=Date.now()-t0;
  Object.assign(meta,flagMetrics(out));
  console.log('· Datos oficiales El Ejido: '+meta.count_flags+'/'+meta.requested+' colores publicados · '+meta.count_flags_timestamped+' con timestamp · '+meta.count_flags_verified+' vigencias acreditadas en '+meta.elapsed_ms+' ms');
  return {data:out, meta};
}
const __EJIDO_RES__=await fetchEjidoOficial();
const __EJIDO__=__EJIDO_RES__.data;
// CASCADA de fuentes oficiales MUNICIPALES, en orden de prioridad.
// PRIORIDAD: el ayuntamiento manda en la BANDERA (es quien iza el socorrismo y suele ser más fresco);
// la Junta queda de base y aporta la OCUPACIÓN. Si nadie da bandera → la app usa la estimada.
// Extensible: añadir aquí Carboneras/Zenkra, Roquetas, etc. cuando estén listas (orden = prioridad).
const __MUNI_OFI__=[__EJIDO__];
// ===== Roquetas de Mar: banderas oficiales (la Junta NO las publica; su web sí) =====
// Web municipal Drupal (módulo tic_proteccion_playas), renderizada en servidor. Cada playa es un
// bloque id="tooltip_{slug}" con su bandera-{color}.png dentro. Dato público de administración; se
// cita la fuente y se cachea (kill-switch ROQUETAS_OFICIAL=false). Sin hotlinkear imágenes.
const ROQUETAS_OFICIAL = String(process.env.ROQUETAS_OFICIAL ?? 'true').toLowerCase() !== 'false';
const ROQUETAS_URL = process.env.ROQUETAS_URL || 'https://roquetasdemar.es/tu-ayuntamiento/areas-municipales/turismo-y-playas/playas';
const ROQUETAS_ATTR = 'Ayuntamiento de Roquetas de Mar';
const ROQUETAS_TIMEOUT_MS = Math.max(1000, Number(process.env.ROQUETAS_TIMEOUT_MS || 6000));
// nuestro_id <- [slugs de tooltip en la web de Roquetas] (muchos-a-uno, PEOR bandera).
// #8 combina Playa Serena + Urbanización Roquetas. bajadilla/bajos/cerrillos/salinas no tienen ficha nuestra.
const ROQUETAS_MAP = { '6':['aguadulce'], '7':['romanilla'], '8':['playa_serena','urbanizacion_roquetas'], '57':['salinas'], '60':['bajadilla'] }; // Ventilla no tiene ficha; #11 es Nueva Almería.
function madridDayISO(value){const d=value instanceof Date?value:new Date(value);if(Number.isNaN(d.getTime()))return null;const p={};for(const x of new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Madrid',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(d))p[x.type]=x.value;return p.year+'-'+p.month+'-'+p.day;}
function roquetasSourceDay(){return null;} // v91.386: la fecha de AEMET no acredita la revisión de banderas.
async function fetchRoquetasOficial(){
  const meta={enabled:ROQUETAS_OFICIAL, source:ROQUETAS_ATTR, requested:Object.keys(ROQUETAS_MAP).length, count:0, count_flags:0, count_flags_verified:0, source_day:null, date_verified:false, elapsed_ms:0, errors:[]};
  if(!ROQUETAS_OFICIAL){ console.log('· Datos oficiales Roquetas: DESACTIVADOS (ROQUETAS_OFICIAL=false)'); return {data:{},meta}; }
  const t0=Date.now(); const out={};
  try{
    const ctrl=new AbortController(); const to=setTimeout(()=>ctrl.abort(), ROQUETAS_TIMEOUT_MS);
    let html;
    try{ html=await fetch(ROQUETAS_URL,{headers:{'User-Agent':JUNTA_UA,'Accept':'text/html'},signal:ctrl.signal}).then(r=>{if(!r.ok)throw new Error('HTTP '+r.status);return r.text();}); }
    finally{ clearTimeout(to); }
    const checkedAt=new Date().toISOString(),sourceDay=roquetasSourceDay();
    const dateVerified=false; // Sin fecha propia de bandera confirmada por el municipio.
    meta.source_day=sourceDay;meta.date_verified=dateVerified;
    if(!sourceDay)meta.errors.push('la página municipal no acredita la fecha del estado');
    else if(!dateVerified)meta.errors.push('la página municipal corresponde a '+sourceDay+', no a hoy');
    // bandera del bloque id="tooltip_{slug}", acotada hasta el siguiente tooltip (no contamina con leyenda ni vecinos)
    const flagAt=slug=>roquetasFlag(html,slug);
    for(const [ourId,slugs] of Object.entries(ROQUETAS_MAP)){
      const flag=completeWorstFlag(slugs.map(flagAt));
      if(!flag)meta.errors.push('lectura incompleta o ambigua de sectores para '+ourId);
      if(flag){out[ourId]={oflag:flag,oflagSource:ROQUETAS_ATTR,ofiAt:null,oflagCheckedAt:checkedAt,oflagSourceDay:null,oflagFreshness:'unknown',oflagMunicipality:'Roquetas de Mar',oflagSectorIds:slugs};meta.count++;meta.count_flags++;if(dateVerified)meta.count_flags_verified++;}
    }
  }catch(e){ meta.errors.push(String(e&&e.message||e).slice(0,120)); console.log('! Roquetas oficial: '+meta.errors[0]); }
  meta.elapsed_ms=Date.now()-t0;
  console.log('· Datos oficiales Roquetas: '+meta.count_flags+'/'+meta.requested+' colores publicados · '+meta.count_flags_verified+' vigencias acreditadas · fecha fuente '+(meta.source_day||'no acreditada')+' en '+meta.elapsed_ms+' ms');
  return {data:out, meta};
}
const __ROQUETAS_RES__=await fetchRoquetasOficial();
const __ROQUETAS__=__ROQUETAS_RES__.data;
__MUNI_OFI__.push(__ROQUETAS__);

/* v91.379: bandera oficial del Ayuntamiento de Vera, fail-closed */
// La ficha #37 representa el litoral de Vera completo. El Ayuntamiento publica por separado
// Las Marinas-Bolaga, El Playazo, Puerto Rey y Cala Marques: se exige leer las cuatro y se
// conserva la PEOR bandera. No se confunde la bandera de bano diaria con la Bandera Azul anual.
const VERA_OFICIAL = String(process.env.VERA_OFICIAL ?? 'true').toLowerCase() !== 'false';
const VERA_BASE_URL = process.env.VERA_BASE_URL || 'https://www.vera.es/turismo/index.php?page=playas&subpage=plantilla_playa&id=';
const VERA_ATTR = 'Ayuntamiento de Vera';
const VERA_TIMEOUT_MS = Math.max(1000, Number(process.env.VERA_TIMEOUT_MS || 6000));
const VERA_BEACHES = [{id:1,name:'LAS MARINAS-BOLAGA'},{id:2,name:'EL PLAYAZO'},{id:3,name:'PUERTO REY'},{id:4,name:'CALA MARQUES'}];
function veraText(html){return String(html||'').replace(/<script\b[\s\S]*?<\/script>/gi,' ').replace(/<style\b[\s\S]*?<\/style>/gi,' ').replace(/<[^>]+>/g,' ').replace(/&(?:nbsp|#160);/gi,' ').replace(/&aacute;/gi,'a').replace(/&eacute;/gi,'e').replace(/&iacute;/gi,'i').replace(/&oacute;/gi,'o').replace(/&uacute;/gi,'u').replace(/&ntilde;/gi,'n').normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/\s+/g,' ').trim().toUpperCase();}
function veraFlag(html,heading){const text=veraText(html),headingAt=text.indexOf(veraText(heading)),matches=[...text.matchAll(/\bBANDERA\s+(VERDE|AMARILLA|ROJA|NEGRA)\b/g)];if(headingAt<0||!matches.length||headingAt>matches[0].index)return null;const unique=[...new Set(matches.map(m=>m[1].toLowerCase()))];return unique.length===1?unique[0]:null;}
async function fetchVeraOficial(){
  const meta={enabled:VERA_OFICIAL,source:VERA_ATTR,requested:2,count:0,count_flags:0,count_flags_verified:0,source_pages:VERA_BEACHES.length,errors:[]};
  if(!VERA_OFICIAL)return {data:{},meta}; // VERA_OFICIAL=false
  const flags={};
  for(const beach of VERA_BEACHES){try{const r=await fetch(VERA_BASE_URL+beach.id,{headers:{'User-Agent':JUNTA_UA},signal:AbortSignal.timeout(VERA_TIMEOUT_MS)});if(!r.ok)throw Error('HTTP '+r.status);flags[beach.id]=veraFlag(await r.text(),beach.name);}catch(e){meta.errors.push(beach.id+': '+String(e.message).slice(0,120));}}
  const data=veraGroups391(flags,new Date().toISOString());meta.count=meta.count_flags=Object.keys(data).length;return {data,meta};
}
const __VERA_RES__=await fetchVeraOficial();
const __VERA__=__VERA_RES__.data;
__MUNI_OFI__.push(__VERA__);


const __ALTAS_MUNI__=await collectNewMunicipalFlags();
__MUNI_OFI__.push(__ALTAS_MUNI__.data);
// ===== fin datos oficiales Junta =====

// Equivalente servidor de fetchScenariosAt(lat,lng): devuelve {days, hourly}
function validGust403(value){return typeof value==='number'&&Number.isFinite(value)&&value>=0?Math.round(value):null;}
function windSource403(wx,lat,lng,capturedAt){const number=v=>typeof v==='number'&&Number.isFinite(v)?v:null;return {schema:1,kind:'forecast_not_observation',provider:'Open-Meteo',model_selection:'best_match',model_issue_time:null,captured_at:capturedAt,requested_lat:lat,requested_lng:lng,grid_lat:number(wx.latitude),grid_lng:number(wx.longitude),grid_elevation_m:number(wx.elevation),timezone:typeof wx.timezone==='string'?wx.timezone:null,utc_offset_seconds:number(wx.utc_offset_seconds),wind_unit:typeof wx.hourly_units?.wind_speed_10m==='string'?wx.hourly_units.wind_speed_10m:null,gust_unit:typeof wx.hourly_units?.wind_gusts_10m==='string'?wx.hourly_units.wind_gusts_10m:null,gust_time_basis:'preceding-hour-maximum'};}
async function scenariosAt(lat,lng){
  const u=`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lng}&current=temperature_2m,weather_code,wind_speed_10m,wind_direction_10m,wind_gusts_10m&hourly=temperature_2m,relative_humidity_2m,precipitation,precipitation_probability,weather_code,wind_speed_10m,wind_direction_10m,wind_gusts_10m&daily=weather_code,temperature_2m_max,temperature_2m_min,wind_speed_10m_max,wind_gusts_10m_max,wind_direction_10m_dominant,uv_index_max,sunrise,sunset&timezone=auto&forecast_days=${FORECAST_DAYS}&wind_speed_unit=kmh`;
  const wx=await getJSON(u),windSource=windSource403(wx,lat,lng,new Date().toISOString());
  let sst=null,marD=null,marH=null,water=null,marineCapture=null; // v91.382: modelo actual, tendencia y vigencia separadas
  try{
    const mar=normalizeMarineResponse(await getJSON(`https://marine-api.open-meteo.com/v1/marine?latitude=${lat}&longitude=${lng}&current=sea_surface_temperature&hourly=wave_height,wave_direction,wave_period,sea_surface_temperature&daily=wave_height_max,wave_direction_dominant&models=${MARINE_MODELS}&timezone=auto&past_days=7&forecast_days=${FORECAST_DAYS}&cell_selection=sea`));
    water=marineWaterTrend382(mar);
    marineCapture=new Date().toISOString();
    if(water.status==='current')sst=Math.round(marineCurrent455(mar));
    if(mar.daily)marD=mar.daily;
    if(mar.hourly)marH=mar.hourly;
  }catch(e){/* sin marine: main puede conservar el último valor, marcándolo como anterior */}
  const cur=wx.current||{},d=wx.daily||{},out=[];
  const wh=date=>marineDailyAt382(marD,date,'wave_height_max');
  const wd=date=>marineDailyAt382(marD,date,'wave_direction_dominant');
  const waveModels=date=>{const i=marD&&Array.isArray(marD.time)?marD.time.indexOf(date):-1;return i>=0&&Array.isArray(marD.wave_models&&marD.wave_models[i])?marD.wave_models[i]:[];};
  // Solo una media con las 15 marcas de 07 a 21 h o un valor actual de la propia fecha.
  const __sstDay=new Map();
  if(Array.isArray(marH?.time)&&Array.isArray(marH.sea_surface_temperature)){
    marH.time.forEach((t,i)=>{
      if(typeof t!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:00$/.test(t))return;
      const hh=Number(t.slice(11,13));if(!(hh>=7&&hh<22))return;
      const date=t.slice(0,10),v=marH.sea_surface_temperature[i];
      if(!__sstDay.has(date))__sstDay.set(date,new Map());
      const set=__sstDay.get(date);
      set.set(hh,!set.has(hh)&&Number.isFinite(v)?v:null);
    });
  }
  function sstFor(i){
    const missing={date:null,agua:null,aguaSource:'unavailable',aguaAt:null};
    const dates=d.time,ds=dates?.[i];
    if(!Array.isArray(dates)||typeof ds!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(ds)||
       dates.indexOf(ds)!==dates.lastIndexOf(ds))return missing;
    const start=Date.parse(dates[0]+'T00:00:00Z');
    if(!Number.isFinite(start)||new Date(start).toISOString().slice(0,10)!==dates[0]||
       new Date(start+i*864e5).toISOString().slice(0,10)!==ds)return missing;
    const values=[...(__sstDay.get(ds)?.values()||[])];
    if(values.length===15&&values.every(Number.isFinite))
      return {date:ds,agua:roundAvg(values),aguaSource:'daily',aguaAt:marineCapture};
    if(sst!=null&&water.time.slice(0,10)===ds)
      return {date:ds,agua:sst,aguaSource:'current',aguaAt:new Date(marineTimeMs382(water.time)).toISOString()};
    return {date:ds,agua:null,aguaSource:'unavailable',aguaAt:null};
  }
  const __wavePeriodDay={};
  if(marH&&Array.isArray(marH.time)&&Array.isArray(marH.wave_period)){
    const acc={};marH.time.forEach((t,i)=>{const v=marH.wave_period[i],hh=parseInt(String(t).slice(11,13),10);if(v==null||!(hh>=7&&hh<22))return;const k=String(t).slice(0,10);(acc[k]=acc[k]||[]).push(Number(v));});
    Object.keys(acc).forEach(k=>{const v=avg(acc[k]);__wavePeriodDay[k]=v!=null?Math.round(v*10)/10:null;});
  }
  /* v91.283: maxima y minima de aire de cada dia sacadas de la serie POR HORAS, que se
     pide en la misma llamada. Es la red antes de rendirse a null: el agregado diario y
     la serie horaria son campos distintos de la respuesta, asi que falla uno sin el otro.
     Antes el hueco se rellenaba con 0 °C, que no es "no lo se" sino un dato falso. */
  const __airDay={};
  {
    const _hr=wx.hourly||{};
    if(Array.isArray(_hr.time)&&Array.isArray(_hr.temperature_2m)){
      _hr.time.forEach((t,i)=>{ const v=_hr.temperature_2m[i]; if(v==null)return;
        const k=String(t).slice(0,10), n=Number(v); if(!Number.isFinite(n))return;
        const a=(__airDay[k]=__airDay[k]||{mx:-Infinity,mn:Infinity});
        if(n>a.mx)a.mx=n; if(n<a.mn)a.mn=n; });
    }
  }
  const airMax=(ds)=>{ const a=__airDay[ds]; return a&&Number.isFinite(a.mx)?a.mx:null; };
  const airMin=(ds)=>{ const a=__airDay[ds]; return a&&Number.isFinite(a.mn)?a.mn:null; };
  const len=Math.min(FORECAST_DAYS,(d.time||[]).length||FORECAST_DAYS);
  for(let i=0;i<len;i++){
    const dateStr=d.time?.[i]||new Date(Date.now()+i*864e5).toISOString().slice(0,10);
    const e=codeEstado(i===0?(cur.weather_code??d.weather_code?.[0]):d.weather_code?.[i]);
    const spd=d.wind_speed_10m_max?.[i]??(i===0?cur.wind_speed_10m:null)??null; // datos v91.14: dia 0 = max del dia (no la foto current)
    const dir=d.wind_direction_10m_dominant?.[i]??(i===0?cur.wind_direction_10m:null)??null; // datos v91.14: dia 0 = dominante del dia
    out.push({
      key:i===0?'hoy':'d'+i,
      label:i===0?'Hoy':dayLabel(dateStr,i),
      ico:e.ico,
      /* v91.283: sin dato es null, no 0. Un 0 se pintaba como "0°" y ademas
         tempCapSeverity lo daba por valido (<20) y tapaba la categoria en "Regular".
         Orden: agregado diario, lectura actual (solo el dia 0), serie horaria, null. */
      temp:(()=>{const _t=d.temperature_2m_max?.[i] ?? (i===0 ? cur.temperature_2m : null) ?? airMax(dateStr);return _t!=null?Math.round(_t):null;})(),
      min:(()=>{const _m=d.temperature_2m_min?.[i] ?? airMin(dateStr);return _m!=null?Math.round(_m):null;})(), // v91.283: igual que temp
      ...sstFor(i),
      waveH:wh(dateStr),
      waveDir:wd(dateStr),
      waveModels:waveModels(dateStr),
      wavePeriod:__wavePeriodDay[dateStr]??null,
      estado:e.estado,
      estadoTxt:e.estadoTxt,
      windDir:dir!=null&&Number.isFinite(Number(dir))?Math.round(Number(dir)):null,
      viento:windType(dir,spd),
      fuerza:(typeof spd==='number'&&Number.isFinite(spd)&&spd>=0?Math.round(spd):null),
      rachas:validGust403(d.wind_gusts_10m_max?.[i]),
      sale:d.sunrise?.[i]?String(d.sunrise[i]).slice(11,16):'06:50', // datos v91.14-B: el literal viejo daba '' (slice fuera de rango)
      pone:d.sunset?.[i]?String(d.sunset[i]).slice(11,16):'21:30', // datos v91.14-B
      uv:d.uv_index_max?.[i]!=null?Math.round(d.uv_index_max[i]):null, // datos v91.14-B: guardaba el array, no el elemento (Math.round(null)=0)
      parts:{
        morning:summarizePart(dateStr,7,14,wx.hourly||{},marH||{}),
        afternoon:summarizePart(dateStr,14,22,wx.hourly||{},marH||{})
      }
    });
  }
  const dateIndex={};(d.time||[]).forEach((date,i)=>{if(i<FORECAST_DAYS)dateIndex[date]=i;});
  const marineByTime={}; if(marH&&Array.isArray(marH.time))marH.time.forEach((t,i)=>{marineByTime[t]={waveH:marH.wave_height?.[i],waveDir:marH.wave_direction?.[i]};}); /* v91.376: los miembros se publican solo por dia/tramo; hourly queda compacto */
  const hourly={time:[],temp:[],rh:[],pr:[],pop:[],code:[],wind:[],gust:[],wdir:[],wave:[],waveDir:[]};
  const hr=wx.hourly||{};
  (hr.time||[]).forEach((t,i)=>{
    const date=String(t).slice(0,10),hh=parseInt(String(t).slice(11,13),10),di=dateIndex[date];
    if(di==null||Number.isNaN(hh))return;
    hourly.time.push(di*24+hh);
    // v91.283: un hueco en la serie por horas se pintaba como "0°" en la tira de horas.
    hourly.temp.push((typeof hr.temperature_2m?.[i]==='number'&&Number.isFinite(hr.temperature_2m?.[i])?Math.round(hr.temperature_2m?.[i]):null));
    hourly.rh.push(hr.relative_humidity_2m?.[i]!=null?Math.round(hr.relative_humidity_2m[i]):null);
    hourly.pr.push(precipitationMm897(hr.precipitation?.[i]));
    hourly.pop.push(typeof hr.precipitation_probability?.[i]==='number'&&Number.isFinite(hr.precipitation_probability[i])&&hr.precipitation_probability[i]>=0&&hr.precipitation_probability[i]<=100?Math.round(hr.precipitation_probability[i]):null);
    hourly.code.push((typeof hr.weather_code?.[i]==='number'&&Number.isFinite(hr.weather_code?.[i])&&hr.weather_code?.[i]>=0&&hr.weather_code?.[i]<=99?Math.round(hr.weather_code?.[i]):null));
    hourly.wind.push((typeof hr.wind_speed_10m?.[i]==='number'&&Number.isFinite(hr.wind_speed_10m?.[i])&&hr.wind_speed_10m?.[i]>=0?Math.round(hr.wind_speed_10m?.[i]):null));
    hourly.gust.push((typeof hr.wind_gusts_10m?.[i]==='number'&&Number.isFinite(hr.wind_gusts_10m?.[i])&&hr.wind_gusts_10m?.[i]>=0?Math.round(hr.wind_gusts_10m?.[i]):null));
    hourly.wdir.push((typeof hr.wind_direction_10m?.[i]==='number'&&Number.isFinite(hr.wind_direction_10m?.[i])&&hr.wind_direction_10m?.[i]>=0&&hr.wind_direction_10m?.[i]<=360?Math.round(hr.wind_direction_10m?.[i]):null));
    hourly.wave.push(marineByTime[t]?.waveH??null); // datos v91.14-B: sin fabricar 0 m
    hourly.waveDir.push(marineByTime[t]?.waveDir!=null?Math.round(marineByTime[t].waveDir):null); // datos v91.14-B: sin fabricar 180
  });
  if(__ANCHOR_ON&&__ANCHOR_BIAS){ try{ applyWindAnchor(hourly,__ANCHOR_BIAS,__ANCHOR_BIAS.nowHour,ANCHOR_CFG); }catch(e){} }
  return {days:out,hourly,water,windSource};
}

// v91.446: solo el patrón conjunto de los cinco indicadores en todo el catálogo.
// Mantener las claves evita que la ficha vuelva a consultar el aire por su cuenta.
function guardAir446(catalog,air){
  const ids=new Set(catalog.map(b=>String(b.id)));
  if(ids.size!==58||catalog.length!==ids.size||Object.keys(air).length!==ids.size)return false;
  const fields=['eaqi','pm25','pm10','ozone','no2'];
  for(const id of ids){
    const row=air[id];
    if(!Object.hasOwn(air,id)||!row||row.error||!fields.every(k=>row[k]===0))return false;
  }
  for(const id of ids)air[id]={error:true};
  return true;
}

async function airAt(lat,lng){
  try{
    const data=await getJSON(`https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${lat}&longitude=${lng}&current=european_aqi,pm10,pm2_5,ozone,nitrogen_dioxide&timezone=auto&timeformat=unixtime`);
    const c=data.current||{};
    const reading=x=>Number.isFinite(x)&&x>=0?x:null;
    const values={eaqi:reading(c.european_aqi),pm25:reading(c.pm2_5),pm10:reading(c.pm10),
      ozone:reading(c.ozone),no2:reading(c.nitrogen_dioxide)};
    if(!Object.values(values).some(Number.isFinite))return {error:true};
    const valid=Number.isSafeInteger(c.time)&&c.time>0&&c.time<1e10?new Date(c.time*1000).toISOString():null;
    return {...values,valid_at:valid,captured_at:new Date().toISOString(),kind:'model',
      source:'CAMS via Open-Meteo',grid_lat:Number.isFinite(data.latitude)?data.latitude:null,
      grid_lng:Number.isFinite(data.longitude)?data.longitude:null};
  }catch(e){return {error:true};}
}

async function mapLimit(arr,limit,fn){
  let i=0;const workers=Array.from({length:Math.min(limit,arr.length)},async()=>{while(!limited437&&i<arr.length){const item=arr[i++];try{await fn(item);}catch(e){console.error('  ! fallo en',item&&item.nombre,e.message);}}});
  await Promise.all(workers);
  check437();
}


function validNum(x){return x!=null && !Number.isNaN(Number(x));}
function roundAvg(vals){const v=(vals||[]).filter(validNum).map(Number);return v.length?Math.round(v.reduce((a,b)=>a+b,0)/v.length):null;}
function meanDir(vals){const v=(vals||[]).filter(validNum).map(Number);if(!v.length)return null;let s=0,c=0;for(const d of v){const r=d*Math.PI/180;s+=Math.sin(r);c+=Math.cos(r);}if(Math.abs(s)<1e-9&&Math.abs(c)<1e-9)return null;const a=Math.round(Math.atan2(s,c)*180/Math.PI);return ((a%360)+360)%360;} // datos v91.13: media CIRCULAR de direcciones (0=360). La aritmetica rompia el terral (350-010 -> ~180 = sur).
function roundMax(vals){const v=(vals||[]).filter(validNum).map(Number);return v.length?Math.round(Math.max(...v)):null;}
function roundMin(vals){const v=(vals||[]).filter(validNum).map(Number);return v.length?Math.round(Math.min(...v)):null;}
function common(vals,fallback=null){const v=(vals||[]).filter(x=>x!=null);if(!v.length)return fallback;const m=new Map();v.forEach(x=>m.set(String(x),(m.get(String(x))||0)+1));return [...m.entries()].sort((a,b)=>b[1]-a[1])[0][0];}
function aggregatePart(parts){
  const src=(parts||[]).filter(Boolean);
  if(!src.length)return null;
  const ico=common(src.map(x=>x.ico),'⛅');
  const estadoTxt=common(src.map(x=>x.estadoTxt),'variable');
  const windK=roundAvg(src.map(x=>x.windK));
  const windDir=meanDir(src.map(x=>x.windDir));
  return {
    ico,
    estadoTxt,
    temp:roundAvg(src.map(x=>x.temp)),
    windK,
    gustK:src.length===parts.length&&src.every(x=>Number.isFinite(x.gustK))?roundMax(src.map(x=>x.gustK)):null,
    gustObservedMax:roundMax(src.map(x=>x.gustObservedMax)),
    gustBeaches:src.filter(x=>Number.isFinite(x.gustK)).length,gustTotal:parts.length,
    windDir,
    waveH:avg(src.map(x=>x.waveH))!=null?Math.round(avg(src.map(x=>x.waveH))*10)/10:null,
    waveDir:meanDir(src.map(x=>x.waveDir)),
    waveModels:aggregateWaveModels(src),
    wavePeriod:avg(src.map(x=>x.wavePeriod))!=null?Math.round(avg(src.map(x=>x.wavePeriod))*10)/10:null
  };
}
function aggregateHourly(allHourly){
  const out={time:[],temp:[],rh:[],pr:[],pop:[],code:[],wind:[],gust:[],wdir:[],wave:[],waveDir:[]};
  const by=new Map();
  (allHourly||[]).forEach(H=>{
    if(!H||!Array.isArray(H.time))return;
    H.time.forEach((t,i)=>{
      if(!by.has(t))by.set(t,{temp:[],rh:[],pr:[],pop:[],code:[],wind:[],gust:[],wdir:[],wave:[],waveDir:[]});
      const g=by.get(t);
      ['temp','rh','pr','pop','code','wind','gust','wdir','wave','waveDir'].forEach(k=>{if(H[k]&&H[k][i]!=null)g[k].push(H[k][i]);});
    });
  });
  [...by.keys()].sort((a,b)=>a-b).forEach(t=>{
    const g=by.get(t);out.time.push(t);
    out.temp.push(roundAvg(g.temp));out.rh.push(roundAvg(g.rh));out.pr.push(avg(g.pr)!=null?Math.round(avg(g.pr)*10)/10:0);out.pop.push(roundAvg(g.pop)||0);
    out.code.push(Number(common(g.code,0)));out.wind.push(roundAvg(g.wind));out.gust.push(roundMax(g.gust));out.wdir.push(meanDir(g.wdir));
    out.wave.push(avg(g.wave)!=null?Math.round(avg(g.wave)*10)/10:null);out.waveDir.push(meanDir(g.waveDir));
  });
  return out;
}
function aggregateProvinceFromBeaches(beaches){
  const values=Object.values(beaches||{}).filter(x=>x&&Array.isArray(x.days));
  if(!values.length)return null;
  const maxDays=Math.max(...values.map(x=>x.days.length));
  const days=[];
  for(let i=0;i<maxDays;i++){
    const list=values.map(x=>x.days[i]).filter(Boolean);
    if(!list.length)continue;
    const first=list[0];
    const fuerza=roundAvg(list.map(x=>x.fuerza));
    const viento=common(list.map(x=>x.viento),'flojo');
    days.push({
      key:i===0?'hoy':'d'+i,
      label:i===0?'Hoy':(first.label||dayLabel(new Date(Date.now()+i*864e5).toISOString().slice(0,10),i)),
      ico:common(list.map(x=>x.ico),'⛅'),
      temp:roundMax(list.map(x=>x.temp)),
      min:roundMin(list.map(x=>x.min)),
      agua:roundAvg(list.map(x=>x.agua)),
      waveH:avg(list.map(x=>x.waveH))!=null?Math.round(avg(list.map(x=>x.waveH))*10)/10:null,
      waveDir:meanDir(list.map(x=>x.waveDir)),
      waveModels:aggregateWaveModels(list),
      wavePeriod:avg(list.map(x=>x.wavePeriod))!=null?Math.round(avg(list.map(x=>x.wavePeriod))*10)/10:null,
      estado:common(list.map(x=>x.estado),'variable'),
      estadoTxt:common(list.map(x=>x.estadoTxt),'variable'),
      viento,
      fuerza,
      rachas:roundMax(list.map(x=>x.rachas)),
      sale:common(list.map(x=>x.sale),first.sale||'06:50'),
      pone:common(list.map(x=>x.pone),first.pone||'21:30'),
      uv:roundMax(list.map(x=>x.uv)),
      parts:{
        morning:aggregatePart(list.map(x=>x.parts&&x.parts.morning)),
        afternoon:aggregatePart(list.map(x=>x.parts&&x.parts.afternoon))
      }
    });
  }
  return {days,hourly:aggregateHourly(values.map(x=>x.hourly))};
}



function sanitizeURLForLog(url){
  // v91.52: se recorta la query COMPLETA, no solo el valor de la clave.
  // Dejar el literal "api_key=[redacted]" en los mensajes de error hacía saltar
  // el escáner de secretos del workflow (falso positivo).
  return String(url||'').replace(/https?:\/\/[^\s"'<>]+/gi, m => {
    const i = m.indexOf('?');
    return i >= 0 ? m.slice(0, i) : m;
  });
}
function sanitizeErrorMessage(msg){
  return sanitizeURLForLog(String(msg||''))
    .replace(/eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,'[redacted-token]');
}

function sanitizeAemetRecord(record, opts={}){
  const a=record&&typeof record==='object'?JSON.parse(JSON.stringify(record)):{};
  a.source=a.source||'AEMET Meteoalerta';
  a.fetched_at=a.fetched_at||new Date().toISOString();
  const original=Array.isArray(a.items)?a.items:[];
  a.items=original.filter(item=>aemetRecordUsable756(item,a));
  if(a.items.length!==original.length){a.ok=false;a.warnings=[...(Array.isArray(a.warnings)?a.warnings:[]),'Se descarta texto no verificable como aviso local de AEMET.'];}
  a.errors=(Array.isArray(a.errors)?a.errors:[]).map(sanitizeErrorMessage).slice(0,8);
  a.warnings=(Array.isArray(a.warnings)?a.warnings:[]).map(sanitizeErrorMessage).slice(0,12);
  if(!['opendata_cap','atom_cap'].includes(a.method) || a.html_fallback_used || a.errors.length){
    a.ok=false;
  }else{
    a.ok=!!a.ok;
  }
  if(opts.cached){a.cached=true;a.cache_age_minutes=opts.cacheAgeMinutes;}
  if(opts.staleFrom){a.stale_items_used=true;a.stale_from=opts.staleFrom;}
  return a;
}
function aemetAgeMinutes(a){
  const t=Date.parse(a&&a.fetched_at||'');
  if(!Number.isFinite(t))return Infinity;
  return Math.max(0,Math.round((Date.now()-t)/60000));
}
function shouldReuseAemet(a){
  const age=aemetAgeMinutes(a);
  if(!Number.isFinite(age))return false;
  // datos v91.10: la caché larga (AEMET_CACHE_HOURS) es solo para ÉXITOS (anti
  // rate-limit: no reconsultar lo que ya tienes). Un registro FALLIDO (ok:false)
  // se reutiliza como mucho AEMET_FAIL_CACHE_MINUTES: cachear un fallo 3 h
  // retrasaba la recuperación y la verificación de arreglos (visto el 11 jul
  // con el TLS de AEMET: el run de las 21:35 ni intentó la llamada).
  const maxMin=(a&&a.ok===true&&a.method!=='atom_cap')?AEMET_CACHE_HOURS*60:AEMET_FAIL_CACHE_MINUTES;
  return age <= maxMin;
}
async function readPreviousAemet(){
  try{
    const prev=JSON.parse(await readFile(new URL('./datos_playas.json',import.meta.url),'utf8'));
    return prev&&prev.aemet_alerts?prev.aemet_alerts:null;
  }catch(e){return null;}
}

function stripHTML(x){return String(x||'').replace(/<script[\s\S]*?<\/script>/gi,' ').replace(/<style[\s\S]*?<\/style>/gi,' ').replace(/<[^>]+>/g,' ').replace(/&nbsp;/g,' ').replace(/&amp;/g,'&').replace(/&aacute;/gi,'á').replace(/&eacute;/gi,'é').replace(/&iacute;/gi,'í').replace(/&oacute;/gi,'ó').replace(/&uacute;/gi,'ú').replace(/&ntilde;/gi,'ñ').replace(/&#243;/g,'ó').replace(/&#237;/g,'í').replace(/\s+/g,' ').trim();}
function norm(s){return String(s||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();}
function htmlDecode(x){return stripHTML(String(x||'').replace(/<!\[CDATA\[|\]\]>/g,''));}
function xmlDecode(x){return htmlDecode(String(x||'').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&apos;/g,"'"));}
/* v91.756: navigation text is not an official local warning. */
function aemetRecordUsable756(a,health={}){
  if(!a||typeof a!=='object')return false;
  const text=['phenomenon','fenomeno','title','titulo','zone','zona','comment','comentario','text','descripcion','period','periodo','value','valor'].map(k=>String(a[k]||'')).join(' ');
  if(/\uFFFD|subir a la cabecera|enlaces relacionados|detalle de avisos|avisos\s+avisos|meteoalarm:\s*servicio/i.test(text))return false;
  const method=String(a.source_method||'');
  if(/^html_text|html_unparsed/.test(method))return false;
  if(method==='opendata_cap')return true;
  if(/^html/.test(method)||health.html_fallback_used||health.method==='html_fallback'){
    const color=String(a.color||a.color_aviso||a.nivel||'').trim();
    const period=String(a.period||a.periodo||'');
    return /^(amarillo|naranja|rojo)$/i.test(color)&&(period.match(/\b(?:[01]?\d|2[0-3]):[0-5]\d\b/g)||[]).length>=2;
  }
  return true;
}

function decodeAemetText756(bytes,contentType=''){
  const head=Buffer.from(bytes).subarray(0,4096).toString('latin1');
  const declared=(String(contentType).match(/charset\s*=\s*["']?([\w-]+)/i)||head.match(/<meta\b[^>]*charset\s*=\s*["']?([\w-]+)/i)||[])[1]||'utf-8';
  try{return new TextDecoder(declared).decode(bytes);}catch(e){return new TextDecoder('utf-8').decode(bytes);}
}

async function getText(url){
  const r=await fetch(url,{headers:{'user-agent':'playasdealmeria.es datos/1.0','accept':'text/html,application/rss+xml,application/xml,text/xml;q=0.9,*/*;q=0.8'}});
  if(!r.ok)throw new Error('HTTP '+r.status+' '+sanitizeURLForLog(url));
  return decodeAemetText756(await r.arrayBuffer(),r.headers.get('content-type')||'');
}
/* ===== datos v91.9 · AEMET OpenData por node:https con TLS<=1.2 =====
   Sintoma: "OpenData: fetch failed" cronico tras migrar el repo a Node 24.
   Causa: el ClientHello del fetch de undici (Node 24) no completa el handshake
   con el terminador TLS de opendata.aemet.es — el MISMO mal que el balanceador
   de la Junta (v91.11 datos). Remedio identico: agente https con TLS 1.2.
   Sin Accept-Encoding: la respuesta llega sin comprimir (el .tar.gz de env.datos
   es formato de CONTENIDO y lo decodifica decodeAemetPayload, no transporte).
   Sigue redirecciones (max 3): https.get no las sigue solo y fetch si lo hacia. */
const AEMET_TIMEOUT_MS = 20000;
const aemetAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 1,
  minVersion: 'TLSv1.2',
  maxVersion: 'TLSv1.2',
});
function aemetGetRaw(url, accept, depth, retry=false){
  depth = depth || 0;
  return new Promise((resolve,reject)=>{
    const req=https.get(url,{
      agent:retry?false:aemetAgent,
      ...(retry?{minVersion:"TLSv1.2",maxVersion:"TLSv1.2",signal:retry}:{}),
      timeout:retry?35000:AEMET_TIMEOUT_MS,
      headers:{'user-agent':'playasdealmeria.es datos/1.0','accept':accept||'*/*'}
    },res=>{
      const loc=res.headers.location;
      if(res.statusCode>=300&&res.statusCode<400&&loc&&depth<3){
        res.resume();
        resolve(aemetGetRaw(new URL(loc,url).toString(),accept,depth+1,retry));
        return;
      }
      const trozos=[];
      res.on('data',c=>trozos.push(c));
      res.on('end',()=>{
        resolve({
          ok:res.statusCode>=200&&res.statusCode<300,
          status:res.statusCode,
          buffer:Buffer.concat(trozos),
          contentType:res.headers['content-type']||'',
          contentEncoding:res.headers['content-encoding']||''
        });
      });
      res.on('error',reject);
    });
    req.on('timeout',()=>{req.destroy(new Error('timeout tras '+(retry?35000:AEMET_TIMEOUT_MS)+' ms'));});
    req.on('error',reject);
  });
}
async function request457(url,accept,stage,budget,tries){
  const waits=[3000,10000];
  let retry=false;
  for(let i=0;i<tries;i++){
    let r;
    try{r=await aemetGetRaw(url,accept,0,retry);}
    catch(e){
      const timeout=/^timeout tras |^ETIMEDOUT$/.test(e.message)||e.code==='ETIMEDOUT'||e.code==='ABORT_ERR';
      const transient=timeout||['ECONNRESET','EAI_AGAIN','EPIPE','ECONNABORTED'].includes(e.code);
      if(!transient||!budget.left||i+1>=tries)throw new Error(stage+': '+(timeout?'timeout':'error de transporte'));
      budget.left--;
      retry=AbortSignal.timeout(35000);
      await new Promise(resolve=>setTimeout(resolve,2000));
      continue;
    }
    if(r.ok)return r;
    retry=false;
    if((r.status!==429&&r.status<500)||i+1>=tries||stage==='CAP')throw new Error(stage+': HTTP '+r.status);
    await new Promise(resolve=>setTimeout(resolve,waits[i]));
  }
  throw new Error(stage+': sin respuesta');
}
async function getAemetJSON(url,budget){
  const r=await request457(url,'application/json','consulta',budget,3);
  try{return JSON.parse(r.buffer.toString('utf8'));}catch{throw new Error('consulta: JSON inválido');}
}
async function getBinary(url,budget){
  const r=await request457(url,'application/xml,text/xml,application/gzip,application/x-tar,*/*','CAP',budget,2);
  return {buffer:r.buffer,contentType:r.contentType,contentEncoding:r.contentEncoding};
}
function aemetDayFromURL(url){
  const u=String(url||'');
  if(/w=pmna/.test(u))return 2;
  if(/w=mna/.test(u))return 1;
  return 0;
}
function aemetZoneFromURL(url){
  const m=String(url||'').match(/[?&]l=(610403|610404)\b/);
  return m && AEMET_ZONE_CODES[m[1]] ? AEMET_ZONE_CODES[m[1]].zone : '';
}
function aemetColorFromText(t){
  const n=norm(t);
  if(/peligro\s+extremo|\brojo\b|nivel\s+rojo|\bred\b/.test(n))return 'rojo';
  if(/peligro\s+importante|\bnaranja\b|nivel\s+naranja|\borange\b/.test(n))return 'naranja';
  if(/peligro\s+bajo|\bamarillo\b|nivel\s+amarillo|\byellow\b/.test(n))return 'amarillo';
  return '';
}
function aemetPhenomenonFromText(t){
  const n=norm(t);
  return AEMET_PHENOMENA.find(x=>n.includes(norm(x)))||'';
}
function aemetZoneFromText(t){
  const n=norm(t);
  return AEMET_ZONE_NAMES.find(z=>n.includes(norm(z)))||(/\balmeria\b/.test(n)?'Almería':'');
}
function aemetProbabilityFromText(t){const m=String(t||'').match(/\b\d{1,3}%\s*-\s*\d{1,3}%\b|mayor\s+70%|\b\d{1,3}%\b/i);return m?m[0].replace(/\s+/g,''):'';}
function aemetValueFromText(t){const m=String(t||'').match(/\b\d+(?:[,.]\d+)?\s*(?:mm|l\/m2|km\/h|ºC|°C|m\b|metros|fuerza\s*\d+)\b/i);return m?m[0].trim():'';}
function aemetWebZonesForZone(zone){
  const n=norm(zone);
  if(!n||n==='almeria'||n.includes('provincia de almeria'))return ['Poniente','Capital','Cabo de Gata','Levante'];
  if(n.includes('poniente')||n.includes('almeria capital'))return ['Poniente','Capital'];
  if(n.includes('levante almeriense'))return ['Cabo de Gata','Levante'];
  return [];
}
function makeAemetAlert(text,day,source,fallbackZone=''){
  const clean=stripHTML(text);
  const zone=aemetZoneFromText(clean)||fallbackZone;
  const phenomenon=aemetPhenomenonFromText(clean);
  if(!zone||!phenomenon)return null;
  const color=aemetColorFromText(clean);
  const probability=aemetProbabilityFromText(clean);
  const value=aemetValueFromText(clean);
  const comment=clean.length>220?clean.slice(0,217)+'…':clean;
  const web_zones=aemetWebZonesForZone(zone);
  return {day, phenomenon, color, zone, web_zones, value, probability, comment, source_url:source};
}
function aemetLikelyNoWarnings(text){
  const n=norm(text);
  return /no hay avisos meteorologicos|no existen avisos meteorologicos|sin avisos meteorologicos|no hay datos disponibles/.test(n)
    && !AEMET_PHENOMENA.some(p => n.includes(norm(p)) && /peligro|amarillo|naranja|rojo|\d+\s*(mm|ºc|°c|km\/h|m\b)/.test(n));
}
function dedupeAemet(items){
  const seen=new Set(),out=[];
  for(const a of items||[]){
    const k=[a.day,norm(a.phenomenon),norm(a.color),norm(a.zone),norm(a.value),norm(a.probability),norm(a.onset||''),norm(a.expires||'')].join('|');
    if(seen.has(k))continue;seen.add(k);out.push(a);
  }
  return out.sort((a,b)=>(a.day??0)-(b.day??0)||String(a.zone).localeCompare(String(b.zone),'es')||String(a.phenomenon).localeCompare(String(b.phenomenon),'es'));
}
function parseAemetRSS(xml,url){
  const items=[];
  const blocks=[...String(xml||'').matchAll(/<item[\s\S]*?<\/item>/gi)].map(m=>m[0]);
  const entries=blocks.length?blocks:[...String(xml||'').matchAll(/<entry[\s\S]*?<\/entry>/gi)].map(m=>m[0]);
  for(const block of entries){
    const title=htmlDecode((block.match(/<title[^>]*>([\s\S]*?)<\/title>/i)||[])[1]||'');
    const desc=htmlDecode((block.match(/<description[^>]*>([\s\S]*?)<\/description>/i)||block.match(/<summary[^>]*>([\s\S]*?)<\/summary>/i)||block.match(/<content[^>]*>([\s\S]*?)<\/content>/i)||[])[1]||'');
    const txt=(title+' · '+desc).trim();
    if(!/almer[ií]a|poniente|levante almeriense|almanzora|v[eé]lez|tabernas/i.test(txt))continue;
    const a=makeAemetAlert(txt,0,url);
    if(a)items.push(a);
  }
  return items;
}
function parseAemetHTML(html,url){
  const day=aemetDayFromURL(url),items=[],warnings=[];
  const fallbackZone=aemetZoneFromURL(url);
  const fullText=stripHTML(html);
  const rows=[...String(html||'').matchAll(/<tr[\s\S]*?<\/tr>/gi)].map(m=>m[0]);
  for(const row of rows){
    const cells=[...row.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(m=>stripHTML(m[1])).filter(Boolean);
    if(cells.length<2)continue;
    const txt=cells.join(' · '),a=makeAemetAlert(txt,day,url,fallbackZone);
    if(!a)continue;
    const clocks=txt.match(/\b(?:[01]?\d|2[0-3]):[0-5]\d\b/g)||[];
    a.period=clocks.length>=2?clocks[0]+'–'+clocks[1]:'';
    a.source_method='html_table';
    if(aemetRecordUsable756(a,{html_fallback_used:true}))items.push(a);
  }
  if(items.length)return {items,method:'html_table',rows:rows.length,fallback_used:false,warnings};
  if(aemetLikelyNoWarnings(fullText))return {items,method:'html_no_warning_text',rows:rows.length,fallback_used:false,warnings};
  warnings.push('AEMET HTML sin avisos locales verificables; no se deducen avisos del texto general de la página.');
  return {items,method:'html_unparsed',rows:rows.length,fallback_used:true,warnings};
}

function xmlBlocks(xml,tag){const re=new RegExp(`<(?:\\w+:)?${tag}\\b[^>]*>[\\s\\S]*?<\\/(?:\\w+:)?${tag}>`,'gi');return [...String(xml||'').matchAll(re)].map(m=>m[0]);}
function xmlTag(xml,tag){const re=new RegExp(`<(?:\\w+:)?${tag}\\b[^>]*>([\\s\\S]*?)<\\/(?:\\w+:)?${tag}>`,'i');const m=String(xml||'').match(re);return m?xmlDecode(m[1]).trim():'';}
function parameterValue(info,needle){
  const n=norm(needle);
  for(const p of xmlBlocks(info,'parameter')){
    const vn=norm(xmlTag(p,'valueName'));
    const v=xmlTag(p,'value');
    if(vn.includes(n))return v;
  }
  return '';
}
function eventCodePhenomenon(info){
  for(const p of xmlBlocks(info,'eventCode')){
    const vn=norm(xmlTag(p,'valueName'));
    const v=xmlTag(p,'value');
    if(vn.includes('fenomeno')||vn.includes('aemet-meteoalerta')){
      const parts=String(v||'').split(';');
      return parts.length>1?parts.slice(1).join(';').trim():v;
    }
  }
  return '';
}
function areaCode(area){
  for(const g of xmlBlocks(area,'geocode')){
    const vn=norm(xmlTag(g,'valueName'));
    const v=xmlTag(g,'value').trim();
    if(/^61040[34]C$/.test(v)&&vn.includes('zona'))return v.slice(0,6);
    if(vn.includes('zona')||/^\d{6}$/.test(v))return v;
  }
  return '';
}
function madridDateParts(date){
  const d=date instanceof Date?date:new Date(date);
  if(Number.isNaN(d.getTime()))return null;
  const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Madrid',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(d);
  const o={};parts.forEach(p=>{o[p.type]=p.value;});
  return {y:Number(o.year),m:Number(o.month),d:Number(o.day)};
}
function dayIndexMadrid(dateStr){
  const p=madridDateParts(dateStr),n=madridDateParts(new Date());
  if(!p||!n)return 0;
  const a=Date.UTC(p.y,p.m-1,p.d),b=Date.UTC(n.y,n.m-1,n.d);
  return Math.round((a-b)/86400000);
}
function decodeAemetPayload(buffer,contentType='',contentEncoding=''){
  let buf=Buffer.from(buffer);
  const first2=buf.length>=2?`${buf[0].toString(16).padStart(2,'0')}${buf[1].toString(16).padStart(2,'0')}`:'';
  if(/gzip/i.test(contentEncoding)||/gzip/i.test(contentType)||first2==='1f8b'){
    try{buf=gunzipSync(buf);}catch(e){try{buf=unzipSync(buf);}catch{throw e;}}
  }
  const asText=buf.toString('utf8');
  if(/<alert\b|<cap:alert\b/i.test(asText))return [asText];
  const texts=[];let off=0;
  while(off+512<=buf.length){
    const name=buf.slice(off,off+100).toString('utf8').replace(/\0.*$/,'').trim();
    if(!name)break;
    const sizeText=buf.slice(off+124,off+136).toString('utf8').replace(/\0.*$/,'').trim();
    const size=parseInt(sizeText||'0',8);
    const start=off+512,end=start+size;
    if(size>0&&end<=buf.length){
      const txt=buf.slice(start,end).toString('utf8');
      if(/\.xml$/i.test(name)||/<alert\b|<cap:alert\b/i.test(txt))texts.push(txt);
    }
    off=start+Math.ceil(size/512)*512;
  }
  return texts.length?texts:[asText];
}
function parseAemetCAP(xml,source){
  const items=[];let capMessages=0, warningMessages=0, minorMessages=0;
  for(const alert of xmlBlocks(xml,'alert')){
    capMessages++;
    const sent=xmlTag(alert,'sent');
    const status=xmlTag(alert,'status');
    const msgType=xmlTag(alert,'msgType');
    const infos=xmlBlocks(alert,'info');
    const info=infos.find(x=>/^es/i.test(xmlTag(x,'language'))) || infos[0] || alert;
    const severity=xmlTag(info,'severity')||xmlTag(alert,'severity');
    const headline=xmlTag(info,'headline');
    const description=xmlTag(info,'description');
    const instruction=xmlTag(info,'instruction');
    const event=xmlTag(info,'event')||eventCodePhenomenon(info)||aemetPhenomenonFromText(headline+' '+description);
    let phenomenon=aemetPhenomenonFromText(event)||aemetPhenomenonFromText(headline+' '+description)||eventCodePhenomenon(info);
    const levelParam=parameterValue(info,'nivel');
    let color=aemetColorFromText(levelParam)||aemetColorFromText(event+' '+headline+' '+description);
    const param=parameterValue(info,'parametro');
    const prob=parameterValue(info,'probabilidad')||aemetProbabilityFromText(description+' '+headline);
    const value=(param&&String(param).split(';').slice(2).join(';').trim())||aemetValueFromText(description+' '+headline);
    const onset=xmlTag(info,'onset')||xmlTag(info,'effective')||sent;
    const expires=xmlTag(info,'expires');
    const day=dayIndexMadrid(onset||sent||new Date());
    if(day<0||day>2)continue;
    if(!phenomenon)phenomenon=aemetPhenomenonFromText(headline+' '+description);
    const areas=xmlBlocks(alert,'area');
    const isMinor=/minor/i.test(severity)||/sin aviso/i.test(event+' '+headline+' '+description);
    if(isMinor&&!color){minorMessages++;continue;}
    for(const area of areas){
      const code=areaCode(area);
      const areaDesc=xmlTag(area,'areaDesc');
      const zone=AEMET_ZONE_CODES[code]?.zone || aemetZoneFromText(areaDesc) || areaDesc;
      if(code&&!AEMET_COASTAL_ZONE_CODES.has(code))continue;
      if(!code&&!aemetWebZonesForZone(zone).length)continue;
      if(!phenomenon||!zone)continue;
      warningMessages++;
      const web_zones=AEMET_ZONE_CODES[code]?.web_zones || aemetWebZonesForZone(zone);
      items.push({day, phenomenon, color, zone, web_zones, value, probability:prob, period:onset&&expires?`${onset} - ${expires}`:'', onset, expires, comment:(description||headline||instruction||'').slice(0,260), source_url:source, source_method:'opendata_cap', cap_status:status, cap_msgType:msgType});
    }
  }
  return {items,capMessages,warningMessages,minorMessages};
}
async function fetchAemetOpenDataAlerts(){
  const key=String(process.env.AEMET_API_KEY||'').trim();
  const started=new Date().toISOString();
  if(!key)throw new Error('AEMET_API_KEY no configurada');
  const all=[];const diagnostics={areas:[],cap_messages:0,warning_messages:0,minor_messages:0};
  const budget={left:1};
  for(const area of AEMET_OPENDATA_AREAS){
    const apiUrl=`${AEMET_OPENDATA_ENDPOINT}/${encodeURIComponent(area)}?api_key=${encodeURIComponent(key)}`;
    const env=await getAemetJSON(apiUrl,budget);
    if(Number(env.estado||200)>=400||!env.datos)throw new Error(`AEMET OpenData sin datos para area ${area}: ${env.descripcion||env.estado||'respuesta inválida'}`);
    const bin=await getBinary(env.datos,budget);
    const texts=decodeAemetPayload(bin.buffer,bin.contentType,bin.contentEncoding);
    const initial=diagnostics.cap_messages;
    const areaDiag={area,files:texts.length,datos:env.datos};
    for(const txt of texts){
      const parsed=parseAemetCAP(txt,env.datos);
      all.push(...parsed.items);
      diagnostics.cap_messages+=parsed.capMessages;
      diagnostics.warning_messages+=parsed.warningMessages;
      diagnostics.minor_messages+=parsed.minorMessages;
    }
    if(diagnostics.cap_messages===initial)throw new Error('paquete sin mensajes CAP');
    diagnostics.areas.push(areaDiag);
  }
  return {started,items:dedupeAemet(all),diagnostics};
}
async function fetchAemetHTMLAlerts(){
  const items=[]; const errors=[]; const warnings=[]; const methods={};
  let okSources=0, fallbackUsed=0, tableRows=0;
  for(const url of AEMET_HTML_URLS){
    try{
      const html=await getText(url);
      okSources++;
      const parsed=parseAemetHTML(html,url);
      items.push(...parsed.items);
      methods[parsed.method]=(methods[parsed.method]||0)+1;
      tableRows+=parsed.rows||0;
      if(parsed.fallback_used)fallbackUsed++;
      warnings.push(...(parsed.warnings||[]).map(w=>`${w} (${url})`));
    }catch(e){
      errors.push(sanitizeErrorMessage(e.message));
    }
  }
  return {items:dedupeAemet(items),okSources,errors,warnings,methods,fallbackUsed,tableRows};
}
// CAP provincial de AEMET. Solo la primera entrada anuncia el estado completo.
const feed458='https://www.aemet.es/documentos_d/eltiempo/prediccion/avisos/rss/CAP_AFAP6104_ATOM.xml';
async function read458(url,limit){
  const r=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(12000),headers:{'cache-control':'no-cache'}});
  if(r.status!==200||!r.body||Number(r.headers.get('content-length'))>limit)throw Error('respuesta CAP inválida');
  const chunks=[];let total=0;
  for await(const part of r.body){
    total+=part.length;
    if(total>limit)throw Error('límite CAP');
    chunks.push(part);
  }
  return Buffer.concat(chunks);
}
function link458(xml,now){
  const entry=xmlBlocks(xml,'entry')[0]||'';
  const url=entry.match(/<link\s+href="([^"]+)"/)?.[1]||'';
  const stamp=url.match(/^https:\/\/www\.aemet\.es\/documentos_d\/eltiempo\/prediccion\/avisos\/cap\/Z_CAP_C_LEMM_(\d{14})_AFAP6104\.tar\.gz$/)?.[1];
  const updated=Date.parse(xmlTag(xml,'updated'));
  const last=xmlTag(entry,'summary').match(/a 23:59 (\d\d)-(\d\d)-(\d{4}) /);
  const day=madridDateParts(now),end=madridDateParts(Date.UTC(day.y,day.m-1,day.d+2,12));
  if(!stamp||!Number.isFinite(updated)||updated>now+300000||now-updated>72*3600000||
    new Date(updated).toISOString().replace(/\D/g,'').slice(0,14)!==stamp||
    !/Estado completo de avisos para Almería/i.test(xmlTag(entry,'title'))||
    !last||+last[1]!==end.d||+last[2]!==end.m||+last[3]!==end.y||
    !/<\/feed>\s*$/.test(xml))throw Error('estado provincial no verificable');
  return {url,updated};
}
function package458(gz,url,now){
  const b=gunzipSync(gz,{maxOutputLength:8*1024*1024});
  const all=[],zones=new Set();let files=0,pos=0;
  while(pos+512<=b.length&&b[pos]){
    const h=b.subarray(pos,pos+512),size=parseInt(h.toString('ascii',124,136),8);
    const sum=h.reduce((v,n,i)=>v+(i>=148&&i<156?32:n),0);
    if(sum!==parseInt(h.toString('ascii',148,156),8)||!Number.isSafeInteger(size)||size<=0||pos+512+size>b.length||++files>512)throw Error('tar incompleto');
    const xml=new TextDecoder('utf-8',{fatal:true}).decode(b.subarray(pos+512,pos+512+size));
    pos+=512+Math.ceil(size/512)*512;
    const alert=xmlBlocks(xml,'alert');
    if(alert.length!==1||!/^https?:\/\/www\.aemet\.es\/?$/.test(xmlTag(xml,'sender'))||xmlTag(xml,'status')!=='Actual'||xmlTag(xml,'scope')!=='Public'||!['Alert','Update'].includes(xmlTag(xml,'msgType')))throw Error('CAP no operativo');
    const info=xmlBlocks(xml,'info').find(x=>/^es/i.test(xmlTag(x,'language')));
    if(!info)throw Error('CAP sin idioma');
    const severity=xmlTag(info,'severity');
    const start=Date.parse(xmlTag(info,'onset')||xmlTag(info,'effective')),end=Date.parse(xmlTag(info,'expires'));
    const areas=xmlBlocks(info,'area').map(areaCode);
    if(!areas.length||areas.some(a=>!a)||!Number.isFinite(start)||!(end>start)||!['Minor','Moderate','Severe','Extreme'].includes(severity))throw Error('CAP incompleto');
    for(const area of areas)zones.add(area);
    if(severity==='Minor'||end<=now)continue;
    const codes=areas.filter(c=>AEMET_COASTAL_ZONE_CODES.has(c));
    if(!codes.length)continue;
    const parsed=parseAemetCAP(xml,url).items;
    for(const code of codes){
      const item=parsed.find(a=>a.zone===AEMET_ZONE_CODES[code].zone);
      if(!item||!aemetRecordUsable756(item,{})||item.color!==({Moderate:'amarillo',Severe:'naranja',Extreme:'rojo'})[severity])throw Error('CAP local no interpretado');
      all.push({...item,source_method:'atom_cap'});
    }
  }
  if(![...AEMET_COASTAL_ZONE_CODES].every(c=>zones.has(c))||!files||pos+1024>b.length||b.subarray(pos).some(Boolean))throw Error('tar truncado');
  return {files,items:dedupeAemet(all)};
}
async function atom458(){
  const now=Date.now();
  const {url,updated}=link458(new TextDecoder('utf-8',{fatal:true}).decode(await read458(feed458,1024*1024)),now);
  const {files,items}=package458(await read458(url,2*1024*1024),url,now);
  return {source:'AEMET Meteoalerta',method:'atom_cap',ok:true,items,fetched_at:new Date(now).toISOString(),
    atom:{province:'6104',updated:new Date(updated).toISOString(),cap_messages:files},
    checked_days:AEMET_DAYS.map(d=>d.label),checked_zones:Object.values(AEMET_ZONE_CODES).map(z=>z.zone),
    html_fallback_used:false,errors:[],warnings:['Estado completo CAP provincial de AEMET vía Atom.']};
}
async function fetchAemetAlerts(previousAemet=null){
  const started=new Date().toISOString();
  const errors=[]; const warnings=[];
  const prev=previousAemet?sanitizeAemetRecord(previousAemet):null;
  if(prev&&shouldReuseAemet(prev)){
    const age=aemetAgeMinutes(prev);
    const reused=sanitizeAemetRecord(prev,{cached:true,cacheAgeMinutes:age});
    if(!reused.warnings.some(w=>/cache/i.test(w)))reused.warnings.push(`AEMET reutilizado desde caché interna (${age} min) para evitar rate-limit.`);
    return reused;
  }
  const hasKey=!!String(process.env.AEMET_API_KEY||'').trim();
  if(hasKey){
    try{
      const api=await fetchAemetOpenDataAlerts();
      return {
        source:'AEMET Meteoalerta',
        fetched_at:api.started||started,
        ok:true,
        method:'opendata_cap',
        items:api.items.slice(0,50),
        checked_days:AEMET_DAYS.map(d=>d.label),
        checked_zones:Object.values(AEMET_ZONE_CODES).map(z=>z.zone),
        opendata:{enabled:true,areas:AEMET_OPENDATA_AREAS,cap_messages:api.diagnostics.cap_messages,warning_messages:api.diagnostics.warning_messages,minor_messages:api.diagnostics.minor_messages,files:api.diagnostics.areas.reduce((a,b)=>a+(b.files||0),0)},
        html_fallback_used:false,
        errors:[],
        warnings:[]
      };
    }catch(e){
      errors.push('OpenData: '+sanitizeErrorMessage(e.message+(e&&e.cause&&e.cause.message?' — causa: '+e.cause.message:''))); // datos v91.9: undici esconde el motivo real en e.cause
      warnings.push('Fallo de AEMET OpenData.');
    }
  }else{
    warnings.push('AEMET_API_KEY no configurada; se usa fallback HTML.');
  }
  try{
    const atom=await atom458();
    atom.warnings.push(...errors);
    return atom;
  }catch{errors.push('Atom: estado provincial no verificable');}
  const html=await fetchAemetHTMLAlerts();
  warnings.push(...html.warnings.map(sanitizeErrorMessage));
  if(html.okSources>0 && html.items.length===0 && html.tableRows===0){
    warnings.push('AEMET HTML leído pero sin avisos estructurados; no se considera una fuente fiable si OpenData falla.');
  }
  const prevGood=prev && ['opendata_cap','atom_cap'].includes(prev.method) && Array.isArray(prev.items) ? prev : null;
  const items=(html.items&&html.items.length)?html.items.slice(0,30):(prevGood?prevGood.items.slice(0,50):[]);
  const result={
    source:'AEMET Meteoalerta',
    fetched_at:started,
    // Si OpenData falla, la salud es false aunque haya fallback o datos antiguos.
    ok:false,
    method:'html_fallback',
    items,
    checked_days:AEMET_DAYS.map(d=>d.label),
    checked_zones:Object.values(AEMET_ZONE_CODES).map(z=>z.zone),
    opendata:{enabled:hasKey,areas:AEMET_OPENDATA_AREAS},
    html:{ok_sources:html.okSources,methods:html.methods,fallback_used:html.fallbackUsed,table_rows:html.tableRows},
    html_fallback_used:true,
    errors:[...errors,...html.errors].map(sanitizeErrorMessage).slice(0,8),
    warnings:warnings.map(sanitizeErrorMessage).slice(0,12)
  };
  if(prevGood && !(html.items&&html.items.length)){
    result.stale_items_used=true;
    result.stale_from=prevGood.fetched_at||'';
    result.warnings.unshift('Se conservan los últimos avisos oficiales válidos porque AEMET OpenData ha fallado ahora.');
  }
  return sanitizeAemetRecord(result);
}

// ===== datos v91.12: ARCHIVO HISTÓRICO DE BANDERAS OFICIALES (verdad de campo para calibrar el baremo) =====
// Cada ejecución, DURANTE horario de socorrismo (10-21 Madrid) y solo en playas con bandera OFICIAL,
// añade una línea JSONL casando la bandera real con el tiempo de ESE momento (hora actual de la serie
// horaria, con la dirección CRUDA del viento). Fichero mensual para acotar tamaño y el peso en git.
// NO toca datos_playas.json. Fallo = no crítico (nunca tumba el build). Uso: analizar
// «(viento,racha,dir,oleaje,exp) -> bandera que pusieron» y sustituir umbrales inventados por umbrales
// medidos (empezando por el ajuste PROVISIONAL del viento flojo, web v91.106).
function madridParts(){
  const p=new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/Madrid',year:'numeric',month:'2-digit',hour:'2-digit',hour12:false}).formatToParts(new Date());
  const g=t=>{const f=p.find(x=>x.type===t);return f?f.value:null;};
  return {year:g('year'),month:g('month'),hour:Number(g('hour'))};
}
function currentHourWeather(bd){
  const H=bd&&bd.hourly; if(!H||!Array.isArray(H.time)||!H.time.length) return {};
  const {hour}=madridParts();
  let best=-1,bestd=99;
  for(let i=0;i<H.time.length;i++){const t=H.time[i]; if(t>=24)break; const d=Math.abs((t%24)-hour); if(d<bestd){bestd=d;best=i;}}
  if(best<0)best=0; const i=best; const g=(a)=>a&&a[i]!=null?a[i]:null;
  return {windK:g(H.wind),gustK:g(H.gust),windDir:g(H.wdir),waveH:g(H.wave),waveDir:g(H.waveDir),temp:g(H.temp),code:g(H.code)};
}
async function appendFlagHistory(beaches,catalog){
  try{
    const {year,month,hour}=madridParts();
    if(hour<10||hour>=21){ console.log('· Histórico de banderas: fuera de 10-21, no se registra'); return; }
    /* datos v91.13b: ya NO se graba exp. Es un atributo MUTABLE (se corrigio en 15/40 el 15 jul) y no se denormaliza dentro de un log de solo-anadir: el registro lleva id, asi que exp se DERIVA al analizar uniendo con playas_catalogo.json. Asi este bug no puede repetirse. */
    const ts=new Date().toISOString(); const lines=[];
    for(const [id,bd] of Object.entries(beaches)){
      if(!bd||!bd.oflag||!bd.ofiAt) continue; // Compatibilidad: requiere tiempo de fuente.
      if(!flagIsCurrent(bd,Date.parse(ts)))continue; // v91.386: ni partes caducados ni servicio finalizado al histórico nuevo.
      const w=currentHourWeather(bd);
      lines.push(JSON.stringify({ts,id:Number(id),oflag:bd.oflag,oflagSource:bd.oflagSource||null,flag_schema_version:2,oflagSourceAt:bd.oflagSourceAt||null,oflagSourceDay:bd.oflagSourceDay||null,oflagCheckedAt:bd.oflagCheckedAt||null,abierta:(bd.abierta==null?null:bd.abierta),windK:(w.windK==null?null:w.windK),gustK:(w.gustK==null?null:w.gustK),windDir:(w.windDir==null?null:w.windDir),waveH:(w.waveH==null?null:w.waveH),waveDir:(w.waveDir==null?null:w.waveDir),temp:(w.temp==null?null:w.temp),code:(w.code==null?null:w.code)}));
    }
    if(!lines.length){ console.log('· Histórico de banderas: sin banderas oficiales que registrar'); return; }
    const fname='banderas_historico_'+year+'-'+month+'.jsonl';
    await appendFile(new URL('./'+fname,import.meta.url), lines.join('\n')+'\n');
    console.log('· Histórico de banderas: +'+lines.length+' registros en '+fname);
  }catch(e){ console.log('· Histórico de banderas: fallo no crítico ('+String(e&&e.message||e).slice(0,90)+')'); }
}
// ===== fin archivo histórico de banderas =====
// La procedencia se conserva en cada fecha. Los partes sin fecha o sin sello
// de la media original no se pueden reutilizar. Nunca renovar el sello al heredar.
function carryWater455(row,prev,now=Date.now()){
  if(!Number.isFinite(now)||!Array.isArray(row?.days)||!Array.isArray(prev?.days))return;
  if(JSON.stringify(row.forecastReference??null)!==JSON.stringify(prev.forecastReference??null))return;
  for(const key of ['requested_lat','requested_lng']){
    const v=row.windSource?.[key];
    if(!Number.isFinite(v)||v!==prev.windSource?.[key])return;
  }
  for(const key of ['grid_lat','grid_lng']){
    const v=row.water?.[key];
    if(v!=null&&v!==prev.water?.[key])return;
  }
  let carried=false;
  for(const day of row.days){
    if(!day||day.agua!=null||!Number.isFinite(marineTimeMs382(day.date+'T12:00')))continue;
    const matches=prev.days.filter(x=>x?.date===day.date);
    if(matches.length!==1)continue;
    const old=matches[0];
    if(!['daily','carried'].includes(old.aguaSource)||!Number.isFinite(old.agua))continue;
    const ms=Date.parse(old.aguaAt);
    if(!Number.isFinite(ms)||new Date(ms).toISOString()!==old.aguaAt||ms>now||ms<now-864e5)continue;
    day.agua=old.agua;day.aguaSource='carried';day.aguaAt=old.aguaAt;carried=true;
  }
  if(carried&&row.water?.status!=='current'){
    const pw=prev.water||{};
    row.water={kind:'model',source:pw.source||'Météo-France SST via Open-Meteo Marine',
      status:'carried',current:null,time:null,grid_lat:pw.grid_lat??null,grid_lng:pw.grid_lng??null,
      resolution_km:8,native_hours:6,update_hours:24,change_72h:null,change_7d:null,rapid:false,recent:false};
  }
}
async function readPrevBeaches(){ try{ const prev=JSON.parse(await readFile(new URL('./datos_playas.json',import.meta.url),'utf8')); return prev&&prev.beaches?prev.beaches:{}; }catch(e){ return {}; } } // datos v91.14-B
async function main(){
  const catalog=JSON.parse(await readFile(new URL('./playas_catalogo.json',import.meta.url),'utf8'));
  if(!Array.isArray(catalog)||!catalog.length)throw new Error('playas_catalogo.json vacío');
  console.log('Generando datos para',catalog.length,'playas…');

  const prevBeaches=await readPrevBeaches(); // datos v91.14-B: para arrastrar el último agua conocido
  if(__ANCHOR_ON){ try{ __ANCHOR_BIAS=await fetchAnchorBias(); if(__ANCHOR_BIAS) console.log('· ancla viento: obs '+__ANCHOR_BIAS.obs.wind+'/'+__ANCHOR_BIAS.obs.gust+' vs OM '+__ANCHOR_BIAS.om.wind+'/'+__ANCHOR_BIAS.om.gust+' -> nudge +'+__ANCHOR_BIAS.biasWind+'/'+__ANCHOR_BIAS.biasGust+' km/h (hoy, proximas '+ANCHOR_CFG.HOURS+'h)'); else console.log('· ancla viento: sin observacion, feed sin cambios'); }catch(e){ if(e.status===429){limited437=true;check437();} console.warn('· ancla viento no critica: '+e.message); } }
  const beaches={},air={};
  await mapLimit(catalog,CONCURRENCY,async b=>{
    // No dejar una lectura de aire pendiente al fallar la previsión.
    const pair=await Promise.allSettled([scenariosAt(b.lat,b.lng),airAt(b.lat,b.lng)]);
    check437();
    const failed=pair.find(x=>x.status==='rejected');
    if(failed)throw failed.reason;
    const [sc,aq]=pair.map(x=>x.value);
    {const _id=String(b.id);beaches[b.id]=mergeOfficialFlag(sc,__OFI__[_id],__MUNI_OFI__.map(src=>src[_id]),b);} // v91.386: identidad y vigencia antes de prioridad municipal.
    if(b.forecastReference)beaches[b.id].forecastReference={...b.forecastReference};
    carryWater455(beaches[b.id],prevBeaches[b.id]);
    air[b.id]=aq;
    process.stdout.write('.');
  });
  process.stdout.write('\n');

  await appendFlagHistory(beaches,catalog); // datos v91.12: registrar (bandera oficial, tiempo real) para calibrar

  console.log('Generando resumen provincial…');
  // Resumen de portada: agregación real de las playas de la costa.
  // La máxima/minima de "Hoy en la costa de Almería" sale de las playas, no de un punto fijo.
  const province=aggregateProvinceFromBeaches(beaches);

  console.log('Consultando avisos oficiales AEMET…');
  const previousAemet=await readPreviousAemet();
  const aemet_alerts=await fetchAemetAlerts(previousAemet).catch(e=>sanitizeAemetRecord({source:'AEMET Meteoalerta',fetched_at:new Date().toISOString(),ok:false,items:[],errors:[sanitizeErrorMessage(e.message)]}));

  for(const [records,meta] of [[__OFI__,__OFI_META__],[__EJIDO__,__EJIDO_RES__.meta],[__ROQUETAS__,__ROQUETAS_RES__.meta],[__VERA__,__VERA_RES__.meta]])Object.assign(meta,flagMetrics(records));
  if(guardAir446(catalog,air))console.warn('446: calidad del aire no disponible, cinco indicadores a cero en todo el catálogo');
  const out={
    generated_at:new Date().toISOString(),
    source:'Open-Meteo (forecast + marine + air-quality) + AEMET Meteoalerta',
    province,
    aemet_alerts,
    official:__OFI_META__, // compatibilidad: metadatos principales de la Junta
    official_flag_summary:flagMetrics(beaches), // Cuenta fichas finales, sin duplicar fuentes.
    official_sources:{junta:__OFI_META__,el_ejido:__EJIDO_RES__.meta,roquetas:__ROQUETAS_RES__.meta,vera:__VERA_RES__.meta,carboneras_cuevas:__ALTAS_MUNI__.meta},
    beaches,
    air
  };
  /* v91.283: NO EMPEORAR. mapLimit se traga el fallo de cada playa y sigue, asi que si la
     API corta a mitad de tanda el fichero se escribia igual, con menos playas, y el
     workflow lo subia sin que saltara nada. Aqui se compara con el fichero anterior,
     contando solo las playas que siguen en el catalogo: si esta tanda trae menos, no se
     escribe y se sale con error. Se pierde una de las 48 actualizaciones diarias y sigue
     en pie la anterior, que siempre es mejor que publicar el feed a medias. Una playa que
     nunca ha funcionado no bloquea nada, porque tampoco esta en el fichero anterior. */
  {
    const _ids=new Set(catalog.map(b=>String(b.id)));
    const _falta=catalog.filter(b=>!beaches[b.id]).map(b=>b.nombre||b.id);
    const _antes=Object.keys(prevBeaches||{}).filter(k=>_ids.has(String(k))).length;
    const _ahora=Object.keys(beaches).filter(k=>_ids.has(String(k))).length;
    if(_falta.length)console.error('  ! sin datos ('+_falta.length+'): '+_falta.join(', '));
    if(_ahora===0)throw new Error('tanda vacia: 0 playas con datos, no se escribe nada');
    if(_antes&&_ahora<_antes)throw new Error('tanda incompleta: '+_ahora+' playas frente a '+_antes+' del fichero anterior. No se escribe: se conserva el anterior.');
  }
  await writeFile(new URL('./datos_playas.json',import.meta.url),JSON.stringify(out));
  const okBeaches=Object.keys(beaches).length;
  const okAir=Object.values(air).filter(a=>!a.error).length;
  const _verifiedSources=[__OFI_META__,__EJIDO_RES__.meta,__ROQUETAS_RES__.meta,__VERA_RES__.meta];
  const _publishedFlags=_verifiedSources.reduce((n,m)=>n+Number(m&&m.count_flags||0),0),_verifiedFlags=_verifiedSources.reduce((n,m)=>n+Number(m&&m.count_flags_verified||0),0);
  console.log(`OK · ${okBeaches} playas con clima/mar · ${okAir} con calidad del aire · resumen costa ${province?'sí':'no'} · avisos AEMET ${aemet_alerts.items.length} · banderas: ${_publishedFlags} colores publicados, ${_verifiedFlags} oficiales verificadas`);
}

main().catch(e=>{console.error('ERROR:',e);process.exit(1)});
