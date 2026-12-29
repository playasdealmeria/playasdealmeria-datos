import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {verify451} from '../proteger-archivo-v451.mjs';
const m=(...rows)=>new Map(rows.map(s=>s.split('=')));
test('451: respaldo no vacío y exacto por nombre y huella',()=>{
 const wanted=m('a=1','b=2');
 verify451(wanted,m('b=2','a=1'));
 for(const got of [m(),m('a=1'),m('a=1','c=2'),m('a=1','b=9'),m('a=1','b=2','c=3')])
   assert.throws(()=>verify451(wanted,got),/451:/);
 assert.throws(()=>verify451(m(),m()),/451:/);
});
test('451: el índice final admite altas pero conserva ambos orígenes',()=>{
 const expected=m('pendiente=1','sucesor=2');
 verify451(expected,m('pendiente=1','sucesor=2','nueva=3'),false);
 for(const got of [m('pendiente=1','nueva=3'),m('sucesor=2'),m('pendiente=1','sucesor=9')])
   assert.throws(()=>verify451(expected,got,false),/451:/);
});
test('451: comprobar antes de sustituir y antes de ambos cierres del reintento',()=>{
 const s=readFileSync(new URL('../.github/workflows/update-data.yml',import.meta.url),'utf8');
 const lines=s.slice(s.indexOf('      - name: Commit y push')).split('\n').map(l=>l.trim());
 let i=-1;
 for(const prefix of ['git diff --cached --quiet --no-renames --diff-filter=D','ARCHIVE_LOCAL=','node archivo-previsiones.mjs copy archivo_previsiones_v1','node "$ARCHIVE_GUARD" backup','if ! git push','git fetch origin main','ARCHIVE_TIP=','node "$ARCHIVE_GUARD" before','git reset --hard origin/main','node "$ARCHIVE_GUARD" ready','node archivo-previsiones.mjs copy "$ARCHIVE_BACKUP"','node "$ARCHIVE_GUARD" restored','node build-data.mjs','git add archivo_previsiones_v1','node "$ARCHIVE_GUARD" final','if git diff --cached --quiet','git push origin main']){
   i=lines.findIndex((line,j)=>j>i&&line.includes(prefix));
   assert.notEqual(i,-1,prefix);
 }
});
