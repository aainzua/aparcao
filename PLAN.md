# Aparcao — PLAN.md

> Versión 3.0 · 6 de diciembre de 2026  
> Alcance: fases 2, 3 y 4 (+ discovery multi-ciudad continuo).  
> Arquitectura: **client-first, SDK embebido en la aplicación móvil (separando mapa y transacciones) y backend híbrido en .NET 10**.  
> Enfoque: **híbrido pragmático** — SDK diseñado contra protocolos reales de ciudades españolas ([APARCAO-API-DISCOVERY.md](./research/API-DISCOVERY.md)), adaptador de Zaragoza ([zaragoza_doc/HANDOFF.md](./research/zaragoza/HANDOFF.md)) habilitable en builds personales/dev tras verificación técnica, y puerta formal de autorización/homologación (G4.0) obligatoria para publicación pública y tiendas.  
> Referencia visual principal: [concepto.svg](./concepto.svg).

## 1. Objetivo y alcance

Crear una aplicación de estacionamiento regulado para ciudades españolas, empezando por **Zaragoza** y preparada desde el modelo de dominio para **Madrid**, **Barcelona** y operadores multi-ciudad, con una experiencia rápida *map-first* para consultar zonas y tarifas, gestionar vehículos y ejecutar estacionamientos (prepago, prepago con reembolso y *Start & Stop*), consultar plazas libres o anular denuncias cuando el operador correspondiente lo soporte.

Aparcao no sustituye al sistema de control municipal: cada operador sigue siendo la autoridad sobre la validez de sus títulos/tickets. La aplicación incorpora un SDK modular compilado dentro de la APK y de la aplicación iOS que separa **proveedores de mapa/catálogo** (`ParkingMapProvider`) de **proveedores transaccionales** (`ParkingProvider`). Los adaptadores pueden comunicarse directamente con el operador cuando el modo y el entorno lo permiten; el backend propio en .NET 10 gestiona cuenta central de Aparcao, sincronización de datos no sensibles, catálogo geográfico reproyectado, configuración remota y —cuando un operador o normativa lo exija— ejecución persistente o proxy seguro.

### Entregables

| Fase | Entregable | Dependencia externa | Esfuerzo orientativo |
|---|---|---|---|
| 2 | SDK móvil (contratos `prepare`/`confirm`, flujos prepago/reembolso/Start&Stop, `ParkingMapProvider`), sandbox multi-perfil, testkit | Ninguna | 3–4 semanas |
| 3 | App map-first ([concepto.svg](./concepto.svg)), backend .NET 10 (Identity/Sync P0 + PostGIS Zaragoza + RemoteConfig HTTPS/ETag), spike y `provider-zaragoza` (solo dev/personal) | Fuentes públicas Zaragoza; verificación viva de OPS para build dev | 6–7 semanas |
| 4 | Publicación pública y tiendas: G4.0/homologación, firma criptográfica de config, proxy/ejecutor persistente si aplica, pagos/reconciliación y 2ª ciudad (Madrid/Barcelona) | Autorización y documentación oficial del operador | 6–10 semanas de ingeniería tras disponer de acceso |
| Transversal | Discovery multi-ciudad (Madrid CIM/ArcGIS, Zaragoza ATER/OGC, Barcelona AREA/BCN, APDS 4.1) | Respuesta de administraciones/operadores | Continuo en paralelo |

Los plazos son orientativos, no compromisos. Se pueden solapar tareas (especialmente solicitudes de dosier/acceso oficial en Madrid, Zaragoza y Barcelona durante las fases 2 y 3); la negociación, homologación y revisión de tiendas quedan fuera de la estimación.

### No objetivos iniciales

- **Monedero propio de Aparcao**, custodia de fondos o almacenamiento de tarjetas (PAN/CVV). *(Nota: sí se soporta consultar y recargar el **saldo prepago del propio operador** cuando el protocolo lo exige, como en Zaragoza OPS/Redsys, sin que Aparcao custodie fondos).*
- Almacenar contraseñas de terceros ni sincronizar tokens/`mui` de operadores en el backend propio.
- Microservicios, Kubernetes, Redis y sistemas distribuidos complejos sin necesidad demostrada.
- Carga de código remoto, scripts ejecutables o adaptadores descargables fuera de las tiendas.
- Publicar en tiendas o habilitar a usuarios públicos integraciones sin autorización escrita y homologación (G4.0).
- Predicción propia de plazas libres sin fuente oficial o reservas de garaje privado. *(Nota: sí se soportan **plazas libres reportadas por el operador** y **pago/anulación de denuncias** como capacidades opcionales cuando el protocolo las expone).*
- Unificar cuentas en los servidores de los operadores: **sí existirá cuenta central de Aparcao** (con modo invitado local) para agrupar vehículos, preferencias y estado de proveedores vinculados, manteniendo credenciales/vínculos de cada operador aislados en el dispositivo.

## 2. Decisiones de arquitectura

### 2.1. Principios

1. **SDK embebido y desacoplado:** el SDK reside en el cliente móvil y puede ejecutar adaptadores directos o simulados sin depender del backend propio para la lógica de estacionamiento.
2. **Separación estricta entre mapa y transacciones:** el inventario geográfico (`ParkingMapProvider`: OGC, ArcGIS, datasets abiertos) y el sistema transaccional (`ParkingProvider`) son independientes; nunca confundir IDs cartográficos con códigos de zona/tarifa de pago.
3. **Abstracción por intención y capacidades, no HTTP uniforme:** el contrato interno sigue el patrón `prepare(intent)` → `confirm(prepared)` y soporta los tres modelos reales de España (`prepaid`, `prepaid-with-refund`, `start-stop`), sin inventar endpoints artificiales.
4. **Adaptadores por proveedor/protocolo, cobertura por ciudad/vigencia:** los bindings permiten migrar de operador en una ciudad (p. ej., cambio de concesión en Zaragoza, expediente `0029293-25`) sin romper IDs propios ni perder historial.
5. **Código estático, configuración declarativa:** un protocolo nuevo exige nueva versión compilada; activar cobertura, flags o switches de emergencia se hace mediante configuración remota versionada.
6. **Cuenta central de Aparcao + bóveda local de vínculos:** la cuenta de Aparcao sincroniza vehículos, preferencias y qué proveedores están vinculados; los tokens/`mui` de cada operador viven exclusivamente en el `SecureStore` del dispositivo y nunca salen al backend.
7. **Evidencia y separación de estados:** ninguna sesión real se muestra como válida sin confirmación del operador. Derecho de estacionamiento (`ParkingSession`/`Ticket`) y estado financiero (`Payment`/`Settlement`: retención, captura, liquidación, devolución) son entidades y estados distintos.
8. **El cliente no es frontera de confianza en producción pública:** no se le confían secretos compartidos globales ni reglas de liquidación vinculantes en builds públicas. Si un operador requiere credenciales confidenciales, mTLS o ejecución persistente (p. ej. ventana de transmisión de 3 minutos en Madrid CIM), se utiliza `ProxyProvider` en .NET 10.
9. **Transparencia de evidencia:** cada capacidad y fuente de datos lleva nivel de evidencia (`D/F/H/P/?/V`) y fecha de vigencia; ningún path inferido se publica como real en producción.
10. **SDK candidato a open source:** sujeto a revisión de licencias y acuerdos; nunca publicar adaptadores sujetos a confidencialidad ni secretos de protocolo.

### 2.2. Componentes

```mermaid
flowchart TD
  subgraph MOBILE[APK / iOS — React Native + Expo]
    UI[UI Map-first + Bottom Sheet] --> SDK[Aparcao SDK TypeScript]
    SDK --> MAP[Map Providers: OGC / ArcGIS / Catalog]
    SDK --> REG[Provider Registry + Resolver]
    SDK --> OPS[Orquestador prepare/confirm + Sesiones]
    SDK --> SQLITE[(SQLite local)]
    SDK --> VAULT[(SecureStore: tokens / mui por proveedor)]
    REG --> SIM[SandboxProvider multi-flujo]
    REG --> DIRECT[DirectProvider: autorizado o dev ZGZ]
    REG --> PROXY[ProxyProvider]
    REG --> EXT[ExternalProvider]
  end

  DIRECT --> OP[API Operador: OPS / CIM / SMOU]
  EXT --> OFF[App / Web oficial o Redsys]
  UI --> API[ASP.NET Core 10]
  MAP --> API
  PROXY --> API

  subgraph BACKEND[Monolito modular .NET 10]
    API --> ID[Identity: ASP.NET Identity + JWT/Refresh]
    API --> SYNC[Sync: Vehículos, prefs y vínculos sin tokens]
    API --> CAT[Catalog: Ingesta, reproyección y caché]
    API --> CFG[RemoteConfig: JSON versionado / firmado F4]
    API --> GATE[Integrations / Proxy + Ejecutor persistente F4]
    ID --> DB[(PostgreSQL + PostGIS)]
    SYNC --> DB
    CAT --> DB
    CFG --> DB
    GATE --> DB
  end

  GATE --> OP
  GATE --> PSP[PSP autorizado si aplica]
```

### 2.3. Modos de integración

| Modo | Implementación | Uso | Restricciones |
|---|---|---|---|
| `sandbox` | Adaptador local simulado | Desarrollo, demos públicas y pruebas sin red | Nunca emite tickets reales; soporta los 3 modelos de cobro |
| `direct` | Adaptador móvil → API del operador | (a) API oficial autorizada para cliente público; (b) **builds personales/dev** para validar `provider-zaragoza` sobre [HANDOFF.md](./research/zaragoza/HANDOFF.md) | En producción pública: sin secretos globales, TLS obligatorio y autorización G4.0. En builds dev: feature flag exclusivo de desarrollo, `mui` solo en `SecureStore` y sin persistir contraseñas |
| `proxy` | Adaptador móvil → endpoint tipado .NET → operador | Credenciales privadas, mTLS, IP fija, webhooks o ejecución persistente (p. ej. transmisión en ≤3 min en Madrid CIM) | Autorización por recurso en servidor, idempotencia persistente, auditoría y reconciliación |
| `external` | Adaptador móvil → app/web oficial o pasarela externa | Ciudades sin integración transaccional o pasos externos (p. ej. recarga Redsys) | No afirmar pago ni ticket confirmado por el mero retorno a Aparcao |

El modo de una sesión y su operador quedan fijados al crearla. Un adaptador puede combinar lectura de catálogo (vía backend) con operaciones transaccionales directas o acciones externas (como recarga Redsys), declarando explícitamente qué requiere cada capacidad.

### 2.4. Stack propuesto

| Capa | Tecnología | Notas |
|---|---|---|
| Móvil | React Native, Expo, TypeScript, Expo Router | Expo development build (no depender de Expo Go) |
| SDK | TypeScript estricto, Zod, puertos inyectables | Sin imports de React Native/Expo/Node en `@aparcao/parking-sdk` |
| Datos locales | SQLite (`expo-sqlite`), migraciones versionadas | Caché de catálogo, vehículos locales, operaciones, sesiones |
| Secretos/vínculos | `expo-secure-store` (Keychain / Keystore) | JWT/Refresh de Aparcao + `mui`/tokens de cada proveedor (solo local) |
| Mapas | MapLibre Native + GeoJSON + teselas vectoriales abiertas (p. ej. OpenFreeMap / Protomaps / MapTiler) | Estilo limpio multi-ciudad ([concepto.svg](./concepto.svg)); capas reguladas en GeoJSON WGS84 (`EPSG:4326`) |
| Backend | .NET 10 LTS, ASP.NET Core 10, monolito modular | `net10.0` fijado en `global.json` |
| Persistencia servidor | EF Core 10, Npgsql, PostgreSQL, PostGIS, NetTopologySuite | Reproyección `EPSG:25830` (UTM30N ETRS89) → `EPSG:4326` (WGS84), índices GiST |
| Identidad propia | **ASP.NET Core Identity + JWT Bearer + Refresh Tokens en PostgreSQL** | Autónomo en Fase 3; extensible a Google/Apple Sign-In después; soporta modo invitado en app |
| API | REST, OpenAPI versionado, Problem Details | Cliente TS generado automáticamente en `packages/api-client` |
| Trabajos servidor | `BackgroundService` + cola persistente en PostgreSQL / outbox | Solo cuando proceda (ingesta programada o proxy/reconciliación Fase 4) |
| Pagos | Saldo/checkout del operador (p. ej. Redsys vía operador) o PSP autorizado | Sin monedero propio; separación `Payment` / `Settlement` |
| Pruebas | Vitest, RNTL, Maestro; xUnit, `WebApplicationFactory`, Testcontainers | Cobertura de los 3 flujos de cobro y fallos críticos |
| Operación | Docker, GitHub Actions, OpenTelemetry, gestión de secretos | Entornos `dev` / `staging` / `prod` separados |

### 2.5. Repositorio

```text
aparcao/
├── PLAN.md
├── concepto.svg
├── research/
│   ├── API-DISCOVERY.md              # Referencia multi-ciudad
│   ├── CAPABILITIES.md               # Matriz por ciudad/operador con evidencia (D/F/H/P/?/V)
│   ├── zaragoza/
│   │   ├── HANDOFF.md                # Referencia técnica OPS 1.6.1
│   │   ├── geography.discovery.md    # OGC MU1_zonas_reguladas + vías UTM30N
│   │   └── ops-verification.md       # Resultados del spike ZGZ-00 (evidencia V)
│   ├── madrid/
│   │   ├── geoportal.discovery.md    # ArcGIS MapServer capas 3, 4, 5, 14, 60–62
│   │   └── ser.operations.md         # CIM/SER ANM 2025/22 (OpenAPI solo tras acceso oficial)
│   ├── barcelona/
│   │   ├── datasets.discovery.md     # Open Data BCN (tramos, horarios, tarifas, colores)
│   │   └── area-smou.operations.md   # Modelo Start & Stop y preautorización
│   └── apds/
│       └── mapping.md                # Mapeo selectivo contra APDS 4.1
├── apps/mobile/                      # Expo / React Native (Map-first + Bottom Sheet)
├── packages/
│   ├── parking-sdk/                  # Core, contratos prepare/confirm, registry, estados
│   ├── sdk-react-native/             # SQLite, SecureStore, ciclo de vida app, HTTP
│   ├── map-providers/
│   │   ├── catalog-api/              # Cliente del catálogo normalizado .NET (PostGIS)
│   │   ├── ogc/                      # Adaptador OGC API Features / WFS (Zaragoza)
│   │   └── arcgis/                   # Adaptador ArcGIS MapServer paginado (Madrid F4+)
│   ├── parking-providers/
│   │   ├── sandbox/                  # Simulación determinista (prepaid, refund/OPS, start-stop)
│   │   ├── external/                 # Redirección oficial permitida
│   │   └── zaragoza-ops/             # Integración OPS (flag dev/personal en F3; G4.0 en prod)
│   ├── provider-testkit/             # Suite de conformidad multi-flujo
│   ├── api-client/                   # Cliente TS generado desde OpenAPI .NET 10
│   └── ui/                           # Componentes comunes (Bottom Sheet, steppers, badges)
├── backend/
│   ├── Aparcao.slnx
│   ├── Directory.Build.props
│   ├── Directory.Packages.props
│   ├── global.json                   # SDK .NET 10
│   ├── src/
│   │   ├── Aparcao.Api/
│   │   ├── Aparcao.Domain/
│   │   ├── Aparcao.Application/
│   │   ├── Aparcao.Infrastructure/
│   │   └── Aparcao.Integrations/     # Adaptadores exclusivamente servidor (Fase 4)
│   └── tests/
│       ├── Aparcao.UnitTests/
│       └── Aparcao.IntegrationTests/
├── contracts/openapi/
├── infra/                            # Compose, Dockerfiles, despliegue
├── docs/                             # ADRs, security, runbooks
├── .github/workflows/
├── package.json
├── pnpm-lock.yaml
└── pnpm-workspace.yaml
```

*(Documentación de investigación consolidada bajo `research/`; los binarios `.apk` y archivos locales permanecen fuera de Git vía `.gitignore`).*

---

## 3. Fase 2 — SDK móvil, contratos multi-ciudad y sandbox

**Objetivo:** librería independiente, ejecutable en móvil sin backend, cuyo contrato soporta de fábrica los patrones reales de Zaragoza (OPS), Madrid (CIM) y Barcelona (Start & Stop), validada con perfiles simulados y un testkit multi-flujo.

### 3.1. Contratos, flujos y capacidades

Diseño de referencia unificando [APARCAO-API-DISCOVERY.md](./research/API-DISCOVERY.md) y [HANDOFF.md](./research/zaragoza/HANDOFF.md) (todos los DTOs se validarán con Zod y fixtures antes de implementar):

```ts
export type IntegrationMode = 'sandbox' | 'direct' | 'proxy' | 'external';
export type ParkingFlow = 'prepaid' | 'prepaid-with-refund' | 'start-stop';
export type EvidenceLevel = 'documented' | 'functional' | 'historical' | 'proposed' | 'unknown' | 'verified';

export type Capability =
  | 'TIME_STEPS'        // Opciones discretas de duración/coste en 1 llamada (OPS)
  | 'QUOTE'             // Cotización por duración o presupuesto
  | 'START'             // Iniciar estacionamiento
  | 'EXTEND'            // Ampliar / estacionamiento sucesivo
  | 'STOP_PREVIEW'      // Previsualizar reembolso o liquidación antes de finalizar
  | 'STOP'              // Finalizar estacionamiento (reembolso o Start & Stop)
  | 'TICKET_LOOKUP'     // Consultar sesión/estado activo (p. ej. por matrícula)
  | 'OPERATION_LOOKUP'  // Consultar operación concreta o historial reciente
  | 'RECEIPT'           // Justificante / factura
  | 'BALANCE'           // Consultar saldo prepago en el operador
  | 'RECHARGE'          // Iniciar recarga de saldo (p. ej. pasarela Redsys)
  | 'PROVIDER_VEHICLES' // Leer/actualizar matrículas del perfil del operador
  | 'FREE_SPACES'       // Consultar plazas libres reportadas por el operador
  | 'LIST_NOTICES'      // Listar denuncias anulables
  | 'CANCEL_NOTICE'     // Consultar importe y confirmar anulación de denuncia
  | 'EXTERNAL_CHECKOUT';// Navegación o checkout oficial externo

export type Money = { minorUnits: number; currency: 'EUR' };
export type Bounds = [west: number, south: number, east: number, north: number];
export type VehicleRef = { plate: string; country: string; environmentalBadge?: string };

export type Context = {
  cityId: string;
  providerId: string;
  correlationId: string;
  signal?: AbortSignal;
};
export type MutationContext = Context & {
  operationId: string;
  idempotencyKey: string; // Usada cuando el operador la soporta; persistida siempre localmente
};

export type ParkingIntent =
  | { kind: 'start'; zoneRef: string; tariffRef?: string; vehicle: VehicleRef; durationSeconds?: number; spaceId?: string }
  | { kind: 'extend'; ticketRef: string; vehicle: VehicleRef; durationSeconds: number }
  | { kind: 'stop'; ticketRef: string; vehicle: VehicleRef }
  | { kind: 'cancel-notice'; noticeRef: string; vehicle?: VehicleRef };

export type TimeStepOption = { durationSeconds: number; endAt: string; cost: Money };

export type PreparedOperation = {
  operationId: string;
  intent: ParkingIntent;
  expiresAt?: string;
  quote?: { base: Money; total: Money; fee?: Money; tax?: Money; refund?: Money };
  timeSteps?: TimeStepOption[];         // Para stepper −/+ sin 1 HTTP por pulsación
  accumulated?: { durationSeconds: number; amount: Money };
  availableTariffs?: TariffOption[];    // p. ej. rotación vs residente (avtar en OPS)
  providerAuthorizationRef?: string;
};

export type ParkingOutcome =
  | { kind: 'confirmed'; session?: ParkingSession; providerRef?: string; receipt?: ParkingReceipt }
  | { kind: 'action_required'; action: ExternalAction } // Redsys, pago, OAuth o redirección
  | { kind: 'pending'; providerRef?: string }
  | { kind: 'unknown'; providerRef?: string }
  | { kind: 'rejected'; code: string; message: string };

/** Proveedor cartográfico independiente del transaccional */
export interface ParkingMapProvider {
  readonly id: string;
  getZones(cityId: string, bounds?: Bounds, signal?: AbortSignal): Promise<ParkingZone[]>;
  getSegments?(cityId: string, bounds: Bounds, signal?: AbortSignal): Promise<ParkingSegment[]>;
  getMeters?(cityId: string, bounds: Bounds, signal?: AbortSignal): Promise<ParkingMeter[]>;
}

/** Proveedor transaccional unificado sobre prepare/confirm + capacidades opcionales */
export interface ParkingProvider {
  readonly id: string;
  readonly mode: IntegrationMode;
  readonly adapterVersion: string;

  describe(ctx: Context): Promise<{
    flows: ParkingFlow[];
    capabilities: Partial<Record<Capability, EvidenceLevel>>;
    supportsNativeIdempotency: boolean;
  }>;

  prepare(intent: ParkingIntent, ctx: Context): Promise<PreparedOperation | ParkingOutcome>;
  confirm(prepared: PreparedOperation, selectedStep?: TimeStepOption, ctx?: MutationContext): Promise<ParkingOutcome>;

  getActiveSessions?(vehicle: VehicleRef, ctx: Context): Promise<ParkingSession[]>;
  lookupOperation?(req: OperationLookup, ctx: Context): Promise<ParkingOutcome>;
  getHistory?(req: HistoryRequest, ctx: Context): Promise<HistoryEntry[]>;
  getReceipt?(req: ReceiptRequest, ctx: Context): Promise<ParkingReceipt>;

  // Capacidades opcionales reales (Zaragoza OPS, Madrid CIM, etc.)
  getBalance?(ctx: Context): Promise<Money>;
  startRecharge?(amount: Money, ctx: MutationContext): Promise<ExternalAction>;
  getProviderVehicles?(ctx: Context): Promise<VehicleRef[]>;
  syncProviderVehicles?(vehicles: VehicleRef[], ctx: MutationContext): Promise<void>;
  getFreeSpaces?(req: FreeSpacesRequest, ctx: Context): Promise<FreeSpace[]>;
  listNotices?(vehicle: VehicleRef, ctx: Context): Promise<ParkingNotice[]>;
}
```

**Cómo mapea cada ciudad real sobre este contrato:**
- **Zaragoza (GeosLab OPS):** `prepare(start)` llama a `QueryParkingOperationWithTimeStepsJSON` (devuelve `timeSteps`, `accumulated`, `availableTariffs`); `confirm` llama a `ConfirmParkingOperationJSON`; `prepare(stop)` llama a `QueryUnParkingOperationJSON` (devuelve `quote.refund`) y `confirm` llama a `ConfirmUnParkingOperationJSON`; `getBalance`/`startRecharge` mapean a `QueryUserCreditJSON`/`RechargeUserCreditJSON` (Redsys como `ExternalAction`); `getFreeSpaces` a `QueryFreeSpacesJSON`; `prepare/confirm(cancel-notice)` a `QueryFinePaymentQuantityJSON`/`ConfirmFinePaymentJSON`; `getActiveSessions` a `QueryParkingStatusJSON`.
- **Madrid (CIM/SER):** `prepare` → validación CIM; `confirm` → inserción CIM (para aparcar, ampliar, desaparcar y anulación de denuncia).
- **Barcelona (AREA/SMOU):** flujo `start-stop` donde `durationSeconds` en `start` es opcional, `confirm` inicia estancia con posible `action_required` de preautorización bancaria y `stop` cierra por tiempo efectivo generando `Settlement`.

Una fachada de alto nivel en el SDK expondrá métodos cómodos para la UI (`getParkingOptions`, `startParking`, `extendParking`, `previewStop`, `stopParking`, `previewCancelNotice`, `cancelNotice`), encapsulando orquestación, persistencia y recuperación.

### 3.2. Puertos, registro y configuración remota

- [ ] Definir puertos inyectables: `HttpTransport`, `SecureTokenStore`, `OperationStore`, `Clock`, `IdGenerator`, `ExternalNavigator` y `Logger`.
- [ ] Implementar `ProviderRegistry` (para `ParkingProvider` y `ParkingMapProvider`) con registro estático, versiones de adaptador y verificación de que cada capacidad declarada ejecutable tiene implementación.
- [ ] Implementar `ProviderResolver`: ciudad + zona + vigencia + configuración activa + entorno (`demo` / `dev-real` / `prod-real`) + elección manual del usuario cuando existan alternativas.
- [ ] Guardar `providerId`, `adapterVersion`, `mode`, `cityId` y referencias externas opacas en cada sesión.
- [ ] Restringir dominios y esquemas HTTP por política explícita de cada adaptador; impedir que la configuración remota convierta la app en un cliente HTTP arbitrario.
- [ ] Implementar lectura de **configuración remota declarativa versionada sobre HTTPS + `ETag`** con caché local, `minimumSdkVersion` e interruptores separados (`newSessionsEnabled`, `extensionsEnabled`, `queriesEnabled`, `devProvidersEnabled`).
- [ ] Si la configuración caduca o deshabilita nuevas compras, bloquear `START` real pero seguir permitiendo consultar sesiones activas existentes.
- *(La firma criptográfica asimétrica de `RemoteConfig` con clave pública, rotación y revocación se pospone a Fase 4 antes de la publicación pública).*

### 3.3. Dominio y almacenamiento local

Alineado con el modelo multi-ciudad ([APARCAO-API-DISCOVERY.md §4.2](./research/API-DISCOVERY.md)) y tomando **APDS 4.1** como referencia de vocabulario sin sobre-implementar el estándar:

| Entidad | Campos esenciales e invariantes |
|---|---|
| `City` | ID, municipio, zona horaria IANA (`Europe/Madrid`), vigencia y catálogo activo |
| `ProviderBinding` | Relación ciudad/zona ↔ proveedor, modo, flujo y vigencia (permite migración de concesión sin perder historial) |
| `ParkingZone` / `ParkingSegment` / `ParkingMeter` | `sourceId` con namespace + `localZoneCode` transaccional separado, geometría GeoJSON WGS84, tipo de regulación (valor original preservado), `capacity` (no confundir con disponibilidad) |
| `Vehicle` | ID local, país, matrícula normalizada, alias, `environmentalBadge` opcional (ZBE Madrid), origen (`local` / `aparcao_sync` / `provider`) |
| `ParkingRight` | Elegibilidad o tipo de derecho (`visitor`, `resident`, `commercial_dum`, etc.) |
| `Tariff` / `Quote` | Código original de tarifa (sin enums rígidos universales), tramos `timeSteps`, desglose (`base`, `fee`, `tax`, `total`, `refund`), caducidad |
| `Authorization` | Resultado de `prepare` / permiso previo; no es prueba de pago ni ticket válido |
| `ParkingSession` / `Ticket` | Derecho confirmado por operador, vehículo, operador, ámbito (`demo`/`real`), inicio, fin confirmado o fin máximo (`start-stop`), referencia opaca |
| `Payment` / `Settlement` | Separado del ticket: importe retenido (`PREAUTHORIZED`), capturado (`CAPTURED`), liquidado (`SETTLED`), retención liberada (`HOLD_RELEASED`), reembolso (`REFUNDED`) |
| `Notice` | Denuncia/aviso susceptible de anulación, importe y estado |
| `Operation` | ID local, `idempotencyKey`, hash de intención, tipo, estado, correlación, timestamps |
| `AuthLink` | Metadatos locales/sincronizables de qué proveedor está vinculado; **secretos (`mui`, tokens) solo en `SecureStore`** |

- [ ] Implementar SQLite (`expo-sqlite`) con migraciones versionadas y transacciones para datos locales.
- [ ] Persistir la intención (`Operation`) antes de enviar cualquier mutación.
- [ ] Usar unidades menores enteras (céntimos EUR) y UTC ISO 8601 para instantes, aplicando reglas horarias con `Europe/Madrid`.
- [ ] Separar tajantemente registros de entorno `demo` y `real`.
- [ ] No persistir coordenadas GPS precisas por defecto ni registrar matrículas completas o tokens en logs/telemetría.

### 3.4. Estados, idempotencia y recuperación

```mermaid
stateDiagram-v2
  [*] --> Created
  Created --> Preparing
  Preparing --> Prepared: opciones / tramos / quote
  Prepared --> ConfirmPending: usuario acepta
  ConfirmPending --> Active: derecho confirmado
  ConfirmPending --> ActionRequired: pago / Redsys / OAuth
  ActionRequired --> ConfirmPending: re-consulta estado
  ConfirmPending --> Rejected: rechazo definitivo
  ConfirmPending --> Unknown: timeout / respuesta incierta
  Unknown --> Active: reconciliación confirma ticket
  Unknown --> Rejected: reconciliación confirma rechazo
  Active --> ExtendPending
  ExtendPending --> Active: confirmado o rechazo sin alterar vigencia previa
  ExtendPending --> Unknown: resultado incierto
  Active --> StopPending
  StopPending --> Ended: fin confirmado (reembolso / liquidación aparte)
  StopPending --> Active: cierre rechazado
  StopPending --> Unknown: resultado incierto
  Active --> Expired: fin de vigencia conocida
```

- [ ] **Estado financiero separado (`PaymentStatus`):** `NOT_REQUIRED`, `BALANCE_DEDUCTED`, `PREAUTHORIZED`, `HOLD_RELEASED`, `PENDING`, `CAPTURED`, `SETTLED`, `REFUND_PENDING`, `REFUNDED`, `FAILED`, `UNKNOWN`.
- [ ] **Doble estrategia de recuperación ante timeout (`Unknown`):**
  - *Operadores con idempotencia nativa:* consultar `lookupOperation(operationId)` y solo reintentar si el contrato garantiza deduplicación.
  - *Operadores legacy sin `idempotencyKey` (como Zaragoza OPS, donde `ConfirmParkingOperationJSON` solo devuelve un entero `r`):* **nunca reenviar ciegamente la confirmación**; consultar inmediatamente `getActiveSessions(vehicle)` (`QueryParkingStatusJSON`) y `getHistory` (`QueryUserOperationsJSON`) contrastando ventana temporal, sector e importe antes de ofrecer reintento manual.
- [ ] Bloquear dobles pulsaciones y operaciones locales conflictivas por matrícula/sesión.
- [ ] Recuperar operaciones pendientes o desconocidas al abrir/reanudar la app con backoff y jitter.
- [ ] Errores normalizados: `UNSUPPORTED_CAPABILITY`, `AUTH_REQUIRED`, `INSUFFICIENT_BALANCE`, `QUOTE_EXPIRED`, `ZONE_UNKNOWN`, `RATE_LIMITED`, `OFFLINE`, `OUTCOME_UNKNOWN`.

### 3.5. Auth y seguridad del SDK

- [ ] Modelar `ProviderAuth` con variantes explícitas:
  - `none` (consulta pública / sandbox)
  - `oauth_pkce` (OAuth 2.0 Authorization Code + PKCE en navegador del sistema cuando el operador lo admita)
  - `credentials_session` (para operadores legacy como Zaragoza OPS en builds dev/privadas: solicita usuario/contraseña solo en el flujo de login, **descarta la contraseña inmediatamente** y guarda únicamente el `mui` en `SecureStore`)
  - `proxy_session` (autenticado vía cuenta de Aparcao contra backend `.NET`)
  - `external_only`
- [ ] **Aislamiento de credenciales:** los tokens/`mui` de operadores se guardan por `(aparcaoUserId | 'guest', providerId)` exclusivamente en `SecureStore` (Keychain/Keystore). Al cerrar sesión en Aparcao o desvincular un proveedor, limpiar sus claves locales.
- [ ] **Política de transporte TLS:** verificación TLS estricta habilitada siempre por defecto. Para el adaptador dev `zaragoza-ops` (cuyo servidor OPS en [HANDOFF.md](./research/zaragoza/HANDOFF.md) escucha en HTTP plano), permitir excepción de cleartext **estrictamente acotada al host/puerto del adaptador y compilada solo en perfiles `dev`/`personal`** (bloqueada por CI en builds `release`/tienda).
- [ ] Redactar tokens, `mui`, `ah`, matrículas, GPS y datos de pago de logs y crash reports.

### 3.6. Sandbox multi-flujo y testkit

- [ ] **Perfil 1 — `sandbox-ops` (Zaragoza-like):** tramos discretos (`TIME_STEPS`), saldo prepago ficticio con recarga externa simulada, `STOP_PREVIEW` con devolución de saldo, plazas libres ficticias, multas ficticias y confirmación sin `idempotencyKey` nativa (solo entero de resultado + reconciliación por estado de matrícula).
- [ ] **Perfil 2 — `sandbox-start-stop` (Barcelona-like):** inicio sin duración fija, preautorización ficticia del máximo, fin anticipado con `Settlement` final y liberación de retención.
- [ ] **Perfil 3 — `sandbox-prepaid-strict` (Madrid-like):** `prepare`/`confirm` con caducidad corta de autorización, tarifas múltiples y anulación de denuncia.
- [ ] **Adaptador `external`:** redirección validada sin marcar éxito al regresar.
- [ ] **Inyección de fallos en `provider-testkit`:** doble pulsación, timeout antes/después de confirmar (con y sin idempotencia nativa), cierre de app durante recarga/checkout, saldo insuficiente, cambio de precio, expiración de sesión/token y rechazo definitivo.
- [ ] Smoke tests con SQLite y `SecureStore` reales en Android e iOS.

### 3.7. Calendario y puerta G2

| Semana | Trabajo | Entregable |
|---|---|---|
| 1 | Monorepo pnpm, `research/`, contratos `prepare`/`confirm` + `ParkingMapProvider`, puertos, ADRs, CI y app esqueleto | SDK v0.1 inicial |
| 2 | Registry, resolver, `sandbox-ops` (tramos, saldo, reembolso, plazas, multas) y `sandbox-start-stop` | Demo multi-flujo local |
| 3 | Persistencia SQLite, `SecureStore`, estados + reconciliación sin idempotencia, `ProviderAuth`, config HTTP+ETag | Recuperación tras reinicio |
| 4 | `provider-testkit` (fallos e inyección), perfil `sandbox-prepaid-strict`, `external`, smoke tests móvil | SDK validado (G2) |

**Aceptación G2:**

- [ ] App demo funciona sin backend ni conexión tras instalarse.
- [ ] Los 3 perfiles (`sandbox-ops`, `sandbox-start-stop`, `sandbox-prepaid-strict`) y `external` superan el `provider-testkit` sin cambios en la UI.
- [ ] Un timeout posterior a la confirmación (incluso sin `idempotencyKey` nativa) reconcilia consultando estado activo y no duplica la sesión.
- [ ] Estados de ticket (`Active`/`Ended`/`Unknown`) y pago (`PREAUTHORIZED`/`BALANCE_DEDUCTED`/`REFUNDED`/`SETTLED`) están separados y probados.
- [ ] CI verde (≥80 % cobertura de ramas en `parking-sdk` + detección de secretos).

---

## 4. Fase 3 — MVP Zaragoza, UX map-first, backend .NET 10 y adaptador dev

**Objetivo:** entregar la app real de Zaragoza con experiencia *map-first* ([concepto.svg](./concepto.svg)), cuenta central de Aparcao + sincronización en .NET 10, catálogo geográfico reproyectado en PostGIS, modo demo seguro para beta pública y adaptador `provider-zaragoza` operativo en builds personales/dev.

### 4.1. Aplicación móvil P0 (Map-first alineada con `concepto.svg`)

En lugar de un flujo multipaso fragmentado, la app pivota sobre una **pantalla principal de mapa + Bottom Sheet contextual** ([concepto.svg](./concepto.svg)):

| Superficie | Función |
|---|---|
| **Pantalla principal (Mapa)** | Header flotante (`aparcao.` + selector de ciudad `Zaragoza ⌄` + acceso a menú/cuenta), polígonos/vías de zonas reguladas (azul/naranja), ubicación opcional + botón `GPS`, toggle de capa **Plazas libres** (si `FREE_SPACES`), atribución cartográfica y banner visible cuando el entorno es `demo` |
| **Bottom Sheet — Modo Aparcar** | Zona detectada o seleccionada manualmente (`ESTÁS EN Zona azul` + badge `ESRO` + selector de tarifa si hay varias), tarjeta de matrícula (`1234 ABC` + botón `Cambiar`), selector de duración con tramos (`− 1 h 00 min +`) y **precio en vivo**, **saldo disponible del operador** (con acceso a recargar si `BALANCE`/`RECHARGE`) y CTA `Aparcar ahora` |
| **Bottom Sheet — Modo Sesión Activa** | Sustituye el formulario cuando hay ticket activo: matrícula, zona, hora fin confirmada (o tiempo transcurrido en `start-stop`), cuenta atrás, botón `Ampliar` (tramos adicionales) y botón `Parar` (mostrando primero `STOP_PREVIEW` con reembolso o liquidación estimada) |
| **Navegación secundaria ligera (modales / drawer)** | **Vehículos** (alta/edición/sync con cuenta Aparcao y opcional con perfil del operador), **Historial y recibos**, **Cuenta Aparcao y Proveedores vinculados** (login/registro Aparcao, estado de vínculo por operador, botón vincular/desvincular en `SecureStore`), **Denuncias/Multas** (consultar importe y anular si `CANCEL_NOTICE`), **Ajustes y privacidad** (borrado local/cuenta, avisos, entorno) |

- [ ] **Modo invitado local:** permitir explorar mapa, catálogo y modo demo sin crear cuenta de Aparcao; al registrarse o iniciar sesión, ofrecer migrar los vehículos locales a la cuenta.
- [ ] **Confirmación manual de zona:** nunca cobrar basándose solo en GPS; resaltar la vía/zona seleccionada y advertir que prevalece la señalización física.
- [ ] **Banner inconfundible en demo:** *«Simulación: no genera un ticket válido ni autoriza el estacionamiento»*, desactivado únicamente en sesiones reales confirmadas.
- [ ] **Mostrar solo capacidades activas:** ocultar saldo/recarga, plazas libres o multas cuando el proveedor de la ciudad no declare esa capacidad.
- [ ] **Avisos locales de expiración confirmada:** reprogramar o cancelar al ampliar/parar sesión (sin garantizar entrega del SO).
- [ ] Accesibilidad (tamaños de texto, contraste, lector de pantalla) e internacionalización inicial en español.

### 4.2. Datos geográficos de Zaragoza (y preparación multi-ciudad)

Hallazgos incorporados de [APARCAO-API-DISCOVERY.md §2.1](./research/API-DISCOVERY.md) y [HANDOFF.md](./research/zaragoza/HANDOFF.md#L586-L593):

| Fuente Zaragoza | Formato / CRS | Hallazgo clave y uso |
|---|---|---|
| `https://www.zaragoza.es/trafico/estacionamiento/vias_estacionamiento_regulado_UTM30N_ETRS89.json` | JSON / **UTM30N ETRS89 (`EPSG:25830`)** | Usado por la app oficial; **requiere reproyección obligatoria a `EPSG:4326` (WGS84)** en PostGIS antes de publicar a MapLibre |
| `https://idezar-sig.zaragoza.es/servicios/geoserver/ogc/features/v1/collections/MU1_zonas_reguladas/` | OGC API Features / GeoJSON | Zonas (`fid`, `NUMERO_ZONA`, `NOMBRE_ZONA`, `geom` MultiPolygon); comprobar endpoints `/items` y vigencia |
| `https://zaragoza.es/web/espacio-de-datos/servicio/catalogo/332` | Catálogo municipal | **Atención:** marcado como **finalizado** (última actualización 15/07/2025). Mostrar siempre fuente y fecha; no presentar como inventario vigente garantizado ni ocupación en tiempo real |
| IDEZar WMS-C (`idezar.zaragoza.es/...`) | WMS-C raster | Solo referencia secundaria; el mapa base de Aparcao usará MapLibre + teselas vectoriales multi-ciudad |

- [ ] Implementar importador en .NET 10 + PostGIS/NetTopologySuite para ingestar `vias_estacionamiento_regulado_UTM30N_ETRS89.json` y OGC `MU1_zonas_reguladas`, validando geometrías, deduplicando y **reproyectando `EPSG:25830` → `EPSG:4326`** con índices GiST.
- [ ] Mantener tabla de equivalencia explícita entre IDs geográficos (`sourceId` con namespace) y códigos de sector/zona transaccionales (`localZoneCode` / `parkingSector`), preparada para el cambio de concesión del expediente `0029293-25`.
- [ ] Publicar snapshot compacto y versionado por ciudad con `ETag` para caché offline en móvil y consulta por `bbox`.
- [ ] Mostrar siempre origen y fecha de actualización del catálogo en la UI y permitir rollback de importaciones.
- *(Base multi-ciudad: el mismo modelo `Catalog` soportará en Fase 4+ los adaptadores de ArcGIS MapServer paginado para Madrid y datasets separados tramos/horarios/tarifas/colores para Barcelona).*

### 4.3. Backend .NET 10 (Monolito modular práctico)

El backend no duplica el SDK en C#: aporta identidad central, sincronización no sensible, catálogo geográfico y configuración remota; las integraciones proxy/persistentes se reservan para Fase 4.

| Módulo | Prioridad | Función |
|---|---|---|
| **Identity** | **P0 (Fase 3)** | Cuenta central de Aparcao: ASP.NET Core Identity + JWT Bearer + Refresh Tokens rotables en PostgreSQL; eliminación de cuenta (`DELETE /v1/me`) |
| **Sync** | **P0 (Fase 3)** | Vehículos, preferencias de usuario y metadatos de proveedores vinculados (**nunca tokens, `mui` ni contraseñas de operadores**); control de versión y tombstones |
| **Catalog** | **P0 (Fase 3)** | Ingesta, reproyección (`EPSG:25830` → `4326`) en PostGIS, validación y publicación versionada de ciudades/zonas/tramos |
| **RemoteConfig** | **P0 (Fase 3)** | Configuración declarativa versionada por entorno sobre HTTPS + `ETag` + kill switches (firma criptográfica en Fase 4) |
| **Notifications** | P1 | Push solo si existe caso de uso justificado |
| **Integrations / Proxy** | Fase 4 | Acciones proxy tipadas y ejecutor persistente (p. ej. requisito de transmisión ≤3 min en Madrid CIM) |
| **Payments / Webhooks / Reconciliation** | Fase 4 condicional | Solo si un modelo autorizado lo requiere |

- [ ] Crear solución `Aparcao.slnx` fijando `net10.0` con capas `Domain` (sin EF/HTTP), `Application`, `Infrastructure`, `Api` e `Integrations`.
- [ ] Configurar EF Core 10 + Npgsql + PostGIS + migraciones revisadas + Docker Compose local.
- [ ] Publicar OpenAPI versionado, generar `packages/api-client` y comprobar breaking changes en CI.
- [ ] Aplicar autorización por recurso en todos los endpoints `/v1/me/*`, rate limiting, Problem Details, health checks, OpenTelemetry y redacción de logs.
- [ ] Garantizar por contrato y pruebas que ningún endpoint de `Sync` acepta ni almacena credenciales, contraseñas ni `mui`/tokens de terceros.

### 4.4. API propuesta

| Método y ruta | Fase | Uso |
|---|---|---|
| `POST /v1/auth/register` | 3 (P0) | Alta de cuenta Aparcao (email + contraseña) |
| `POST /v1/auth/login` | 3 (P0) | Emisión de JWT + Refresh Token |
| `POST /v1/auth/refresh` | 3 (P0) | Rotación de Refresh Token |
| `POST /v1/auth/logout` | 3 (P0) | Revocación de Refresh Token |
| `GET /v1/me` / `DELETE /v1/me` | 3 (P0) | Perfil Aparcao y solicitud de borrado completo |
| `GET /v1/me/vehicles` | 3 (P0) | Vehículos sincronizados |
| `PUT /v1/me/vehicles/{id}` | 3 (P0) | Upsert de vehículo con control de versión |
| `DELETE /v1/me/vehicles/{id}` | 3 (P0) | Borrado con tombstone |
| `GET /v1/me/providers` | 3 (P0) | Lista de proveedores vinculados (solo metadatos: `providerId`, `cityId`, estado, fecha; **sin tokens ni `mui`**) |
| `PUT /v1/me/providers/{providerId}` | 3 (P0) | Registrar/actualizar estado de vínculo (sin secretos) |
| `DELETE /v1/me/providers/{providerId}` | 3 (P0) | Eliminar vínculo de proveedor en la cuenta |
| `GET /v1/config` | 3 (P0) | Configuración versionada por entorno + `ETag` (firmada en Fase 4) |
| `GET /v1/cities` | 3 (P0) | Cobertura, vigencia y modos habilitados |
| `GET /v1/cities/{id}/zones?bbox=...` | 3 (P0) | Consulta espacial de zonas/vías en WGS84 |
| `GET /v1/cities/{id}/catalog` | 3 (P0) | Snapshot versionado compacto para caché móvil |
| `GET /v1/zones/{id}` | 3 (P0) | Reglas, tarifas de referencia, fuente y vigencia |
| `POST /v1/proxy/{providerId}/*` | 4 (proxy) | Operaciones tipadas de servidor cuando un operador exija proxy |
| `GET /v1/operations/{id}` | 4 (proxy) | Estado de operación durable en servidor |
| `POST /v1/webhooks/{source}` | 4 (condicional) | Eventos autenticados y deduplicados |

### 4.5. Spike de verificación OPS y adaptador dev `provider-zaragoza`

Antes de escribir código del adaptador dev de Zaragoza ([HANDOFF.md](./research/zaragoza/HANDOFF.md)), se ejecuta un spike acotado para pasar las hipótesis del análisis estático a evidencia verificada (`V`):

- [ ] **ZGZ-00 — Spike técnico de verificación OPS (solo entorno personal/pruebas):**
  - Confirmar disponibilidad actual del host `OPSUserWebServicesGeosLab` y `OPSWebServicesGeosLab`.
  - Documentar en `research/zaragoza/ops-verification.md` (sin commitear credenciales ni secretos en el repo): algoritmo exacto de `ah` (`authHash`), formato de `Authorization: Basic`, unidades reales de importes (céntimos vs euros), formato exacto de fechas (`d`, `di`, `df`, `d1`, `d2`), obligatoriedad de campos opcionales y tabla de códigos de respuesta enteros `r`.
  - Verificar correspondencia entre códigos de sector (`g` / `zo`) y las geometrías de `vias_estacionamiento_regulado_UTM30N_ETRS89.json` / `MU1_zonas_reguladas`.
  - Verificar el comportamiento real de `QueryParkingStatusJSON` y `QueryUserOperationsJSON` tras una confirmación para garantizar reconciliación segura sin `idempotencyKey`.
- [ ] **ZGZ-01 — Paquete `packages/parking-providers/zaragoza-ops` (habilitado solo en builds dev/personales):**
  - Compilación y activación condicionadas a flag de entorno `dev`/`personal`; excluido de builds públicas/tiendas hasta superar G4.0.
  - Implementar `ProviderAuth` (`credentials_session`: login vía `LoginUserJSON`, guardar solo `mui` en `SecureStore`, nunca contraseña).
  - Implementar `prepare`/`confirm` para iniciar (`QueryParkingOperationWithTimeStepsJSON` → `ConfirmParkingOperationJSON`), ampliar, parar con reembolso (`QueryUnParkingOperationJSON` → `ConfirmUnParkingOperationJSON`) y anular denuncia (`QueryFinePaymentQuantityJSON` → `ConfirmFinePaymentJSON`).
  - Implementar `getBalance` (`QueryUserCreditJSON`), `startRecharge` (`RechargeUserCreditJSON` → acción externa Redsys sin afirmar éxito por callback), `getFreeSpaces` (`QueryFreeSpacesJSON`), `getProviderVehicles` (`QueryUserJSON`), `getActiveSessions` (`QueryParkingStatusJSON`) y `getHistory` (`QueryUserOperationsJSON`).
  - Pasar el `provider-testkit` contra fixtures grabadas y pruebas controladas.

### 4.6. Privacidad, funcionamiento offline y beta

- [ ] Caché local de catálogo con antigüedad visible; mapa y demo operativos sin conexión.
- [ ] Modo real offline: mostrar última vigencia confirmada, bloquear mutaciones y explicar claramente que no se ha emitido ni ampliado ningún ticket.
- [ ] Sincronización segura al iniciar/cerrar sesión: resolución de conflictos por versión en vehículos, limpieza de tokens/`mui` de `SecureStore` al cerrar sesión o desvincular.
- [ ] Permisos mínimos (sin ubicación en segundo plano por defecto), política de privacidad, inventario de tratamientos y prueba de backups/restauración en staging.
- [ ] Beta privada pública **solo en modo `sandbox` + catálogo verificable**; builds dev personales separadas para pruebas internas de `zaragoza-ops`.

### 4.7. Calendario y puerta G3

| Semana | Trabajo | Entregable |
|---|---|---|
| 1 | Solución .NET 10, PostgreSQL/PostGIS, ASP.NET Identity + JWT/Refresh, esqueleto UI Map-first | Auth Aparcao + App base |
| 2 | Importador Zaragoza (`EPSG:25830` → `4326` + OGC), endpoints `Catalog` y mapa MapLibre | Mapa real Zaragoza con fuente/fecha |
| 3 | Endpoints `Sync` (`/v1/me/vehicles`, `/v1/me/providers`), `RemoteConfig` (HTTPS+ETag), modo invitado + migración | Cuenta central + vehículos sincronizados |
| 4 | Bottom Sheet completo (`concepto.svg`): tramos, precio, saldo, sesión activa, reembolso, plazas libres y multas sobre `sandbox-ops` | Flujo E2E demo completo |
| 5 | Spike `ZGZ-00` (verificación OPS) + implementación inicial `ZGZ-01` (`zaragoza-ops` en build dev) | Primer flujo real en entorno dev personal |
| 6 | Completar `ZGZ-01` (reconciliación, Redsys externo, plazas, multas), historial, avisos, accesibilidad y privacidad | Candidata G3 |
| 7 | E2E en Android/iOS reales, pruebas de desconexión/reinicio, staging y beta privada (modo demo público) | Beta Zaragoza (G3) |

**Aceptación G3:**

- [ ] Android e iOS reales completan el flujo en 1 pantalla (mapa + Bottom Sheet) para demo/sandbox, incluyendo ampliar, `STOP_PREVIEW` + parar, plazas libres, multas e historial.
- [ ] Cuenta Aparcao (registro, login, refresh, logout, `DELETE /v1/me`) y modo invitado funcionan correctamente; vehículos y lista de proveedores vinculados se sincronizan sin enviar nunca tokens ni `mui` al backend.
- [ ] Catálogo de Zaragoza reproyectado (`EPSG:25830` → `4326`) con fuente y fecha visibles; el flujo demo sigue operativo si cae el backend.
- [ ] En build pública/beta es imposible ejecutar `zaragoza-ops` ni realizar cobros reales; en build dev personal `zaragoza-ops` pasa reconciliación tras timeout sin duplicar sesiones.
- [ ] OpenAPI sincronizado con `api-client`, pruebas de autorización por recurso en verde y backups probados.

---

## 5. Fase 4 — Producción pública, G4.0, seguridad endurecida y expansión

**Objetivo:** llevar Aparcao a publicación pública en tiendas con operadores oficialmente autorizados y homologados, endureciendo la seguridad operativa y escalando a una segunda ciudad (Madrid o Barcelona).

### 5.1. Puerta G4.0: requisitos obligatorios para publicación pública

- [ ] **Zaragoza:** confirmar concesionaria vigente y evolución del expediente `0029293-25` / reglamento ATER; obtener autorización escrita, API oficial (con HTTPS), sandbox, homologación y condiciones de uso de datos/marca.
- [ ] **Madrid (en paralelo desde discovery):** solicitar dosier CIM/SER a `pagomovilser@madmovilidad.es`, validar OpenAPI vigente, OAuth 2.0, requisitos ANM 2025/22 (plazo de 3 min, avisos, desglose) y preproducción.
- [ ] **Barcelona (en paralelo desde discovery):** contactar con BSM/AMB para condiciones de integración de terceros, modelo *Start & Stop*, preautorización y liquidación.
- [ ] Confirmar por escrito por operador: quién cobra, emite justificantes, liquida, devuelve, asume incidencias/sanciones y roles RGPD.
- [ ] Aprobar ADR-008 por operador eligiendo `direct`, `proxy` o `external` para producción pública.

Sin superar G4.0 para una ciudad, su tráfico público en tiendas permanece en modo `sandbox`/`external` + información geográfica autorizada.

### 5.2. Árbol de decisión de integración en producción

```mermaid
flowchart TD
  A[Operador y API autorizados - G4.0] --> B{Acceso transaccional permitido?}
  B -->|No| X[External o solo información]
  B -->|Sí| C{Cliente móvil público permitido, HTTPS y sin secretos globales?}
  C -->|No| P[Proxy .NET 10]
  C -->|Sí| D{Puede cumplir SLA/reconciliación sin ejecutor persistente? ej. 3 min Madrid}
  D -->|Sí| E[DirectProvider producción]
  D -->|No| P
  P --> F{Proxy cumple contrato, idempotencia y confirmación?}
  F -->|Sí| G[ProxyProvider .NET 10]
  F -->|No| X
```

### 5.3. Paso a producción de `DirectProvider` y `ProxyProvider` (.NET 10)

- **Para `DirectProvider` de producción:**
  - [ ] Eliminar cualquier excepción de transporte HTTP/cleartext de desarrollo; TLS estricto obligatorio.
  - [ ] Usar exclusivamente autenticación oficial autorizada (OAuth 2.0 + PKCE o mecanismo homologado); sin secretos compartidos en el binario.
  - [ ] Pasar homologación oficial y pruebas de contrato en sandbox del operador.
- **Para `ProxyProvider` (.NET 10) cuando sea necesario (p. ej., Madrid CIM por transmisión ≤3 min o secretos/mTLS de servidor):**
  - [ ] Cliente tipado en `Aparcao.Integrations` con gestión/rotación de secretos en servidor.
  - [ ] Endpoints `/v1/proxy/{providerId}/*` validando cuenta Aparcao, propietario, zona, cotización y capacidades en servidor.
  - [ ] Persistencia de operación e idempotencia con índice único `(account, provider, action, idempotencyKey)` + hash de payload.
  - [ ] Outbox transaccional + reconciliador persistente (`BackgroundService` con leases en PostgreSQL, backoff, límite de intentos y cola de revisión manual).
  - [ ] Webhooks con verificación de firma, ventana temporal anti-replay y deduplicación por evento.

### 5.4. Pagos y modelos de liquidación

| Modelo | Flujo financiero | Uso típico |
|---|---|---|
| **A — Operador / saldo** | Checkout, saldo o pasarela (p. ej. Redsys) gestionados por el operador | Zaragoza (saldo + Redsys), operadores con cuenta propia (preferente) |
| **B — PSP autorizado** | Preautorización/captura/liquidación/reembolso conforme a acuerdo legal | *Start & Stop* (Barcelona) o modelos que requieran PSP |
| **C — Externo** | Redirección validada a app/web oficial | Ciudades sin acceso transaccional |

- [ ] No almacenar PAN/CVV; usar checkout/tokenización aprobados y SCA.
- [ ] En *Start & Stop*, distinguir siempre importe retenido (`PREAUTHORIZED`), liquidación final (`SETTLED`) y liberación de retención (`HOLD_RELEASED` ≠ reembolso de cargo capturado).
- [ ] No confirmar nunca un ticket basándose únicamente en el retorno de un deep link, Redsys o éxito del PSP; confirmar siempre contra el canal autoritativo del operador.

### 5.5. Endurecimiento de seguridad, configuración firmada y reconciliación

- [ ] **Firma criptográfica de `RemoteConfig` (diferida desde Fase 2/3):** firmar el sobre canónico de `/v1/config` con clave asimétrica, verificar caducidad, firma, revisión anti-rollback y planificar rotación/revocación de claves públicas en el SDK antes de abrir tráfico real público.
- [ ] **Tabla de reconciliación y situaciones críticas:** timeout al confirmar (con y sin `idempotencyKey`), pago/saldo descontado sin ticket, ticket activo con cobro incierto, ampliación o cierre inciertos, cierre de app durante checkout Redsys, cambio de móvil, proveedor deshabilitado y expiración de config.
- [ ] **Pruebas obligatorias de producción:** E2E en sandbox oficial, fault injection de timeouts, concurrencia entre dispositivos, autorización cruzada entre cuentas Aparcao, config manipulada/caducada, rotación de tokens y pruebas de restauración de BD.
- [ ] Threat model (OWASP MASVS/ASVS), SBOM, revisión de tiendas (App Store / Google Play), evaluación legal/PCI/RGPD y panel mínimo de soporte/reconciliación si existe modo proxy.

### 5.6. Calendario condicionado y puerta G4 (Go/No-go)

| Semana | Trabajo | Entregable |
|---|---|---|
| 1 | G4.0, ADR-008, validación de contratos oficiales y acceso sandbox | Contrato oficial verificado (`V`) |
| 2–3 | Adaptador producción (`direct` o `proxy`), auth oficial y firma criptográfica de `RemoteConfig` | Flujo homologable |
| 4–5 | Checkout/liquidación, reconciliación, runbooks y pruebas de fallos | E2E en sandbox oficial |
| 6 | Auditoría de seguridad, cumplimiento tiendas y preparación de piloto | Candidata a homologación |
| 7–10 | Homologación externa, piloto controlado y preparación 2ª ciudad (Madrid/Barcelona) | Lanzamiento gradual |

**Puerta G4 — Go/No-go:**

- [ ] Acuerdo escrito y homologación del operador completados; tickets verificados en el sistema de control municipal.
- [ ] Cero fallos críticos de duplicación, cobro sin ticket o fuga de credenciales; reconciliación probada.
- [ ] `RemoteConfig` firmada y kill switch probado (detener nuevas compras sin ocultar tickets activos).
- [ ] Ninguna excepción HTTP/dev presente en builds de producción; revisión legal, privacidad y tiendas aprobadas.

---

## 6. Backlog transversal, discovery, ADRs y expansión

| ID | Épica | Prioridad | Fase | Depende de |
|---|---|---|---|---|
| `SDK-01` | Contratos `prepare`/`confirm`, `ParkingMapProvider` y puertos TS | P0 | 2 | — |
| `SDK-02` | Registry, resolver y matriz de capacidades/evidencia | P0 | 2 | `SDK-01` |
| `SDK-03` | Sandbox multi-flujo (`ops`, `start-stop`, `prepaid-strict`, `external`) | P0 | 2 | `SDK-01` |
| `SDK-04` | Persistencia SQLite, estados ticket/pago y reconciliación sin idempotencia | P0 | 2 | `SDK-01` |
| `SDK-05` | `ProviderAuth` (`oauth_pkce`, `credentials_session`), `SecureStore` y navegación externa | P0 | 2 | `SDK-01` |
| `SDK-06` | `provider-testkit` multi-flujo e inyección de fallos | P0 | 2 | `SDK-02/03/04` |
| `SDK-07` | Lectura de `RemoteConfig` versionada (HTTPS + `ETag` + kill switches) | P0 | 2 | `SDK-02` |
| `API-01` | Solución .NET 10, PostgreSQL/PostGIS, CI y OpenAPI → `api-client` | P0 | 3 | — |
| `API-02` | **Identity** (ASP.NET Identity + JWT/Refresh) y **Sync** (vehículos, prefs, vínculos sin tokens) | **P0** | 3 | `API-01` |
| `CAT-01` | Importador Zaragoza (`EPSG:25830` → `4326` + OGC `MU1_zonas_reguladas`) y snapshot | P0 | 3 | `API-01` |
| `CFG-01` | Publicación `GET /v1/config` versionada con `ETag` y entornos | P0 | 3 | `API-01`, `SDK-07` |
| `APP-01` | UI Map-first + Bottom Sheet ([concepto.svg](./concepto.svg)), MapLibre y modo invitado | P0 | 3 | `SDK-01`, `CAT-01` |
| `APP-02` | Flujo completo tramos, saldo, sesión activa, reembolso, plazas libres, multas e historial | P0 | 3 | `SDK-03/04`, `APP-01`, `API-02` |
| `ZGZ-00` | Spike de verificación viva de endpoints OPS ([HANDOFF.md](./research/zaragoza/HANDOFF.md)) | P0 | 3 (dev) | — |
| `ZGZ-01` | Adaptador `zaragoza-ops` habilitado solo en builds dev/personales | P0 | 3 (dev) | `ZGZ-00`, `SDK-05`, `APP-02` |
| `DISC-01` | Discovery continuo: solicitudes oficiales Madrid/Zaragoza/Barcelona y matriz `CAPABILITIES.md` | P0 | 2–3 | — |
| `DISC-02` | Validación fuentes cartográficas Madrid (ArcGIS) y Barcelona (Open Data BCN) + mapeo APDS 4.1 | P1 | 3 | `DISC-01` |
| `SEC-01` | Threat model, privacidad y pruebas de autorización/aislamiento | P0 | 2–4 | — |
| `OPS-01` | Observabilidad, staging, backups y beta privada (modo demo) | P0 | 3 | `API-01/02`, `APP-02` |
| `CFG-02` | Firma criptográfica asimétrica de `RemoteConfig`, anti-rollback y rotación de claves | P0 | 4 | `CFG-01` |
| `INT-01` | Acceso oficial, G4.0 y homologación (Zaragoza / Madrid / Barcelona) | P0 | 4 | `DISC-01`, operador |
| `INT-02` | Adaptador producción (`direct` o `proxy` .NET con ejecutor persistente) | P0 | 4 | `INT-01`, G2, G3 |
| `PAY-01` | Checkout/liquidación oficial y reconciliación financiera | P0 | 4 | `INT-01/02` |
| `REL-01` | Piloto controlado, tiendas y lanzamiento gradual + 2ª ciudad | P0 | 4 | G4 |

### 6.1. Backlog de discovery multi-ciudad (paralelo a Fases 2–3)

Extraído de [APARCAO-API-DISCOVERY.md §7](./research/API-DISCOVERY.md):

- [ ] **Madrid:** solicitar dosier y especificación REST CIM/SER vigente a `pagomovilser@madmovilidad.es`; guardar metadatos y muestras pequeñas de ArcGIS MapServer (capas 3, 4, 5, 14, 60–62) validando paginación ≤2.000 registros y `outSR=4326`.
- [ ] **Zaragoza:** verificar endpoints OGC (`MU1_zonas_reguladas`), contraste de vigencia frente al catálogo 332 (finalizado 15/07/2025) y seguimiento del expediente `0029293-25` / concesión ATER.
- [ ] **Barcelona:** consultar a BSM/AMB sobre integración de terceros (*Start & Stop* y liquidación) y validar las 4 distribuciones Open Data BCN (tramos, horarios, tarifas, colores) y sus claves de unión.
- [ ] **Matriz y estándar:** mantener `research/CAPABILITIES.md` con niveles de evidencia (`D/F/H/P/?/V`) separando observado vs autorizado, fijar versión de **APDS 4.1** en `research/apds/mapping.md` y ampliar el estudio a Valencia y operadores multi-ciudad (Telpark, EasyPark, ElParking) para evitar sesgos locales.

### 6.2. ADRs mínimos

- **ADR-001:** SDK compilado en móvil, separación `ParkingMapProvider`/`ParkingProvider` y enfoque híbrido pragmático (dev vs G4.0 público).
- **ADR-002:** Contrato `prepare`/`confirm`, modelos de cobro (`prepaid`, `prepaid-with-refund`, `start-stop`) y puertos inyectables.
- **ADR-003:** Registro por proveedor, binding por ciudad/vigencia y matriz de capacidades con evidencia.
- **ADR-004:** Persistencia local SQLite, estados separados ticket/pago y reconciliación sin `idempotencyKey` nativa.
- **ADR-005:** Configuración remota versionada (HTTPS + `ETag` en F2/F3; firma criptográfica + rotación en F4).
- **ADR-006:** Backend .NET 10 monolito modular, OpenAPI codegen y PostgreSQL/PostGIS (`EPSG:25830` → `4326`).
- **ADR-007:** Cuenta central de Aparcao (ASP.NET Identity + JWT/Refresh + modo invitado) y bóveda local exclusiva en `SecureStore` para tokens/`mui` de operadores.
- **ADR-008:** Selección de integración real de producción (`direct`/`proxy`/`external`) y modelo de pago/ejecución persistente por operador (pendiente de G4.0).

### 6.3. Métricas iniciales

Medir por proveedor, ciudad y entorno (`demo` / `dev-real` / `prod-real`) sin enviar GPS preciso, matrículas completas, `mui` ni tokens a telemetría:

- Tasa de operaciones confirmadas / rechazadas / desconocidas y tiempo de resolución de `Unknown`.
- Duplicados y discrepancias ticket-pago (objetivo en pruebas: cero duplicados).
- Latencia de `prepare` (tramos/cotización) y `confirm`, fallos de auth/re-vínculo, frescura del catálogo geográfico y sesiones sin crash.

### 6.4. Riesgos

| Riesgo | Mitigación |
|---|---|
| Protocolo OPS de Zaragoza en HTTP plano y sin autorización formal | Aislar `zaragoza-ops` a builds dev/personales con flag exclusivo; TLS obligatorio y G4.0 obligatoria para cualquier build pública/tienda |
| Cambio de concesión en Zaragoza (expediente `0029293-25`) | Separar IDs geográficos y transaccionales; bindings versionados por vigencia que permiten cambiar de adaptador sin perder historial |
| Catálogo 332 de Zaragoza finalizado (15/07/2025) | Contrastar con OGC y JSON de vías vigente, mostrar siempre fuente/fecha y exigir confirmación manual de zona |
| Ausencia de `idempotencyKey` nativa en OPS | Nunca reenviar `confirm` ciegamente tras timeout; reconciliar consultando estado por matrícula (`QueryParkingStatusJSON`) e historial reciente |
| Requisito de transmisión ≤3 min en Madrid CIM si Android mata la app | Diseñar el backend .NET 10 preparado para ejecutor persistente (`ProxyProvider` + outbox) en Fase 4 |
| Confusión entre retención bancaria (*Start & Stop*) y cargo/reembolso | Separar `Payment`/`Settlement` de `ParkingSession` y probar los 3 flujos en `provider-testkit` |
| Proyección incorrecta (`EPSG:25830` UTM30N vs WGS84) | Reproyección validada en PostGIS con pruebas espaciales automatizadas en puntos conocidos de Zaragoza |
| Fuga de credenciales o tokens de terceros | No persistir contraseñas; almacenar `mui`/tokens exclusivamente en `SecureStore` local y nunca sincronizarlos en el backend |
| Marca no disponible | Comprobar OEPM/TMview antes de publicación pública |

### 6.5. Definition of Done

- [ ] Código tipado, revisado, documentado y con pruebas unitarias/integración aplicables.
- [ ] Errores, offline, estados `Unknown`, privacidad y accesibilidad cubiertos.
- [ ] Contratos OpenAPI y esquemas Zod versionados; migraciones SQLite y EF Core probadas.
- [ ] Cero secretos, binarios `.apk`, contraseñas, `mui` o PII innecesaria en repo, backend de sync o logs.
- [ ] Separación verificada en CI: los flags/excepciones dev de `zaragoza-ops` no compilan en perfiles `release`/tienda.

### 6.6. Cómo añadir una ciudad nueva

1. Ejecutar discovery geográfico y transaccional y registrar evidencia (`D/F/H/P/?/V`) en `research/<ciudad>/` y `CAPABILITIES.md`.
2. Conectar o crear el `ParkingMapProvider` / importador PostGIS (OGC, ArcGIS o datasets abiertos) mapeando a WGS84 (`EPSG:4326`) y conservando IDs con namespace.
3. Reutilizar un `ParkingProvider` existente si comparte protocolo o crear un paquete nuevo bajo `packages/parking-providers/` que pase `provider-testkit`.
4. Definir la equivalencia entre zonas geográficas y códigos transaccionales y configurar el `ProviderBinding` por vigencia.
5. Validar cotización/tramos, confirmaciones, fallos y reconciliación en sandbox/entorno autorizado (G4.0 para publicación pública).
6. Activar gradualmente mediante `RemoteConfig` y mantener kill switch operativo.

---

## 7. Primer sprint — comenzar a programar

**Meta:** instalar una app demo *map-first* (fiel a [concepto.svg](./concepto.svg)) que ejecute el SDK localmente con el perfil `sandbox-ops` (tramos discretos, saldo ficticio, reembolso al parar y reconciliación sin idempotencia), sin depender aún del backend .NET ni de APIs externas.

- [x] **S1-01:** inicializar Git, `.gitignore` (excluyendo `.apk` y secretos), reorganizar `research/`, `pnpm` workspace, TypeScript estricto y Expo development build.
- [x] **S1-02:** crear paquetes `parking-sdk`, `sdk-react-native`, `parking-providers/sandbox`, `provider-testkit` y `ui`.
- [x] **S1-03:** escribir ADR-001/002 y los contratos v1 en Zod/TS (`ParkingMapProvider`, `ParkingProvider` con `prepare`/`confirm`, `ParkingFlow`, `TimeStepOption`, `Money`, `ParkingSession`, `PaymentStatus`, `ParkingOutcome`).
- [x] **S1-04:** implementar puertos (`Clock`, `OperationStore` SQLite, `SecureTokenStore`, `HttpTransport`), `ProviderRegistry` y `ProviderResolver`.
- [x] **S1-05:** implementar `sandbox-ops` con zonas ficticias de Zaragoza, tramos `− / +`, saldo prepago ficticio, `STOP_PREVIEW` con reembolso, plazas libres y multas ficticias.
- [x] **S1-06:** persistir intención y sesión en SQLite, bloquear dobles pulsaciones y probar recuperación tras reinicio y timeout sin `idempotencyKey` nativa.
- [x] **S1-07:** construir la pantalla demo Map-first + Bottom Sheet siguiendo [concepto.svg](./concepto.svg): zona (`ESRO`), matrícula (`Cambiar`), stepper `− 1 h 00 min +` con precio en vivo, saldo ficticio, CTA `Aparcar ahora`, transición a sesión activa (`Ampliar` / `Parar` con reembolso) y banner claro de simulación.
- [x] **S1-08:** escribir pruebas de éxito, rechazo, saldo insuficiente y timeout posterior a ejecución (sin duplicar sesión).
- [x] **S1-09:** configurar CI (lint, typecheck, unit tests y escaneo de secretos).
- [ ] **S1-10:** README con arranque local, arquitectura y ejecución del SDK sin servidor.

```bash
# Desde la raíz del repositorio
corepack enable
pnpm install
pnpm --filter @aparcao/parking-sdk test
pnpm --filter @aparcao/mobile start --dev-client
```

Al iniciar `API-01` (Fase 3), inicializar la solución .NET 10:

```bash
mkdir -p backend/src backend/tests
cd backend
dotnet new sln --name Aparcao --format slnx
dotnet new webapi -n Aparcao.Api -o src/Aparcao.Api -f net10.0
dotnet new classlib -n Aparcao.Domain -o src/Aparcao.Domain -f net10.0
dotnet new classlib -n Aparcao.Application -o src/Aparcao.Application -f net10.0
dotnet new classlib -n Aparcao.Infrastructure -o src/Aparcao.Infrastructure -f net10.0
dotnet new classlib -n Aparcao.Integrations -o src/Aparcao.Integrations -f net10.0
dotnet new xunit -n Aparcao.UnitTests -o tests/Aparcao.UnitTests -f net10.0
dotnet new xunit -n Aparcao.IntegrationTests -o tests/Aparcao.IntegrationTests -f net10.0
dotnet sln Aparcao.slnx add src/*/*.csproj tests/*/*.csproj
dotnet build Aparcao.slnx
dotnet test Aparcao.slnx
```

---

## 8. Decisiones cerradas, pendientes y restricciones para agentes de código

### Decisiones cerradas (v3.0)

- **Estrategia de integración:** enfoque híbrido pragmático (`zaragoza-ops` habilitable en builds personales/dev en Fase 3 tras `ZGZ-00`; G4.0 obligatoria para publicación pública y tiendas).
- **Cuenta central y seguridad de vínculos:** ASP.NET Core Identity + JWT + Refresh Tokens en PostgreSQL como P0 en Fase 3, con modo invitado local; tokens/`mui` de operadores almacenados exclusivamente en `SecureStore` del dispositivo (sin guardar contraseñas ni sincronizarlos en el backend).
- **Contrato del SDK:** separación `ParkingMapProvider` / `ParkingProvider`, patrón `prepare`/`confirm`, 3 modelos de cobro (`prepaid`, `prepaid-with-refund`, `start-stop`) y capacidades v1 incluyendo `TIME_STEPS`, `STOP_PREVIEW`, `BALANCE`/`RECHARGE`, `PROVIDER_VEHICLES`, `FREE_SPACES`, `CANCEL_NOTICE`/`LIST_NOTICES` y reconciliación sin idempotencia nativa.
- **Backend Fase 3 y cartografía:** Identity + Sync P0, PostGIS con reproyección `EPSG:25830` → `EPSG:4326` para Zaragoza, MapLibre + teselas vectoriales multi-ciudad y `RemoteConfig` HTTPS + `ETag` (firma criptográfica diferida a Fase 4).
- **UX principal:** *map-first* con Bottom Sheet contextual alineado con [concepto.svg](./concepto.svg) y navegación secundaria ligera.

### Pendientes

- Verificación en vivo de OPS (`ZGZ-00`: disponibilidad, unidades, fechas, códigos `r` y `ah`) y contraste de vigencia cartográfica de Zaragoza (`MU1_zonas_reguladas` vs `vias_estacionamiento_regulado_UTM30N_ETRS89.json`).
- Proveedor definitivo de teselas vectoriales comerciales, hosting, licencia open source del SDK y política detallada de retención de datos antes de beta pública.
- Acceso oficial, homologación y modelo de pagos definitivo por ciudad (G4.0: Zaragoza ATER/`0029293-25`, Madrid CIM/SER, Barcelona BSM/AMB).

### Restricciones para agentes de código

- No introducir dependencias del backend propio en el flujo demo ni en `@aparcao/parking-sdk`.
- No guardar contraseñas de operadores ni enviar `mui`/tokens de terceros a ningún endpoint de Aparcao.
- No incluir secretos, contraseñas ni binarios `.apk` en Git, ni compilar excepciones HTTP/dev en perfiles de release/tienda.
- No sustituir confirmación real por mocks, callbacks de Redsys/deep links ni `200 OK` genéricos; respetar la separación entre ticket y pago/liquidación.
- Trabajar por tareas pequeñas del backlog, actualizar checkboxes solo tras verificar pruebas y registrar cambios relevantes en ADRs.

**Siguiente hito:** G2 (Sprint 1 — núcleo del SDK con contratos v1 multi-ciudad, `sandbox-ops` y demo *map-first* fiel a [concepto.svg](./concepto.svg)).
