// El DERECHO DE USO de RobinSearch, comprobado EN ESTE ORDENADOR (Juan, 8-oct-2026, caso Pedro).
//
// Hasta la 1.11 las herramientas exigían una sesión viva con RobinLawyer.ai aunque ninguna la usa
// para nada: buscar en los expedientes, el índice, las anotaciones y el correo son 100 % locales. Un
// RobinSearch que no podía salir a internet (el de Pedro, desde la red de su despacho) se quedaba sin
// nada a los 14 días, correo incluido.
//
// Ahora el servidor firma un CERTIFICADO DE LICENCIA (Ed25519) con de quién es, qué plan tiene, si da
// derecho de uso y hasta cuándo vale (30 días desde que se emite; o el fin de la demo, si llega antes).
// Se guarda en `licencia.json` y se comprueba sin red con la clave pública que va aquí dentro: nadie
// puede fabricarlo ni alargarlo. Si caduca porque no se ha podido renovar (sin red), hay 30 días más
// de gracia — salvo que la licencia misma haya terminado (una demo no tiene gracia).
//
// Esto no envía nada nuevo al servidor: solo cambia cuándo se comprueba la licencia.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config, ensureDataDirs } from '../config.js';
import { log } from '../logger.js';

// kid → clave pública Ed25519 (32 bytes, base64url). Para rotar la clave: se añade la nueva aquí,
// se publica esta versión, y solo después el servidor firma con ella.
export const CLAVES_PUBLICAS = {
  rs1: 'UxSVS_nv8wMh3RlzhjCWKKbu9hv2XJR4zh2u-TJXzmE',
};

const DIA = 24 * 3600 * 1000;
const ruta = () => path.join(config.dataDir, 'licencia.json');

const b64u = (s) => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');

function clavePublica(kid) {
  const extra = process.env.ROBIN_LICENCIA_CLAVE_PRUEBA; // solo pruebas: "kid:clave"
  if (extra && extra.split(':')[0] === kid) return extra.split(':')[1];
  return CLAVES_PUBLICAS[kid] || null;
}

function aClaveNode(raw32b64u) {
  // SPKI DER de Ed25519 = prefijo fijo de 12 bytes + los 32 de la clave.
  const der = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), b64u(raw32b64u)]);
  return crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
}

// Devuelve los datos si la firma es buena; null si no.
export function verificar(certificado) {
  try {
    const [cuerpo, firma] = String(certificado || '').split('.');
    if (!cuerpo || !firma) return null;
    const datos = JSON.parse(b64u(cuerpo).toString('utf8'));
    const pub = clavePublica(datos?.kid);
    if (!pub) return null;
    const ok = crypto.verify(null, Buffer.from(cuerpo, 'ascii'), aClaveNode(pub), b64u(firma));
    return ok ? datos : null;
  } catch {
    return null;
  }
}

export function leer() {
  try {
    const g = JSON.parse(fs.readFileSync(ruta(), 'utf8'));
    const datos = verificar(g?.certificado);
    return datos ? { certificado: g.certificado, datos, recibido: g.recibido || null } : null;
  } catch {
    return null;
  }
}

export function guardar(certificado) {
  const datos = verificar(certificado);
  if (!datos) {
    log.warn('El servidor devolvió un certificado de licencia que no se puede verificar');
    return null;
  }
  ensureDataDirs();
  fs.writeFileSync(ruta(), JSON.stringify({ certificado, recibido: new Date(Date.now()).toISOString() }), { mode: 0o600 });
  // Solo un certificado CON el director da por hecha la renovación anticipada: uno con false
  // (emitido justo antes de que el servidor lo activara) deja seguir los reintentos acotados.
  if (datos.director === true) _pedidoPorDirector = true;
  return datos;
}

export function borrar() {
  try { fs.rmSync(ruta(), { force: true }); } catch { /* ya no está */ }
}

// ¿Puede usarse RobinSearch AHORA, sin preguntar a nadie?
//   { ok, modo: 'licencia'|'gracia', hasta, dias_restantes, datos }  o
//   { ok:false, motivo: 'sin_certificado'|'sin_derecho'|'caducado', datos? }
export function derechoDeUso(ahora = Date.now()) {
  const c = leer();
  if (!c) return { ok: false, motivo: 'sin_certificado' };
  const d = c.datos;
  // El certificado vale para la cuenta con que se emitió: si el abogado entra con otra, se renueva.
  if (!d.uso) return { ok: false, motivo: 'sin_derecho', estado: d.estado, datos: d };
  const valido = Date.parse(d.valido_hasta);
  const licenciaHasta = d.licencia_hasta ? Date.parse(d.licencia_hasta) : null;
  if (!Number.isFinite(valido)) return { ok: false, motivo: 'sin_certificado' };
  // Un reloj atrasado más de un día respecto a la emisión: no se le da crédito al reloj.
  const emitido = Date.parse(d.emitido);
  if (Number.isFinite(emitido) && ahora < emitido - DIA) return { ok: false, motivo: 'reloj', datos: d };
  if (ahora < valido) {
    return { ok: true, modo: 'licencia', hasta: new Date(valido).toISOString(), dias_restantes: Math.floor((valido - ahora) / DIA), datos: d };
  }
  // Gracia: solo si la licencia sigue (de pago que se renueva sola, o con fecha posterior).
  const conGracia = d.renovable || licenciaHasta === null || licenciaHasta > valido;
  if (conGracia) {
    let fin = valido + (Number(d.gracia_dias) || 0) * DIA;
    if (licenciaHasta !== null && !d.renovable) fin = Math.min(fin, licenciaHasta);
    if (ahora < fin) {
      return { ok: true, modo: 'gracia', hasta: new Date(fin).toISOString(), dias_restantes: Math.floor((fin - ahora) / DIA), datos: d };
    }
  }
  return { ok: false, motivo: 'caducado', estado: d.estado, datos: d };
}

// ¿Toca pedir otro? (más de 24 h desde el último, o ya en gracia, o sin certificado)
// Un certificado sin el director de asunto (server/director.js) —de antes de la 1.14.0, o emitido
// antes de que la cuenta lo tuviera (el director sale del piloto el 2-dic-2026)— se renueva en
// cuanto arranca el proceso, para que nadie espere a la vuelta de 24 h (hasta 48 h) para ver
// ficha_asunto. Si no llega con el director (sin red, o emitido justo antes de activarlo), se
// reintenta como mucho cada 5 min y 6 veces por proceso; con el director, ya no se insiste.
let _pedidoPorDirector = false;
let _ultimoIntentoDirector = 0;
const REINTENTO_DIRECTOR_MS = 5 * 60 * 1000;
const MAX_INTENTOS_DIRECTOR = 6;   // por proceso: una cuenta sin el director no pide sin fin
let _intentosDirector = 0;
let _ultimaPeticion = 0;   // última vez que tocaRenovar dijo que sí (cualquier motivo)
// Ha pasado `ms` desde `antes`, o el reloj ha ido hacia atrás (Codex, 9.ª ronda: un retroceso
// de una hora aplazaba la siguiente petición 65 min).
const pasado = (ahora, antes, ms) => ahora - antes >= ms || ahora < antes;
export function tocaRenovar(ahora = Date.now()) {
  const c = leer();
  if (!c) {
    // Sin certificado se pide siempre al momento; queda apuntado para el reintento de fondo.
    _ultimoIntentoDirector = ahora;
    _ultimaPeticion = ahora;
    return true;
  }
  const recibido = c.recibido ? Date.parse(c.recibido) : 0;
  // Ordinaria: más de 24 h o a menos de 7 días de vencer. Mientras el certificado siga sirviendo,
  // entre una petición fallida y la siguiente pasan al menos 5 min (las herramientas la disparaban
  // en cada llamada: Codex, 8.ª ronda); sin certificado utilizable se pide al momento.
  const toca = ahora - recibido > DIA || ahora > Date.parse(c.datos.valido_hasta) - 7 * DIA;
  const ordinaria = toca && (pasado(ahora, _ultimaPeticion, REINTENTO_DIRECTOR_MS) || !derechoDeUso(ahora).ok);
  const sinDirector = c.datos.director !== true;
  const porDirector = sinDirector && !_pedidoPorDirector && _intentosDirector < MAX_INTENTOS_DIRECTOR
    && pasado(ahora, _ultimoIntentoDirector, REINTENTO_DIRECTOR_MS);
  if (!ordinaria && !porDirector) return false;
  _ultimaPeticion = ahora;
  // Toda petición con el certificado sin director fija el siguiente momento permitido del
  // reintento propio (si no, uno viejo cuya renovación falla lo reprogramaba al segundo: Codex,
  // 6.ª ronda); solo las pedidas POR el director gastan su presupuesto (las ordinarias, que
  // disparan las herramientas, no lo agotaban en segundos: 7.ª ronda).
  if (sinDirector) _ultimoIntentoDirector = ahora;
  if (porDirector && !ordinaria) _intentosDirector += 1;
  return true;
}

// Apunta una petición de certificado hecha fuera de tocaRenovar (inicio de sesión): el reintento
// propio cuenta los 5 min desde ella (Codex, 11.ª ronda).
export function apuntarPeticion(ahora = Date.now()) {
  _ultimoIntentoDirector = ahora;
  _ultimaPeticion = ahora;
}

// Cuándo se podrá volver a pedir por el director o por falta de certificado (ms desde ahora), o
// null si ya no toca: el certificado ya lo trae, ya se recibió con él o se agotaron los intentos.
export function proximoIntentoDirector(ahora = Date.now()) {
  const c = leer();
  // Sin certificado (la primera petición falló): también se reintenta de fondo, acotado por el
  // tope de disparos del temporizador (Codex, 9.ª ronda).
  if (c && (c.datos.director === true || _pedidoPorDirector || _intentosDirector >= MAX_INTENTOS_DIRECTOR)) return null;
  if (ahora < _ultimoIntentoDirector) return 0;
  return Math.max(0, _ultimoIntentoDirector + REINTENTO_DIRECTOR_MS - ahora);
}

export default { verificar, leer, guardar, borrar, derechoDeUso, tocaRenovar, proximoIntentoDirector, apuntarPeticion, CLAVES_PUBLICAS };
