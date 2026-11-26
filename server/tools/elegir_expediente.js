// elegir_expediente — abre la ventana de carpetas del sistema (Finder / Explorador / zenity) en la
// carpeta de expedientes para que el abogado ELIJA con un clic en qué expediente trabajar, sin
// escribir ni pegar rutas (propuesta de Juan, 1-oct-2026: «Hola Robin» en una conversación nueva →
// «¿en qué carpeta trabajamos?» → se elige en el Finder).
//
// Solo se acepta lo que RobinSearch vigila y tiene indexado. Lo elegido no sale del ordenador: a
// Claude solo vuelve el nombre del expediente y sus contadores.
//
// Claude corta las llamadas que tardan; el abogado puede tardar más en elegir. Por eso se espera
// como mucho ESPERA_DIALOGO_MS: si aún no ha elegido, la ventana SIGUE abierta, se responde
// «pendiente» y la siguiente llamada recoge la misma elección (no abre otra ventana).

import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ok, fail } from './util.js';
import { config } from '../config.js';
import * as expedientes from '../expedientes.js';
import { fijarSeleccion } from '../seleccion.js';
import { elegirCarpetas, admiteVarias } from '../dialogo-carpeta.js';
import { ensureAuthorized, authPromptResult } from '../auth/oauth.js';

const ESPERA_DIALOGO_MS = Number(process.env.ROBIN_ESPERA_DIALOGO_MS) || 45000;
// Una elección que nadie recoge (la conversación se fue a otra cosa) caduca: no se aplica horas después.
const CADUCIDAD_ELECCION_MS = 10 * 60 * 1000;

let enCurso = null;
const aperturas = new Map();

export const definition = {
  name: 'elegir_expediente',
  title: 'Elegir el expediente en la ventana de carpetas',
  description:
    'Abre en el ordenador del abogado la ventana del sistema para elegir carpeta (Finder en Mac, ' +
    'Explorador en Windows), ya situada en su carpeta de expedientes, y fija como expediente activo ' +
    'el que elija. Úsala cuando haya que saber en qué expediente trabajar y el abogado no haya dado ' +
    'un nombre: al empezar una conversación nueva sobre sus documentos o cuando diga «Hola Robin» ' +
    'ya configurado. Avísale ANTES en una frase («te abro la ventana para que elijas la carpeta»). ' +
    'Acepta carpetas de expediente vigiladas y sus subcarpetas. Con "varias": true puede ' +
    'elegir varias carpetas a la vez (en Windows, de una en una con "anadir": true y "seleccion_base"). Si devuelve ' +
    '"pendiente", vuelve a llamarla con el mismo "apertura_id" para recoger la elección. Si la ' +
    'ventana se cierra, ofrece estado_servidor con listar_expedientes: true si el abogado pide ver las opciones.',
  inputSchema: {
    type: 'object',
    properties: {
      apertura_id: { type: 'string', description: 'Identificador devuelto por la ventana pendiente de esta conversación.' },
      seleccion_base: {
        description: 'Con anadir, los expedientes que esta conversación quiere ampliar (el valor previo de expediente_activo).',
        anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
      },
      varias: {
        type: 'boolean',
        description: 'Permitir elegir varias carpetas a la vez (expedientes separados para el mismo trabajo).',
        default: false,
      },
      anadir: {
        type: 'boolean',
        description: 'Sumar lo elegido a los expedientes indicados en seleccion_base.',
        default: false,
      },
    },
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
};

function carpetaInicial() {
  const roots = config.roots || [];
  if (roots.length === 1) return roots[0].path;
  // Con varias carpetas vigiladas, la que las contiene a todas si la hay; si no, la primera.
  if (roots.length > 1) {
    const partes = roots.map((r) => path.resolve(r.path).split(path.sep));
    const comun = [];
    for (let i = 0; i < Math.min(...partes.map((p) => p.length)); i += 1) {
      const s = partes[0][i];
      if (partes.every((p) => p[i] === s)) comun.push(s);
      else break;
    }
    const base = comun.join(path.sep);
    return base && base !== path.parse(base).root ? base : roots[0].path;
  }
  return null;
}

function abrir(opciones) {
  const ficha = { id: randomUUID(), opciones };
  aperturas.set(ficha.id, ficha);
  enCurso = ficha;
  ficha.promesa = elegirCarpetas({
    inicial: carpetaInicial(),
    titulo: opciones.varias ? 'RobinSearch — elige las carpetas de los expedientes' : 'RobinSearch — elige la carpeta del expediente',
    varias: opciones.varias && admiteVarias(),
  }).catch((err) => ({ estado: 'error', detalle: String(err) })).finally(() => {
    enCurso = null;
    ficha.hasta = Date.now() + CADUCIDAD_ELECCION_MS;
    ficha.caducidad = setTimeout(() => aperturas.delete(ficha.id), CADUCIDAD_ELECCION_MS).unref();
  });
  return ficha;
}

async function aplicar(resultado, opciones) {
  if (resultado.estado === 'cancelado') {
    return ok({
      cancelado: true,
      mensaje: 'Ventana cerrada sin elegir carpeta.',
    });
  }
  if (resultado.estado === 'error') {
    return fail('No se ha podido abrir la ventana de carpetas.', { motivo: resultado.motivo, detalle: resultado.detalle });
  }

  const elegidos = [];
  const rechazados = [];
  for (const ruta of resultado.rutas) {
    const r = expedientes.expedienteDeCarpeta(ruta);
    const nombre = path.basename(ruta.replace(/[\\/]+$/, ''));
    if (!r.ok && r.motivo === 'fuera') {
      rechazados.push({
        carpeta: nombre,
        motivo:
          'No está dentro de las carpetas que vigila RobinSearch. Para usarla, el abogado tiene que ' +
          'añadirla en RobinDesktop → Expedientes (o mover el caso a su carpeta de expedientes).',
      });
      continue;
    }
    if (!r.ok && r.motivo === 'raiz') {
      rechazados.push({
        carpeta: nombre,
        motivo: 'raiz',
        mensaje: 'Elige una carpeta de expediente o una de sus subcarpetas.',
      });
      continue;
    }
    elegidos.push({ ...r, carpeta: nombre });
  }

  if (rechazados.length || !elegidos.length) {
    return fail('Elige una carpeta de expediente o una de sus subcarpetas.', { rechazados });
  }

  const ids = expedientes.normalizarSeleccion(elegidos.map((e) => e.expediente));
  const f = await fijarSeleccion(ids, { base: opciones.base });
  if (!f.ok) return fail(f.error, f.extra);

  const respuesta = { ...f.respuesta };
  respuesta.nota_subcarpeta = 'Se han fijado las carpetas exactas elegidas.';
  if (opciones.varias && !admiteVarias()) {
    respuesta.nota_varias = 'En Windows la ventana elige una carpeta cada vez: para sumar otra, vuelve a llamar con "anadir": true y "seleccion_base" igual a "expediente_activo".';
  }
  return ok(respuesta);
}

export async function handler(args) {
  const auth = await ensureAuthorized();
  if (!auth.ok) return authPromptResult(auth.loginUrl);

  let actual;
  if (args?.apertura_id) {
    actual = aperturas.get(args.apertura_id);
    if (!actual || (actual.hasta && Date.now() >= actual.hasta)) {
      return fail('La elección de esa ventana ya se recogió o ha caducado.');
    }
  } else {
    if (enCurso) return fail('Hay otra ventana de selección abierta. Vuelve a intentarlo cuando se cierre.');
    if (!(config.roots || []).length) {
      return fail('RobinSearch no tiene ninguna carpeta de expedientes configurada. El abogado la elige en RobinDesktop → Expedientes.',
        { motivo: 'sin_carpetas' });
    }
    let base = [];
    if (args?.anadir === true) {
      if (!expedientes.normalizarSeleccion(args.seleccion_base).length) {
        return fail('Para añadir una carpeta, indica en "seleccion_base" el expediente_activo anterior de esta conversación.');
      }
      const seleccion = expedientes.resolverVarios(args.seleccion_base);
      if (!seleccion.ok) return fail(seleccion.error, seleccion.extra);
      base = seleccion.expedientes;
    }
    actual = abrir({ varias: args?.varias === true, base });
  }
  let tope;
  const SIGUE = Symbol('sigue');
  const r = await Promise.race([
    actual.promesa,
    new Promise((res) => { tope = setTimeout(() => res(SIGUE), ESPERA_DIALOGO_MS); }),
  ]);
  clearTimeout(tope);

  if (r === SIGUE) {
    return ok({
      pendiente: true,
      apertura_id: actual.id,
      mensaje:
        'La ventana para elegir la carpeta sigue abierta en el ordenador del abogado. Vuelve a ' +
        'llamar a elegir_expediente con este apertura_id para recoger su elección (no abrirá otra ventana). Si dice que ' +
        'no la ve, puede estar detrás de otras ventanas.',
    });
  }
  if (!aperturas.delete(actual.id)) return fail('La elección de esa ventana ya se recogió o ha caducado.');
  clearTimeout(actual.caducidad);
  return aplicar(r, actual.opciones);
}

export default { definition, handler };
