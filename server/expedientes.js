// Expedientes — detección y resolución del expediente activo.
//
// Un expediente es la carpeta de un caso (un cliente). El aislamiento entre expedientes es
// el comportamiento POR DEFECTO de RobinSearch: ninguna herramienta de lectura devuelve
// contenido si no se sabe de qué expediente se está hablando. Traer contexto del caso B en
// una consulta sobre el caso A no es ruido: es un riesgo de conflicto de intereses y de
// secreto profesional (art. 21 EGAE / art. 542.3 LOPJ).

import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import {
  config,
  expedienteForLogicalPath,
  EXPEDIENTE_SIN_CARPETA,
} from './config.js';
import * as registry from './indexer/registry.js';
import { rutas, tipoReal } from './rutas.js';
import { state } from './state.js';
import { dentroDelExpedienteEnDisco } from './aislamiento-disco.js';
import { conCerrojoDeFichero, escribirJson, leerJson } from './persistencia.js';

// Normaliza un nombre para comparar de forma tolerante: sin tildes, minúsculas y con
// cualquier separador (espacio, guion, guion bajo, punto) colapsado a "-". Así el slug del
// matter de Robin Lawyer ("ines-perez-divorcio") casa con la carpeta real del disco
// ("Inés Pérez - Divorcio") sin que el abogado tenga que renombrar nada.
export function slug(s) {
  return String(s ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// Expedientes presentes EN EL ÍNDICE (los que realmente se pueden consultar), con su recuento
// de documentos y fragmentos.
export function detectarIndexados() {
  const mapa = new Map();
  for (const e of registry.all()) {
    const exp = e.expediente || expedienteForLogicalPath(e.rutaRelativa);
    const acc = mapa.get(exp) || { expediente: exp, documentos: 0, fragmentos: 0, sin_ocr: 0 };
    if (e.sinOcr) acc.sin_ocr += 1;
    else {
      acc.documentos += 1;
      acc.fragmentos += e.numChunks || 0;
    }
    mapa.set(exp, acc);
  }
  return [...mapa.values()].sort((a, b) => a.expediente.localeCompare(b.expediente));
}

// Expedientes presentes EN DISCO bajo las carpetas vigiladas, aunque aún no estén indexados.
// Se usa para que `establecer_expediente_activo` funcione mientras el indexado inicial de un
// caso recién copiado sigue en curso, en lugar de dar un "no existe" engañoso.
export function detectarEnDisco() {
  const out = new Set();
  const depth = config.expedienteDepth;
  for (const root of config.roots) {
    if (depth === 0) {
      out.add(root.name);
      continue;
    }
    // Recorre `depth` niveles de subcarpetas por debajo de la raíz.
    let nivel = [{ abs: root.path, id: root.name }];
    for (let d = 0; d < depth; d += 1) {
      const siguiente = [];
      for (const nodo of nivel) {
        let entries = [];
        try {
          entries = fs.readdirSync(nodo.abs, { withFileTypes: true });
        } catch {
          continue;
        }
        // tipoReal y no isFile()/isDirectory(): en Windows las carpetas de OneDrive/SharePoint
        // bajo demanda y las junctions llegan como «enlace» y no salían como expedientes.
        let haySuelto = false;
        for (const en of entries) {
          if (en.name.startsWith('.')) continue;
          const abs = path.join(nodo.abs, en.name);
          const tipo = tipoReal(abs, en);
          if (tipo === 'fichero') haySuelto = true;
          if (tipo !== 'carpeta' || rutas.dentroDe(abs, config.dataDir)) continue;
          if (!en.isDirectory() && !dentroDelExpedienteEnDisco(abs, { carpeta: true })) continue;
          siguiente.push({ abs, id: `${nodo.id}/${en.name}` });
        }
        // Un fichero suelto en este nivel hace que la propia carpeta sea un expediente.
        if (haySuelto) out.add(nodo.id);
      }
      nivel = siguiente;
    }
    for (const nodo of nivel) out.add(nodo.id);
  }
  return [...out].sort((a, b) => a.localeCompare(b));
}

// Catálogo completo: lo indexado (con contadores) más lo que está en disco pendiente de indexar.
export function catalogo() {
  const indexados = detectarIndexados();
  const vistos = new Set(indexados.map((e) => e.expediente));
  const out = [...indexados];
  for (const id of detectarEnDisco()) {
    if (!vistos.has(id)) out.push({ expediente: id, documentos: 0, fragmentos: 0, sin_ocr: 0 });
  }
  // Todo id que sale en el catálogo (estado_servidor lo enseña tal cual) es un id de verdad: si
  // vuelve y ya no está, no se cambia por uno parecido (ver _emitidos; Codex, 12.ª ronda).
  emitir(...out.map((e) => e.expediente));
  return out.sort((a, b) => a.expediente.localeCompare(b.expediente));
}

// Ids que este proceso ha dado como válidos (fijados, resueltos o devueltos para reutilizar). Si
// uno vuelve y su carpeta ya no está, NO se busca uno parecido: el parecido (mayúsculas, forma
// Unicode, slug) es para lo que escribe el abogado, no para un id que ya fue de otro expediente
// (revisión de Codex, 11.ª ronda: «Clientes/RUIZ» → «Clientes/Ruiz»; «Cliente-Ana» → «Cliente Ana»).
// Se guardan en la carpeta de datos (rutas lógicas del propio equipo; nunca se envían), para que
// tampoco tras reiniciar se cambie un id retirado por otro parecido (Codex, 12.ª ronda).
const MAX_EMITIDOS = 100000;
let _emitidos = null;
// Tras perder el registro, todas las instancias evitan el parecido durante 30 días (se anota en el
// propio fichero al rehacerlo; revisión de Codex, 17.ª ronda).
const CAUTELA_TRAS_PERDIDA_MS = 30 * 24 * 3600 * 1000;
let _cautelaHasta = 0;
let _recuperando = false;
let _sinGuardar = false; // la última escritura falló: se reintenta en la siguiente ocasión
const rutaEmitidos = () => path.join(config.dataDir, 'ids-expedientes.json');
// true si se ha podido leer (o no existe todavía); false si la lectura ha fallado (disco ocupado,
// permisos): entonces NO se escribe, porque se guardaría una copia sin lo de otra instancia
// (revisión de Codex, 14.ª ronda).
function leerEmitidosDeDisco(set) {
  try {
    const r = leerJson(rutaEmitidos(), { validar: (v) => v && Array.isArray(v.ids) });
    if (r.estado === 'ok') {
      for (const id of r.valor.ids) if (typeof id === 'string') set.add(id);
      // Otra instancia lo rehízo tras perderlo: lo que falta puede ser un id retirado.
      _cautelaHasta = Math.max(_cautelaHasta, Number(r.valor.cautela_hasta) || 0);
      // Recuperado de la copia .bak: puede ir una escritura por detrás (revisión de Codex, 18.ª ronda).
      // El plazo cuenta desde la PRIMERA recuperación (no se renueva en cada lectura) y el fichero
      // principal se rehace con él en la siguiente escritura (Codex, 19.ª ronda).
      if (r.recuperado) {
        // 30 días desde el PRINCIPIO de cada episodio de recuperación; las lecturas del mismo
        // episodio no lo renuevan (Codex, 19.ª y 20.ª rondas).
        if (!_recuperando) _cautelaHasta = Math.max(_cautelaHasta, Date.now() + CAUTELA_TRAS_PERDIDA_MS);
        _recuperando = true;
        _sinGuardar = true;
      } else {
        _recuperando = false; // el fichero principal vuelve a estar bien: se cierra el episodio
      }
    }
    // Dañado y sin copia buena: lo guardado se ha perdido. Mientras viva este proceso no se busca
    // por parecido (podría ser un id retirado que solo estaba ahí; revisión de Codex, 16.ª ronda).
    // Dañado y sin copia: SIEMPRE es una pérdida nueva (leerJson aparta el fichero dañado), así que
    // abre sus propios 30 días (Codex, 20.ª ronda).
    if (r.estado === 'corrupto') {
      _cautelaHasta = Math.max(_cautelaHasta, Date.now() + CAUTELA_TRAS_PERDIDA_MS);
      _sinGuardar = true;
    }
    return true; // se ha podido leer (al escribir se rehace con lo que hay en memoria)
  } catch {
    return false;
  }
}
function emitidos() {
  if (_emitidos) return _emitidos;
  _emitidos = new Set();
  leerEmitidosDeDisco(_emitidos);
  return _emitidos;
}
function emitir(...ids) {
  const set = emitidos();
  let nuevos = false;
  for (const id of ids) {
    if (typeof id === 'string' && id && !set.has(id)) { set.add(id); nuevos = true; }
  }
  if (nuevos || _sinGuardar) {
    // Con cerrojo y UNIENDO con lo que hay en disco: Claude puede arrancar dos instancias con la
    // misma carpeta de datos, y una no debe borrar lo que guardó la otra (Codex, 13.ª ronda).
    try {
      const guardado = conCerrojoDeFichero(rutaEmitidos(), () => {
        if (!leerEmitidosDeDisco(set)) return false;
        const datos = { ids: [...set].slice(-MAX_EMITIDOS) };
        if (_cautelaHasta > Date.now()) datos.cautela_hasta = _cautelaHasta;
        escribirJson(rutaEmitidos(), datos, { bak: true });
        return true;
      }, { esperaMaxMs: 2000 });
      _sinGuardar = !guardado;
    } catch {
      _sinGuardar = true; // no impide trabajar: queda en memoria y se reintenta
    }
  }
  return ids[0];
}

export function nombresConocidos() {
  return catalogo().map((e) => e.expediente);
}

// Un candidato del catálogo solo vale si su carpeta sigue en el disco con ese nombre (sin distinguir
// mayúsculas donde el disco no las distingue): una carpeta renombrada o desaparecida no se cambia
// por otra (1.14.0). Devuelve el id con el nombre REAL del disco, que es como está en el índice.
function confirmar(id, conocidos, { exacto = false } = {}) {
  if (id === EXPEDIENTE_SIN_CARPETA) return { ok: true, expediente: emitir(id), conocidos };
  const carpeta = rutaAbsoluta(id);
  const real = carpeta && expedienteDeCarpeta(carpeta);
  // Los expedientes de ficheros sueltos pueden estar por encima del depth.
  const idReal = real?.ok ? real.expediente : real?.raiz;
  // Un id del catálogo pedido tal cual: el disco tiene que dar ESE id. Si da otro (un enlace o una
  // carpeta retirada que ahora resuelve a otra), no vale (revisión de Codex de la fusión, 27-nov).
  if (exacto) {
    return idReal === id ? { ok: true, expediente: emitir(id), conocidos } : { ok: false, motivo: 'desconocido', conocidos };
  }
  if (idReal && rutas.claveNombre(idReal) === rutas.claveNombre(id)) {
    return { ok: true, expediente: emitir(idReal), conocidos };
  }
  return { ok: false, motivo: 'desconocido', conocidos };
}

// Un id más hondo que el expediente («Raíz/Caso/02 Prueba»): se busca su carpeta en el disco y
// vale si el expediente que sale es ESE id. Exacto; sin distinguir mayúsculas solo si el disco no
// las distingue y el id no se ha dado antes como otro (registro de ids, cautela). null si no es un
// id de subcarpeta.
function resolverSubcarpeta(crudo, conocidos) {
  const bruto = crudo.replace(/^\/+|\/+$/g, '');
  const partes = bruto.split('/');
  if (partes.length <= config.expedienteDepth + 1) return null;
  const desconocido = { ok: false, motivo: 'desconocido', conocidos };
  if (partes.some((p) => !p || p === '.' || p === '..')) return desconocido;
  const raiz = config.roots.find((r) => r.name === partes[0]) ||
    config.roots.find((r) => rutas.claveNombre(r.name) === rutas.claveNombre(partes[0]));
  if (!raiz) return desconocido;
  const elegido = expedienteDeCarpeta(path.join(raiz.path, ...partes.slice(1)));
  if (!elegido.ok) return desconocido;
  // Exacto, con sus espacios: una subcarpeta «Prueba » elegida en la ventana se puede volver a
  // usar (revisión de Codex de la fusión, 27-nov).
  if (elegido.expediente === bruto) return { ok: true, expediente: emitir(elegido.expediente), exacta: elegido.exacta, conocidos };
  // Lo que no es exacto: sin espacios alrededor (recortado podría ser otra carpeta), y sin que el id
  // se haya dado antes — releyendo primero el registro, que otra instancia puede haberlo guardado
  // (revisión de Codex de la fusión, 27-nov).
  if (crudo !== crudo.trim()) return desconocido;
  if (rutas.claveNombre(elegido.expediente) !== rutas.claveNombre(bruto)) return desconocido;
  if (!leerEmitidosDeDisco(emitidos()) || emitidos().has(bruto) || _cautelaHasta > Date.now()) return desconocido;
  return { ok: true, expediente: emitir(elegido.expediente), exacta: elegido.exacta, conocidos };
}

// Resuelve el nombre que da el cliente contra los expedientes conocidos.
// Cascada de estrategias, de la más estricta a la más tolerante; en cuanto una estrategia
// produce EXACTAMENTE un candidato, gana. Si produce varios, se devuelve ambigüedad con los
// candidatos: NUNCA se elige uno "a ojo", porque elegir mal es exactamente la fuga que esto
// viene a evitar.
export function resolver(nombre) {
  const conocidos = nombresConocidos();
  // Primero el id EXACTO, sin recortar: «R/Caso » y «R/Caso» pueden ser dos clientes (revisión de
  // Codex, 25-nov, 7.ª ronda). La barra invertida solo separa carpetas en Windows: en macOS y Linux
  // puede ser parte de un nombre.
  const original = String(nombre ?? '');
  const crudo = (process.platform === 'win32' ? original.replace(/\\/g, '/') : original).replace(/^\/+|\/+$/g, '');
  if (crudo.trim() && conocidos.includes(crudo)) return confirmar(crudo, conocidos, { exacto: true });
  // Un id de SUBCARPETA (más hondo que el expediente) no está en el catálogo: se confirma en el disco,
  // exacto (ver resolverSubcarpeta).
  const sub = resolverSubcarpeta(crudo, conocidos);
  if (sub) return sub;
  // Antes de buscar por parecido, lo que hayan guardado otras instancias desde que se cargó
  // (revisión de Codex, 14.ª ronda).
  // Si no se ha podido leer, no se busca por parecido: podría ser un id retirado que guardó otra
  // instancia (revisión de Codex, 15.ª ronda). Lo exacto ya se ha resuelto arriba.
  if (crudo.trim() && (!leerEmitidosDeDisco(emitidos()) || _cautelaHasta > Date.now())) return { ok: false, motivo: 'desconocido', conocidos };
  if (emitidos().has(crudo)) return { ok: false, motivo: 'desconocido', conocidos };
  const bruto = crudo.trim().replace(/^\/+|\/+$/g, '');
  if (!bruto) return { ok: false, motivo: 'vacio', conocidos };
  // Con espacios alrededor y sin coincidencia exacta NO se recorta para buscar otro: puede ser el id
  // de una carpeta «Ruiz » que ya no está, y recortado sería «Ruiz», otro cliente (Codex, 9.ª ronda).
  if (crudo !== crudo.trim()) return { ok: false, motivo: 'desconocido', conocidos };

  const partes = bruto.split('/');
  if (partes.some((p) => !p || p === '.' || p === '..')) return { ok: false, motivo: 'desconocido', conocidos };
  // Los ids más hondos que el expediente ya los ha resuelto resolverSubcarpeta.
  if (partes.length > config.expedienteDepth + 1) return { ok: false, motivo: 'desconocido', conocidos };

  const ultimo = (s) => s.split('/').pop();
  const igual = (a, b) => rutas.claveNombre(a) === rutas.claveNombre(b) ||
    a.normalize('NFC').toLowerCase() === b.normalize('NFC').toLowerCase();
  // Un id COMPLETO («Raíz/Carpeta», el que el servidor devuelve para reutilizar) solo vale exacto o
  // sin distinguir mayúsculas ni la forma Unicode: si su carpeta ya no está, el parecido (slug)
  // podía llevar a «Raíz/Ruiz 64» desde «Raíz/Ruiz-64», otro cliente (revisión de Codex, 10.ª ronda).
  if (bruto.includes('/')) {
    const hits = conocidos.filter((c) => c === bruto || igual(c, bruto));
    const exactos = hits.filter((c) => c === bruto);
    if (exactos.length === 1) return confirmar(exactos[0], conocidos, { exacto: true });
    if (hits.length === 1) return confirmar(hits[0], conocidos);
    if (hits.length > 1) return { ok: false, motivo: 'ambiguo', candidatos: hits, conocidos };
    return { ok: false, motivo: 'desconocido', conocidos };
  }
  const estrategias = [
    (c) => c === bruto,                                     // id exacto
    (c) => igual(c, bruto),                                 // id sin distinguir mayúsculas
    (c) => ultimo(c) === bruto,                             // nombre de la carpeta del caso
    (c) => igual(ultimo(c), bruto),
    (c) => slug(c) === slug(bruto),                         // slug del id completo
    (c) => slug(ultimo(c)) === slug(bruto),                 // slug de la carpeta del caso
  ];

  for (const test of estrategias) {
    const hits = conocidos.filter(test);
    if (hits.length === 1) return confirmar(hits[0], conocidos);
    if (hits.length > 1) return { ok: false, motivo: 'ambiguo', candidatos: hits, conocidos };
  }
  const carpeta = rutaAbsoluta(bruto);
  if (carpeta && expedienteDeCarpeta(carpeta).motivo === 'raiz') return { ok: false, motivo: 'raiz', conocidos };
  return { ok: false, motivo: 'desconocido', conocidos };
}

// Ruta absoluta en disco de un expediente. El id es `nombreRaíz/subcarpetas...`, así que se
// traduce contra la raíz configurada. Devuelve null si el expediente no cuelga de ninguna.
export function rutaAbsoluta(expedienteId) {
  if (!expedienteId || expedienteId === EXPEDIENTE_SIN_CARPETA) return null;
  const [nombreRaiz, ...resto] = String(expedienteId).split('/');
  const raiz = config.roots.find((x) => x.name === nombreRaiz);
  if (!raiz) return null;
  return resto.length ? path.join(raiz.path, ...resto) : raiz.path;
}

// La SELECCIÓN de trabajo es una lista de expedientes. Lo normal es uno; varios cuando el
// abogado lo pide expresamente (un asunto con la documentación repartida en carpetas separadas,
// o dos casos conexos). Hacia fuera se conserva la forma de siempre: `getActivo()` devuelve un
// texto si hay uno, una lista si hay varios y null si no hay ninguno, para no romper a quien ya
// lee `expediente_activo` como texto.
// Sin recortar: el resolvedor prueba primero el texto tal cual (un id puede acabar en espacio) y
// después la versión recortada (revisión de Codex, 7.ª ronda).
export function normalizarSeleccion(x) {
  return listaIds(x);
}

// Ids que YA son del catálogo (resueltos): se guardan y comparan tal cual, sin recortar. Recortar
// convertía «R/Caso » en «R/Caso», que puede ser otro expediente (revisión de Codex, 7.ª ronda).
// normalizarSeleccion (con trim) es solo para lo que escribe el cliente, antes de resolverlo.
export function listaIds(x) {
  const lista = (Array.isArray(x) ? x : [x]).filter((v) => typeof v === 'string' && v.trim() !== '');
  return [...new Set(lista)];
}

// La notificación de cambios usa el ámbito resuelto por la herramienta, aunque otro chat
// cambie la selección activa mientras esta espera al índice.
const llamada = new AsyncLocalStorage();

export function conAmbitoDeLlamada(fn) {
  return llamada.run({}, fn);
}

export function ambitoDeLlamada() {
  return llamada.getStore()?.expediente ?? null;
}

function guardarAmbitoDeLlamada(expediente) {
  const contexto = llamada.getStore();
  if (contexto) contexto.expediente = expediente;
  return expediente;
}

function formaPublica(lista) {
  if (!lista || lista.length === 0) return null;
  return lista.length === 1 ? lista[0] : [...lista];
}

// Para los mensajes: «Madre/Pérez» o «Madre/Pérez» + «Madre/García».
export function etiqueta(sel) {
  return listaIds(sel).map((e) => `«${e}»`).join(' + ') || '(ninguno)';
}

export function getActivo() {
  return formaPublica(state.expedientesActivos);
}

export function esSeleccionDeSubcarpetas(seleccion) {
  return normalizarSeleccion(seleccion).some((id) => id.split('/').length > config.expedienteDepth + 1);
}

export function getActivos() {
  return [...(state.expedientesActivos || [])];
}

// VARIAS CONVERSACIONES A LA VEZ (27-oct-2026, al estudiar RobinSearch como conector remoto).
// Claude Desktop arranca UN proceso de RobinSearch y lo comparten todos sus chats; el protocolo
// no dice de qué chat viene cada llamada. Con el abogado en dos asuntos a la vez (Pérez en un
// chat, Acme en otro), el segundo `establecer_expediente_activo` cambiaba el expediente del
// primero, y la siguiente búsqueda de ese chat sin «expediente» contestaba con documentos del
// otro cliente, sin error. Ahora se recuerda qué expedientes se han fijado hace poco: si hay más
// de uno, una llamada que no diga el suyo NO se resuelve con el activo (podría ser el de la otra
// conversación) y se pide que lo indique. Con un solo asunto todo sigue igual.
const VENTANA_MS = (() => {
  const n = parseFloat(process.env.ROBIN_VENTANA_VARIOS_EXPEDIENTES_MIN);
  return (Number.isFinite(n) && n >= 0 ? n : 8 * 60) * 60 * 1000;
})();
const _fijados = new Map(); // expediente → cuándo se fijó por última vez

export function setActivo(expediente) {
  const lista = listaIds(expediente);
  for (const id of lista) emitir(id);
  state.expedientesActivos = lista;
  // OJO: sumar con «anadir» NO borra la selección anterior de la memoria. El servidor no sabe de
  // qué conversación viene la llamada: si la ampliación la hizo OTRO chat, borrarla haría pasar
  // la barrera a los dos (revisión de Codex, 25-nov). Tras «anadir», las lecturas piden el
  // parámetro "expediente" durante la ventana: más pesado, pero nunca mezcla clientes.
  // Cerrar un asunto deja a TODAS las conversaciones sin activo, pero NO borra la memoria de lo
  // fijado: si un chat cierra el suyo y otro fija C, un tercero que siguiera con A sin indicarlo
  // recibiría C (revisión de Codex, 25-nov). Lo fijado caduca solo, con la ventana. Una selección
  // de varios cuenta como UNA selección (la de una conversación).
  if (lista.length) _fijados.set(claveSeleccion(lista), { t: Date.now(), etiqueta: etiquetaSeleccion(lista) });
  return guardarAmbitoDeLlamada(getActivo());
}

// Cada apertura conserva sus carpetas aunque otra conversación cambie el activo.
const selecciones = new Map();

// La selección guardada de un seleccion_id (null si no existe).
export function seleccionDe(seleccionId) {
  const s = selecciones.get(seleccionId);
  return s ? [...s] : null;
}

export function identificarSeleccion(expediente) {
  const seleccion_id = randomUUID();
  selecciones.set(seleccion_id, listaIds(expediente));
  return { expediente, seleccion_id };
}

// Clave con la que se recuerda una selección: inequívoca (la lista ordenada en JSON: una carpeta
// que se llame «A + B» no coincide con la selección de A y B) y sin depender del orden. Para los
// mensajes, la etiqueta: el expediente si es uno (como en la 1.12.6) y «A + B» si son varios.
export function claveSeleccion(lista) {
  return JSON.stringify([...listaIds(lista)].sort());
}

function etiquetaSeleccion(lista) {
  const l = listaIds(lista);
  return l.length === 1 ? l[0] : [...l].sort().join(' + ');
}

export const SELECCION_ID = {
  type: 'string',
  description: 'Identificador de la selección de esta conversación, devuelto en pasa_en_cada_llamada.',
};

export const AVISO_CONVERSACIONES =
  'En el resto de esta conversación pasa SIEMPRE los valores de "pasa_en_cada_llamada" ' +
  'a las herramientas que consultan el expediente. El activo es común a todas las conversaciones.';

function candidatosParecidos(pedido, conocidos) {
  const nombre = (id) => slug(id.split('/').at(-1));
  const buscado = nombre(pedido);
  if (!buscado) return [];
  const trigramas = (s) => new Set(Array.from({ length: Math.max(1, s.length - 2) }, (_, i) => s.slice(i, i + 3)));
  const buscados = trigramas(buscado);
  return conocidos.map((id) => {
    const candidato = nombre(id);
    if (candidato.includes(buscado)) return { id, similitud: 1 };
    const partes = trigramas(candidato);
    const comunes = [...partes].filter((p) => buscados.has(p)).length;
    return { id, similitud: 2 * comunes / (partes.size + buscados.size) };
  }).filter((c) => c.similitud >= 0.45)
    .sort((a, b) => b.similitud - a.similitud || a.id.localeCompare(b.id))
    .slice(0, 5)
    .map(({ id }) => id);
}

export const FUERA_DE_SELECCION = 'No está en las carpetas seleccionadas.';

function resolverUno(pedido, seleccion) {
  const r = resolver(pedido);
  if (r.ok) return { ok: true, expediente: r.expediente };
  const activos = getActivos();
  if (seleccion || esSeleccionDeSubcarpetas(activos)) return { ok: false, error: FUERA_DE_SELECCION, extra: {} };
  const visibles = (ids) => activos.length ? ids.filter((id) => enAmbito(id, activos)) : ids;
  if (r.motivo === 'raiz') {
    return { ok: false, error: 'Elige una carpeta de expediente o una de sus subcarpetas.', extra: { motivo: 'raiz' } };
  }
  if (r.motivo === 'ambiguo') {
    return {
      ok: false,
      error: `El expediente "${pedido}" es ambiguo, indica su ruta completa.`,
      extra: { candidatos: visibles(r.candidatos).slice(0, 5) },
    };
  }
  const candidatos = candidatosParecidos(pedido, visibles(r.conocidos));
  return {
    ok: false,
    error: `No hay ningún expediente llamado "${pedido}".`,
    extra: candidatos.length ? { candidatos } : {},
  };
}

// El parámetro "subcarpeta" lo escribe el abogado («anexos»): se traduce, DENTRO del expediente
// ya autorizado, al nombre real de cada carpeta en el disco (exacto; si no hay, la única que
// coincide sin distinguir mayúsculas ni forma Unicode). Los filtros de ruta son exactos (un
// volumen que distingue mayúsculas puede tener «RUIZ» y «Ruiz»), así que sin esto «anexos» no
// encontraba «Anexos» (27-nov, test-carpetas). Si no hay carpeta, se deja como está escrito.
export function subcarpetaReal(expediente, subcarpeta) {
  const base = rutaAbsoluta(expediente);
  if (!base || !subcarpeta) return subcarpeta;
  const reales = [];
  let actual = base;
  for (const seg of String(subcarpeta).split('/').filter(Boolean)) {
    let nombres = [];
    try {
      nombres = fs.readdirSync(actual, { withFileTypes: true }).filter((e) => !e.name.startsWith('.')).map((e) => e.name);
    } catch {
      return subcarpeta;
    }
    const plano = (x) => x.normalize('NFC').toLowerCase();
    const elegido = nombres.includes(seg) ? seg : (() => {
      const hits = nombres.filter((n) => plano(n) === plano(seg));
      return hits.length === 1 ? hits[0] : null;
    })();
    if (!elegido) return subcarpeta;
    reales.push(elegido);
    actual = path.join(actual, elegido);
  }
  return reales.join('/');
}

// Para AUTORIZAR contra la selección de una conversación: segmentos exactos (los ids ya son los del
// disco). enAmbito compara sin distinguir la forma Unicode, y en un disco que distingue «Café» con
// é precompuesta de «Café» con acento combinante serían dos carpetas (revisión de Codex de la
// fusión, 27-nov).
function dentroExacto(id, seleccion) {
  return listaIds(seleccion).some((s) => id === s || id.startsWith(`${s}/`));
}

// Resuelve una lista entera: si UNO solo falla, falla todo (buscar en «los que sí» sin decirlo
// dejaría fuera un caso que el abogado cree estar consultando).
export function resolverVarios(pedidos, seleccion = null) {
  const out = [];
  for (const p of normalizarSeleccion(pedidos)) {
    const r = resolverUno(p, seleccion);
    if (!r.ok) return r;
    if (seleccion && !dentroExacto(r.expediente, seleccion)) return { ok: false, error: FUERA_DE_SELECCION, extra: {} };
    if (!out.includes(r.expediente)) out.push(r.expediente);
  }
  if (out.length === 0) return { ok: false, error: 'No se ha indicado ningún expediente.', extra: {} };
  return { ok: true, expedientes: out };
}

// ¿Cae `t` dentro de la ventana de «varias conversaciones»? (0 = ventana apagada.)
export function enVentanaDeConversaciones(t, ahora = Date.now()) {
  return VENTANA_MS > 0 && ahora - t <= VENTANA_MS;
}

// Otros expedientes fijados dentro de la ventana, además del activo.
export function otrosFijadosRecientes(ahora = Date.now()) {
  if (VENTANA_MS === 0) return []; // 0 = como hasta la 1.12.5 (pruebas de una sola conversación)
  const activa = getActivos().length ? claveSeleccion(getActivos()) : null;
  return [..._fijados]
    .filter(([clave, f]) => clave !== activa && ahora - f.t <= VENTANA_MS)
    .map(([, f]) => f.etiqueta);
}

// Núcleo de la política de aislamiento. Devuelve `{ ok, expediente }` o `{ ok:false, error }`
// con un error EXPLÍCITO. Nunca devuelve "todos los expedientes": si no se sabe cuál es, no
// se busca. `expediente` es un texto si la selección es de uno y una lista si es de varios;
// enAmbito/ambito/contadoresAmbito aceptan las dos formas.
// El expediente que ha usado DE VERDAD cada llamada a una herramienta (index.js la ejecuta dentro
// de `conAmbitoDeLlamada`). Con varias conversaciones a la vez, el activo global puede cambiar a
// mitad de una llamada; el aviso de cambios tiene que hablar del expediente que esa llamada leyó
// (revisión de Codex, 25-nov).
export function anotarAmbito(expediente) {
  guardarAmbitoDeLlamada(expediente);
}

export function exigirExpediente(explicito, seleccionId) {
  const g = exigirExpedienteSinAnotar(explicito, seleccionId);
  if (g.ok) {
    anotarAmbito(g.expediente);
    // Una lectura con el expediente EXPLÍCITO también cuenta como «este expediente está en uso»:
    // si otra conversación fija otro después, la que leía este sin fijarlo no hereda el ajeno en
    // su siguiente llamada sin parámetro (revisión de Codex, 25-nov).
    // Y también la lectura del ACTIVO sin parámetro: esta conversación sigue usándolo, así que si
    // otra fija otro, la barrera tiene que saltar (revisión de Codex, 5.ª ronda).
    recordarSeleccion(g.expedientes);
  }
  return g;
}

// También renueva la hora de la selección ACTIVA: si su apunte había caducado y otra conversación
// fija otra después, la que la leía de forma explícita no se queda sin barrera (Codex, 25-nov).
function recordarSeleccion(lista) {
  _fijados.set(claveSeleccion(lista), { t: Date.now(), etiqueta: etiquetaSeleccion(lista) });
}

// ¿Sigue vigente, con su id EXACTO, un expediente ya fijado? En el catálogo y, si es una carpeta,
// en el disco (una carpeta renombrada o borrada no sigue activa). Un id de subcarpeta no está en
// el catálogo: se mira en el disco, exacto.
function idVigente(id, conocidos) {
  if (id === EXPEDIENTE_SIN_CARPETA) return conocidos.has(id);
  const abs = rutaAbsoluta(id);
  const r = abs && expedienteDeCarpeta(abs);
  if (!r) return false;
  if (conocidos.has(id)) return (r.ok ? r.expediente : r.raiz) === id;
  return id.split('/').length > config.expedienteDepth + 1 && r.ok && r.expediente === id;
}

// Para quien guarda ids ya resueltos (las carpetas de un asunto): ¿sigue vigente este id, exacto?
export function esVigente(id) {
  return idVigente(id, new Set(nombresConocidos()));
}

// Los activos, si TODOS siguen vigentes con su id exacto; si no, null.
function idsVigentes(activos) {
  const conocidos = new Set(nombresConocidos());
  return activos.every((id) => idVigente(id, conocidos)) ? [...activos] : null;
}

function exigirExpedienteSinAnotar(explicito, seleccionId) {
  const pedidos = normalizarSeleccion(explicito ?? []);
  const activos = getActivos();
  // Con una selección de subcarpetas (o una conversación identificada) no se enseñan nombres de
  // fuera de ella.
  const acotada = seleccionId !== undefined || esSeleccionDeSubcarpetas(activos);
  // Un "expediente" que SÍ se ha pasado pero queda vacío (solo espacios) no es «no lo digo»: no se
  // resuelve con el activo, que podría ser el de otra conversación (revisión de Codex, 9.ª ronda).
  // También "" y []: se ha pasado el parámetro, aunque vacío (revisión de Codex, 10.ª ronda).
  const dado = Array.isArray(explicito) || typeof explicito === 'string';
  if (dado && !pedidos.length) {
    return { ok: false, error: 'El parámetro "expediente" ha llegado en blanco. Indica el nombre del expediente de esta conversación.', extra: acotada ? {} : { expedientes_disponibles: nombresConocidos() } };
  }
  if (seleccionId !== undefined) {
    const seleccion = selecciones.get(seleccionId);
    if (!seleccion) {
      return { ok: false, error: 'Identificador de selección desconocido. Vuelve a abrir el expediente.', extra: {} };
    }
    return resolverAmbito(pedidos.length ? pedidos : seleccion, seleccion);
  }
  // Compatibilidad con clientes que aún no envían el identificador.
  if (pedidos.length) return resolverAmbito(pedidos, esSeleccionDeSubcarpetas(activos) ? activos : null);

  let vigentes = null;
  // Primero, que el activo siga existiendo (antes de la barrera: si no, un activo desaparecido se
  // quedaba fijado y bloqueando; revisión de Codex, 6.ª ronda). Coincidencia EXACTA: los ids ya
  // se resolvieron al fijarlos, y pasarlos otra vez por el resolvedor tolerante podría convertir
  // un «Cliente-Ana» desaparecido en «Cliente Ana», que es otro cliente (5.ª ronda).
  if (activos.length) {
    vigentes = idsVigentes(activos);
    if (!vigentes) {
      setActivo(null);
      return {
        ok: false,
        error:
          `El expediente activo (${etiqueta(activos)}) ya no existe: puede que se haya renombrado o ` +
          'movido la carpeta. Vuelve a fijarlo con elegir_expediente o establecer_expediente_activo.',
        extra: acotada ? {} : { expedientes_disponibles: nombresConocidos() },
      };
    }
  }
  const otros = activos.length ? otrosFijadosRecientes() : [];
  if (otros.length) {
    const activa = etiquetaSeleccion(activos);
    return {
      ok: false,
      error: acotada
        ? 'Se han fijado varios expedientes recientemente en este Claude, indica el de esta conversación en "expediente".'
        : `En este Claude se han fijado hace poco varios expedientes (${[activa, ...otros].join(', ')}), ` +
        'seguramente desde conversaciones distintas, y el expediente activo es uno solo para todas: ' +
        'podría ser el de otra conversación. RobinSearch no lo adivina, porque mezclar clientes es un ' +
        'riesgo de secreto profesional. Repite la llamada indicando el expediente de ESTA conversación ' +
        'en el parámetro "expediente", y sigue indicándolo en las siguientes.',
      extra: acotada ? {} : { expediente_activo: getActivo(), expedientes_recientes: [activa, ...otros].slice(0, 5), expedientes_disponibles: nombresConocidos() },
    };
  }
  if (vigentes) {
    return { ok: true, expediente: formaPublica(vigentes), expedientes: vigentes };
  }

  return { ok: false, error: 'No hay expediente activo, usa elegir_expediente o indica "expediente".', extra: {} };
}

function resolverAmbito(pedidos, seleccion) {
  const r = resolverVarios(pedidos, seleccion);
  if (!r.ok) return r;
  return { ok: true, expediente: guardarAmbitoDeLlamada(formaPublica(r.expedientes)), expedientes: r.expedientes };
}

// La misma puerta para lo que actúa sobre UN expediente concreto: escribir (anotar, archivar un
// correo) o llevar su cuenta (barrido, cambios). Con varios seleccionados no se elige uno «a
// ojo»: se pide cuál, que es el mismo criterio que con un nombre ambiguo.
export function exigirExpedienteUnico(explicito, seleccionId) {
  const g = exigirExpediente(explicito, seleccionId);
  if (!g.ok) return g;
  if (g.expedientes.length === 1) return { ok: true, expediente: g.expedientes[0], expedientes: g.expedientes };
  return {
    ok: false,
    error: 'Hay varios expedientes seleccionados, indica uno para esta operación.',
    extra: { motivo: 'varios_expedientes', expedientes_activos: g.expedientes.slice(0, 5) },
  };
}

// ¿Está `exp` DENTRO del expediente seleccionado? Un expediente incluye lo que cuelga de él.
//
// Por qué no basta la igualdad: el abogado elige la carpeta al instalar, y si elige la del
// CASO (en vez de la carpeta madre) sus subcarpetas pasan a ser expedientes por derecho
// propio — "Caso", "Caso/01 Demanda", "Caso/02 Prueba". Con igualdad estricta, fijar "Caso"
// dejaba fuera sus propias subcarpetas y la búsqueda contestaba con los sueltos de la raíz,
// SIN error: el abogado creía haber buscado en el expediente entero y no era verdad.
// La comparación es POR SEGMENTOS, así que "Madre/Pérez" nunca alcanza a "Madre/Pérez - Divorcio":
// el aislamiento entre casos HERMANOS —que es el que protege el secreto profesional— intacto.
// `seleccionado` puede ser una lista: basta con estar dentro de UNO de ellos.
export function enAmbito(exp, seleccionado) {
  if (!seleccionado || !exp) return false;
  if (Array.isArray(seleccionado)) return seleccionado.some((s) => enAmbito(exp, s));
  return rutas.bajoPrefijoLogico(exp, seleccionado);
}

// Los expedientes conocidos que caen dentro de la selección (ella incluida).
export function ambito(seleccionado) {
  if (!seleccionado || (Array.isArray(seleccionado) && seleccionado.length === 0)) return [];
  return nombresConocidos().filter((c) => enAmbito(c, seleccionado));
}

// Contadores sumados de todo el ámbito, para no anunciar "0 documentos" sobre un caso que sí
// los tiene repartidos en subcarpetas.
export function contadoresAmbito(seleccionado) {
  const acc = { documentos: 0, fragmentos: 0, sin_ocr: 0 };
  for (const e of registry.all()) {
    if (!perteneceA(e.rutaRelativa, seleccionado)) continue;
    if (e.sinOcr) acc.sin_ocr += 1;
    else {
      acc.documentos += 1;
      acc.fragmentos += e.numChunks || 0;
    }
  }
  return acc;
}

// ¿La ruta lógica de un documento pertenece al expediente dado?
export function perteneceA(rutaLogica, expediente) {
  if (!expediente) return false;
  return normalizarSeleccion(expediente).some((id) => id === EXPEDIENTE_SIN_CARPETA
    ? expedienteForLogicalPath(rutaLogica) === id
    : enAmbito(rutaLogica, id));
}

// Una carpeta del disco (la que el abogado elige en la ventana del sistema) → su expediente.
//   · fuera de las carpetas vigiladas          → { ok:false, motivo:'fuera' }
//   · la raíz vigilada o un nivel intermedio    → { ok:false, motivo:'raiz', raiz }
//   · dentro de un expediente (o él mismo)      → { ok:true, expediente, exacta }
// Se conserva la ruta exacta de la carpeta elegida.
export function expedienteDeCarpeta(absPath) {
  let abs = path.resolve(String(absPath || ''));
  try {
    abs = fs.realpathSync.native(abs);
    if (!fs.statSync(abs).isDirectory()) return { ok: false, motivo: 'fuera' };
  } catch {
    return { ok: false, motivo: 'fuera' };
  }
  // La raíz también por su ruta real: /tmp → /private/tmp en macOS, unidades mapeadas…
  const roots = (config.roots || []).map((r) => {
    let real = r.real || r.path;
    try { real = fs.realpathSync.native(r.path); } catch { /* ídem */ }
    return { ...r, real };
  });
  const hit = rutas.raizDe(roots, abs);
  if (!hit) return { ok: false, motivo: 'fuera' };
  if (!rutas.bajoPrefijoLogico(abs, hit.raiz.real)) return { ok: false, motivo: 'fuera' };
  const raiz = hit.raiz;
  const rel = rutas.relativaDentro(abs, raiz.real);
  const segmentos = String(rel || '').split(process.platform === 'win32' ? /[\\/]+/ : path.sep).filter(Boolean);
  const depth = config.expedienteDepth;
  if (segmentos.length < depth) {
    const prefijo = [raiz.name, ...segmentos].join('/');
    return {
      ok: false,
      motivo: 'raiz',
      raiz: prefijo,
    };
  }
  return { ok: true, expediente: [raiz.name, ...segmentos].join('/'), exacta: segmentos.length === depth };
}

export default {
  slug,
  detectarIndexados,
  detectarEnDisco,
  catalogo,
  nombresConocidos,
  resolver,
  resolverVarios,
  normalizarSeleccion,
  listaIds,
  etiqueta,
  enAmbito,
  ambito,
  contadoresAmbito,
  getActivo,
  getActivos,
  setActivo,
  otrosFijadosRecientes,
  exigirExpediente,
  exigirExpedienteUnico,
  esVigente,
  expedienteDeCarpeta,
  perteneceA,
  AVISO_CONVERSACIONES,
  EXPEDIENTE_SIN_CARPETA,
};
