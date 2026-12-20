import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const code=readFileSync(new URL('../build-data.mjs',import.meta.url),'utf8');
const start=code.indexOf('function guardAir446('),end=code.indexOf('async function airAt(',start);
assert(start>=0&&end>start);
const guardAir446=Function(code.slice(start,end)+';return guardAir446')();
const catalog=Array.from({length:58},(_,i)=>({id:i+1}));
function zero(){return Object.fromEntries(catalog.map(({id})=>[id,{eaqi:0,pm25:0,pm10:0,ozone:0,no2:0}]))}
test('446: lote completo anómalo conserva claves y señal de error antes de escribir',()=>{
  const call=code.indexOf('if(guardAir446(catalog,air))');
  assert(call>code.indexOf('air[b.id]=aq;')&&call<code.indexOf('    air\n  };',call));
  const air=zero(),ids=Object.keys(air);
  assert.equal(guardAir446(catalog,air),true);
  assert.deepEqual(Object.keys(air),ids);
  for(const row of Object.values(air))assert.deepEqual(row,{error:true});
  assert.equal(guardAir446(catalog,air),false);
});
test('446: respeta ceros individuales, ausencias, errores y datos parciales sin mutar filas',()=>{
  for(const k of Object.keys(zero()[1]))for(const value of [0.01,null,undefined,'0',false]){
    const air=zero();air[58][k]=value;
    const old=structuredClone(air);
    assert.equal(guardAir446(catalog,air),false);
    assert.deepEqual(air,old);
  }
  for(const edit of [a=>delete a[1],a=>a[1].error=true,a=>a[1]=null,a=>a[59]=a[1],
    a=>{a[59]=a[1];delete a[1]}]){
    const air=zero();edit(air);const old=structuredClone(air);
    assert.equal(guardAir446(catalog,air),false);
    assert.deepEqual(air,old);
  }
  assert.equal(guardAir446(catalog.slice(1),zero()),false);
  assert.equal(guardAir446([...catalog,catalog[0]],zero()),false);
});
