import {test} from 'node:test'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
import assert from 'node:assert/strict'
const raw=readFileSync(new URL('../build-data.mjs',import.meta.url),'utf8')
const start=raw.indexOf('async function airAt('),end=raw.indexOf('async function mapLimit(',start)
assert(start>0&&end>start)
function api(current){
 const calls=[]
 const air=runInNewContext(raw.slice(start,end)+'\nairAt',{getJSON:async url=>{calls.push(url);return {current}}})
 return {calls,air}
}
test('456 · Un único origen, mismo conjunto de variables y validez UTC',async()=>{
 const {calls,air}=api({european_aqi:0,pm2_5:4,time:Date.parse('2026-10-25T01:00Z')/1000})
 const from=Date.now(),a=await air(36.8,-2.5),to=Date.now()
 assert.equal(calls.length,1)
 const url=new URL(calls[0])
 assert.equal(url.searchParams.get('timeformat'),'unixtime')
 assert.equal(url.searchParams.get('current'),'european_aqi,pm10,pm2_5,ozone,nitrogen_dioxide')
 assert.equal(a.valid_at,'2026-10-25T01:00:00.000Z')
 assert(Date.parse(a.captured_at)>=from&&Date.parse(a.captured_at)<=to)
 assert.equal(a.eaqi,0)
 assert.equal(a.source,'CAMS via Open-Meteo')
 assert.equal(a.kind,'model')
})
test('456 · Ausencia de índice, marca inválida y error del proveedor',async()=>{
 const a=await api({european_aqi:-1,pm10:7,time:'2026-10-25T02:00'}).air(36.8,-2.5)
 assert.equal(a.eaqi,null)
 assert.equal(a.valid_at,null)
 assert.equal(a.pm10,7)
 assert.equal((await api({}).air(36.8,-2.5)).error,true)
})
