// SHA-256 de los bytes del fichero, compartido por el indexado y la migración.
import fs from 'node:fs';
import crypto from 'node:crypto';

function mismosDatos(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.ctimeMs === b.ctimeMs &&
    a.size === b.size && a.mtimeMs === b.mtimeMs;
}

export async function sha256De(abs, esperado = null, signal) {
  const fichero = await fs.promises.open(abs, 'r');
  try {
    signal?.throwIfAborted();
    if (esperado && !mismosDatos(await fichero.stat(), esperado)) return null;
    const hash = crypto.createHash('sha256');
    for await (const bytes of fichero.createReadStream({ autoClose: false, signal })) hash.update(bytes);
    return hash.digest('hex');
  } finally {
    await fichero.close();
  }
}

// Una lectura pendiente puede conservar un hilo de disco pese al aborto. Se mantiene el
// cupo hasta que se cierre el fichero para dejar hilos libres para las consultas y descargas.
const PLAZO_VERIFICACION_MS = 2000;
let verificando = false;

export async function sha256DeConPlazo(abs, esperado) {
  if (verificando) return null;
  verificando = true;
  const control = new AbortController();
  const lectura = sha256De(abs, esperado, control.signal).catch(() => null).finally(() => {
    verificando = false;
  });
  let reloj;
  const plazo = new Promise((resolve) => {
    reloj = setTimeout(() => {
      control.abort();
      resolve(null);
    }, PLAZO_VERIFICACION_MS);
  });
  try {
    return await Promise.race([lectura, plazo]);
  } finally {
    clearTimeout(reloj);
  }
}

// Comprueba que la ruta sigue siendo directa y apunta a la misma versión del fichero.
export function mismoFichero(abs, stat) {
  try {
    return fs.realpathSync.native(abs) === abs && mismosDatos(fs.statSync(abs), stat);
  } catch {
    return false;
  }
}
