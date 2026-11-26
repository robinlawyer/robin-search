// estado_servidor — estado, versión, aviso de actualización, carpeta vigilada, contadores
// y ficheros sin OCR. Solo lectura.

import fs from 'node:fs';
import { config, VERSION, logicalPath, rootForPath } from '../config.js';
import { esRutaDeRed } from '../net.js';
import { state } from '../state.js';
import * as registry from '../indexer/registry.js';
import * as cuarentena from '../indexer/cuarentena.js';
import { avisoGoogleNativos } from '../indexer/indexer.js';
import * as store from '../search/store.js';
import * as expedientes from '../expedientes.js';
import { leerCorreo, leerCuentas } from '../correo/ajustes.js';
import nube from '../indexer/nube.js';
import { ok, fail } from './util.js';
import { authStatus, avisoSesion, versionMinimaExigida } from '../auth/oauth.js';
import { estadoMotor } from '../embedder/embedder.js';
import { estadoOcr } from '../indexer/ocr.js';

// Tamaño del índice: de los contadores que ya mantiene el índice. Hasta la 1.4.7 se hacía stat
// de CADA fichero del índice en cada llamada (40.000 ficheros con 20.000 documentos, y el
// antivirus mirando cada uno).
function tamanyoIndiceMb() {
  try {
    return Number((store.resumen().bytes / (1024 * 1024)).toFixed(2));
  } catch {
    return 0;
  }
}

// ¿Se puede leer la carpeta? Asíncrono, con tope y en caché: sobre una unidad de red
// desconectada un readdirSync dejaba estado_servidor (y todo el proceso) parado hasta que el
// sistema se rendía, a veces más de un minuto. Si no contesta en TOPE_ACCESO_MS se dice
// «sin respuesta»; la comprobación sigue por detrás y su resultado vale para la siguiente llamada.
const TOPE_ACCESO_MS = Number(process.env.ROBIN_TOPE_ACCESO_MS) || 3000;
const CACHE_ACCESO_MS = 60 * 1000;
const _acceso = new Map(); // ruta → { t, accesible, promesa }

async function comprobarAcceso(ruta) {
  const dir = await fs.promises.opendir(ruta);
  try {
    await dir.read();
  } finally {
    await dir.close().catch(() => {});
  }
  return true;
}

async function accesible(ruta) {
  const previo = _acceso.get(ruta);
  if (previo && previo.accesible !== undefined && Date.now() - previo.t < CACHE_ACCESO_MS) return previo.accesible;
  let promesa = previo?.promesa;
  if (!promesa) {
    promesa = comprobarAcceso(ruta)
      .catch(() => false)
      .then((ok) => {
        _acceso.set(ruta, { t: Date.now(), accesible: ok, promesa: null });
        return ok;
      });
    _acceso.set(ruta, { ...(previo || {}), promesa });
  }
  let tope;
  const r = await Promise.race([promesa, new Promise((res) => (tope = setTimeout(() => res('sin_respuesta'), TOPE_ACCESO_MS)))]);
  clearTimeout(tope);
  return r;
}

export const definition = {
  name: 'estado_servidor',
  title: 'Estado del servidor local',
  description:
    'Devuelve el estado del servidor de búsqueda local: versión, si hay actualización ' +
    'disponible, carpetas vigiladas, expedientes detectados (con sus contadores), expediente ' +
    'activo de la sesión, documentos y fragmentos indexados, ficheros sin OCR y tamaño del ' +
    'índice. Mientras indexa, el progreso con una estimación del tiempo restante (eta) que ' +
    'puedes dar al abogado como aproximada. Incluye además el estado del MOTOR DE EMBEDDING y el resumen del último ' +
    'indexado con las causas de sus errores: si algo no se encuentra, mira eso ANTES de ' +
    'concluir que el documento no existe. Úsala para saber qué expedientes hay antes de ' +
    'fijar uno, con listar_expedientes: true para pedir el catálogo completo fuera de un asunto de subcarpetas.',
  inputSchema: {
    type: 'object',
    properties: {
      listar_expedientes: { type: 'boolean' },
      seleccion_id: expedientes.SELECCION_ID,
      expediente: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' }, minItems: 1 }] },
    },
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
};

export async function handler(args = {}) {
  const puerta = args.seleccion_id === undefined ? null : expedientes.exigirExpediente(args.expediente, args.seleccion_id);
  if (puerta && !puerta.ok) return fail(puerta.error, puerta.extra);
  const activo = puerta?.expediente ?? expedientes.getActivo();
  const seleccion = expedientes.normalizarSeleccion(activo);
  const acotado = Boolean(puerta) || expedientes.esSeleccionDeSubcarpetas(seleccion);
  const raices = acotado
    ? config.roots.filter((raiz) => seleccion.some((id) => expedientes.enAmbito(id, raiz.name)))
    : config.roots;
  const cuentas = acotado ? expedientes.contadoresAmbito(seleccion) : registry.stats();
  const catalogo = acotado
    ? seleccion.map((expediente) => ({ expediente, ...expedientes.contadoresAmbito(expediente) }))
    : args.listar_expedientes === true ? expedientes.catalogo() : [];
  const respuesta = {
    estado: state.estado,
    version: VERSION,
    sesion: await authStatus(),
    // Sin motor de embedding no se indexa NI se busca: todos los ficheros fallan y todas las
    // consultas también. Es la primera cosa que hay que poder ver, y antes no se veía.
    motor_embedding: estadoMotor(),
    ocr: estadoOcr(),
    actualizacion_disponible: state.actualizacionDisponible,
    // Se declara dónde vive cada carpeta y si ahora mismo se puede leer: un expediente en el
    // servidor del despacho se mantiene al día por re-escaneo, no por eventos, y si la unidad
    // se desconecta el abogado tiene que poder verlo aquí y no deducirlo de un "0 resultados".
    carpetas_vigiladas: (await Promise.all(raices.map(async (r) => [r, await accesible(r.path)]))).map(([r, acceso]) => {
      const enRed = esRutaDeRed(r.path);
      const ok = acceso === true;
      const ficha = { nombre: r.name, ruta: r.path, ubicacion: enRed ? 'red' : 'local', accesible: ok };
      if (acceso === 'sin_respuesta') ficha.sin_respuesta = true;
      if (enRed) {
        const cada = config.rescanRedMs >= 60000
          ? `${Math.round(config.rescanRedMs / 60000)} min`
          : `${Math.round(config.rescanRedMs / 1000)} s`;
        ficha.actualizacion = config.rescanRedMs > 0
          ? `re-escaneo cada ${cada} y al abrir el expediente`
          : 'solo al abrir el expediente o al indexar a mano';
      }
      if (acceso === 'sin_respuesta') {
        ficha.aviso =
          `La carpeta no ha contestado en ${TOPE_ACCESO_MS / 1000} s (unidad de red lenta o desconectada). Lo ` +
          'que se busque sobre ella puede estar incompleto o desactualizado.';
      } else if (!ok) {
        ficha.aviso = enRed
          ? 'Carpeta de red ILEGIBLE ahora mismo: comprueba que la unidad sigue conectada. Lo ' +
            'que se busque sobre ella puede estar incompleto o desactualizado.'
          : 'Carpeta ilegible: comprueba que sigue existiendo y que tienes permiso.';
      }
      return ficha;
    }),
    // Aislamiento por expediente: qué expedientes hay y en cuál se está trabajando.
    expedientes_detectados: catalogo.map((e) => e.expediente),
    expedientes: catalogo,
    expediente_activo: activo,
    documentos_indexados: cuentas.documentos,
    fragmentos_totales: cuentas.fragmentos,
    ficheros_sin_ocr: cuentas.sinOcr ?? cuentas.sin_ocr,
    tamanyo_indice_mb: tamanyoIndiceMb(),
  };
  if (state.actualizacionDisponible) {
    respuesta.aviso = `Nueva versión disponible (${state.actualizacionDisponible}). Instálala con el botón de RobinDesktop o descárgala en robinlawyer.ai/descargas; la sesión se conserva.`;
  }
  // La licencia de este equipo, a punto de vencer o vencida sin poder renovar (Juan, 8-oct-2026).
  const avisoLic = avisoSesion();
  if (avisoLic) respuesta.aviso_sesion = avisoLic;
  else if (respuesta.sesion && !respuesta.sesion.autenticado) {
    respuesta.aviso_sesion = 'RobinSearch no está conectado con RobinLawyer.ai en este ordenador. Escribe «reconectar RobinSearch» para conectarlo con un código desde cualquier navegador.';
  }
  if (versionMinimaExigida()) {
    respuesta.aviso_version = `Esta versión ya no puede conectar con RobinLawyer.ai (la mínima es la ${versionMinimaExigida()}). Actualízala desde RobinDesktop o en robinlawyer.ai/descargas.`;
  }

  // Por qué el indexado va más lento de lo que podría. Hasta la 1.6.1 esto solo estaba en el
  // registro: se veía «1 hilo de 4» y no había manera de saber el motivo sin abrir el log
  // (correo de Eduardo y Juan, 19/20-sep-2026). Es información para DAR al abogado tal cual.
  const calculo = respuesta.motor_embedding?.calculo;
  if (calculo?.por_que_va_lento) {
    respuesta.aviso_velocidad = calculo.por_que_va_lento;
  } else if (calculo?.modo === 'hilo_principal' && calculo?.motivo) {
    respuesta.aviso_velocidad =
      `El cálculo va en un solo hilo (motivo: ${calculo.motivo}). El indexado es más lento de lo ` +
      'normal, pero termina igual y las búsquedas funcionan.';
  }
  if (!acotado && state.estado === 'indexando' && state.progreso) respuesta.progreso = state.progreso;
  if (!acotado && state.ultimoError) respuesta.ultimo_error = state.ultimoError;

  // Ficheros que el indexado SE SALTA (cuarentena.js): los que hicieron caer el proceso al
  // leerlos y los que superan el tamaño máximo. Sin esto, «no lo encuentro» sobre un documento
  // apartado sería indistinguible de que no exista.
  // Solo los de carpetas vigiladas: los de una carpeta quitada no se enseñan (ni su nombre).
  const apartados = cuarentena.lista().filter((a) => rootForPath(a.abs) && (!acotado || expedientes.perteneceA(logicalPath(a.abs), seleccion)) && fs.existsSync(a.abs));
  if (apartados.length) {
    respuesta.ficheros_apartados = apartados.map((a) => ({
      ruta: logicalPath(a.abs),
      motivo:
        a.motivo === cuarentena.MOTIVO_TAMANYO
          ? 'demasiado grande para indexarlo'
          : 'hizo que el indexador se cayera al leerlo',
      tamanyo_mb: Number((a.bytes / 1048576).toFixed(1)),
    }));
    respuesta.aviso_apartados =
      `${apartados.length} fichero(s) NO están en el índice (ver ficheros_apartados): lo que se ` +
      'busque no los cubre. Si hace falta su contenido, que el abogado lo abra y lo adjunte a la ' +
      'conversación. Se reintentan solos si el fichero cambia o con la próxima versión de RobinSearch.';
  }

  // Aviso técnico automático (diagnostico.js): el abogado no tiene que mandar nada a nadie.
  if (state.ultimoInforme) {
    respuesta.aviso_tecnico =
      state.ultimoInforme.enviado || state.ultimoInforme.noEnviado === 'ya_avisado'
        ? 'RobinSearch ha detectado un fallo técnico y ya se lo ha comunicado a Robin ' +
          'automáticamente (solo datos técnicos: ni el contenido ni los nombres de los documentos ' +
          'salen del ordenador). El abogado no tiene que hacer nada.'
        : 'RobinSearch ha detectado un fallo técnico y no ha podido comunicárselo a Robin ' +
          '(sin conexión, o aviso desactivado en este equipo).';
  }

  // Resumen del último indexado CON sus causas de error. Un "0 documentos indexados" con 680
  // errores y un servidor en 'activo' era indistinguible de una carpeta vacía.
  if (!acotado && state.ultimoIndexado) {
    respuesta.ultimo_indexado = state.ultimoIndexado;
    // Carpetas configuradas que ya no existen: apartadas, dichas una vez y con lo que hay que
    // hacer. No son un fallo de RobinSearch y no dejan el servidor en error.
    if (state.ultimoIndexado.carpetas_ausentes?.length) {
      respuesta.carpetas_ausentes = state.ultimoIndexado.carpetas_ausentes;
      respuesta.aviso_carpetas_ausentes =
        `${state.ultimoIndexado.carpetas_ausentes.length} carpeta(s) configurada(s) ya NO existen en el ` +
        'ordenador (ver carpetas_ausentes). RobinSearch las ha apartado para no fallar en cada intento ' +
        'y las vuelve a mirar sola por si reaparecen. Se quitan o se corrige su ruta en RobinDesktop; ' +
        'mientras tanto, lo que se busque no cubre esas carpetas.';
    }
    // Lo que el recorrido encontró pero no pudo meter: ficheros de iCloud/OneDrive sin descargar,
    // enlaces o junctions rotos, bucles. Sin esto una carpeta «bajo demanda» daba 0 en silencio.
    const ni = state.ultimoIndexado.no_indexables;
    if (ni) {
      respuesta.no_indexables = ni;
      respuesta.aviso_no_indexables =
        'Hay elementos en las carpetas que no se han podido indexar (ver no_indexables): ' +
        (ni.no_descargados ? `${ni.no_descargados} fichero(s) en la nube sin descargar a este equipo; ` : '') +
        (ni.enlaces_inaccesibles ? `${ni.enlaces_inaccesibles} enlace(s) o acceso(s) directo(s) que no llevan a nada accesible; ` : '') +
        (ni.bucles_evitados ? `${ni.bucles_evitados} enlace(s) en bucle que se han saltado; ` : '') +
        (ni.protegidos ? `${ni.protegidos} documento(s) protegidos con contraseña (PDF, Word o Excel). De los PDF, RobinSearch prueba las contraseñas que haya en ROBIN_PDF_CLAVES; para los demás, el abogado tiene que quitarles la protección o guardar en la misma carpeta una copia sin ella; ` : '') +
        (ni.vacios ? `${ni.vacios} documento(s) vacíos o con todo el contenido a ceros: no es que estén en la nube, es que el fichero no tiene nada (suele ser una copia que se estropeó al sincronizar; en OneDrive se recupera la versión buena con clic derecho → «Historial de versiones», en Google Drive con «Gestionar versiones»); ` : '') +
        (ni.danados ? `${ni.danados} documento(s) dañados que ni su propio programa abriría (RobinSearch ya ha intentado rescatar su texto); ` : '') +
        (ni.google_nativos ? avisoGoogleNativos(ni.google_nativos) : '') +
        (ni.reintentables ? `${ni.reintentables} documento(s) que hoy no se han podido guardar en el índice (no cabían en la memoria del equipo, o el antivirus u otra ventana de Claude tenían un fichero abierto): se reintentan solos en la siguiente pasada; ` : '') +
        'lo que se busque no los cubre. Para los de la nube, RobinSearch ya ha pedido su descarga y ' +
        'los indexa solo en cuanto lleguen (ver pendientes_de_descarga); si el abogado tiene prisa, ' +
        'que marque la carpeta como «Mantener siempre en este dispositivo».';
    }
    // Formatos que el despacho tiene en sus carpetas y RobinSearch todavía no lee. No es un error
    // —nunca lo fue— pero callarlo dejaba al abogado creyendo que esos documentos se buscaban.
    const fuera = state.ultimoIndexado.no_indexables?.formatos_fuera;
    if (fuera && Object.keys(fuera).length) {
      const top = Object.entries(fuera).sort((a, b) => b[1] - a[1]).slice(0, 6);
      respuesta.formatos_no_indexados = fuera;
      respuesta.aviso_formatos_no_indexados =
        'En las carpetas hay ficheros de formatos que RobinSearch todavía no lee, y por tanto NO están '
        + `en las búsquedas: ${top.map(([e, n]) => `${n} ${e}`).join(', ')}. `
        + 'Si son documentos del expediente (por ejemplo .pages o .key de Mac), exportados a PDF o Word '
        + 'en la misma carpeta entran solos.';
    }
    // Lo que está esperando a bajar de la nube: se pide su descarga y se reintenta solo. Se dice
    // aquí para que nadie dé por hecho que esos documentos ya están en las búsquedas.
    const porDescargar = nube.cuantos();
    if (porDescargar > 0) {
      respuesta.pendientes_de_descarga = porDescargar;
      respuesta.aviso_pendientes_de_descarga =
        `${porDescargar} documento(s) están en las carpetas pero su contenido todavía no está en este ` +
        'ordenador (iCloud, OneDrive o Dropbox). RobinSearch ha pedido su descarga y los indexa solo ' +
        'en cuanto lleguen; hasta entonces NO están en las búsquedas.';
    }
    // Los que ya están en el disco pero con el contenido a ceros (copia dañada al sincronizar): se
    // vuelven a mirar durante un día por si el sincronizador los está reescribiendo.
    const aCeros = nube.cuantosACeros();
    if (aCeros > 0) {
      respuesta.documentos_a_ceros = aCeros;
      respuesta.aviso_documentos_a_ceros =
        `${aCeros} documento(s) están en este ordenador pero con todo el contenido a ceros: no se pueden ` +
        'leer y NO están en las búsquedas. Suele ser una copia que se estropeó al sincronizar. RobinSearch ' +
        'los vuelve a mirar durante un día; si siguen así, la versión buena se recupera en OneDrive con ' +
        'clic derecho → «Historial de versiones» (en Google Drive, «Gestionar versiones»).';
    }
    if (state.ultimoIndexado.errores > 0) {
      respuesta.aviso_indexado =
        `El último indexado falló en ${state.ultimoIndexado.errores} fichero(s). ` +
        'Mira "errores_por_causa" en ultimo_indexado: si la causa se repite en todos, el fallo ' +
        'no es de los documentos sino del servidor (motor de embedding, permisos o disco).';
    }
  }
  // Correo (1.7.0). Se dice si hay buzón conectado y si el envío está permitido, para que Claude
  // no ofrezca lo que no puede hacer ni dé por hecho que puede mandar correos.
  // Varias cuentas (1.9.0): se listan todas; `cuenta` sigue siendo la principal, la que usan
  // las herramientas cuando no se les dice otra.
  const correo = leerCorreo();
  const cuentasCorreo = leerCuentas();
  respuesta.correo = {
    conectado: correo.configurado,
    cuenta: correo.usuario,
    servidor_entrante: correo.imap.host,
    servidor_saliente: correo.smtp.host,
    carpeta_borradores: correo.carpetas.borradores,
    envio_permitido: correo.envioPermitido,
    cuentas: cuentasCorreo.map((c) => ({
      cuenta: c.usuario,
      servidor_entrante: c.imap.host,
      servidor_saliente: c.smtp.host,
      envio_permitido: c.envioPermitido,
    })),
  };
  if (cuentasCorreo.length > 1) {
    respuesta.aviso_cuentas_correo = `Hay ${cuentasCorreo.length} cuentas de correo conectadas. `
      + 'buscar_correos sin "cuenta" busca en todas; leer_correo, leer_adjunto, archivar_correo, '
      + 'responder y enviar_correo necesitan la "cuenta" de cada correo. El envío se permite o no '
      + 'por cuenta.';
  }
  const algunaEnvia = cuentasCorreo.some((c) => c.envioPermitido);
  respuesta.aviso_correo = correo.configurado
    ? (algunaEnvia
      ? 'Hay un buzón conectado y el abogado ha permitido el envío. Aun así, lo normal es dejar '
        + 'el correo en Borradores con guardar_borrador: enviar_correo solo si él lo pide.'
      : 'Hay un buzón conectado. El ENVÍO está desactivado: Robin puede buscar, leer y dejar '
        + 'borradores, pero no mandar correos. Es lo correcto por defecto.')
    : 'No hay ningún buzón conectado: las herramientas de correo no pueden hacer nada todavía. '
      + 'Se conecta en RobinDesktop → Correo electrónico (la contraseña se guarda en el llavero '
      + 'de este ordenador y nunca se pide por el chat).';

  if (!activo) {
    respuesta.aviso_expediente =
      config.roots.length > 0
        ? 'No hay expediente activo. Fíjalo con elegir_expediente (abre la ventana de carpetas) o ' +
          'establecer_expediente_activo antes de buscar: ' +
          'las búsquedas están aisladas por expediente y no cubren todos a la vez.'
        : 'No hay carpetas vigiladas configuradas.';
  }
  return ok(respuesta);
}

export default { definition, handler };
