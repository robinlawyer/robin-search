// El interruptor del director de asunto (Juan, 30-nov-2026: «quien instale la 1.14.0 el día 2
// tendría la herramienta aunque el director siga en piloto»). ficha_asunto solo se ofrece si el
// certificado de licencia firmado dice "director": true; sin certificado, con uno anterior que no
// trae el dato o con "director": false, ni se lista ni se puede llamar. Se lee en vivo: un
// certificado nuevo la enciende sin reiniciar, y la renovación avisa a Claude (list_changed).
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';

const REPO = process.env.REPO || fileURLToPath(new URL('..', import.meta.url));
const results = []; const check = (n, c, d = '') => { results.push(c); console.log(`${c ? '  OK  ' : ' FALLO'}  ${n}${d ? ` — ${d}` : ''}`); };
const DIA = 86400000;

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const pubRaw = publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64url');
const b64u = (b) => Buffer.from(b).toString('base64url');
const firmar = (d) => { const c = b64u(JSON.stringify(d)); return `${c}.${b64u(crypto.sign(null, Buffer.from(c), privateKey))}`; };

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-director-'));
const MADRE = path.join(base, 'Expedientes'); fs.mkdirSync(path.join(MADRE, 'Caso'), { recursive: true });
fs.writeFileSync(path.join(MADRE, 'Caso', 'a.txt'), 'Contrato de obra.');
const DATOS = path.join(base, 'datos'); fs.mkdirSync(DATOS, { recursive: true });
const LIC = path.join(DATOS, 'licencia.json');
const cert = (extra) => {
  const ahora = Date.now();
  const d = { v: 1, kid: 'test', sub: 'u1', email: 'abogado@example.com', plan: 'pro', estado: 'activa', uso: true,
    renovable: true, licencia_hasta: null, emitido: new Date(ahora).toISOString(),
    valido_hasta: new Date(ahora + 30 * DIA).toISOString(), gracia_dias: 30, ...extra };
  fs.writeFileSync(LIC, JSON.stringify({ certificado: firmar(d), recibido: new Date(ahora).toISOString() }));
};

const env = { ...process.env, ROBIN_TOKEN: 't', ROBIN_FOLDERS: MADRE, ROBIN_DATA_DIR: DATOS, ROBIN_OCR: 'false',
  ROBIN_LOG_LEVEL: 'error', ROBIN_VIGILANTE: 'ninguno', ROBIN_UPDATE_URL: 'http://127.0.0.1:9/no',
  ROBIN_LICENCIA_CLAVE_PRUEBA: `test:${pubRaw}` };
delete env.ROBIN_PRUEBA_DIRECTOR;

const c = spawn(process.execPath, [path.join(REPO, 'server/index.js')], { env, stdio: ['pipe', 'pipe', 'pipe'] });
let buf = ''; const w = new Map(); let id = 1;
c.stderr.on('data', (d) => process.stderr.write(d));
c.stdout.on('data', (d) => { buf += d.toString(); let i;
  while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (!l) continue;
    let m; try { m = JSON.parse(l); } catch { continue; } const f = w.get(m.id); if (f) { w.delete(m.id); f(m); } } });
const rpc = (method, params) => new Promise((res, rej) => { const i = id++;
  const t = setTimeout(() => rej(new Error('timeout ' + method)), 120000);
  w.set(i, (m) => { clearTimeout(t); res(m); });
  c.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i, method, params }) + '\n'); });
const lista = async () => (await rpc('tools/list', {})).result.tools.map((t) => t.name);
const llamar = async () => { const r = await rpc('tools/call', { name: 'ficha_asunto', arguments: { accion: 'listar' } });
  return { isError: Boolean(r.result?.isError), texto: r.result?.content?.[0]?.text || '' }; };

try {
  const ini = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  c.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  check('el servidor anuncia que su lista de herramientas puede cambiar', ini.result?.capabilities?.tools?.listChanged === true);

  let t = await lista(); let r = await llamar();
  check('sin certificado: ficha_asunto no se lista', !t.includes('ficha_asunto') && t.includes('buscar_documentos'));
  check('sin certificado: llamarla da el aviso de cuenta sin director', r.isError && /director de asunto/.test(r.texto), r.texto.slice(0, 120));

  cert({});
  t = await lista(); r = await llamar();
  check('certificado de un servidor anterior (sin el dato): apagada', !t.includes('ficha_asunto') && r.isError);

  cert({ director: false });
  t = await lista(); r = await llamar();
  check('certificado con director false: apagada', !t.includes('ficha_asunto') && r.isError);

  cert({ director: 'true' });
  t = await lista();
  check('solo vale el booleano true (no el texto "true")', !t.includes('ficha_asunto'));

  cert({ director: true });
  t = await lista(); r = await llamar();
  check('certificado con director true: se lista sin reiniciar', t.includes('ficha_asunto'));
  check('certificado con director true: se puede llamar', !r.isError, r.texto.slice(0, 120));

  // Un certificado con el dato pero mal firmado no enciende nada.
  const g = JSON.parse(fs.readFileSync(LIC, 'utf8'));
  const [cuerpo] = g.certificado.split('.');
  const falso = JSON.parse(Buffer.from(cuerpo, 'base64url').toString()); falso.director = true; falso.sub = 'otro';
  fs.writeFileSync(LIC, JSON.stringify({ certificado: `${b64u(JSON.stringify(falso))}.${g.certificado.split('.')[1]}` }));
  t = await lista();
  check('un certificado retocado (firma que no cuadra) no la enciende', !t.includes('ficha_asunto'));
} finally {
  c.kill();
}

// La renovación avisa a Claude solo cuando el interruptor cambia (en el proceso, con el módulo real).
process.env.ROBIN_DATA_DIR = path.join(base, 'datos2'); fs.mkdirSync(process.env.ROBIN_DATA_DIR, { recursive: true });
process.env.ROBIN_LICENCIA_CLAVE_PRUEBA = `test:${pubRaw}`; process.env.ROBIN_LOG_LEVEL = 'error';
delete process.env.ROBIN_PRUEBA_DIRECTOR;
const LIC2 = path.join(process.env.ROBIN_DATA_DIR, 'licencia.json');
const director = await import(pathToFileURL(path.join(REPO, 'server/director.js')).href);
const avisos = []; director.alCambiarDirector((v) => avisos.push(v));
const poner = (extra) => { const ahora = Date.now();
  fs.writeFileSync(LIC2, JSON.stringify({ certificado: firmar({ v: 1, kid: 'test', uso: true, emitido: new Date(ahora).toISOString(),
    valido_hasta: new Date(ahora + DIA).toISOString(), ...extra }) })); };
let antes = director.directorDisponible(); poner({ director: false }); director.avisarSiCambia(antes);
check('renovación sin cambio: no avisa', avisos.length === 0);
antes = director.directorDisponible(); poner({ director: true }); director.avisarSiCambia(antes);
check('renovación que enciende el director: avisa una vez', avisos.length === 1 && avisos[0] === true);
antes = director.directorDisponible(); poner({ director: true }); director.avisarSiCambia(antes);
check('otra renovación igual: no vuelve a avisar', avisos.length === 1);
antes = director.directorDisponible(); poner({ director: false }); director.avisarSiCambia(antes);
check('renovación que lo apaga: avisa', avisos.length === 2 && avisos[1] === false);

// Un certificado reciente pero de antes de la 1.14.0 (sin el dato) se renueva una vez por proceso.
const lic = await import(pathToFileURL(path.join(REPO, 'server/auth/licencia.js')).href);
const recibidoAhora = (extra) => { const ahora = Date.now();
  fs.writeFileSync(LIC2, JSON.stringify({ recibido: new Date(ahora).toISOString(), certificado: firmar({ v: 1, kid: 'test', uso: true,
    emitido: new Date(ahora).toISOString(), valido_hasta: new Date(ahora + 30 * DIA).toISOString(), ...extra }) })); };
recibidoAhora({ director: true });
check('certificado reciente con el dato: no toca renovar', lic.tocaRenovar() === false);
recibidoAhora({});
check('certificado reciente sin el dato: toca renovar una vez', lic.tocaRenovar() === true);
check('…y no se insiste en el mismo proceso', lic.tocaRenovar() === false);
// Un certificado con director false (emitido antes de que el director saliera del piloto, 2-dic)
// también se renueva una vez por proceso: si no, la ficha tardaba hasta 48 h en encenderse.
const lic2 = await import(pathToFileURL(path.join(REPO, 'server/auth/licencia.js')).href + '?otro-proceso');
recibidoAhora({ director: false });
check('certificado reciente con director false: toca renovar una vez', lic2.tocaRenovar() === true);
check('…y no se repite antes de 5 min si la petición falló', lic2.tocaRenovar() === false);
check('…pero sí pasados 5 min sin haber guardado ningún certificado', lic2.tocaRenovar(Date.now() + 6 * 60 * 1000) === true);
const lic3 = await import(pathToFileURL(path.join(REPO, 'server/auth/licencia.js')).href + '?tercer-proceso');
recibidoAhora({ director: false });
check('con director false toca renovar', lic3.tocaRenovar() === true);
lic3.guardar(JSON.parse(fs.readFileSync(LIC2, 'utf8')).certificado);
check('guardado uno con director false, se sigue reintentando (acotado)', lic3.tocaRenovar(Date.now() + 60 * 60 * 1000) === true);
let n3 = 2; for (let k = 2; k < 10; k++) if (lic3.tocaRenovar(Date.now() + k * 60 * 60 * 1000)) n3 += 1;
check('…como mucho 6 veces por proceso', n3 === 6, String(n3));
const lic4 = await import(pathToFileURL(path.join(REPO, 'server/auth/licencia.js')).href + '?cuarto-proceso');
recibidoAhora({ director: false });
check('proceso nuevo con director false: toca renovar', lic4.tocaRenovar() === true);
recibidoAhora({ director: true });
lic4.guardar(JSON.parse(fs.readFileSync(LIC2, 'utf8')).certificado);
recibidoAhora({ director: false });
check('guardado uno CON el director, no se insiste más', lic4.tocaRenovar(Date.now() + 60 * 60 * 1000) === false);
// El reintento propio sabe cuándo toca y cuándo se acaba el presupuesto.
check('con el director ya recibido, no hay próximo intento', lic4.proximoIntentoDirector() === null);
const lic5 = await import(pathToFileURL(path.join(REPO, 'server/auth/licencia.js')).href + '?quinto-proceso');
recibidoAhora({ director: false });
const t5 = Date.now(); lic5.tocaRenovar(t5);
const prox = lic5.proximoIntentoDirector(t5);
check('tras un intento sin director, el próximo es a los 5 min', prox === 5 * 60 * 1000, String(prox));
for (let k = 1; k <= 6; k++) lic5.tocaRenovar(t5 + k * 6 * 60 * 1000);
check('agotados los 6 intentos, ya no hay próximo', lic5.proximoIntentoDirector(t5 + 60 * 60 * 1000) === null);
// Certificado VIEJO (más de 24 h) sin director cuya renovación falla: el reintento no puede ser
// inmediato ni sin fin (Codex, 6.ª ronda; antes daba 0 ms una y otra vez).
const lic6 = await import(pathToFileURL(path.join(REPO, 'server/auth/licencia.js')).href + '?sexto-proceso');
fs.writeFileSync(LIC2, JSON.stringify({ recibido: new Date(Date.now() - 2 * DIA).toISOString(), certificado: firmar({ v: 1, kid: 'test', uso: true,
  emitido: new Date(Date.now() - 2 * DIA).toISOString(), valido_hasta: new Date(Date.now() + 28 * DIA).toISOString(), director: false }) }));
let t6 = Date.now(); const esperas = [];
for (let k = 0; k < 10; k++) { lic6.tocaRenovar(t6); const d = lic6.proximoIntentoDirector(t6); esperas.push(d); if (d === null) break; t6 += d + 1000; }
check('certificado viejo sin director: el siguiente reintento propio es a los 5 min, nunca inmediato', esperas.every((d) => d === 5 * 60 * 1000), JSON.stringify(esperas));
// Las renovaciones ordinarias que disparan las herramientas (cada 10 s) no gastan el presupuesto
// del director (Codex, 7.ª ronda).
const lic7 = await import(pathToFileURL(path.join(REPO, 'server/auth/licencia.js')).href + '?septimo-proceso');
let t7 = Date.now(); for (let k = 0; k < 6; k++) { lic7.tocaRenovar(t7); t7 += 10_000; }
fs.writeFileSync(LIC2, JSON.stringify({ recibido: new Date(t7).toISOString(), certificado: firmar({ v: 1, kid: 'test', uso: true,
  emitido: new Date(t7).toISOString(), valido_hasta: new Date(t7 + 30 * DIA).toISOString(), director: false }) }));
check('tras seis renovaciones ordinarias fallidas, sigue quedando presupuesto por el director', lic7.proximoIntentoDirector(t7) !== null);
const fuenteOauth = fs.readFileSync(path.join(REPO, 'server/auth/oauth.js'), 'utf8');
check('el temporizador del director tiene tope de disparos por proceso', /_disparosDirector >= MAX_DISPAROS_DIRECTOR/.test(fuenteOauth));
// Certificado viejo pero todavía utilizable: tras una petición, la siguiente espera 5 min aunque
// las herramientas llamen cada pocos segundos (Codex, 8.ª ronda).
const lic8 = await import(pathToFileURL(path.join(REPO, 'server/auth/licencia.js')).href + '?octavo-proceso');
fs.writeFileSync(LIC2, JSON.stringify({ recibido: new Date(Date.now() - 2 * DIA).toISOString(), certificado: firmar({ v: 1, kid: 'test', uso: true,
  emitido: new Date(Date.now() - 2 * DIA).toISOString(), valido_hasta: new Date(Date.now() + 28 * DIA).toISOString(), director: true }) }));
const t8 = Date.now();
check('certificado viejo utilizable: la primera vez toca renovar', lic8.tocaRenovar(t8) === true);
check('…a los 10 s, no (no se martillea el servidor)', lic8.tocaRenovar(t8 + 10_000) === false);
check('…a los 5 min, otra vez sí', lic8.tocaRenovar(t8 + 5 * 60 * 1000 + 1) === true);
check('reloj atrasado una hora tras la petición: no se aplaza la siguiente', lic8.tocaRenovar(t8 + 5 * 60 * 1000 + 1 - 3600 * 1000) === true);
// Sin certificado (la primera petición falló): hay reintento de fondo a los 5 min (Codex, 9.ª ronda).
const lic9 = await import(pathToFileURL(path.join(REPO, 'server/auth/licencia.js')).href + '?noveno-proceso');
fs.rmSync(LIC2, { force: true });
const t9 = Date.now();
check('sin certificado toca pedirlo al momento', lic9.tocaRenovar(t9) === true);
check('…y si falla, el reintento de fondo es a los 5 min', lic9.proximoIntentoDirector(t9) === 5 * 60 * 1000, String(lic9.proximoIntentoDirector(t9)));
check('toda petición de certificado sin el director programa el reintento (también tras iniciar sesión)',
  /const datos = await pedirCertificado\(bearer\);\s*if \(bearer && datos\?\.director !== true\) reintentarPorDirector\(\);/.test(fuenteOauth));
const lic10 = await import(pathToFileURL(path.join(REPO, 'server/auth/licencia.js')).href + '?decimo-proceso');
fs.rmSync(LIC2, { force: true });
const t10 = Date.now(); lic10.apuntarPeticion(t10);
check('petición apuntada al iniciar sesión: el reintento es a los 5 min, no al segundo', lic10.proximoIntentoDirector(t10) === 5 * 60 * 1000);
check('el temporizador del director vuelve a mirar cuándo toca al despertar', /const falta = licencia\.proximoIntentoDirector\(\)/.test(fuenteOauth));
// ficha_asunto vuelve a mirar el permiso DESPUÉS de autorizar (la autorización puede renovarlo).
const fuenteFicha = fs.readFileSync(path.join(REPO, 'server/tools/ficha_asunto.js'), 'utf8');
const iAuth = fuenteFicha.indexOf('await ensureAuthorized()');
const iDir = fuenteFicha.indexOf('if (!directorDisponible()) return fail(MSG_SIN_DIRECTOR)');
check('ficha_asunto comprueba el director tras autorizar', iAuth > 0 && iDir > iAuth);

fs.rmSync(base, { recursive: true, force: true });
const fallos = results.filter((x) => !x).length;
console.log(`\n${results.length - fallos}/${results.length} comprobaciones correctas`);
process.exit(fallos ? 1 : 0);
