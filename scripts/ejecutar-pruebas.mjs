// Ejecuta las pruebas en serie, igual en Windows, Linux y macOS.
//
// Sustituye a `export ROBIN_DIAGNOSTICO_URL=off; npm run a && npm run b …` de package.json:
// `export` es sintaxis de sh y npm usa cmd.exe en Windows, así que `npm test` ni arrancaba.
//
//   node scripts/ejecutar-pruebas.mjs                  → todas
//   node scripts/ejecutar-pruebas.mjs control red      → solo esas
//   ROBIN_REGISTROS_PRUEBAS=<dir>                      → salida de cada prueba en <dir>/<prueba>.log
//   ROBIN_PRUEBA_MAX_MIN=<n>                           → tope por prueba (por defecto 20 min)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const AQUI = path.dirname(fileURLToPath(import.meta.url));
const ORDEN = [
  'login', 'login-en-app', 'web-handoff', 'login-bloqueado', 'sondeo-colgado', 'control', 'aislamiento', 'migracion-ruta-real', 'elegir-expediente', 'asuntos', 'director-interruptor',
  'red', 'vigilante-local', 'rutas', 'carpetas', 'diagnostico', 'incidencias-sep', 'incidencias-22sep', 'incidencias-23sep', 'incidencias-29sep', 'incidencias-2oct', 'incidencias-8oct', 'incidencias-16oct', 'incidencias-21oct', 'incidencias-26oct', 'incidencias-27oct', 'varias-selecciones', 'espacio-final', 'fusion-1140', 'incidencias-28oct', 'incidencias-2nov', 'incidencias-4nov', 'incidencias-6nov', 'incidencias-7nov', 'incidencias-13nov', 'seguimiento', 'supervisor', 'motor', 'version-antigua', 'nada-se-queda-fuera', 'correo', 'correo-oauth', 'correo-cuentas', 'archivo-expediente', 'barrido', 'cambios-expediente', 'primera-consulta', 'estructura', 'robustez', 'concurrencia', 'contenedores', 'escala', 'persistencia', 'ocr', 'formato-real', 'sin-conexion', 'sesion-sin-robindesktop', 'certificados', 'no-modifica', 'velocidad', 'humo-so',
];
const pedidas = process.argv.slice(2);
const pruebas = pedidas.length ? ORDEN.filter((p) => pedidas.includes(p)) : ORDEN;
const DIR = process.env.ROBIN_REGISTROS_PRUEBAS || path.join(os.tmpdir(), 'robinsearch-pruebas');
const TOPE_MS = Number(process.env.ROBIN_PRUEBA_MAX_MIN || 20) * 60 * 1000;
fs.mkdirSync(DIR, { recursive: true });

// Ninguna prueba puede mandar avisos técnicos a producción, ni desactivar lanzadores del equipo en que corre.
const env = { ...process.env, ROBIN_DIAGNOSTICO_URL: 'off', ROBIN_REGISTROS_PRUEBAS: DIR, ROBIN_NO_TOCAR_VERSIONES_ANTIGUAS: '1' };

function ejecutar(nombre) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const log = fs.createWriteStream(path.join(DIR, `${nombre}.log`));
    const hijo = spawn(process.execPath, [path.join(AQUI, `test-${nombre}.mjs`)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const s of [hijo.stdout, hijo.stderr]) {
      s.on('data', (d) => { process.stdout.write(d); log.write(d); });
    }
    const tope = setTimeout(() => {
      log.write(`\n*** TOPE de ${TOPE_MS / 60000} min superado: se mata la prueba ***\n`);
      hijo.kill('SIGKILL');
    }, TOPE_MS);
    hijo.on('exit', (code, signal) => {
      clearTimeout(tope);
      log.end();
      resolve({ nombre, ok: code === 0, code, signal, s: Math.round((Date.now() - t0) / 1000) });
    });
  });
}

const resumen = [];
for (const p of pruebas) {
  console.log(`\n══════ test-${p} (${process.platform}, Node ${process.versions.node}) ══════`);
  resumen.push(await ejecutar(p));
}
console.log('\n══════ Resumen ══════');
for (const r of resumen) console.log(`${r.ok ? '  OK  ' : ' FALLO'}  test-${r.nombre}  (${r.s} s${r.ok ? '' : `, code=${r.code} signal=${r.signal}`})`);
process.exit(resumen.every((r) => r.ok) ? 0 : 1);
