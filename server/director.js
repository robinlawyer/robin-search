// ¿Tiene esta cuenta el director de asunto? (Juan, 30-nov-2026: «quien instale la 1.14.0 el día 2
// tendría la herramienta aunque el director siga en piloto».)
//
// La ficha del asunto solo sirve al director de asunto, y el director es una skill del servidor que
// mientras está en piloto solo ven los probadores. Por eso la herramienta no se publica por su cuenta:
// el certificado de licencia que firma RobinLawyer.ai (auth/licencia.js) lleva "director": true
// cuando la cuenta tiene el director — un probador, o cualquiera cuando el director salga del piloto
// — y solo entonces RobinSearch ofrece ficha_asunto. Sin ese dato (certificado de un servidor
// anterior, sin certificado todavía) queda apagada. Así se enciende sola, sin otra versión, el día
// que el director se publique: basta con que el certificado se renueve (al conectar y cada 24 h).

import * as licencia from './auth/licencia.js';

export const HERRAMIENTAS_DIRECTOR = new Set(['ficha_asunto']);

export const MSG_SIN_DIRECTOR =
  'Esta herramienta es del director de asunto, que todavía no está disponible en esta cuenta de ' +
  'RobinLawyer.ai. Díselo al abogado en una línea y sigue sin ella.';

export function directorDisponible() {
  // Solo pruebas: forzar el interruptor sin certificado firmado.
  if (process.env.ROBIN_PRUEBA_DIRECTOR === '1') return true;
  if (process.env.ROBIN_PRUEBA_DIRECTOR === '0') return false;
  return licencia.leer()?.datos?.director === true;
}

// Aviso al servidor MCP para que diga a Claude que la lista de herramientas ha cambiado
// (notifications/tools/list_changed) cuando un certificado nuevo enciende o apaga el director.
let _alCambiar = null;
export function alCambiarDirector(fn) { _alCambiar = fn; }
export function avisarSiCambia(antes) {
  const ahora = directorDisponible();
  if (antes !== ahora && _alCambiar) {
    try { _alCambiar(ahora); } catch { /* el aviso no puede tumbar la renovación */ }
  }
}
