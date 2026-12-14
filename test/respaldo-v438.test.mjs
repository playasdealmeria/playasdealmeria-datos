import test from 'node:test';
import assert from 'node:assert/strict';
import {covered} from '../respaldo-v438.mjs';
const catalog=[{id:1}],at=Date.parse('2026-12-14T23:35:00Z');
const data={generated_at:new Date(at).toISOString(),beaches:{1:{days:[{key:'hoy',temp:0}],hourly:{time:Array(24).fill(0),temp:Array(24).fill(0)}}}};
test('438: solo la ventana vigente, incluso al pasar medianoche',()=>{
 assert(covered(data,catalog,at+1799999));
 for(const t of [at-1,at+1800000])assert(!covered(data,catalog,t));
 assert(!covered({...data,generated_at:'inválida'},catalog,at));
});
test('438: faltan playas o previsión, se mantiene respaldo',()=>{
 assert(!covered(data,[...catalog,{id:2}],at));
 assert(!covered(data,[{id:2}],at));
 assert(!covered({...data,beaches:{1:{}}},catalog,at));
 assert(!covered(null,catalog,at));
});
