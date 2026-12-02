// Orquestador del indexado: recorre las carpetas vigiladas (multi-raíz), decide qué ficheros
// procesar (incremental), extrae texto, trocea, genera embeddings locales y los guarda en el
// índice vectorial.
//
// Pipeline por fichero:
//   huella → extractFile → chunkPages → embedPassages (e5-small local) → store.reemplazarDoc → registry.set
//
// Velocidad (1.5.1, medido el 16-sep-2026): el embedding es ~95 % del tiempo. Por eso, cuando hay
// hilos de embedding (embedder/pool.js), varios documentos avanzan a la vez: la LECTURA de los
// ficheros sigue siendo de uno en uno (con su marca de «leyendo este fichero», diagnostico.js) y
// solo el cálculo de vectores va en paralelo. Sin hilos, todo sigue exactamente en serie.
// Además: primero lo más útil (documentos de texto recientes; imágenes que piden OCR al final),
// y un fichero con el mismo contenido que otro ya indexado reutiliza sus vectores.

import { destinoDelExpedienteEnDisco, dentroDelExpedienteEnDisco } from '../aislamiento-disco.js';
import { esCarpetaDeEscritos } from '../escritos.js';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { mismoFichero, sha256De } from './huella.js';
import {
  config,
  VERSION,
  SUPPORTED_EXTENSIONS,
  logicalPath,
  rootForPath,
  expedienteForLogicalPath,
  limiteBytes,
  canonizarRuta,
  esExtensionSoportada,
  MAX_FRAGMENTOS_POR_DOCUMENTO,
} from '../config.js';
import { rutas, tipoReal, extensionDe } from '../rutas.js';
import nube from './nube.js';
import { log } from '../logger.js';
import { esRutaDeRed } from '../net.js';
import {
  state,
  setIndexando,
  setActivo,
  setError,
  clearError,
  setUltimoIndexado,
} from '../state.js';
import { extractFile } from './extract.js';
import { chunkPages } from './chunk.js';
import { embedPassages, cargaEmbedding, prepararHilos } from '../embedder/embedder.js';
import * as store from '../search/store.js';
import * as registry from './registry.js';
import * as cuarentena from './cuarentena.js';
import * as noLegibles from './ilegibles.js';
import * as diagnostico from '../diagnostico.js';
import * as escritor from '../escritor.js';
import * as ausentes from '../carpetas-ausentes.js';
import { OCUPADO } from '../persistencia.js';

// Reduce el mensaje de un error a una CAUSA agrupable. Sin esto, 680 ficheros que fallan por
// el mismo motivo producían 680 mensajes distintos (cada uno con su ruta) y no se veía que
// eran un único fallo. Se quitan rutas absolutas y números para que agrupen.
export function normalizarCausa(err) {
  const code = err?.code ? String(err.code) : null;
  const bruto = String(err?.message ?? err ?? 'error desconocido');
  const primeraLinea = bruto.split('\n').find((l) => l.trim()) || bruto;
  const limpio = primeraLinea
    .replace(/'[^'\n]*[\\/][^'\n]*'/g, "'<ruta>'")             // rutas entrecomilladas (con espacios)
    .replace(/(?:[A-Za-z]:)?[\\/][^\s'\"()]{8,}/g, '<ruta>')      // rutas absolutas sueltas
    .replace(/\b\d{3,}\b/g, '<n>')                            // offsets, tamaños, líneas
    .trim()
    .slice(0, 200);
  return code && !limpio.includes(code) ? `${code}: ${limpio}` : limpio;
}

function errorDiscoLleno() {
  return Object.assign(
    new Error(
      'No queda espacio en el disco del ordenador: el indexado se ha parado para no empeorarlo. ' +
        'Libera espacio y vuelve a indexar. Lo que ya estaba indexado sigue buscándose con normalidad.',
    ),
    { code: 'ROBIN_DISCO_LLENO' },
  );
}

function errorSinCerrojo() {
  return Object.assign(new Error('Otra instancia de RobinSearch ha tomado el índice: este indexado se deja a ella.'), {
    code: 'ROBIN_SIN_CERROJO',
  });
}

function isSupported(filePath) {
  return esExtensionSoportada(filePath);
}

// Lo que el recorrido NO ha podido meter en el índice sin que sea un error de lectura: sin esto,
// una carpeta de OneDrive «bajo demanda» o de iCloud daba 0 documentos sin decir nada. Solo
// contadores: ni nombres ni rutas (salen en estado_servidor y en el aviso técnico).
export function nuevaCuentaRecorrido() {
  return {
    no_descargados: 0, enlaces_inaccesibles: 0, bucles_evitados: 0, protegidos: 0, danados: 0,
    // Qué extensiones hay en las carpetas que RobinSearch NO indexa, y cuántas de cada una. Sin
    // esto, un despacho con 300 documentos en .pages o en un formato de su programa de gestión
    // creía que estaban en las búsquedas: no fallaba nada, simplemente no estaban.
    formatos_fuera: {},
    // Documentos de Google (Docs, Hojas, Presentaciones…) que Google Drive para escritorio deja en
    // la carpeta como un acceso directo de pocos bytes: el texto vive en la nube de Google y en el
    // disco no hay nada que leer, ni en modo «transmitir» ni en «replicar» (caso Ridwan, 27-oct-2026).
    // Se cuentan aparte de `formatos_fuera` porque lo que hay que decirle al abogado es otra cosa.
    google_nativos: 0,
  };
}

const EXT_GOOGLE = new Set(['.gdoc', '.gsheet', '.gslides', '.gdraw', '.gform', '.gjam', '.gsite', '.gmap', '.gtable', '.gscript']);

// El mismo texto en estado_servidor y en indexar_carpeta.
export function avisoGoogleNativos(n) {
  return `${n} documento(s) de Google Docs, Hojas o Presentaciones (.gdoc, .gsheet, .gslides): en la ` +
    'carpeta solo hay un acceso directo y el texto vive en la nube de Google, así que RobinSearch no ' +
    'puede leerlos. Para que entren en las búsquedas, el abogado tiene que descargarlos en la misma ' +
    'carpeta como Word, Excel o PDF (en Google: Archivo → Descargar); ';
}

// iCloud deja «.Demanda.pdf.icloud» en lugar del fichero mientras no se descarga.
const RE_ICLOUD = /^\.(.+)\.icloud$/i;

export { esMarcadorDeNube, necesitaTraerse } from './nube.js';

// Errores que NO son un fallo de RobinSearch sino del fichero o de la nube del abogado. No
// disparan aviso técnico (bootstrap.js filtra por estos prefijos), pero sí se cuentan y se
// explican en `estado_servidor` con lo que hay que hacer.
const CODIGOS_NUBE = new Set(['ETIMEDOUT', 'EHOSTDOWN', 'EHOSTUNREACH', 'ENOTCONN', 'ENETDOWN', 'ETIME']);

// Disco lleno: no es un problema de un fichero, es del equipo, y seguir intentando ficheros uno
// a uno solo hace daño (el propio OCR escribe temporales). Ver `cortarPorDisco`.
const CODIGOS_DISCO = new Set(['ENOSPC', 'EDQUOT']);

export function claseDeError(err, plataforma = process.platform) {
  const code = String(err?.code || '');
  if (CODIGOS_DISCO.has(code)) return 'disco';
  if (CODIGOS_NUBE.has(code)) return 'nube';
  // Windows: los errores propios de OneDrive (cliente cerrado o en pausa, sin conexión, descarga
  // bloqueada en «Descargas automáticas de archivos») no tienen traducción en libuv y llegan como
  // UNKNOWN. Hasta la 1.12.7 salían como «error de indexado», con aviso técnico, y el documento
  // no se volvía a intentar nunca; son un «sin descargar» y se reintentan (nube.js).
  if (plataforma === 'win32' && code === 'UNKNOWN') return 'nube';
  if (code === 'ENOENT') return 'desaparecido';
  return null;
}

// Windows: el antivirus —o la otra ventana de Claude— tiene abierto medio segundo un fichero
// NUESTRO (el índice, el registro, los vectores) y el renombrado atómico acaba en EPERM/EBUSY
// pese a los reintentos de persistencia.js. Eso NO es un defecto del documento del abogado: el
// 22-sep-2026 un .xlsx sano de un despacho salió como «1 fichero con error», con su aviso
// técnico, y se quedó fuera del índice. Se distingue por la RUTA del fichero que estaba ocupado.
export function esIndiceOcupado(err) {
  if (!OCUPADO.has(String(err?.code || ''))) return false;
  for (const p of [err?.path, err?.dest]) {
    if (p && rutas.dentroDe(String(p), config.dataDir)) return true;
  }
  return false;
}

// Identidad de una carpeta para no recorrerla dos veces (enlace o junction que apunta hacia
// arriba: sin esto, un bucle infinito). dev+ino; donde el sistema no da inodo (0, algunos
// recursos de red y FAT), la ruta real.
function identidadCarpeta(dir) {
  try {
    const st = fs.statSync(dir, { bigint: true });
    if (st.ino && st.ino !== 0n) return `${st.dev}:${st.ino}`;
  } catch {
    return null;
  }
  try {
    return `r:${rutas.claveRuta(fs.realpathSync.native(dir))}`;
  } catch {
    return null;
  }
}

// Recorre recursivamente una carpeta y devuelve rutas absolutas de ficheros soportados.
// Ignora directorios ocultos y el propio directorio de datos por si estuviera anidado.
function* walk(dir, ilegibles = null, cuenta = nuevaCuentaRecorrido(), visitadas = new Set()) {
  if (esCarpetaDeEscritos(dir)) return;
  const anotarIlegible = (err) => {
    if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') {
      ilegibles?.push({ carpeta: dir, motivo: String(err?.code || err) });
    }
  };
  const id = identidadCarpeta(dir);
  // Si la carpeta no se puede resolver (una unidad de red caída da ENOENT), es ILEGIBLE, no vacía:
  // sin apuntarla, el indexado la daba por vacía y retiraba sus documentos del índice (27-nov,
  // test-red). Un enlace a otro expediente se salta; si sube a una carpeta ya recorrida, cuenta
  // como bucle. Un destino rechazado NUNCA se apunta como visitado: si no, la carpeta legítima a
  // la que apunta se saltaría luego como «bucle» y sus documentos saldrían del índice (Codex, 2.ª
  // ronda de la fusión).
  let error = null;
  if (!dentroDelExpedienteEnDisco(dir, { carpeta: true, alError: (err) => { error = err; } })) {
    if (error) ilegibles?.push({ carpeta: dir, motivo: String(error?.code || error) });
    else if (id && visitadas.has(id)) cuenta.bucles_evitados += 1;
    return;
  }
  if (id) {
    if (visitadas.has(id)) {
      cuenta.bucles_evitados += 1;
      return;
    }
    visitadas.add(id);
  }
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    // Una subcarpeta ilegible a mitad del recorrido no puede pasar en silencio: sobre una
    // unidad de red que se cae (o una carpeta que otro usuario tiene bloqueada) el índice
    // quedaría incompleto y la búsqueda diría "no hay nada" sobre documentos que sí existen.
    log.warn('No se pudo leer directorio', { dir, err: String(err) });
    if (ilegibles) ilegibles.push({ carpeta: dir, motivo: String(err?.code || err) });
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) {
      const nube = entry.name.match(RE_ICLOUD);
      if (nube && isSupported(nube[1])) cuenta.no_descargados += 1;
      continue;
    }
    const full = path.join(dir, entry.name);
    if (rutas.dentroDe(full, config.dataDir) || esCarpetaDeEscritos(full)) continue;
    const tipo = tipoReal(full, entry, cuenta);
    if (tipo === 'carpeta') {
      yield* walk(full, ilegibles, cuenta, visitadas);
    } else if (tipo === 'fichero') {
      if (isSupported(full)) {
        if (dentroDelExpedienteEnDisco(full, { alError: anotarIlegible })) yield full;
      }
      else anotarFormatoFuera(cuenta, full);
    }
  }
}

// Los ficheros que no son documentos (temporales de Office, ejecutables, bases de datos del
// programa de gestión) no le interesan a nadie: solo se anotan las extensiones que PODRÍAN ser
// un documento del expediente y hoy no se leen.
const EXT_NO_DOCUMENTO = new Set([
  '.exe', '.dll', '.sys', '.msi', '.bat', '.cmd', '.sh', '.lnk', '.url', '.ini', '.log', '.tmp',
  '.db', '.sqlite', '.dat', '.bak', '.lock', '.ds_store', '.thumbs', '.part', '.crdownload',
  '.js', '.css', '.map', '.woff', '.woff2', '.ttf', '.otf', '.mp3', '.mp4', '.mov', '.avi', '.wav',
]);
const MAX_FORMATOS_FUERA = 12;      // los que se enseñan
const MAX_FORMATOS_CONTADOS = 20000; // los que se cuentan: todos en la práctica (tope de seguridad)
const formatosDistintos = new WeakMap(); // cuenta del recorrido → extensiones distintas anotadas

// Los 12 más frecuentes, con la extensión como desempate: el mismo árbol da siempre el mismo
// resumen, recorra en el orden que recorra (Codex, 2-dic-2026).
export function recortarFormatos(fuera) {
  const top = Object.entries(fuera || {})
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, MAX_FORMATOS_FUERA);
  return Object.fromEntries(top);
}

function anotarFormatoFuera(cuenta, full) {
  if (!cuenta?.formatos_fuera) return;
  const ext = extensionDe(full);
  if (!ext || EXT_NO_DOCUMENTO.has(ext)) return;
  if (EXT_GOOGLE.has(ext)) {
    cuenta.google_nativos = (cuenta.google_nativos || 0) + 1;
    return;
  }
  if (!(ext in cuenta.formatos_fuera)) {
    // Cuántas distintas, sin recorrer el objeto en cada fichero (Codex, 2-dic-2026).
    const n = formatosDistintos.get(cuenta) || 0;
    if (n >= MAX_FORMATOS_CONTADOS) return;
    formatosDistintos.set(cuenta, n + 1);
  }
  cuenta.formatos_fuera[ext] = (cuenta.formatos_fuera[ext] || 0) + 1;
}

// Indexa (o re-indexa) un único fichero. Devuelve el resumen de lo procesado.
//
// Antes de leerlo: se salta si está APARTADO (hizo caer el proceso, o es demasiado grande) y se
// deja la marca de «leyendo este fichero» (diagnostico.js). Si el lector tumba el proceso —
// memoria agotada, un comprimido o un PDF que revienta—, la marca sobrevive y el siguiente
// arranque sabe qué fichero fue. Hasta la 1.4.4 ese fichero tumbaba RobinSearch en CADA
// arranque, para siempre, y nadie sabía cuál era.
export async function indexFile(absPath, { force = false, paralelo = false, desdeNube = false } = {}) {
  if (esCarpetaDeEscritos(absPath)) return { ruta: path.basename(absPath), estado: 'omitido', motivo: 'carpeta_de_escritos' };
  const abs = path.resolve(absPath);
  // Nada entra en el índice si no cuelga de una carpeta configurada AHORA. Un indexado que ya
  // estaba en marcha cuando el abogado quitó la carpeta (o un evento rezagado del vigilante)
  // volvería a meter documentos de un cliente que ya no se vigila.
  if (!rootForPath(abs)) return { ruta: path.basename(abs), estado: 'omitido', motivo: 'fuera_de_carpetas' };
  const rutaReal = destinoDelExpedienteEnDisco(abs);
  if (!rutaReal) return { ruta: logicalPath(abs), estado: 'omitido', motivo: 'fuera_de_expediente' };
  let stat;
  try {
    stat = fs.statSync(rutaReal);
  } catch {
    return { ruta: logicalPath(abs), estado: 'omitido', motivo: 'no_existe' };
  }
  const entry = registry.get(abs);
  const legado = entry && (!entry.rutaReal || entry.verificacionLegada);
  const pendienteNube = legado && (desdeNube || nube.estaPendiente(abs));
  force ||= desdeNube && !legado;
  let vigencia = registry.estadoEnRegistro(abs, stat, rutaReal);
  if (!force && !pendienteNube && vigencia === 'vigente') {
    return { ruta: logicalPath(abs), estado: 'sin_cambios' };
  }

  const porDescargar = () => {
    nube.apuntar(abs, 'sin_descargar');
    return { ruta: logicalPath(abs), estado: 'no_descargado' };
  };
  // La revisión de pendientes solicita la descarga de los marcadores. El barrido continúa.
  if (nube.esMarcadorDeNube(stat) || (legado && nube.sinBloques(stat))) return porDescargar();
  if (pendienteNube || nube.necesitaTraerse(stat)) {
    const traido = await nube.traer(rutaReal);
    if (traido.estado === 'tarde' || traido.estado === 'nube' ||
        (pendienteNube && traido.estado !== 'ok')) return porDescargar();
    if (traido.estado === 'ok') {
      if (destinoDelExpedienteEnDisco(abs) !== rutaReal) {
        return { ruta: logicalPath(abs), estado: 'omitido', motivo: 'fuera_de_expediente' };
      }
      try {
        stat = fs.statSync(rutaReal);
      } catch {
        return { ruta: logicalPath(abs), estado: 'omitido', motivo: 'no_existe' };
      }
      if (legado && nube.sinBloques(stat)) return porDescargar();
      vigencia = registry.estadoEnRegistro(abs, stat, rutaReal);
    } else if (vigencia === 'verificar') return porDescargar();
  }
  if (!force && (vigencia === 'verificar' || (pendienteNube && vigencia === 'vigente'))) {
    const coincide = await registry.verificarRutaRealLegada(abs, registry.get(abs), stat);
    if (coincide === null) return { ruta: logicalPath(abs), estado: 'omitido', motivo: 'huella_pendiente' };
    if (coincide) {
      nube.olvidar(abs);
      return { ruta: logicalPath(abs), estado: 'sin_cambios' };
    }
  } else if (!force && vigencia === 'vigente') {
    nube.olvidar(abs);
    return { ruta: logicalPath(abs), estado: 'sin_cambios' };
  }
  const ext = path.extname(abs).toLowerCase();
  const apartado = cuarentena.estaApartado(abs, stat);
  if (apartado) return { ruta: logicalPath(abs), estado: 'apartado', motivo: apartado.motivo };
  // Ya se intentó leer TAL COMO ESTÁ y no se pudo: no se vuelve a abrir en cada pasada
  // (ilegibles.js). Sale con el mismo código, para que se cuente igual que la primera vez.
  if (!force) {
    const code = noLegibles.recordado(abs, stat);
    if (code) throw Object.assign(new Error('Documento que ya se sabe que no se puede leer'), { code, recordado: true });
  }
  const limite = limiteBytes(ext);
  if (stat.size > limite) {
    cuarentena.apartarPorTamanyo(abs, stat, limite);
    log.warn('Fichero apartado por tamaño', { ext, bytes: stat.size, limite });
    // Si estaba indexado de antes, se retira: lo indexado ya no es lo que hay en el fichero.
    if (registry.get(abs)) await removeFilePath(abs);
    return { ruta: logicalPath(abs), estado: 'apartado', motivo: cuarentena.MOTIVO_TAMANYO };
  }
  const marca = { fichero: abs, ext, bytes: stat.size };
  // En paralelo, la marca cubre solo la LECTURA (que va de una en una, ver `leerEnSerie`): es lo
  // que puede tumbar el proceso por un fichero concreto. Los vectores se calculan en los hilos de
  // embedding, fuera del hilo principal: si uno muere, el pool repite su lote y lo repone.
  if (paralelo) return indexFileSinMarca(abs, { force, marca, rutaReal, stat });
  marcarLectura(marca);
  try {
    return await indexFileSinMarca(abs, { force, rutaReal, stat });
  } finally {
    diagnostico.finFase();
  }
}

function marcarLectura(marca) {
  diagnostico.marcarFase('indexando', marca);
  // Solo pruebas automáticas: simula un lector que tumba el proceso (como un OOM).
  if (process.env.ROBIN_PRUEBA_CAER_EN && path.basename(marca.fichero) === process.env.ROBIN_PRUEBA_CAER_EN) {
    process.kill(process.pid, 'SIGKILL');
  }
}

// Lecturas de fichero de una en una aunque los documentos avancen en paralelo: la marca de
// diagnóstico nombra UN fichero, y leer varios PDF grandes a la vez multiplicaría la memoria.
let _lectura = Promise.resolve();
function leerEnSerie(fn) {
  const turno = _lectura.then(fn, fn);
  _lectura = turno.then(
    () => undefined,
    () => undefined,
  );
  return turno;
}

// ── Contenido repetido ─────────────────────────────────────────────────────────────────────
// Huella del CONTENIDO de un fichero más todo lo que decide qué fragmentos salen de él
// (extensión, troceado, OCR, modelo y versión de RobinSearch, que puede cambiar los lectores).
// Dos ficheros con la misma huella dan los mismos fragmentos y los mismos vectores.
async function huellaDe(abs, rutaReal) {
  const contenido = await sha256De(rutaReal);
  const ajustes = [
    VERSION,
    path.extname(abs).toLowerCase(),
    config.embeddingModel,
    config.embeddingQuantized,
    config.chunkSizeTokens,
    config.chunkOverlapTokens,
    config.maxPagesPerFile,
    MAX_FRAGMENTOS_POR_DOCUMENTO,
    config.ocrEnabled,
    config.ocrLang,
    config.ocrDpi,
    config.ocrMaxPages,
  ].join('|');
  return `${contenido}:${crypto.createHash('sha1').update(ajustes).digest('hex').slice(0, 12)}`;
}

// Huellas de lo que se está indexando AHORA: la segunda copia de un fichero espera a la primera
// en vez de calcular lo mismo a la vez.
const _huellasEnCurso = new Map();

// Un documento ya indexado con esta huella y completo en el índice (o null).
async function origenConHuella(huella, abs) {
  // Primero el propio fichero (misma ruta, otra fecha), después cualquier otra copia.
  const candidatos = registry.conHuella(huella).sort((x, y) => (y[0] === abs) - (x[0] === abs));
  for (const [absOrigen, e] of candidatos) {
    if (!e?.docId || (!e.rutaReal && !(await registry.statDeOrigenLegado(absOrigen, e, { verificar: true })))) continue;
    if (e.numChunks > 0) {
      const cab = store.cabecera(e.docId);
      if (cab && cab.n === e.numChunks) return { abs: absOrigen, entrada: e };
    } else if (absOrigen === abs) {
      return { abs: absOrigen, entrada: e };
    }
  }
  return null;
}

async function indexFileSinMarca(abs, { force, marca = null, rutaReal, stat }) {
  const rutaLogica = logicalPath(abs);
  const root = rootForPath(abs);
  if (!root || destinoDelExpedienteEnDisco(abs) !== rutaReal) {
    return { ruta: rutaLogica, estado: 'omitido', motivo: 'fuera_de_expediente' };
  }

  // El docId que ya tenía (si la clave del registro se reescribió con otra caja, conserva el suyo:
  // con uno nuevo, los fragmentos viejos quedarían en el índice duplicados).
  const docId = registry.get(abs)?.docId || registry.docIdForAbsPath(abs);

  // NO se borra lo indexado antes de extraer (hasta la 1.4.7 sí): si la extracción o el embedding
  // fallan en un reindexado —fichero abierto en Word, unidad de red que se cae—, el documento
  // DESAPARECÍA del índice. Ahora la versión anterior sigue buscable hasta que la nueva está
  // lista, y se sustituye de una vez (store.reemplazarDoc). Como el registro no se actualiza, el
  // fichero sigue «cambiado» y se reintenta en la siguiente pasada.
  const expediente = expedienteForLogicalPath(rutaLogica);

  // Contenido idéntico a algo ya indexado → se reutiliza (salvo reindexado forzado, que es
  // justo para no fiarse de lo que hay). Una huella que no se puede calcular no impide indexar.
  let huella = null;
  if (!force) {
    try {
      huella = await huellaDe(abs, rutaReal);
    } catch {
      huella = null;
    }
  }
  let alTerminarHuella = null;
  if (huella) {
    while (_huellasEnCurso.has(huella)) await _huellasEnCurso.get(huella).catch(() => {});
    _huellasEnCurso.set(huella, new Promise((r) => (alTerminarHuella = r)));
  }
  try {
    if (huella && mismoFichero(rutaReal, stat)) {
      const r = await reutilizar({ abs, rutaReal, stat, huella, docId, root, rutaLogica, expediente });
      if (r) return r;
    }
    return await indexarContenido({ abs, rutaReal, stat, huella, docId, root, rutaLogica, expediente, marca });
  } finally {
    if (huella) {
      _huellasEnCurso.delete(huella);
      alTerminarHuella();
    }
  }
}

function entradaBase({ rutaReal, stat, docId, root, rutaLogica, expediente }) {
  return {
    docId,
    raiz: root?.name ?? null,
    rutaRelativa: rutaLogica,
    rutaReal,
    // Expediente del documento: es el campo por el que se AÍSLA la búsqueda. Se deriva de la
    // carpeta del caso al indexar, se guarda en cada fragmento y se filtra de forma exacta en
    // el índice vectorial (antes de puntuar), no a posteriori en memoria.
    expediente,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    indexedAt: new Date().toISOString(),
  };
}

async function reutilizar({ abs, rutaReal, stat, huella, docId, root, rutaLogica, expediente }) {
  const origen = await origenConHuella(huella, abs);
  if (!origen) return null;
  const e = origen.entrada;
  const base = { ...entradaBase({ rutaReal, stat, docId, root, rutaLogica, expediente }), numPages: e.numPages ?? null, huella };
  if (!(e.numChunks > 0)) {
    // El mismo fichero, sin cambios de contenido (solo la fecha): ni texto antes ni ahora.
    if (!escritor.confirmar()) return { ruta: rutaLogica, estado: 'omitido', motivo: 'solo_lectura' };
    registry.set(abs, { ...base, numChunks: 0, sinOcr: Boolean(e.sinOcr) });
    if (e.sinOcr) state.ficherosSinOcr.add(rutaLogica);
    return { ruta: rutaLogica, estado: e.sinOcr ? 'sin_ocr' : 'vacio', reutilizado: true };
  }
  // Mismo fichero con otra fecha (una sincronización de OneDrive que solo la toca) o una copia en
  // otra ruta: se reescriben sus fragmentos con la ruta, el expediente y la fecha de ESTE fichero.
  if (!escritor.confirmar()) return { ruta: rutaLogica, estado: 'omitido', motivo: 'solo_lectura' };
  const n = await store.copiarDoc(e.docId, docId, {
    fichero: path.basename(abs),
    rutaRelativa: rutaLogica,
    raiz: root?.name ?? null,
    expediente,
    rutaReal,
    huella,
    fechaModificacion: stat.mtime.toISOString(),
    fechaOrigenLegado: async () => (await registry.statDeOrigenLegado(origen.abs, e))?.mtime.toISOString(),
  });
  if (n === null) return null;
  if (!mismoFichero(rutaReal, stat)) delete base.huella;
  state.ficherosSinOcr.delete(rutaLogica);
  registry.set(abs, { ...base, numChunks: n, sinOcr: false });
  return { ruta: rutaLogica, estado: 'indexado', chunks: n, reutilizado: true };
}

async function indexarContenido({ abs, rutaReal, stat, huella, docId, root, rutaLogica, expediente, marca }) {
  const leer = () =>
    extractFile(abs, {
      maxPages: config.maxPagesPerFile,
      rutaReal,
    });
  const { pages, sinOcr, numPages } = marca
    ? await leerEnSerie(async () => {
        marcarLectura(marca);
        try {
          return await leer();
        } finally {
          diagnostico.finFase();
        }
      })
    : await leer();

  if (!mismoFichero(rutaReal, stat)) {
    return { ruta: rutaLogica, estado: 'omitido', motivo: 'fichero_cambiado' };
  }
  const baseEntry = { ...entradaBase({ rutaReal, stat, docId, root, rutaLogica, expediente }), numPages };

  // La huella solo se guarda si el fichero no ha cambiado mientras se leía.
  const conHuella = () => (huella && mismoFichero(rutaReal, stat) ? { huella } : {});

  if (sinOcr) {
    if (!escritor.confirmar()) return { ruta: rutaLogica, estado: 'omitido', motivo: 'solo_lectura' };
    await store.deleteByDoc(docId);
    state.ficherosSinOcr.add(rutaLogica);
    registry.set(abs, { ...baseEntry, ...conHuella(), numChunks: 0, sinOcr: true });
    log.warn('PDF sin OCR (no legible), omitido del índice', { ruta: rutaLogica });
    return { ruta: rutaLogica, estado: 'sin_ocr' };
  }

  state.ficherosSinOcr.delete(rutaLogica);

  let chunks = chunkPages(pages, {
    chunkSizeTokens: config.chunkSizeTokens,
    chunkOverlapTokens: config.chunkOverlapTokens,
  });
  if (chunks.length > MAX_FRAGMENTOS_POR_DOCUMENTO) {
    log.warn('Documento con más fragmentos que el tope: se indexa hasta el tope', {
      fragmentos: chunks.length,
      tope: MAX_FRAGMENTOS_POR_DOCUMENTO,
    });
    chunks = chunks.slice(0, MAX_FRAGMENTOS_POR_DOCUMENTO);
  }

  if (chunks.length === 0) {
    if (!escritor.confirmar()) return { ruta: rutaLogica, estado: 'omitido', motivo: 'solo_lectura' };
    await store.deleteByDoc(docId);
    registry.set(abs, { ...baseEntry, ...conHuella(), numChunks: 0, sinOcr: false });
    return { ruta: rutaLogica, estado: 'vacio' };
  }

  const vectors = await embedPassages(chunks.map((c) => c.text));

  const fichero = path.basename(abs);
  const fechaModificacion = stat.mtime.toISOString();
  const items = chunks.map((c, i) => ({
    chunkId: c.chunkId,
    vector: vectors[i],
    metadata: {
      texto: c.text,
      fichero,
      rutaRelativa: rutaLogica,
      raiz: root?.name ?? null,
      expediente,
      rutaReal,
      huella,
      pagina: c.page,
      fechaModificacion,
    },
  }));

  // Justo antes de escribir: ¿sigue siendo esta la instancia que escribe? (escritor.js)
  if (!escritor.confirmar()) return { ruta: rutaLogica, estado: 'omitido', motivo: 'solo_lectura' };
  await store.reemplazarDoc(docId, items);
  registry.set(abs, { ...baseEntry, ...conHuella(), numChunks: chunks.length, sinOcr: false });

  return { ruta: rutaLogica, estado: 'indexado', chunks: chunks.length };
}

// Elimina un fichero del índice (invocado por el watcher al borrarse un fichero).
export async function removeFilePath(absPath) {
  const abs = path.resolve(absPath);
  const rutaLogica = logicalPath(abs);
  if (!escritor.confirmar()) return { ruta: rutaLogica, estado: 'omitido', motivo: 'solo_lectura' };
  const entry = registry.remove(abs);
  noLegibles.olvidar(abs);
  state.ficherosSinOcr.delete(rutaLogica);
  if (entry) await store.deleteByDoc(entry.docId);
  return { ruta: rutaLogica, estado: 'eliminado' };
}

// Indexa una o varias carpetas (incremental salvo `force`). Por defecto, todas las raíces
// configuradas. Actualiza el estado runtime.
function respirar() {
  return new Promise((r) => setImmediate(r));
}

// Indexados en curso en ESTE proceso (el inicial del arranque, el que pide la app, el
// re-escaneo de una carpeta de red). El canal de control lo usa para poner en cola lo que pida
// la app en vez de lanzar un segundo indexado encima del primero.
let _enCurso = 0;
const _alTerminar = new Set();

export function indexandoAhora() {
  return _enCurso > 0;
}

export function alTerminarIndexado(fn) {
  _alTerminar.add(fn);
  return () => _alTerminar.delete(fn);
}

// ¿Esperar a que termine algún documento antes de empezar otro? Sin hilos, siempre (en serie,
// como siempre). Con hilos: como mucho dos documentos por hilo en marcha y no más de dos lotes por
// hilo esperando. Leer por delante de lo que se puede calcular solo llenaría la memoria de textos.
function hayQueEsperar(enMarcha) {
  const carga = cargaEmbedding();
  if (!carga) return true;
  return enMarcha >= carga.hilos * 2 + 1 || carga.pendientes >= carga.hilos * carga.lote * 2;
}

// Orden del indexado: lo que más pronto sirve al abogado, primero.
//   0 escritos, correos, PDF y presentaciones · 1 hojas de cálculo · 2 comprimidos
//   3 imágenes (siempre OCR, lo más lento por documento)
// y dentro de cada grupo, lo modificado más recientemente antes. Los PDF escaneados no se pueden
// distinguir sin leerlos; van con los demás PDF.
const PRIORIDAD_EXT = new Map([
  ...['.xlsx', '.xls', '.xlsm', '.ods', '.fods', '.csv', '.tsv'].map((e) => [e, 1]),
  ...['.zip', '.rar', '.7z'].map((e) => [e, 2]),
  ...['.jpg', '.jpeg', '.png', '.tiff', '.tif', '.bmp', '.gif', '.heic', '.heif'].map((e) => [e, 3]),
]);

async function planificar(files, force = false) {
  const orden = [];
  let bytesPendientes = 0;
  // Bytes pendientes POR EXTENSIÓN: con ellos, el tiempo restante se estima en FRAGMENTOS (el
  // trabajo de verdad) y no en bytes. Un .docx de 37 KB puede llevar dentro el mismo texto que
  // un .txt de 3 KB: contando bytes, el mismo trabajo parece diez veces más.
  const pendientesPorExt = new Map();
  let t = Date.now();
  for (const abs of files) {
    let stat = null;
    try {
      const rutaReal = fs.realpathSync.native(abs);
      const st = fs.statSync(rutaReal);
      const estado = registry.estadoEnRegistro(abs, st, rutaReal);
      const verificar = !force && estado === 'verificar';
      const pendiente = force || estado !== 'vigente';
      stat = { size: st.size, mtimeMs: st.mtimeMs, pendiente, verificar };
      if (pendiente) {
        bytesPendientes += st.size;
        const ext = path.extname(abs).toLowerCase();
        pendientesPorExt.set(ext, (pendientesPorExt.get(ext) || 0) + st.size);
      }
    } catch {
      /* desaparecido: indexFile lo dirá */
    }
    orden.push({ abs, stat, prioridad: PRIORIDAD_EXT.get(path.extname(abs).toLowerCase()) ?? 0 });
    if (Date.now() - t > 30) {
      await respirar();
      t = Date.now();
    }
  }
  // El trabajo nuevo avanza antes de las verificaciones legadas, incluso sin hilos de embedding.
  orden.sort((a, b) => Number(Boolean(a.stat?.verificar)) - Number(Boolean(b.stat?.verificar)) ||
    a.prioridad - b.prioridad || (b.stat?.mtimeMs ?? 0) - (a.stat?.mtimeMs ?? 0));
  return { orden, bytesPendientes, pendientesPorExt };
}

// Tiempo restante estimado, con el ritmo MEDIDO en este indexado.
//
// EN FRAGMENTOS, NO EN BYTES (21-sep-2026). Antes se estimaba proyectando bytes de fichero: en un
// despacho de verdad eso se equivoca por mucho, porque los bytes de un fichero no dicen cuánto
// trabajo lleva dentro. Un .docx es un ZIP con su andamiaje XML —37 KB para 3 KB de texto— y un
// .txt es texto puro; a igualdad de bytes, el .txt da diez veces más fragmentos que embeber. Con
// el lote de prueba del 21-sep la estimación decía «8 minutos» cuando iban a ser cuarenta.
//
// Ahora se cuenta lo que de verdad cuesta: FRAGMENTOS embebidos por segundo. Lo que queda se
// estima aprendiendo, DURANTE esta misma pasada, cuántos fragmentos sale por byte de cada
// extensión (.docx, .pdf, .txt…), y aplicando esa proporción a los bytes que faltan de cada una.
// Un documento reutilizado (mismo contenido que otro ya indexado) no cuenta como trabajo: no se
// vuelve a embeber.
//
// Sigue siendo aproximado y se dice: un PDF escaneado pasa por OCR y tarda mucho más que sus
// fragmentos, y la primera pasada de un ordenador cargado va más lenta que la siguiente.
// Cuánto TEXTO lleva dentro un byte de cada formato, aproximadamente. Un .docx es un ZIP con su
// andamiaje XML (unos 37 KB para 3,5 KB de texto: 0,10); un .txt es texto puro (1,0); un PDF
// arrastra fuentes y estructura (0,25). Sirve para estimar el trabajo de un formato del que
// TODAVÍA no ha terminado ningún documento en esta pasada; en cuanto termina alguno, manda lo
// medido y esta tabla deja de usarse para él. Medido sobre documentos reales el 21-sep-2026.
const TEXTO_POR_BYTE = new Map([
  ['.txt', 1], ['.md', 1], ['.csv', 0.9], ['.tsv', 0.9], ['.json', 0.6], ['.eml', 0.5],
  ['.html', 0.4], ['.htm', 0.4], ['.rtf', 0.3], ['.pdf', 0.25], ['.doc', 0.2], ['.odt', 0.15],
  ['.docx', 0.1], ['.pptx', 0.08], ['.ppt', 0.1], ['.xlsx', 0.05], ['.xls', 0.05], ['.msg', 0.3],
]);
// Lo que no está en la tabla: ni lo más denso ni lo más hueco. Las imágenes y los escaneados van
// por OCR, que no se parece a nada de esto: ahí la estimación es la que es, y por eso se dice
// siempre que es aproximada.
const TEXTO_POR_BYTE_DEFECTO = 0.3;
const densidad = (ext) => TEXTO_POR_BYTE.get(ext) ?? TEXTO_POR_BYTE_DEFECTO;

export function nuevaEta(bytesTotales, pendientesPorExt = new Map(), ahora = () => Date.now()) {
  const t0 = ahora();
  const hechoPorExt = new Map();   // ext -> { bytes, fragmentos }
  let bytesHechos = 0;
  let fragmentosHechos = 0;
  let ficheros = 0;
  return {
    hecho(bytes, fragmentos = 0, ext = '') {
      const b = bytes || 0;
      bytesHechos += b;
      fragmentosHechos += fragmentos || 0;
      ficheros += 1;
      const acc = hechoPorExt.get(ext) || { bytes: 0, fragmentos: 0 };
      acc.bytes += b;
      acc.fragmentos += fragmentos || 0;
      hechoPorExt.set(ext, acc);
    },
    estimar() {
      const s = (ahora() - t0) / 1000;
      if (!bytesTotales || ficheros < 3 || s < 10) return {};
      // Sin un solo fragmento embebido (todo reutilizado o ilegible) no hay ritmo que medir:
      // se cae al cálculo por bytes de siempre, que para eso vale.
      if (fragmentosHechos <= 0) {
        if (bytesHechos <= 0) return {};
        const eta = Math.round((s * Math.max(0, bytesTotales - bytesHechos)) / bytesHechos);
        return { eta_segundos: eta, eta: textoEta(eta) };
      }
      // Ritmo global medido en «bytes de texto» (byte de fichero × densidad del formato), que sí
      // es comparable entre formatos: así lo aprendido con .docx sirve para estimar los .txt que
      // faltan, que es justo lo que antes salía diez veces mal.
      let unidadesHechas = 0;
      for (const [ext, v] of hechoPorExt) unidadesHechas += v.bytes * densidad(ext);
      const porUnidad = fragmentosHechos / Math.max(1, unidadesHechas);
      let fragmentosRestantes = 0;
      for (const [ext, bytesDeEsaExt] of pendientesPorExt) {
        const visto = hechoPorExt.get(ext);
        const restantes = Math.max(0, bytesDeEsaExt - (visto?.bytes || 0));
        if (!restantes) continue;
        // Si de ese formato ya ha terminado algo, manda lo MEDIDO. Si no, la densidad de la
        // tabla, puesta en la misma moneda con el ritmo global.
        fragmentosRestantes += visto && visto.bytes > 0 && visto.fragmentos > 0
          ? restantes * (visto.fragmentos / visto.bytes)
          : restantes * densidad(ext) * porUnidad;
      }
      const porSegundo = fragmentosHechos / s;
      const eta = Math.round(fragmentosRestantes / porSegundo);
      return { eta_segundos: eta, eta: textoEta(eta) };
    },
  };
}

function textoEta(seg) {
  if (seg < 60) return 'menos de un minuto (estimación)';
  const min = Math.round(seg / 60);
  if (min < 90) return `unos ${min} min (estimación)`;
  const h = seg / 3600;
  return `unas ${h < 10 ? h.toFixed(1).replace('.', ',') : Math.round(h)} h (estimación)`;
}

export async function indexFolder(opciones = {}) {
  _enCurso += 1;
  try {
    return await indexFolderSinContar(opciones);
  } finally {
    _enCurso -= 1;
    if (_enCurso === 0) {
      setImmediate(() => {
        for (const fn of _alTerminar) {
          try {
            fn();
          } catch {
            /* un observador roto no rompe el indexado */
          }
        }
      });
    }
  }
}

async function indexFolderSinContar({ folders, force = false, onProgress, reconciliarBorrados = false, soloSiCambia = false } = {}) {
  // Una sola instancia escribe en el índice (escritor.js): Claude arranca el servidor dos veces
  // y dos indexados a la vez sobre el mismo directorio de datos se pisarían.
  if (!escritor.soyEscritor() && !escritor.adquirir()) {
    // Con código: para quien llama esto NO es un fallo, es que indexa la otra ventana de Claude
    // (el repaso periódico lo daba por «Fallo en el re-escaneo» y llenaba el informe técnico).
    throw Object.assign(
      new Error(
        'Otra instancia de RobinSearch (por ejemplo, otra ventana de Claude) está indexando ahora ' +
          'mismo. Vuelve a intentarlo en unos segundos.',
      ),
      { code: 'ROBIN_OTRA_INSTANCIA' },
    );
  }
  // Escritas como las escribe el recorrido de la raíz: «indexar_carpeta» con otra caja u otra
  // forma Unicode metía cada documento dos veces en el registro.
  const roots = folders
    ? (Array.isArray(folders) ? folders : [folders]).map((f) => canonizarRuta(f))
    : config.watchedFolders;
  if (!roots || roots.length === 0) {
    throw new Error('No hay carpetas de expedientes configuradas (ROBIN_FOLDER / ROBIN_FOLDERS).');
  }

  const resumen = {
    carpetas: roots,
    indexados: 0,
    sinCambios: 0,
    sinOcr: 0,
    omitidos: 0,
    apartados: 0,
    eliminados: 0,
    errores: 0,
    fragmentosNuevos: 0,
  };

  // Una carpeta ILEGIBLE no es una carpeta vacía. Si la unidad de red está desconectada o la
  // sesión de Windows ha perdido las credenciales del recurso, `walk` no encuentra nada y
  // antes devolvíamos "0 documentos" — que el abogado lee como "aquí no hay expediente".
  // Se distingue de forma explícita.
  // La app y Claude tienen que saber AL INSTANTE que ha empezado algo: lo que sigue (comprobar
  // las carpetas y contar lo que hay) puede tardar.
  setIndexando({ fase: 'buscando', procesados: 0, total: 0, encontrados: 0, carpeta: roots[0] ?? null, carpetas: roots, ficheroActual: null });
  await respirar();

  // Carpetas que ya no existen: se apartan y se dicen UNA vez, en claro y con lo que hay que
  // hacer, en vez de repetir el mismo ENOENT en cada pasada (correo de Eduardo, 19-sep-2026).
  ausentes.revisar({ forzar: true });

  const accesibles = [];
  for (const root of roots) {
    if (ausentes.estaAusente(root)) {
      (resumen.carpetas_ausentes ??= []).push({
        carpeta: root,
        motivo: 'ya_no_existe',
        detalle:
          'Esta carpeta está configurada pero ya no existe en el ordenador (se ha movido, se ha ' +
          'renombrado o estaba en un disco que no está conectado). RobinSearch la ha apartado: no ' +
          'la vigila ni la indexa, y no volverá a dar error por ella. Vuelve a mirarla sola cada ' +
          'pocos minutos por si reaparece. Para arreglarlo, quítala o corrige su ruta en la app de ' +
          'RobinSearch; lo que hubiera indexado de ella sigue disponible hasta que se quite.',
      });
      continue;
    }
    try {
      fs.readdirSync(root);
      accesibles.push(root);
    } catch (err) {
      const enRed = esRutaDeRed(root);
      const code = err?.code;
      (resumen.carpetas_inaccesibles ??= []).push({
        carpeta: root,
        ubicacion: enRed ? 'red' : 'local',
        motivo:
          code === 'ENOENT' ? 'no_existe'
          : code === 'EACCES' || code === 'EPERM' ? 'sin_permiso'
          : String(code || err),
        detalle: enRed
          ? 'No se puede leer la carpeta de red. Comprueba que la unidad sigue conectada en el ' +
            'Explorador y que la sesión tiene credenciales sobre ese recurso.'
          : 'No se puede leer la carpeta. Comprueba que sigue existiendo y que tienes permiso.',
      });
      log.error('Carpeta de expedientes inaccesible', { carpeta: root, err: String(err) });
    }
  }

  // Contar lo que hay puede llevar decenas de segundos (miles de ficheros, iCloud, un disco
  // externo). Antes se contaba de un tirón y sin soltar el proceso: ni la app ni Claude sabían
  // nada hasta el final (15-sep-2026: ~30 s de pantalla quieta tras elegir carpeta).
  // Ahora se va diciendo cuántos lleva, y se suelta el proceso cada poco para que el aviso
  // salga de verdad.
  const files = [];
  const ilegibles = [];
  const cuenta = nuevaCuentaRecorrido();
  const causas = new Map();
  const buscando = (carpeta) =>
    setIndexando({
      fase: 'buscando',
      procesados: 0,
      total: 0,
      encontrados: files.length,
      carpeta,
      carpetas: accesibles,
      ficheroActual: null,
    });
  for (const root of accesibles) {
    buscando(root);
    await respirar();
    let desde = Date.now();
    for (const f of walk(root, ilegibles, cuenta)) {
      files.push(f);
      if (Date.now() - desde > 150) {
        buscando(root);
        await respirar();
        desde = Date.now();
      }
    }
  }
  if (ilegibles.length) resumen.subcarpetas_ilegibles = ilegibles;
  cuenta.formatos_fuera = recortarFormatos(cuenta.formatos_fuera);
  // `formatos_fuera` es un objeto, no un contador: se mira aparte (si no, un despacho con 300
  // .pages y nada más no veía el aviso).
  const hayCuenta = Object.values(cuenta).some((n) => typeof n === 'number' && n > 0)
    || Object.keys(cuenta.formatos_fuera || {}).length > 0;
  if (hayCuenta) resumen.no_indexables = cuenta;
  setIndexando({ fase: 'indexando', procesados: 0, total: files.length, ficheroActual: null, carpeta: null, carpetas: accesibles });
  await respirar();
  const { orden, bytesPendientes, pendientesPorExt } = await planificar(files, force);
  // Cuántos documentos hay que leer de verdad en esta pasada y cuántos quedan (seguimiento.js):
  // 9-nov-2026, Fernando (114.800 documentos, 3.960 indexados tras un fin de semana) — nadie supo
  // que la pasada estaba parada hasta que Juan fue a verlo. Solo cifras: ni nombres ni rutas.
  resumen.a_indexar = orden.reduce((n, o) => n + (o.stat?.pendiente ? 1 : 0), 0);
  resumen.pendientes = resumen.a_indexar;
  const eta = nuevaEta(bytesPendientes, pendientesPorExt);
  // Con trabajo de verdad por delante, que los hilos de embedding (si los hay) estén arrancando
  // antes de repartir: decide si los documentos van de uno en uno o varios a la vez.
  if (bytesPendientes > 0 || orden.some((f) => f.stat?.pendiente)) await prepararHilos();

  const enVuelo = new Set();
  let empezados = 0;
  let terminados = 0;
  const procesar = async (abs, stat) => {
    let fragmentosDelFichero = 0;
    try {
      const r = await indexFile(abs, { force, paralelo: Boolean(cargaEmbedding()) });
      // Lo que ha costado de verdad: los fragmentos EMBEBIDOS. Un documento reutilizado copia
      // vectores que ya estaban, así que como trabajo no cuenta.
      if (r.estado === 'indexado' && !r.reutilizado) fragmentosDelFichero = r.chunks || 0;
      if (r.estado === 'indexado') {
        resumen.indexados += 1;
        resumen.fragmentosNuevos += r.chunks || 0;
        nube.olvidar(abs);
        noLegibles.olvidar(abs);
      } else if (r.estado === 'sin_cambios') {
        resumen.sinCambios += 1;
        if (stat?.verificar) resumen.a_indexar -= 1;
      } else if (r.estado === 'sin_ocr') resumen.sinOcr += 1;
      else if (r.estado === 'apartado') resumen.apartados += 1;
      else if (r.estado === 'no_descargado') {
        (resumen.no_indexables ??= nuevaCuentaRecorrido()).no_descargados += 1;
        resumen.omitidos += 1;
      } else resumen.omitidos += 1;
      if (r.reutilizado) resumen.reutilizados = (resumen.reutilizados || 0) + 1;
    } catch (err) {
      const clase = claseDeError(err);
      // Desapareció entre el recorrido y la lectura (el abogado lo movió o lo borró mientras se
      // indexaba): no es un error, es la vida normal de una carpeta de trabajo.
      if (clase === 'desaparecido' && !fs.existsSync(abs)) {
        resumen.omitidos += 1;
        resumen.desaparecidos = (resumen.desaparecidos || 0) + 1;
        return;
      }
      // La nube no entrega el contenido: se cuenta como «sin descargar», no como fallo nuestro.
      // Y se apunta para pedir la descarga y volver a mirar: que no lo entregue HOY no puede
      // dejar al abogado sin ese documento para siempre (nube.js).
      if (clase === 'nube') {
        nube.apuntar(abs, 'sin_descargar');
        (resumen.no_indexables ??= nuevaCuentaRecorrido()).no_descargados += 1;
        resumen.omitidos += 1;
        return;
      }
      // Vacío o a ceros. En Windows es lo único que se ve de un fichero de OneDrive que aún no ha
      // bajado (allí `stat` no distingue el marcador): 72 en un solo despacho el 21-sep. Se trata
      // igual —descarga y reintento—, y si después de un día sigue a cero, es que está vacío.
      if (err?.code === 'ROBIN_FICHERO_VACIO') {
        const ni = (resumen.no_indexables ??= nuevaCuentaRecorrido());
        // Ya se le dio un día y sigue igual: no está en la nube, está vacío o a ceros (copia
        // dañada). Se cuenta como lo que es, sin volver a apuntarlo.
        if (nube.dadoPorVacio(abs) || !nube.apuntar(abs, 'vacio')) ni.vacios = (ni.vacios || 0) + 1;
        else ni.no_descargados += 1;
        resumen.omitidos += 1;
        return;
      }
      // Protegido con contraseña o dañado sin arreglo posible (ya se ha intentado rescatar su
      // texto). No es un error DE RobinSearch, pero tampoco se calla: va a `no_indexables`, que
      // `estado_servidor` explica uno a uno con lo que el abogado puede hacer. «errores» queda
      // para lo que sí hay que arreglar aquí.
      if (err?.code === 'ROBIN_FICHERO_PDF_PROTEGIDO' || err?.code === 'ROBIN_FICHERO_PROTEGIDO') {
        (resumen.no_indexables ??= nuevaCuentaRecorrido()).protegidos += 1;
        resumen.omitidos += 1;
        // El Word o Excel protegido se recuerda (no hay lista de contraseñas que probar para
        // ellos): no se vuelve a abrir en cada pasada hasta que el abogado lo cambie.
        if (err.code === 'ROBIN_FICHERO_PROTEGIDO' && !err.recordado) {
          noLegibles.anotar(abs, null, err.code);
          log.info('Documento protegido con contraseña: no se puede indexar', { ext: extensionDe(abs), bytes: stat?.size ?? null });
        }
        return;
      }
      // Hoy el equipo no tenía memoria para el OCR de este escaneado, o el motor de OCR está en
      // pausa tras varias caídas. No está dañado ni hay nada que arreglar: se deja sin indexar y
      // la siguiente pasada lo vuelve a intentar.
      if (err?.code === 'ROBIN_FICHERO_SIN_MEMORIA' || err?.code === 'ROBIN_OCR_EN_PAUSA') {
        (resumen.no_indexables ??= nuevaCuentaRecorrido()).reintentables =
          ((resumen.no_indexables.reintentables) || 0) + 1;
        resumen.omitidos += 1;
        return;
      }
      // Lo que estaba ocupado es NUESTRO fichero, no el documento. El documento está sano y
      // simplemente no ha llegado a entrar: como no queda en el registro, la pasada siguiente
      // vuelve a intentarlo sola. Contarlo como error mandaba un aviso técnico por un fichero
      // del abogado que no tenía nada (22-sep-2026).
      if (esIndiceOcupado(err)) {
        (resumen.no_indexables ??= nuevaCuentaRecorrido()).reintentables =
          ((resumen.no_indexables.reintentables) || 0) + 1;
        resumen.omitidos += 1;
        log.warn('El índice estaba ocupado al guardar este documento: se reintenta en la pasada siguiente', {
          ext: extensionDe(abs), bytes: stat?.size ?? null, code: String(err.code),
        });
        return;
      }
      if (String(err?.code || '').startsWith('ROBIN_FICHERO_')) {
        (resumen.no_indexables ??= nuevaCuentaRecorrido()).danados += 1;
        resumen.omitidos += 1;
        // Ya avisado en la pasada en que se intentó: ni se vuelve a abrir ni se repite el aviso.
        if (err.recordado) {
          resumen.ilegibles_recordados = (resumen.ilegibles_recordados || 0) + 1;
          return;
        }
        noLegibles.anotar(abs, null, err.code);
        log.warn('Documento que no se ha podido leer', {
          fichero: logicalPath(abs), ext: extensionDe(abs), bytes: stat?.size ?? null, code: String(err.code),
        });
        return;
      }
      // Disco lleno: se corta la pasada entera. Seguir con los otros 900 ficheros solo alarga el
      // problema y llena el disco un poco más (el OCR escribe temporales).
      if (clase === 'disco') {
        // Bandera y no `throw`: quien llama a `procesar` no siempre está esperando su promesa, y
        // un rechazo suelto dispararía un aviso técnico falso. El bucle lo mira y corta.
        resumen.disco_lleno = true;
        log.error('Disco lleno durante el indexado: se corta la pasada', { code: String(err?.code) });
        return;
      }
      resumen.errores += 1;
      // La CAUSA se agrega aquí, no solo en el log: el abogado no va a abrir un fichero de
      // log, y sin causa un "errores: 680" es indiagnosticable desde el chat.
      const causa = normalizarCausa(err);
      const acc = causas.get(causa) || { causa, ficheros: 0, ejemplo: null };
      acc.ficheros += 1;
      if (!acc.ejemplo) acc.ejemplo = logicalPath(abs);
      causas.set(causa, acc);
      // Extensión y tamaño (nunca el nombre) llegan al aviso técnico: sin ellos, «6 ficheros con
      // error» no decía si eran .docx de Word abierto, fotos o ficheros sin descargar de la nube.
      log.error('Error indexando fichero', {
        fichero: logicalPath(abs),
        ext: extensionDe(abs),
        bytes: stat?.size ?? null,
        code: err?.code ? String(err.code) : undefined,
        err: String(err),
      });
    } finally {
      terminados += 1;
      if (stat?.pendiente) {
        eta.hecho(stat.size, fragmentosDelFichero, path.extname(abs).toLowerCase());
        resumen.pendientes = Math.max(0, resumen.pendientes - 1);
      }
    }
    if (onProgress) onProgress(state.progreso, resumen);
  };

  try {
    let ultimoRespiro = Date.now();
    for (const { abs, stat } of orden) {
      // Con hilos de embedding, varios documentos a la vez; pero sin acumular más trabajo del que
      // los hilos pueden despachar (memoria acotada: textos y vectores esperando).
      while (enVuelo.size && (stat?.verificar || hayQueEsperar(enVuelo.size))) await Promise.race(enVuelo);
      // Otra instancia se quedó con el índice mientras esta estaba parada: se corta aquí, sin
      // una escritura más (escritor.js).
      if (!escritor.soyEscritor()) throw errorSinCerrojo();
      // Disco lleno: se para aquí. Seguir con los ficheros que quedan solo llena el disco un poco
      // más (el OCR escribe temporales) y llena el informe de errores que son todos el mismo.
      if (resumen.disco_lleno) throw errorDiscoLleno();
      empezados += 1;
      // Por setIndexando y no asignando `state.progreso` a pelo: así el cambio
      // llega a los observadores (canal de control -> app de escritorio). El
      // efecto sobre el estado es idéntico; lo que se gana es el aviso.
      setIndexando({
        fase: 'indexando',
        // Con documentos en paralelo, «procesados» no puede adelantarse a lo terminado más de lo
        // que hay en marcha; en serie es lo de siempre (el que se está procesando cuenta).
        procesados: Math.min(empezados, terminados + 1),
        total: files.length,
        ficheroActual: logicalPath(abs),
        carpeta: rootForPath(abs)?.path ?? null,
        carpetas: accesibles,
        pendientes: resumen.pendientes,
        ...eta.estimar(),
      });
      // Miles de ficheros sin cambios se despachan sin esperar a nada: sin soltar el proceso de
      // vez en cuando, el canal de la app se quedaría mudo hasta el final.
      if (Date.now() - ultimoRespiro > 150) {
        await respirar();
        ultimoRespiro = Date.now();
      }
      const p = procesar(abs, stat).finally(() => enVuelo.delete(p));
      enVuelo.add(p);
      if (!cargaEmbedding()) await p;
    }
    await Promise.all(enVuelo);
    if (resumen.disco_lleno) throw errorDiscoLleno();

    // Documentos que estaban indexados y ya no están en disco. En carpeta local los retira el
    // watcher al vuelo; en una carpeta de RED no hay evento fiable, así que el re-escaneo
    // periódico también tiene que limpiarlos — o el abogado seguiría encontrando en la
    // búsqueda un escrito que un compañero ya retiró del expediente.
    if (reconciliarBorrados && ilegibles.length === 0) {
      const presentes = new Set(files);
      for (const [abs] of registry.entries()) {
        if (presentes.has(abs)) continue;
        const dentro = accesibles.some((r) => rutas.dentroDe(abs, r));
        if (!dentro) continue;
        try {
          await removeFilePath(abs);
          resumen.eliminados += 1;
        } catch (err) {
          log.error('Error retirando del índice un fichero borrado', { fichero: abs, err: String(err) });
        }
      }
    }

    if (causas.size) {
      resumen.errores_por_causa = [...causas.values()]
        .sort((a, b) => b.ficheros - a.ficheros)
        .slice(0, 5);
    }

    // Un indexado con TODOS los ficheros en error no es un indexado "activo". Se refleja en el
    // estado del servidor, en lugar de dejarlo en 'activo' con 0 documentos —que se lee como
    // "aquí no hay nada"— y se limpia el error solo cuando la pasada sale limpia de verdad.
    if (resumen.errores > 0) {
      const top = resumen.errores_por_causa?.[0];
      setError(
        `El último indexado falló en ${resumen.errores} de ${files.length} fichero(s)` +
          (top ? `. Causa principal (${top.ficheros}): ${top.causa}` : '.'),
      );
    } else if (!resumen.carpetas_inaccesibles && !resumen.subcarpetas_ilegibles) {
      // Una carpeta APARTADA por no existir no deja el servidor en error: ya está dicha en claro
      // en `carpetas_ausentes` y no hay nada roto que arreglar en RobinSearch.
      clearError();
    }
    setActivo();
  } catch (err) {
    // Lo que ya estaba en marcha termina (sin escribir si esta instancia ya no escribe:
    // escritor.confirmar()) antes de dar el indexado por cortado.
    await Promise.allSettled(enVuelo);
    // Pasar a lector no es un fallo del indexado: lo sigue la otra instancia.
    if (err?.code === 'ROBIN_SIN_CERROJO') setActivo();
    else setError(err);
    setUltimoIndexado(resumen);
    throw err;
  }

  // Un repaso que no ha encontrado nada no tapa el resumen del último indexado de verdad (el que
  // enseña estado_servidor): el que sigue al indexado inicial (27-nov).
  // Los avisos de lo que no se puede indexar (protegidos, sin descargar…) también cuentan si han
  // cambiado respecto al resumen que se está enseñando (Codex, 3.ª ronda de la fusión).
  // Con las claves ordenadas: el orden en que el recorrido encuentra los formatos no es un cambio
  // (Codex, 4.ª ronda).
  const canonico = (v) => JSON.stringify(v ?? null, (k, x) => (x && typeof x === 'object' && !Array.isArray(x)
    ? Object.fromEntries(Object.entries(x).sort(([a1], [b1]) => (a1 < b1 ? -1 : a1 > b1 ? 1 : 0)))
    : x));
  const mismosAvisos = canonico(resumen.no_indexables) === canonico(state.ultimoIndexado?.no_indexables);
  const sinNada = !resumen.indexados && !resumen.eliminados && !resumen.errores &&
    !resumen.carpetas_inaccesibles && !resumen.subcarpetas_ilegibles && mismosAvisos;
  if (soloSiCambia && sinNada) return resumen;
  setUltimoIndexado(resumen);
  log[resumen.errores > 0 ? 'error' : 'info']('Indexado completado', resumen);
  return resumen;
}

export default { indexFile, removeFilePath, indexFolder };
