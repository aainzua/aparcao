# ADR-002: Contrato `prepare`/`confirm`, modelos de cobro y puertos inyectables

- **Estado:** Aceptada
- **Fecha:** 2026-12-06
- **Contexto relacionado:** [PLAN.md](../../PLAN.md), [API-DISCOVERY.md](../../research/API-DISCOVERY.md), [CAPABILITIES.md](../../research/CAPABILITIES.md), [HANDOFF.md](../../research/zaragoza/HANDOFF.md)

## Contexto

Los sistemas españoles de estacionamiento regulado analizados presentan mecánicas operativas y financieras muy distintas:

- **Zaragoza (GeosLab OPS):** cotiza opciones por tramos discretos en una llamada (`QueryParkingOperationWithTimeStepsJSON`), cobra contra saldo prepago recargable vía Redsys (`form_post`), permite previsualizar reembolso antes de cerrar (`QueryUnParkingOperationJSON`) y sus confirmaciones devuelven únicamente un entero sin `idempotencyKey` nativa.
- **Madrid (CIM/SER):** sigue una secuencia explícita de validación previa e inserción online tanto para estacionar como para estancias sucesivas, desaparcado y anulación de denuncias, con requisitos estrictos de ventana temporal y desglose económico.
- **Barcelona (AREA/SMOU):** aplica el modelo *Start & Stop* sin hora de fin fijada por el usuario, con preautorización bancaria al máximo permitido, cierre por tiempo efectivo y liquidación posterior (donde liberar una retención no equivale a reembolsar un cargo capturado).

Un contrato rígido basado únicamente en `quote()` + `start()` con duración obligatoria no cubre estos tres escenarios sin forzar llamadas artificiales ni mezclar el estado del derecho de estacionamiento con el estado bancario.

## Decisión

1. **Patrón unificado en dos fases (`prepare` → `confirm`) + fachada UI:**
   - Todos los adaptadores implementan `prepare(intent, ctx)` (para `start`, `extend`, `stop` y `cancel-notice`) y `confirm(req, ctx)`.
   - `prepare` devuelve un `PreparedOperation` (que puede incluir cotización desglosada, lista de `timeSteps`, `accumulated`, `availableTariffs` y `providerAuthorizationRef`) o directamente un `ParkingOutcome` (p. ej. si requiere acción previa o rechazo).
   - Sobre esta base, el SDK expondrá en siguientes iteraciones una fachada de alto nivel para la UI (`getParkingOptions`, `startParking`, `extendParking`, `previewStop`, `stopParking`, `previewCancelNotice`, `cancelNotice`).

2. **Tres flujos financieros y separación estricta entre sesión y pago:**
   - Se formalizan los tres flujos `ParkingFlow`: `prepaid`, `prepaid-with-refund` y `start-stop`.
   - `ParkingSession` (`status`: `CREATED`, `ACTIVE`, `ENDED`, `EXPIRED`, `UNKNOWN`, etc.) representa exclusivamente el derecho de estacionar confirmado por el operador.
   - `PaymentStatus` (`NOT_REQUIRED`, `BALANCE_DEDUCTED`, `PREAUTHORIZED`, `HOLD_RELEASED`, `CAPTURED`, `SETTLED`, `REFUNDED`, etc.) y `Settlement` modelan por separado retenciones, capturas, liquidaciones y devoluciones.

3. **Capacidades opcionales declarativas con evidencia y acciones externas tipadas:**
   - Cada proveedor expone vía `describe()` sus flujos, soporte de idempotencia nativa (`supportsNativeIdempotency`) y un mapa parcial `capabilities` anotado con su `EvidenceLevel` (`documented`, `functional`, `historical`, `proposed`, `unknown`, `verified`).
   - Se incorporan desde v1 `TIME_STEPS`, `STOP_PREVIEW`, `BALANCE`, `RECHARGE`, `PROVIDER_VEHICLES`, `FREE_SPACES`, `LIST_NOTICES` y `CANCEL_NOTICE`.
   - `ExternalAction` distingue navegación `redirect` de envíos `form_post` (necesario para Redsys). Retornar de una `ExternalAction` nunca confirma por sí solo un ticket ni un pago.
   - Los adaptadores con `supportsNativeIdempotency: false` deben reconciliar resultados `unknown` mediante `getActiveSessions` (`TICKET_LOOKUP`) o `getHistory` (`OPERATION_LOOKUP`) en lugar de reenviar `confirm` automáticamente.

4. **Puertos inyectables para ejecución determinista y multiplataforma:**
   - Las implementaciones concretas de reloj, generación de IDs, transporte HTTP, persistencia de operaciones, almacenamiento seguro de tokens/sesiones, navegación externa y trazas se inyectan mediante puertos: `Clock`, `IdGenerator`, `HttpTransport`, `OperationStore`, `SecureTokenStore`, `ExternalNavigator` y `Logger` (implementados en S1-04).

## Consecuencias

### Positivas
- Un único contrato en `@aparcao/parking-sdk` soporta Zaragoza, Madrid y Barcelona sin alterar pantallas ni inventar endpoints inexistentes.
- `TIME_STEPS` permite alimentar el stepper `− / +` de [concepto.svg](../../concepto.svg) de forma instantánea con una sola llamada `prepare`.
- El testkit (`@aparcao/provider-testkit`) puede parametrizar sus pruebas según flujos, capacidades y soporte real de idempotencia.

### Negativas / costes
- La máquina de estados y el modelo de confirmación deben gestionar explícitamente `action_required`, `pending` y `unknown` en lugar de asumir respuestas síncronas binarias.

## Alternativas descartadas

1. **Contrato simple `quote` / `start` / `stop` con duración obligatoria:** incompatible de raíz con *Start & Stop* y redundante frente a operadores con validación+inserción o tramos precalculados.
2. **Unificar `status` de ticket y estado de pago en un único enum:** provocaría falsos positivos legales (mostrar aparcamiento activo tras un pago exitoso sin ticket emitido, o confundir retención liberada con devolución).

## Referencias

- [PLAN.md — §3.1, §3.2, §3.3 y §3.4](../../PLAN.md)
- [API-DISCOVERY.md — §4 y §5](../../research/API-DISCOVERY.md)
- [HANDOFF.md](../../research/zaragoza/HANDOFF.md)
