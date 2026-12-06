# Aparcao — Matriz de capacidades y evidencia

> **Estado:** línea base inicial (`S1-01`) consolidada a partir de [API-DISCOVERY.md](./API-DISCOVERY.md) y [HANDOFF.md](./zaragoza/HANDOFF.md).  
> **Regla crítica:** la **evidencia observada** (`D`/`F`/`H`/`P`/`?`/`V`) describe lo documentado en fuentes públicas o análisis estático. **No equivale a autorización comercial ni habilitación en producción pública (G4.0)**.

## Niveles de evidencia

| Código | Significado |
|---|---|
| `D` | Documentado en una fuente pública oficial |
| `F` | Funcionalidad documentada para usuarios; contrato de API desconocido |
| `H` | Referencia histórica, no necesariamente vigente |
| `P` | Propuesta de Aparcao o hipótesis pendiente de validar |
| `?` | No confirmado |
| `V` | Verificado mediante petición de prueba y respuesta registrada |

---

## 1. Capacidades cartográficas (`ParkingMapProvider`)

| Ciudad / Sistema | Fuente / Protocolo | CRS fuente | Normalización / Uso | Evidencia observada | Acceso / Licencia |
|---|---|---|---|---|---|
| **Zaragoza** — Vías reguladas | `vias_estacionamiento_regulado_UTM30N_ETRS89.json` | `EPSG:25830` (UTM30N ETRS89) | Reproyectar a `EPSG:4326` en PostGIS (`Catalog`) | `D` (APK / portal municipal) | Lectura pública; validar vigencia actual |
| **Zaragoza** — OGC `MU1_zonas_reguladas` | OGC API Features / WFS / WMS (`idezar-sig.zaragoza.es`) | GeoJSON / WFS | `localZoneCode` (`NUMERO_ZONA`), `displayName` (`NOMBRE_ZONA`), `MultiPolygon` | `D` | Lectura pública (`GET`); catálogo 332 marcado *finalizado* (15/07/2025) |
| **Zaragoza** — Mapa base IDEZar | WMS-C (`idezar.zaragoza.es`) | Raster tile | Referencia secundaria; Aparcao usa MapLibre + teselas vectoriales | `D` | No asumir uso comercial ilimitado |
| **Madrid** — Geoportal SER | ArcGIS MapServer (`sigma.madrid.es`, capas 3, 4, 5, 14, 60–62) | `EPSG:25830` (acepta `outSR=4326`) | Paginación ≤ 2.000 registros; `OBJECTID` no es ID de negocio | `D` | Consultas públicas de lectura |
| **Barcelona** — AREA / Open Data BCN | Descargas JSON/CSV/ZIP (tramos, horarios, tarifas, colores) | Varios | Datasets separados a unir por clave y fecha vigente | `D` | Licencias Open Data BCN por verificar |

---

## 2. Capacidades transaccionales (`ParkingProvider`)

> **Separación obligatoria:** distinguir siempre **evidencia técnica observada** de **acceso autorizado para producción**.

| Capacidad SDK | Zaragoza — OPS 1.6.1 ([HANDOFF.md](./zaragoza/HANDOFF.md)) | Zaragoza — ATER oficial ([API-DISCOVERY.md](./API-DISCOVERY.md)) | Madrid — CIM / SER (ANM 2025/22) | Barcelona — AREA / SMOU |
|---|---|---|---|---|
| **Modelo de flujo (`ParkingFlow`)** | `prepaid-with-refund` (`P` por verificar en `ZGZ-00`) | `prepaid` / `prepaid-with-refund` (`?`) | `prepaid` (`D`) | `start-stop` (`F`) |
| **Autenticación (`ProviderAuth`)** | `credentials_session` (`LoginUserJSON` → `mui`, Basic Auth + `ah`) — análisis estático APK | `?` (pendiente expediente `0029293-25`) | `oauth_pkce` / OAuth 2.0 (`D`, grant/scopes sin confirmar) | `?` (solicitar a BSM/AMB) |
| **Transporte** | HTTP plano (`http://81.47.179.119:5499`, `x-www-form-urlencoded`) — solo builds dev tras `ZGZ-00` | `?` | HTTPS REST síncrono (`D`) | `?` |
| **`TIME_STEPS` (tramos discretos)** | `QueryParkingOperationWithTimeStepsJSON` (`P` análisis estático) | `?` | `quote` / resultado de validación (`F`/`P`) | N/A en `start-stop` |
| **`START` (iniciar)** | `ConfirmParkingOperationJSON` (devuelve entero `r`) | `F` (título ATER) | `prepare` + `confirm` inserción (`D`) | `F` (con preautorización máxima) |
| **`EXTEND` (ampliar / sucesivo)** | Vía nueva operación / `QueryParkingOperation*` (`P`) | `F` (prolongación Z+M) | `D` (estacionamiento sucesivo) | `?` (según modalidad) |
| **`STOP_PREVIEW` + `STOP` (fin / reembolso)** | `QueryUnParkingOperationJSON` + `ConfirmUnParkingOperationJSON` (`P`) | `?` | `D` (validación + inserción desaparcado) | `F` (fin por tiempo efectivo + `Settlement`) |
| **`TICKET_LOOKUP` / `OPERATION_LOOKUP`** | `QueryParkingStatusJSON` (por matrícula) + `QueryUserOperationsJSON` (`P`) | `?` | `P` (requiere consulta operativa/reconciliación) | `?` |
| **Idempotencia nativa** | No observada en `ConfirmParkingOperationJSON` (`?`) | `?` | Por confirmar en dosier oficial (`?`) | `?` |
| **`BALANCE` / `RECHARGE`** | `QueryUserCreditJSON` + `RechargeUserCreditJSON` (Redsys externo, `P`) | `F` (pago tarjeta en web oficial) | No aplica saldo prepago municipal conocido | Preautorización bancaria / SMOU (`F`) |
| **`PROVIDER_VEHICLES`** | `QueryUserJSON` / `UpdateUserJSON` (`plates`, `P`) | `?` | Matrícula en operación (`D`) | Selección vehículo (`F`) |
| **`FREE_SPACES`** | `QueryFreeSpacesJSON` (`P` análisis estático; disponibilidad real sin confirmar) | `?` | No (`capacity` cartográfica ≠ plazas libres) | `?` |
| **`LIST_NOTICES` / `CANCEL_NOTICE`** | `QueryFinePaymentQuantityJSON` + `ConfirmFinePaymentJSON` (`P`) | `?` | `D` (validación + inserción anulación; listado `H`) | `?` en contrato revisado |
| **Restricciones críticas** | HTTP sin TLS, hash `ah` y unidades sin verificar (`ZGZ-00`) | Cambio de concesión (`0029293-25`) | Plazo transmisión ≤ 3 min; posible `ProxyProvider` `.NET 10` | Retención bancaria ≠ cargo capturado |
| **Acceso autorizado para producción (G4.0)** | **No autorizado** (uso exclusivo en builds dev/personales tras `ZGZ-00`) | **Pendiente** (solicitar a operador efectivo) | **Pendiente** (`pagomovilser@madmovilidad.es`) | **Pendiente** (consultar BSM/AMB) |

---

## 3. Criterios de promoción de evidencia

1. Ninguna capacidad de OPS pasa a `V` (verificada) hasta completarse y documentarse el spike **`ZGZ-00`** en `research/zaragoza/ops-verification.md` (sin incluir secretos ni credenciales).
2. Ninguna capacidad marcada como `D`, `F`, `P` o incluso `V` puede activarse en builds públicas de tiendas sin superar la puerta **G4.0** (autorización escrita, sandbox oficial y homologación).
