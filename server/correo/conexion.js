// Conexión IMAP con el servidor del abogado. Una sola por proceso, reutilizada, con reconexión
// y con topes de tiempo en todo — la red de un despacho es la de `net.js`: VPN que se cae,
// proxy que acepta la conexión y no contesta, portátil que se lleva a un juzgado sin cobertura.
//
// TRES COSAS QUE NO SON NEGOCIABLES AQUÍ:
//  1. `logger: false`. Por defecto ImapFlow escribe con pino A STDOUT, que en MCP es el canal
//     EXCLUSIVO del JSON-RPC: bastaría para que Claude dijera «Invalid JSON-RPC message» y se
//     cayera la extensión entera. Y además esos registros llevan remitentes y asuntos, que es
//     justo lo que no puede aparecer en ningún log nuestro.
//  2. Ninguna operación se queda esperando para siempre: sin conexión se falla rápido y con un
//     mensaje que el abogado entienda, nunca colgando la conversación.
//  3. La contraseña se pide al llavero en el momento de conectar y no se guarda en ningún
//     objeto que pueda acabar serializado.

import { ImapFlow } from 'imapflow';
import { log } from '../logger.js';
import { leerCorreo } from './ajustes.js';
import * as llavero from './llavero.js';
import { tokenDeAcceso } from './oauth-correo.js';
import { SIN_CUENTA, SIN_SECRETO } from './avisos.js';

const CONEXION_MS = 15000;   // abrir el socket
const SALUDO_MS = 15000;     // que el servidor se presente
const OPERACION_MS = 60000;  // una búsqueda en un buzón grande puede tardar
let LOGOUT_MS = 5000;        // despedirse no puede bloquear la fila de órdenes

// 🔴 27-nov-2026 — LA CONEXIÓN SE CIERRA SOLA AL MINUTO DE NO USARSE. Hasta la 1.13.3 se quedaba
// abierta mientras viviera el proceso, y ImapFlow la mantenía viva con IDLE. Cada sesión de
// Claude arranca su propio RobinSearch, así que en un Mac con varias conversaciones abiertas
// durante días se juntaron DIEZ conexiones de la misma cuenta: el tope de Dovecot por usuario e
// IP (`mail_max_userip_connections = 10`, el de casi todos los proveedores ronda ese número) y
// el Mail del propio abogado se quedó sin poder entrar («Maximum number of connections from
// user+IP exceeded»). Ahora: sin IDLE (`disableAutoIdle`) y LOGOUT tras REPOSO_MS sin órdenes.
// Reabrir cuesta ~1 s; una ráfaga de herramientas (buscar → leer → borrador) sigue usando una
// sola conexión porque cada orden reinicia el reloj.
// 30 s: por debajo del `socketTimeout` (60 s, cuenta desde la última E/S), para que la cierre
// RobinSearch con un LOGOUT limpio y no el reloj del socket con un falso «Conexión caída».
let REPOSO_MS = 30000;
// Solo para las pruebas: acortar el reposo sin esperar un minuto.
export function fijarReposo(ms) { REPOSO_MS = ms; }
export function fijarPlazoLogout(ms) { LOGOUT_MS = ms; }   // solo pruebas

// Una conexión POR CUENTA (26-sep-2026, varias cuentas): cada buzón tiene su cliente, su
// conexión en curso y su propia fila de órdenes. Buscar en la del despacho no espera a que
// termine un FETCH lento en la personal.
const puestos = new Map();   // dirección en minúsculas → { cliente, conectando, cola, enCurso, reposo }

function puestoDe(usuario) {
  const k = String(usuario || '').trim().toLowerCase();
  if (!puestos.has(k)) puestos.set(k, { cliente: null, conectando: null, cola: Promise.resolve(), enCurso: 0, reposo: null });
  return puestos.get(k);
}

function pararReposo(puesto) {
  if (puesto.reposo) { clearTimeout(puesto.reposo); puesto.reposo = null; }
}

// Espera a que el socket de la conexión se cierre de verdad (como mucho 2 s) antes de soltar la
// fila: si no, la orden siguiente abre otra mientras la anterior aún ocupa plaza en el servidor
// (Codex, 2-dic-2026). `sock` se coge antes del LOGOUT: ImapFlow lo suelta al cerrar.
// La señal se arma al CONECTAR (abrir) y viaja con el cliente (`robinCierre`): así la esperan
// tanto el cierre por reposo como la reconexión tras un fallo, aunque el oyente de 'error' ya
// haya soltado el cliente del puesto (Codex, 2.ª-5.ª ronda).
function senalDeCierre(sock) {
  if (!sock) return { esperar: () => Promise.resolve() };
  let listo; const p = new Promise((r) => { listo = r; });
  const fin = () => listo();
  sock.once('close', fin);
  return {
    esperar: () => {
      const t = setTimeout(() => { sock.off?.('close', fin); listo(); }, 2000);
      t.unref?.();
      return p.then(() => clearTimeout(t));
    },
  };
}

// Cierra la conexión del puesto DENTRO de su fila de órdenes: así nunca se solapa un LOGOUT que
// el servidor aún no ha despachado con la conexión nueva de la orden siguiente (dos plazas del
// cupo a la vez), ni un cierre con una orden a medias. `soloSiOcioso`: el del reposo se retira
// si entretanto ha llegado trabajo.
function cerrarEnFila(puesto, { soloSiOcioso = false } = {}) {
  const hecho = puesto.cola.then(async () => {
    if (soloSiOcioso && puesto.enCurso > 0) return;
    const c = puesto.cliente;
    puesto.cliente = null;
    if (!c) return;
    // Un servidor que no contesta al LOGOUT no puede dejar la fila parada: a los 5 s se corta.
    let reloj;
    const tope = new Promise((_, no) => { reloj = setTimeout(() => no(new Error('logout sin respuesta')), LOGOUT_MS); });
    const cierre = c.robinCierre || senalDeCierre(c.socket);
    try { await Promise.race([c.logout(), tope]); } catch { /* sin respuesta: se corta abajo */ } finally { clearTimeout(reloj); }
    try { c.close(); } catch { /* ya cerrada */ }
    await cierre.esperar();
  });
  puesto.cola = hecho.then(() => undefined, () => undefined);
  return puesto.cola;
}

// Arma el cierre por inactividad. `unref`: el reloj no mantiene vivo el proceso por sí solo.
function armarReposo(puesto) {
  pararReposo(puesto);
  if (puesto.enCurso > 0) return;
  puesto.reposo = setTimeout(() => {
    puesto.reposo = null;
    if (puesto.enCurso > 0 || !puesto.cliente) return;
    cerrarEnFila(puesto, { soloSiOcioso: true });
  }, REPOSO_MS);
  puesto.reposo.unref?.();
}

// Un fallo del que no se vuelve: la conexión se tira y la siguiente llamada abre otra.
function esFatal(err) {
  const c = err?.code || '';
  return ['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ECONNABORTED', 'NoConnection', 'ClosedAfterConnectTLS'].includes(c)
    || /connection|closed|not connected|socket/i.test(String(err?.message || ''));
}

// Traduce el fallo técnico a algo que el abogado pueda leer, SIN inventarse la causa.
export function explicar(err) {
  const code = err?.code || err?.serverResponseCode || '';
  const msg = String(err?.message || err || '');
  if (code === 'AUTHENTICATIONFAILED' || /AUTHENTICATIONFAILED|Invalid credentials|LOGIN failed|authentication fail/i.test(msg)) {
    return {
      motivo: 'credenciales',
      mensaje: 'El servidor de correo ha rechazado las credenciales. Si la cuenta es de Microsoft 365 '
        + 'o de Outlook.com, la contraseña no sirve para IMAP y hay que conectarla con la propia '
        + 'cuenta de Microsoft; en Gmail hace falta una contraseña de aplicación. Vuelve a conectar '
        + 'la cuenta desde RobinDesktop → Correo electrónico.',
    };
  }
  if (['ENOTFOUND', 'EAI_AGAIN'].includes(code)) {
    return { motivo: 'sin_conexion', mensaje: 'No se encuentra el servidor de correo. Comprueba que este ordenador tiene conexión y que el nombre del servidor es correcto (RobinDesktop → Correo electrónico → Ajustes avanzados).' };
  }
  if (code === 'ECONNREFUSED') {
    return { motivo: 'puerto', mensaje: 'El servidor de correo rechaza la conexión en ese puerto. Revísalo en RobinDesktop → Correo electrónico → Ajustes avanzados.' };
  }
  if (['ETIMEDOUT', 'ECONNABORTED'].includes(code) || /tiempo agotado|timed? ?out/i.test(msg)) {
    return { motivo: 'tiempo', mensaje: 'El servidor de correo no responde. Puede ser la conexión, la VPN del despacho o el propio servidor.' };
  }
  if (/certificate|self.signed|CERT_|unable to verify/i.test(msg) || String(code).startsWith('ERR_TLS')) {
    return { motivo: 'certificado', mensaje: 'El certificado del servidor de correo no se puede validar. Si es el servidor interno del despacho, habla con vuestro informático: RobinSearch no acepta certificados sin validar.' };
  }
  return { motivo: 'error', mensaje: `No se ha podido hablar con el servidor de correo (${code || 'error'}).` };
}

export class SinCuenta extends Error {
  constructor() {
    super('Todavía no hay ninguna cuenta de correo conectada. Ábrela en RobinDesktop → Correo electrónico. '
      + 'La contraseña se guarda en el llavero de este ordenador; RobinSearch nunca la pide por el chat.');
    this.motivo = 'sin_cuenta';
  }
}

// Se ha pedido una cuenta por su dirección y no es ninguna de las conectadas. NUNCA se cae en la
// principal: sería leer o escribir en el buzón de otra persona.
export class CuentaDesconocida extends Error {
  constructor(pedida, conectadas = []) {
    super(`La cuenta «${pedida}» no está conectada en este ordenador.`
      + (conectadas.length ? ` Las conectadas son: ${conectadas.join(', ')}.` : ' No hay ninguna conectada.'));
    this.motivo = 'cuenta_desconocida';
    this.cuentas = conectadas;
  }
}

// La configuración de la cuenta pedida (o de la principal), o el error que toca.
export function cuentaPedida(cuenta = null) {
  const cfg = leerCorreo(cuenta || null);
  if (cuenta && cfg.desconocida) throw new CuentaDesconocida(cuenta, cfg.cuentas || []);
  if (!cfg.configurado) throw new SinCuenta();
  return cfg;
}

export class FalloDeCorreo extends Error {
  constructor(err) {
    const { motivo, mensaje } = explicar(err);
    super(mensaje);
    this.motivo = motivo;
    this.code = err?.code || null;
  }
}

// Con qué se entra: la contraseña del llavero, o un token de acceso del proveedor (XOAUTH2).
// Lo segundo es lo ÚNICO que admiten Microsoft 365 y Outlook.com.
export async function credenciales(cfg) {
  if (cfg.auth === 'oauth') {
    return { user: cfg.usuario, accessToken: await tokenDeAcceso(cfg.usuario) };
  }
  const clave = await llavero.leer(cfg.usuario);
  if (!clave) throw new SinCuenta(SIN_SECRETO);
  return { user: cfg.usuario, pass: clave };
}

async function abrir(cfg, puesto) {
  const c = new ImapFlow({
    host: cfg.imap.host,
    port: cfg.imap.puerto,
    secure: cfg.imap.tls,
    auth: await credenciales(cfg),
    logger: false,      // ver la cabecera de este fichero: stdout es del JSON-RPC
    emitLogs: false,
    connectionTimeout: CONEXION_MS,
    greetingTimeout: SALUDO_MS,
    socketTimeout: OPERACION_MS,
    clientInfo: { name: 'RobinSearch', vendor: 'RobinLawyer.ai' },
    // Sin IDLE: no necesitamos que el servidor nos avise de nada, y el IDLE es lo que mantenía
    // la conexión viva indefinidamente (ver REPOSO_MS).
    disableAutoIdle: true,
  });
  // ImapFlow emite 'error' por su cuenta; sin oyente, un corte de red tumbaría el proceso.
  c.on('error', (err) => {
    log.warn('Conexión de correo caída', { code: err?.code || null });
    if (puesto.cliente === c) puesto.cliente = null;
  });
  c.on('close', () => { if (puesto.cliente === c) puesto.cliente = null; });
  // De qué cuenta es esta conexión: lo lee carpetas.resolver() para no mezclar los Borradores
  // de un buzón con los de otro.
  c.robinCuenta = cfg.usuario;
  await c.connect();
  c.robinCierre = senalDeCierre(c.socket);
  return c;
}

async function conectar(cfg, puesto) {
  if (puesto.cliente?.usable) return puesto.cliente;
  if (!puesto.conectando) {
    puesto.conectando = abrir(cfg, puesto)
      .then((c) => { puesto.cliente = c; return c; })
      .catch((err) => { puesto.cliente = null; throw err; })
      .finally(() => { puesto.conectando = null; });
  }
  return puesto.conectando;
}

// Todas las operaciones van en fila: IMAP atiende una orden por conexión, y dos herramientas
// llamadas a la vez (Claude las encadena) se pisaban a mitad de un FETCH.
// Fallos que YA vienen explicados desde el módulo de OAuth: no hay que traducirlos otra vez, y
// convertirlos en «no se ha podido hablar con el servidor» perdería lo único útil que dicen —
// que hay que volver a conectar la cuenta.
const MOTIVOS_PROPIOS = new Set(['permiso_retirado', 'sin_permiso', 'sin_alta', 'token', 'sin_cuenta', 'cuenta_desconocida']);

// `fn(cliente, cfg)`: `cfg` es la cuenta sobre la que se está trabajando, para quien necesite su
// dirección o sus carpetas. `cuenta` es la dirección pedida; sin ella, la principal.
export async function conImap(fn, cuenta = null) {
  const cfg = cuentaPedida(cuenta);
  const puesto = puestoDe(cfg.usuario);
  puesto.enCurso += 1;
  pararReposo(puesto);
  const turno = puesto.cola.then(async () => {
    let usado = null;
    try {
      usado = await conectar(cfg, puesto);
      return await fn(usado, cfg);
    } catch (err) {
      if (err instanceof SinCuenta || MOTIVOS_PROPIOS.has(err?.motivo)) throw err;
      if (esFatal(err)) {
        // Una sola reconexión: si el servidor cerró por inactividad, el abogado no tiene por qué
        // enterarse. Si vuelve a fallar, se dice.
        const viejo = usado || puesto.cliente;
        try { viejo?.close(); } catch { /* ya cerrada */ }
        if (puesto.cliente === viejo) puesto.cliente = null;
        await viejo?.robinCierre?.esperar();
        let usado2 = null;
        try {
          usado2 = await conectar(cfg, puesto);
          return await fn(usado2, cfg);
        } catch (err2) {
          if (err2 instanceof SinCuenta || MOTIVOS_PROPIOS.has(err2?.motivo)) throw err2;
          // También el de reemplazo: cerrado y esperado antes de soltar la fila.
          if (usado2 && esFatal(err2)) {
            try { usado2.close(); } catch { /* ya cerrada */ }
            if (puesto.cliente === usado2) puesto.cliente = null;
            await usado2.robinCierre?.esperar();
          }
          throw new FalloDeCorreo(err2);
        }
      }
      throw new FalloDeCorreo(err);
    }
  });
  // La cola sigue aunque este turno falle.
  puesto.cola = turno.then(() => undefined, () => undefined);
  // Terminada esta orden (bien o mal), si no queda ninguna en fila empieza a contar el reposo.
  puesto.cola.then(() => { puesto.enCurso -= 1; armarReposo(puesto); });
  return turno;
}

// Cierra la conexión de una cuenta (al desconectarla) o las de todas. En la fila: espera a la
// orden en curso y a una conexión que se esté abriendo, en vez de volver antes de tiempo y dejar
// que esa conexión aparezca después.
export async function cerrar(cuenta = null) {
  const claves = cuenta ? [String(cuenta).trim().toLowerCase()] : [...puestos.keys()];
  await Promise.all(claves.map((k) => {
    const p = puestos.get(k);
    if (!p) return null;
    pararReposo(p);
    return cerrarEnFila(p);
  }));
}

// Para la app: comprobar unas credenciales SIN tocar la conexión en uso ni guardar nada.
export async function probarCredenciales({ host, puerto, tls = true, usuario, clave = null, accessToken = null }) {
  const c = new ImapFlow({
    host, port: puerto, secure: tls,
    auth: accessToken ? { user: usuario, accessToken } : { user: usuario, pass: clave },
    logger: false,
    emitLogs: false,
    connectionTimeout: CONEXION_MS,
    greetingTimeout: SALUDO_MS,
    socketTimeout: OPERACION_MS,
    disableAutoIdle: true,
  });
  c.on('error', () => { /* lo cuenta el await de abajo */ });
  await c.connect();
  return c;
}

export default { conImap, cerrar, fijarReposo, explicar, probarCredenciales, cuentaPedida, SinCuenta, CuentaDesconocida, FalloDeCorreo };
