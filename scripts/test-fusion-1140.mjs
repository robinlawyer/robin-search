// 1.14.0 unificada (27-nov): lo que encontró la revisión de Codex al juntar las dos ramas.
//  · Una subcarpeta con espacio final («Prueba ») se elige y se vuelve a usar con su token.
//  · Con el seleccion_id de una conversación no se autoriza otra carpeta.
//  · La barrera de varias conversaciones, con una selección acotada, no nombra lo de fuera.
//  · ficha_asunto sin asunto_id no devuelve ni toca el asunto de otra conversación.
// Contra el servidor MCP real por stdio (arnés de test-varias-selecciones).
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';

const REPO = process.env.REPO || fileURLToPath(new URL('..', import.meta.url));
const results = []; const check = (n, c, d = '') => { results.push(c); console.log(`${c ? '  OK  ' : ' FALLO'}  ${n}${d ? ` — ${d}` : ''}`); };
const terminar = (p) => (p.exitCode !== null || p.signalCode !== null ? Promise.resolve() : new Promise((r) => {
  p.once('exit', r); p.kill(); setTimeout(() => { try { p.kill('SIGKILL'); } catch { /* ya */ } }, 15000).unref();
}));

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-fusion-1140-'));
const MADRE = path.join(base, 'Mi unidad');
const docs = {
  'Ruiz/Prueba ': 'Informe pericial de la nave. SECRETO-SUB-CON-ESPACIO-7001.',
  'Ruiz/Prueba': 'Informe pericial de la nave. SECRETO-SUB-SIN-ESPACIO-7002.',
  'Acme-Mercantil': 'Contrato de agencia. Informe pericial. SECRETO-ACME-7003.',
  'Aaa-Caso': 'Escrito del caso Aaa. Informe pericial. SECRETO-AAA-7004.',
  'Zeta-Caso': 'Escrito del caso Zeta. Informe pericial. SECRETO-ZETA-7005.',
};
for (const [rel, texto] of Object.entries(docs)) {
  fs.mkdirSync(path.join(MADRE, rel), { recursive: true });
  fs.writeFileSync(path.join(MADRE, rel, 'informe.txt'), texto);
}
// Un enlace dentro de Aaa que apunta a OTRO expediente (Zeta), recorrido ANTES que Zeta: se rechaza
// y Zeta se sigue indexando por su ruta legítima (Codex, 2.ª ronda de la fusión).
fs.symlinkSync(path.join(MADRE, 'Zeta-Caso'), path.join(MADRE, 'Aaa-Caso', 'Enlace a Zeta'), process.platform === 'win32' ? 'junction' : undefined);
const env = { ...process.env, ROBIN_TOKEN: 't', ROBIN_PRUEBA_DIRECTOR: '1', ROBIN_FOLDERS: MADRE, ROBIN_DATA_DIR: path.join(base, 'datos'), ROBIN_OCR: 'false',
  ROBIN_LOG_LEVEL: 'error', ROBIN_UPDATE_URL: 'http://127.0.0.1:9/no', ROBIN_VENTANA_VARIOS_EXPEDIENTES_MIN: '480',
  ROBIN_DIALOGO_SIMULADO: JSON.stringify({ rutas: [path.join(MADRE, 'Ruiz', 'Prueba ')] }) };
const c = spawn(process.execPath, [path.join(REPO, 'server/index.js')], { env, stdio: ['pipe', 'pipe', 'pipe'] });
let buf = ''; const w = new Map(); let id = 1;
c.stderr.on('data', () => {});
c.stdout.on('data', (d) => {
  buf += d.toString(); let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (!l) continue;
    let m; try { m = JSON.parse(l); } catch { continue; }
    const f = w.get(m.id); if (f) { w.delete(m.id); f(m); }
  }
});
const rpc = (method, params) => new Promise((res, rej) => {
  const i = id++; const t = setTimeout(() => rej(new Error(`timeout ${method}`)), 180000);
  w.set(i, (m) => { clearTimeout(t); res(m); });
  c.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: i, method, params })}\n`);
});
const call = async (name, args = {}) => {
  const r = await rpc('tools/call', { name, arguments: args });
  const t = r.result?.content?.[0]?.text;
  return { isError: Boolean(r.result?.isError), data: t ? JSON.parse(t) : r, raw: t || '' };
};
const frags = (r) => JSON.stringify(r.data?.fragmentos || []);

await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } });
c.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
for (let i = 0; i < 120; i++) {
  const est = (await call('estado_servidor')).data;
  if (est.estado === 'activo' && est.documentos_indexados >= 5) break;
  await new Promise((r) => setTimeout(r, 1500));
}

const z = await call('listar_documentos_indexados', { expediente: 'Mi unidad/Zeta-Caso' });
check('un enlace de Aaa hacia Zeta no deja a Zeta fuera del índice', !z.isError && /informe\.txt/.test(z.raw) && !/Enlace a Zeta/.test(z.raw), z.raw.slice(0, 200));
const a = await call('buscar_documentos', { query: 'informe pericial', expediente: 'Mi unidad/Aaa-Caso', n_resultados: 10 });
check('y Aaa no trae lo de Zeta por el enlace', !a.isError && frags(a).includes('SECRETO-AAA') && !frags(a).includes('SECRETO-ZETA'), a.raw.slice(0, 200));

// Chat B: Acme, con su ficha de asunto.
const fb = await call('ficha_asunto', { accion: 'crear', nombre: 'Acme agencia', carpetas_expediente: 'Acme-Mercantil', orden: 'mercantil' });
const idB = fb.data.asunto?.asunto_id;
check('chat B abre el asunto de Acme', !fb.isError && Boolean(idB), fb.raw.slice(0, 160));

// Chat A: elige en la ventana la subcarpeta «Prueba » (con espacio final).
const e = await call('elegir_expediente');
const pasa = e.data?.pasa_en_cada_llamada;
check('la subcarpeta con espacio final se elige con su id exacto', !e.isError && e.data.expediente_activo === 'Mi unidad/Ruiz/Prueba ' && Boolean(pasa?.seleccion_id), e.raw.slice(0, 200));

let b = await call('buscar_documentos', { query: 'informe pericial', n_resultados: 10, ...pasa });
check('con pasa_en_cada_llamada busca en «Prueba » y no en «Prueba» ni en Acme',
  !b.isError && frags(b).includes('CON-ESPACIO') && !frags(b).includes('SIN-ESPACIO') && !frags(b).includes('ACME'), b.raw.slice(0, 200));
b = await call('buscar_documentos', { query: 'informe pericial', n_resultados: 10, seleccion_id: pasa?.seleccion_id });
check('solo con el seleccion_id, lo mismo', !b.isError && frags(b).includes('CON-ESPACIO') && !frags(b).includes('SIN-ESPACIO') && !frags(b).includes('ACME'), b.raw.slice(0, 200));
b = await call('buscar_documentos', { query: 'informe pericial', n_resultados: 10, expediente: 'Mi unidad/Acme-Mercantil', seleccion_id: pasa?.seleccion_id });
check('con el seleccion_id de A no se puede pedir Acme', b.isError && !frags(b).includes('ACME'), b.raw.slice(0, 160));

// Cliente sin identificador: la barrera salta y, con la selección acotada, sin nombres de fuera.
b = await call('buscar_documentos', { query: 'informe pericial', n_resultados: 10 });
check('sin expediente ni seleccion_id: la barrera no responde y no nombra a Acme', b.isError && !frags(b).includes('SECRETO') && !/Acme/.test(b.raw), b.raw.slice(0, 200));

// La ficha del asunto: el activo (Acme) no es el de la conversación A.
let f = await call('ficha_asunto', { accion: 'leer', seleccion_id: pasa?.seleccion_id });
check('ficha_asunto sin asunto_id desde la selección de A no devuelve el asunto de Acme', f.isError && /no es el de las carpetas de esta conversación/.test(f.raw) && !/Acme agencia/.test(f.raw), f.raw.slice(0, 200));
f = await call('ficha_asunto', { accion: 'anotar_decision', decision: 'x', seleccion_id: pasa?.seleccion_id });
check('ni escribe en él', f.isError && /no es el de las carpetas de esta conversación/.test(f.raw), f.raw.slice(0, 160));
f = await call('ficha_asunto', { accion: 'leer' });
check('sin identificador, con la selección activa de A, tampoco', f.isError && /no es el de las carpetas de esta conversación/.test(f.raw), f.raw.slice(0, 160));
f = await call('ficha_asunto', { accion: 'leer', asunto_id: idB });
check('con asunto_id se lee el pedido', !f.isError && /Acme agencia/.test(f.raw));
f = await call('ficha_asunto', { accion: 'leer', seleccion_id: 'no-existe' });
check('un seleccion_id desconocido no sirve', f.isError, f.raw.slice(0, 120));

await terminar(c);
fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
const ok = results.every(Boolean);
console.log(ok ? `\nTODO OK (${results.length})` : `\nFALLOS: ${results.filter((x) => !x).length}/${results.length}`);
process.exit(ok ? 0 : 1);
