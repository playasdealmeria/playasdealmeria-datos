import {mkdirSync, readFileSync, writeFileSync, renameSync} from 'node:fs';
import {dirname} from 'node:path';
import {pathToFileURL} from 'node:url';

// Persist only the deadline, never a URL, response body, IP or credentials.
export function deadline(headers, now = Date.now()) {
  let value;
  try { value = headers?.get ? headers.get('retry-after') : headers?.['retry-after']; } catch {}
  if (typeof value === 'string') {
    if (/^(0|[1-9]\d{0,7})$/.test(value)) return now + Number(value) * 1000;
    const date = Date.parse(value);
    if (/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun),/.test(value) && Number.isFinite(date) && date > now) return date;
  }
  // Unknown Retry-After: conservative half-hour backoff, not a claim about the provider.
  return now + 30 * 60 * 1000;
}
export function saveDeadline(file, until) {
  if (!file) return;
  mkdirSync(dirname(file), {recursive:true});
  const tmp = file + '.' + process.pid + '.tmp';
  writeFileSync(tmp, JSON.stringify({version:1, until}), {mode:0o600});
  renameSync(tmp, file);
}
export function remaining(file, now = Date.now()) {
  let state;
  try { state = JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return 0; throw Error('Estado 429 ilegible'); }
  if (state?.version !== 1 || !Number.isSafeInteger(state.until) || state.until < 0)
    throw Error('Estado 429 inválido');
  return Math.max(0, state.until - now);
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const ms = remaining(process.env.PDA_429_STATE);
    if (ms > 0) {
      console.error(`::error::Open-Meteo sigue en espera hasta ${new Date(Date.now()+ms).toISOString()}; se conserva la última entrega válida.`);
      process.exitCode = 1;
    } else console.log('Sin espera activa de Open-Meteo.');
  } catch (error) { console.error('::error::' + error.message); process.exitCode = 1; }
}
