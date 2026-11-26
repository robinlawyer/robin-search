// Registro incremental de ficheros indexados (files.json). Permite procesar solo ficheros
// nuevos o modificados desde la última ejecución (RF-03.7). Guarda metadatos, NUNCA
// contenido documental.
//
// Multi-raíz: la CLAVE es la ruta ABSOLUTA del fichero (única entre carpetas distintas).
// Cada entrada guarda además la raíz y la ruta lógica (`nombreRaíz/rutaRelativa`) que se usa
// para filtrar y citar. Valor:
//   { docId, raiz, rutaRelativa, rutaReal, size, mtimeMs, indexedAt, numChunks, numPages, sinOcr }

import fs from 'node:fs';
import crypto from 'node:crypto';
import { config, ensureDataDirs, expedienteForLogicalPath } from '../config.js';
import { escribirJson, leerJson } from '../persistencia.js';
import { confirmar } from '../escritor.js';
import { mismoFichero, sha256DeConPlazo } from './huella.js';
import * as nube from './nube.js';

let _cache = null;
// docId → ruta absoluta, construido bajo demanda. Las herramientas buscaban la entrada de un
// documento con all().find(): recorrer 20.000 entradas en cada llamada.
let _porDocId = null;
// huella de contenido → Set de rutas absolutas (indexer.js: ficheros repetidos). Bajo demanda.
let _porHuella = null;
let _knownMtime = 0; // mtime del files.json que refleja _cache
let _sucio = false; // cambios en memoria aún no volcados
let _temporizador = null;
let _ultimaEscritura = 0;
// files.json no se pudo leer (dañado y sin .bak) y se empezó vacío: el índice tiene documentos
// que el registro no conoce, pero NO son huérfanos — el cotejo no debe borrarlos.
let _empezadoVacio = false;

// Con 20.000 ficheros files.json pesa varios MB: reescribirlo entero por CADA fichero indexado
// eran decenas de GB de escritura y 20.000 ocasiones de chocar con el antivirus. Se vuelca como
// mucho cada GUARDAR_CADA_MS y siempre al salir. Si el proceso muere antes, lo no volcado se
// vuelve a indexar (el cotejo del arranque lo detecta): se pierde tiempo, nunca datos.
const GUARDAR_CADA_MS = 2000;

function currentMtime() {
  try {
    return fs.statSync(config.manifestPath).mtimeMs;
  } catch {
    return 0;
  }
}

// Relee files.json si ha cambiado en disco desde la última lectura/escritura. Así stats()/all()
// SIEMPRE reflejan el índice real, aunque otro proceso (o un arranque previo) lo haya escrito —
// evita el caso "indexado en disco pero la tool devuelve 0" por caché en memoria obsoleta.
// Un fichero ilegible por E/S (bloqueado, permisos) NO se toma por vacío: se sigue con lo que
// hay en memoria, o se lanza si no hay nada.
function load() {
  ensureDataDirs();
  const m = currentMtime();
  if (_cache && (_sucio || m === _knownMtime)) return _cache;
  let r;
  try {
    r = leerJson(config.manifestPath);
  } catch (err) {
    if (_cache) return _cache;
    throw err;
  }
  _porDocId = null;
  _porHuella = null;
  if (r.estado === 'ok') {
    _cache = r.valor;
  } else {
    if (r.estado === 'corrupto') _empezadoVacio = true;
    if (!_cache) _cache = {};
  }
  _knownMtime = currentMtime();
  return _cache;
}

function volcar() {
  if (_temporizador) {
    clearTimeout(_temporizador);
    _temporizador = null;
  }
  if (!_sucio || !_cache) return;
  ensureDataDirs();
  escribirJson(config.manifestPath, _cache, { bak: true });
  _sucio = false;
  _ultimaEscritura = Date.now();
  _knownMtime = currentMtime(); // nuestra propia escritura no debe forzar una relectura
}

function persist({ ya = false } = {}) {
  _sucio = true;
  const espera = GUARDAR_CADA_MS - (Date.now() - _ultimaEscritura);
  if (ya || espera <= 0) {
    volcar();
    return;
  }
  if (!_temporizador) {
    _temporizador = setTimeout(() => {
      _temporizador = null;
      try {
        volcar();
      } catch {
        /* se reintenta con el siguiente cambio o al salir */
      }
    }, espera);
    _temporizador.unref?.();
  }
}

// Volcado pendiente al terminar (también lo llama el cierre ordenado).
export function guardarPendiente() {
  try {
    volcar();
  } catch {
    /* sin disco no hay más que hacer */
  }
}
process.on('exit', guardarPendiente);

// Esta instancia ha dejado de escribir (otra tomó el cerrojo): lo que tuviera sin volcar NO se
// escribe —pisaría el registro de la que escribe ahora— y se vuelve a leer del disco.
export function descartarPendiente() {
  if (_temporizador) {
    clearTimeout(_temporizador);
    _temporizador = null;
  }
  _sucio = false;
  _cache = null;
  _porDocId = null;
  _porHuella = null;
  _knownMtime = 0;
}

export function empezadoVacio() {
  load();
  return _empezadoVacio;
}

// docId estable y único por fichero, derivado de su ruta absoluta.
export function docIdForAbsPath(absPath) {
  return crypto.createHash('sha1').update(absPath).digest('hex').slice(0, 16);
}

export function get(absPath) {
  return load()[absPath] ?? null;
}

// Identifica la versión comprobada para que el barrido no relea los ficheros ya migrados.
function identidad(stat) {
  return `${stat.dev}:${stat.ino}:${stat.ctimeMs}`;
}

function coincideOrigenLegado(abs, entry, stat, rutaReal) {
  return entry && rutaReal === abs && (!entry.rutaReal || entry.rutaReal === abs) &&
    stat.isFile() && entry.size === stat.size && entry.mtimeMs === stat.mtimeMs && get(abs) === entry;
}

function huellaLegada(entry) {
  // 1.13 guardaba el SHA-256 seguido de un sufijo de ajustes que incluye la versión.
  return /^([a-f0-9]{64}):[a-f0-9]{12}$/.exec(entry.huella ?? '')?.[1];
}

// Solo metadatos. Los candidatos a migrar se comprueban al indexar, fuera de la planificación.
export function estadoEnRegistro(abs, stat, rutaReal) {
  const entry = get(abs);
  if (!entry || entry.size !== stat.size || entry.mtimeMs !== stat.mtimeMs) return 'cambiado';
  if (entry.rutaReal && !entry.verificacionLegada) return entry.rutaReal === rutaReal ? 'vigente' : 'cambiado';
  if (entry.huellaLegadaDiscrepante || !coincideOrigenLegado(abs, entry, stat, rutaReal)) return 'cambiado';
  if (nube.sinBloques(stat)) return 'verificar';
  if (entry.rutaReal && entry.verificacionLegada === identidad(stat)) return 'vigente';
  return huellaLegada(entry) ? 'verificar' : 'cambiado';
}

export function origenLegadoVisible(abs, entry, stat) {
  if (!coincideOrigenLegado(abs, entry, stat, abs) || entry.huellaLegadaDiscrepante) return false;
  // Mientras solo haya un marcador directo, se sirven los fragmentos de forma provisional.
  if (nube.sinBloques(stat)) return !entry.rutaReal || Boolean(entry.verificacionLegada);
  return entry.rutaReal === abs && entry.verificacionLegada === identidad(stat);
}

// true: coincide. false: hay que reindexar. null: se volverá a verificar en otra pasada.
export async function verificarRutaRealLegada(abs, entry, stat) {
  if (!coincideOrigenLegado(abs, entry, stat, abs)) return false;
  if (nube.sinBloques(stat) || !mismoFichero(abs, stat)) return null;
  const huella = entry.huella;
  const registrada = huellaLegada(entry);
  if (!registrada) return false;
  const sha = await sha256DeConPlazo(abs, stat);
  if (sha === null || get(abs) !== entry || entry.huella !== huella || !mismoFichero(abs, stat)) return null;
  if (sha !== registrada) {
    // Una segunda deshidratación no debe devolver a las consultas los fragmentos invalidados.
    if (confirmar()) {
      entry.huellaLegadaDiscrepante = true;
      persist({ ya: true });
    }
    return false;
  }
  if (confirmar()) {
    entry.rutaReal = abs;
    entry.verificacionLegada = identidad(stat);
    persist();
  }
  return true;
}

// Para releer o reutilizar el origen hacen falta bytes locales y una identidad acreditada.
export async function statDeOrigenLegado(abs, entry, { verificar = false } = {}) {
  try {
    const rutaReal = fs.realpathSync.native(abs);
    if (rutaReal !== abs) return null;
    const stat = fs.statSync(abs);
    if (entry?.huellaLegadaDiscrepante || !coincideOrigenLegado(abs, entry, stat, rutaReal) || nube.sinBloques(stat)) return null;
    if (origenLegadoVisible(abs, entry, stat)) return stat;
    if (!verificar || nube.necesitaTraerse(stat) || nube.estaPendiente(abs)) return null;
    return (await verificarRutaRealLegada(abs, entry, stat)) ? stat : null;
  } catch {
    return null;
  }
}

// El fragmento de 1.13 guardaba la fecha, y la huella vivía en el registro.
// La fecha se compara con stat.mtime, que Node redondea a milisegundos.
export function coincideFragmentoLegado(meta, entry, stat) {
  return meta.fechaModificacion === stat.mtime.toISOString() &&
    (meta.huella == null || meta.huella === entry.huella);
}

export function set(absPath, entry) {
  const reg = load();
  const previa = reg[absPath];
  reg[absPath] = entry;
  if (_porDocId) {
    if (previa?.docId && previa.docId !== entry?.docId) _porDocId.delete(previa.docId);
    if (entry?.docId) _porDocId.set(entry.docId, absPath);
  }
  if (_porHuella) {
    if (previa?.huella) _porHuella.get(previa.huella)?.delete(absPath);
    if (entry?.huella) anotarHuella(entry.huella, absPath);
  }
  persist();
}

function anotarHuella(huella, absPath) {
  let rutas = _porHuella.get(huella);
  if (!rutas) _porHuella.set(huella, (rutas = new Set()));
  rutas.add(absPath);
}

// Rutas cuyo contenido tiene esta huella, según el registro: [[rutaAbsoluta, entrada], …].
// Recorrer las 20.000 entradas por cada fichero nuevo sería cuadrático.
export function conHuella(huella) {
  const reg = load();
  if (!_porHuella) {
    _porHuella = new Map();
    for (const [abs, e] of Object.entries(reg)) if (e?.huella) anotarHuella(e.huella, abs);
  }
  const out = [];
  for (const abs of _porHuella.get(huella) ?? []) {
    const e = reg[abs];
    if (e?.huella === huella) out.push([abs, e]);
  }
  return out;
}

// Entrada del registro de un documento por su docId (o null).
export function porDocId(docId) {
  const reg = load();
  if (!_porDocId) {
    _porDocId = new Map();
    for (const [abs, e] of Object.entries(reg)) if (e?.docId) _porDocId.set(e.docId, abs);
  }
  const abs = _porDocId.get(docId);
  const e = abs ? reg[abs] : null;
  return e && e.docId === docId ? e : null;
}

// Ruta absoluta del fichero de un docId (o null). La usa el índice del documento para volver a
// leerlo con sus saltos de línea.
export function rutaDeDocId(docId) {
  if (!porDocId(docId)) return null;
  return _porDocId.get(docId) ?? null;
}

export function remove(absPath) {
  const reg = load();
  const entry = reg[absPath];
  if (entry) {
    delete reg[absPath];
    if (_porDocId && entry.docId) _porDocId.delete(entry.docId);
    if (_porHuella && entry.huella) _porHuella.get(entry.huella)?.delete(absPath);
    persist();
  }
  return entry ?? null;
}

// Cambia la CLAVE de una entrada (la misma ruta escrita con otra caja o forma Unicode) sin
// perder su docId: así no hay que volver a indexar el documento. No pisa una clave existente.
export function renombrarClave(de, a) {
  const reg = load();
  if (de === a || !reg[de] || reg[a]) return false;
  reg[a] = reg[de];
  delete reg[de];
  _porHuella = null;
  persist();
  return true;
}

// Varias de una vez (una sola escritura de files.json). Lo usa el cotejo registro↔índice del
// arranque: lo que se quita aquí se vuelve a indexar desde el documento original.
export function removeMany(absPaths) {
  const reg = load();
  let quitadas = 0;
  for (const p of absPaths) {
    if (reg[p]) {
      if (_porDocId && reg[p].docId) _porDocId.delete(reg[p].docId);
      if (_porHuella && reg[p].huella) _porHuella.get(reg[p].huella)?.delete(p);
      delete reg[p];
      quitadas += 1;
    }
  }
  if (quitadas) persist({ ya: true });
  return quitadas;
}

// Olvidarlo todo (índice irrecuperable que se rehace desde los documentos).
export function vaciar() {
  _cache = {};
  _porDocId = null;
  _porHuella = null;
  persist({ ya: true });
}

// Todas las entradas (valores), cada una con su ruta lógica y raíz.
export function all() {
  return Object.values(load());
}

// Pares [rutaAbsoluta, entrada]. La ruta absoluta es la CLAVE del registro, no un campo de la
// entrada, así que hace falta esto para reconciliar el índice contra lo que hay en disco.
export function entries() {
  return Object.entries(load());
}

// Migración: rellena el campo `expediente` en las entradas escritas por versiones < 1.3.0.
// Devuelve cuántas se sellaron. Barato: se deriva de la ruta lógica ya guardada.
export function backfillExpediente() {
  const reg = load();
  let sellados = 0;
  for (const [abs, e] of Object.entries(reg)) {
    if (e.expediente) continue;
    reg[abs] = { ...e, expediente: expedienteForLogicalPath(e.rutaRelativa) };
    sellados += 1;
  }
  if (sellados) persist();
  return sellados;
}

// Documentos en el índice SIN leer de disco: lo que ya hay en memoria (seguimiento.js, cada pocos
// minutos). `stats()` vuelve a parsear files.json si cambió, y con 114.000 documentos eso son decenas
// de MB parados en el hilo que atiende a Claude. null si aún no se ha cargado.
export function contarEnMemoria() {
  if (!_cache) return null;
  let n = 0;
  for (const k in _cache) if (!_cache[k]?.sinOcr) n += 1;
  return n;
}

export function stats() {
  const reg = load();
  let documentos = 0;
  let fragmentos = 0;
  const sinOcr = [];
  for (const e of Object.values(reg)) {
    if (e.sinOcr) {
      sinOcr.push(e.rutaRelativa);
      continue;
    }
    documentos += 1;
    fragmentos += e.numChunks || 0;
  }
  return { documentos, fragmentos, sinOcr };
}

export default { contarEnMemoria, docIdForAbsPath, porDocId, rutaDeDocId, conHuella, get, estadoEnRegistro, set, remove, renombrarClave, removeMany, vaciar, all, entries, backfillExpediente, stats, guardarPendiente, descartarPendiente, empezadoVacio };
