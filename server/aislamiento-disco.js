// Comprueba la pertenencia antes de seguir un enlace, con la raíz configurada como ancla.
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { config } from './config.js';
import { rutas } from './rutas.js';

const realpath = promisify(fs.realpath.native);

// Raíces vigiladas por su ruta real.
function raicesReales() {
  const out = [];
  for (const r of config.roots || []) {
    try { out.push(fs.realpathSync.native(r.path)); } catch { /* raíz no disponible */ }
  }
  return out;
}

// Un enlace cuyo destino está FUERA de todas las carpetas vigiladas (una unión de OneDrive, un
// anexo guardado en otra parte) no es otro expediente: se sigue, como hasta la 1.13, ligado a su
// destino real. Lo que se protege es que un enlace lleve a OTRO expediente vigilado (27-nov:
// la regla de la 1.14.0 los rechazaba todos y dejaba fuera carpetas enlazadas legítimas).
export function fueraDeLasRaices(destino) {
  return !raicesReales().some((r) => rutas.bajoPrefijoLogico(destino, r));
}

function mismoExpediente(hit, abs, raizReal, destino, carpeta) {
  if (fueraDeLasRaices(destino)) return true;
  if (!rutas.bajoPrefijoLogico(destino, raizReal)) return false;
  const segmentos = (ruta, base) => rutas.relativaDentro(ruta, base).split(path.sep).filter(Boolean);
  const limite = carpeta ? undefined : -1;
  const origen = segmentos(abs, hit.base).slice(0, limite).slice(0, config.expedienteDepth);
  const real = segmentos(destino, raizReal).slice(0, limite).slice(0, config.expedienteDepth);
  return origen.join('/').normalize('NFC') === real.join('/').normalize('NFC');
}

export function dentroDelExpedienteEnDisco(abs, { carpeta = false, alError } = {}) {
  return Boolean(destinoDelExpedienteEnDisco(abs, { carpeta, alError }));
}

export function destinoDelExpedienteEnDisco(abs, { carpeta = false, alError } = {}) {
  const hit = rutas.raizDe(config.roots, abs);
  if (!hit) return null;
  try {
    const destino = fs.realpathSync.native(abs);
    return mismoExpediente(hit, abs, fs.realpathSync.native(hit.raiz.path), destino, carpeta) ? destino : null;
  } catch (err) {
    alError?.(err);
    return null;
  }
}

// Las carpetas de la selección, por su ruta real y por la lógica (la de las raíces configuradas).
export async function resolverCarpetasEnDisco(carpetas) {
  const reales = await Promise.all(carpetas.map((carpeta) => realpath(carpeta).catch(() => null)));
  const out = reales.filter(Boolean);
  out.logicas = carpetas.filter(Boolean);
  return out;
}

const bajo = (ruta, carpeta) => ruta.startsWith(carpeta.endsWith(path.sep) ? carpeta : carpeta + path.sep);

export async function statDelArchivoDelExpediente(abs, carpetasReales, rutaRealIndexada) {
  const hit = rutas.raizDe(config.roots, abs);
  if (!hit) return null;
  try {
    const [raizReal, destino] = await Promise.all([realpath(hit.raiz.path), realpath(abs)]);
    if (destino !== rutaRealIndexada || !mismoExpediente(hit, abs, raizReal, destino, false)) return null;
    if (carpetasReales) {
      const cr = await carpetasReales;
      // Destino dentro de lo vigilado: tiene que estar en la selección por su ruta real. Fuera de
      // lo vigilado (carpeta enlazada): por su ruta lógica, la del enlace dentro de la selección.
      const dentro = fueraDeLasRaices(destino)
        ? (cr.logicas || []).some((carpeta) => bajo(abs, carpeta))
        : cr.some((carpeta) => bajo(destino, carpeta));
      if (!dentro) return null;
    }
    const stat = await fs.promises.stat(destino);
    return stat.isFile() ? stat : null;
  } catch (err) {
    // Mismo criterio que el vigilante (watcher.existeEnDisco): solo ENOENT/ENOTDIR es «ya no está».
    // Una carpeta de red caída o sin permiso (EACCES, EIO…) NO es un documento borrado: lo
    // indexado se sigue sirviendo (27-nov, test-red: con la unidad caída la lista quedaba en 0).
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null;
    // Sin poder mirar el disco, solo se acepta lo que cae, por su ruta lógica EXACTA, dentro de la
    // selección (Codex, 2.ª ronda de la fusión).
    if (carpetasReales) {
      const cr = await carpetasReales;
      if (!(cr.logicas || []).some((carpeta) => bajo(abs, carpeta))) return null;
    }
    return NO_COMPROBABLE;
  }
}

// «No se ha podido mirar en el disco» (no es lo mismo que «no está»).
export const NO_COMPROBABLE = Object.freeze({ noComprobable: true });
