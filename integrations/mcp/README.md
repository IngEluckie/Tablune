# Tablune Sheets MCP — consultas y edición local

Conector MCP de solo lectura para proyectos **guardados** `.tablune` (formatos
1–10) por defecto, con edición opcional de proyectos **abiertos** desde la versión
0.2. Funciona como proceso local por `stdio`, usando el SDK oficial de MCP
2.3.0. No requiere abrir Tablune ni contratar alojamiento o una API de IA.

## Qué permite

| Herramienta | Uso |
| --- | --- |
| `server_info` | Ver carpetas permitidas, alcance y límites. |
| `list_projects` | Encontrar proyectos y su versión guardada. |
| `inspect_project` | Obtener los identificadores de tablas/documentos, carpetas, dimensiones y estado de fórmulas. |
| `read_table` | Leer rangos como `A1:F30`, con fuentes, resultados guardados y celdas combinadas. |
| `read_document` | Leer Markdown, scripts, Functions, lienzos y cuadernos Jupyter, por partes. |
| `search_project` | Buscar texto en tablas, resultados guardados, Markdown y scripts, con celdas o líneas de referencia. |
| `profile_table` | Contar vacíos, valores y errores; obtener frecuencias, sumas, mínimos, máximos y promedios. |

Las siete herramientas anteriores no modifican proyectos, no ejecutan Python,
no recalculan fórmulas y no hacen solicitudes de red. El cliente de IA recibe los resultados
solicitados y los procesa según su propia configuración; «local» describe dónde
se ejecuta el conector, no que el modelo funcione sin internet.

## Instalación

Requiere Python **3.10 o posterior**. El Python 3.9 incluido en algunas versiones
de macOS no es suficiente. Desde la raíz de este paquete:

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements-lock.txt
.venv/bin/python -m pip install --no-deps .
```

En Windows, los ejecutables están en `.venv\Scripts\`. Para desarrollo, sustituir
la última instalación por `pip install --no-deps -e .`.

Registrar en Codex usando rutas absolutas:

```sh
codex mcp add tablune -- "/ruta/Tablune/integrations/mcp/.venv/bin/python" \
  -m tablune_mcp --root "/ruta/a/mis/proyectos"
```

`--root` acepta una carpeta o un archivo `.tablune` individual; se puede repetir.
Sin raíces explícitas el servidor no arranca. Los proyectos fuera de esas raíces,
incluidos enlaces simbólicos que escapen de ellas, son rechazados. El listado no
recorre carpetas ocultas, `node_modules`, `target` o directorios enlazados.

Después de registrar el servidor, iniciar un chat que cargue la configuración
actualizada. Si el cliente conserva la lista anterior de herramientas, reiniciarlo.
Se puede verificar el registro con `codex mcp get tablune`.

Ejemplo equivalente de configuración (reemplazar las rutas):

```toml
[mcp_servers.tablune]
command = "/ruta/Tablune/integrations/mcp/.venv/bin/python"
args = ["-m", "tablune_mcp", "--root", "/ruta/a/mis/proyectos"]
```

## Uso con tus proyectos

Peticiones posibles:

- «Usa Tablune para revisar mis proyectos y resumir los pendientes».
- «Busca las menciones a entregas y dime en qué tabla o nota aparecen».
- «Analiza los importes de esta tabla y señala datos faltantes o errores».

El flujo habitual es `list_projects` → `inspect_project` → lectura/búsqueda/análisis.
Los identificadores se toman de la inspección; no se adivinan a partir del nombre.
Los resultados contienen ruta, nombre del proyecto, fecha del archivo y una huella
SHA-256 `snapshot`. En consultas relacionadas, enviar esa huella como
`expected_snapshot`: si el archivo cambió, el servidor pide volver a inspeccionarlo.

**Guardar antes de consultar.** No se leen ediciones todavía abiertas en el editor,
archivos de recuperación ni resultados de procesos en curso. Una lectura mantiene
abierto el mismo archivo mientras dura la operación; el reemplazo atómico que hace
Tablune al guardar no mezcla contenidos de dos versiones. Cada llamada siguiente
vuelve a abrir el archivo: no hay una caché de proyectos que se quede obsoleta.

Las coordenadas son A1 y siguen el orden original de los datos guardados, sin aplicar
el filtro u orden visual de la aplicación. La lectura incluye la fila 1. El perfil
omite esa fila por defecto únicamente cuando la tabla tiene `headerEnabled=true`;
`start_row` y `end_row` permiten elegir un intervalo inclusivo.

## Resultados de fórmulas y estadísticas

Una celda devuelve `raw`, `display`, su tipo y estado. Las fórmulas conservan la
expresión original y su valor guardado. `pending`, `unavailable` y `error` indican
resultados que **no deben usarse como cifras actuales**; el perfil los cuenta por
separado y los excluye de las operaciones numéricas. Incluso un resultado `ready`
es un resultado guardado: esta conexión no comprueba cambios en fuentes externas.

Las sumas decimales preservan precisión y los números se devuelven como texto; el
promedio usa 28 cifras significativas. No se interpretan automáticamente monedas,
separadores locales o fechas. Los identificadores con ceros iniciales y las celdas
de tipo texto permanecen como texto. Los números de más de 256 caracteres o cuyo
exponente excede ±1000 quedan fuera de los agregados (`numericOutsideLimits`).

Las frecuencias almacenan hasta 10,000 valores distintos de hasta 2,000 caracteres.
Si se excede ese límite, `frequenciesComplete=false` indica que los valores más
frecuentes son parciales. Los conteos y sumas de la selección siguen cubriendo todas
sus filas. La búsqueda es literal y no distingue mayúsculas; no busca dentro de
imágenes, lienzos o Functions. Estos dos últimos se pueden consultar con
`read_document`. Las imágenes no tienen OCR en esta versión.

## Límites de esta versión

- ZIP: 128 MiB comprimidos o descomprimidos en total, 64 MiB por entrada,
  4 MiB de manifiesto y 20,000 entradas. No se extraen archivos.
- Tablas: 2,000,000 celdas almacenadas; perfil de hasta 2,000,000 posiciones por consulta.
- Lectura: hasta 200 filas, 50 columnas y 2,000 celdas por llamada.
- Documentos: hasta 20,000 caracteres por llamada, siguiendo `nextOffset`.
- Salida: hasta 180,000 bytes de datos JSON; si se excede, se pide una selección
  menor en lugar de ocultar celdas. Fragmentos de búsqueda y frecuencias sí declaran
  sus límites de forma explícita.
- Descubrimiento: hasta 50,000 directorios/archivos examinados; elegir raíces más
  pequeñas si se alcanza ese límite. Los archivos dañados se muestran con un error.

Tablune puede abrir proyectos mayores que estos límites. El conector no modifica
ni convierte formatos; rechaza versiones nuevas hasta que su lector se actualice.

## Validación

```sh
.venv/bin/python -m unittest discover -s tests -v
```

Las pruebas generan archivos temporales: formatos 1–10, consultas, cálculos
pendientes, precisión decimal, paginación, archivos dañados, límites, rutas,
versiones concurrentes y ausencia de escrituras o ejecución. También arrancan un
proceso MCP real y usan el cliente oficial en modos actual y heredado.

El lector y el servicio son independientes del transporte. La edición se conecta
a las sesiones de la aplicación, coordina borradores y revisiones, y
usa sus operaciones de edición/guardado. No añadir escritura directa de ZIP a
este lector: eso podría sobrescribir cambios abiertos en Tablune.

## Edición de proyectos abiertos (0.2)

Requiere una compilación de Tablune que incluya el puente local. Activar las
herramientas adicionales al registrar el conector:

```sh
codex mcp add tablune -- "/ruta/Tablune/integrations/mcp/.venv/bin/python" \
  -m tablune_mcp --root "/ruta/a/mis/proyectos" --enable-edit
```

Reiniciar el conector o abrir un chat que cargue el catálogo actualizado. Sin
`--enable-edit`, sigue ofreciendo exclusivamente las siete consultas originales.
No cambia los permisos generales de Codex ni habilita edición fuera de `--root`.

| Herramienta | Uso |
| --- | --- |
| `list_open_projects` | Enumerar proyectos abiertos con ruta guardada dentro de las raíces permitidas. |
| `read_open_table` | Leer celdas actuales, incluidos borradores del editor, y obtener `source.version`. |
| `read_open_note` | Leer una nota Markdown abierta por partes, con su versión. |
| `edit_open_cells` | Aplicar hasta 2,000 valores en una transacción de tabla y guardar el proyecto. |
| `update_open_note` | Reemplazar una nota existente, actualizar el editor y guardar el proyecto. |

Flujo: **enumerar → leer en vivo → editar con esa versión → comprobar resultado**.
Los identificadores vienen del listado; las coordenadas siguen el orden original
A1, incluso cuando la tabla está filtrada u ordenada en pantalla. Cada celda lleva
`address` y `value` (texto); por ejemplo `{"address":"A2","value":"001"}`.
Las versiones de las consultas guardadas (`snapshot`) no sirven para editar.
`source.version` incluye la instancia y sesión abiertas, el contenido del proyecto
y una huella del archivo. Si cambian los borradores, se reabre el proyecto, se
reinicia la aplicación o cambia el archivo antes de editar, se rechaza la petición.
Se debe volver a leer y preparar una operación nueva; nunca forzar la versión.

Cada edición necesita un `request_id` único de 16–80 letras, números o guiones
(un UUID sirve). Ante una interrupción o `status="pending"`, reenviar **exactamente
la misma operación con el mismo ID** recupera el resultado sin repetirla. No usar
un ID nuevo para reintentar un resultado incierto. Se conservan 512 peticiones de
escritura por instancia, con hasta 32 MiB de peticiones retenidas; alcanzado un límite se pide reiniciar Tablune en vez de
olvidar resultados que todavía podrían reintentarse. Una petición que caduca antes
de comenzar se cancela y no puede ejecutarse tarde.

Las escrituras devuelven `applied`, `saved`, `uiUpdated` y, si corresponde,
`saveError` o `uiError`. **`applied=true, saved=false` significa que el cambio está
en memoria**: permanece visible y puede guardarse desde Tablune; repetir el mismo
ID devuelve ese resultado y no vuelve a aplicar ni guardar. El guardado usa las
operaciones normales de la aplicación e incluye otros cambios pendientes del
proyecto. La interfaz coordina borradores, pausa el autoguardado durante la operación
y espera a que terminen guardados anteriores. Las tablas conservan Deshacer; las
notas montadas incorporan el cambio a su historial de editor, que no es persistente.

Esta primera versión edita valores y notas existentes. No crea o borra elementos,
no modifica estilos, no escribe expresiones que empiecen por `=` y no ejecuta
scripts. Los resultados de fórmulas dependientes quedan pendientes hasta recalcular
desde Tablune; `pending` y `error` deben consultarse antes de usar resultados.
Un texto que deba empezar literalmente por `=` puede escribirse con el escape de
texto de Tablune (`'=...`).

Límites adicionales: nota de hasta 1 MiB UTF-8 por edición, valor de hasta 64 KiB,
filas hasta 100,000 y columnas hasta 1,000, y área resultante de tabla de hasta
2 millones de celdas. No se admiten direcciones duplicadas en una misma edición.
Leer una nota completa antes de reemplazarla; al paginar, verificar que todas las
páginas conservan la misma versión.

El puente usa TCP exclusivamente en `127.0.0.1`, puerto aleatorio, mensajes JSON
con longitud limitada a 2 MiB y una credencial aleatoria por arranque. El archivo
`mcp-bridge.json` se escribe en la carpeta local de datos de Tablune (en macOS,
`~/Library/Application Support/com.tablune.sheets/`), con permisos 0600 en Unix.
El cliente no acepta hosts externos, no usa proxies y valida las raíces antes
de enviar rutas. `--bridge-file` permite un descriptor alternativo para pruebas.
Con varias instancias de Tablune, el descriptor identifica la última iniciada;
una versión de otra instancia no autoriza editarla.

El bloqueo de guardado coordina una instancia de Tablune. No es un protocolo de
colaboración entre varias aplicaciones ni una transacción con un sincronizador
externo: la huella detecta reemplazos anteriores a la comprobación, pero otro
proceso no debe escribir el mismo archivo durante el guardado.

Referencias: [MCP en Codex](https://learn.chatgpt.com/docs/extend/mcp),
[SDK oficial de Python](https://py.sdk.modelcontextprotocol.io/).
