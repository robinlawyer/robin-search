import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const base = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'rs-migracion-ruta-real-'));
const root = path.join(base, 'Expedientes');
const caso = path.join(root, 'Vega');
const destino = path.join(caso, '.destino');
const enlace = path.join(caso, 'enlace');
const fecha = new Date('2026-01-01T00:00:00Z');

process.env.ROBIN_FOLDERS = root;
process.env.ROBIN_DATA_DIR = path.join(base, 'datos');
process.env.ROBIN_OCR = 'false';
process.env.ROBIN_EMBED_HILOS = '0';
process.env.ROBIN_DIAGNOSTICO_URL = 'off';

const normales = [path.join(caso, 'primero.txt'), path.join(caso, 'segundo.txt')];
const enlazado = path.join(enlace, 'informe.txt');
const informe = path.join(destino, 'informe.txt');

fs.mkdirSync(destino, { recursive: true });
for (const abs of normales) fs.writeFileSync(abs, 'Documento ordinario del expediente.');
fs.utimesSync(normales[0], fecha, fecha);
fs.writeFileSync(informe, 'Informe del destino actual del enlace.');
fs.utimesSync(informe, fecha, fecha);
fs.symlinkSync(destino, enlace, process.platform === 'win32' ? 'junction' : 'dir');

const { logicalPath, expedienteForLogicalPath } = await import('../server/config.js');
const store = await import('../server/search/store.js');
const registry = await import('../server/indexer/registry.js');
const escritor = await import('../server/escritor.js');
const { indexFile, indexFolder } = await import('../server/indexer/indexer.js');
const { retiradoDelDisco, soloEnDisco } = await import('../server/search/en-disco.js');

async function guardarLegado(abs, texto, huella = null) {
  const stat = fs.statSync(abs);
  const docId = registry.docIdForAbsPath(abs);
  const rutaRelativa = logicalPath(abs);
  const expediente = expedienteForLogicalPath(rutaRelativa);
  await store.reemplazarDoc(docId, [{
    chunkId: 0,
    vector: new Float32Array(384).fill(1),
    metadata: {
      texto, fichero: path.basename(abs), rutaRelativa, expediente,
      fechaModificacion: stat.mtime.toISOString(),
    },
  }]);
  registry.set(abs, {
    docId, rutaRelativa, expediente, huella, numChunks: 1, numPages: 1,
    size: stat.size, mtimeMs: stat.mtimeMs, indexedAt: new Date().toISOString(),
  });
  return { docId, gen: store.cabecera(docId).gen, metadata: await store.getChunk(docId, 0) };
}

try {
  assert.equal(escritor.adquirir(), true);
  await store.abrir();
  const regular = await guardarLegado(normales[0], 'Primer fragmento de 1.13.', 'huella-de-1.13');
  const otro = await guardarLegado(normales[1], 'Segundo fragmento de 1.13.');
  const ligado = await guardarLegado(enlazado, 'Texto obsoleto que proviene de un enlace.');
  registry.guardarPendiente();
  registry.descartarPendiente();
  escritor.soltar();

  const visibles = await soloEnDisco([regular, otro, ligado], 'docId', undefined, 'Expedientes/Vega');
  assert.deepEqual(visibles.items, [regular, otro]);
  assert.equal(registry.get(normales[0]).rutaReal, undefined, 'la instancia lectora no escribe el registro');

  const pasada = await indexFolder();
  assert.equal(pasada.errores, 0);
  assert.equal(pasada.a_indexar, 1);
  assert.equal(pasada.sinCambios, 2);
  assert.equal(pasada.indexados, 1);
  registry.guardarPendiente();
  registry.descartarPendiente();

  for (const [i, abs] of normales.entries()) {
    const legado = [regular, otro][i];
    assert.equal(registry.get(abs).rutaReal, abs);
    assert.equal(store.cabecera(legado.docId).gen, legado.gen, 'el índice conserva sus fragmentos y vectores');
    assert.equal(await retiradoDelDisco(legado.docId, legado.metadata), false);
  }
  const fragmentoNuevo = await store.getChunk(ligado.docId, 0);
  assert.equal(fragmentoNuevo.texto, 'Informe del destino actual del enlace.');
  assert.equal(fragmentoNuevo.rutaReal, informe);
  assert.equal(registry.get(enlazado).rutaReal, informe);
  assert.equal(await retiradoDelDisco(ligado.docId, ligado.metadata), true);

  fs.appendFileSync(normales[0], ' Cambio de tamaño.');
  fs.utimesSync(normales[0], fecha, fecha);
  assert.equal(fs.statSync(normales[0]).mtimeMs, registry.get(normales[0]).mtimeMs);
  assert.equal(await retiradoDelDisco(regular.docId, regular.metadata), true);
  assert.equal((await indexFile(normales[0])).estado, 'indexado');
  assert.equal(await retiradoDelDisco(regular.docId, regular.metadata), true,
    'un fragmento leído antes de reindexar no se valida con el registro nuevo');

  // Reutilización con una huella compatible, incluso tras completar rutaReal en el registro.
  const origen = path.join(caso, 'origen.txt');
  fs.copyFileSync(informe, origen);
  const huella = registry.get(enlazado).huella;
  assert.ok(huella);
  registry.remove(enlazado); // El único origen de la copia debe ser el fragmento legado.
  const reutilizable = await guardarLegado(origen, fragmentoNuevo.texto, huella);
  for (const nombre of ['primera-copia.txt', 'segunda-copia.txt']) {
    const copia = path.join(caso, nombre);
    fs.copyFileSync(informe, copia);
    assert.equal((await indexFile(copia)).reutilizado, true);
    assert.equal((await store.getChunk(registry.get(copia).docId, 0)).rutaReal, copia);
    registry.remove(copia);
    assert.equal(registry.get(origen).rutaReal, origen);
    assert.equal(await retiradoDelDisco(reutilizable.docId, reutilizable.metadata), false);
  }
  console.log('OK  Los fragmentos de 1.13 se sirven y reutilizan. Solo se reextrae el documento enlazado.');
} finally {
  store.guardarCatalogoPendiente();
  registry.guardarPendiente();
  escritor.soltar();
  fs.rmSync(base, { recursive: true, force: true });
}
