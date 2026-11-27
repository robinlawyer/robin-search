// listar_documentos_indexados — lista los ficheros indexados de UN expediente con sus
// metadatos. Solo lectura. Aislado por expediente, igual que buscar_documentos.

import { expedienteForLogicalPath } from '../config.js';
import { rutas } from '../rutas.js';
import * as registry from '../indexer/registry.js';
import { ok, fail } from './util.js';
import * as expedientes from '../expedientes.js';
import { ensureAuthorized, authPromptResult } from '../auth/oauth.js';
import { soloEnDisco } from '../search/en-disco.js';

export const definition = {
  name: 'listar_documentos_indexados',
  title: 'Listar documentos indexados del expediente',
  description:
    'Lista los documentos indexados de UN expediente con su ruta, número de fragmentos, ' +
    'páginas y fecha de indexado. Incluye los ficheros sin texto legible extraíble ' +
    '(PDF escaneado o imagen sin OCR, no indexados). Usa el expediente activo de la sesión o ' +
    'el que indiques en "expediente"; si no hay ninguno, devuelve error en lugar de listar ' +
    'los documentos de todos los expedientes. Para ver qué expedientes hay, usa estado_servidor.',
  inputSchema: {
    type: 'object',
    properties: {
      seleccion_id: expedientes.SELECCION_ID,
      expediente: {
        anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' }, minItems: 1 }],
        description:
          'Expediente a listar (carpeta del caso). Si se omite, se usa el expediente activo ' +
          'de la sesión. Si tampoco hay activo, la llamada falla.' +
          ' Admite una lista si el abogado trabaja con varios expedientes a la vez. Pásalo SIEMPRE ' +
          'con lo elegido en esta conversación: el expediente activo es común a todas las conversaciones.',
      },
      subcarpeta: {
        type: 'string',
        description: 'Opcional: acotar a una subcarpeta dentro del expediente (ruta relativa).',
      },
    },
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
};

export async function handler(args) {
  const auth = await ensureAuthorized();
  if (!auth.ok) return authPromptResult(auth.loginUrl, auth);

  const pedido = args?.expediente ?? args?.carpeta_filtro ?? null;
  const gate = expedientes.exigirExpediente(pedido, args?.seleccion_id);
  if (!gate.ok) return fail(gate.error, gate.extra);
  const expediente = gate.expediente;

  const subcarpeta = (args?.subcarpeta || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  // Con varios expedientes, la subcarpeta se busca dentro de CADA uno.
  const prefijos = subcarpeta ? expedientes.listaIds(expediente).map((x) => `${x}/${expedientes.subcarpetaReal(x, subcarpeta)}`) : null;

  const documentos = [];
  for (const e of registry.all()) {
    const exp = e.expediente || expedienteForLogicalPath(e.rutaRelativa);
    if (!expedientes.perteneceA(e.rutaRelativa, expediente)) continue;
    // Sin distinguir mayúsculas ni forma Unicode (ver buscar_documentos).
    if (prefijos && !prefijos.some((pr) => rutas.bajoPrefijoLogico(e.rutaRelativa, pr))) continue;
    documentos.push({
      doc_id: e.docId,
      raiz: e.raiz ?? null,
      expediente: exp,
      ruta_relativa: e.rutaRelativa,
      fragmentos: e.numChunks || 0,
      paginas: e.numPages ?? null,
      sin_ocr: Boolean(e.sinOcr),
      fecha_indexado: e.indexedAt,
    });
  }
  // Lo borrado del disco y aún sin retirar del índice no se lista (search/en-disco.js).
  const { items: enDisco } = await soloEnDisco(documentos, 'doc_id', () => null, expediente);
  enDisco.sort((a, b) => a.ruta_relativa.localeCompare(b.ruta_relativa));
  return ok({ expediente, total: enDisco.length, documentos: enDisco });
}

export default { definition, handler };
