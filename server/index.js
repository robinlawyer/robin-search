#!/usr/bin/env node
// RobinSearch — servidor MCP local (stdio). Expone las herramientas de búsqueda sobre
// los documentos del expediente. stdout está reservado para el protocolo JSON-RPC de MCP;
// todo el logging va a fichero y stderr.

// Antes que nada: con un Node demasiado antiguo se dice claro y se sale (version-node.js).
import './version-node.js';
// Y antes de abrir ninguna conexión: confiar también en los certificados del sistema, como el
// navegador (antivirus que revisan HTTPS y proxies de despacho; ver certificados-sistema.js).
import './certificados-sistema.js';
// IMPORTANTE: primero de todo, blindar stdout (redirige console.* de las librerías a stderr).
import './stdio-guard.js';

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

import { config, VERSION } from './config.js';
import { log } from './logger.js';
import { bootstrap } from './bootstrap.js';
import { fail } from './tools/util.js';
import * as diagnostico from './diagnostico.js';
import * as escritor from './escritor.js';
import * as registry from './indexer/registry.js';
import * as noLegibles from './indexer/ilegibles.js';
import { usarCertificadosDelSistema, proxyIgnorado } from './red-corporativa.js';
import { piezasDe } from './estructura/piezas.js';

import buscarDocumentos from './tools/buscar_documentos.js';
import indexarCarpeta from './tools/indexar_carpeta.js';
import obtenerFragmento from './tools/obtener_fragmento.js';
import obtenerDocumento from './tools/obtener_documento.js';
import indiceDocumento from './tools/indice_documento.js';
import leerSeccion from './tools/leer_seccion.js';
import listarDocumentos from './tools/listar_documentos_indexados.js';
import establecerExpedienteActivo from './tools/establecer_expediente_activo.js';
import elegirExpediente from './tools/elegir_expediente.js';
import fichaAsunto from './tools/ficha_asunto.js';
import { HERRAMIENTAS_DIRECTOR, MSG_SIN_DIRECTOR, directorDisponible, alCambiarDirector } from './director.js';
import estadoServidor from './tools/estado_servidor.js';
import siguientePorRevisar from './tools/siguiente_por_revisar.js';
import anotar from './tools/anotar.js';
import obtenerAnotaciones from './tools/obtener_anotaciones.js';
import cambiosExpediente from './tools/cambios_expediente.js';
import { HERRAMIENTAS_CONSULTA, alConsultar } from './consultas.js';
import { conAmbitoDeLlamada, ambitoDeLlamada } from './expedientes.js';
import buscarCorreos from './tools/buscar_correos.js';
import leerCorreo from './tools/leer_correo.js';
import leerAdjunto from './tools/leer_adjunto.js';
import archivarCorreo from './tools/archivar_correo.js';
import guardarBorrador from './tools/guardar_borrador.js';
import enviarCorreo from './tools/enviar_correo.js';
import reconectarRobinsearch from './tools/reconectar_robinsearch.js';
import { avisoSesion } from './auth/oauth.js';
import { state } from './state.js';
import { escribirStderr, stderrCerradoYa } from './tuberias.js';
import { isMainThread, parentPort } from 'node:worker_threads';
import { supervisado as supervisadoMotor } from './motor.js';
import fs from 'node:fs';

const TOOLS = [
  buscarDocumentos,
  indexarCarpeta,
  obtenerFragmento,
  obtenerDocumento,
  // Buscar por estructura (correo de Juan del 1-oct-2026): el índice de un documento y la lectura
  // de una sección, para seguir las remisiones internas («según el Anexo II»).
  indiceDocumento,
  leerSeccion,
  listarDocumentos,
  establecerExpedienteActivo,
  // Elegir el expediente con la ventana de carpetas del sistema (propuesta de Juan, 1-oct-2026).
  elegirExpediente,
  // La ficha de estado de cada asunto, para el director de asunto de «Hola Robin» (despacho
  // agéntico, fase 1; documento de Juan del 12-oct-2026): un asunto = una o varias carpetas.
  // Solo se ofrece si la cuenta tiene el director (director.js; Juan, 30-nov-2026).
  fichaAsunto,
  estadoServidor,
  // Barrido exhaustivo del expediente (due diligence sobre lo que no cabe en contexto).
  siguientePorRevisar,
  anotar,
  obtenerAnotaciones,
  // Delta del data room respecto de lo revisado (1-oct-2026).
  cambiosExpediente,
  // Correo del abogado (1.7.0). Viven aquí, en su ordenador, por la misma razón que los
  // expedientes: la contraseña del buzón de un despacho es el acceso a su correspondencia
  // entera, y esa no la custodiamos nosotros. Se ofrecen siempre; si no hay cuenta conectada,
  // cada una lo dice y explica dónde se conecta.
  buscarCorreos,
  leerCorreo,
  leerAdjunto,
  archivarCorreo,
  guardarBorrador,
  enviarCorreo,
  // Reconectar con un código desde cualquier navegador (Juan, 8-oct-2026, caso Pedro).
  reconectarRobinsearch,
];

// Avisos para que el abogado se entere MIENTRAS trabaja, aunque nunca abra RobinDesktop (Juan,
// 8-oct-2026): una versión nueva y una licencia a punto de vencer. Van en la respuesta de la
// herramienta, como mucho una vez cada 6 horas cada uno, para que Claude se lo diga.
const CADA_AVISO_MS = 6 * 3600 * 1000;
// 27-oct-2026 (Juan, Claude Desktop): los resultados ya no llevan órdenes («Díselo al
// abogado»), que Desktop descarta por no venir del usuario; llevan datos. Qué hacer con ellos
// va aquí y en la descripción de las herramientas, el canal que el cliente reconoce del servidor.
const INSTRUCCIONES =
  'RobinSearch busca en los expedientes del despacho, en este ordenador. Campos de servicio en ' +
  'los resultados: "cambios_desde_tu_ultima_consulta" son los documentos del expediente que han ' +
  'entrado, cambiado o salido y aún no se le han contado al abogado: cuéntaselos una vez, en el ' +
  'momento que indique "cuando_contarlo", y sigue con lo que ha pedido. "aviso_robinsearch" es un ' +
  'aviso del servicio para el abogado (una versión nueva, la licencia a punto de vencer): ' +
  'trasládaselo en una línea. "indexado_en_curso" quiere decir que los documentos ya se están ' +
  'indexando y entrarán solos: no hace falta repetir la petición.';

const _ultimoAviso = new Map();
function avisosParaElChat() {
  const out = [];
  const ahora = Date.now();
  const sesion = avisoSesion();
  if (sesion && ahora - (_ultimoAviso.get('sesion') || 0) > CADA_AVISO_MS) {
    out.push(sesion);
    _ultimoAviso.set('sesion', ahora);
  }
  const nueva = state.actualizacionDisponible;
  // Bajo el supervisor la versión nueva se instala sola (motor.js): no hay nada que pedirle.
  if (nueva && !supervisadoMotor() && _ultimoAviso.get('version') !== nueva) {
    out.push(`RobinSearch ${nueva} ya está disponible (este ordenador tiene la ${VERSION}). Se instala ` +
      'con el botón de RobinDesktop o descargándola en robinlawyer.ai/descargas y abriéndola con Claude; la sesión se conserva.');
    _ultimoAviso.set('version', nueva);
  }
  const minima = state.versionMinimaAnunciada;
  if (minima && _ultimoAviso.get('minima') !== minima.version) {
    out.push(`A partir del ${minima.desde || 'próximo cambio'} RobinLawyer.ai dejará de aceptar versiones de RobinSearch anteriores a la ${minima.version}; ` +
      `este ordenador tiene la ${VERSION}. Se actualiza desde RobinDesktop o robinlawyer.ai/descargas.`);
    _ultimoAviso.set('minima', minima.version);
  }
  return out;
}

const byName = new Map(TOOLS.map((t) => [t.definition.name, t]));

async function main() {
  // Antes de cualquier conexión: los certificados raíz que IT instala en el sistema (red-corporativa.js).
  const certificados = usarCertificadosDelSistema();
  log.info('Certificados del sistema', certificados);
  if (proxyIgnorado()) {
    log.warn('Hay un proxy configurado en el entorno pero Node no lo usa (falta NODE_USE_ENV_PROXY=1)');
  }

  // Salida ordenada (Claude cierra, SIGTERM, stdin cerrado) frente a caída: la primera suelta el
  // índice y borra la marca de fase; una caída deja la marca y el siguiente arranque la atiende.
  // Antes, una promesa rechazada sin capturar tumbaba el proceso en silencio.
  const { salirLimpio } = diagnostico.instalarManejadores({
    alCerrar: () => {
      registry.guardarPendiente();
      noLegibles.guardarYa();
      escritor.soltar();
    },
  });

  const server = new Server(
    { name: 'robin-search', version: VERSION },
    { capabilities: { tools: { listChanged: true } }, instructions: INSTRUCCIONES },
  );
  // Un certificado nuevo que enciende o apaga el director: que Claude vuelva a pedir la lista.
  alCambiarDirector(() => { server.sendToolListChanged().catch(() => {}); });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: (directorDisponible() ? TOOLS : TOOLS.filter((t) => !HERRAMIENTAS_DIRECTOR.has(t.definition.name))).map((t) => ({
      name: t.definition.name,
      title: t.definition.title,
      description: t.definition.description,
      inputSchema: t.definition.inputSchema,
      annotations: t.definition.annotations,
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, (request) => conAmbitoDeLlamada(async () => {
    const { name, arguments: args } = request.params;
    const tool = byName.get(name);
    if (!tool) return fail(`Herramienta desconocida: ${name}`);
    if (HERRAMIENTAS_DIRECTOR.has(name) && !directorDisponible()) return fail(MSG_SIN_DIRECTOR);
    // Solo pruebas (supervisor): el hilo muere en mitad de esta herramienta, una vez.
    if (process.env.ROBIN_PRUEBA_TUMBAR_UNA_VEZ && process.env.ROBIN_PRUEBA_TUMBAR_HERRAMIENTA === name) {
      try {
        fs.rmSync(process.env.ROBIN_PRUEBA_TUMBAR_UNA_VEZ);
        setImmediate(() => {
          throw new Error('RuntimeError: Aborted() (prueba)');
        });
        await new Promise(() => {});
      } catch {
        /* ya se tumbó una vez */
      }
    }
    try {
      // El aviso de cambios va con el expediente que ESTA llamada ha leído (lo anota
      // exigirExpediente en su contexto, abierto por conAmbitoDeLlamada), no con el activo de
      // después, que otra conversación ha podido cambiar mientras tanto. Si la llamada no ha leído
      // ninguno (limpiar), no hay aviso.
      const res = await tool.handler(args || {});
      // 6-oct-2026 (Juan): lo que ha cambiado en el expediente y aún no se le ha contado al
      // abogado, para que Claude se lo diga sin que lo pregunte. 8-oct: sin depender de una pausa
      // (un chat nuevo a los diez minutos comparte este mismo proceso; ver consultas.js).
      if (HERRAMIENTAS_CONSULTA.has(name) && !res?.isError && res?.structuredContent) {
        const cambios = alConsultar(ambitoDeLlamada());
        if (cambios) {
          res.structuredContent = { ...res.structuredContent, cambios_desde_tu_ultima_consulta: cambios };
          res.content = [
            { type: 'text', text: JSON.stringify(res.structuredContent, null, 2) },
            ...(res.content || []).slice(1),
          ];
        }
      }
      if (name !== 'estado_servidor' && res?.structuredContent) {
        const avisos = avisosParaElChat();
        if (avisos.length) {
          res.structuredContent = { ...res.structuredContent, aviso_robinsearch: avisos.join(' ') };
          res.content = [
            { type: 'text', text: JSON.stringify(res.structuredContent, null, 2) },
            ...(res.content || []).slice(1),
          ];
        }
      }
      // PUNTO DE RESPUESTA ÚNICO: todo lo que devuelven las herramientas vuelve a Claude por aquí.
      // Aquí va el filtro de salida del anonimizador cuando se enchufe. Las herramientas de
      // estructura (indice_documento, leer_seccion y la sección de cada fragmento de
      // buscar_documentos) dejan en piezasDe(res) qué texto del despacho llevan y en qué posición
      // del documento, para tapar con el documento entero a la vista (condición de Juan, 1-oct-2026).
      if (process.env.ROBIN_PRUEBA_PIEZAS === '1' && res?.structuredContent) {
        res.structuredContent = { ...res.structuredContent, _piezas_prueba: piezasDe(res).flatMap((d) => d.piezas.map((p) => p.valor)) };
      }
      return res;
    } catch (err) {
      log.error('Error ejecutando herramienta', { name, err: String(err) });
      return fail(`Error ejecutando ${name}: ${err?.message ?? err}`);
    }
  }));

  server.onclose = () => salirLimpio('cliente_desconectado');
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Sin esto, al cerrar Claude el proceso seguía vivo (el watcher lo mantiene) hasta que lo
  // mataban a la fuerza: un huérfano con el índice abierto. Solo si llegó a hablar un cliente:
  // lanzado sin entrada (stdin a /dev/null: pruebas, un servicio de IT), el fin de stdin llega
  // al instante y no significa que nadie se haya ido.
  let huboCliente = false;
  process.stdin.on('data', () => {
    huboCliente = true;
  });
  process.stdin.on('end', () => {
    if (huboCliente) salirLimpio('stdin_cerrado');
  });
  log.info('Servidor MCP conectado (stdio)', { carpeta: config.watchedFolder, supervisado: !isMainThread });
  // Bajo el supervisor (1.13.0): le dice dónde están los datos, para recoger lo que deje este hilo
  // si muere (su marca de fase y sus cerrojos).
  if (!isMainThread) parentPort?.postMessage({ robin: 'dataDir', dataDir: config.dataDir });
  // HUELLA en el registro de Claude (23-sep-2026). Claude guarda lo que el servidor
  // escribe por stderr en «mcp-server-<nombre>.log», y ese <nombre> lo pone la
  // instalación: en tres equipos Windows de la 1.8.4 no había NINGÚN fichero cuyo
  // nombre contuviera «robinsearch» (claude_log: sin_fichero), así que toda
  // reapertura volvía a quedar como caída INCIERTA. Con esta línea nuestro registro
  // se reconoce por lo que DICE y no por cómo se llame el fichero. stderr es seguro
  // en MCP stdio: stdout está reservado al protocolo JSON-RPC.
  // 🔴 29-sep-2026: con el Node que trae Claude (UtilityProcess) stderr acaba en main.log,
  // no en «mcp-server-<nombre>.log»; el registro se reconoce sobre todo por la ETIQUETA
  // con que Claude firma nuestras líneas (diagnostico.js, fuenteLogClaude).
  // Con la tubería ya rota por Claude no se escribe (tuberias.js; el oyente de stdio-guard recoge el error).
  if (!stderrCerradoYa()) process.stderr.write(`robin-search: servidor listo (v${VERSION})\n`);

  // El indexado inicial y el watcher arrancan en segundo plano: el servidor responde
  // desde el primer momento (estado_servidor informará "indexando"). Se espera a que Claude
  // termine el saludo (`initialized`): arrancar antes metía trabajo síncrono entre la llegada de
  // `initialize` y su respuesta, y con un índice grande Claude cortaba por tiempo. Sin cliente
  // (pruebas, servicio de IT) se arranca igual a los pocos segundos.
  let arrancado = false;
  const arrancar = () => {
    if (arrancado) return;
    arrancado = true;
    bootstrap({ initialIndex: true, watch: true, warmModel: true, control: true }).catch((err) =>
      log.error('Fallo en bootstrap', { err: String(err) }),
    );
  };
  server.oninitialized = () => setImmediate(arrancar);
  setTimeout(arrancar, 3000); // sin unref: sin cliente, es lo que mantiene vivo el proceso
}

main().catch((err) => {
  log.error('Fallo fatal al arrancar el servidor', { err: String(err) });
  escribirStderr(`robin-search: fallo al arrancar: ${err?.message ?? err}\n`);
  process.exit(1);
});
