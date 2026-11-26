// Borradores locales y copia expresa. El directorio de trabajo se excluye del índice.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { config } from './config.js';
import { rutas } from './rutas.js';

const bases = () => [
  path.join(os.homedir(), 'Documents', 'RobinLawyer', 'Asuntos'),
  path.join(os.homedir(), 'RobinLawyer', 'Asuntos'),
  path.join(config.dataDir, 'escritos-de-asuntos'),
];

export function rutaReal(ruta) {
  try { return fs.realpathSync.native(ruta); } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    const padre = path.dirname(ruta);
    if (padre === ruta) throw err;
    return path.join(rutaReal(padre), path.basename(ruta));
  }
}

export function esCarpetaDeEscritos(ruta) {
  try {
    const ubicaciones = bases();
    if (ubicaciones.some((base) => rutas.dentroDe(ruta, base))) return true;
    const existentes = ubicaciones.filter((base) => fs.existsSync(base));
    if (!existentes.length) return false;
    const real = rutaReal(ruta);
    return existentes.some((base) => rutas.dentroDe(real, rutaReal(base)));
  } catch {
    return bases().some((base) => rutas.dentroDe(ruta, base));
  }
}

function nombreSeguro(nombre) {
  const limpio = String(nombre).normalize('NFC').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim()
    .replace(/^\.+/, '').replace(/[. ]+$/, '');
  if (!limpio) throw new Error('El título no forma un nombre de fichero válido.');
  const nombreValido = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(limpio) ? '_' + limpio : limpio;
  return Array.from(nombreValido).slice(0, 58).join('').replace(/[. ]+$/, '');
}

export function carpetaDeAsunto(asunto) {
  const ubicaciones = bases();
  const vigiladas = config.roots.map((raiz) => rutaReal(raiz.path));
  const segura = (carpeta) => !vigiladas.some((raiz) => rutas.dentroDe(rutaReal(carpeta), raiz)
    || rutas.dentroDe(raiz, rutaReal(carpeta)));
  if (asunto.carpeta_escritos && segura(asunto.carpeta_escritos)) {
    return { carpeta: asunto.carpeta_escritos, alternativa: !rutas.dentroDe(asunto.carpeta_escritos, ubicaciones[0]) };
  }
  const nombre = nombreSeguro(asunto.nombre);
  for (const base of ubicaciones.filter(segura)) {
    try {
      fs.mkdirSync(base, { recursive: true, mode: 0o700 });
    } catch (err) {
      if (['EACCES', 'EPERM', 'EROFS'].includes(err.code)) continue;
      throw err;
    }
    for (let n = 1; ; n += 1) {
      const carpeta = path.join(base, n === 1 ? nombre : `${nombre} (${n})`);
      try {
        fs.mkdirSync(carpeta, { mode: 0o700 });
        return { carpeta, alternativa: base !== ubicaciones[0] };
      } catch (err) {
        if (['EACCES', 'EPERM', 'EROFS'].includes(err.code)) break;
        if (err.code !== 'EEXIST') throw err;
      }
    }
  }
  throw new Error('No hay una ubicación accesible para el asunto fuera de las carpetas vigiladas.');
}

export function escribirDocxExclusivo(ruta, docx) {
  const temporal = fs.mkdtempSync(path.join(path.dirname(ruta), '.robin-docx-'));
  try {
    const origen = path.join(temporal, 'escrito.docx');
    fs.writeFileSync(origen, docx, { mode: 0o600 });
    try {
      fs.linkSync(origen, ruta);
    } catch (err) {
      if (!['EACCES', 'EPERM', 'EXDEV', 'ENOTSUP', 'EOPNOTSUPP'].includes(err.code)) throw err;
      fs.copyFileSync(origen, ruta, fs.constants.COPYFILE_EXCL);
    }
  } finally {
    try { fs.rmSync(temporal, { recursive: true, force: true, maxRetries: 3 }); } catch { /* el DOCX publicado queda intacto */ }
  }
}

export function nombreEscrito(titulo, version) {
  if (!Number.isSafeInteger(version) || version < 1) throw new Error('La versión debe ser un entero positivo.');
  return `${nombreSeguro(titulo)} v${version}.docx`;
}

const xml = (s) => s.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, '')
  .replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);

function fragmentos(texto) {
  return texto.split(/(\*\*[^*]+\*\*|\*[^*]+\*)/g).filter(Boolean).map((parte) => {
    const conEstilo = /^\*\*[^*]+\*\*$|^\*[^*]+\*$/.test(parte);
    const fuerte = conEstilo && parte.startsWith('**');
    const propiedad = conEstilo ? `<w:rPr>${fuerte ? '<w:b/>' : '<w:i/>'}</w:rPr>` : '';
    const contenido = conEstilo ? parte.slice(fuerte ? 2 : 1, fuerte ? -2 : -1) : parte;
    return `<w:r>${propiedad}<w:t xml:space="preserve">${xml(contenido)}</w:t></w:r>`;
  }).join('');
}

export function generarDocx(contenido) {
  const zip = new AdmZip();
  const w = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const paquete = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const tipo = 'application/vnd.openxmlformats-officedocument.wordprocessingml';
  const agregar = (nombre, cuerpo) => zip.addFile(nombre, Buffer.from('<?xml version="1.0" encoding="UTF-8"?>' + cuerpo));
  const parrafos = contenido.split(/\r?\n/).map((linea) => {
    const titulo = linea.match(/^(#{1,6})\s+(.*)$/);
    const lista = linea.match(/^\s*([-+*]|\d+[.)])\s+(.*)$/);
    if (titulo) return `<w:p><w:pPr><w:pStyle w:val="Titulo"/></w:pPr>${fragmentos(titulo[2])}</w:p>`;
    if (lista) {
      const marca = /^\d/.test(lista[1]) ? lista[1] : '•';
      return `<w:p><w:pPr><w:ind w:left="360"/></w:pPr>${fragmentos(`${marca} ${lista[2]}`)}</w:p>`;
    }
    return `<w:p>${fragmentos(linea)}</w:p>`;
  }).join('');
  agregar('[Content_Types].xml', `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="${tipo}.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="${tipo}.styles+xml"/><Override PartName="/word/footer.xml" ContentType="${tipo}.footer+xml"/></Types>`);
  agregar('_rels/.rels', `<Relationships xmlns="${paquete}"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="word/document.xml"/></Relationships>`);
  agregar('word/_rels/document.xml.rels', `<Relationships xmlns="${paquete}"><Relationship Id="rId1" Type="${rel}/styles" Target="styles.xml"/><Relationship Id="rId2" Type="${rel}/footer" Target="footer.xml"/></Relationships>`);
  agregar('word/styles.xml', `<w:styles xmlns="${w}"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:sz w:val="24"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:line="360" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:styleId="Titulo"><w:name w:val="Título"/><w:rPr><w:b/></w:rPr></w:style></w:styles>`);
  agregar('word/document.xml', `<w:document xmlns:w="${w}" xmlns:r="${rel}"><w:body>${parrafos}<w:sectPr><w:footerReference w:type="default" r:id="rId2"/><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1417" w:right="1417" w:bottom="1417" w:left="1417" w:header="709" w:footer="709" w:gutter="0"/></w:sectPr></w:body></w:document>`);
  agregar('word/footer.xml', `<w:ftr xmlns:w="${w}"><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:fldSimple w:instr="PAGE"><w:r><w:t>1</w:t></w:r></w:fldSimple></w:p></w:ftr>`);
  return zip.toBuffer();
}
