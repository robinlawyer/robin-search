// indexar_carpeta — indexa (o re-indexa) la carpeta de expedientes. Escribe en el índice
// pero no borra datos del usuario ni es destructiva: readOnlyHint:false, destructiveHint:false,
// idempotentHint:true (re-ejecutar con los mismos ficheros no cambia el resultado).

import path from 'node:path';

import { config, rootForPath } from '../config.js';
import { indexFolder, indexandoAhora, alTerminarIndexado, avisoGoogleNativos } from '../indexer/indexer.js';
import { vigilanteOcupado, alQuedarLibreVigilante } from '../watcher/watcher.js';
import { log } from '../logger.js';
import { ok, fail } from './util.js';
import * as expedientes from '../expedientes.js';
import { ensureAuthorized, authPromptResult } from '../auth/oauth.js';

// 2-nov-2026 (Juan): decía que se añadía en los ajustes de la extensión en Claude, una pantalla que
// ya no existe, y Claude se lo repetía al abogado junto con la oferta de copiarle el
// expediente al entorno de trabajo. La carpeta se elige en RobinDesktop y no hay que reiniciar nada.
const COMO_ANADIR_CARPETA =
  'Se añade en la aplicación RobinDesktop → Expedientes → «Elegir carpeta…» (vale también una unidad ' +
  'de red como Z:\\ o una ruta \\\\servidor\\recurso). No hay que reiniciar Claude: empieza a indexarse ' +
  'sola y el progreso se ve ahí mismo y en estado_servidor.';

export const definition = {
  name: 'indexar_carpeta',
  title: 'Indexar la carpeta de expedientes',
  description:
    'Indexa los documentos de la carpeta de expedientes para poder buscarlos semánticamente. ' +
    'Soporta PDF y Word, pero también RTF/ODT/TXT/Markdown/HTML, presentaciones (PPTX/ODP), ' +
    'hojas de cálculo (XLSX/XLS/ODS/CSV), correos (.eml y .msg de Outlook), volcados de ' +
    'WhatsApp, imágenes con OCR local (JPG/PNG/TIFF/HEIC) y expedientes comprimidos ' +
    '(ZIP/RAR/7z, p. ej. de LexNet o Justizia.eus). Por defecto solo procesa ficheros nuevos ' +
    'o modificados (incremental). Usa forzar=true para re-indexar todo.',
  inputSchema: {
    type: 'object',
    properties: {
      seleccion_id: expedientes.SELECCION_ID,
      path: {
        type: 'string',
        description:
          'Opcional: una carpeta concreta a indexar, que debe estar DENTRO de las carpetas ' +
          'configuradas. Por defecto, todas las carpetas configuradas.',
      },
      expediente: {
        anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' }, minItems: 1 }],
        description:
          'Opcional: indexar solo un expediente (carpeta del caso), por su nombre. Alternativa ' +
          'cómoda a "path" cuando solo se ha actualizado un asunto.',
      },
      forzar: {
        type: 'boolean',
        description: 'Si es true, re-indexa aunque no haya cambios detectados.',
        default: false,
      },
    },
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
};

// Con un indexado ya en marcha (el del arranque, un re-escaneo de red, uno pedido desde la app)
// NO se lanza un segundo encima: se pone en cola, como hace el canal de control, y sale en cuanto
// termine el actual. null = nada · { todas, carpetas: Set, force }.
let _cola = null;
let _drenando = false;

function encolar(folders, force) {
  _cola ??= { todas: false, carpetas: new Set(), force: false };
  if (!folders) _cola.todas = true;
  else for (const f of folders) _cola.carpetas.add(f);
  _cola.force = _cola.force || force;
}

function drenar() {
  if (!_cola || _drenando || indexandoAhora() || vigilanteOcupado()) return;
  const c = _cola;
  _cola = null;
  _drenando = true;
  indexFolder({ folders: c.todas ? undefined : [...c.carpetas], force: c.force, reconciliarBorrados: true })
    .then((resumen) => log.info('Indexado en cola (indexar_carpeta) completado', { indexados: resumen.indexados, errores: resumen.errores }))
    .catch((err) => log.error('Fallo en el indexado en cola (indexar_carpeta)', { err: String(err) }))
    .finally(() => {
      _drenando = false;
      drenar();
    });
}
alTerminarIndexado(drenar);
alQuedarLibreVigilante(drenar);

export async function handler(args) {
  const auth = await ensureAuthorized();
  if (!auth.ok) return authPromptResult(auth.loginUrl, auth);

  if (config.watchedFolders.length === 0) {
    return fail(
      `No hay carpetas de expedientes configuradas. ${COMO_ANADIR_CARPETA}`,
    );
  }

  let folders;

  const seleccion = expedientes.getActivos();
  const identificada = args?.seleccion_id !== undefined;
  const acotada = expedientes.esSeleccionDeSubcarpetas(seleccion);
  if (identificada || args?.expediente || acotada) {
    const rutaPedida = (identificada || acotada) && args?.path;
    const elegida = rutaPedida && expedientes.expedienteDeCarpeta(rutaPedida);
    if (rutaPedida && !elegida?.ok) return fail(expedientes.FUERA_DE_SELECCION);
    const pedido = args?.expediente ?? (identificada ? null : seleccion);
    const puerta = expedientes.exigirExpediente(pedido, args?.seleccion_id);
    if (!puerta.ok) return fail(puerta.error, puerta.extra);
    if (elegida && !expedientes.enAmbito(elegida.expediente, puerta.expediente)) {
      return fail(expedientes.FUERA_DE_SELECCION);
    }
    folders = (elegida && (identificada || !args?.expediente) ? [elegida.expediente] : puerta.expedientes).map(expedientes.rutaAbsoluta).filter(Boolean);
    if (!folders.length) return fail('No se localizan en disco las carpetas seleccionadas.');
  } else if (args?.path) {
    // Solo se indexa DENTRO de las carpetas que el abogado configuró. Aceptar una ruta
    // arbitraria dejaría entrar en el índice documentos de fuera del ámbito consentido (y sin
    // raíz, no tendrían expediente asignable).
    const abs = path.resolve(args.path);
    if (!rootForPath(abs)) {
      return fail(
        `La carpeta "${args.path}" está fuera de las carpetas de expedientes configuradas. ` +
          `RobinSearch solo indexa dentro de ellas — esto NO se puede cambiar desde el chat. ${COMO_ANADIR_CARPETA}`,
        { carpetas_configuradas: config.watchedFolders },
      );
    }
    folders = [abs];
  }

  if (vigilanteOcupado() && !indexandoAhora() && !_drenando) {
    // El vigilante ya está metiendo en el índice lo que ha entrado en la carpeta: no es un fallo
    // ni hace falta repetirlo. Se deja en cola un repaso para cuando termine.
    encolar(folders, Boolean(args?.forzar));
    return ok({
      indexado_en_curso: true,
      encolado: true,
      carpetas: folders ?? config.watchedFolders,
      mensaje:
        'Estos documentos ya se están indexando: el vigilante de carpetas de RobinSearch detecta ' +
        'solo lo que entra o cambia y lo está procesando ahora. No hace falta volver a pedirlo; ' +
        'entran en las búsquedas en cuanto termina, y el progreso se ve en estado_servidor. Al ' +
        'terminar se repasa la carpeta una vez más.',
    });
  }
  if (indexandoAhora() || _drenando) {
    encolar(folders, Boolean(args?.forzar));
    return ok({
      encolado: true,
      carpetas: folders ?? config.watchedFolders,
      mensaje:
        'Ya hay un indexado en marcha: esta petición queda en cola y empieza sola en cuanto ' +
        'termine. El progreso (y el resultado) se ven en estado_servidor.',
    });
  }

  let resumen;
  try {
    resumen = await indexFolder({
      folders,
      force: Boolean(args?.forzar),
      // Al re-indexar a mano también se retira del índice lo que ya no está en disco, para que
      // una búsqueda no siga devolviendo un escrito que se sacó del expediente.
      reconciliarBorrados: true,
    });
  } catch (err) {
    // 27-oct-2026 (Juan): «otra instancia de RobinSearch está indexando ahora mismo» salía como
    // ERROR cuando el vigilante de carpetas ya estaba indexando esos mismos documentos en la otra
    // instancia que arranca Claude. Funcionaba, pero el mensaje asustaba. No es un fallo: lo que
    // se pide ya se está haciendo, y el vigilante recoge cualquier cambio de la carpeta él solo.
    if (err?.code !== 'ROBIN_OTRA_INSTANCIA') throw err;
    return ok({
      indexado_en_curso: true,
      carpetas: folders ?? config.watchedFolders,
      mensaje:
        'Estos documentos ya se están indexando: el vigilante de carpetas de RobinSearch detecta ' +
        'solo lo que entra o cambia y lo está procesando ahora. No hace falta volver a pedirlo; ' +
        'entran en las búsquedas en cuanto termina, y el progreso se ve en estado_servidor.' +
        (args?.forzar ? ' Un re-indexado forzado de documentos que no han cambiado hay que pedirlo ' +
          'otra vez cuando termine este.' : ''),
    });
  }

  // Carpeta ilegible ≠ carpeta vacía. Si la unidad de red no responde hay que decirlo, no
  // devolver un "0 documentos" que se lee como "aquí no hay nada".
  const avisos = [];
  if (resumen.carpetas_inaccesibles || resumen.subcarpetas_ilegibles) {
    avisos.push(
      'Alguna carpeta no se ha podido leer, así que el índice puede estar incompleto. ' +
        'Si es una unidad de red, comprueba en el Explorador que sigue conectada y que la ' +
        'sesión tiene credenciales sobre ese recurso.',
    );
  }
  if (resumen.no_indexables) {
    avisos.push(
      'Parte de lo que hay en la carpeta no se ha podido indexar (ver "no_indexables"): ficheros ' +
        'en la nube sin descargar a este equipo (iCloud, OneDrive, Dropbox) o enlaces que no llevan ' +
        'a nada accesible. La búsqueda no los cubre.' +
        (resumen.no_indexables.google_nativos ? ` ${avisoGoogleNativos(resumen.no_indexables.google_nativos).replace(/; $/, '.')}` : ''),
    );
  }
  // Un recuento de errores SIN causa no se puede diagnosticar desde el chat, y el abogado no
  // va a abrir el fichero de log. Las causas se devuelven agrupadas en `errores_por_causa`.
  if (resumen.errores > 0) {
    const total = resumen.errores + resumen.indexados + resumen.sinCambios + resumen.sinOcr + resumen.omitidos;
    const todos = resumen.indexados === 0 && resumen.errores === total;
    avisos.push(
      `Han fallado ${resumen.errores} fichero(s). Las causas agrupadas van en ` +
        '"errores_por_causa" (con un fichero de ejemplo por causa).' +
        (todos
          ? ' Han fallado TODOS: eso no es un problema de los documentos, sino del servidor. ' +
            'Llama a estado_servidor y mira "motor_embedding" antes que nada.'
          : ''),
    );
  }
  if (avisos.length) resumen.aviso = avisos.join(' ');
  return ok(resumen);
}

export default { definition, handler };
