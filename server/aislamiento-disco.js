// Comprueba la pertenencia antes de seguir un enlace, con la raíz configurada como ancla.
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { config } from './config.js';
import { rutas } from './rutas.js';

const realpath = promisify(fs.realpath.native);

function mismoExpediente(hit, abs, raizReal, destino, carpeta) {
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

export async function resolverCarpetasEnDisco(carpetas) {
  const reales = await Promise.all(carpetas.map((carpeta) => realpath(carpeta).catch(() => null)));
  return reales.filter(Boolean);
}

export async function statDelArchivoDelExpediente(abs, carpetasReales, rutaRealIndexada) {
  const hit = rutas.raizDe(config.roots, abs);
  if (!hit) return null;
  try {
    const [raizReal, destino] = await Promise.all([realpath(hit.raiz.path), realpath(abs)]);
    if (destino !== rutaRealIndexada || !mismoExpediente(hit, abs, raizReal, destino, false)) return null;
    if (carpetasReales && !(await carpetasReales).some((carpeta) => {
      const prefijo = carpeta.endsWith(path.sep) ? carpeta : carpeta + path.sep;
      return destino.startsWith(prefijo);
    })) return null;
    const stat = await fs.promises.stat(destino);
    return stat.isFile() ? stat : null;
  } catch {
    return null;
  }
}
