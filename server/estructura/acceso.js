// La misma barrera que obtener_documento, para las herramientas de estructura: solo se sirve un
// documento del expediente activo (o del que se pida), nunca de otro.

import * as store from '../search/store.js';
import * as registry from '../indexer/registry.js';
import * as expedientes from '../expedientes.js';
import { retiradoDelDisco, AVISO_RETIRADO } from '../search/en-disco.js';

// → { ok: true, docId, expediente, entry, chunks } | { ok: false, error, extra }
export async function documentoDelExpediente(args) {
  const docId = args?.doc_id;
  if (!docId) return { ok: false, error: 'Se requiere "doc_id".' };

  const gate = expedientes.exigirExpediente(args?.expediente ?? null, args?.seleccion_id);
  if (!gate.ok) return { ok: false, error: gate.error, extra: gate.extra };
  const expediente = gate.expediente;

  const entry = registry.porDocId(docId);
  if (entry && !expedientes.perteneceA(entry.rutaRelativa, expediente)) {
    return { ok: false, error: expedientes.FUERA_DE_SELECCION, extra: {} };
  }

  const chunks = await store.getDocChunks(docId);
  if (!entry && chunks.length > 0) {
    if (!expedientes.perteneceA(chunks[0].rutaRelativa, expediente)) {
      return { ok: false, error: expedientes.FUERA_DE_SELECCION, extra: {} };
    }
  }
  // Borrado del disco y aún sin retirar del índice: no se sirve (search/en-disco.js), mirado
  // después de leer el índice.
  if (await retiradoDelDisco(docId, chunks[0], expediente)) {
    return { ok: false, error: AVISO_RETIRADO, extra: { doc_id: docId, retirado_del_disco: true } };
  }
  if (chunks.length === 0) {
    if (entry?.sinOcr) {
      return {
        ok: false,
        error:
          'Documento sin texto legible (PDF escaneado o imagen) y aún no procesado por OCR, o con el OCR ' +
          'desactivado: no hay texto del que sacar un índice.',
        extra: { doc_id: docId, sin_ocr: true },
      };
    }
    if (expedientes.esSeleccionDeSubcarpetas(expediente)) return { ok: false, error: expedientes.FUERA_DE_SELECCION, extra: {} };
    return { ok: false, error: 'Documento no encontrado o sin fragmentos indexados.', extra: { doc_id: docId } };
  }
  return { ok: true, docId, expediente, entry, chunks };
}

export default { documentoDelExpediente };
