# RobinSearch — servidor MCP local de expedientes

RobinSearch es el **Paso 2 del onboarding de Robin Lawyer**: un servidor MCP que corre en el
ordenador del abogado, indexa la carpeta de expedientes del despacho y la hace **buscable
semánticamente con los documentos y el índice en el propio equipo**: RobinLawyer.ai no los recibe,
y a Claude solo le llegan los fragmentos que consulta.

Resuelve el caso de los **expedientes masivos** (decenas de miles de páginas, muy por encima de
la ventana de contexto de Claude): en lugar de cargar todo el expediente, Claude pregunta en
lenguaje natural y recibe solo los fragmentos relevantes.

- **Runtime:** Node.js (incluido en Claude Desktop).
- **Embedding:** `multilingual-e5-small` en ONNX, 100 % local vía `@xenova/transformers`.
  Búsqueda asimétrica con prefijos `query:` / `passage:`. **El modelo viaja dentro del `.mcpb`**
  (carpeta `models/`, con manifiesto de integridad): no hay descarga en casa del abogado, y por
  tanto no hay "0 documentos indexados" porque una descarga se cortara. Se comprueba el tamaño
  de cada fichero del modelo al arrancar; si no cuadra, `estado_servidor` lo dice.
- **Índice vectorial:** `vectra` (local, sin proceso separado).
- **Formatos (v1.1):** un expediente real no son solo PDF/DOCX limpios. RobinSearch indexa,
  todo en local y con librerías 100 % JS/WASM (sin binarios nativos):
  - **Texto / histórico:** `.pdf` (texto y escaneado vía OCR), `.docx`, `.doc` (Word 97-2003), `.rtf`, `.odt`, `.txt`, `.md`, `.html`.
  - **Presentaciones:** `.pptx`, `.ppt`, `.odp`.
  - **Matrices financieras/concursales:** `.xlsx`, `.xls`, `.ods`, `.csv`, `.tsv`.
  - **Comunicaciones y evidencias:** `.eml`, `.msg` (Outlook, con adjuntos) y **volcados de WhatsApp** (`.txt`).
  - **Peritajes gráficos (OCR local):** `.jpg`, `.png`, `.tiff`, `.bmp`, `.gif`, `.heic` (fotos de iPhone).
  - **Contenedores judiciales:** `.zip`, `.rar`, `.7z` (expedientes de LexNet / Justizia.eus, se abren y se indexa su contenido).
- **OCR local:** PDFs escaneados e imágenes se reconocen en el ordenador con `mupdf` + `tesseract.js` (WASM); los `.heic` se convierten antes con `heic-convert`. Ninguna imagen sale del equipo, y **el modelo de idioma también viaja dentro del `.mcpb`** (`models/tesseract/`): cero descargas en la primera ejecución.
- **Multi-carpeta:** vigila **varias carpetas de expedientes independientes** a la vez; cada una es filtrable y citable por su nombre.
- **Da igual el nivel de carpeta que elijas (v1.3.3):** un expediente incluye **lo que cuelga
  de él**. Si eliges la carpeta madre, cada caso es un expediente; si eliges directamente la
  carpeta de un caso, sus subcarpetas siguen estando dentro de ese caso. Antes, elegir el nivel
  "de más adentro" partía el caso en varios expedientes y la búsqueda devolvía solo los
  documentos sueltos de su raíz **sin avisar de nada**. La comparación es por segmentos de
  ruta, así que dos casos hermanos con nombres parecidos («Pérez» y «Pérez - Divorcio») siguen
  totalmente aislados.
- **Carpeta madre, un caso por subcarpeta:** el abogado selecciona **una sola vez** la carpeta que contiene una subcarpeta por expediente. Cada subcarpeta de primer nivel es un caso, se indexa sola, y los casos nuevos aparecen sin reconfigurar nada. Ver [Un proyecto de Claude por expediente](docs/PROYECTO_POR_EXPEDIENTE.md).
- **Aislamiento por expediente (v1.3.0):** cada carpeta de caso es un cliente distinto. Las búsquedas se limitan **siempre** a un expediente — el activo de la sesión (`establecer_expediente_activo`) o el que se indique en el parámetro `expediente`. Si no hay ninguno, la herramienta **devuelve error en lugar de buscar en todo**: traer contexto del caso B en una consulta sobre el caso A no es ruido, es riesgo de conflicto de intereses y de secreto profesional.
- **Privacidad:** los documentos, el OCR y el índice se quedan en el ordenador del abogado y RobinLawyer.ai no los recibe nunca (RGPD / secreto profesional). Lo único que sale son los fragmentos que Claude pide en cada consulta, y van a la cuenta de Claude del propio abogado, con los términos de su plan.

---

## Instalación

### Claude Desktop (`.mcpb` — doble clic)

1. Descarga `robin-search.mcpb` desde `robinlawyer.ai/descargas`.
2. Doble clic → Claude Desktop abre el diálogo nativo.
3. Selecciona la **Carpeta de expedientes** (una o varias). **No hay que pegar ningún token.**
4. Confirma. El servidor arranca, indexa en segundo plano y queda añadido al arranque.
5. La **primera vez que busques**, Claude te da un **código**: lo introduces en
   **robinlawyer.ai/conectar** desde cualquier navegador (también el del móvil) y RobinSearch queda
   conectado a tu cuenta de RobinLawyer.ai. Hecho una vez, se mantiene solo: la licencia se comprueba
   en el ordenador y la sesión se renueva sin abrir RobinDesktop (ver docs/SESION_Y_LICENCIA.md).

> **Úsalo desde el CHAT de Claude Desktop.** RobinSearch es una extensión **local**: vive en el
> ordenador del abogado. En las **tareas de Cowork** no está disponible salvo que se vincule el
> equipo, porque esas sesiones corren fuera de él y Claude Desktop les fija su propio juego de
> servidores MCP. El conector remoto de Robin (jurisprudencia y normativa) sí funciona en las
> dos superficies; el `.mcpb`, no. Si Claude responde que «no puede acceder a esa carpeta de tu
> ordenador» o que «esta sesión no está vinculada a tu equipo», es esto: abre un chat normal.
>
> Y ojo con el planteamiento: RobinSearch **no le da a Claude acceso al disco** — ese es su
> diseño. Pedir «lee la carpeta C:\…» no funciona ni en el chat. Se pide **buscar en el
> expediente**, y el servidor local es quien lee los documentos.

### Claude Code / Cursor (npm)

```bash
npm install -g @robinlawyer/robin-search
```

Ver [docs/CLAUDE_CODE_SETUP.md](docs/CLAUDE_CODE_SETUP.md) y [docs/CURSOR_SETUP.md](docs/CURSOR_SETUP.md).

### IT — despliegue masivo (pre-indexado headless)

```bash
robin-search --silent --token="TOKEN" --folder="/ruta/a/Expedientes"
```

Indexa una vez y sale (código 0). Integrable en GPO / JAMF / Intune. Ver [docs/IT_DEPLOYMENT.md](docs/IT_DEPLOYMENT.md).

---

## Due diligence: barrido exhaustivo (v1.4.0)

`buscar_documentos` encuentra lo que se parece a la pregunta. Una due diligence vale por lo que
**no** se te ocurrió preguntar, y 40.000 páginas (~48 millones de tokens) no caben en ningún
contexto. Para eso está el **barrido**: se recorre el expediente ventana a ventana, cada una se
lee entera una sola vez y deja una **ficha de hechos con su página**, y la revisión final se
hace sobre las fichas — que ocupan ~1 % y sí caben. Cruzar hechos hace saltar una contradicción
entre dos documentos sin que nadie la haya sospechado.

El estado vive en disco, así que el barrido **se reanuda solo** aunque se cierre Claude; la
**cobertura se declara siempre**; los documentos que no se han podido leer se declaran como
zona ciega; y una ficha se invalida sola si su documento cambia.

Ver [Barrido exhaustivo](docs/BARRIDO_DUE_DILIGENCE.md).

## Herramientas MCP

| Herramienta                   | Qué hace                                                        | Anotación         |
| ----------------------------- | -------------------------------------------------------------- | ----------------- |
| `buscar_documentos`           | Búsqueda semántica en lenguaje natural sobre el expediente     | `readOnlyHint`    |
| `indexar_carpeta`             | Indexa/re-indexa la carpeta (incremental por defecto)          | `idempotentHint`  |
| `obtener_fragmento`           | Texto completo de un fragmento por `doc_id`+`chunk_id`         | `readOnlyHint`    |
| `obtener_documento`           | Texto íntegro de un documento (todos sus fragmentos en orden)  | `readOnlyHint`    |
| `indice_documento`            | Índice de un documento por su estructura y a qué secciones remite cada una | `readOnlyHint`    |
| `leer_seccion`                | Texto de una sección (Anexo II, cláusula quinta, hecho tercero…) y sus remisiones | `readOnlyHint`    |
| `listar_documentos_indexados` | Lista documentos indexados del expediente (incluye PDFs sin OCR) | `readOnlyHint`    |
| `establecer_expediente_activo` | Fija el expediente de la sesión, o varios a la vez (o lo limpia al cerrar el asunto) | —                 |
| `elegir_expediente`           | Abre la ventana de carpetas del sistema para elegir el expediente (o varios) con un clic | —                 |
| `ficha_asunto`                | Ficha de estado del asunto para el director de asunto: fase, puerta, decisiones, plazos, escritos. **Solo si la cuenta tiene el director** (ver abajo) | —                 |
| `estado_servidor`             | Estado, versión, actualización, expedientes detectados y activo, contadores | `readOnlyHint`    |
| `siguiente_por_revisar`       | Siguiente trozo del expediente que nadie ha leído, con su texto y el progreso | `readOnlyHint`    |
| `anotar`                      | Guarda la ficha de hechos de la ventana revisada                | —                 |
| `obtener_anotaciones`         | Fichas del barrido para la síntesis, con vista cruzada por campo | `readOnlyHint`    |
| `cambios_expediente`          | Qué ha cambiado en el expediente desde la última revisión (data room vivo) | `readOnlyHint`    |
| `buscar_correos`              | Busca en el buzón del abogado por remitente, asunto, texto, fechas | `readOnlyHint`    |
| `leer_correo`                 | Un correo entero en texto plano, con sus adjuntos listados      | `readOnlyHint`    |
| `guardar_borrador`            | Deja la respuesta redactada en Borradores, dentro del hilo      | —                 |
| `enviar_correo`               | Envía por SMTP y deja copia en Enviados (**desactivado de fábrica**) | `destructiveHint` |

### El director de asunto: la ficha de cada asunto (1.14.0)

**Solo para las cuentas que tienen el director de asunto.** El director es una skill de
RobinLawyer.ai que, mientras está en piloto, solo ven los probadores. `ficha_asunto` no se ofrece
por su cuenta: el certificado de licencia firmado que RobinLawyer.ai entrega a RobinSearch lleva
`"director": true` cuando la cuenta tiene el director, y solo entonces la herramienta aparece en la
lista y se puede llamar (`server/director.js`). Sin ese dato —certificado de un servidor anterior,
o ninguno todavía— queda apagada. Cuando el director salga del piloto, se enciende sola al
renovarse el certificado (al conectar y cada 24 h), sin otra versión de RobinSearch, y Claude
recibe el aviso de que la lista de herramientas ha cambiado.

«Hola Robin» ya no solo arranca una conversación: retoma el asunto donde se quedó (despacho
agéntico, fase 1; documento de Juan del 12-oct-2026). `ficha_asunto` guarda la ficha de estado de
cada asunto **en el ordenador del abogado**, también cuando trabaja en la pestaña Chat de Claude,
donde Claude no tiene disco propio:

- **Un asunto = una o varias carpetas.** La documentación de un asunto suele vivir repartida (la
  carpeta del cliente, la del procedimiento, la del data room). Un asunto las reúne, y solo hay uno
  activo a la vez: `activar` fija como selección exactamente sus carpetas, con el aislamiento de
  siempre frente a los demás clientes.
- **Al volver, qué ha cambiado.** `activar` compara las carpetas del asunto con como estaban en la
  sesión anterior y devuelve los documentos nuevos, modificados y retirados; quedan además anotados
  en la ficha.
- **La fase solo avanza con la decisión del abogado.** `resolver_puerta` es la única forma de
  cambiar de fase (0 Entrada … 8 Cambios). Exige la decisión con las palabras del abogado y los
  valores de `fase_origen` y `puerta_id` de la ficha que vio al decidir. La decisión queda registrada
  con fecha, fase y puerta. Las decisiones solo se añaden: no se pueden reescribir ni borrar. Un
  escrito no pasa a «validado» ni a «enviado» sin decisión, y un plazo sin `calculo_plazos` no se
  marca como firme. Las inferencias de Robin se anotan como deducciones pendientes de confirmar.
  Subir de versión exige registrar las correcciones solicitadas y actualiza el contador de la
  ficha. Las correcciones propias de Robin se pueden registrar con `origen: "robin"`.
- **Versiones en disco.** `guardar_escrito` guarda cada borrador en DOCX en la carpeta del asunto,
  normalmente en `Documents/RobinLawyer/Asuntos`. Si esa ubicación está vigilada, usa otra fuera
  del índice. `copiar_al_expediente` copia la versión indicada a la carpeta del cliente solo con
  la confirmación expresa del abogado para esa copia. Retirar el escrito de la ficha revoca la
  validación para copiar sus versiones guardadas.
- **Legible sin Claude.** Además de `asuntos.json`, cada asunto tiene `asuntos/<id>/ficha.md` y
  `decisiones.md` en el directorio de datos de RobinSearch. La ficha no copia el contenido de los
  documentos: apunta a carpetas y guarda lo que el abogado decide.
- **Nada se queda pegado.** Como el expediente activo, el asunto activo no sobrevive a cerrar Claude:
  el siguiente «Hola Robin» propone los asuntos recientes, el último primero.

### Elegir carpetas de trabajo con un clic

`elegir_expediente` abre en el ordenador del abogado la ventana de carpetas del sistema (Finder en
Mac, Explorador en Windows, zenity o kdialog en Linux) ya situada en su carpeta de expedientes: lo
que elige queda como expediente activo, sin escribir ni pegar rutas. Es lo que hace «Hola Robin» en
una conversación nueva cuando la entrevista inicial ya está hecha (propuesta de Juan, 1-oct-2026).
Se puede elegir la carpeta de un expediente o cualquiera de sus subcarpetas, incluso si está
vacía. La búsqueda y la lectura se ciñen a las carpetas exactas que se eligieron y a lo que
cuelga de ellas. El selector rechaza las raíces vigiladas y los niveles por encima del expediente.
Si el abogado tarda en elegir, la siguiente llamada recoge la elección. Si pide ver el catálogo
completo, se puede consultar con `estado_servidor(listar_expedientes=true)`.

**Varias carpetas separadas en el mismo trabajo:** `establecer_expediente_activo` admite una lista
(y `anadir`), y `elegir_expediente(varias=true)` deja marcar varias (en Windows y KDialog, de una en una con `anadir` y `seleccion_base`). Las
búsquedas y lecturas cubren todas a la vez y cada resultado dice de cuál viene; lo que escribe o
lleva la cuenta de UN expediente (anotar, barrido, archivar correo, cambios) pide que se diga en
cuál.

**Conversaciones paralelas:** Claude Desktop arranca un solo RobinSearch para todas sus
conversaciones, así que el expediente activo es común a todas. Al fijarlo, la respuesta pide a
Claude que en el resto de la conversación pase `expediente` en cada llamada. Si se han fijado
varias selecciones recientemente, el servidor pide que cada llamada identifique su selección.
Con subcarpetas activas, el parámetro explícito solo permite acotar la selección activa o una
selección reciente que no se solape con ella.

### Buscar por estructura (1.11.0)

`indice_documento` y `leer_seccion` siguen las remisiones internas de un documento («según el
Anexo II», «en los términos de la cláusula quinta», «como se expone en el hecho tercero»), que la
búsqueda por parecido se salta porque el fragmento que remite no se parece al que tiene la
respuesta. El índice se calcula al vuelo, en el ordenador del abogado y sin ningún modelo: se vuelve
a leer el fichero con sus saltos de línea (los rótulos solo se ven con ellos) y se comprueba que da
exactamente los fragmentos indexados. Si no puede (escaneado, fichero cambiado), se construye con
el texto indexado y se marca como aproximado. Cuando el propio documento remite a una sección cuyo
título no casa con lo que dice («la Comisión de Seguimiento de la cláusula sexta», que está en la
séptima), la remisión se sigue al pie de la letra y se avisa.

`ROBIN_SECCIONES_EN_BUSQUEDA=1` hace que `buscar_documentos` devuelva además, con cada fragmento,
su sección y a qué otras remite. **Apagado por defecto**: apagado, la respuesta es la de siempre.

### El correo del despacho (1.7.0)

Las cuatro últimas son opcionales: solo hacen algo si el abogado conecta su buzón en la app de
escritorio. **La contraseña se guarda en el llavero de su sistema operativo y no la recibe ninguna
herramienta MCP** — si la recibiera, acabaría en el contexto del modelo. Ni la contraseña ni el
contenido de los correos pasan por servidores de RobinLawyer: IMAP y SMTP van directos de su
ordenador a su proveedor. Lo normal es que Robin **redacte** y el abogado envíe; el envío viene
desactivado de fábrica. Todo el detalle, incluidos Gmail y Microsoft 365, en
[docs/CORREO.md](docs/CORREO.md).

---

## Ejemplos de uso

### Ejemplo 1 — Contradicciones en un expediente masivo

> **Prompt del abogado:** «¿Hay contradicciones entre la declaración de María García (carpeta
> `03_Testigos`) y el contrato de obra de `02_Documentos`?»

Claude llama a `buscar_documentos` con `expediente` para cada caso y compara los
fragmentos. **Respuesta esperada:** un análisis fundamentado en el texto real de ambos
documentos, con cita de fichero y página, sin haber cargado los 40.000 folios al contexto.

### Ejemplo 2 — Localizar una cláusula concreta

> **Prompt del abogado:** «Busca en el expediente la cláusula de penalización por retraso y
> dime en qué documento y página está.»

`buscar_documentos({ query: "cláusula de penalización por retraso" })` devuelve los fragmentos
ordenados por similitud. **Respuesta esperada:** el pasaje literal de la cláusula, con
`fichero`, `pagina` y `score`, listo para citar.

### Ejemplo 3 — Comprobar el estado del índice y los escaneados

> **Prompt del abogado:** «¿Está todo indexado? ¿Hay documentos que no se hayan podido leer?»

`estado_servidor()` devuelve documentos y fragmentos indexados, tamaño del índice y la lista
`ficheros_sin_ocr`. **Respuesta esperada:** «1.247 documentos indexados (18.930 fragmentos),
incluidos los escaneados que se han pasado por OCR local. `ficheros_sin_ocr` está vacío.» (Solo
aparecen aquí los PDFs cuyo OCR ha fallado o si el OCR está desactivado.)

---

## Si algo no aparece en las búsquedas

Todo lo necesario para diagnosticar sale de `estado_servidor`, sin abrir ningún log:

- **`motor_embedding`** — si el modelo no cargó, no se indexa **ni** se busca: fallan *todos*
  los ficheros. Es lo primero que hay que mirar; antes no se veía en ningún sitio.
- **`ultimo_indexado`** — resumen de la última pasada, con **`errores_por_causa`**: las causas
  agrupadas, con su recuento y un fichero de ejemplo. Que 680 ficheros fallen por el mismo
  motivo no es un problema de los documentos, y ahora se lee de un vistazo.
- **`estado`** — un indexado con errores deja el servidor en `error`, no en `activo`. Un
  `activo` con 0 documentos era indistinguible de una carpeta vacía.
- **`carpetas_vigiladas[].accesible`** — carpeta ilegible ≠ carpeta vacía.

Para acotar, `indexar_carpeta` acepta `expediente` (un caso) o `path` (una subcarpeta dentro
de las carpetas configuradas).

## Expedientes en una unidad de red

Un despacho mediano no suele tener los expedientes en el portátil, sino en el servidor: una
unidad mapeada (`Z:\`), una ruta UNC (`\\servidor\Expedientes`) o un montaje SMB en Mac.
RobinSearch lo detecta solo y cambia de estrategia, porque sobre SMB el sistema operativo **no
notifica de forma fiable** lo que un compañero deja en el expediente desde otro equipo:

- Se re-escanea el expediente **al fijarlo como activo** — justo cuando vas a trabajar en él.
- Y **periódicamente** (5 min por defecto). Ambos son incrementales: solo se re-indexa lo que
  cambió, y lo que se retiró del expediente sale también del índice.
- Si la unidad se cae, se dice explícitamente (con el motivo) en `indexar_carpeta`,
  `establecer_expediente_activo` y `estado_servidor`, en vez de contestar «0 documentos». Y no
  se vacía el índice de lo que no se ha podido leer.

La carpeta de red se selecciona como cualquier otra, en la configuración de la extensión
(Claude Desktop → Configuración → Extensiones → RobinSearch). **No** se puede dar de alta desde
el chat: `indexar_carpeta` solo actúa dentro de las carpetas que el abogado consintió.

| Variable | Por defecto | Para qué |
| --- | --- | --- |
| `ROBIN_RESCAN_MS` | `300000` (5 min) | Cada cuánto se re-escanean las carpetas de red. `0` lo desactiva (quedan el refresco al abrir el expediente y el indexado a mano). |
| `ROBIN_RESCAN_ON_OPEN` | `true` | Refrescar el expediente contra el disco al fijarlo como activo. |
| `ROBIN_NETWORK_PATHS` | — | Rutas (separadas por `;`) que deben tratarse como red aunque la detección automática no lo vea. Escotilla para un equipo concreto. |

## Privacy Policy (Política de privacidad)

**Política de privacidad completa: https://robinlawyer.ai/privacidad**

RobinSearch está diseñado para que **el contenido de tus documentos no llegue nunca a Robin
Lawyer ni a ningún servidor de RobinSearch**, en cumplimiento del RGPD (Reglamento (UE) 2016/679),
la LOPDGDD (LO 3/2018) y el secreto profesional del abogado (art. 542.3 LOPJ). Los documentos, el
OCR y el índice se quedan en tu ordenador. Lo único que sale de él son los **fragmentos que Claude
pide en cada consulta**, que van a tu cuenta de Claude (Anthropic) con los términos de tu plan: si
trabajas con datos de clientes, conviene un plan de empresa de Claude y desactivar el uso de tus
conversaciones para entrenar.

- **Qué se procesa en local (y nunca se envía a RobinLawyer.ai ni a ningún servidor de RobinSearch):** el texto de tus documentos, el
  OCR de los escaneados, los embeddings y el índice vectorial. Todo ello se calcula y se almacena
  en el disco de tu equipo (`~/Library/Application Support/RobinLawyer/robin-search` en macOS; la
  carpeta equivalente `%APPDATA%` en Windows). El modelo de embedding corre 100 % en local, **sin
  telemetría**.
- **Únicas llamadas de red que hace el servidor:** (1) el **login OAuth 2.1 + PKCE** con Robin
  Lawyer, que solo transmite las credenciales de autenticación y el token (ningún documento),
  (2) una **comprobación de versión** al arrancar (solo consulta el número de versión publicado), y
  (3) desde la 1.4.5, un **aviso técnico cuando RobinSearch falla** (se cae, no puede abrir su
  índice, no carga el modelo o un fichero no se deja leer), para que el soporte de Robin Lawyer se
  entere sin que tengas que mandar nada. El aviso lleva **solo datos técnicos**: versión, sistema
  operativo, memoria, en qué paso falló, el error, la extensión y el tamaño del fichero implicado y
  el final de los registros del programa. **Nunca** lleva contenido, nombres de fichero, rutas ni
  nombres de carpetas o expedientes: el registro se envía por lista blanca de campos y se limpia de
  rutas y nombres antes de salir (y el servidor lo vuelve a limpiar al recibirlo). Se desactiva con
  `ROBIN_DIAGNOSTICO_URL=off`. Ninguna de las tres envía contenido documental.
- **Correo del abogado (opcional, 1.7.0):** si conecta su buzón, la contraseña se guarda en el
  llavero del sistema operativo de su equipo (Llavero de macOS, DPAPI en Windows, GNOME Keyring o
  KWallet en Linux) y las conexiones IMAP y SMTP van **directas de su ordenador a su proveedor de
  correo**. Ni la contraseña ni los remitentes, destinatarios, asuntos, cuerpos o adjuntos pasan
  por servidores de Robin Lawyer, y **no hay tratamiento por nuestra parte de esa correspondencia**
  (tampoco, por tanto, un encargo de tratamiento nuevo por esta función). El aviso técnico tapa
  además la dirección y el servidor de correo antes de salir.
- **Datos que trata Robin Lawyer como responsable del tratamiento:** únicamente los de tu cuenta
  (identidad y estado de suscripción) a efectos de autenticación. Responsable: **Stay Hungry and
  Foolish, S.L.** Ejercicio de derechos: **privacidad@robinlawyer.ai**.
- **Conservación y borrado:** el índice y los documentos son tuyos y viven en tu disco; desinstalar
  la extensión o borrar el directorio de datos elimina el índice local por completo.

Detalle técnico del modelo de privacidad en
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#privacidad--rgpd).

## Desarrollo

```bash
npm install
ROBIN_FOLDER=/ruta/a/Expedientes npm start   # arranca el servidor MCP (stdio)
npm run check                                 # syntax-check de todos los .js
npm test                                      # aislamiento por expediente + carpetas de red
npm run pack:mcpb                             # empaqueta dist/robin-search.mcpb
```
