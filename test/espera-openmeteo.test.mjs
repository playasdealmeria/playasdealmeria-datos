import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {deadline, remaining} from '../espera-openmeteo.mjs';
import {protect447} from '../limite-v447.mjs';

test('Retry-After se interpreta en segundos o fecha; ausencia usa 30 minutos', () => {
  const now = Date.parse('2026-12-30T20:06:26Z');
  assert.equal(deadline({'retry-after':'14026'}, now), now + 14026000);
  assert.equal(deadline({'retry-after':'Thu, 31 Dec 2026 00:00:12 GMT'}, now), Date.parse('2026-12-31T00:00:12Z'));
  for (const x of [undefined, 'no', '-1', '1e3']) assert.equal(deadline({'retry-after':x}, now), now + 1800000);
});

test('429 simulado conserva el feed, persiste y bloquea otros trabajos hasta vencer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pda-429-'));
  const file = join(dir, 'cache', 'state.json'), flag = join(dir, 'new'), feed = join(dir, 'datos_playas.json');
  const old = {state:process.env.PDA_429_STATE, flag:process.env.PDA_429_NEW};
  try {
    writeFileSync(feed, '{"generated_at":"2026-12-30T19:36:04Z","beaches":{"1":{}}}');
    const before = readFileSync(feed, 'utf8');
    process.env.PDA_429_STATE=file; process.env.PDA_429_NEW=flag;
    const url='https://api.open-meteo.com/v1/forecast';
    const base={fetch:(transport, u, ...args)=>transport(u, ...args)};
    const m=protect447(base,new Map([[url,'forecast']]),{file:null,write:()=>{}});
    let calls=0;
    await m.fetch(async()=>{calls++;return new Response('{"error":true}',{status:429,headers:{'retry-after':'14026'}})},url);
    assert.equal(calls,1);
    assert.equal(readFileSync(flag,'utf8'),'429');
    const state=JSON.parse(readFileSync(file,'utf8'));
    assert.equal(remaining(file,state.until-1),1);
    assert.equal(remaining(file,state.until),0);
    assert.equal(readFileSync(feed,'utf8'),before);
    const child=spawnSync(process.execPath,['espera-openmeteo.mjs'],{env:{...process.env,PDA_429_STATE:file},encoding:'utf8'});
    assert.equal(child.status,1);
    assert.match(child.stderr,/conserva la última entrega/);
    assert.equal(readFileSync(feed,'utf8'),before);
  } finally {
    for (const [k,v] of [['PDA_429_STATE',old.state],['PDA_429_NEW',old.flag]]) v===undefined ? delete process.env[k] : process.env[k]=v;
    rmSync(dir,{recursive:true,force:true});
  }
});

test('estado inexistente permite recuperación; estado corrupto falla cerrado', () => {
  const dir=mkdtempSync(join(tmpdir(),'pda-429-')), file=join(dir,'state');
  try {
    assert.equal(remaining(file),0);
    writeFileSync(file,'{invalid');
    assert.throws(()=>remaining(file),/ilegible/);
    writeFileSync(file,JSON.stringify({version:1,until:'tomorrow'}));
    assert.throws(()=>remaining(file),/inválido/);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
