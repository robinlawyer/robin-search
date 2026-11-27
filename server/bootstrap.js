// Arranque compartido por el servidor MCP (server/index.js) y el modo CLI (cli/index.js).
// Atiende una caída anterior, abre (o migra) el índice, precarga el modelo de embedding,
// comprueba actualizaciones, lanza (opcionalmente) el indexado inicial y el watcher.
//
// Cada fase peligrosa deja su MARCA en disco (diagnostico.js): si el proceso muere dentro de
// ella, el siguiente arranque sabe dónde, lo cuenta a Robin sin que el abogado haga nada y, si
// fue un fichero concreto o el índice, lo aparta o lo rehace para no volver a caer.

import { config, ensureDataDirs, expedienteForLogicalPath, refinarCarpetas } from './config.js';
import { log } from './logger.js';
import { setError } from './state.js';
import { warmup } from './embedder/embedder.js';
import { indexFolder, indexFile } from './indexer/indexer.js';
import nube from './indexer/nube.js';
import * as registry from './indexer/registry.js';
import { reconciliarCarpetas } from './indexer/reconciliar.js';
import * as cuarentena from './indexer/cuarentena.js';
import * as store from './search/store.js';
import * as escritor from './escritor.js';
import { compararVersiones } from './versiones.js';
import * as diagnostico from './diagnostico.js';
import { startWatcher, stopWatcher, reescanear, vigilanteListo } from './watcher/watcher.js';
import { checkForUpdate } from './update.js';
import { iniciarMantenimiento } from './auth/oauth.js';
import { iniciarSeguimiento } from './seguimiento.js';
import { iniciarControl } from './control.js';
import { neutralizarVersionesAntiguas } from './version-antigua.js';

const FASES_INDICE = ['cargando_indice', 'migrando_indice'];

// Cómo se llama cada fase en castellano, para que la causa del aviso se entienda sin abrir el
// código: es lo que se lee en el panel y en el correo a hola@.
const FASE_EN_CLARO = {
  cargando_indice: 'abriendo el índice',
  migrando_indice: 'migrando el índice',
  cargando_modelo: 'cargando el modelo de embedding',
  indexando: 'leyendo un documento para indexarlo',
  buscando: 'atendiendo una búsqueda',
  excepcion: 'con una excepción sin capturar',
  en_marcha: 'en marcha',
};

function tamanyoEnClaro(bytes) {
  if (!Number.isFinite(Number(bytes))) return null;
  const mb = Number(bytes) / 1048576;
  return mb >= 1 ? `${mb.toFixed(1).replace('.', ',')} MB` : `${Math.round(Number(bytes) / 1024)} KB`;
}

// La causa de una «caída previa», en una frase. Hasta la 1.6.1 el aviso a hola@ y el panel se
// quedaban con un guion —la causa solo existe cuando hubo EXCEPCIÓN, y una muerte a secas (OOM,
// SIGKILL) no la tiene—, mientras el registro sí decía la fase, la extensión, el tamaño y cuántas
// caídas seguidas iban (correo de Juan, 20-sep-2026: «es un fallo de canalización, no de falta de
// diagnóstico»). Solo datos técnicos: ni el nombre del fichero ni la ruta, como siempre.
export function causaDeCaida(caida, fase) {
  if (caida?.causa) return String(caida.causa);
  const partes = [
    caida?.incierta
      ? caida.sinRegistro === 'desfasado'
        ? // 21-oct-2026: el registro de Claude existía pero llevaba días sin escribirse, y la causa
          // decía «sin registro» mientras el informe decía «leído».
          `la ejecución anterior terminó sin cerrar ${FASE_EN_CLARO[fase] || `en fase ${fase}`}, y el registro de Claude de este equipo está desfasado (Claude no lo escribe desde antes de lanzarla), así que no se sabe si se cayó o si la cerró Claude`
        : `la ejecución anterior terminó sin cerrar ${FASE_EN_CLARO[fase] || `en fase ${fase}`}, y sin registro de Claude en este equipo no se sabe si se cayó o si la cerró Claude`
      : `la ejecución anterior se cortó sin cerrar ${FASE_EN_CLARO[fase] || `en fase ${fase}`}`,
  ];
  if (caida?.ext) {
    const tam = tamanyoEnClaro(caida.bytes);
    partes.push(`fichero ${String(caida.ext).toLowerCase()}${tam ? ` de ${tam}` : ''}`);
  }
  if (caida?.caidasSeguidas > 1) partes.push(`${caida.caidasSeguidas} caídas seguidas`);
  if (caida?.version) partes.push(`versión ${caida.version}`);
  return partes.join('; ');
}

async function atenderCaidaAnterior() {
  const caida = diagnostico.revisarCaidaAnterior();
  if (!caida) return;
  const fase = caida.fase === 'excepcion' ? caida.faseOriginal || 'excepcion' : caida.fase;
  log[caida.incierta ? 'warn' : 'error'](
    caida.incierta
      ? 'La ejecución anterior terminó sin cerrar; sin registro de Claude no se sabe si fue una caída'
      : 'La ejecución anterior de RobinSearch se cortó sin cerrar',
    {
      fase,
      ext: caida.ext ?? null,
      bytes: caida.bytes ?? null,
      caidas_seguidas: caida.caidasSeguidas,
      marcas: caida.marcas ?? 1,
      sin_registro: caida.sinRegistro ?? null,
      lanzador: caida.lanzador ?? null,
      // Cuándo dejó de latir y con cuánta memoria (solo números): lo que separa una muerte por
      // memoria de un cierre de Claude cuando no hay registro de Claude que lo diga.
      ...diagnostico.datosDeMarca(caida),
    },
  );
  // Sin registro de Claude, qué se vio al buscarlo (cuántas carpetas, cuántos registros de
  // servidores, si está el común): para localizar dónde lo guarda Claude en ese equipo.
  if (caida.incierta) {
    log.warn(caida.sinRegistro === 'desfasado' ? 'Registro de Claude desfasado' : 'Registro de Claude no encontrado', diagnostico.detalleLogClaude() || {});
  }
  // Incierta: no hay registro de Claude en este equipo, así que no se sabe si se cayó o si
  // Claude cerró el servidor para reabrirlo. Apartar el documento que estaba leyendo (y con dos
  // «caídas» dejarlo FUERA del índice) es demasiado caro para una sospecha sin pruebas.
  if (caida.fichero && fase === 'indexando' && !caida.incierta) {
    // Con una excepción vista no hay duda de qué fichero fue: se aparta a la primera. Salvo bajo el
    // supervisor (1.13.0): el hilo repuesto trae los motores WASM LIMPIOS, y un motor estropeado
    // por documentos anteriores revienta con uno sano (fmchocarro, 6-nov: cada vez uno distinto).
    // Se reintenta una vez con motor limpio; si vuelve a tumbarlo, entonces sí es el documento.
    const e = cuarentena.anotarCaida(caida.fichero, { seguro: caida.fase === 'excepcion' && !caida.muerte_hilo });
    if (e) {
      log.warn(e.caidas >= 2 ? 'Fichero apartado: hizo caer el indexador' : 'Fichero sospechoso de la caída: se reintenta una vez', {
        ext: e.ext,
        bytes: e.bytes,
        caidas: e.caidas,
      });
    }
  }
  // Se espera al aviso (con tope) ANTES de la fase que pudo matar el proceso: si vuelve a
  // matarlo, el aviso ya ha salido.
  const motivo = caida.fase === 'excepcion' ? 'excepcion' : caida.incierta ? 'caida_incierta' : 'caida_previa';
  await diagnostico.informar(motivo, {
    fase,
    causa: causaDeCaida(caida, fase),
    fichero: caida.ext ? { ext: caida.ext, bytes: caida.bytes } : null,
    caidasSeguidas: caida.caidasSeguidas,
  });
}

// Registro (files.json) e índice tienen que decir lo mismo: lo que el registro da por indexado y
// no está (o está a medias) en el índice se vuelve a indexar desde el original, y lo que está en
// el índice sin registro se retira. Es lo que repara un índice cortado o migrado a medias.
async function cotejarRegistro() {
  const aReindexar = [];
  const conocidos = new Set();
  // Soltando el proceso cada pocos milisegundos (21-oct-2026): con decenas de miles de documentos
  // este recorrido, entero de un tirón, dejaba la instancia sin atender a Claude —ni a su orden de
  // cerrarse— mientras abría el índice (ver indexer/reconciliar.js).
  let t = Date.now();
  const quizaRespirar = async () => {
    if (Date.now() - t > 25) {
      await new Promise((r) => setImmediate(r));
      t = Date.now();
    }
  };
  for (const [abs, e] of registry.entries()) {
    await quizaRespirar();
    if (!e?.docId) continue;
    conocidos.add(e.docId);
    if (e.sinOcr || !e.numChunks) continue;
    const cab = store.cabecera(e.docId);
    if (!cab || cab.n !== e.numChunks) aReindexar.push(abs);
  }
  if (aReindexar.length) registry.removeMany(aReindexar);
  let huerfanos = 0;
  // Registro vacío o que tuvo que empezar de cero (dañado, sin copia): lo que hay en el índice
  // NO es huérfano, es lo que el registro ha olvidado. Borrarlo obligaba a reindexar decenas de
  // miles de ficheros; se deja, y el indexado lo sustituye documento a documento (mismo docId).
  if (registry.empezadoVacio() || conocidos.size === 0) {
    return { aReindexar: aReindexar.length, huerfanos: 0, registroOlvidado: store.docIds().length };
  }
  for (const id of store.docIds()) {
    await quizaRespirar();
    if (conocidos.has(id)) continue;
    await store.deleteByDoc(id);
    huerfanos += 1;
  }
  return { aReindexar: aReindexar.length, huerfanos };
}

// Errores de disco pasajeros o ajenos al contenido del índice: el antivirus o la otra instancia
// tienen un fichero abierto, disco lleno, demasiados ficheros abiertos. Borrar el índice por uno
// de estos es perder horas de indexado por un problema que se arregla solo.
// ENOENT también (29-sep-2026): un fichero que desaparece MIENTRAS se abre el índice es otra
// instancia (o una versión antigua aún viva) moviendo el suyo, no un índice roto. Con él fuera de
// esta lista, el Mac de Eduardo daba el índice por irrecuperable y lo BORRABA para rehacerlo.
const PASAJEROS = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOSPC', 'EMFILE', 'ENFILE', 'EIO', 'EAGAIN', 'ENOENT']);

// Caídas SEGUIDAS abriendo el índice antes de rehacerlo. Claude mata el proceso al reiniciar (en
// Windows sin aviso) y una marca de fase no distingue eso de un índice que tumba el proceso: con
// 2 bastaba cerrar Claude dos veces mientras abría un índice grande para perderlo entero.
const CAIDAS_PARA_REHACER = 3;

async function abrirIndice(escribo) {
  const derivar = (ruta) => expedienteForLogicalPath(ruta);
  if (escribo && diagnostico.caidasSeguidasEn(FASES_INDICE) >= CAIDAS_PARA_REHACER) {
    log.error('Abrir el índice ha tumbado RobinSearch varios arranques seguidos: se rehace desde los documentos');
    try {
      store.borrarTodo();
      registry.vaciar();
    } catch (err) {
      log.error('No se pudo rehacer el índice', { err: String(err) });
    }
    diagnostico
      .informar('indice_irrecuperable', { fase: 'cargando_indice', causa: 'varias caídas seguidas al abrir el índice; se rehace desde los documentos' })
      .catch(() => {});
  }
  for (let intento = 1; ; intento++) {
    diagnostico.marcarFase('cargando_indice');
    try {
      const r = await store.abrir({
        migrar: escribo,
        derivarExpediente: derivar,
        alMigrar: () => diagnostico.marcarFase('migrando_indice'),
      });
      // Abrió: las caídas anteriores ya no cuentan para rehacerlo (antes solo se ponían a cero al
      // terminar el indexado inicial, que en un expediente grande puede no llegar nunca).
      diagnostico.indiceAbierto();
      if (r.migracion?.apartado && escribo) {
        // Lo que la versión antigua indexó en su index.json es el contenido NUEVO de esos
        // ficheros (y en el índice actual está el de antes): se reindexan desde el original.
        const ids = new Set(r.migracion.docIdsAReindexar || []);
        const aReindexar = [];
        for (const [abs, e] of registry.entries()) if (e?.docId && ids.has(e.docId)) aReindexar.push(abs);
        if (aReindexar.length) registry.removeMany(aReindexar);
        log.warn('Documentos que la versión antigua había reindexado: se vuelven a leer desde el original', {
          documentos: aReindexar.length,
        });
      }
      if (r.migracion?.repetida) {
        log.error('Una versión antigua de RobinSearch (anterior a la 1.4.5) sigue viva y escribiendo el índice antiguo', {
          documentos: r.migracion.documentos ?? null,
        });
        diagnostico
          .informar('version_antigua_viva', {
            fase: 'migrando_indice',
            causa:
              'el índice antiguo (anterior a la 1.4.5) ha vuelto a aparecer después de haberse pasado al formato actual: ' +
              'una versión antigua de RobinSearch sigue instalada y en marcha en este equipo (otra extensión, la CLI o una tarea programada)',
          })
          .catch(() => {});
      }
      if (escribo) {
        // Migración a aislamiento por expediente (1.3.0) de las entradas del registro antiguas.
        registry.backfillExpediente();
        const cotejo = await cotejarRegistro();
        log.info('Índice abierto', {
          ms_catalogo: r.apertura?.ms ?? null,
          cabeceras_leidas: r.apertura?.cabecerasLeidas ?? null,
          documentos: r.documentos,
          fragmentos: r.fragmentos,
          bytes: r.bytes,
          a_reindexar: cotejo.aReindexar,
          huerfanos: cotejo.huerfanos,
          registro_olvidado: cotejo.registroOlvidado ?? 0,
          migrado: Boolean(r.migracion),
        });
        // Fuera del índice lo de carpetas que ya no están configuradas, y con su nombre al día lo
        // de las que siguen (ver indexer/reconciliar.js). Antes de indexar y de buscar nada.
        try {
          await reconciliarCarpetas({ motivo: 'arranque' });
        } catch (err) {
          log.error('No se pudo ajustar el índice a las carpetas configuradas', { err: String(err) });
        }
      }
      return;
    } catch (err) {
      const pasajero = PASAJEROS.has(err?.code);
      log.error('No se pudo abrir el índice', { err: String(err), code: err?.code ?? null, intento });
      if (pasajero && intento < 5) {
        await new Promise((res) => setTimeout(res, 2000 * intento));
        continue;
      }
      diagnostico.informar('indice_irrecuperable', { fase: 'cargando_indice', causa: String(err?.message ?? err) }).catch(() => {});
      if (!escribo || pasajero) {
        // Un problema de disco no se arregla borrando: se dice y se busca con lo que haya.
        setError(err);
        return;
      }
      try {
        store.borrarTodo();
        registry.vaciar();
        await store.abrir({ migrar: false });
      } catch (err2) {
        log.error('No se pudo rehacer el índice', { err: String(err2) });
        setError(err2);
      }
      return;
    } finally {
      diagnostico.finFase();
    }
  }
}

// Busca y desactiva, sin pedir nada al abogado, los lanzadores de RobinSearch ANTERIORES a la 1.4.5
// (tarea programada, extensión vieja de Claude, entrada MCP que apunta a una copia vieja): ver
// version-antigua.js. Un rato después de arrancar y en segundo plano; solo la instancia que
// escribe (dos a la vez tocando la misma configuración se pisarían).
const ESPERA_REVISION_MS = Number(process.env.ROBIN_VERSIONES_ANTIGUAS_ESPERA_MS) || 20 * 1000;
let _revisionProgramada = false;
function programarRevisionVersionesAntiguas() {
  if (_revisionProgramada || process.env.ROBIN_NO_TOCAR_VERSIONES_ANTIGUAS === '1') return;
  _revisionProgramada = true;
  const t = setTimeout(async () => {
    try {
      const r = await neutralizarVersionesAntiguas();
      const antiguas = r.vistos.filter((v) => v.nuestro && v.version).map((v) => `${v.tipo} ${v.version}`);
      if (r.desactivados.length) {
        const que = r.desactivados.map((d) => `${d.tipo} (RobinSearch ${d.version})`).join(', ');
        log.warn('Desactivada una versión antigua de RobinSearch que seguía arrancando en este equipo', { desactivados: r.desactivados });
        diagnostico
          .informar('version_antigua_desactivada', {
            fase: 'arrancando',
            causa: `desactivado sin intervención del abogado: ${que}; copia de lo que había en la carpeta de datos (version-antigua)`,
          })
          .catch(() => {});
      }
      if (r.fallos.length) {
        log.error('No se pudo desactivar una versión antigua de RobinSearch', { fallos: r.fallos, vistos: antiguas });
        diagnostico
          .informar('version_antigua_viva', {
            fase: 'arrancando',
            causa: `no se pudo desactivar: ${r.fallos.map((f) => `${f.tipo}${f.version ? ` ${f.version}` : ''} (${f.code ?? 'error'})`).join(', ')}`,
          })
          .catch(() => {});
      } else if (antiguas.length) {
        log.info('Lanzadores de RobinSearch vistos en este equipo', { vistos: antiguas });
      }
    } catch (err) {
      log.warn('No se pudo revisar si hay versiones antiguas de RobinSearch', { err: String(err?.message ?? err) });
    }
  }, ESPERA_REVISION_MS);
  t.unref?.();
}

export async function bootstrap({ initialIndex = true, watch = true, warmModel = true, control = false } = {}) {
  ensureDataDirs();
  // Las carpetas, escritas como están en disco (caja y forma Unicode). No se hace al importar la
  // configuración: sobre una unidad de red caída puede tardar, y el saludo con Claude no espera.
  try {
    refinarCarpetas();
  } catch (err) {
    log.warn('No se pudieron comprobar las rutas de las carpetas', { err: String(err) });
  }
  log.info('Arrancando RobinSearch (servidor local)', {
    version: config.version,
    carpetas: config.watchedFolders,
    dataDir: config.dataDir,
  });

  const hayCarpetas = config.watchedFolders.length > 0;
  if (!hayCarpetas) {
    log.warn('Sin carpetas de expedientes (ROBIN_FOLDER / ROBIN_FOLDERS): nada que indexar.');
  }

  // 0. ¿Se cortó la ejecución anterior? (se avisa antes de volver a entrar donde murió)
  try {
    await atenderCaidaAnterior();
  } catch (err) {
    log.warn('No se pudo revisar la ejecución anterior', { err: String(err) });
  }

  // 1. Índice. Solo UNA instancia escribe; la otra busca y toma el relevo si la primera muere.
  const escribo = escritor.adquirir();
  const otra = escribo ? null : escritor.fichaOtraInstancia();
  // Una versión ANTERIOR con el índice (Claude actualizó la extensión y solo reinició uno de sus
  // servidores, o un proceso viejo huérfano): esta, más nueva, se lo queda y la anterior pasa a
  // solo buscar (escritor.arrebatar). Hasta la 1.13.0 se avisaba con un error y se pedía al
  // abogado cerrar Claude del todo (Eduardo, 7-nov-2026). La pasada sin Claude (--silent) no
  // arrebata: la para RobinDesktop cuando vuelve Claude.
  let arrebatado = false;
  if (!escribo) {
    if (watch && otra?.distintaVersion && compararVersiones(config.version, otra.version) > 0 && escritor.arrebatar()) {
      arrebatado = true;
      log.info('Una versión anterior de RobinSearch tenía el índice: esta, más nueva, se lo queda y la anterior pasa a solo buscar', {
        actual: config.version,
        otra: otra.version,
        margenS: Math.round(escritor.GRACIA_ARREBATO_MS / 1000),
      });
    } else {
      log.info('Otra instancia de RobinSearch tiene el índice: esta solo busca hasta que la otra termine', {
        version: otra?.version ?? null,
      });
    }
  }
  await abrirIndice(escribo);
  if (escribo) programarRevisionVersionesAntiguas();

  // Canal de control para la app de escritorio. Accesorio: si no se puede
  // abrir, se registra y seguimos — el servidor MCP no depende de él.
  if (control) {
    iniciarControl().catch((err) => log.warn('Canal de control no iniciado', { err: String(err) }));
  }

  // Comprobación de actualización en background (no bloquea el arranque).
  checkForUpdate().catch(() => {});
  // La sesión se mantiene viva sola, aunque el abogado no abra nunca RobinDesktop (Juan,
  // 8-oct-2026): al arrancar y cada 24 h, por la conexión de salida.
  if (control) iniciarMantenimiento();
  // Seguimiento del indexado (9-nov-2026, Fernando: 114.800 documentos y un fin de semana parado sin
  // que nadie lo supiera): latido de progreso a Robin y el equipo sin suspenderse mientras indexa.
  // Solo actúa la instancia que escribe el índice; lo comprueba él en cada vuelta.
  iniciarSeguimiento({ modo: control ? 'claude' : 'pasada' });

  // 2. Modelo. Precarga para no pagar la latencia en la primera búsqueda.
  //
  // Pero NO en la segunda instancia. Claude Desktop arranca el servidor dos veces (una sonda que
  // luego mata y el servidor de verdad) y un abogado puede tener Claude Desktop y Claude Code a
  // la vez: cada precarga reserva ~1,15 GB que el WASM no devuelve nunca. En un portátil de 8 GB
  // eso es justo la memoria que después falta para los hilos de cálculo (correo de Eduardo,
  // 19-sep-2026: «1 hilo de los 4 previstos»). La instancia que solo busca carga el modelo en la
  // primera búsqueda, que es cuando de verdad le hace falta.
  if (warmModel && !escribo) {
    log.info('Esta instancia solo busca: el modelo se cargará con la primera búsqueda, no ahora');
  }
  if (warmModel && escribo) {
    diagnostico.marcarFase('cargando_modelo');
    try {
      await warmup();
    } catch (err) {
      // Sin modelo no se puede indexar NI buscar: todo fichero fallará. El error se marca
      // aquí y ya NO lo borra el indexado que viene a continuación (antes, el `setActivo()`
      // final de `indexFolder` lo pisaba y la causa desaparecía de `estado_servidor`).
      log.error('No se pudo cargar el modelo de embedding', { err: String(err) });
      setError(err);
      diagnostico.informar('fallo_arranque', { fase: 'cargando_modelo', causa: String(err?.message ?? err) }).catch(() => {});
    } finally {
      diagnostico.finFase();
    }
  }

  // Solo pruebas automáticas: una excepción sin capturar de verdad (con stdio sano) se sigue
  // tratando como caída aunque su código sea EPIPE; solo el eco del cierre de Claude no lo es.
  if (process.env.ROBIN_PRUEBA_EXCEPCION) {
    setTimeout(() => {
      const e = new Error('excepción de prueba');
      if (process.env.ROBIN_PRUEBA_EXCEPCION === 'EPIPE') Object.assign(e, { code: 'EPIPE', syscall: 'write' });
      throw e;
    }, 300);
  }
  // Solo pruebas automáticas: una promesa rechazada que nadie recoge no debe tumbar el servidor.
  // DESPUÉS de cargar el modelo a propósito: es onnxruntime-web (Emscripten) el que instala el
  // manejador que relanza los rechazos; antes de cargarlo la prueba no probaba nada.
  if (process.env.ROBIN_PRUEBA_RECHAZO === '1') {
    setTimeout(() => {
      Promise.reject(new Error('rechazo de prueba leyendo /Users/prueba/Expedientes/Pérez - Divorcio/demanda.pdf'));
    }, 300);
  }

  // 3. Indexado inicial (incremental) y watcher: solo la instancia que escribe.
  const indexar = async () => {
    if (initialIndex && hayCarpetas) {
      try {
        const resumen = await indexFolder({ force: false, reconciliarBorrados: true });
        log.info('Indexado inicial completado', resumen);
        // `resumen.errores` es ya solo lo que hay que ARREGLAR aquí: desde la 1.8.1, el documento
        // protegido, dañado o sin descargar no es un error sino un `no_indexables`, con su
        // explicación y su reintento (indexer.js, nube.js). Por si acaso queda alguno de los
        // antiguos, se siguen descontando los ROBIN_FICHERO_*.
        const deFichero = (resumen.errores_por_causa || [])
          .filter((c) => String(c.causa).startsWith('ROBIN_FICHERO_'))
          .reduce((n, c) => n + (c.ficheros || 0), 0);
        if (resumen.errores - deFichero > 0) {
          const top = resumen.errores_por_causa?.find((c) => !String(c.causa).startsWith('ROBIN_FICHERO_'));
          diagnostico
            .informar('errores_indexado', {
              fase: 'indexando',
              causa: top ? `${resumen.errores - deFichero} ficheros con error; causa principal: ${top.causa}` : `${resumen.errores - deFichero} ficheros con error`,
            })
            .catch(() => {});
        }
      } catch (err) {
        if (err?.code === 'ROBIN_OTRA_INSTANCIA') {
          // Otra instancia se ha quedado con el índice mientras esta lo abría: no es un fallo ni
          // un error que enseñar en `estado_servidor` (hasta la 1.9.0 salía como «Fallo en el
          // indexado inicial» y dejaba el servidor en error). Esta pasa a solo buscar.
          log.info('El índice lo ha tomado otra instancia mientras esta lo abría: esta solo busca');
          if (watch) esperarRelevo();
          return;
        }
        log.error('Fallo en el indexado inicial', { err: String(err) });
        setError(err);
        // El disco lleno se avisa aparte: no es un fichero raro, es el equipo, y es la causa de
        // que todo lo demás empiece a fallar a la vez (19-sep-2026).
        if (err?.code === 'ROBIN_DISCO_LLENO') {
          diagnostico
            .informar('disco_lleno', { fase: 'indexando', causa: 'no queda espacio en el disco: el indexado se ha parado' })
            .catch(() => {});
        }
      }
    }
    if (watch && hayCarpetas) {
      startWatcher();
      // Lo que apareció MIENTRAS se hacía el indexado inicial (el recorrido ya había pasado y el
      // vigilante aún no estaba) se recoge con un repaso incremental inmediato, sin esperar al de
      // cada 15 minutos (27-nov, test-incidencias-7nov: al tomar el relevo de una versión sin
      // huella, la nueva reindexa unos segundos y dos escritos nuevos se quedaban fuera).
      if (initialIndex) {
        vigilanteListo()
          .then(() => reescanear((config.roots || []).map((r) => r.path), { motivo: 'red_de_seguridad', soloSiCambia: true }))
          .catch(() => {});
      }
    }
    // Los documentos que la nube todavía no había traído no se quedan fuera: se pide su descarga
    // y se vuelve a mirar hasta indexarlos (nube.js). Solo la instancia que escribe.
    if (hayCarpetas) {
      // El cerrojo se comprueba en el momento de indexar, no al programar: entre una pasada y la
      // siguiente pueden pasar horas y el índice puede haber cambiado de dueño.
      const indexarSiEscribo = async (ruta) => {
        if (!escritor.soyEscritor()) return;
        return indexFile(ruta, { desdeNube: true });
      };
      nube.arrancar({ indexar: indexarSiEscribo });
      nube.revisar({ indexar: indexarSiEscribo, forzar: true })
        .catch((err) => log.warn('No se pudo revisar lo que falta por descargar', { err: String(err?.message ?? err) }));
    }
    diagnostico.arranqueCompleto();
  };

  // Espera a que la instancia que escribe muera (o suelte el cerrojo) para tomar el relevo.
  let relevo = null;
  const esperarRelevo = (demora = 0) => {
    if (relevo) return;
    if (demora > 0) {
      // Arrebatado a una versión anterior: se le deja terminar lo que tenga a medio escribir.
      relevo = setTimeout(() => {
        relevo = null;
        esperarRelevo();
      }, demora);
      relevo.unref?.();
      return;
    }
    relevo = setInterval(() => {
      if (!escritor.adquirir()) return;
      clearInterval(relevo);
      relevo = null;
      log.info('Esta instancia toma el relevo del índice');
      // El canal de la app lo servía la instancia muerta: su socket quedó huérfano y
      // iniciarControl lo detecta y lo sustituye.
      if (control) iniciarControl().catch((err) => log.warn('Canal de control no iniciado', { err: String(err) }));
      abrirIndice(true)
        .then(() => programarRevisionVersionesAntiguas())
        .then(indexar)
        .catch((err) => log.error('Fallo al tomar el relevo del índice', { err: String(err) }));
    }, 5000);
    relevo.unref?.();
  };

  // Otra instancia se ha quedado con el cerrojo mientras esta estaba parada (suspensión, un
  // lector que bloqueó el proceso más de dos minutos): esta pasa a LECTOR de forma ordenada. Deja
  // de vigilar, descarta lo que tuviera sin volcar del registro (lo escribiría encima del de la
  // otra) y el indexado en curso se corta antes de su siguiente escritura (indexer.js).
  escritor.alPerder(() => {
    log.warn('Otra instancia de RobinSearch ha tomado el índice: esta pasa a solo buscar');
    registry.descartarPendiente();
    stopWatcher().catch((err) => log.warn('No se pudo parar el vigilante', { err: String(err) }));
    // Y se deja de perseguir lo que falta por bajar de la nube: escribe en el índice, y el índice
    // ya no es de esta instancia. Al tomar el relevo se vuelve a arrancar con el resto.
    nube.parar();
    if (watch) esperarRelevo();
  });

  if (escribo) {
    await indexar();
  } else if (!watch) {
    // Modo IT (--silent): no hay relevo que esperar; se dice y se sale.
    setError('Otra instancia de RobinSearch está usando este mismo directorio de datos. Ciérrala y vuelve a intentarlo.');
  } else {
    esperarRelevo(arrebatado ? escritor.GRACIA_ARREBATO_MS : 0);
  }
}

export default { bootstrap };
