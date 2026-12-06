# ADR-001: SDK embebido client-first, separación mapa/transacciones y estrategia híbrida

- **Estado:** Aceptada
- **Fecha:** 2026-12-06
- **Contexto relacionado:** [PLAN.md](../../PLAN.md), [API-DISCOVERY.md](../../research/API-DISCOVERY.md), [CAPABILITIES.md](../../research/CAPABILITIES.md), [HANDOFF.md](../../research/zaragoza/HANDOFF.md)

## Contexto

Aparcao busca ofrecer una experiencia unificada *map-first* de estacionamiento regulado en ciudades españolas (empezando por Zaragoza y preparada para Madrid y Barcelona) compilada en una aplicación móvil React Native / Expo con un backend auxiliar en .NET 10.

El análisis comparativo multi-ciudad y la documentación técnica de Zaragoza muestran tres restricciones reales:

1. **Cartografía y transacciones están separadas en origen:** en Madrid (ArcGIS vs CIM/SER), Zaragoza (OGC / vías `EPSG:25830` vs OPS o ATER) y Barcelona (Open Data BCN vs SMOU), los identificadores geográficos (`OBJECTID`, `fid`) no coinciden necesariamente con códigos transaccionales de zona/tarifa.
2. **Heterogeneidad de protocolos y acceso:** los operadores no exponen una OpenAPI pública común ni autorizan automáticamente clientes móviles públicos. En concreto, el cliente legado OPS de Zaragoza documentado en [HANDOFF.md](../../research/zaragoza/HANDOFF.md) opera sobre HTTP plano con autenticación de sesión (`mui`) y carece de autorización oficial para distribución masiva.
3. **Resiliencia e independencia de núcleo:** el núcleo de estacionamiento (especialmente el modo `sandbox` y las adaptaciones `direct` autorizadas) debe funcionar sin depender del backend propio ni contaminarse con APIs específicas de React Native o Node.

## Decisión

1. **SDK TypeScript embebido y aislado (`@aparcao/parking-sdk`):**
   - El SDK reside compilado dentro de la aplicación móvil y encapsula contratos, estados, registro de adaptadores y orquestación.
   - No importa `react`, `react-native`, `expo*` ni módulos `node:*`. Esta frontera se hace cumplir automáticamente mediante la regla `no-restricted-imports` en ESLint/CI.
   - Los adaptadores de infraestructura móvil (`expo-sqlite`, `expo-secure-store`, transporte, ciclo de vida) viven en `@aparcao/sdk-react-native`.

2. **Separación estricta entre `ParkingMapProvider` y `ParkingProvider`:**
   - El descubrimiento y consulta cartográfica (`ParkingMapProvider`: catálogo .NET/PostGIS, OGC, ArcGIS) se desacopla de los proveedores transaccionales (`ParkingProvider`: `sandbox`, `direct`, `proxy`, `external`).
   - El dominio distingue `sourceId` (con namespace geográfico) de `zoneRef` / `localZoneCode` transaccional, permitiendo resolver equivalencias y migrar concesiones (como el expediente `0029293-25` de Zaragoza) sin romper el historial.

3. **Estrategia híbrida pragmática (builds dev/personales vs publicación pública G4.0):**
   - El SDK modela desde el inicio protocolos reales observados (`prepaid`, `prepaid-with-refund`, `start-stop`, `TIME_STEPS`, `BALANCE`/`RECHARGE`, `FREE_SPACES`, `CANCEL_NOTICE`).
   - El adaptador real de Zaragoza (`zaragoza-ops`) podrá habilitarse exclusivamente bajo feature flag en builds personales o de desarrollo tras superar el spike técnico `ZGZ-00` (y con credenciales/`mui` locales exclusivamente en `SecureStore`).
   - La **puerta G4.0** (autorización escrita, homologación, TLS obligatorio y configuración firmada) es un requisito estricto para cualquier distribución pública en tiendas (`App Store` / `Google Play`).

## Consecuencias

### Positivas
- El flujo demo y las pruebas de conformidad corren en local y en CI sin requerir backend .NET ni red.
- Ningún cambio de proveedor cartográfico o de concesión municipal obliga a rehacer pantallas o romper sesiones históricas.
- Las excepciones técnicas de desarrollo (`zaragoza-ops` en HTTP plano) quedan aisladas por entorno y bloqueadas en compilaciones `release`.

### Negativas / costes
- Requiere mantener explícitamente el mapeo entre IDs geográficos y códigos transaccionales por ciudad y vigencia.
- Obliga a mantener un aislamiento estricto de dependencias y compilación en `@aparcao/parking-sdk`.

## Alternativas descartadas

1. **Centralizar toda llamada de aparcamiento en el backend .NET desde el día 1:** acoplaría el modo demo y las pruebas offline a un servidor, incrementando latencia y superficie operativa innecesaria en Fase 2.
2. **Bloquear cualquier diseño adaptado a OPS hasta obtener homologación formal:** impediría validar el contrato real del SDK (tramos discretos, reembolsos, falta de `idempotencyKey`) antes de invertir en la UI y backend.
3. **Unificar mapa y pago bajo una única interfaz `ParkingProvider`:** rompería en ciudades como Madrid o Barcelona donde el geoportal abierto y la pasarela transaccional son sistemas independientes.

## Referencias

- [PLAN.md — §1, §2 y §5](../../PLAN.md)
- [API-DISCOVERY.md — §1, §2 y §3](../../research/API-DISCOVERY.md)
- [CAPABILITIES.md](../../research/CAPABILITIES.md)
- [HANDOFF.md](../../research/zaragoza/HANDOFF.md)
