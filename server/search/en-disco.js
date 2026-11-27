// ¿Sigue en el disco el fichero de un documento indexado? (13-nov-2026, correo de Juan)
//
// El vigilante retira del índice lo que el abogado borra, pero en la MISMA cola que la indexación:
// si en ese momento está con un OCR o recorriendo una carpeta, el borrado espera su turno (una
// carpeta borrada desde Finder siguió «indexada» varios minutos; medido: con 300 documentos
// entrando, más de 15 minutos). Si el abogado saca un documento del expediente por error o por
// confidencialidad, ninguna consulta debe servirlo en ese intervalo. Por eso las herramientas que
// devuelven contenido lo comprueban en el disco al servirlo, DESPUÉS de leer el índice (si se
// borra mientras se lee, tampoco sale).
//
// El destino real tiene que coincidir con el de la versión indexada que se está consultando.

import { statDelArchivoDelExpediente, resolverCarpetasEnDisco } from '../aislamiento-disco.js';
import { logicalPath, expedienteForLogicalPath } from '../config.js';
import * as registry from '../indexer/registry.js';
import * as expedientes from '../expedientes.js';
import { getChunk } from './store.js';

export const AVISO_RETIRADO =
  'No se puede verificar el origen del documento indexado. Puede haberse borrado, movido ' +
  'o cambiado el destino de un enlace. Si sigue en el expediente, vuelve a indexarlo.';

const EN_PARALELO = 32;

// Ruta en disco del documento: la del registro y, para un índice heredado sin entrada en el
// registro, la que se deduce de su ruta lógica («raíz/…») en los metadatos del fragmento.
export function rutaEnDisco(docId, meta = null) {
  try {
    const abs = registry.rutaDeDocId(docId);
    if (abs) return abs;
  } catch {
    /* registro ilegible: se intenta por la ruta lógica */
  }
  const logica = meta?.rutaRelativa ?? meta?.ruta_relativa ?? null;
  if (!logica) return null;
  try {
    return expedientes.rutaAbsoluta(logica);
  } catch {
    return null;
  }
}

function raicesDelAmbito(expediente) {
  if (!expediente) return null;
  return resolverCarpetasEnDisco(expedientes.normalizarSeleccion(expediente)
    .map(expedientes.rutaAbsoluta).filter(Boolean));
}

export async function retiradoDelDisco(docId, meta = null, expediente = null) {
  return comprobarRetirada(docId, meta, raicesDelAmbito(expediente));
}

async function comprobarRetirada(docId, meta, carpetasReales) {
  if (!docId) return false;
  const abs = rutaEnDisco(docId, meta);
  if (!abs) return Boolean(carpetasReales || meta?.rutaRelativa || meta?.ruta_relativa);
  // Los fragmentos con rutaReal acreditan su propio origen. Para los de 1.13 solo
  // se admite la ruta directa con la identidad verificada o un marcador provisional.
  const entry = meta?.rutaReal ? null : registry.porDocId(docId);
  const version = meta ?? entry;
  const logica = version?.rutaRelativa ?? version?.ruta_relativa;
  if (logica && expedienteForLogicalPath(logica).normalize('NFC') !==
      expedienteForLogicalPath(logicalPath(abs)).normalize('NFC')) return true;
  if (version?.rutaReal && (meta || !entry?.verificacionLegada)) {
    return !(await statDelArchivoDelExpediente(abs, carpetasReales, version.rutaReal));
  }
  if (!entry || (entry.rutaReal && entry.rutaReal !== abs)) return true;
  const fragmento = meta === entry ? null : meta;
  // En 1.13 el fragmento carecía de huella. Si ya se ha reindexado, no se puede
  // acreditar la versión anterior con el registro nuevo aunque coincida la fecha.
  if (fragmento && fragmento.huella == null) {
    const vigente = await getChunk(docId, fragmento.chunkId).catch(() => null);
    if (!vigente || vigente.rutaReal || vigente.fechaModificacion !== fragmento.fechaModificacion ||
        vigente.texto !== fragmento.texto) return true;
  }
  const stat = await statDelArchivoDelExpediente(abs, carpetasReales, abs);
  // Sin disco: se sigue sirviendo, salvo lo que ya se sabe cambiado (huella legada discrepante).
  if (stat?.noComprobable) return Boolean(entry?.huellaLegadaDiscrepante);
  if (!stat || (fragmento && !registry.coincideFragmentoLegado(fragmento, entry, stat))) return true;
  return !registry.origenLegadoVisible(abs, entry, stat);
}

// Filtra una lista de objetos con id de documento; una sola comprobación por documento y como
// mucho EN_PARALELO a la vez. `metaDe(item)` da los metadatos para la ruta lógica de respaldo.
export async function soloEnDisco(items, clave = 'doc_id', metaDe = (it) => it?.metadata ?? it, expediente = null) {
  const porDoc = new Map();
  for (const it of items) {
    const id = it?.[clave];
    if (id && !porDoc.has(id)) porDoc.set(id, metaDe(it));
  }
  const fuera = new Set();
  const ids = [...porDoc.keys()];
  const carpetasReales = ids.length ? raicesDelAmbito(expediente) : null;
  for (let i = 0; i < ids.length; i += EN_PARALELO) {
    const tramo = ids.slice(i, i + EN_PARALELO);
    const r = await Promise.all(tramo.map((id) => comprobarRetirada(id, porDoc.get(id), carpetasReales)));
    tramo.forEach((id, k) => r[k] && fuera.add(id));
  }
  const out = items.filter((it) => !fuera.has(it?.[clave]));
  return { items: out, retirados: items.length - out.length, documentosRetirados: fuera.size };
}

export default { retiradoDelDisco, soloEnDisco, rutaEnDisco, AVISO_RETIRADO };
