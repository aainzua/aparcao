# Aparcao — API discovery y diseño comparativo del SDK

**Fecha de revisión:** 2026-12-06  
**Estado:** investigación inicial, no contrato de integración homologado  
**Ubicación sugerida:** `research/API-DISCOVERY.md`  
**Ámbito:** estacionamiento regulado en vía pública (Madrid, Zaragoza y Barcelona).

## 0. Resumen ejecutivo

El objetivo de esta investigación es deducir un modelo común para Aparcao a partir de sistemas existentes, no construir una API hipotética y obligar a los operadores a adaptarse a ella.

- Madrid proporciona la referencia transaccional más detallada de las tres ciudades: requisitos de integración, autorización, inserción, desaparcado, tarifas y homologación.
- Zaragoza es la primera ciudad del producto y aporta una interfaz geográfica OGC, además de un marco municipal para aplicaciones autorizadas.
- Barcelona permite contrastar el prepago con el modelo Start & Stop y dispone de catálogos separados de tramos, horarios y tarifas.
- APDS proporciona vocabulario y esquemas de referencia internacionales.
- El SDK residirá en la aplicación móvil (React Native / TypeScript, propuesta actual). ASP.NET Core 10 será un servicio auxiliar y un ejecutor seguro cuando un operador requiera servidor.
- No se ha localizado una especificación OpenAPI transaccional pública de ninguno de los tres sistemas. Las operaciones funcionales no deben interpretarse como rutas HTTP confirmadas.

### Niveles de evidencia

| Código | Significado |
|---|---|
| `D` | Documentado en una fuente oficial consultada |
| `F` | Funcionalidad documentada para usuarios; contrato de API desconocido |
| `H` | Referencia histórica, no necesariamente vigente |
| `P` | Propuesta de Aparcao o hipótesis pendiente de validar |
| `?` | No confirmado |
| `V` | Verificado mediante una petición de prueba y respuesta registrada |

En esta revisión se consultaron catálogos, documentación y normativa pública. No se realizaron transacciones, pruebas de autenticación ni validaciones de respuestas de negocio. No se asigna `V` a ninguna operación transaccional. El hecho de que una ruta esté publicada no garantiza su disponibilidad, estabilidad o licencia comercial.

## 1. Madrid — SER / CIM

### 1.1. Dos sistemas independientes

| Sistema | Finalidad | Acceso |
|---|---|---|
| Geoportal ArcGIS | Geometrías, bandas de estacionamiento, barrios, parquímetros y restricciones territoriales | Consultas públicas |
| Plataforma integral CIM/SER | Validación e inserción de operaciones, autorización de estacionamiento y otras transacciones | Empresas habilitadas; OAuth 2.0 |

No se debe confundir un identificador de registro geográfico con un identificador de zona física o tarifa aceptado por la plataforma transaccional.

### 1.2. Inventario REST geográfico

Base URL publicada [M1]:

```text
https://sigma.madrid.es/hosted/rest/services/GEOPORTAL/SERVICIO_DE_ESTACIONAMIENTO_REGULADO/MapServer
```

Operaciones publicadas en el directorio de servicios. Se propone GET para las consultas de lectura; revisar la documentación específica de cada operación antes de generar clientes.

| Ruta relativa | Finalidad | Evidencia |
|---|---|---|
| `/` | Metadatos de servicio | D |
| `/layers` | Capas y tablas | D |
| `/legend` | Leyenda | D |
| `/3` | Metadatos de barrios SER | D |
| `/3/query` | Consultar barrios SER | D |
| `/4` | Metadatos de bandas de aparcamiento | D |
| `/4/query` | Consultar bandas | D |
| `/5` | Metadatos de parquímetros | D |
| `/5/query` | Consultar parquímetros | D |
| `/14` | Metadatos del límite SER | D |
| `/14/query` | Consultar límite general | D |
| `/60`, `/61`, `/62` | Plaza Elíptica, Distrito Centro, Madrid ZBE | D |
| `/60/query`, `/61/query`, `/62/query` | Consulta geográfica de dichas capas; comprobar capacidades individuales | P |
| `/export` | Exportar mapa | D |
| `/identify` | Identificar elementos geográficos | D |
| `/find` | Búsqueda cartográfica | D |
| `/queryLegends` | Consultar leyendas | D |
| `/queryDomains` | Dominios de atributos | D |
| `/returnUpdates` | Información de actualización del servicio | D |

Las capas 0, 6 y 10 agrupan elementos según la escala; 9 y 13 representan barrios a otras escalas, y 55–59 y 12 incluyen otras representaciones de restricciones. No duplicar entidades de dominio por cada escala de visualización.

#### Consulta de ejemplo (solo lectura, no ejecutada en esta revisión)

```bash
BASE='https://sigma.madrid.es/hosted/rest/services/GEOPORTAL/SERVICIO_DE_ESTACIONAMIENTO_REGULADO/MapServer'
curl --get "$BASE/4/query" \
  --data-urlencode 'where=1=1' \
  --data-urlencode 'outFields=OBJECTID,Color,Bateria_Linea,Res_NumPlazas' \
  --data-urlencode 'outSR=4326' \
  --data-urlencode 'returnGeometry=true' \
  --data-urlencode 'returnZ=false' \
  --data-urlencode 'orderByFields=OBJECTID ASC' \
  --data-urlencode 'resultRecordCount=10' \
  --data-urlencode 'f=geojson'
```

Parámetros a estudiar para el cliente ArcGIS: `where`, `geometry`, `geometryType`, `inSR`, `outSR`, `spatialRel`, `outFields`, `returnGeometry`, `returnZ`, `resultOffset`, `resultRecordCount`, `orderByFields`, `returnIdsOnly`, `f`.

El servicio anuncia un límite de 2.000 registros por respuesta, CRS EPSG:25830 y formatos JSON, GeoJSON y PBF [M1]. Implementar paginación estable y comprobar la completitud de cada consulta; no interpretar una respuesta truncada como ausencia de plazas.

#### DTO cartográfico de la capa 4

| Campo fuente [M2] | Tipo publicado | Normalización propuesta |
|---|---|---|
| `OBJECTID` | OID | `sourceId: string` (no ID de negocio permanente) |
| `Color` | string | `regulationType`, conservar valor original |
| `Bateria_Linea` | string | `layout` |
| `Res_NumPlazas` | integer | `capacity` |
| `Shape` | geometry | GeoJSON WGS84 en el SDK |

Un tramo puede contener varias plazas. `capacity` no es disponibilidad. Confirmar colores y dominios efectivos con muestras reales antes de fijar enumeraciones.

### 1.3. API transaccional CIM — contrato funcional, no OpenAPI real

La instrucción de 2018 fue modificada el 28 de marzo de 2025 y publicada el 4 de abril de 2025. El texto consolidado ANM 2025/22 describe REST síncrono, HTTPS, OAuth 2.0 e integración online [M3–M5]. Los esquemas detallados antiguos se retiraron del anexo público. No se conoce el grant OAuth, los scopes, los hosts ni los paths actuales.

| Operación funcional | Método sugerido del SDK | Evidencia |
|---|---|---|
| Autenticación | `connectAccount()` | D |
| Validación de estacionamiento | `prepare(startIntent)` | D |
| Inserción de ticket | `confirm(preparedOperation)` | D |
| Determinación de precio | `quote` o resultado de `prepare` | F/P: cálculo necesario, endpoint separado no demostrado |
| Estacionamiento sucesivo | `prepare(extendIntent)` | D: semántica documentada, ruta independiente desconocida |
| Validación de desaparcado | `prepare(stopIntent)` | D |
| Inserción del desaparcado | `confirm(preparedOperation)` | D |
| Consulta de denuncias anulables | `listNotices()` | H: servicio histórico; contrato actual pendiente |
| Validación de anulación | `prepare(cancelNoticeIntent)` | D |
| Inserción de anulación | `confirm(preparedOperation)` | D |
| Historial | `listTickets()` | F: requisito de app, no prueba de endpoint CIM |
| Reconciliación / estado | `getOperation()` | P: imprescindible para recuperación; disponibilidad pendiente |
| Facturas | `getReceipt()` | F: requisito de producto, no prueba de endpoint CIM |

**Para todos los métodos anteriores:** `httpMethod`, `path`, `requestSchema`, `responseSchema`, `errorCodes`, `idempotencySupport` y `authScopes` permanecen sin confirmar salvo que el dosier oficial indique lo contrario.

### 1.4. Tarifas, tickets y restricciones

La tabla del anexo consolidado [M4] identifica tarifas base con el campo `Trifd`. Entre los códigos admitidos para pago móvil se encuentran 0 (azul), 1 (verde), 2 (anulación), 5 y 6 (azul y verde ZBE), 7 (azul sanitaria), 8 (azul larga estancia). No convertirlos en un enum universal ni asumir que agotan los tipos actuales. Comprobar ordenanza y dosier de integración para cada despliegue.

Datos a representar en el modelo normalizado:

- Matrícula, barrio y tipo de tarifa seleccionados explícitamente.
- Fecha de emisión, inicio y fin de autorización.
- Importe base, bonificaciones o recargos, tasa final, comisión e impuestos cuando procedan.
- Etiqueta ambiental cuando aplique, avisos de contaminación y tarifa dinámica.
- Identificador de autorización, referencia de operación e identificador de ticket externo como valores opacos.
- Relación con estacionamientos sucesivos: tiempo e importe acumulados y ventana de aplicación de la tarifa.

La aplicación debe recuperar los envíos fallidos con reintentos limitados, sin generar tickets offline. La normativa fija un plazo de tres minutos para transmitir operaciones e impide consultas automáticas masivas de autorizaciones y avisos. También requiere comprobar la ubicación con el usuario, mostrar desglose económico, avisos y soporte [M3–M5].

**Impacto:** un worker móvil no garantiza ejecución si Android mata el proceso. Para Madrid, analizar con el operador un ejecutor persistente en .NET 10 que pueda completar la transmisión y reconciliación, aunque la selección y orquestación del usuario vivan en el SDK. Nunca reenviar un cobro de resultado incierto sin garantías de deduplicación o consulta autorizada.

### 1.5. Habilitación

La FAQ municipal [M6] publica `pagomovilser@madmovilidad.es` para solicitar el dosier de acceso. Indica una semana como plazo máximo de entrega del dosier y pruebas en preproducción antes de la habilitación; esto no garantiza la autorización del proyecto ni su fecha.

Solicitar: OpenAPI vigente, URLs de preproducción y producción, grants y credenciales, reglas de transmisión, estados, ejemplos sanitizados, semántica de idempotencia, consulta de operaciones, límites, homologación, liquidación, tratamiento de datos y compatibilidad con clientes móviles públicos.

## 2. Zaragoza — ATER / estacionamiento regulado

### 2.1. Datos abiertos y endpoints

El catálogo municipal 332 [Z1] publica zonas, vías, datos históricos de ocupación y enlaces a servicios geográficos. Aunque declara frecuencia instantánea, marca el dataset como **finalizado**, con última actualización de datos el 15/07/2025. No ofrecerlo como inventario actual ni como ocupación en tiempo real hasta confirmar una fuente vigente.

| Recurso publicado | Protocolo | Evidencia |
|---|---|---|
| `https://zaragoza.es/web/espacio-de-datos/servicio/catalogo/332` | Catálogo y diccionario | D |
| `https://idezar-sig.zaragoza.es/servicios/geoserver/ogc/features/v1/collections/MU1_zonas_reguladas/` | OGC API Features, metadatos de colección | D |
| `https://idezar-sig.zaragoza.es/servicios/geoserver/movilidad/wfs?service=WFS&version=2.0.0&request=GetCapabilities` | WFS, capa `MU1_zonas_reguladas` | D |
| `https://idezar-sig.zaragoza.es/servicios/geoserver/movilidad/wms?service=WMS&version=1.3.0&request=GetCapabilities` | WMS, visualización | D |
| Distribuciones JSON de zonas y vías WGS84/UTM30 | Enlaces en catálogo 332 | D |

Rutas estándar OGC que se deben comprobar antes de declarar como verificadas: `/collections`, `/collections/{id}/items`, `/collections/{id}/items/{featureId}`, `/conformance`, `/api` (la ruta de descripción OpenAPI debe descubrirse en los enlaces del servicio).

```bash
# Prueba propuesta, no ejecutada
curl --get 'https://idezar-sig.zaragoza.es/servicios/geoserver/ogc/features/v1/collections/MU1_zonas_reguladas/items' \
  --data-urlencode 'limit=10' \
  -H 'Accept: application/geo+json'
```

No suponer que la operación de escritura WFS está autorizada por el mero hecho de que el catálogo anuncie capacidades del servidor. Aparcao solo necesita lectura.

| Campo documentado [Z1] | Normalización |
|---|---|
| `fid` | `sourceId` |
| `NUMERO_ZONA` | `localZoneCode` |
| `NOMBRE_ZONA` | `displayName` |
| `geom` (MultiPolygon) | `geometry` |
| `TAMAÑO`, `PERIMETRO` | Metadatos opcionales; comprobar unidades |

### 2.2. API de pago y transición de concesión

El reglamento municipal de 25/07/2024 contempla el título habilitante ATER y aplicaciones municipales o autorizadas [Z2]. El servicio remoto de Z+M documenta el pago y la prolongación de estacionamientos [Z3]. El expediente 0029293-25 [Z4] es el punto de contacto para la evolución del sistema. La previsión de interoperabilidad mencionada en el análisis previo debe verificarse contra los pliegos definitivos y el operador efectivo.

| Operación | Evidencia | Observación |
|---|---|---|
| Obtener ATER / iniciar estacionamiento | F | API y DTO desconocidos |
| Prolongar estacionamiento | F | Servicio remoto documentado |
| Pago con tarjeta | F | No implica que Aparcao pueda cobrar |
| Desaparcado anticipado | ? | Confirmar reglas y posibles devoluciones |
| Anulación de aviso | ? | Confirmar integración y elegibilidad |
| Autenticación / vinculación | ? | Protocolo y alcance desconocidos |
| Consulta de ticket y reconciliación | ? | Solicitar al operador |

**Impacto:** no reutilizar automáticamente códigos de zona históricos para pagar. Modelar vigencia y versiones del catálogo, y permitir migración de operador por ciudad sin perder el historial ni cambiar IDs propios. Obtener cartografía actualizada, correspondencia entre zonas geográficas y transaccionales y credenciales de pruebas.

## 3. Barcelona — AREA / SMOU

### 3.1. Datos cartográficos y tarifarios

Open Data BCN publica varios conjuntos separados, localizados en el catálogo nacional [B1–B4]. Se trata de distribuciones de datos, no de una API de cálculo de importes o de pago.

| Recurso | Identificador de dataset BCN | Uso en el SDK |
|---|---|---|
| Tramos de aparcamiento en superficie | `40743bb8-e4e0-457f-aa15-87007a0bdb6a` | Geometrías e inventario |
| Horarios | `a9f5eb1e-5aeb-40a2-8f66-c27d2a40c816` | Calendarios de regulación |
| Tarifas | `c401d753-4e78-4760-9943-fff34d90e3d0` | Referencia de precios |
| Colores / categorías | `b658184b-45f4-400d-a06c-bb2f68bdcab4` | Tipologías y presentación |

Base de descarga publicada: `https://opendata-ajuntament.barcelona.cat/data/dataset/{datasetId}/resource/{resourceId}/download`.

Ejemplo de distribución tarifaria con fecha de abril de 2026 [B2]:

```text
https://opendata-ajuntament.barcelona.cat/data/dataset/c401d753-4e78-4760-9943-fff34d90e3d0/resource/87e78408-f684-4b2c-8762-1c4795dfb79c/download
```

El catálogo contiene archivos de distintas fechas (incluidos ZIP). Descubrir la distribución vigente, formato interno, claves de unión y licencia antes de automatizar la ingesta. No se han descargado ni validado los esquemas internos en esta revisión.

### 3.2. Modelo Start & Stop

SMOU documenta pago de plazas azules y verdes por tiempo efectivo [B5]. Sus condiciones y la información de AMB describen una preautorización bancaria vinculada al máximo de estancia en los casos aplicables, y la necesidad de notificar el final de la sesión [B6–B7]. La aplicación cubre varios municipios; no asumir que todos comparten reglas idénticas.

| Operación funcional | Evidencia | Propuesta SDK |
|---|---|---|
| Selección de vehículo y zona | F | `ParkingIntent` |
| Inicio de estancia | F | `prepare(start)` / `confirm()` |
| Preautorización bancaria | F | `paymentAction` separada |
| Finalización por tiempo efectivo | F | `prepare(stop)` / `confirm()` |
| Importe definitivo | F | `Settlement` separado del derecho de estacionamiento |
| Residentes | F | `ParkingRight` o servicio específico |
| DUM | F | Tipo de regulación separado; no forzar pago de turismo |
| API para terceros, auth y endpoints | ? | Solicitar acceso a BSM / AMB |

**Impacto:** no exigir hora de fin elegida por el usuario para toda sesión. Distinguir fin máximo autorizado, fin efectivo, importe retenido, importe liquidado y liberación de retención. Una retención liberada no es necesariamente una devolución de un cargo capturado.

## 4. Comparativa y denominador común

Las marcas describen evidencia, no acceso comercial ni posibilidad de integración desde APK.

| Capacidad | Madrid | Zaragoza | Barcelona |
|---|---|---|---|
| Inventario de zonas | D | D (antigüedad a revisar) | D (descargas) |
| Geometría de tramos | D | D (vías; detalle a validar) | D |
| Horarios y tarifas | D (normativa) | F | D (catálogos) |
| Inicio / título válido | D | F | F |
| Ampliación / sucesión | D | F | ? (según modalidad) |
| Fin anticipado | D | ? | F |
| Start & Stop con retención | ? | ? | F |
| Anulación de denuncia | D | ? | ? en contrato revisado |
| OAuth 2.0 transaccional | D | ? | ? |
| API transaccional para terceros | D (habilitación) | F (apps autorizadas, interfaz pendiente) | ? |
| OpenAPI transaccional público localizado | No | No | No |
| Consulta de estado/idempotencia | ? | ? | ? |

### 4.1. APDS como referencia

El repositorio oficial APDS [A1] ofrece OpenAPI en formato legible por máquina, versión 4.1, además de referencias al modelo. Consultar los esquemas de lugar, tarifa, derechos y sesiones; mantener un mapa explícito entre conceptos APDS y Aparcao antes de declarar compatibilidad. No implementar el estándar completo ni afirmar que estas ciudades lo utilizan.

### 4.2. Modelo de dominio propuesto

| Entidad | Invariante |
|---|---|
| `City` | Municipio, zona horaria IANA y vigencia |
| `Provider` / `ProviderBinding` | Un operador puede cubrir muchas ciudades; una ciudad puede tener varios operadores |
| `ParkingZone` / `ParkingSegment` | IDs de origen con namespace, geometría, regulación y cobertura temporal |
| `Vehicle` | Matrícula y país; etiqueta ambiental y atributos solo cuando hagan falta |
| `ParkingRight` | Elegibilidad o derecho (residente, visitante, comercial, etc.) |
| `Tariff` / `Quote` | Precio versionado; presupuesto con caducidad y desglose |
| `Authorization` | Permiso previo, no prueba de pago ni ticket definitivo |
| `ParkingSession` / `Ticket` | Derecho de estacionar confirmado por operador; no confundir con cargo |
| `Payment` / `Settlement` | Retención, captura, liquidación y devolución separadas |
| `Notice` | Aviso susceptible de anulación según reglas locales |
| `Operation` | Estado durable de una acción, identificador estable y resultado externo |

Usar euros en unidades menores enteras, instantes ISO 8601 con offset o UTC, calendarios locales IANA (`Europe/Madrid` para las tres ciudades) y coordenadas GeoJSON longitud/latitud WGS84. No asumir precisión de GPS suficiente para elegir zona; pedir confirmación.

## 5. Contratos preliminares del SDK (TypeScript)

Estos son contratos internos de Aparcao, no los DTO ni paths de las ciudades. Son un borrador que debe validarse con al menos dos APIs transaccionales oficiales.

```ts
type IntegrationMode = 'direct' | 'proxy' | 'external' | 'sandbox';
type ParkingFlow = 'prepaid' | 'start-stop' | 'prepaid-with-refund';
type Evidence = 'documented' | 'functional' | 'historical' | 'proposed' | 'unknown' | 'verified';
type Capability = 'start' | 'extend' | 'stop' | 'cancel-notice' | 'list-notices' | 'operation-lookup' | 'ticket-lookup';

type ProviderRef = { providerId: string; cityId: string };
type Money = { minorUnits: number; currency: 'EUR' };
type Bounds = [west: number, south: number, east: number, north: number];
type VehicleRef = { plate: string; country: string };
type ParkingIntent =
  | { kind: 'start'; zoneRef: string; vehicle: VehicleRef; durationSeconds?: number; budget?: Money }
  | { kind: 'extend'; ticketRef: string; durationSeconds: number }
  | { kind: 'stop'; ticketRef: string }
  | { kind: 'cancel-notice'; noticeRef: string };

type OperationStatus = 'pending' | 'action-required' | 'confirmed' | 'rejected' | 'unknown';
type PreparedOperation = {
  operationId: string;
  intent: ParkingIntent;
  expiresAt?: string;
  quote?: { base: Money; total: Money; fee?: Money; tax?: Money };
  providerAuthorizationRef?: string;
};
type OperationResult =
  | { status: 'confirmed'; operationId: string; providerRef: string; ticketRef?: string }
  | { status: 'action-required'; operationId: string; action: 'payment' | 'authentication' | 'external-redirect' }
  | { status: 'pending' | 'unknown'; operationId: string }
  | { status: 'rejected'; operationId: string; reason: string };

interface ParkingMapProvider {
  readonly id: string;
  getZones(cityId: string, bounds?: Bounds): Promise<ParkingZone[]>;
  getSegments?(cityId: string, bounds: Bounds): Promise<ParkingSegment[]>;
  getMeters?(cityId: string, bounds: Bounds): Promise<ParkingMeter[]>;
}

interface ParkingProvider {
  readonly id: string;
  describe(context: ProviderRef): Promise<{
    mode: IntegrationMode;
    flows: ParkingFlow[];
    capabilities: Partial<Record<Capability, Evidence>>;
  }>;
  prepare(context: ProviderRef, intent: ParkingIntent, operationId: string): Promise<PreparedOperation | OperationResult>;
  confirm(context: ProviderRef, prepared: PreparedOperation): Promise<OperationResult>;
  getOperation?(context: ProviderRef, operationId: string): Promise<OperationResult>;
  getTicket?(context: ProviderRef, ticketRef: string): Promise<ParkingTicket>;
  listNotices?(context: ProviderRef, vehicle: VehicleRef): Promise<ParkingNotice[]>;
}
```

`ParkingZone`, `ParkingSegment`, `ParkingMeter`, `ParkingTicket`, `ParkingNotice` son modelos de dominio por definir; el fragmento es ilustrativo, no compilable como archivo autónomo. `prepare` puede devolver una operación sin autorización separada cuando el proveedor no la exponga. `confirmed` se refiere a la intención concreta; solo el resultado de inicio o extensión con un derecho válido permite mostrar estacionamiento activo. No declarar una capacidad ejecutable solo porque aparezca en la documentación: el registro real debe considerar homologación, versión, ciudad, cuenta y política operativa.

La fachada de UI puede ofrecer `startParking`, `extendParking` y `stopParking`; el adaptador y el orquestador resolverán los pasos internos. No exigir endpoints artificiales de quote, autorización o pago a todas las APIs.

### 5.1. Flujos que debe soportar el testkit

```mermaid
flowchart TD
  A[Seleccionar zona y vehículo] --> B[Preparar operación]
  B --> C[Confirmar condiciones y precio]
  C --> D{Modelo de cobro}
  D -->|Prepago| E[Pago o acción del operador]
  D -->|Start and Stop| F[Retención cuando proceda]
  E --> G[Confirmación del derecho por operador]
  F --> G
  G --> H[Sesión activa]
  H --> I[Expiración o finalización]
  I --> J[Liquidación o devolución si procede]
```

El orden es una abstracción de pruebas, no la secuencia oficial de Madrid o Barcelona. Algunos proveedores encapsularán varios pasos en una sola llamada o flujo externo.

## 6. Arquitectura móvil y .NET 10

```mermaid
flowchart LR
  UI[React Native App] --> SDK[Aparcao SDK móvil]
  SDK --> MAP[Map providers]
  SDK --> REG[Provider registry]
  MAP --> AG[ArcGIS Madrid]
  MAP --> OGC[OGC Zaragoza]
  MAP --> BCN[Datasets Barcelona]
  REG --> DIR[Direct provider autorizado]
  REG --> PROXY[Proxy provider]
  REG --> EXT[External provider]
  REG --> MOCK[Sandbox]
  DIR --> OP[API operador]
  PROXY --> NET[ASP.NET Core 10]
  NET --> OP
  NET --> DB[(PostgreSQL)]
```

- El SDK, los contratos y los adaptadores se compilan en la APK y el equivalente iOS. Configuración remota firmada, código estático; no descargar plugins ejecutables.
- Un cliente directo solo es viable si está autorizado y la API admite el modelo de seguridad de aplicación pública. OAuth 2.0 por sí solo no lo garantiza. PKCE se usará cuando el flujo oficial lo permita.
- Secretos de operador, credenciales de cliente confidencial y certificados privados compartidos deben permanecer en el servidor. Tokens personales en almacenamiento seguro del dispositivo; no en SQLite sin protección.
- Backend .NET 10 para catálogo, sincronización opcional, webhooks y reconciliación cuando se requiera. Si una transacción exige ejecución persistente, el servidor conserva el estado y ejecuta el adaptador de transporte autorizado; no desplazar toda la lógica del SDK al backend.
- Separar datos cartográficos cacheables y operaciones transaccionales online. Persistir la intención y su clave de operación antes de una llamada con efectos; no confundir una operación local con un ticket válido.
- Respetar límites y condiciones del operador, minimizar datos personales, no registrar matrículas completas ni tokens en telemetría y no custodiar fondos sin revisar el marco aplicable.

## 7. Backlog de discovery (fase 2.0)

- [ ] P0 Madrid: solicitar dosier y especificación REST vigente al contacto publicado.
- [ ] P0 Zaragoza: obtener documentación de la concesión efectiva y confirmar API, sandbox y calendario de implantación.
- [ ] P1 Barcelona: consultar BSM/AMB sobre integración de terceros y flujos de liquidación.
- [ ] P0 Guardar metadatos de ArcGIS y muestras pequeñas de cada capa; validar paginación, CRS y licencias.
- [ ] P0 Descubrir enlaces OGC de Zaragoza, esquema de colección y fuente cartográfica vigente.
- [ ] P1 Descargar distribuciones actuales de BCN, validar formatos y claves de unión de tramos/tarifas/horarios.
- [ ] P0 Crear una matriz por operador, ciudad y versión; separar capacidades observadas y autorizadas.
- [ ] P1 Revisar APDS, fijar versión/commit y mapear entidades y conceptos.
- [ ] P0 Simular prepago, Start & Stop, prepago con devolución y redirección externa.
- [ ] P0 Simular doble pulsación, timeout tras cobro, cierre de app, expiración de autorización y rechazo del ticket.
- [ ] P0 Verificar reconciliación, deduplicación y restricciones de emisión con los operadores antes de cobros reales.
- [ ] P1 Ampliar el estudio a Valencia y a operadores multic ciudad (Telpark, EasyPark, ElParking) para evitar sesgos locales.

### Definition of done de discovery

1. Inventarios públicos reproducibles con ejemplos de lectura, fecha y fuente.
2. Al menos dos contratos transaccionales oficiales suficientemente detallados para validar el modelo; si no se obtienen, mantener el SDK experimental y trabajar con simuladores.
3. Cada ruta del OpenAPI de un proveedor debe estar documentada o verificada; ningún path inferido se publica como real.
4. Cada DTO normalizado incluye origen, versión y mapeo de campos. Los valores desconocidos no se convierten en valores por defecto engañosos.
5. Testkit de varios modelos de cobro y de recuperación de estados ambiguos.
6. Decisión explícita direct/proxy/external para cada integración real, aprobada según las condiciones del operador.

### Estructura sugerida del repositorio

```text
research/
  API-DISCOVERY.md
  CAPABILITIES.md
  madrid/
    geoportal.openapi.yaml
    ser.operations.md
    ser.openapi.yaml         # solo cuando se obtenga el contrato oficial
  zaragoza/
    geography.discovery.md
    parking.operations.md
  barcelona/
    datasets.discovery.md
    parking.operations.md
  apds/
    mapping.md
packages/
  sdk/
  map-providers/
    arcgis/
    ogc/
    madrid/
    zaragoza/
    barcelona/
  parking-providers/
    sandbox/
    external/
  testkit/
apps/mobile/
backend/                     # ASP.NET Core 10
```

## 8. Fuentes primarias y referencias

Consultadas el 06/12/2026. Las URLs son enlaces a fuentes, no credenciales ni documentación privada.

### Madrid

- **[M1]** [Directorio ArcGIS SER](https://sigma.madrid.es/hosted/rest/services/GEOPORTAL/SERVICIO_DE_ESTACIONAMIENTO_REGULADO/MapServer).
- **[M2]** [Capa 4: bandas de aparcamiento, campos y capacidades](https://sigma.madrid.es/hosted/rest/services/GEOPORTAL/SERVICIO_DE_ESTACIONAMIENTO_REGULADO/MapServer/4).
- **[M3]** [Resolución de 28/03/2025, BOAM 9854](https://sede.madrid.es/portal/site/tramites/menuitem.b4c91589e7f6a5d829da39e5a8a409a0/?numPagina=1&target=texto&vgnextchannel=257865dd72ede410VgnVCM1000000b205a0aRCRD&vgnextfmt=default&vgnextoid=083aa32d985f5910VgnVCM1000001d4a900aRCRD).
- **[M4]** [ANM 2025/22: integración con plataforma CIM, texto consolidado](https://sede.madrid.es/sites/v/index.jsp?target=texto&titulo1=0&titulo2=1&titulo3=1&version=true&vgnextchannel=6b3d814231ede410VgnVCM1000000b205a0aRCRD&vgnextfmt=default&vgnextoid=4e85c5182eff5910VgnVCM2000001f4a900aRCRD).
- **[M5]** [ANM 2025/22: requisitos técnicos de las aplicaciones](https://sede.madrid.es/sites/v/index.jsp?target=texto&titulo1=0&titulo2=1&titulo3=0&version=true&vgnextchannel=6b3d814231ede410VgnVCM1000000b205a0aRCRD&vgnextfmt=default&vgnextoid=4e85c5182eff5910VgnVCM2000001f4a900aRCRD).
- **[M6]** [FAQ municipal y procedimiento de habilitación](https://www.madrid.es/portales/munimadrid/es/Inicio/Movilidad-y-transportes/Circulacion-y-aparcamiento/Aplicaciones-pago-por-movil/?vgnextchannel=b3128fb9458fe410VgnVCM1000000b205a0aRCRD&vgnextfmt=default&vgnextoid=0805e5c7c8659410VgnVCM1000000b205a0aRCRD).
- **[M7]** [Versión original de la instrucción de 2018 (histórica)](https://sede.madrid.es/portal/site/tramites/menuitem.5dd4485239c96e10f7a72106a8a409a0/?version=true&vgnextchannel=6b3d814231ede410VgnVCM1000000b205a0aRCRD&vgnextoid=13506a7431092610VgnVCM1000001d4a900aRCRD). Los antiguos DTO SOAP (por ejemplo, `PhyZone`, `UserCode`, `AuthId`) sirven de pista conceptual, no para generar un cliente REST actual.

### Zaragoza

- **[Z1]** [Catálogo 332: zonas de estacionamiento regulado, diccionario y distribuciones](https://zaragoza.es/web/espacio-de-datos/servicio/catalogo/332).
- **[Z2]** [Reglamento municipal del servicio](https://www.zaragoza.es/sede/portal/movilidad/servicio/normativa/13291).
- **[Z3]** [Servicio remoto de pago Z+M](https://www.zmute-registro.com/opspaymobileweb/).
- **[Z4]** [Expediente de concesión 0029293-25](https://www.zaragoza.es/sede/servicio/contratacion-publica/7466).

### Barcelona

- **[B1]** [Tramos de aparcamiento en superficie](https://datos.gob.es/es/catalogo/l01080193-informacion-de-los-tramos-de-los-aparcamientos-en-superficie-en-la-ciudad-de-barcelona).
- **[B2]** [Tarifas de aparcamiento en superficie](https://datos.gob.es/es/catalogo/l01080193-informacion-de-las-tarifas-de-los-aparcamientos-en-superficie-en-la-ciudad-de-barcelona).
- **[B3]** [Horarios](https://datos.gob.es/es/catalogo/l01080193-informacion-de-los-horarios-de-los-aparcamientos-en-superficie-en-la-ciudad-de-barcelona).
- **[B4]** [Colores de aparcamientos en superficie](https://datos.gob.es/es/catalogo/l01080193-informacion-de-los-colores-de-los-aparcamientos-en-superficie-de-la-ciudad-de-barcelona).
- **[B5]** [SMOU: Parquímetro](https://www.smou.cat/es/parquimetre).
- **[B6]** [SMOU: condiciones de uso](https://smou.cat/es/condiciones-de-uso).
- **[B7]** [AMB: información del servicio de estacionamiento](https://www.amb.cat/es/web/mobilitat/mobilitat-sostenible/zones-d-estacionament/aparcament/informacio-de-servei).
- **[B8]** [AREA: aplicaciones y modalidades](https://areaverda.cat/es/apps).

### Estándar

- **[A1]** [APDS: repositorio de especificación API 4.1](https://github.com/parkingdata/spec). Fijar versión antes de consumir sus esquemas.

---

**Decisión provisional:** el SDK debe abstraer capacidades y resultados de dominio, no uniformar a la fuerza las secuencias HTTP. Priorizar el discovery de contratos reales antes de fijar interfaces públicas estables. El acceso a APIs privadas y la modalidad de ejecución directa desde la APK siguen pendientes de autorización y comprobación técnica.
