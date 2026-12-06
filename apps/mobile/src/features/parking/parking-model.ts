import {
  SdkError,
  normalizePlate,
  type Bounds,
  type Coordinates,
  type HistoryEntry,
  type ParkingOutcome,
  type ParkingSession,
  type ParkingZone,
  type PaymentStatus,
  type PreparedOperation,
  type ProviderDescriptor,
  type RuntimeEnvironment,
  type SessionStatus,
  type TimeStepOption,
  type VehicleRef,
} from '@aparcao/parking-sdk';
import { formatEur } from '@aparcao/ui';

export const ZARAGOZA_CITY_NAME = 'Zaragoza';
export const ZARAGOZA_MAP_BOUNDS: Bounds = [-0.92, 41.62, -0.85, 41.67];
export const ZARAGOZA_CATALOG_ATTRIBUTION =
  'Mapa demo · Fuente: sandbox:zaragoza-demo (06/12/2026) · WGS84';

export interface SimulatedGpsPoint {
  readonly id: string;
  readonly label: string;
  readonly coordinates: Coordinates;
}

export const ZARAGOZA_SIMULATED_GPS_POINTS: readonly SimulatedGpsPoint[] = [
  {
    id: 'gps-esro',
    label: 'Centro · P.º Independencia',
    coordinates: [-0.8838, 41.6499],
  },
  {
    id: 'gps-esna',
    label: 'Ribera del Ebro',
    coordinates: [-0.8712, 41.6550],
  },
  {
    id: 'gps-esun',
    label: 'Campus Universidad',
    coordinates: [-0.9001, 41.6407],
  },
];

export interface ProviderUiCapabilities {
  readonly canStart: boolean;
  readonly canExtend: boolean;
  readonly canStop: boolean;
  readonly canStopPreview: boolean;
  readonly showBalance: boolean;
  readonly canRecharge: boolean;
  readonly showFreeSpaces: boolean;
  readonly showNotices: boolean;
  readonly canCancelNotice: boolean;
  readonly showHistory: boolean;
  readonly canLookupOperations: boolean;
  readonly canViewReceipt: boolean;
  readonly canLookupTickets: boolean;
  readonly supportsTimeSteps: boolean;
  readonly supportsProviderVehicles: boolean;
  readonly canSyncVehicles: boolean;
}

/** Deriva banderas de interfaz estrictamente a partir del descriptor del proveedor activo. */
export function deriveUiCapabilities(
  descriptor: ProviderDescriptor | null,
): ProviderUiCapabilities {
  if (descriptor === null) {
    return {
      canStart: false,
      canExtend: false,
      canStop: false,
      canStopPreview: false,
      showBalance: false,
      canRecharge: false,
      showFreeSpaces: false,
      showNotices: false,
      canCancelNotice: false,
      showHistory: false,
      canLookupOperations: false,
      canViewReceipt: false,
      canLookupTickets: false,
      supportsTimeSteps: false,
      supportsProviderVehicles: false,
      canSyncVehicles: false,
    };
  }

  const caps = descriptor.capabilities;
  return {
    canStart: caps.START !== undefined,
    canExtend: caps.EXTEND !== undefined,
    canStop: caps.STOP !== undefined,
    canStopPreview: caps.STOP_PREVIEW !== undefined,
    showBalance: caps.BALANCE !== undefined,
    canRecharge: caps.RECHARGE !== undefined,
    showFreeSpaces: caps.FREE_SPACES !== undefined,
    showNotices: caps.LIST_NOTICES !== undefined,
    canCancelNotice: caps.CANCEL_NOTICE !== undefined,
    showHistory: caps.OPERATION_LOOKUP !== undefined,
    canLookupOperations: caps.OPERATION_LOOKUP !== undefined,
    canViewReceipt: caps.RECEIPT !== undefined,
    canLookupTickets: caps.TICKET_LOOKUP !== undefined,
    supportsTimeSteps: caps.TIME_STEPS !== undefined,
    supportsProviderVehicles: caps.PROVIDER_VEHICLES !== undefined,
    canSyncVehicles: caps.PROVIDER_VEHICLES !== undefined,
  };
}

/** Solo una sesión real confirmada en entorno real puede ocultar el banner de simulación. */
export function isConfirmedRealSession(session: ParkingSession | null): boolean {
  return (
    session !== null &&
    session.environment !== 'demo' &&
    session.mode !== 'sandbox' &&
    session.status === 'ACTIVE'
  );
}

export function shouldShowDemoBanner(
  environment: RuntimeEnvironment,
  activeSession: ParkingSession | null,
): boolean {
  if (environment === 'demo') {
    return true;
  }
  return !isConfirmedRealSession(activeSession);
}

function pointInRing(
  point: Coordinates,
  ring: readonly Coordinates[],
): boolean {
  const [px, py] = point;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const ptI = ring[i];
    const ptJ = ring[j];
    if (ptI === undefined || ptJ === undefined) {
      continue;
    }
    const [xi, yi] = ptI;
    const [xj, yj] = ptJ;
    const intersects =
      (yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersects) {
      inside = !inside;
    }
  }
  return inside;
}

function zoneContainsPoint(zone: ParkingZone, point: Coordinates): boolean {
  const geometry = zone.geometry;
  if (geometry.type === 'Polygon') {
    const outer = geometry.coordinates[0];
    return outer !== undefined && pointInRing(point, outer);
  }
  if (geometry.type === 'MultiPolygon') {
    return geometry.coordinates.some((poly) => {
      const outer = poly[0];
      return outer !== undefined && pointInRing(point, outer);
    });
  }
  return false;
}

function zoneAnchor(zone: ParkingZone): Coordinates {
  if (zone.center !== undefined) {
    return zone.center;
  }
  const geometry = zone.geometry;
  if (geometry.type === 'Point') {
    return geometry.coordinates;
  }
  if (geometry.type === 'Polygon') {
    const first = geometry.coordinates[0]?.[0];
    if (first !== undefined) {
      return first;
    }
  }
  return [-0.8809, 41.6516];
}

/** Busca la zona que contiene las coordenadas o, en su defecto, la más cercana. */
export function findNearestZone(
  coord: Coordinates,
  zones: readonly ParkingZone[],
): ParkingZone | null {
  if (zones.length === 0) {
    return null;
  }

  for (const zone of zones) {
    if (zoneContainsPoint(zone, coord)) {
      return zone;
    }
  }

  let bestZone: ParkingZone | null = null;
  let bestDistSq = Number.POSITIVE_INFINITY;
  for (const zone of zones) {
    const [zx, zy] = zoneAnchor(zone);
    const dx = coord[0] - zx;
    const dy = coord[1] - zy;
    const distSq = dx * dx + dy * dy;
    if (distSq < bestDistSq) {
      bestDistSq = distSq;
      bestZone = zone;
    }
  }
  return bestZone;
}

/** Selecciona el tramo de 1 h (`3600` s) por defecto si está disponible; si no, el primero. */
export function getDefaultStepIndex(steps: readonly TimeStepOption[]): number {
  if (steps.length === 0) {
    return 0;
  }
  const oneHourIdx = steps.findIndex((step) => step.durationSeconds === 3600);
  return oneHourIdx >= 0 ? oneHourIdx : 0;
}

/** Divide `Zona azul — Centro` en título principal y subtítulo. */
export function getZoneDisplayParts(zone: ParkingZone): {
  readonly title: string;
  readonly subtitle: string;
} {
  const parts = zone.displayName.split('—').map((part) => part.trim());
  const first = parts[0];
  const second = parts[1];
  if (first && second) {
    return { title: first, subtitle: second };
  }
  const fallbackTitle = zone.regulationType.toUpperCase().includes('NARANJA')
    ? 'Zona naranja'
    : 'Zona azul';
  return {
    title: fallbackTitle,
    subtitle: zone.displayName,
  };
}

/** Normaliza y valida una matrícula introducida manualmente por el usuario. */
export function normalizeUserPlateInput(
  raw: string,
): { readonly ok: true; readonly plate: string } | { readonly ok: false; readonly error: string } {
  const compacted = normalizePlate(raw);
  if (compacted.length < 4 || compacted.length > 12) {
    return {
      ok: false,
      error: 'Introduce una matrícula válida (entre 4 y 12 caracteres).',
    };
  }
  if (!/^[A-Z0-9]+$/.test(compacted)) {
    return {
      ok: false,
      error: 'La matrícula solo puede contener letras y números.',
    };
  }
  if (/^\d{4}[A-Z]{3}$/.test(compacted)) {
    return {
      ok: true,
      plate: `${compacted.slice(0, 4)} ${compacted.slice(4)}`,
    };
  }
  return {
    ok: true,
    plate: raw.trim().toUpperCase().replace(/\s+/g, ' '),
  };
}

export function formatPaymentStatusSpanish(status: PaymentStatus): string {
  switch (status) {
    case 'NOT_REQUIRED':
      return 'Sin coste';
    case 'BALANCE_DEDUCTED':
      return 'Saldo descontado';
    case 'PREAUTHORIZED':
      return 'Preautorizado';
    case 'HOLD_RELEASED':
      return 'Retención liberada';
    case 'PENDING':
      return 'Pago pendiente';
    case 'CAPTURED':
      return 'Cobrado';
    case 'SETTLED':
      return 'Liquidado';
    case 'REFUND_PENDING':
      return 'Reembolso pendiente';
    case 'REFUNDED':
      return 'Reembolsado';
    case 'FAILED':
      return 'Pago fallido';
    case 'UNKNOWN':
      return 'Pago por confirmar';
  }
}

export function formatSessionStatusSpanish(status: SessionStatus): string {
  switch (status) {
    case 'CREATED':
      return 'Creada';
    case 'PREPARING':
      return 'Preparando';
    case 'PREPARED':
      return 'Cotizada';
    case 'CONFIRM_PENDING':
      return 'Confirmando';
    case 'ACTION_REQUIRED':
      return 'Acción requerida';
    case 'ACTIVE':
      return 'Activa';
    case 'EXTEND_PENDING':
      return 'Ampliando';
    case 'STOP_PENDING':
      return 'Deteniendo';
    case 'ENDED':
      return 'Finalizada';
    case 'EXPIRED':
      return 'Caducada';
    case 'REJECTED':
      return 'Rechazada';
    case 'UNKNOWN':
      return 'Pendiente de comprobar';
  }
}

export function formatOperationTypeSpanish(
  opType: HistoryEntry['operationType'],
): string {
  switch (opType) {
    case 'start':
      return 'Inicio de estacionamiento';
    case 'extend':
      return 'Ampliación de tiempo';
    case 'stop':
      return 'Parada con liquidación';
    case 'cancel-notice':
      return 'Anulación de denuncia';
    case 'recharge':
      return 'Recarga de saldo';
  }
}

export function formatOutcomeRejectionSpanish(
  outcome: Extract<ParkingOutcome, { kind: 'rejected' }>,
): string {
  switch (outcome.code) {
    case 'INSUFFICIENT_BALANCE':
      return 'Saldo insuficiente en la cuenta del operador para este importe.';
    case 'QUOTE_EXPIRED':
      return 'La tarifa o cotización ha caducado. Hemos actualizado los precios; revisa y vuelve a confirmar.';
    case 'ZONE_UNKNOWN':
      return 'La zona seleccionada no está disponible en este proveedor.';
    case 'CONFLICT':
      return outcome.providerCode === 'OPS_ACTIVE_SESSION_EXISTS'
        ? 'Este vehículo ya tiene una sesión de estacionamiento activa.'
        : 'Ya hay una operación en curso o el estado de la sesión ha cambiado.';
    case 'AUTH_REQUIRED':
      return 'Se requiere autenticación con el proveedor.';
    case 'OFFLINE':
      return 'Sin conexión para completar la operación.';
    case 'OUTCOME_UNKNOWN':
      return 'No pudimos confirmar la respuesta a tiempo. Usa «Comprobar estado» para reconciliar.';
    case 'VALIDATION_ERROR':
      return `Datos no válidos: ${outcome.message}`;
    case 'RATE_LIMITED':
      return 'Demasiadas solicitudes seguidas. Espera unos segundos e inténtalo de nuevo.';
    case 'UNSUPPORTED_CAPABILITY':
      return 'El proveedor activo no admite esta operación.';
    case 'PROVIDER_ERROR':
      return `Error del proveedor: ${outcome.message}`;
  }
}

export function formatSdkErrorSpanish(error: unknown): string {
  if (error instanceof SdkError) {
    switch (error.code) {
      case 'INSUFFICIENT_BALANCE':
        return 'Saldo insuficiente para completar la operación.';
      case 'QUOTE_EXPIRED':
        return 'La cotización ha caducado; actualiza los tramos antes de confirmar.';
      case 'OUTCOME_UNKNOWN':
        return 'Tiempo de espera agotado tras enviar la solicitud. Comprueba el estado para evitar duplicados.';
      case 'OFFLINE':
        return 'Sin conexión disponible en este momento.';
      case 'CONFLICT':
        return 'Operación en curso o en conflicto con otra pendiente. Espera o comprueba su estado.';
      case 'UNSUPPORTED_CAPABILITY':
        return 'Función no disponible para el proveedor actual.';
      case 'ZONE_UNKNOWN':
        return 'No se reconoce la zona seleccionada.';
      case 'VALIDATION_ERROR':
        return error.message;
      default:
        return error.message;
    }
  }
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return 'Ha ocurrido un error inesperado.';
}

export function describeStartupRecoveries(
  count: number,
  confirmedCount: number,
): string | null {
  if (count === 0) {
    return null;
  }
  if (confirmedCount > 0) {
    return `Recuperadas ${confirmedCount} operación(es) pendiente(s) tras reinicio.`;
  }
  return `Revisadas ${count} operación(es) pendiente(s) al iniciar.`;
}

export function formatStopRefundSummary(
  refundMinorUnits: number | undefined,
  finalMinorUnits: number | undefined,
): string {
  if (refundMinorUnits !== undefined && refundMinorUnits > 0) {
    const finalLabel =
      finalMinorUnits !== undefined ? formatEur(finalMinorUnits) : '0,00 €';
    return `Sesión detenida. Importe final ${finalLabel} y reembolso de ${formatEur(refundMinorUnits)}.`;
  }
  if (finalMinorUnits !== undefined) {
    return `Sesión detenida. Importe final ${formatEur(finalMinorUnits)}.`;
  }
  return 'Sesión detenida.';
}

export interface StartSelectionParams {
  readonly cityId: string;
  readonly zoneRef: string | null;
  readonly vehicle: VehicleRef;
  readonly tariffRef?: string | undefined;
  readonly spaceId?: string | null | undefined;
}

/** Construye una clave canónica de selección para vincular cada cotización start a zona, matrícula, tarifa y plaza. */
export function buildStartSelectionKey(params: StartSelectionParams): string {
  const normalizedZone = (params.zoneRef ?? '').trim().toUpperCase();
  const normalizedVehicle = `${normalizePlate(params.vehicle.plate)}:${params.vehicle.country.trim().toUpperCase()}`;
  const normalizedTariff = (params.tariffRef ?? '').trim();
  const normalizedSpace = (params.spaceId ?? '').trim();
  return `${params.cityId}|${normalizedZone}|${normalizedVehicle}|${normalizedTariff}|${normalizedSpace}`;
}

/** Extrae la clave de selección canónica de una operación start preparada. */
export function buildPreparedStartSelectionKey(
  cityId: string,
  prepared: PreparedOperation,
): string | null {
  if (prepared.intent.kind !== 'start') {
    return null;
  }
  return buildStartSelectionKey({
    cityId,
    zoneRef: prepared.intent.zoneRef,
    vehicle: prepared.intent.vehicle,
    tariffRef: prepared.intent.tariffRef,
    spaceId: prepared.intent.spaceId,
  });
}
