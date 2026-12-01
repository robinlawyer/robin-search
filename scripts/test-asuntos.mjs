// Ficha de estado por asunto (director de asunto, despacho agéntico fase 1; documento de Juan del
// 12-oct-2026). Contra el servidor MCP real por stdio: un asunto reúne varias carpetas, solo uno
// activo, la fase solo cambia con la decisión del abogado, las decisiones no se pueden reescribir
// y al volver se cuenta lo que ha cambiado desde la última sesión.
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import AdmZip from 'adm-zip';
import { createHash } from 'node:crypto';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';

const REPO = process.env.REPO || fileURLToPath(new URL('..', import.meta.url));
const terminar=(p)=>p.exitCode!==null||p.signalCode!==null?Promise.resolve():new Promise(r=>{p.once('exit',r);p.kill();
  setTimeout(()=>{try{p.kill('SIGKILL');}catch{}},15000).unref();});
const borrar=(d)=>fs.rmSync(d,{recursive:true,force:true,maxRetries:10,retryDelay:300});
const results=[]; const check=(n,c,d='')=>{results.push(c);console.log(`${c?'  OK  ':' FALLO'}  ${n}${d?` — ${d}`:''}`);};

const base=fs.mkdtempSync(path.join(os.tmpdir(),'rs-asuntos-'));
const MADRE=path.join(base,'Expedientes');
const GRUPO=path.join(MADRE,'Asuntos del despacho');
const DOCUMENTOS=path.join(base,'perfil','Documents','RobinLawyer','Asuntos');
fs.mkdirSync(DOCUMENTOS,{recursive:true});
const perfil = 'data:text/javascript,' + encodeURIComponent(
  `import os from 'node:os'; os.homedir = () => ${JSON.stringify(path.join(base,'perfil'))};`
);
const CASOS={
  'Ruiz - Cliente':{secreto:'SECRETO-RUIZ-CLIENTE-1001',texto:'Contrato de obra de la nave y requerimiento previo.'},
  'Ruiz - Procedimiento':{secreto:'SECRETO-RUIZ-PROC-2002',texto:'Demanda de resolución del contrato de obra y daños.'},
  'Otro - Cliente':{secreto:'SECRETO-OTRO-3003',texto:'Despido disciplinario y conciliación.'},
};
for(const [caso,d] of Object.entries(CASOS)){
  fs.mkdirSync(path.join(GRUPO,caso,'docs'),{recursive:true});
  fs.writeFileSync(path.join(GRUPO,caso,'escrito.txt'),`${d.texto} ${d.secreto}.`);
  fs.writeFileSync(path.join(GRUPO,caso,'docs','anexo.txt'),`Anexo del asunto. ${d.secreto}.`);
}
const DATOS=path.join(base,'datos');
const env={...process.env,ROBIN_TOKEN:'t',ROBIN_PRUEBA_DIRECTOR:'1',ROBIN_FOLDERS:JSON.stringify([MADRE,DOCUMENTOS]),ROBIN_DATA_DIR:DATOS,ROBIN_OCR:'false',
  ROBIN_LOG_LEVEL:'error',ROBIN_VENTANA_VARIOS_EXPEDIENTES_MIN:'0',ROBIN_VIGILANTE:'ninguno',
  ROBIN_DIALOGO_SIMULADO:JSON.stringify({rutas:[path.join(GRUPO,'Ruiz - Cliente'),path.join(GRUPO,'Ruiz - Procedimiento')]}),
  ROBIN_UPDATE_URL:'http://127.0.0.1:9/no'};

function arrancar(){
  const c=spawn(process.execPath,['--import',perfil,path.join(REPO,'server/index.js')],{env,stdio:['pipe','pipe','pipe']});
  let buf=''; const w=new Map(); let id=1;
  c.stderr.on('data',(datos)=>process.stderr.write(datos));
  c.stdout.on('data',(d)=>{buf+=d.toString();let i;
    while((i=buf.indexOf('\n'))>=0){const l=buf.slice(0,i).trim();buf=buf.slice(i+1);if(!l)continue;
      let m;try{m=JSON.parse(l);}catch{continue;}const f=w.get(m.id);if(f){w.delete(m.id);f(m);}}});
  const rpc=(method,params)=>new Promise((res,rej)=>{const i=id++;
    const t=setTimeout(()=>rej(new Error('timeout '+method)),180000);
    w.set(i,(m)=>{clearTimeout(t);res(m);});
    c.stdin.write(JSON.stringify({jsonrpc:'2.0',id:i,method,params})+'\n');});
  const call=async(name,args={})=>{const r=await rpc('tools/call',{name,arguments:args});
    const t=r.result?.content?.[0]?.text;return{isError:Boolean(r.result?.isError),data:t?JSON.parse(t):r,raw:t||''};};
  return {c,rpc,call};
}
async function listo(s,n){
  await s.rpc('initialize',{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'t',version:'1'}});
  s.c.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n');
  let est;
  for(let i=0;i<120;i++){est=(await s.call('estado_servidor')).data;
    if(est.documentos_indexados>=n)break; await new Promise(r=>setTimeout(r,1500));}
  return est;
}
const F=(x)=>`Expedientes/Asuntos del despacho/${x}`;
const dormir=(ms)=>new Promise(r=>setTimeout(r,ms));

async function main(){
  let s=arrancar();
  let est=await listo(s,6);
  check('índice listo',est.documentos_indexados===6,`documentos=${est.documentos_indexados}`);
  const tools=(await s.rpc('tools/list',{})).result.tools.map(t=>t.name);
  check('ficha_asunto se publica',tools.includes('ficha_asunto'));

  let r=await s.call('ficha_asunto',{accion:'listar'});
  check('sin asuntos, la lista sale vacía y sin activo',!r.isError&&r.data.asuntos.length===0&&r.data.activo===null);

  const inventarioAjeno = await s.call('listar_documentos_indexados',{expediente:F('Otro - Cliente')});
  const busquedaAjena = await s.call('buscar_documentos',{query:'despido',expediente:F('Otro - Cliente')});
  const tercero = inventarioAjeno.data.documentos[0];
  const fragmentoAjeno = busquedaAjena.data.fragmentos[0];
  r=await s.call('ficha_asunto',{accion:'crear',nombre:'Ruiz — obra de la nave',carpetas_expediente:[F('Ruiz - Cliente'),'Inexistente']});
  check('una carpeta que no existe impide crear el asunto (no se crea a medias)',r.isError&&/Inexistente/.test(r.raw));
  r=await s.call('ficha_asunto',{accion:'listar'});
  check('y no queda nada creado',r.data.asuntos.length===0);

  const eleccion = await s.call('elegir_expediente',{varias:true});
  check('el selector conserva las dos subcarpetas hermanas', !eleccion.isError &&
    JSON.stringify(eleccion.data.expediente_activo)===JSON.stringify([F('Ruiz - Cliente'),F('Ruiz - Procedimiento')]));
  r=await s.call('ficha_asunto',{accion:'crear',nombre:'Ruiz — obra de la nave',carpetas_expediente:[F('Ruiz - Cliente'),F('Ruiz - Procedimiento')],orden:'civil'});
  const id=r.data.asunto?.asunto_id;
  check('crear: un asunto con DOS carpetas independientes',!r.isError&&r.data.asunto.carpetas_expediente.length===2,JSON.stringify(r.data.asunto?.carpetas_expediente));
  check('nace en fase 1 (Expediente) con su puerta',r.data.asunto.fase_director.numero===1&&/objetivo/i.test(r.data.asunto.puerta_pendiente));
  check('y queda activo con esas dos carpetas como selección',r.data.asunto.activo===true&&Array.isArray(r.data.seleccion?.expediente_activo)&&r.data.seleccion.expediente_activo.length===2);
  check('la apertura queda como primera decisión',r.data.asunto.decisiones.length===1&&r.data.asunto.decisiones[0].fase===0);
  check('trae el siguiente paso del director',/objetivo/i.test(r.data.siguiente_paso||''));

  const contextoAsunto = r.data.pasa_en_cada_llamada;
  check('la ficha entrega el identificador generado al abrir sus carpetas',
    Boolean(contextoAsunto?.seleccion_id) && contextoAsunto.seleccion_id===r.data.seleccion.pasa_en_cada_llamada.seleccion_id);

  // Búsqueda: cubre las dos carpetas del asunto y nunca la del otro cliente.
  const b=await s.call('buscar_documentos',{query:'contrato de obra y anexo del asunto',n_resultados:10});
  const txt=JSON.stringify(b.data);
  check('la búsqueda responde',!b.isError,b.raw.slice(0,120));
  check('buscar cubre las dos carpetas del asunto',txt.includes('SECRETO-RUIZ-CLIENTE-1001')&&txt.includes('SECRETO-RUIZ-PROC-2002'));
  check('y nunca la del otro cliente',!txt.includes('SECRETO-OTRO-3003'));

  const estadoAcotado = await s.call('estado_servidor');
  check('estado en el asunto solo cuenta los documentos seleccionados',estadoAcotado.data.documentos_indexados===4 &&
    !estadoAcotado.data.expedientes_detectados.includes('Expedientes/Asuntos del despacho'));
  const listado = await s.call('listar_documentos_indexados');
  check('el inventario solo devuelve las cuatro piezas de las dos subcarpetas', listado.data.total===4 && !listado.raw.includes('Otro - Cliente'));
  const explicito = await s.call('buscar_documentos',{...contextoAsunto,query:'despido',expediente:F('Otro - Cliente')});
  check('un expediente explícito sin selección reciente queda fuera del asunto', explicito.isError && !explicito.raw.includes('SECRETO-OTRO'));
  const catalogo = await s.call('estado_servidor',{listar_expedientes:true});
  check('ni el catálogo expreso sale del asunto',catalogo.data.expedientes_detectados.length===2 && !catalogo.raw.includes('Otro - Cliente'));
  const desconocido = await s.call('buscar_documentos',{query:'despido',expediente:'Otro - Client'});
  check('un nombre fallido no sugiere carpetas ajenas',desconocido.isError && /No está en las carpetas seleccionadas/.test(desconocido.raw) && !desconocido.data.candidatos);
  for (const [herramienta, argumentos] of [
    ['obtener_documento',{doc_id:tercero.doc_id}],
    ['indice_documento',{doc_id:tercero.doc_id}],
    ['leer_seccion',{doc_id:tercero.doc_id,seccion:'s1'}],
    ['obtener_fragmento',{doc_id:fragmentoAjeno.doc_id,chunk_id:fragmentoAjeno.chunk_id}],
    ['anotar',{doc_id:tercero.doc_id,expediente:F('Ruiz - Cliente'),desde_fragmento:0,resumen:'Intento de anotación ajena'}],
  ]) {
    const respuesta = await s.call(herramienta,argumentos);
    check(`${herramienta} no entrega ni admite el documento de la tercera carpeta`,
      respuesta.isError && !respuesta.raw.includes('SECRETO-OTRO') && !respuesta.raw.includes('Otro - Cliente'), respuesta.raw.slice(0,110));
  }
  const expediente = F('Ruiz - Cliente');
  const ventana = await s.call('siguiente_por_revisar',{expediente});
  const anotada = await s.call('anotar',{expediente,doc_id:ventana.data.doc_id,
    desde_fragmento:ventana.data.desde_fragmento,resumen:'Revisión dentro del asunto'});
  check('el barrido permite anotar un documento propio', !anotada.isError && anotada.data.guardada);
  for (const herramienta of ['siguiente_por_revisar','cambios_expediente','obtener_anotaciones']) {
    const respuesta = await s.call(herramienta,{expediente:F('Ruiz - Cliente')});
    check(`${herramienta} solo trabaja en la subcarpeta indicada`, !respuesta.isError && !respuesta.raw.includes('Otro - Cliente'), respuesta.raw.slice(0,110));
  }

  // La fase no se toca con actualizar.
  r=await s.call('ficha_asunto',{accion:'actualizar',fase_director:3});
  check('actualizar no cambia la fase',r.isError&&/resolver_puerta/.test(r.raw));
  r=await s.call('ficha_asunto',{accion:'actualizar',objetivo_cliente:'Resolver el contrato y cobrar los daños',posicion:'demandante',
    hito_procesal:{descripcion:'Todavía no hay procedimiento',fecha:null}});
  check('actualizar guarda objetivo, posición e hito',!r.isError&&r.data.asunto.posicion==='demandante'&&r.data.asunto.objetivo_cliente.startsWith('Resolver'));
  r=await s.call('ficha_asunto',{accion:'actualizar',posicion:'cualquiera'});
  check('una posición fuera de la lista se rechaza',r.isError);

  // Plazos: sin cálculo no son firmes.
  r=await s.call('ficha_asunto',{accion:'actualizar',plazos:[{fecha:'2026-11-03',tipo:'contestación',herramienta:'calculo_plazos'},{fecha:'2026-12-01',tipo:'prescripción'}]});
  const pl=r.data.asunto?.plazos||[];
  check('un plazo calculado es firme y el que no, no',pl[0]?.firme===true&&pl[1]?.firme===false&&/no firme/i.test(pl[1]?.aviso||''));

  // Resolver la puerta exige la decisión del abogado para la fase y revisión que vio.
  const puertaVista = (a) => ({ fase_origen:a.fase_director.numero, puerta_id:a.puerta_id });
  const puertaInicial = puertaVista(r.data.asunto);
  const avance = {accion:'resolver_puerta',fase_siguiente:2};
  r=await s.call('ficha_asunto',{...avance,...puertaInicial});
  check('resolver una puerta sin decisión se rechaza',r.isError&&/decision/i.test(r.raw));
  for (const contexto of [{fase_origen:1},{puerta_id:puertaInicial.puerta_id}]) {
    const incompleta=await s.call('ficha_asunto',{...avance,decision:'Sí',...contexto});
    check('exige fase de origen e identificador de puerta',incompleta.isError && /fase_origen/.test(incompleta.raw));
  }
  for (const params of [{fase_siguiente:3},{fase_siguiente:1},{fase_siguiente:0},{puerta:'Otra puerta'},{fase_origen:2}]) {
    const invalida=await s.call('ficha_asunto',{...avance,decision:'Sí',...puertaInicial,...params});
    check('la transición inválida o puerta ajena se rechaza',invalida.isError,JSON.stringify(params));
  }
  const preguntaInicial=(await s.call('ficha_asunto',{accion:'leer'})).data.asunto.puerta_pendiente;
  await s.call('ficha_asunto',{accion:'actualizar',puerta_pendiente:'Otra pregunta'});
  const restaurada=await s.call('ficha_asunto',{accion:'actualizar',puerta_pendiente:preguntaInicial});
  const atrasada=await s.call('ficha_asunto',{...avance,...puertaInicial,decision:'Sí'});
  check('una respuesta atrasada falla incluso si se restauró el mismo texto',
    atrasada.isError && /ha cambiado/.test(atrasada.raw) && restaurada.data.asunto.puerta_id!==puertaInicial.puerta_id);
  r=await s.call('ficha_asunto',{...avance,...puertaVista(restaurada.data.asunto),decision:'1. Sí, son esos los datos',prompts_abogado:1,correccion:false});
  check('con la decisión pasa a la fase 2 y queda registrada',!r.isError&&r.data.asunto.fase_director.numero===2&&r.data.decision_registrada.decision==='1. Sí, son esos los datos');
  check('y guarda la medida de prompts del abogado',r.data.decision_registrada.prompts_abogado===1&&r.data.asunto.metricas.prompts_abogado===1);
  check('la decisión anota de qué fase y puerta venía',r.data.decision_registrada.fase===1&&/objetivo/i.test(r.data.decision_registrada.puerta));

  // Escritos: validar exige decisión.
  r=await s.call('ficha_asunto',{accion:'actualizar',escritos:[{titulo:'Demanda de resolución',estado:'validado'}]});
  check('un escrito no pasa a validado sin la decisión del abogado',r.isError&&/decisi/i.test(r.raw));
  r=await s.call('ficha_asunto',{accion:'actualizar',escritos:[{titulo:'Demanda de resolución',estado:'borrador',ruta:'escritos/demanda-v1.docx'}]});
  check('como borrador, sí',!r.isError&&r.data.asunto.escritos[0].estado==='borrador');
  r=await s.call('ficha_asunto',{accion:'actualizar',escritos:[{titulo:'Demanda de resolución',estado:'validado',version:2}],decision:'Validado, adelante'});
  check('ni con decisión nace validada una versión sin guardar',r.isError);

  // anotar_decision no cambia la fase.
  const antes=(await s.call('ficha_asunto',{accion:'leer'})).data.asunto.fase_director.numero;
  r=await s.call('ficha_asunto',{accion:'anotar_decision',decision:'Vamos por juicio ordinario',puerta:'¿Por qué vía procesal vamos?'});
  check('anotar_decision registra sin cambiar de fase',!r.isError);
  r=await s.call('ficha_asunto',{accion:'leer'});
  check('…y la fase sigue igual',r.data.asunto.fase_director.numero===antes);


  // Reabrir un paso (paso 8): queda como cambio detectado.
  const reapertura={accion:'resolver_puerta',...puertaVista(r.data.asunto),fase_siguiente:1,
    decision:'Sí, reábrelo',motivo_reapertura:'Nueva carpeta del procedimiento'};
  r=await s.call('ficha_asunto',reapertura);
  check('una fase menor reabre y deja constancia del paso reabierto',!r.isError&&r.data.asunto.cambios_detectados.at(-1).paso_reabierto===1);

  const fase2=await s.call('ficha_asunto',{...avance,...puertaVista(r.data.asunto),decision:'Sí, seguimos'});
  const reabreAtrasada=await s.call('ficha_asunto',reapertura);
  check('una decisión de reapertura atrasada falla al volver a entrar en la misma fase',
    !fase2.isError && reabreAtrasada.isError && /ha cambiado/.test(reabreAtrasada.raw));
  await s.call('ficha_asunto',{...reapertura,...puertaVista(fase2.data.asunto)});

  // Espejo legible.
  const esp=path.join(DATOS,'asuntos',id);
  const dec=fs.existsSync(path.join(esp,'decisiones.md'))?fs.readFileSync(path.join(esp,'decisiones.md'),'utf8'):'';
  check('decisiones.md se puede leer sin Claude y trae las decisiones',dec.includes('Vamos por juicio ordinario')&&dec.includes('1. Sí, son esos los datos'));
  check('ficha.md trae las dos carpetas',fs.readFileSync(path.join(esp,'ficha.md'),'utf8').includes('Ruiz - Procedimiento'));
  const json=fs.readFileSync(path.join(DATOS,'asuntos.json'),'utf8');
  check('la ficha no copia el contenido de los documentos',!json.includes('SECRETO-RUIZ'));

  const titulo = 'Demanda: resolución';
  const guardar = {accion:'guardar_escrito',titulo,version:1,contenido:'# Demanda\n\nTexto **importante** en *cursiva*.\n\n- Hecho primero'};
  const docx = await s.call('ficha_asunto',guardar);
  check('guarda v1 fuera de Documents si esa carpeta está vigilada', !docx.isError &&
    docx.data.ruta.endsWith('Demanda_ resolución v1.docx') && !docx.data.ruta.startsWith(DOCUMENTOS) && /alternativa/.test(docx.data.aviso));
  if (!docx.isError) {
    const documento = new AdmZip(docx.data.ruta).readAsText('word/document.xml');
    check('el DOCX contiene título, negrita, cursiva y lista', ['Titulo','<w:b/>','<w:i/>','• Hecho primero'].every(x=>documento.includes(x)));
  }
  r=await s.call('ficha_asunto',guardar);
  check('guardar la misma versión no sobrescribe',r.isError);
  const validar = {accion:'actualizar',escritos:[
    ...docx.data.asunto.escritos.filter(e=>e.titulo!==titulo),{titulo,version:1,estado:'validado'}],
    decision:'Validada la primera versión'};
  const copiarBorrador = {accion:'copiar_al_expediente',titulo,version:1,carpeta_destino:F('Ruiz - Cliente'),decision:'Copia'};
  check('un borrador no se copia aunque se confirme',(await s.call('ficha_asunto',copiarBorrador)).isError);
  check('Robin no puede validar la versión',(await s.call('ficha_asunto',{...validar,origen:'robin'})).isError);
  const bytes=fs.readFileSync(docx.data.ruta);
  fs.appendFileSync(docx.data.ruta,'cambio');
  const modificada=await s.call('ficha_asunto',validar);
  check('validar verifica la huella de guardado',modificada.isError && /huella/.test(modificada.raw));
  fs.writeFileSync(docx.data.ruta,bytes);
  const validada=await s.call('ficha_asunto',validar);
  check('el abogado valida después la versión guardada',!validada.isError && validada.data.asunto.escritos.find(e=>e.titulo===titulo).estado==='validado');
  const subir = {accion:'actualizar',escritos:[...docx.data.asunto.escritos.filter(e=>e.titulo!==titulo),{titulo,version:2}]};
  r=await s.call('ficha_asunto',subir);
  check('la revisión exige las palabras del abogado',r.isError);
  const inicial = docx.data.asunto.metricas.correcciones_en_puertas;
  r=await s.call('ficha_asunto',{...subir,decision:'Quita el segundo hecho'});
  check('la revisión registra y cuenta la corrección del abogado',!r.isError && r.data.asunto.metricas.correcciones_en_puertas===inicial+1);
  r=await s.call('ficha_asunto',{...guardar,version:2});
  check('la revisión registrada se guarda como v2',!r.isError && r.data.ruta.endsWith('v2.docx') && r.data.asunto.escritos.find(e=>e.titulo===titulo).estado==='borrador');
  const propia=await s.call('ficha_asunto',{...guardar,version:3,origen:'robin',decision:'Corregí una errata'});
  check('la corrección propia no se atribuye al abogado',!propia.isError && propia.data.asunto.metricas.correcciones_en_puertas===inicial+1
    && propia.data.asunto.deducciones_de_robin_sin_confirmar.some(d=>d.decision==='Corregí una errata'));
  r=await s.call('ficha_asunto',{accion:'anotar_decision',origen:'robin',decision:'Deducción sobre la vía'});
  check('anotar una deducción la etiqueta como no confirmada',!r.isError && /sin confirmar/.test(r.data.deduccion_registrada.aviso));
  r=await s.call('ficha_asunto',{accion:'resolver_puerta',fase_siguiente:2,origen:'robin',decision:'Deducción sobre la vía'});
  check('una deducción no puede resolver la puerta',r.isError);
  check('los dos espejos muestran la deducción en su apartado',
    ['ficha.md','decisiones.md'].every(nombre=>fs.readFileSync(path.join(esp,nombre),'utf8').split('## Deducciones de Robin')[1]?.includes('Deducción sobre la vía')));
  const copia = {accion:'copiar_al_expediente',titulo,version:1,carpeta_destino:F('Ruiz - Cliente')};
  check('copiar exige confirmación expresa',(await s.call('ficha_asunto',copia)).isError);
  check('copiar rechaza una carpeta ajena',(await s.call('ficha_asunto',{...copia,carpeta_destino:F('Otro - Cliente'),decision:'Sí'})).isError);
  check('una revisión no hereda la validación de v1',(await s.call('ficha_asunto',{...copia,version:2,decision:'Sí'})).isError);
  fs.appendFileSync(docx.data.ruta,'cambio');
  check('copiar verifica la huella de la versión validada',(await s.call('ficha_asunto',{...copia,decision:'Sí'})).isError);
  fs.writeFileSync(docx.data.ruta,bytes);
  r=await s.call('ficha_asunto',{...copia,decision:'Sí, copia esa v1 en Ruiz - Cliente'});
  check('copia la versión confirmada y registra la decisión',!r.isError &&
    fs.readFileSync(r.data.ruta).equals(fs.readFileSync(docx.data.ruta)) && r.data.asunto.decisiones.at(-1).sha256===createHash('sha256').update(bytes).digest('hex'));
  check('copiar dos veces no sobrescribe',(await s.call('ficha_asunto',{...copia,decision:'Sí'})).isError);
  if (!r.isError) fs.unlinkSync(r.data.ruta);
  const restantes=r.data.asunto.escritos.filter(e=>e.titulo!==titulo);
  const retirada=await s.call('ficha_asunto',{accion:'actualizar',escritos:restantes});
  check('retirar el escrito revoca el permiso sin borrar el DOCX',
    !retirada.isError && fs.existsSync(docx.data.ruta) &&
    retirada.data.asunto.versiones_guardadas.filter(e=>e.titulo===titulo).every(e=>!e.validacion));
  const copiaRetirada=await s.call('ficha_asunto',{...copia,decision:'Sí'});
  check('no se copia un escrito retirado aunque se confirme',copiaRetirada.isError && /ya no está en la ficha/.test(copiaRetirada.raw));
  const reincorporada=await s.call('ficha_asunto',{accion:'actualizar',escritos:[...restantes,{titulo,version:3,estado:'borrador'}]});
  const copiaReincorporada=await s.call('ficha_asunto',{...copia,decision:'Sí'});
  check('reincorporar un borrador no recupera la autorización histórica de v1',
    !reincorporada.isError && copiaReincorporada.isError && /debe estar validada/.test(copiaReincorporada.raw));
  const decisionesAntesDeReinicio = reincorporada.data.asunto?.decisiones.length;

  // Un segundo asunto: solo uno activo.
  r=await s.call('ficha_asunto',{accion:'crear',nombre:'Otro — despido',carpetas_expediente:F('Otro - Cliente'),orden:'laboral'});
  const id2=r.data.asunto?.asunto_id;
  const puertaAntesDelCierre = puertaVista(r.data.asunto);
  const resolverCierre = {
    accion:'resolver_puerta', asunto_id:id2, fase_siguiente:2, decision:'Avanzar con el objetivo acordado',
  };
  r=await s.call('ficha_asunto',{accion:'listar'});
  check('solo un asunto activo a la vez',r.data.asuntos.filter(a=>a.activo).length===1&&r.data.activo===id2);
  const b2r=await s.call('buscar_documentos',{query:'contrato de obra',n_resultados:10});const b2=JSON.stringify(b2r.data);
  check('activar otro asunto deja fuera las carpetas del anterior',!b2r.isError&&b2.includes('SECRETO-OTRO')&&!b2.includes('SECRETO-RUIZ'));

  // Cerrar exige decisión y limpia la selección.
  r=await s.call('ficha_asunto',{accion:'cerrar',asunto_id:id2});
  check('cerrar sin decisión se rechaza',r.isError);
  r=await s.call('ficha_asunto',{accion:'cerrar',asunto_id:id2,decision:'Cerrado, acuerdo firmado'});
  check('cerrar con decisión',!r.isError&&r.data.asunto.estado==='cerrado');
  const b3=await s.call('buscar_documentos',{query:'despido'});
  check('y deja la sesión sin expediente activo',b3.isError&&/expediente/i.test(b3.raw));
  r=await s.call('ficha_asunto',{accion:'listar'});
  check('el cerrado no sale en la lista por defecto',!r.data.asuntos.some(a=>a.asunto_id===id2));

  const fichaCerrada = (await s.call('ficha_asunto',{accion:'leer',asunto_id:id2})).data.asunto;
  const puertaCerrada = puertaVista(fichaCerrada);
  check('cerrar renueva el identificador de la puerta', puertaCerrada.puerta_id!==puertaAntesDelCierre.puerta_id);
  for (const puerta of [puertaAntesDelCierre, puertaCerrada]) {
    const intento = await s.call('ficha_asunto',{...resolverCierre,...puerta});
    check('resolver_puerta rechaza el asunto cerrado aunque se indique su puerta actual',
      intento.isError && /está cerrado/.test(intento.raw));
  }
  const fichaTrasIntentos = (await s.call('ficha_asunto',{accion:'leer',asunto_id:id2})).data.asunto;
  check('los intentos tras cerrar no cambian la fase ni registran decisiones',
    fichaTrasIntentos.fase_director.numero===fichaCerrada.fase_director.numero &&
    fichaTrasIntentos.decisiones.length===fichaCerrada.decisiones.length);
  const reabierto = await s.call('ficha_asunto',{accion:'reabrir',asunto_id:id2,decision:'Reabrir para completar la revisión'});
  const puertaReabierta = puertaVista(reabierto.data.asunto);
  check('reabrir vuelve a renovar el identificador de la puerta',
    !reabierto.isError && puertaReabierta.puerta_id!==puertaCerrada.puerta_id);
  for (const puerta of [puertaAntesDelCierre, puertaCerrada]) {
    const intento = await s.call('ficha_asunto',{...resolverCierre,...puerta});
    check('reabrir no vuelve válida una puerta anterior', intento.isError && /ha cambiado/.test(intento.raw));
  }
  const avanceReabierto = await s.call('ficha_asunto',{...resolverCierre,...puertaReabierta});
  check('la puerta emitida tras reabrir permite avanzar', !avanceReabierto.isError &&
    avanceReabierto.data.asunto.fase_director.numero===2);
  await s.call('ficha_asunto',{accion:'cerrar',asunto_id:id2,decision:'Revisión terminada'});

  // Reiniciar Claude: no queda nada activo, pero la ficha sigue.
  await terminar(s.c);
  // Mientras tanto llega un documento nuevo a una carpeta del asunto y otro cambia.
  fs.writeFileSync(path.join(GRUPO,'Ruiz - Procedimiento','auto-admision.txt'),'Auto de admisión a trámite. SECRETO-RUIZ-AUTO-4004.');
  fs.writeFileSync(path.join(GRUPO,'Otro - Cliente','privado.txt'),'Secreto de otro cliente');
  await dormir(1100);
  fs.appendFileSync(path.join(GRUPO,'Ruiz - Cliente','escrito.txt'),' Adenda con nueva fecha de entrega.');
  s=arrancar();
  est=await listo(s,8);
  r=await s.call('ficha_asunto',{accion:'listar'});
  check('tras reiniciar no hay asunto activo («no se queda pegado»)',r.data.activo===null);
  check('pero el asunto sigue, el más reciente primero, con su fase y su puerta',r.data.asuntos[0]?.asunto_id===id&&r.data.asuntos[0].fase_director.numero===1);
  r=await s.call('ficha_asunto',{accion:'leer',asunto_id:id});
  check('las decisiones siguen todas (solo se añaden)',r.data.asunto.decisiones.length===decisionesAntesDeReinicio);
  r=await s.call('ficha_asunto',{accion:'activar',asunto_id:id});
  const cam=r.data.cambios_desde_ultima_sesion||[];
  const todo=JSON.stringify(cam);
  check('al volver cuenta lo NUEVO desde la última sesión',todo.includes('auto-admision.txt'),todo.slice(0,300));
  check('los cambios nunca incluyen la tercera carpeta', !todo.includes('privado.txt') && !todo.includes('Otro - Cliente'));
  check('y lo MODIFICADO',cam.some(x=>(x.modificados||[]).some(m=>m.includes('escrito.txt'))));
  check('y lo deja anotado en cambios_detectados',r.data.asunto.cambios_detectados.some(x=>/1 nuevos/.test(x.cambio)));
  r=await s.call('ficha_asunto',{accion:'activar',asunto_id:id});
  check('una segunda apertura ya no repite los mismos cambios',(r.data.cambios_desde_ultima_sesion||[]).length===0);

  // Una carpeta del asunto desaparece: activar no busca en «lo que quede».
  fs.renameSync(path.join(GRUPO,'Ruiz - Cliente'),path.join(GRUPO,'Ruiz - Cliente (archivado)'));
  let rr;
  for(let i=0;i<40;i++){rr=await s.call('ficha_asunto',{accion:'activar',asunto_id:id});if(rr.isError)break;await dormir(1000);}
  check('si una carpeta del asunto ya no existe, activar lo dice y no abre a medias',rr.isError&&/carpeta/i.test(rr.raw),rr.raw.slice(0,160));

  await terminar(s.c);
}

try{await main();}catch(e){console.log(' FALLO  excepción',e?.stack||e);results.push(false);}
borrar(base);
const okN=results.filter(Boolean).length;
console.log(`\n${okN}/${results.length} comprobaciones OK`);
process.exit(okN===results.length?0:1);
