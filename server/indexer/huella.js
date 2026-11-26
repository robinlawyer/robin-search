// SHA-256 de los bytes del fichero, compartido por el indexado y la migración.
import fs from 'node:fs';
import crypto from 'node:crypto';

function mismosDatos(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.ctimeMs === b.ctimeMs &&
    a.size === b.size && a.mtimeMs === b.mtimeMs;
}

export async function sha256De(abs, esperado = null) {
  const fichero = await fs.promises.open(abs, 'r');
  try {
    if (esperado && !mismosDatos(await fichero.stat(), esperado)) return null;
    const hash = crypto.createHash('sha256');
    for await (const bytes of fichero.createReadStream({ autoClose: false })) hash.update(bytes);
    return hash.digest('hex');
  } finally {
    await fichero.close();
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
