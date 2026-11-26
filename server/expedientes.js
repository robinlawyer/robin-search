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
  return out.sort((a, b) => a.expediente.localeCompare(b.expediente));
}

export function nombresConocidos() {
  return catalogo().map((e) => e.expediente);
}

// Resuelve el nombre que da el cliente contra los expedientes conocidos.
// Cascada de estrategias, de la más estricta a la más tolerante; en cuanto una estrategia
// produce EXACTAMENTE un candidato, gana. Si produce varios, se devuelve ambigüedad con los
// candidatos: NUNCA se elige uno "a ojo", porque elegir mal es exactamente la fuga que esto
// viene a evitar.
export function resolver(nombre) {
  const conocidos = nombresConocidos();
  const original = String(nombre ?? '');
  const texto = /[\/]/.test(original) || (process.platform === 'win32' && original.includes('\\'))
    ? original : original.trim();
  const bruto = (process.platform === 'win32' ? texto.replace(/\\/g, '/') : texto).replace(/^\/+|\/+$/g, '');
  if (!bruto) return { ok: false, motivo: 'vacio', conocidos };

  const partes = bruto.split('/');
  if (partes.some((p) => !p || p === '.' || p === '..')) return { ok: false, motivo: 'desconocido', conocidos };
  if (partes.length > config.expedienteDepth + 1) {
    const raiz = config.roots.find((r) => rutas.claveNombre(r.name) === rutas.claveNombre(partes[0]));
    if (raiz) {
      const elegido = expedienteDeCarpeta(path.join(raiz.path, ...partes.slice(1)));
      if (elegido.ok && rutas.claveNombre(elegido.expediente) === rutas.claveNombre(bruto)) {
        return { ...elegido, conocidos };
      }
    }
    return { ok: false, motivo: 'desconocido', conocidos };
  }

  const ultimo = (s) => s.split('/').pop();
  const exacto = bruto.normalize('NFC');
  const estrategias = [
    (c) => c.normalize('NFC') === exacto,                  // id exacto
    (c) => rutas.claveNombre(c) === rutas.claveNombre(bruto),         // id sin distinguir mayúsculas
    (c) => ultimo(c) === bruto,                             // nombre de la carpeta del caso
    (c) => ultimo(c).toLowerCase() === bruto.toLowerCase(),
    (c) => slug(c) === slug(bruto),                         // slug del id completo
    (c) => slug(ultimo(c)) === slug(bruto),                 // slug de la carpeta del caso
  ];

  for (const test of estrategias) {
    const hits = conocidos.filter(test);
    if (hits.length === 1) {
      const id = hits[0];
      const carpeta = rutaAbsoluta(id);
      const real = carpeta && expedienteDeCarpeta(carpeta);
      // Los expedientes de ficheros sueltos pueden estar por encima del depth.
      const idReal = real?.ok ? real.expediente : real?.raiz;
      if (idReal && rutas.claveNombre(idReal) === rutas.claveNombre(id)) {
        return { ok: true, expediente: idReal, conocidos };
      }
      if (id === EXPEDIENTE_SIN_CARPETA) return { ok: true, expediente: id, conocidos };
      return { ok: false, motivo: 'desconocido', conocidos };
    }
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
export function normalizarSeleccion(x) {
  const lista = (Array.isArray(x) ? x : [x])
    .filter((v) => typeof v === 'string' && v.trim());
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
  return normalizarSeleccion(sel).map((e) => `«${e}»`).join(' + ') || '(ninguno)';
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
  state.expedientesActivos = normalizarSeleccion(expediente);
  const activo = getActivo();
  if (activo) _fijados.set(JSON.stringify([...state.expedientesActivos].sort()), { activo, fecha: Date.now() });
  else _fijados.clear();
  return guardarAmbitoDeLlamada(activo);
}

// Cada apertura conserva sus carpetas aunque otra conversación cambie el activo.
const selecciones = new Map();

export function identificarSeleccion(expediente) {
  const seleccion_id = randomUUID();
  selecciones.set(seleccion_id, normalizarSeleccion(expediente));
  return { expediente, seleccion_id };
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

// Resuelve una lista entera: si UNO solo falla, falla todo (buscar en «los que sí» sin decirlo
// dejaría fuera un caso que el abogado cree estar consultando).
export function resolverVarios(pedidos, seleccion = null) {
  const out = [];
  for (const p of normalizarSeleccion(pedidos)) {
    const r = resolverUno(p, seleccion);
    if (!r.ok) return r;
    if (seleccion && !enAmbito(r.expediente, seleccion)) return { ok: false, error: FUERA_DE_SELECCION, extra: {} };
    if (!out.includes(r.expediente)) out.push(r.expediente);
  }
  if (out.length === 0) return { ok: false, error: 'No se ha indicado ningún expediente.', extra: {} };
  return { ok: true, expedientes: out };
}

// Otros expedientes fijados dentro de la ventana, además del activo.
export function otrosFijadosRecientes(ahora = Date.now()) {
  if (VENTANA_MS === 0) return []; // 0 = como hasta la 1.12.5 (pruebas de una sola conversación)
  const clave = JSON.stringify(getActivos().sort());
  return [..._fijados].filter(([id, dato]) => id !== clave && ahora - dato.fecha <= VENTANA_MS).map(([, dato]) => dato.activo);
}

// Núcleo de la política de aislamiento. Devuelve `{ ok, expediente }` o `{ ok:false, error }`
// con un error EXPLÍCITO. Nunca devuelve "todos los expedientes": si no se sabe cuál es, no
// se busca. `expediente` es un texto si la selección es de uno y una lista si es de varios;
// enAmbito/ambito/contadoresAmbito aceptan las dos formas.
export function exigirExpediente(explicito, seleccionId) {
  const pedidos = normalizarSeleccion(explicito ?? []);
  if (seleccionId !== undefined) {
    const seleccion = selecciones.get(seleccionId);
    if (!seleccion) {
      return { ok: false, error: 'Identificador de selección desconocido. Vuelve a abrir el expediente.', extra: {} };
    }
    return resolverAmbito(pedidos.length ? pedidos : seleccion, seleccion);
  }
  // Compatibilidad con clientes que aún no envían el identificador.
  const activos = getActivos();
  const acotada = esSeleccionDeSubcarpetas(activos);
  if (pedidos.length) return resolverAmbito(pedidos, acotada ? activos : null);

  const activo = getActivo();
  const otros = activo ? otrosFijadosRecientes() : [];
  if (otros.length) {
    return {
      ok: false,
      error: 'Se han fijado varios expedientes recientemente en este Claude, indica el de esta conversación en "expediente".',
      extra: acotada ? {} : { expediente_activo: activo, expedientes_recientes: [activo, ...otros].slice(0, 5) },
    };
  }
  if (activos.length) {
    // Un expediente activo puede haber desaparecido del disco (carpeta renombrada o cerrada).
    const r = resolverVarios(activos);
    if (r.ok) return { ok: true, expediente: guardarAmbitoDeLlamada(formaPublica(r.expedientes)), expedientes: r.expedientes };
    setActivo(null);
    return { ok: false, error: 'El expediente activo ya no existe, vuelve a elegirlo.', extra: {} };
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
  expedienteDeCarpeta,
  perteneceA,
  AVISO_CONVERSACIONES,
  EXPEDIENTE_SIN_CARPETA,
};
