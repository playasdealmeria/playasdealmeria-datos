// Las referencias de árbol quedan fijadas en el shell del trabajo, fuera del checkout.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const archive='archivo_previsiones_v1';
const capture=/^\d{4}-\d{2}\/[0-9a-f]{64}\.json\.gz$/;
function require451(ok,reason){if(!ok)throw Error('451: '+reason);}
function git(...args){
  return execFileSync('git',['--no-lazy-fetch',...args],{encoding:'utf8',maxBuffer:32*1024*1024});
}
function tree(id){
  require451(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id),'árbol inválido');
  const files=new Map();
  for(const entry of git('ls-tree','-rz','--full-tree',id,'--',archive).split('\0')){
    if(!entry)continue;
    const match=/^100644 blob ([0-9a-f]+)\tarchivo_previsiones_v1\/(.+)$/.exec(entry);
    require451(match && match[1].length===id.length && capture.test(match[2]) && !files.has(match[2]),'entrada Git inválida');
    files.set(match[2],match[1]);
  }
  require451(files.size,'archivo Git vacío o ausente');
  return files;
}
function disk(root,algorithm){
  const files=new Map();
  require451(fs.lstatSync(root,{throwIfNoEntry:false})?.isDirectory(),'directorio ausente o enlazado');
  for(const m of fs.readdirSync(root,{withFileTypes:true})){
    require451(m.isDirectory() && /^\d{4}-\d{2}$/.test(m.name),'mes inesperado');
    for(const f of fs.readdirSync(path.join(root,m.name),{withFileTypes:true})){
      const name=m.name+'/'+f.name;
      require451(f.isFile() && capture.test(name),'captura inválida o enlazada');
      const data=fs.readFileSync(path.join(root,name));
      const hash=createHash(algorithm).update('blob '+data.length+'\0').update(data).digest('hex');
      files.set(name,hash);
    }
  }
  return files;
}
export function verify451(expected,actual,exact=true){
  require451(expected.size,'inventario vacío');
  if(exact)require451(expected.size===actual.size,'cantidad de capturas distinta');
  for(const [name,hash] of expected)require451(hash===actual.get(name),'captura ausente o modificada '+name);
}
function main(mode,local,backup,tip,index,...extra){
  const n={backup:3,before:4,ready:4,restored:4,final:5}[mode];
  require451(n && arguments.length===n,'argumentos inválidos');
  const raw=root=>disk(root,local.length===40?'sha1':'sha256');
  const pending=tree(local);
  if(mode==='backup'||mode==='before'||mode==='ready')verify451(pending,raw(backup));
  if(mode==='backup')return;
  const successor=tree(tip);
  if(mode==='before'){
    // Evitar regenerar con programas cambiados por otro despliegue.
    git('diff','--quiet',local,tip,'--','*.mjs','package*.json','.github/workflows/update-data.yml');
    return;
  }
  if(mode==='ready'){
    require451(git('rev-parse','HEAD^{tree}').trim()===tip,'sucesor distinto');
    verify451(successor,raw(archive));
    return;
  }
  // En nombres comunes prevalecen los bytes del sucesor. El copiador verifica el JSON descomprimido.
  const union=new Map([...pending,...successor]);
  if(mode==='restored')verify451(union,raw(archive));
  if(mode==='final')verify451(union,tree(index),false);
}
if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try{main(...process.argv.slice(2));}
  catch(e){console.error('No se puede confirmar la integridad del archivo.',e.message);process.exitCode=1;}
}
