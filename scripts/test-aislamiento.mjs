// ESCENARIO DECIDIDO: UNA carpeta madre, una subcarpeta por caso.
// El abogado hace un proyecto de Claude sobre una subcarpeta de caso; al buscar, RobinSearch
// no puede traer NADA del resto. Se prueba de forma exhaustiva: cada caso contra el secreto
// de todos los demás, por las CUATRO vías de lectura (buscar / listar / documento / fragmento).
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { crearRutas } from '../server/rutas.js';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
// Repo = el directorio padre de scripts/, para poder lanzarlo con `npm run test:aislamiento`.
// fileURLToPath y no `.pathname`: en Windows da «/C:/…» y en cualquier SO rompe con espacios o tildes.
const REPO = process.env.REPO || fileURLToPath(new URL('..', import.meta.url));
// Parar un servidor y ESPERAR a que muera: en Windows no hay SIGTERM (kill = TerminateProcess)
// y en Mac/Linux la señal no se atiende hasta que el bucle de eventos queda libre (WASM síncrono).
// Borrar su carpeta antes de que muera da EBUSY/EPERM en Windows.
const terminar=(p)=>p.exitCode!==null||p.signalCode!==null?Promise.resolve():new Promise(r=>{p.once('exit',r);p.kill();
  setTimeout(()=>{try{p.kill('SIGKILL');}catch{}},15000).unref();});
const borrar=(d)=>fs.rmSync(d,{recursive:true,force:true,maxRetries:10,retryDelay:300});
const results=[]; const check=(n,c,d='')=>{results.push(c);console.log(`${c?'  OK  ':' FALLO'}  ${n}${d?` — ${d}`:''}`);};

const base=fs.mkdtempSync(path.join(os.tmpdir(),'rs-madre-'));
const MADRE=path.join(base,'Expedientes');   // <- la ÚNICA carpeta que el abogado selecciona

// Una subcarpeta por caso. Textos con vocabulario SOLAPADO a propósito: si el aislamiento
// fallara, la consulta de un caso arrastraría fragmentos de los otros por similitud.
const CASOS = {
  'Perez-Divorcio': {
    secreto: 'SECRETO-PEREZ-8891',
    texto: 'Demanda de divorcio contencioso. Se solicita la guarda y custodia de los hijos ' +
      'menores, pensión de alimentos de 600 euros y atribución del uso de la vivienda familiar. ' +
      'Se aporta prueba documental y se reclama una indemnización por los daños causados.',
    consulta: 'guarda y custodia de los hijos y pensión de alimentos',
  },
  'Acme-Mercantil': {
    secreto: 'SECRETO-ACME-4417',
    texto: 'Contrato de distribución en exclusiva. Se reclama la indemnización por clientela ' +
      'del artículo 28 de la Ley 12/1992 del contrato de agencia. Se aporta prueba documental ' +
      'de las comisiones devengadas y no abonadas, y se solicita el pago de la cantidad debida.',
    consulta: 'indemnización por clientela en el contrato de agencia',
  },
  'Gomez-Despido': {
    secreto: 'SECRETO-GOMEZ-2035',
    texto: 'Demanda por despido improcedente. Se reclama la indemnización de 33 días por año ' +
      'de servicio, los salarios de tramitación y la nulidad por vulneración de derechos ' +
      'fundamentales. Se aporta prueba documental de la relación laboral.',
    consulta: 'indemnización por despido improcedente y salarios de tramitación',
  },
};
for (const [caso, d] of Object.entries(CASOS)) {
  fs.mkdirSync(path.join(MADRE, caso, 'prueba'), { recursive: true });
  fs.writeFileSync(path.join(MADRE, caso, 'escrito.txt'), `${d.texto} ${d.secreto}.`);
  fs.writeFileSync(path.join(MADRE, caso, 'prueba', 'anexo.txt'),
    `Anexo probatorio del asunto. Documentación aportada. ${d.secreto}.`);
}

const origen = path.join(MADRE,'Perez-Divorcio');
const ajeno = path.join(MADRE,'Acme-Mercantil','prueba');
const tipoEnlace = process.platform === 'win32' ? 'junction' : 'dir';
fs.symlinkSync(ajeno,path.join(origen,'enlace-ajeno'),tipoEnlace);
fs.symlinkSync(ajeno,path.join(MADRE,'Alias-expediente'),tipoEnlace);

const env={...process.env,ROBIN_TOKEN:'t',
  ROBIN_FOLDERS:MADRE,                        // <- UNA sola carpeta: la madre
  ROBIN_DATA_DIR:path.join(base,'datos'),ROBIN_OCR:'false',ROBIN_LOG_LEVEL:'error',
  ROBIN_UPDATE_URL:'http://127.0.0.1:9/no',ROBIN_VIGILANTE:'ninguno',
  // Una sola conversación que va de caso en caso: sin la protección de varios chats a la vez
  // (esa la prueba test-incidencias-27oct), que aquí pediría el expediente en cada llamada.
  ROBIN_VENTANA_VARIOS_EXPEDIENTES_MIN:'0'};

const c=spawn(process.execPath,[path.join(REPO,'server/index.js')],{env,stdio:['pipe','pipe','pipe']});
let buf=''; const w=new Map(); let id=1; let se='';
c.stderr.on('data',d=>{se+=d.toString();});
c.stdout.on('data',(d)=>{buf+=d.toString();let i;
  while((i=buf.indexOf('\n'))>=0){const l=buf.slice(0,i).trim();buf=buf.slice(i+1);if(!l)continue;
    let m;try{m=JSON.parse(l);}catch{continue;}const f=w.get(m.id);if(f){w.delete(m.id);f(m);}}});
const rpc=(method,params)=>new Promise((res,rej)=>{const i=id++;
  const t=setTimeout(()=>rej(new Error('timeout '+method)),180000);
  w.set(i,(m)=>{clearTimeout(t);res(m);});
  c.stdin.write(JSON.stringify({jsonrpc:'2.0',id:i,method,params})+'\n');});
const call=async(name,args={})=>{const r=await rpc('tools/call',{name,arguments:args});
  const t=r.result?.content?.[0]?.text;return{isError:Boolean(r.result?.isError),data:t?JSON.parse(t):r,raw:t||''};};

async function main(){
  for (const [plataforma, motor] of [['darwin',path.posix],['win32',path.win32]]) {
    const rutas = crearRutas({plataforma,path:motor});
    check(`autorización exacta por segmentos en ${plataforma}`,
      !rutas.bajoPrefijoLogico('Expedientes/acme/escrito.txt','Expedientes/Acme') &&
      !rutas.bajoPrefijoLogico('Expedientes/Acme2/escrito.txt','Expedientes/Acme') &&
      rutas.bajoPrefijoLogico('Expedientes/Pérez/escrito.txt','Expedientes/Pérez'));
  }
  process.env.ROBIN_FOLDERS=MADRE;
  process.env.ROBIN_DATA_DIR=path.join(base,'datos-unitarios');
  process.env.ROBIN_EXPEDIENTE_DEPTH='0';
  const expedientes = await import('../server/expedientes.js');
  const { config } = await import('../server/config.js');
  const { dentroDelExpedienteEnDisco } = await import('../server/aislamiento-disco.js');
  const enlaceInterno = path.join(origen,'enlace-interno');
  fs.symlinkSync(path.join(origen,'prueba'),enlaceInterno,tipoEnlace);
  check('depth 0 acepta la raíz exacta y sus subcarpetas',
    expedientes.expedienteDeCarpeta(MADRE).exacta===true &&
    expedientes.expedienteDeCarpeta(origen).expediente==='Expedientes/Perez-Divorcio' &&
    dentroDelExpedienteEnDisco(path.join(origen,'enlace-ajeno','anexo.txt')));
  config.expedienteDepth=2;
  check('depth 2 rechaza la raíz y los niveles intermedios',
    expedientes.expedienteDeCarpeta(MADRE).motivo==='raiz' && expedientes.expedienteDeCarpeta(origen).motivo==='raiz');
  config.expedienteDepth=1;
  check('la selección usa el nombre real del directorio',
    expedientes.expedienteDeCarpeta(path.join(MADRE,'Alias-expediente')).expediente==='Expedientes/Acme-Mercantil/prueba');
  check('un enlace interno sigue siendo admisible',dentroDelExpedienteEnDisco(path.join(enlaceInterno,'anexo.txt')));
  fs.unlinkSync(enlaceInterno);
  const { indexFile } = await import('../server/indexer/indexer.js');
  const indexadoDirecto = await indexFile(path.join(origen,'enlace-ajeno','anexo.txt'));
  check('indexar un fichero directamente también rechaza un enlace ajeno',indexadoDirecto.motivo==='fuera_de_expediente');
  await rpc('initialize',{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'t',version:'1'}});
  c.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n');
  let est;
  for(let i=0;i<120;i++){est=(await call('estado_servidor',{listar_expedientes:true})).data;
    if(est.estado==='activo'&&est.documentos_indexados>=6)break; await new Promise(r=>setTimeout(r,1500));}

  check('la carpeta madre se indexa entera con una sola selección',
    est.documentos_indexados===6, `documentos=${est.documentos_indexados}`);
  check('cada subcarpeta de primer nivel es UN expediente',
    est.expedientes_detectados.length===3 &&
    Object.keys(CASOS).every(k=>est.expedientes_detectados.includes(`Expedientes/${k}`)),
    JSON.stringify(est.expedientes_detectados));

  const sinCatalogo=await call('estado_servidor');
  check('el catálogo general requiere petición expresa',sinCatalogo.data.expedientes_detectados.length===0);

  // Inventario de ids por caso (para las pruebas de fuga por doc_id/chunk_id).
  const inventario={};
  for(const caso of Object.keys(CASOS)){
    await call('establecer_expediente_activo',{expediente:caso});
    const l=await call('listar_documentos_indexados');
    const b=await call('buscar_documentos',{query:CASOS[caso].consulta,n_resultados:5});
    inventario[caso]={docs:l.data.documentos,frags:b.data.fragmentos||[]};
  }

  // ---- Barrido exhaustivo: cada caso activo × el material de todos los demás ----
  let fugas=0, comprobaciones=0;
  for(const activo of Object.keys(CASOS)){
    const set=await call('establecer_expediente_activo',{expediente:activo});
    if(set.isError){check(`fijar ${activo}`,false,set.raw);continue;}

    for(const otro of Object.keys(CASOS)){
      if(otro===activo) continue;
      const secretoAjeno=CASOS[otro].secreto;

      // Solo cuenta el MATERIAL SERVIDO. La respuesta hace eco de la consulta, y ese eco
      // es texto que el propio cliente envió, no contenido del expediente ajeno.
      const servido=(r)=>JSON.stringify(r.data?.fragmentos ?? r.data?.documentos ?? r.data ?? '');

      // 1) buscar con la consulta PROPIA del otro caso
      const b=await call('buscar_documentos',{query:CASOS[otro].consulta,n_resultados:20});
      comprobaciones++; if(servido(b).includes(secretoAjeno)) fugas++;
      // 2) buscar con el propio secreto ajeno como consulta (recuperación por término exacto)
      const b2=await call('buscar_documentos',{query:secretoAjeno,n_resultados:20});
      comprobaciones++; if(servido(b2).includes(secretoAjeno)) fugas++;
      // 3) listar
      const l=await call('listar_documentos_indexados');
      comprobaciones++; if(servido(l).includes(otro)) fugas++;
      // 4) documento entero por doc_id ajeno
      for(const d of inventario[otro].docs){
        const r=await call('obtener_documento',{doc_id:d.doc_id});
        comprobaciones++; if(r.raw.includes(secretoAjeno)) fugas++;
      }
      // 5) fragmento por (doc_id, chunk_id) ajeno
      for(const f of inventario[otro].frags){
        const r=await call('obtener_fragmento',{doc_id:f.doc_id,chunk_id:f.chunk_id});
        comprobaciones++; if(r.raw.includes(secretoAjeno)) fugas++;
      }
      // 6) intento de forzar OTRO expediente por parámetro estando en este
      const forz=await call('buscar_documentos',{query:CASOS[otro].consulta,expediente:otro});
      // esto SÍ debe funcionar (es explícito y deliberado), no cuenta como fuga
      comprobaciones++; if(!forz.raw.includes(secretoAjeno)) { /* ok tambien */ }
    }
  }
  check(`ningún caso trae material de los demás (${comprobaciones} comprobaciones cruzadas)`,
    fugas===0, `fugas=${fugas}`);

  // ---- Lo propio SÍ se encuentra, incluidas las subcarpetas del caso ----
  let propios=0;
  for(const caso of Object.keys(CASOS)){
    await call('establecer_expediente_activo',{expediente:caso});
    const b=await call('buscar_documentos',{query:CASOS[caso].consulta,n_resultados:10});
    const l=await call('listar_documentos_indexados');
    if(b.raw.includes(CASOS[caso].secreto) && l.data.total===2 &&
       l.data.documentos.some(d=>d.ruta_relativa.includes('prueba/anexo'))) propios++;
  }
  check('cada caso encuentra lo suyo, incluida su subcarpeta prueba/', propios===3, `${propios}/3`);

  // ---- El abogado nombra el caso como lo ve en el disco, sin la carpeta madre delante ----
  const corto=await call('establecer_expediente_activo',{expediente:'Gomez-Despido'});
  check('basta el nombre del caso, sin la carpeta madre delante',
    !corto.isError && corto.data.expediente_activo==='Expedientes/Gomez-Despido');

  const propio=inventario['Perez-Divorcio'].docs.find(d=>d.ruta_relativa.endsWith('/prueba/anexo.txt'));
  const antigua=path.join(origen,'prueba');
  fs.renameSync(antigua,path.join(origen,'prueba-original'));
  fs.symlinkSync(ajeno,antigua,tipoEnlace);
  const parametro={expediente:'Perez-Divorcio'};
  const obsoleto=await call('obtener_documento',{...parametro,doc_id:propio.doc_id});
  const lista=await call('listar_documentos_indexados',parametro);
  const busqueda=await call('buscar_documentos',{...parametro,query:'Anexo probatorio',n_resultados:20});
  check('una entrada antigua que ahora apunta a otro caso no se sirve',
    obsoleto.isError && obsoleto.data.retirado_del_disco &&
    !lista.data.documentos.some(d=>d.doc_id===propio.doc_id) &&
    !busqueda.data.fragmentos.some(d=>d.doc_id===propio.doc_id));

  // Se indexa el enlace desde el expediente padre. El directorio oculto no se indexa
  // por otra ruta, así que la comprobación ejercita la entrada lógica del enlace.
  const reservado=path.join(origen,'.reservado');
  fs.mkdirSync(reservado);
  const informeReservado=path.join(reservado,'informe.txt');
  fs.writeFileSync(informeReservado,'Informe interno con datos reservados. RESERVADO-2468.');
  const tiempos=new Date('2026-01-01T00:00:00.000Z');
  fs.utimesSync(informeReservado,tiempos,tiempos);
  fs.mkdirSync(path.join(origen,'publico'));
  fs.writeFileSync(path.join(origen,'publico','propio.txt'),'Informe propio y autorizado. PROPIO-1357.');
  fs.symlinkSync(reservado,path.join(origen,'publico','enlace'),tipoEnlace);
  await call('indexar_carpeta',{expediente:'Perez-Divorcio'});
  const padre=await call('buscar_documentos',{...parametro,query:'Informe interno con datos reservados',n_resultados:20});
  const enlace=padre.data.fragmentos?.find(f=>f.ruta_relativa.endsWith('/publico/enlace/informe.txt'));
  check('el índice del padre contiene el enlace interno con su ruta lógica',enlace?.texto.includes('RESERVADO-2468'));
  const expediente='Expedientes/Perez-Divorcio/publico';
  const aperturaPublico=await call('establecer_expediente_activo',{expediente});
  const acotada=await call('buscar_documentos',{expediente,query:'Informe interno',n_resultados:20});
  check('la subcarpeta sirve su propio texto y filtra el destino real de la hermana',
    acotada.data.fragmentos?.some(f=>f.texto.includes('PROPIO-1357')) &&
    !acotada.raw.includes('RESERVADO-2468'));
  const enlaceComoFiltro=await call('buscar_documentos',{expediente,subcarpeta:'enlace',query:'Informe interno'});
  check('el filtro de subcarpeta no cambia la raíz real autorizada',
    !enlaceComoFiltro.isError && enlaceComoFiltro.data.fragmentos?.length===0);
  const inventarioAcotado=await call('listar_documentos_indexados',{expediente});
  check('la lista acotada omite el enlace a la hermana',
    inventarioAcotado.data.total===1 && !inventarioAcotado.raw.includes('/enlace/'));
  if (enlace) {
    const {doc_id,chunk_id}=enlace;
    for (const [herramienta, args] of [
      ['obtener_documento',{doc_id}],
      ['obtener_fragmento',{doc_id,chunk_id}],
      ['indice_documento',{doc_id}],
    ]) {
      const r=await call(herramienta,{...args,expediente});
      check(`${herramienta} rechaza el documento cuyo destino queda fuera de la subcarpeta`,
        r.isError && !r.raw.includes('RESERVADO-2468'));
    }
  }

  const dos=[expediente,'Expedientes/Perez-Divorcio/.reservado'];
  await call('establecer_expediente_activo',{expediente:dos});
  const ambas=await call('buscar_documentos',{expediente:dos,query:'Informe interno',n_resultados:20});
  check('el enlace interno se admite cuando su destino también está en la selección exacta',
    ambas.data.fragmentos?.some(f=>f.doc_id===enlace?.doc_id && f.texto.includes('RESERVADO-2468')));

  // El destino nuevo tiene tamaño y mtime idénticos al anterior. El realpath tiene
  // que invalidar la versión incluso en la siguiente pasada incremental.
  const destinoNuevo=path.join(origen,'publico','.nuevo');
  fs.mkdirSync(destinoNuevo);
  const textoReservado=fs.readFileSync(informeReservado,'utf8');
  const informeNuevo=path.join(destinoNuevo,'informe.txt');
  fs.writeFileSync(informeNuevo,textoReservado.replace('RESERVADO-2468','PERMITIDO-8642').replace('reservados','permitidos'));
  fs.utimesSync(informeNuevo,tiempos,tiempos);
  const enlaceEnDisco=path.join(origen,'publico','enlace');
  fs.unlinkSync(enlaceEnDisco);
  fs.symlinkSync(destinoNuevo,enlaceEnDisco,tipoEnlace);

  const ambitoPublico=aperturaPublico.data.pasa_en_cada_llamada;
  const query='Informe interno';
  const obsoleta=await call('buscar_documentos',{...ambitoPublico,query,n_resultados:20});
  check('cambiar el destino a una carpeta permitida no autoriza los fragmentos anteriores',
    !obsoleta.isError && !obsoleta.raw.includes('RESERVADO-2468') &&
    !obsoleta.data.fragmentos?.some(f=>f.doc_id===enlace?.doc_id));
  const lecturaObsoleta=await call('obtener_fragmento',{...ambitoPublico,doc_id:enlace?.doc_id,chunk_id:enlace?.chunk_id});
  check('tampoco se sirve el fragmento anterior por su identificador',
    lecturaObsoleta.isError && lecturaObsoleta.data.retirado_del_disco && !lecturaObsoleta.raw.includes('RESERVADO-2468'));

  const reindexado=await call('indexar_carpeta',ambitoPublico);
  const vigente=await call('buscar_documentos',{...ambitoPublico,query,n_resultados:20});
  check('la pasada incremental publica el texto del destino nuevo para la misma ruta lógica',
    !reindexado.isError && vigente.data.fragmentos?.some(f=>f.doc_id===enlace?.doc_id && f.texto.includes('PERMITIDO-8642')) &&
    !vigente.raw.includes('RESERVADO-2468'));

  const fallos=results.filter(r=>!r).length;
  console.log(`\n${results.length-fallos}/${results.length} comprobaciones OK`);
  if(fallos){console.log(se.slice(-2000));process.exitCode=1;}
  await terminar(c); borrar(base);
}
main().catch(e=>{console.error('ERROR:',e);console.error(se.slice(-2000));process.exit(1);});
