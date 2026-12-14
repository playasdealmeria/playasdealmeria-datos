import fs from 'node:fs';
import {pathToFileURL} from 'node:url';
// Ventanas UTC de 30 minutos, con inicio a :05 y :35.
const slot=t=>Math.floor((t-300000)/1800000);
export function covered(feed,catalog,now){
  const at=Date.parse(feed?.generated_at);
  if(!Number.isFinite(at)||new Date(at).toISOString()!==feed.generated_at||at>now||slot(at)!==slot(now))return false;
  if(!Array.isArray(catalog)||!catalog.length||!feed.beaches||Array.isArray(feed.beaches))return false;
  const ids=new Set(catalog.map(b=>String(b?.id)));
  if(ids.size!==catalog.length||Object.keys(feed.beaches).length!==ids.size)return false;
  return [...ids].every(id=>{
    const b=feed.beaches[id],h=b?.hourly;
    return /^\d+$/.test(id)&&Array.isArray(b?.days)&&b.days[0]?.key==='hoy'&&
      Number.isFinite(b.days[0].temp)&&Array.isArray(h?.time)&&h.time.length>=24&&
      Array.isArray(h.temp)&&h.time.length===h.temp.length&&h.temp.some(Number.isFinite);
  });
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  let skip=false;
  if(process.env.GITHUB_EVENT_NAME==='schedule'){
    const read=p=>JSON.parse(fs.readFileSync(p,'utf8'));
    try{skip=covered(read('datos_playas.json'),read('playas_catalogo.json'),Date.now())}
    catch{console.log('Entrega no verificable, se mantiene la recogida de respaldo.')}
  }
  fs.appendFileSync(process.env.GITHUB_OUTPUT,'cubierto='+(skip?'si':'no')+'\n');
  if(skip)console.log('Turno ya cubierto. Se omite el respaldo sin enviar un aviso de éxito.');
}
