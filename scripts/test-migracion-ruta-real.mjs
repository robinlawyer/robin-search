import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const base = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'rs-migracion-ruta-real-'));
const root = path.join(base, 'Expedientes');
const caso = path.join(root, 'Vega');
const destino = path.join(caso, '.destino');
const enlace = path.join(caso, 'enlace');
const fuera = path.join(base, 'fuera');
const sustituido = path.join(caso, 'sustituido');
const reemplazo = path.join(sustituido, 'informe.txt');
const textoAntiguo = 'Informe del despacho externo.';
const textoNuevo = 'Informe del despacho interno.';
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
const tipoEnlace = process.platform === 'win32' ? 'junction' : 'dir';
fs.symlinkSync(destino, enlace, tipoEnlace);
fs.mkdirSync(fuera);
const informeExterno = path.join(fuera, 'informe.txt');
fs.writeFileSync(informeExterno, textoAntiguo);
fs.utimesSync(informeExterno, fecha, fecha);
fs.symlinkSync(fuera, sustituido, tipoEnlace);

const { logicalPath, expedienteForLogicalPath } = await import('../server/config.js');
const store = await import('../server/search/store.js');
const registry = await import('../server/indexer/registry.js');
const escritor = await import('../server/escritor.js');
const { indexFile, indexFolder } = await import('../server/indexer/indexer.js');
const { retiradoDelDisco, soloEnDisco } = await import('../server/search/en-disco.js');

function huellaLegada(abs) {
  const sha = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
  return `${sha}:0123456789ab`; // Sufijo de ajustes distinto del de la versión actual.
}

async function guardarLegado(abs, texto, huella = huellaLegada(abs)) {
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
  const regular = await guardarLegado(normales[0], 'Documento ordinario del expediente.');
  const otro = await guardarLegado(normales[1], 'Documento ordinario del expediente.', null);
  const ligado = await guardarLegado(enlazado, 'Informe del destino actual del enlace.');
  const externo = await guardarLegado(reemplazo, textoAntiguo);
  fs.unlinkSync(sustituido);
  fs.mkdirSync(sustituido);
  fs.writeFileSync(reemplazo, textoNuevo);
  fs.utimesSync(reemplazo, fecha, fecha);
  assert.equal(fs.realpathSync.native(reemplazo), reemplazo);
  assert.equal(fs.statSync(reemplazo).size, registry.get(reemplazo).size);
  assert.equal(fs.statSync(reemplazo).mtimeMs, registry.get(reemplazo).mtimeMs);
  assert.notEqual(huellaLegada(reemplazo), registry.get(reemplazo).huella);
  registry.guardarPendiente();
  registry.descartarPendiente();
  escritor.soltar();

  const ambito = 'Expedientes/Vega';
  assert.equal(await retiradoDelDisco(externo.docId, externo.metadata, ambito), true,
    'el contenido externo queda oculto aunque el fichero directo coincida en tamaño y mtime');
  const visibles = await soloEnDisco([regular, otro, ligado, externo], 'docId', undefined, ambito);
  assert.deepEqual(visibles.items, [regular]);
  assert.equal(registry.get(normales[0]).rutaReal, undefined, 'la instancia lectora no escribe el registro');

  assert.equal(escritor.adquirir(), true);
  assert.equal(await retiradoDelDisco(externo.docId, externo.metadata, ambito), true);
  assert.equal(registry.get(reemplazo).rutaReal, undefined, 'la huella discrepante impide sellar la ruta');
  assert.equal(await retiradoDelDisco(otro.docId, otro.metadata, ambito), true);
  assert.equal(registry.get(normales[1]).rutaReal, undefined, 'sin huella tampoco se sella la ruta');

  const pasada = await indexFolder();
  assert.equal(pasada.errores, 0);
  assert.equal(pasada.a_indexar, 3);
  assert.equal(pasada.sinCambios, 1);
  assert.equal(pasada.indexados, 3);
  registry.guardarPendiente();
  registry.descartarPendiente();

  assert.equal(registry.get(normales[0]).rutaReal, normales[0]);
  assert.equal(store.cabecera(regular.docId).gen, regular.gen, 'el índice conserva sus fragmentos y vectores');
  assert.equal(await retiradoDelDisco(regular.docId, regular.metadata), false);

  assert.notEqual(store.cabecera(otro.docId).gen, otro.gen);
  assert.equal((await store.getChunk(otro.docId, 0)).rutaReal, normales[1]);
  assert.equal(await retiradoDelDisco(otro.docId, otro.metadata), true);

  const fragmentoDirecto = await store.getChunk(externo.docId, 0);
  assert.equal(fragmentoDirecto.texto, textoNuevo);
  assert.equal(fragmentoDirecto.rutaReal, reemplazo);
  assert.equal(await retiradoDelDisco(externo.docId, fragmentoDirecto, ambito), false);
  assert.equal(await retiradoDelDisco(externo.docId, externo.metadata, ambito), true);
  const fragmentoNuevo = await store.getChunk(ligado.docId, 0);
  assert.equal(fragmentoNuevo.texto, 'Informe del destino actual del enlace.');
  assert.equal(fragmentoNuevo.rutaReal, informe);
  assert.equal(registry.get(enlazado).rutaReal, informe);
  assert.equal(await retiradoDelDisco(ligado.docId, ligado.metadata), true);

  fs.writeFileSync(normales[0], regular.metadata.texto.replace('ordinario', 'reservado'));
  fs.utimesSync(normales[0], fecha, fecha);
  assert.equal(fs.statSync(normales[0]).mtimeMs, registry.get(normales[0]).mtimeMs);
  assert.equal(fs.statSync(normales[0]).size, registry.get(normales[0]).size);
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
  console.log('OK  Se conserva el legado con huella coincidente y se reindexan las entradas sin origen acreditado.');
} finally {
  store.guardarCatalogoPendiente();
  registry.guardarPendiente();
  escritor.soltar();
  fs.rmSync(base, { recursive: true, force: true });
}
