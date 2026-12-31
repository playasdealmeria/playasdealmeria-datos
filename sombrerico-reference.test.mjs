import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
const catalog=JSON.parse(fs.readFileSync(new URL('./playas_catalogo.json',import.meta.url)))
const b=catalog.find(x=>x.id===35),s=fs.readFileSync(new URL('./build-data.mjs',import.meta.url),'utf8')
function range(a,z){
 const i=s.indexOf(a),j=s.indexOf(z,i)
 assert(i>=0&&j>i,a)
 return s.slice(i,j)
}
const run=new Function('b','beaches','prevBeaches',[
 range('function marineTimeMs382(','function marineWaterTrend382('),
 range('function carryWater455(','async function readPrevBeaches'),
 range('    if(b.forecastReference)beaches[b.id].forecastReference=', 'air[b.id]=aq;')
].join('\n'))
const stamp=new Date(Date.now()-60000).toISOString()
const source={requested_lat:b.lat,requested_lng:b.lng}
function fixture(change){
 const fresh={35:{windSource:{...source},days:[{date:'2026-09-27',agua:null}]}}
 const old={35:{windSource:{...source},forecastReference:{...b.forecastReference},days:[{date:'2026-09-27',agua:24,aguaSource:'daily',aguaAt:stamp}],water:{time:'2026-09-27T00:00'}}}
 change(old[35])
 run(b,fresh,old)
 assert.deepEqual(fresh[35].forecastReference,b.forecastReference)
 return fresh[35]
}
test('Sombrerico · no cruzar otra referencia, fecha ni dato sin vigencia',()=>{
 for(const change of [r=>delete r.forecastReference,r=>delete r.days[0].date,r=>r.days[0].date='2026-09-26',r=>delete r.days[0].aguaAt,r=>r.windSource.requested_lat+=1,r=>r.days[0].aguaAt=new Date(Date.now()-86401000).toISOString()]){
  assert.equal(fixture(change).days[0].agua,null)
 }
})
test('Sombrerico · media fechada de la misma referencia conserva el sello original',()=>{
 const row=fixture(()=>{})
 assert.equal(row.days[0].agua,24)
 assert.equal(row.days[0].aguaSource,'carried')
 assert.equal(row.days[0].aguaAt,stamp)
 assert.equal(row.water.status,'carried')
 assert.equal(row.water.current,null)
 assert.equal(row.water.time,null)
})

test('455: media heredada por fecha junto a una lectura actual, sin renovar antigüedad',()=>{
 const now=Date.parse('2026-12-30T09:00:00Z'),at='2026-12-30T03:00:00.000Z';
 const point={requested_lat:36.8,requested_lng:-2.3},grid={grid_lat:36.8,grid_lng:-2.3};
 const row={windSource:point,water:{...grid,status:'current',current:18,time:'2026-12-30T10:00',change_72h:2.5},days:[{date:'2026-12-30',agua:18,aguaSource:'daily'},{date:'2026-12-31',agua:null}]};
 const prev={windSource:point,water:grid,days:[{date:'2026-12-31',agua:16,aguaSource:'daily',aguaAt:at}]};
 const carry=new Function(range('function marineTimeMs382(','function marineWaterTrend382(')+range('function carryWater455(','async function readPrevBeaches')+';return carryWater455')();
 for(const alter of [r=>delete r.days[0].aguaAt,r=>r.days.push({...r.days[0]}),r=>r.water.grid_lng+=1,r=>r.days[0].aguaAt='2026-12-30T10:00:00.000Z',r=>r.days[0].aguaSource='current']){
   const x=structuredClone(prev);alter(x);carry(row,x,now);assert.equal(row.days[1].agua,null);
 }
 carry(row,prev,now);
 assert.equal(row.water.status,'current');
 assert.equal(row.days[0].agua,18);
 assert.deepEqual(row.days[1],{date:'2026-12-31',agua:16,aguaSource:'carried',aguaAt:at});
 const next=structuredClone(row);next.days[1]={date:'2026-12-31',agua:null};
 carry(next,row,Date.parse(at)+86400001);
 assert.equal(next.days[1].agua,null);
 carry(next,row,now+3600000);
 assert.equal(next.days[1].aguaAt,at);
});
