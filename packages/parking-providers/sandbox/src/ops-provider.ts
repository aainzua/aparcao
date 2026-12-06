import {
  SdkError,
  SystemClock,
  SequentialIdGenerator,
  confirmRequestSchema,
  freeSpaceSchema,
  freeSpacesRequestSchema,
  historyEntrySchema,
  historyRequestSchema,
  isoDateTimeSchema,
  moneySchema,
  normalizePlate,
  operationLookupSchema,
  parkingIntentSchema,
  parkingNoticeSchema,
  parkingReceiptSchema,
  parkingRightSchema,
  parkingSessionSchema,
  preparedOperationSchema,
  providerDescriptorSchema,
  receiptRequestSchema,
  vehicleRefSchema,
  type Clock,
  type ConfirmRequest,
  type Context,
  type Coordinates,
  type ExternalAction,
  type FreeSpace,
  type FreeSpacesRequest,
  type HistoryEntry,
  type HistoryRequest,
  type IdGenerator,
  type IntegrationMode,
  type IsoDateTime,
  type Money,
  type MutationContext,
  type OperationLookup,
  type ParkingIntent,
  type ParkingNotice,
  type ParkingOutcome,
  type ParkingProvider,
  type ParkingReceipt,
  type ParkingSession,
  type PreparedOperation,
  type ProviderDescriptor,
  type QuoteBreakdown,
  type ReceiptRequest,
  type SdkErrorCode,
  type TariffOption,
  type TimeStepOption,
  type VehicleRef,
} from '@aparcao/parking-sdk';
import {
  SANDBOX_ADAPTER_VERSION,
  assertNotAborted,
  cloneValue,
  encodeBase64Utf8,
} from './internal';
import {
  DEFAULT_ZARAGOZA_VEHICLE,
  SANDBOX_OPS_PROVIDER_ID,
  SANDBOX_REDSYS_HOST,
  SANDBOX_REDSYS_URL,
  ZARAGOZA_CITY_ID,
  ZARAGOZA_SANDBOX_FREE_SPACES,
  ZARAGOZA_SANDBOX_ZONE_TARIFFS,
  createDefaultZaragozaNotices,
  type SandboxTariffRule,
  type SandboxZoneTariffConfig,
} from './zaragoza-data';

export type SandboxFaultKind =
  | 'timeout-after-execute'
  | 'timeout-before-execute'
  | 'offline'
  | 'reject-next'
  | 'price-changed';

export type SandboxOperationTarget =
  | 'prepare'
  | 'confirm'
  | 'getActiveSessions'
  | 'getHistory'
  | 'lookupOperation'
  | 'getReceipt'
  | 'getBalance'
  | 'startRecharge'
  | 'getProviderVehicles'
  | 'syncProviderVehicles'
  | 'getFreeSpaces'
  | 'listNotices';

export interface SandboxFaultRule {
  readonly kind: SandboxFaultKind;
  readonly target?: SandboxOperationTarget | undefined;
  readonly intentKind?: ParkingIntent['kind'] | undefined;
  readonly remainingCalls?: number | undefined;
  readonly errorCode?: SdkErrorCode | undefined;
  readonly providerCode?: string | undefined;
  readonly message?: string | undefined;
}

export interface PendingRechargeSnapshot {
  readonly orderRef: string;
  readonly amount: Money;
  readonly createdAt: IsoDateTime;
  readonly completed: boolean;
}

export interface SandboxPersistedSessionRecord {
  readonly session: ParkingSession;
  readonly zoneCode: string;
  readonly tariffRef: string;
  readonly paidMinorUnits: number;
  readonly paymentRef: string;
  readonly receiptId: string;
}

export interface SandboxPersistedNoticeRecord {
  readonly notice: ParkingNotice;
  readonly cancelled: boolean;
}

export interface SandboxPersistedExecutedRecord {
  readonly providerRef: string;
  readonly intentKind: ParkingIntent['kind'];
  readonly vehicle?: VehicleRef | undefined;
  readonly sessionSnapshot?: ParkingSession | undefined;
  readonly receiptSnapshot?: ParkingReceipt | undefined;
}

export interface SandboxPersistedHistoryRecord {
  readonly seq: number;
  readonly occurredAtMs: number;
  readonly entry: HistoryEntry;
}

export interface SandboxOpsStateSnapshot {
  readonly version: 1;
  readonly maxObservedNowMs?: number | undefined;
  readonly balanceMinorUnits: number;
  readonly pricingVersion: number;
  readonly historySeq: number;
  readonly vehicles: readonly VehicleRef[];
  readonly sessions: readonly SandboxPersistedSessionRecord[];
  readonly receipts: readonly ParkingReceipt[];
  readonly receiptsByTicketRef: readonly (readonly [string, string])[];
  readonly executedByProviderRef: readonly SandboxPersistedExecutedRecord[];
  readonly notices: readonly SandboxPersistedNoticeRecord[];
  readonly pendingRecharges: readonly PendingRechargeSnapshot[];
  readonly history: readonly SandboxPersistedHistoryRecord[];
}

export interface SandboxOpsOptions {
  readonly id?: string | undefined;
  readonly cityId?: string | undefined;
  readonly clock?: Clock | undefined;
  readonly idGenerator?: IdGenerator | undefined;
  readonly initialBalanceMinorUnits?: number | undefined;
  readonly quoteTtlSeconds?: number | undefined;
  readonly zoneTariffs?: readonly SandboxZoneTariffConfig[] | undefined;
  readonly initialVehicles?: readonly VehicleRef[] | undefined;
  readonly freeSpaces?: readonly FreeSpace[] | undefined;
  readonly initialNotices?: readonly ParkingNotice[] | undefined;
  readonly initialState?: SandboxOpsStateSnapshot | undefined;
  readonly onStateChange?: ((snapshot: SandboxOpsStateSnapshot) => void) | undefined;
}

interface InternalFaultRule {
  readonly kind: SandboxFaultKind;
  readonly target: SandboxOperationTarget;
  readonly intentKind?: ParkingIntent['kind'] | undefined;
  remainingCalls: number;
  readonly errorCode?: SdkErrorCode | undefined;
  readonly providerCode?: string | undefined;
  readonly message?: string | undefined;
}

interface PreparedRecord {
  readonly prepared: PreparedOperation;
  readonly cityId: string;
  readonly preparedAtMs: number;
  readonly preparedAtIso: IsoDateTime;
  readonly expiresAtMs: number;
  readonly pricingVersion: number;
  consumed: boolean;
  expired: boolean;
  readonly defaultStep?: TimeStepOption | undefined;
  readonly zoneConfig?: SandboxZoneTariffConfig | undefined;
  readonly tariff?: SandboxTariffRule | undefined;
  readonly sessionId?: string | undefined;
  readonly expectedConfirmedEndAt?: IsoDateTime | undefined;
  readonly expectedPaidMinorUnits?: number | undefined;
  readonly stopFinalCostMinorUnits?: number | undefined;
  readonly stopRefundMinorUnits?: number | undefined;
  readonly noticeRef?: string | undefined;
}

interface SessionState {
  session: ParkingSession;
  readonly zoneConfig: SandboxZoneTariffConfig;
  readonly tariff: SandboxTariffRule;
  paidMinorUnits: number;
  readonly paymentRef: string;
  readonly receiptId: string;
}

interface NoticeState {
  readonly notice: ParkingNotice;
  cancelled: boolean;
}

interface PendingRechargeRecord {
  readonly orderRef: string;
  readonly amount: Money;
  readonly createdAt: IsoDateTime;
  completed: boolean;
}

interface ExecutedOperationRecord {
  readonly providerRef: string;
  readonly intentKind: ParkingIntent['kind'];
  readonly vehicle?: VehicleRef | undefined;
  readonly sessionSnapshot?: ParkingSession | undefined;
  readonly receiptSnapshot?: ParkingReceipt | undefined;
}

interface HistoryRecord {
  readonly seq: number;
  readonly occurredAtMs: number;
  readonly entry: HistoryEntry;
}

const EARTH_RADIUS_METERS = 6_371_000;
const WALKING_METERS_PER_MINUTE = 80;
const DAY_MS = 86_400_000;
const OPS_PROVIDER_NAME = 'Aparcao Sandbox Zaragoza (OPS)';
const TRANSACTIONAL_ZONE_CODE_REGEX = /^[A-Z0-9_-]{1,32}$/;

const POST_EXECUTION_TARGETS: ReadonlySet<SandboxOperationTarget> = new Set([
  'confirm',
  'startRecharge',
  'syncProviderVehicles',
]);

function eur(minorUnits: number): Money {
  return { minorUnits, currency: 'EUR' };
}

function maxIso(a: IsoDateTime, b: IsoDateTime): IsoDateTime {
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

function formatValidIsoFromMs(ms: number, label = 'Timestamp'): IsoDateTime {
  if (!Number.isFinite(ms)) {
    throw new SdkError('VALIDATION_ERROR', `${label} must be a finite number`);
  }
  const truncated = Math.trunc(ms);
  const date = new Date(truncated);
  if (Number.isNaN(date.getTime())) {
    throw new SdkError('VALIDATION_ERROR', `${label} is outside valid Date range`);
  }
  const iso = date.toISOString();
  if (!isoDateTimeSchema.safeParse(iso).success) {
    throw new SdkError('VALIDATION_ERROR', `${label} is outside valid ISO-8601 datetime range`);
  }
  return iso;
}

function checkedSafeMinorUnits(value: bigint, label: string): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new SdkError('CONFLICT', `${label} exceeds safe integer bounds`, {
      providerCode: 'OPS_BALANCE_OVERFLOW',
    });
  }
  return Number(value);
}

function checkedAddMinorUnits(current: number, delta: number, label: string): number {
  if (
    !Number.isSafeInteger(current) ||
    !Number.isSafeInteger(delta) ||
    current < 0 ||
    delta < 0 ||
    delta > Number.MAX_SAFE_INTEGER - current
  ) {
    throw new SdkError('CONFLICT', `${label} exceeds safe integer bounds`, {
      providerCode: 'OPS_BALANCE_OVERFLOW',
    });
  }
  return current + delta;
}

function ceilDivHourlyMinorUnits(seconds: number, minorUnitsPerHour: number): number {
  if (seconds <= 0 || minorUnitsPerHour <= 0) {
    return 0;
  }
  const numerator = BigInt(seconds) * BigInt(minorUnitsPerHour) + 3599n;
  return checkedSafeMinorUnits(numerator / 3600n, 'Computed charge');
}

function roundDivHourlyMinorUnits(seconds: number, minorUnitsPerHour: number): number {
  if (seconds <= 0 || minorUnitsPerHour <= 0) {
    return 0;
  }
  const numerator = BigInt(seconds) * BigInt(minorUnitsPerHour) + 1800n;
  return checkedSafeMinorUnits(numerator / 3600n, 'Computed charge');
}

function vehicleKey(vehicle: VehicleRef): string {
  return `${normalizePlate(vehicle.plate)}:${vehicle.country}`;
}

function vehiclesEqual(a: VehicleRef, b: VehicleRef): boolean {
  return (
    normalizePlate(a.plate) === normalizePlate(b.plate) &&
    a.country === b.country &&
    a.environmentalBadge === b.environmentalBadge
  );
}

function moneyEqual(a: Money | undefined, b: Money | undefined): boolean {
  if (a === undefined && b === undefined) {
    return true;
  }
  if (a === undefined || b === undefined) {
    return false;
  }
  return a.minorUnits === b.minorUnits && a.currency === b.currency;
}

function quotesEqual(a: QuoteBreakdown | undefined, b: QuoteBreakdown | undefined): boolean {
  if (a === undefined && b === undefined) {
    return true;
  }
  if (a === undefined || b === undefined) {
    return false;
  }
  return (
    moneyEqual(a.base, b.base) &&
    moneyEqual(a.total, b.total) &&
    moneyEqual(a.fee, b.fee) &&
    moneyEqual(a.tax, b.tax) &&
    moneyEqual(a.refund, b.refund)
  );
}

function timeStepsEqual(
  a: readonly TimeStepOption[] | undefined,
  b: readonly TimeStepOption[] | undefined,
): boolean {
  if (a === undefined && b === undefined) {
    return true;
  }
  if (a === undefined || b === undefined || a.length !== b.length) {
    return false;
  }
  return a.every(
    (step, idx) =>
      step.durationSeconds === b[idx]!.durationSeconds &&
      step.endAt === b[idx]!.endAt &&
      moneyEqual(step.cost, b[idx]!.cost),
  );
}

function tariffsEqual(
  a: readonly TariffOption[] | undefined,
  b: readonly TariffOption[] | undefined,
): boolean {
  if (a === undefined && b === undefined) {
    return true;
  }
  if (a === undefined || b === undefined || a.length !== b.length) {
    return false;
  }
  return a.every(
    (tariff, idx) =>
      tariff.tariffRef === b[idx]!.tariffRef &&
      tariff.code === b[idx]!.code &&
      tariff.label === b[idx]!.label &&
      tariff.right === b[idx]!.right &&
      tariff.refundable === b[idx]!.refundable,
  );
}

function accumulatedEqual(
  a: PreparedOperation['accumulated'],
  b: PreparedOperation['accumulated'],
): boolean {
  if (a === undefined && b === undefined) {
    return true;
  }
  if (a === undefined || b === undefined) {
    return false;
  }
  return a.durationSeconds === b.durationSeconds && moneyEqual(a.amount, b.amount);
}

function intentsEqual(a: ParkingIntent, b: ParkingIntent): boolean {
  if (a.kind !== b.kind) {
    return false;
  }
  switch (a.kind) {
    case 'start':
      return (
        b.kind === 'start' &&
        a.zoneRef === b.zoneRef &&
        a.tariffRef === b.tariffRef &&
        a.durationSeconds === b.durationSeconds &&
        a.spaceId === b.spaceId &&
        vehiclesEqual(a.vehicle, b.vehicle)
      );
    case 'extend':
      return (
        b.kind === 'extend' &&
        a.ticketRef === b.ticketRef &&
        a.durationSeconds === b.durationSeconds &&
        vehiclesEqual(a.vehicle, b.vehicle)
      );
    case 'stop':
      return (
        b.kind === 'stop' &&
        a.ticketRef === b.ticketRef &&
        vehiclesEqual(a.vehicle, b.vehicle)
      );
    case 'cancel-notice':
      return (
        b.kind === 'cancel-notice' &&
        a.noticeRef === b.noticeRef &&
        ((a.vehicle === undefined && b.vehicle === undefined) ||
          (a.vehicle !== undefined &&
            b.vehicle !== undefined &&
            vehiclesEqual(a.vehicle, b.vehicle)))
      );
  }
}

function preparedOperationsEqual(a: PreparedOperation, b: PreparedOperation): boolean {
  return (
    a.operationId === b.operationId &&
    a.expiresAt === b.expiresAt &&
    a.providerAuthorizationRef === b.providerAuthorizationRef &&
    intentsEqual(a.intent, b.intent) &&
    quotesEqual(a.quote, b.quote) &&
    timeStepsEqual(a.timeSteps, b.timeSteps) &&
    accumulatedEqual(a.accumulated, b.accumulated) &&
    tariffsEqual(a.availableTariffs, b.availableTariffs)
  );
}

function formatDurationLabel(durationSeconds: number): string {
  const totalMinutes = Math.max(0, Math.round(durationSeconds / 60));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) {
    return `${minutes} min`;
  }
  if (minutes === 0) {
    return `${hours} h`;
  }
  return `${hours} h ${minutes} min`;
}

function computeTariffCost(tariff: SandboxTariffRule, durationSeconds: number): number {
  const proportional = roundDivHourlyMinorUnits(durationSeconds, tariff.minorUnitsPerHour);
  return Math.max(tariff.minChargeMinorUnits, proportional);
}

function toTariffOption(tariff: SandboxTariffRule): TariffOption {
  return {
    tariffRef: tariff.tariffRef,
    code: tariff.code,
    label: tariff.label,
    right: tariff.right,
    refundable: tariff.refundable,
  };
}

function parseInput<T>(
  schema: { safeParse: (data: unknown) => { success: true; data: T } | { success: false; error: unknown } },
  input: unknown,
  label: string,
): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new SdkError('VALIDATION_ERROR', `Invalid ${label}`, { cause: result.error });
  }
  return result.data;
}

function validateVehicle(vehicle: VehicleRef): VehicleRef {
  const parsed = parseInput(vehicleRefSchema, vehicle, 'vehicle');
  if (normalizePlate(parsed.plate).length === 0) {
    throw new SdkError('VALIDATION_ERROR', 'Vehicle plate must contain alphanumeric characters');
  }
  return parsed;
}

function toRadians(degrees: number): number {
  return (degrees * Math.PI) / 180;
}

function haversineMeters(a: Coordinates, b: Coordinates): number {
  const [lon1, lat1] = a;
  const [lon2, lat2] = b;
  const dLat = toRadians(lat2 - lat1);
  const dLon = toRadians(lon2 - lon1);
  const rLat1 = toRadians(lat1);
  const rLat2 = toRadians(lat2);

  const sinDLat = Math.sin(dLat / 2);
  const sinDLon = Math.sin(dLon / 2);
  const h =
    sinDLat * sinDLat + Math.cos(rLat1) * Math.cos(rLat2) * sinDLon * sinDLon;
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.min(1, Math.sqrt(h)));
}

function createInitialCallCounts(): Record<SandboxOperationTarget, number> {
  return {
    prepare: 0,
    confirm: 0,
    getActiveSessions: 0,
    getHistory: 0,
    lookupOperation: 0,
    getReceipt: 0,
    getBalance: 0,
    startRecharge: 0,
    getProviderVehicles: 0,
    syncProviderVehicles: 0,
    getFreeSpaces: 0,
    listNotices: 0,
  };
}

function validateAndIndexZones(
  rawZones: readonly SandboxZoneTariffConfig[],
): Map<string, SandboxZoneTariffConfig> {
  if (rawZones.length === 0) {
    throw new SdkError('VALIDATION_ERROR', 'SandboxOpsProvider requires at least one zone config');
  }

  const zonesByCode = new Map<string, SandboxZoneTariffConfig>();
  for (const zone of rawZones) {
    const normalizedCode = zone.zoneCode.trim().toUpperCase();
    if (!TRANSACTIONAL_ZONE_CODE_REGEX.test(normalizedCode) || zone.zoneLabel.trim().length === 0) {
      throw new SdkError(
        'VALIDATION_ERROR',
        `Invalid transactional zoneCode "${zone.zoneCode}"; cartographic namespaced IDs are not permitted`,
      );
    }
    if (zonesByCode.has(normalizedCode)) {
      throw new SdkError('VALIDATION_ERROR', `Duplicate zoneCode "${normalizedCode}"`);
    }
    if (
      !Number.isSafeInteger(zone.stepSeconds) ||
      zone.stepSeconds <= 0 ||
      !Number.isSafeInteger(zone.maxDurationSeconds) ||
      zone.maxDurationSeconds < zone.stepSeconds
    ) {
      throw new SdkError(
        'VALIDATION_ERROR',
        `Invalid stepSeconds/maxDurationSeconds for zone "${normalizedCode}"`,
      );
    }
    if (zone.tariffs.length === 0) {
      throw new SdkError('VALIDATION_ERROR', `Zone "${normalizedCode}" must define at least one tariff`);
    }

    const tariffRefs = new Set<string>();
    const validatedTariffs: SandboxTariffRule[] = [];
    for (const tariff of zone.tariffs) {
      if (
        tariff.tariffRef.trim().length === 0 ||
        tariff.code.trim().length === 0 ||
        tariff.label.trim().length === 0
      ) {
        throw new SdkError('VALIDATION_ERROR', `Invalid tariff metadata in zone "${normalizedCode}"`);
      }
      if (tariffRefs.has(tariff.tariffRef)) {
        throw new SdkError(
          'VALIDATION_ERROR',
          `Duplicate tariffRef "${tariff.tariffRef}" in zone "${normalizedCode}"`,
        );
      }
      tariffRefs.add(tariff.tariffRef);
      parseInput(parkingRightSchema, tariff.right, 'tariff.right');
      if (
        !Number.isSafeInteger(tariff.minorUnitsPerHour) ||
        tariff.minorUnitsPerHour < 0 ||
        !Number.isSafeInteger(tariff.minChargeMinorUnits) ||
        tariff.minChargeMinorUnits < 0
      ) {
        throw new SdkError(
          'VALIDATION_ERROR',
          `Tariff "${tariff.tariffRef}" rates must be non-negative safe integers`,
        );
      }
      // Verify max duration charge fits in safe integers at construction time
      computeTariffCost(tariff, zone.maxDurationSeconds);
      validatedTariffs.push({ ...tariff });
    }

    zonesByCode.set(normalizedCode, {
      zoneCode: normalizedCode,
      zoneLabel: zone.zoneLabel,
      maxDurationSeconds: zone.maxDurationSeconds,
      stepSeconds: zone.stepSeconds,
      tariffs: validatedTariffs,
    });
  }

  return zonesByCode;
}

/**
 * Proveedor sandbox determinista inspirado en Zaragoza OPS (`prepaid-with-refund`,
 * tramos discretos, saldo prepago, reembolso al parar, plazas libres, multas
 * e inyección de fallos sin `idempotencyKey` nativa).
 */
export class SandboxOpsProvider implements ParkingProvider {
  readonly id: string;
  readonly mode: IntegrationMode = 'sandbox';
  readonly adapterVersion = SANDBOX_ADAPTER_VERSION;

  private readonly cityId: string;
  private readonly clock: Clock;
  private readonly idGenerator: IdGenerator;
  private readonly quoteTtlSeconds: number;
  private readonly zonesByCode: Map<string, SandboxZoneTariffConfig>;
  private readonly freeSpaces: readonly FreeSpace[];
  private readonly onStateChange?:
    | ((snapshot: SandboxOpsStateSnapshot) => void)
    | undefined;

  private maxObservedNowMs: number;
  private balanceMinorUnits: number;
  private pricingVersion = 1;
  private historySeq = 0;
  private inMutation = false;
  private stateDirty = false;
  private vehicles: VehicleRef[] = [];

  private readonly preparedOps = new Map<string, PreparedRecord>();
  private readonly sessions = new Map<string, SessionState>();
  private readonly sessionsByTicketRef = new Map<string, string>();
  private readonly receipts = new Map<string, ParkingReceipt>();
  private readonly receiptsByTicketRef = new Map<string, string>();
  private readonly executedByProviderRef = new Map<string, ExecutedOperationRecord>();
  private readonly notices = new Map<string, NoticeState>();
  private readonly pendingRecharges = new Map<string, PendingRechargeRecord>();
  private readonly history: HistoryRecord[] = [];
  private readonly historyIds = new Set<string>();
  private readonly faults: InternalFaultRule[] = [];
  private readonly callCounts = createInitialCallCounts();

  constructor(options: SandboxOpsOptions = {}) {
    const id = options.id ?? SANDBOX_OPS_PROVIDER_ID;
    if (id.trim().length === 0) {
      throw new SdkError('VALIDATION_ERROR', 'SandboxOpsProvider id must be non-empty');
    }
    this.id = id;

    const cityId = options.cityId ?? ZARAGOZA_CITY_ID;
    if (cityId.trim().length === 0) {
      throw new SdkError('VALIDATION_ERROR', 'SandboxOpsProvider cityId must be non-empty');
    }
    this.cityId = cityId;

    this.clock = options.clock ?? new SystemClock();
    const initialNowMs = this.clock.nowMs();
    formatValidIsoFromMs(initialNowMs, 'Clock nowMs()');
    this.maxObservedNowMs = Math.trunc(initialNowMs);

    this.idGenerator = options.idGenerator ?? new SequentialIdGenerator('ops');

    const initialBalance = options.initialBalanceMinorUnits ?? 1500;
    if (!Number.isSafeInteger(initialBalance) || initialBalance < 0) {
      throw new SdkError(
        'VALIDATION_ERROR',
        'initialBalanceMinorUnits must be a non-negative safe integer',
      );
    }
    this.balanceMinorUnits = initialBalance;

    const quoteTtlSeconds = options.quoteTtlSeconds ?? 300;
    if (!Number.isSafeInteger(quoteTtlSeconds) || quoteTtlSeconds <= 0) {
      throw new SdkError(
        'VALIDATION_ERROR',
        'quoteTtlSeconds must be a positive safe integer',
      );
    }
    this.quoteTtlSeconds = quoteTtlSeconds;

    this.zonesByCode = validateAndIndexZones(
      options.zoneTariffs ?? ZARAGOZA_SANDBOX_ZONE_TARIFFS,
    );

    const initialVehicles = options.initialVehicles ?? [DEFAULT_ZARAGOZA_VEHICLE];
    this.vehicles = this.deduplicateVehicles(initialVehicles);

    const rawFreeSpaces = options.freeSpaces ?? ZARAGOZA_SANDBOX_FREE_SPACES;
    this.freeSpaces = rawFreeSpaces.map((space) =>
      cloneValue(parseInput(freeSpaceSchema, space, 'freeSpace')),
    );

    this.onStateChange = options.onStateChange;

    if (options.initialState !== undefined) {
      this.hydrateState(options.initialState);
      this.expireElapsedSessionsAt(this.maxObservedNowMs);
      this.flushStateChangeIfDirty();
    } else {
      const rawNotices =
        options.initialNotices ?? createDefaultZaragozaNotices(this.maxObservedNowMs);
      for (const rawNotice of rawNotices) {
        const parsedNotice = parseInput(parkingNoticeSchema, rawNotice, 'parkingNotice');
        if (normalizePlate(parsedNotice.vehicle.plate).length === 0) {
          throw new SdkError(
            'VALIDATION_ERROR',
            `Notice "${parsedNotice.noticeRef}" vehicle plate must be alphanumeric`,
          );
        }
        if (this.notices.has(parsedNotice.noticeRef)) {
          throw new SdkError(
            'VALIDATION_ERROR',
            `Duplicate noticeRef "${parsedNotice.noticeRef}"`,
          );
        }
        this.notices.set(parsedNotice.noticeRef, {
          notice: cloneValue(parsedNotice),
          cancelled: false,
        });
      }
    }
  }

  exportState(): SandboxOpsStateSnapshot {
    this.assertNotInMutation();
    return this.buildStateSnapshot();
  }

  injectFault(rule: SandboxFaultRule): void {
    this.assertNotInMutation();
    const target = rule.target ?? 'confirm';
    const remainingCalls = rule.remainingCalls ?? 1;
    if (!Number.isSafeInteger(remainingCalls) || remainingCalls <= 0) {
      throw new SdkError('VALIDATION_ERROR', 'Fault remainingCalls must be a positive safe integer');
    }
    if (rule.message !== undefined && rule.message.trim().length === 0) {
      throw new SdkError('VALIDATION_ERROR', 'Fault message must be non-empty when provided');
    }
    if (rule.providerCode !== undefined && rule.providerCode.trim().length === 0) {
      throw new SdkError('VALIDATION_ERROR', 'Fault providerCode must be non-empty when provided');
    }
    if (rule.kind === 'timeout-after-execute' && !POST_EXECUTION_TARGETS.has(target)) {
      throw new SdkError(
        'VALIDATION_ERROR',
        `Fault "timeout-after-execute" is only valid for targets: ${[...POST_EXECUTION_TARGETS].join(', ')}`,
      );
    }
    if (rule.kind === 'price-changed' && target !== 'confirm') {
      throw new SdkError(
        'VALIDATION_ERROR',
        'Fault "price-changed" is only valid for target "confirm"',
      );
    }
    if (
      rule.kind === 'price-changed' &&
      rule.errorCode !== undefined &&
      rule.errorCode !== 'QUOTE_EXPIRED'
    ) {
      throw new SdkError(
        'VALIDATION_ERROR',
        'Fault "price-changed" only supports errorCode "QUOTE_EXPIRED"',
      );
    }
    if (rule.intentKind !== undefined && target !== 'prepare' && target !== 'confirm') {
      throw new SdkError(
        'VALIDATION_ERROR',
        'Fault intentKind filter is only valid for targets "prepare" and "confirm"',
      );
    }

    this.faults.push({
      kind: rule.kind,
      target,
      remainingCalls,
      ...(rule.intentKind !== undefined ? { intentKind: rule.intentKind } : {}),
      ...(rule.errorCode !== undefined ? { errorCode: rule.errorCode } : {}),
      ...(rule.providerCode !== undefined ? { providerCode: rule.providerCode } : {}),
      ...(rule.message !== undefined ? { message: rule.message } : {}),
    });
  }

  clearFaults(): void {
    this.assertNotInMutation();
    this.faults.length = 0;
  }

  bumpPricingVersion(): void {
    this.assertNotInMutation();
    this.pricingVersion += 1;
    this.stateDirty = true;
    this.flushStateChangeIfDirty();
  }

  getCallCounts(): Readonly<Record<SandboxOperationTarget, number>> {
    return { ...this.callCounts };
  }

  getPendingRecharges(): PendingRechargeSnapshot[] {
    return [...this.pendingRecharges.values()].map((record) => ({
      orderRef: record.orderRef,
      amount: cloneValue(record.amount),
      createdAt: record.createdAt,
      completed: record.completed,
    }));
  }

  /** Simula la confirmación del callback/liquidación Redsys en pruebas controladas. */
  completeSimulatedRecharge(orderRef: string): Money {
    if (this.inMutation) {
      throw new SdkError('CONFLICT', 'Reentrant mutation is not permitted', {
        providerCode: 'OPS_REENTRANT_MUTATION',
      });
    }

    return this.runAtomicMutation(() => {
      const record = this.pendingRecharges.get(orderRef);
      if (!record) {
        throw new SdkError('VALIDATION_ERROR', `Unknown recharge order "${orderRef}"`);
      }
      if (record.completed) {
        throw new SdkError('CONFLICT', `Recharge order "${orderRef}" is already completed`);
      }

      const newBalance = checkedAddMinorUnits(
        this.balanceMinorUnits,
        record.amount.minorUnits,
        'Account balance',
      );
      const nowMs = this.effectiveNowMs();
      const nowIso = formatValidIsoFromMs(nowMs);
      const historyId = this.generateId('hist');
      if (this.historyIds.has(historyId)) {
        throw new SdkError('CONFLICT', 'Generated identifier collision', {
          providerCode: 'OPS_ID_COLLISION',
        });
      }

      const historyVehicle =
        this.vehicles[0] !== undefined
          ? cloneValue(this.vehicles[0])
          : { plate: 'ACCOUNT', country: 'ES' };

      const historyEntry: HistoryEntry = {
        id: historyId,
        operationType: 'recharge',
        vehicle: historyVehicle,
        startedAt: record.createdAt,
        endedAt: nowIso,
        amount: cloneValue(record.amount),
        status: 'ENDED',
        paymentStatus: 'SETTLED',
        providerRef: record.orderRef,
      };

      record.completed = true;
      this.balanceMinorUnits = newBalance;
      this.appendHistory(nowMs, historyEntry);
      this.stateDirty = true;

      return eur(this.balanceMinorUnits);
    });
  }

  async describe(ctx: Context): Promise<ProviderDescriptor> {
    this.validateContext(ctx);
    return providerDescriptorSchema.parse({
      providerId: this.id,
      adapterVersion: this.adapterVersion,
      mode: this.mode,
      authMethod: 'none',
      flows: ['prepaid-with-refund'],
      capabilities: {
        TIME_STEPS: 'verified',
        START: 'verified',
        EXTEND: 'verified',
        STOP_PREVIEW: 'verified',
        STOP: 'verified',
        TICKET_LOOKUP: 'verified',
        OPERATION_LOOKUP: 'verified',
        RECEIPT: 'verified',
        BALANCE: 'verified',
        RECHARGE: 'verified',
        PROVIDER_VEHICLES: 'verified',
        FREE_SPACES: 'verified',
        LIST_NOTICES: 'verified',
        CANCEL_NOTICE: 'verified',
      },
      supportsNativeIdempotency: false,
    });
  }

  async prepare(
    intent: ParkingIntent,
    ctx: Context,
  ): Promise<PreparedOperation | ParkingOutcome> {
    this.validateContext(ctx);
    const parsedIntent = parseInput(parkingIntentSchema, intent, 'parkingIntent');
    if (parsedIntent.kind !== 'cancel-notice' || parsedIntent.vehicle !== undefined) {
      const vehicle =
        parsedIntent.kind === 'cancel-notice'
          ? parsedIntent.vehicle!
          : parsedIntent.vehicle;
      if (normalizePlate(vehicle.plate).length === 0) {
        throw new SdkError('VALIDATION_ERROR', 'Vehicle plate must contain alphanumeric characters');
      }
    }

    if (this.inMutation) {
      return this.rejected(
        'CONFLICT',
        'Reentrant mutation is not permitted',
        'OPS_REENTRANT_MUTATION',
      );
    }

    return this.runAtomicMutation(() => {
      this.callCounts.prepare += 1;
      const nowMs = this.effectiveNowMs();
      this.expireElapsedSessionsAt(nowMs);

      const preFaultOutcome = this.evaluatePreFaultOutcome('prepare', parsedIntent.kind);
      if (preFaultOutcome !== undefined) {
        return preFaultOutcome;
      }

      switch (parsedIntent.kind) {
        case 'start':
          return this.prepareStart(parsedIntent, ctx, nowMs);
        case 'extend':
          return this.prepareExtend(parsedIntent, ctx, nowMs);
        case 'stop':
          return this.prepareStop(parsedIntent, ctx, nowMs);
        case 'cancel-notice':
          return this.prepareCancelNotice(parsedIntent, ctx, nowMs);
      }
    });
  }

  async confirm(req: ConfirmRequest, ctx: MutationContext): Promise<ParkingOutcome> {
    this.validateMutationContext(ctx);
    const parsedReq = parseInput(confirmRequestSchema, req, 'confirmRequest');
    const intentKind = parsedReq.prepared.intent.kind;

    if (this.inMutation) {
      return this.rejected(
        'CONFLICT',
        'Reentrant mutation is not permitted',
        'OPS_REENTRANT_MUTATION',
      );
    }

    return this.runAtomicMutation(() => {
      this.callCounts.confirm += 1;
      const nowMs = this.effectiveNowMs();
      this.expireElapsedSessionsAt(nowMs);

      const record = this.preparedOps.get(parsedReq.prepared.operationId);
      const preFault = this.consumeFault('confirm', 'pre', intentKind);
      if (preFault !== undefined) {
        if (preFault.kind === 'price-changed') {
          this.pricingVersion += 1;
          this.stateDirty = true;
          if (record !== undefined) {
            record.expired = true;
          }
          return this.rejected(
            'QUOTE_EXPIRED',
            preFault.message ?? 'Tariff or quote changed before confirmation',
            preFault.providerCode ?? 'OPS_PRICE_CHANGED',
          );
        }
        return this.applyPreFaultAsOutcome(preFault);
      }

      if (record === undefined) {
        return this.rejected(
          'QUOTE_EXPIRED',
          `Prepared operation "${parsedReq.prepared.operationId}" not found or expired`,
          'OPS_QUOTE_NOT_FOUND',
        );
      }
      if (record.consumed) {
        return this.rejected(
          'CONFLICT',
          `Prepared operation "${parsedReq.prepared.operationId}" was already confirmed`,
          'OPS_OPERATION_ALREADY_CONFIRMED',
        );
      }
      if (ctx.cityId !== record.cityId) {
        return this.rejected(
          'VALIDATION_ERROR',
          `City mismatch: expected "${record.cityId}", received "${ctx.cityId}"`,
          'OPS_CITY_MISMATCH',
        );
      }
      if (!intentsEqual(record.prepared.intent, parsedReq.prepared.intent)) {
        return this.rejected(
          'VALIDATION_ERROR',
          'Prepared intent does not match server quote',
          'OPS_INTENT_MISMATCH',
        );
      }
      if (!preparedOperationsEqual(record.prepared, parsedReq.prepared)) {
        return this.rejected(
          'VALIDATION_ERROR',
          'Prepared operation fields do not match server quote',
          'OPS_QUOTE_TAMPERED',
        );
      }

      if (
        record.expired ||
        nowMs >= record.expiresAtMs ||
        record.pricingVersion !== this.pricingVersion
      ) {
        record.expired = true;
        return this.rejected(
          'QUOTE_EXPIRED',
          'Prepared operation quote has expired',
          'OPS_QUOTE_EXPIRED',
        );
      }

      let selectedStep: TimeStepOption | undefined;
      if (intentKind === 'start' || intentKind === 'extend') {
        if (parsedReq.selectedStep !== undefined) {
          const matched = record.prepared.timeSteps?.find(
            (step) =>
              step.durationSeconds === parsedReq.selectedStep!.durationSeconds &&
              step.endAt === parsedReq.selectedStep!.endAt &&
              step.cost.minorUnits === parsedReq.selectedStep!.cost.minorUnits &&
              step.cost.currency === parsedReq.selectedStep!.cost.currency,
          );
          if (matched === undefined) {
            return this.rejected(
              'VALIDATION_ERROR',
              'Selected time step is not part of the prepared operation',
              'OPS_INVALID_STEP',
            );
          }
          selectedStep = matched;
        } else {
          selectedStep = record.defaultStep;
        }
        if (selectedStep === undefined) {
          return this.rejected(
            'VALIDATION_ERROR',
            'Missing time step for confirmation',
            'OPS_INVALID_STEP',
          );
        }
        if (nowMs >= Date.parse(selectedStep.endAt)) {
          record.expired = true;
          return this.rejected(
            'QUOTE_EXPIRED',
            'Selected parking window has already elapsed; prepare a new quote',
            'OPS_QUOTE_EXPIRED',
          );
        }
      } else if (parsedReq.selectedStep !== undefined) {
        return this.rejected(
          'VALIDATION_ERROR',
          `selectedStep is not supported for intent "${intentKind}"`,
          'OPS_INVALID_STEP',
        );
      }

      let outcome: ParkingOutcome;
      switch (record.prepared.intent.kind) {
        case 'start':
          outcome = this.confirmStart(record, selectedStep!, nowMs);
          break;
        case 'extend':
          outcome = this.confirmExtend(record, selectedStep!, nowMs);
          break;
        case 'stop':
          outcome = this.confirmStop(record, nowMs);
          break;
        case 'cancel-notice':
          outcome = this.confirmCancelNotice(record, nowMs);
          break;
      }

      if (outcome.kind === 'confirmed') {
        const postFault = this.consumeFault('confirm', 'post', intentKind);
        if (postFault !== undefined) {
          throw new SdkError(
            'OUTCOME_UNKNOWN',
            postFault.message ??
              'Simulated timeout after server execution without native idempotencyKey',
            {
              retryable: false,
              ...(postFault.providerCode !== undefined
                ? { providerCode: postFault.providerCode }
                : {}),
            },
          );
        }
      }

      return outcome;
    });
  }

  async getActiveSessions(vehicle: VehicleRef, ctx: Context): Promise<ParkingSession[]> {
    this.validateContext(ctx);
    const parsedVehicle = validateVehicle(vehicle);
    this.assertNotInMutation();

    this.callCounts.getActiveSessions += 1;
    const nowMs = this.effectiveNowMs();
    this.expireElapsedSessionsAt(nowMs);
    this.flushStateChangeIfDirty();

    this.throwIfPreFault('getActiveSessions');

    if (ctx.cityId !== this.cityId) {
      return [];
    }

    const targetKey = vehicleKey(parsedVehicle);
    const nowIso = formatValidIsoFromMs(nowMs);
    const active: ParkingSession[] = [];

    for (const state of this.sessions.values()) {
      if (
        state.session.status === 'ACTIVE' &&
        vehicleKey(state.session.vehicle) === targetKey
      ) {
        state.session = {
          ...state.session,
          lastSyncedAt: maxIso(state.session.lastSyncedAt, nowIso),
        };
        active.push(cloneValue(state.session));
      }
    }

    return active;
  }

  async getHistory(req: HistoryRequest, ctx: Context): Promise<HistoryEntry[]> {
    this.validateContext(ctx);
    const parsedReq = parseInput(historyRequestSchema, req, 'historyRequest');
    if (parsedReq.vehicle !== undefined) {
      validateVehicle(parsedReq.vehicle);
    }
    this.assertNotInMutation();

    this.callCounts.getHistory += 1;
    const nowMs = this.effectiveNowMs();
    this.expireElapsedSessionsAt(nowMs);
    this.flushStateChangeIfDirty();

    this.throwIfPreFault('getHistory');

    if (ctx.cityId !== this.cityId) {
      return [];
    }

    const cutoffMs =
      parsedReq.days !== undefined
        ? nowMs - parsedReq.days * DAY_MS
        : Number.NEGATIVE_INFINITY;
    const filterVehicleKey =
      parsedReq.vehicle !== undefined ? vehicleKey(parsedReq.vehicle) : undefined;

    const matching = this.history.filter((record) => {
      if (record.occurredAtMs < cutoffMs) {
        return false;
      }
      if (filterVehicleKey !== undefined && vehicleKey(record.entry.vehicle) !== filterVehicleKey) {
        return false;
      }
      return true;
    });

    matching.sort((a, b) => b.occurredAtMs - a.occurredAtMs || b.seq - a.seq);

    const limited =
      parsedReq.limit !== undefined ? matching.slice(0, parsedReq.limit) : matching;
    return limited.map((record) => cloneValue(record.entry));
  }

  async lookupOperation(req: OperationLookup, ctx: Context): Promise<ParkingOutcome> {
    this.validateContext(ctx);
    const parsedReq = parseInput(operationLookupSchema, req, 'operationLookup');
    if (parsedReq.vehicle !== undefined) {
      validateVehicle(parsedReq.vehicle);
    }
    if (this.inMutation) {
      return this.rejected(
        'CONFLICT',
        'Reentrant provider access during active mutation is not permitted',
        'OPS_REENTRANT_MUTATION',
      );
    }

    this.callCounts.lookupOperation += 1;
    const nowMs = this.effectiveNowMs();
    this.expireElapsedSessionsAt(nowMs);
    this.flushStateChangeIfDirty();

    const preFaultOutcome = this.evaluatePreFaultOutcome('lookupOperation');
    if (preFaultOutcome !== undefined) {
      return preFaultOutcome;
    }

    if (ctx.cityId !== this.cityId || parsedReq.providerRef === undefined) {
      return {
        kind: 'unknown',
        ...(parsedReq.providerRef !== undefined ? { providerRef: parsedReq.providerRef } : {}),
      };
    }

    const executed = this.executedByProviderRef.get(parsedReq.providerRef);
    if (executed === undefined) {
      return { kind: 'unknown', providerRef: parsedReq.providerRef };
    }

    if (
      parsedReq.vehicle !== undefined &&
      (executed.vehicle === undefined ||
        vehicleKey(executed.vehicle) !== vehicleKey(parsedReq.vehicle))
    ) {
      return { kind: 'unknown', providerRef: parsedReq.providerRef };
    }

    return {
      kind: 'confirmed',
      providerRef: executed.providerRef,
      ...(executed.sessionSnapshot !== undefined
        ? { session: cloneValue(executed.sessionSnapshot) }
        : {}),
      ...(executed.receiptSnapshot !== undefined
        ? { receipt: cloneValue(executed.receiptSnapshot) }
        : {}),
    };
  }

  async getReceipt(req: ReceiptRequest, ctx: Context): Promise<ParkingReceipt> {
    this.validateContext(ctx);
    const parsedReq = parseInput(receiptRequestSchema, req, 'receiptRequest');
    this.assertNotInMutation();

    this.callCounts.getReceipt += 1;
    this.expireElapsedSessionsAt(this.effectiveNowMs());
    this.flushStateChangeIfDirty();

    this.throwIfPreFault('getReceipt');

    if (ctx.cityId !== this.cityId) {
      throw new SdkError(
        'PROVIDER_ERROR',
        `Receipt not found for "${parsedReq.providerTicketRef}"`,
        { providerCode: 'OPS_RECEIPT_NOT_FOUND' },
      );
    }

    const receiptId = this.receiptsByTicketRef.get(parsedReq.providerTicketRef);
    const receipt = receiptId !== undefined ? this.receipts.get(receiptId) : undefined;

    if (
      receipt === undefined ||
      (parsedReq.sessionId !== undefined && receipt.sessionId !== parsedReq.sessionId)
    ) {
      throw new SdkError(
        'PROVIDER_ERROR',
        `Receipt not found for "${parsedReq.providerTicketRef}"`,
        { providerCode: 'OPS_RECEIPT_NOT_FOUND' },
      );
    }

    return cloneValue(receipt);
  }

  async getBalance(ctx: Context): Promise<Money> {
    this.validateContext(ctx);
    this.assertNotInMutation();
    this.callCounts.getBalance += 1;
    this.expireElapsedSessionsAt(this.effectiveNowMs());
    this.flushStateChangeIfDirty();

    this.throwIfPreFault('getBalance');
    return eur(this.balanceMinorUnits);
  }

  async startRecharge(amount: Money, ctx: MutationContext): Promise<ExternalAction> {
    this.validateMutationContext(ctx);
    const parsedAmount = parseInput(moneySchema, amount, 'rechargeAmount');
    if (parsedAmount.minorUnits <= 0) {
      throw new SdkError('VALIDATION_ERROR', 'Recharge amount must be greater than zero');
    }
    if (ctx.cityId !== this.cityId) {
      throw new SdkError(
        'VALIDATION_ERROR',
        `Unsupported city "${ctx.cityId}" for provider "${this.id}"`,
      );
    }
    if (this.inMutation) {
      throw new SdkError('CONFLICT', 'Reentrant mutation is not permitted', {
        providerCode: 'OPS_REENTRANT_MUTATION',
      });
    }

    return this.runAtomicMutation(() => {
      this.callCounts.startRecharge += 1;
      const nowMs = this.effectiveNowMs();
      this.expireElapsedSessionsAt(nowMs);

      this.throwIfPreFault('startRecharge');

      const nowIso = formatValidIsoFromMs(nowMs);
      const orderRef = this.generateId('redsys');
      if (this.pendingRecharges.has(orderRef)) {
        throw new SdkError('CONFLICT', `Duplicate recharge order "${orderRef}"`);
      }

      const merchantParamsJson = JSON.stringify({
        Ds_Merchant_Amount: String(parsedAmount.minorUnits),
        Ds_Merchant_Currency: '978',
        Ds_Merchant_Order: orderRef,
        Ds_Merchant_MerchantCode: '999008881',
        Ds_Merchant_Terminal: '001',
      });

      const action: ExternalAction = {
        kind: 'form_post',
        url: SANDBOX_REDSYS_URL,
        allowedHost: SANDBOX_REDSYS_HOST,
        purpose: 'recharge',
        fields: {
          Ds_SignatureVersion: 'HMAC_SHA256_V1',
          Ds_MerchantParameters: encodeBase64Utf8(merchantParamsJson),
          Ds_Signature: `sandbox-sig-${orderRef}`,
          Ds_Order: orderRef,
        },
      };

      this.pendingRecharges.set(orderRef, {
        orderRef,
        amount: cloneValue(parsedAmount),
        createdAt: nowIso,
        completed: false,
      });
      this.stateDirty = true;

      const postFault = this.consumeFault('startRecharge', 'post');
      if (postFault !== undefined) {
        throw new SdkError(
          'OUTCOME_UNKNOWN',
          postFault.message ?? 'Simulated timeout after starting recharge order',
          {
            retryable: false,
            ...(postFault.providerCode !== undefined
              ? { providerCode: postFault.providerCode }
              : {}),
          },
        );
      }

      return action;
    });
  }

  async getProviderVehicles(ctx: Context): Promise<VehicleRef[]> {
    this.validateContext(ctx);
    this.assertNotInMutation();
    this.callCounts.getProviderVehicles += 1;
    this.throwIfPreFault('getProviderVehicles');

    if (ctx.cityId !== this.cityId) {
      return [];
    }
    return this.vehicles.map((vehicle) => cloneValue(vehicle));
  }

  async syncProviderVehicles(vehicles: VehicleRef[], ctx: MutationContext): Promise<void> {
    this.validateMutationContext(ctx);
    if (!Array.isArray(vehicles)) {
      throw new SdkError('VALIDATION_ERROR', 'vehicles must be an array');
    }
    if (this.inMutation) {
      throw new SdkError('CONFLICT', 'Reentrant mutation is not permitted', {
        providerCode: 'OPS_REENTRANT_MUTATION',
      });
    }

    const deduplicated = this.deduplicateVehicles(vehicles);

    this.runAtomicMutation(() => {
      this.callCounts.syncProviderVehicles += 1;
      this.throwIfPreFault('syncProviderVehicles');

      if (ctx.cityId !== this.cityId) {
        throw new SdkError(
          'VALIDATION_ERROR',
          `Unsupported city "${ctx.cityId}" for provider "${this.id}"`,
        );
      }

      this.vehicles = deduplicated;
      this.stateDirty = true;

      const postFault = this.consumeFault('syncProviderVehicles', 'post');
      if (postFault !== undefined) {
        throw new SdkError(
          'OUTCOME_UNKNOWN',
          postFault.message ?? 'Simulated timeout after syncing provider vehicles',
          {
            retryable: false,
            ...(postFault.providerCode !== undefined
              ? { providerCode: postFault.providerCode }
              : {}),
          },
        );
      }
    });
  }

  async getFreeSpaces(req: FreeSpacesRequest, ctx: Context): Promise<FreeSpace[]> {
    this.validateContext(ctx);
    const parsedReq = parseInput(freeSpacesRequestSchema, req, 'freeSpacesRequest');
    this.assertNotInMutation();

    this.callCounts.getFreeSpaces += 1;
    const nowIso = this.effectiveNowIso();
    this.throwIfPreFault('getFreeSpaces');

    if (ctx.cityId !== this.cityId) {
      return [];
    }

    const maxDistanceMeters =
      parsedReq.radiusMinutes !== undefined
        ? parsedReq.radiusMinutes * WALKING_METERS_PER_MINUTE
        : Number.POSITIVE_INFINITY;

    const withDistance = this.freeSpaces
      .map((space) => ({
        space,
        distanceMeters: haversineMeters(parsedReq.coordinates, space.coordinates),
      }))
      .filter((item) => item.distanceMeters <= maxDistanceMeters);

    withDistance.sort(
      (a, b) =>
        a.distanceMeters - b.distanceMeters ||
        a.space.spaceId.localeCompare(b.space.spaceId),
    );

    const limited =
      parsedReq.maxResults !== undefined
        ? withDistance.slice(0, parsedReq.maxResults)
        : withDistance;

    return limited.map(({ space }) => ({
      ...cloneValue(space),
      updatedAt: nowIso,
    }));
  }

  async listNotices(vehicle: VehicleRef, ctx: Context): Promise<ParkingNotice[]> {
    this.validateContext(ctx);
    const parsedVehicle = validateVehicle(vehicle);
    this.assertNotInMutation();

    this.callCounts.listNotices += 1;
    const nowMs = this.effectiveNowMs();
    this.throwIfPreFault('listNotices');

    if (ctx.cityId !== this.cityId) {
      return [];
    }

    const targetKey = vehicleKey(parsedVehicle);
    const result: ParkingNotice[] = [];
    for (const state of this.notices.values()) {
      if (!state.cancelled && vehicleKey(state.notice.vehicle) === targetKey) {
        result.push({
          ...cloneValue(state.notice),
          cancellable: this.isNoticeCancellableAt(state, nowMs),
        });
      }
    }
    return result;
  }

  private prepareStart(
    intent: Extract<ParkingIntent, { kind: 'start' }>,
    ctx: Context,
    nowMs: number,
  ): PreparedOperation | ParkingOutcome {
    const normalizedZoneCode = intent.zoneRef.trim().toUpperCase();
    const zoneConfig =
      ctx.cityId === this.cityId ? this.zonesByCode.get(normalizedZoneCode) : undefined;
    if (zoneConfig === undefined) {
      return this.rejected(
        'ZONE_UNKNOWN',
        `Unknown parking zone "${intent.zoneRef}" in city "${ctx.cityId}"`,
        'OPS_ZONE_UNKNOWN',
      );
    }

    const activeExisting = this.findActiveSessionByVehicle(intent.vehicle);
    if (activeExisting !== undefined) {
      return this.rejected(
        'CONFLICT',
        `Vehicle already has active session "${activeExisting.session.providerTicketRef}"`,
        'OPS_ACTIVE_SESSION_EXISTS',
      );
    }

    const tariff =
      intent.tariffRef !== undefined
        ? zoneConfig.tariffs.find((t) => t.tariffRef === intent.tariffRef)
        : zoneConfig.tariffs[0];
    if (tariff === undefined) {
      return this.rejected(
        'VALIDATION_ERROR',
        `Unknown tariff "${intent.tariffRef}" for zone "${zoneConfig.zoneCode}"`,
        'OPS_TARIFF_UNKNOWN',
      );
    }

    const timeSteps: TimeStepOption[] = [];
    for (
      let duration = zoneConfig.stepSeconds;
      duration <= zoneConfig.maxDurationSeconds;
      duration += zoneConfig.stepSeconds
    ) {
      timeSteps.push({
        durationSeconds: duration,
        endAt: formatValidIsoFromMs(nowMs + duration * 1000, 'Step endAt'),
        cost: eur(computeTariffCost(tariff, duration)),
      });
    }

    let defaultStep: TimeStepOption | undefined;
    if (intent.durationSeconds !== undefined) {
      if (intent.durationSeconds > zoneConfig.maxDurationSeconds) {
        return this.rejected(
          'VALIDATION_ERROR',
          `Requested duration ${intent.durationSeconds}s exceeds zone maximum ${zoneConfig.maxDurationSeconds}s`,
          'OPS_MAX_DURATION_EXCEEDED',
        );
      }
      defaultStep = timeSteps.find((step) => step.durationSeconds >= intent.durationSeconds!);
    } else {
      defaultStep =
        timeSteps.find((step) => step.durationSeconds === 3600) ?? timeSteps[0];
    }

    if (defaultStep === undefined) {
      return this.rejected(
        'VALIDATION_ERROR',
        'No discrete time step available for requested duration',
        'OPS_MAX_DURATION_EXCEEDED',
      );
    }

    const expiresAtMs = nowMs + this.quoteTtlSeconds * 1000;
    const expiresAtIso = formatValidIsoFromMs(expiresAtMs, 'Quote expiresAt');
    const operationId = this.generateId('op');
    if (this.preparedOps.has(operationId)) {
      return this.rejected('CONFLICT', `Duplicate operationId "${operationId}"`);
    }
    const authRef = this.generateId('auth');
    const nowIso = formatValidIsoFromMs(nowMs);

    const prepared = preparedOperationSchema.parse({
      operationId,
      intent: cloneValue(intent),
      expiresAt: expiresAtIso,
      quote: {
        base: cloneValue(defaultStep.cost),
        total: cloneValue(defaultStep.cost),
      },
      timeSteps,
      accumulated: {
        durationSeconds: 0,
        amount: eur(0),
      },
      availableTariffs: zoneConfig.tariffs.map(toTariffOption),
      providerAuthorizationRef: authRef,
    });

    this.preparedOps.set(operationId, {
      prepared,
      cityId: ctx.cityId,
      preparedAtMs: nowMs,
      preparedAtIso: nowIso,
      expiresAtMs,
      pricingVersion: this.pricingVersion,
      consumed: false,
      expired: false,
      defaultStep,
      zoneConfig,
      tariff,
    });

    return cloneValue(prepared);
  }

  private prepareExtend(
    intent: Extract<ParkingIntent, { kind: 'extend' }>,
    ctx: Context,
    nowMs: number,
  ): PreparedOperation | ParkingOutcome {
    const state = this.findActiveSessionByRefAndVehicle(intent.ticketRef, intent.vehicle, ctx.cityId);
    if (state === undefined) {
      return this.rejected(
        'CONFLICT',
        `Active session not found for ticket "${intent.ticketRef}"`,
        'OPS_SESSION_NOT_ACTIVE',
      );
    }
    if (state.session.extensionPermitted === false || state.session.confirmedEndAt === undefined) {
      return this.rejected(
        'CONFLICT',
        `Session "${intent.ticketRef}" does not permit extension`,
        'OPS_EXTENSION_NOT_PERMITTED',
      );
    }

    const confirmedEndAtMs = Date.parse(state.session.confirmedEndAt);
    const startedAtMs = Date.parse(state.session.startedAt);
    const currentTotalDurationSeconds = Math.round((confirmedEndAtMs - startedAtMs) / 1000);
    const remainingAllowedSeconds =
      state.zoneConfig.maxDurationSeconds - currentTotalDurationSeconds;

    if (remainingAllowedSeconds < state.zoneConfig.stepSeconds) {
      return this.rejected(
        'CONFLICT',
        'Maximum parking duration reached for this zone',
        'OPS_MAX_DURATION_REACHED',
      );
    }
    if (intent.durationSeconds > remainingAllowedSeconds) {
      return this.rejected(
        'VALIDATION_ERROR',
        `Extension ${intent.durationSeconds}s exceeds remaining allowed ${remainingAllowedSeconds}s`,
        'OPS_MAX_DURATION_EXCEEDED',
      );
    }

    const timeSteps: TimeStepOption[] = [];
    for (
      let addSeconds = state.zoneConfig.stepSeconds;
      addSeconds <= remainingAllowedSeconds;
      addSeconds += state.zoneConfig.stepSeconds
    ) {
      const newTotalDuration = currentTotalDurationSeconds + addSeconds;
      const incrementalMinorUnits = Math.max(
        0,
        computeTariffCost(state.tariff, newTotalDuration) - state.paidMinorUnits,
      );
      timeSteps.push({
        durationSeconds: addSeconds,
        endAt: formatValidIsoFromMs(confirmedEndAtMs + addSeconds * 1000, 'Extension endAt'),
        cost: eur(incrementalMinorUnits),
      });
    }

    const defaultStep = timeSteps.find(
      (step) => step.durationSeconds >= intent.durationSeconds,
    );
    if (defaultStep === undefined) {
      return this.rejected(
        'VALIDATION_ERROR',
        'No extension step available for requested duration',
        'OPS_MAX_DURATION_EXCEEDED',
      );
    }

    const expiresAtMs = nowMs + this.quoteTtlSeconds * 1000;
    const expiresAtIso = formatValidIsoFromMs(expiresAtMs, 'Quote expiresAt');
    const operationId = this.generateId('op');
    if (this.preparedOps.has(operationId)) {
      return this.rejected('CONFLICT', `Duplicate operationId "${operationId}"`);
    }
    const authRef = this.generateId('auth');
    const nowIso = formatValidIsoFromMs(nowMs);

    const prepared = preparedOperationSchema.parse({
      operationId,
      intent: cloneValue(intent),
      expiresAt: expiresAtIso,
      quote: {
        base: cloneValue(defaultStep.cost),
        total: cloneValue(defaultStep.cost),
      },
      timeSteps,
      accumulated: {
        durationSeconds: currentTotalDurationSeconds,
        amount: eur(state.paidMinorUnits),
      },
      providerAuthorizationRef: authRef,
    });

    this.preparedOps.set(operationId, {
      prepared,
      cityId: ctx.cityId,
      preparedAtMs: nowMs,
      preparedAtIso: nowIso,
      expiresAtMs,
      pricingVersion: this.pricingVersion,
      consumed: false,
      expired: false,
      defaultStep,
      zoneConfig: state.zoneConfig,
      tariff: state.tariff,
      sessionId: state.session.id,
      expectedConfirmedEndAt: state.session.confirmedEndAt,
    });

    return cloneValue(prepared);
  }

  private prepareStop(
    intent: Extract<ParkingIntent, { kind: 'stop' }>,
    ctx: Context,
    nowMs: number,
  ): PreparedOperation | ParkingOutcome {
    const state = this.findActiveSessionByRefAndVehicle(intent.ticketRef, intent.vehicle, ctx.cityId);
    if (state === undefined || state.session.confirmedEndAt === undefined) {
      return this.rejected(
        'CONFLICT',
        `Active session not found for ticket "${intent.ticketRef}"`,
        'OPS_SESSION_NOT_ACTIVE',
      );
    }

    const startedAtMs = Date.parse(state.session.startedAt);
    const elapsedSeconds = Math.max(0, Math.floor((nowMs - startedAtMs) / 1000));

    let consumedMinorUnits: number;
    let refundMinorUnits: number;
    if (state.session.refundable === true) {
      const rawConsumed = ceilDivHourlyMinorUnits(
        elapsedSeconds,
        state.tariff.minorUnitsPerHour,
      );
      consumedMinorUnits = Math.min(state.paidMinorUnits, rawConsumed);
      refundMinorUnits = state.paidMinorUnits - consumedMinorUnits;
    } else {
      consumedMinorUnits = state.paidMinorUnits;
      refundMinorUnits = 0;
    }

    const expiresAtMs = nowMs + this.quoteTtlSeconds * 1000;
    const expiresAtIso = formatValidIsoFromMs(expiresAtMs, 'Quote expiresAt');
    const operationId = this.generateId('op');
    if (this.preparedOps.has(operationId)) {
      return this.rejected('CONFLICT', `Duplicate operationId "${operationId}"`);
    }
    const authRef = this.generateId('auth');
    const nowIso = formatValidIsoFromMs(nowMs);

    const prepared = preparedOperationSchema.parse({
      operationId,
      intent: cloneValue(intent),
      expiresAt: expiresAtIso,
      quote: {
        base: eur(state.paidMinorUnits),
        total: eur(consumedMinorUnits),
        refund: eur(refundMinorUnits),
      },
      accumulated: {
        durationSeconds: elapsedSeconds,
        amount: eur(consumedMinorUnits),
      },
      providerAuthorizationRef: authRef,
    });

    this.preparedOps.set(operationId, {
      prepared,
      cityId: ctx.cityId,
      preparedAtMs: nowMs,
      preparedAtIso: nowIso,
      expiresAtMs,
      pricingVersion: this.pricingVersion,
      consumed: false,
      expired: false,
      sessionId: state.session.id,
      expectedConfirmedEndAt: state.session.confirmedEndAt,
      expectedPaidMinorUnits: state.paidMinorUnits,
      stopFinalCostMinorUnits: consumedMinorUnits,
      stopRefundMinorUnits: refundMinorUnits,
    });

    return cloneValue(prepared);
  }

  private prepareCancelNotice(
    intent: Extract<ParkingIntent, { kind: 'cancel-notice' }>,
    ctx: Context,
    nowMs: number,
  ): PreparedOperation | ParkingOutcome {
    const noticeState =
      ctx.cityId === this.cityId ? this.notices.get(intent.noticeRef) : undefined;
    if (noticeState === undefined) {
      return this.rejected(
        'CONFLICT',
        `Notice "${intent.noticeRef}" not found`,
        'OPS_NOTICE_NOT_FOUND',
      );
    }

    if (
      intent.vehicle !== undefined &&
      vehicleKey(intent.vehicle) !== vehicleKey(noticeState.notice.vehicle)
    ) {
      return this.rejected(
        'VALIDATION_ERROR',
        `Notice "${intent.noticeRef}" belongs to another vehicle`,
        'OPS_VEHICLE_MISMATCH',
      );
    }

    if (noticeState.cancelled) {
      return this.rejected(
        'CONFLICT',
        `Notice "${intent.noticeRef}" has already been cancelled`,
        'OPS_NOTICE_ALREADY_CANCELLED',
      );
    }
    if (!noticeState.notice.cancellable) {
      return this.rejected(
        'CONFLICT',
        `Notice "${intent.noticeRef}" is not cancellable`,
        'OPS_NOTICE_NOT_CANCELLABLE',
      );
    }

    const deadlineMs =
      noticeState.notice.deadlineAt !== undefined
        ? Date.parse(noticeState.notice.deadlineAt)
        : Number.POSITIVE_INFINITY;
    if (!this.isNoticeCancellableAt(noticeState, nowMs)) {
      return this.rejected(
        'CONFLICT',
        `Cancellation deadline expired for notice "${intent.noticeRef}"`,
        'OPS_NOTICE_DEADLINE_EXPIRED',
      );
    }

    const expiresAtMs = Math.min(nowMs + this.quoteTtlSeconds * 1000, deadlineMs);
    const expiresAtIso = formatValidIsoFromMs(expiresAtMs, 'Quote expiresAt');
    const operationId = this.generateId('op');
    if (this.preparedOps.has(operationId)) {
      return this.rejected('CONFLICT', `Duplicate operationId "${operationId}"`);
    }
    const authRef = this.generateId('auth');
    const nowIso = formatValidIsoFromMs(nowMs);

    const prepared = preparedOperationSchema.parse({
      operationId,
      intent: cloneValue(intent),
      expiresAt: expiresAtIso,
      quote: {
        base: cloneValue(noticeState.notice.amount),
        total: cloneValue(noticeState.notice.amount),
      },
      providerAuthorizationRef: authRef,
    });

    this.preparedOps.set(operationId, {
      prepared,
      cityId: ctx.cityId,
      preparedAtMs: nowMs,
      preparedAtIso: nowIso,
      expiresAtMs,
      pricingVersion: this.pricingVersion,
      consumed: false,
      expired: false,
      noticeRef: noticeState.notice.noticeRef,
    });

    return cloneValue(prepared);
  }

  private confirmStart(
    record: PreparedRecord,
    step: TimeStepOption,
    nowMs: number,
  ): ParkingOutcome {
    const intent = record.prepared.intent;
    if (intent.kind !== 'start' || !record.zoneConfig || !record.tariff) {
      return this.rejected('VALIDATION_ERROR', 'Invalid prepared start record');
    }

    if (this.findActiveSessionByVehicle(intent.vehicle) !== undefined) {
      return this.rejected(
        'CONFLICT',
        'Vehicle already has an active parking session',
        'OPS_ACTIVE_SESSION_EXISTS',
      );
    }

    if (this.balanceMinorUnits < step.cost.minorUnits) {
      return this.rejected(
        'INSUFFICIENT_BALANCE',
        `Insufficient balance: need ${step.cost.minorUnits} cents, have ${this.balanceMinorUnits} cents`,
        'OPS_INSUFFICIENT_BALANCE',
      );
    }

    // Generate all IDs & build all records BEFORE mutating any state
    const sessionId = this.generateId('sess');
    const ticketRef = this.generateId('tkt');
    const opRef = this.generateId('opref');
    const paymentRef = this.generateId('pay');
    const receiptId = this.generateId('rcpt');
    const historyId = this.generateId('hist');

    if (
      this.sessions.has(sessionId) ||
      this.sessionsByTicketRef.has(ticketRef) ||
      this.receipts.has(receiptId) ||
      this.receiptsByTicketRef.has(ticketRef) ||
      this.executedByProviderRef.has(opRef) ||
      this.historyIds.has(historyId)
    ) {
      return this.rejected('CONFLICT', 'Generated identifier collision', 'OPS_ID_COLLISION');
    }

    const nowIso = formatValidIsoFromMs(nowMs);
    const newBalance = this.balanceMinorUnits - step.cost.minorUnits;
    const extensionPermitted =
      record.zoneConfig.maxDurationSeconds - step.durationSeconds >=
      record.zoneConfig.stepSeconds;

    const session: ParkingSession = {
      id: sessionId,
      cityId: record.cityId,
      providerId: this.id,
      adapterVersion: this.adapterVersion,
      mode: this.mode,
      environment: 'demo',
      flow: 'prepaid-with-refund',
      status: 'ACTIVE',
      paymentStatus: 'BALANCE_DEDUCTED',
      vehicle: cloneValue(intent.vehicle),
      zoneRef: record.zoneConfig.zoneCode,
      zoneLabel: record.zoneConfig.zoneLabel,
      tariffRef: record.tariff.tariffRef,
      startedAt: record.preparedAtIso,
      confirmedEndAt: step.endAt,
      extensionPermitted,
      refundable: record.tariff.refundable,
      providerTicketRef: ticketRef,
      providerOperationRef: opRef,
      settlement: {
        authorizedAmount: cloneValue(step.cost),
        capturedAmount: cloneValue(step.cost),
        providerPaymentRef: paymentRef,
        updatedAt: nowIso,
      },
      lastSyncedAt: nowIso,
    };

    const receipt: ParkingReceipt = {
      receiptId,
      sessionId,
      providerReference: ticketRef,
      issuedAt: nowIso,
      total: cloneValue(step.cost),
      items: [
        {
          label: `Estacionamiento ${record.zoneConfig.zoneCode} (${formatDurationLabel(step.durationSeconds)})`,
          amount: cloneValue(step.cost),
        },
      ],
      providerName: OPS_PROVIDER_NAME,
    };

    const historyEntry: HistoryEntry = {
      id: historyId,
      operationType: 'start',
      vehicle: cloneValue(intent.vehicle),
      zoneRef: record.zoneConfig.zoneCode,
      startedAt: record.preparedAtIso,
      endedAt: step.endAt,
      amount: cloneValue(step.cost),
      status: 'ACTIVE',
      paymentStatus: 'BALANCE_DEDUCTED',
      providerRef: opRef,
    };

    const executedRecord: ExecutedOperationRecord = {
      providerRef: opRef,
      intentKind: 'start',
      vehicle: cloneValue(intent.vehicle),
      sessionSnapshot: cloneValue(session),
      receiptSnapshot: cloneValue(receipt),
    };

    // Atomic commit block (zero throwing calls below)
    this.balanceMinorUnits = newBalance;
    this.sessions.set(sessionId, {
      session,
      zoneConfig: record.zoneConfig,
      tariff: record.tariff,
      paidMinorUnits: step.cost.minorUnits,
      paymentRef,
      receiptId,
    });
    this.sessionsByTicketRef.set(ticketRef, sessionId);
    this.receipts.set(receiptId, receipt);
    this.receiptsByTicketRef.set(ticketRef, receiptId);
    this.executedByProviderRef.set(opRef, executedRecord);
    this.appendHistory(nowMs, historyEntry);
    record.consumed = true;
    this.stateDirty = true;

    return {
      kind: 'confirmed',
      session: cloneValue(session),
      providerRef: opRef,
      receipt: cloneValue(receipt),
    };
  }

  private confirmExtend(
    record: PreparedRecord,
    step: TimeStepOption,
    nowMs: number,
  ): ParkingOutcome {
    const intent = record.prepared.intent;
    const state =
      record.sessionId !== undefined ? this.sessions.get(record.sessionId) : undefined;
    if (
      intent.kind !== 'extend' ||
      state === undefined ||
      state.session.status !== 'ACTIVE' ||
      state.session.confirmedEndAt === undefined ||
      state.session.confirmedEndAt !== record.expectedConfirmedEndAt
    ) {
      return this.rejected(
        'CONFLICT',
        'Target parking session is no longer active or was modified',
        'OPS_SESSION_STATE_CHANGED',
      );
    }

    if (step.cost.minorUnits > Number.MAX_SAFE_INTEGER - state.paidMinorUnits) {
      return this.rejected(
        'CONFLICT',
        'Session paid amount exceeds safe integer bounds',
        'OPS_AMOUNT_OVERFLOW',
      );
    }

    if (this.balanceMinorUnits < step.cost.minorUnits) {
      return this.rejected(
        'INSUFFICIENT_BALANCE',
        `Insufficient balance: need ${step.cost.minorUnits} cents, have ${this.balanceMinorUnits} cents`,
        'OPS_INSUFFICIENT_BALANCE',
      );
    }

    const opRef = this.generateId('opref');
    const historyId = this.generateId('hist');
    if (this.executedByProviderRef.has(opRef) || this.historyIds.has(historyId)) {
      return this.rejected('CONFLICT', 'Generated identifier collision', 'OPS_ID_COLLISION');
    }

    const nowIso = formatValidIsoFromMs(nowMs);
    const newBalance = this.balanceMinorUnits - step.cost.minorUnits;
    const newPaidMinorUnits = state.paidMinorUnits + step.cost.minorUnits;
    const newConfirmedEndAt = step.endAt;

    const newTotalDurationSeconds = Math.round(
      (Date.parse(newConfirmedEndAt) - Date.parse(state.session.startedAt)) / 1000,
    );
    const extensionPermitted =
      state.zoneConfig.maxDurationSeconds - newTotalDurationSeconds >=
      state.zoneConfig.stepSeconds;

    const updatedSession: ParkingSession = {
      ...state.session,
      confirmedEndAt: newConfirmedEndAt,
      extensionPermitted,
      providerOperationRef: opRef,
      settlement: {
        authorizedAmount: eur(newPaidMinorUnits),
        capturedAmount: eur(newPaidMinorUnits),
        providerPaymentRef: state.paymentRef,
        updatedAt: nowIso,
      },
      lastSyncedAt: maxIso(state.session.lastSyncedAt, nowIso),
    };

    const existingReceipt = this.receipts.get(state.receiptId);
    const updatedReceipt: ParkingReceipt =
      existingReceipt !== undefined
        ? {
            ...existingReceipt,
            issuedAt: nowIso,
            total: eur(newPaidMinorUnits),
            items: [
              ...existingReceipt.items,
              {
                label: `Ampliación ${state.zoneConfig.zoneCode} (${formatDurationLabel(step.durationSeconds)})`,
                amount: cloneValue(step.cost),
              },
            ],
          }
        : {
            receiptId: state.receiptId,
            sessionId: state.session.id,
            providerReference: state.session.providerTicketRef ?? state.session.id,
            issuedAt: nowIso,
            total: eur(newPaidMinorUnits),
            items: [
              {
                label: `Ampliación ${state.zoneConfig.zoneCode}`,
                amount: eur(newPaidMinorUnits),
              },
            ],
            providerName: OPS_PROVIDER_NAME,
          };

    const historyEntry: HistoryEntry = {
      id: historyId,
      operationType: 'extend',
      vehicle: cloneValue(intent.vehicle),
      zoneRef: state.zoneConfig.zoneCode,
      startedAt: state.session.startedAt,
      endedAt: newConfirmedEndAt,
      amount: cloneValue(step.cost),
      status: 'ACTIVE',
      paymentStatus: 'BALANCE_DEDUCTED',
      providerRef: opRef,
    };

    const executedRecord: ExecutedOperationRecord = {
      providerRef: opRef,
      intentKind: 'extend',
      vehicle: cloneValue(intent.vehicle),
      sessionSnapshot: cloneValue(updatedSession),
      receiptSnapshot: cloneValue(updatedReceipt),
    };

    // Atomic commit block
    this.balanceMinorUnits = newBalance;
    state.paidMinorUnits = newPaidMinorUnits;
    state.session = updatedSession;
    this.receipts.set(state.receiptId, updatedReceipt);
    this.executedByProviderRef.set(opRef, executedRecord);
    this.appendHistory(nowMs, historyEntry);
    record.consumed = true;
    this.stateDirty = true;

    return {
      kind: 'confirmed',
      session: cloneValue(updatedSession),
      providerRef: opRef,
      receipt: cloneValue(updatedReceipt),
    };
  }

  private confirmStop(record: PreparedRecord, nowMs: number): ParkingOutcome {
    const intent = record.prepared.intent;
    const state =
      record.sessionId !== undefined ? this.sessions.get(record.sessionId) : undefined;
    if (intent.kind !== 'stop' || state === undefined || state.session.status !== 'ACTIVE') {
      return this.rejected(
        'CONFLICT',
        'Target parking session is no longer active',
        'OPS_SESSION_NOT_ACTIVE',
      );
    }

    if (
      state.session.confirmedEndAt !== record.expectedConfirmedEndAt ||
      state.paidMinorUnits !== record.expectedPaidMinorUnits
    ) {
      record.expired = true;
      return this.rejected(
        'QUOTE_EXPIRED',
        'Stop preview is stale because the parking session changed',
        'OPS_STOP_QUOTE_STALE',
      );
    }

    const effectiveElapsedSeconds = Math.max(
      0,
      Math.floor((nowMs - Date.parse(state.session.startedAt)) / 1000),
    );
    const recomputedConsumed =
      state.session.refundable === true
        ? Math.min(
            state.paidMinorUnits,
            ceilDivHourlyMinorUnits(effectiveElapsedSeconds, state.tariff.minorUnitsPerHour),
          )
        : state.paidMinorUnits;

    if (recomputedConsumed !== record.stopFinalCostMinorUnits) {
      record.expired = true;
      return this.rejected(
        'QUOTE_EXPIRED',
        'Elapsed parking charge changed since stop preview; preview stop again',
        'OPS_STOP_QUOTE_EXPIRED',
      );
    }

    const finalCostMinorUnits = recomputedConsumed;
    const refundMinorUnits = record.stopRefundMinorUnits ?? 0;

    if (refundMinorUnits > Number.MAX_SAFE_INTEGER - this.balanceMinorUnits) {
      return this.rejected(
        'CONFLICT',
        'Balance overflow when crediting stop refund',
        'OPS_BALANCE_OVERFLOW',
      );
    }

    const opRef = this.generateId('opref');
    const historyId = this.generateId('hist');
    if (this.executedByProviderRef.has(opRef) || this.historyIds.has(historyId)) {
      return this.rejected('CONFLICT', 'Generated identifier collision', 'OPS_ID_COLLISION');
    }

    const nowIso = formatValidIsoFromMs(nowMs);
    const newBalance = this.balanceMinorUnits + refundMinorUnits;
    const finalPaymentStatus = refundMinorUnits > 0 ? 'REFUNDED' : 'SETTLED';

    const updatedSession: ParkingSession = {
      ...state.session,
      status: 'ENDED',
      endedAt: nowIso,
      paymentStatus: finalPaymentStatus,
      extensionPermitted: false,
      providerOperationRef: opRef,
      settlement: {
        authorizedAmount: eur(state.paidMinorUnits),
        capturedAmount: eur(state.paidMinorUnits),
        settledAmount: eur(finalCostMinorUnits),
        ...(refundMinorUnits > 0 ? { refundedAmount: eur(refundMinorUnits) } : {}),
        providerPaymentRef: state.paymentRef,
        updatedAt: nowIso,
      },
      lastSyncedAt: maxIso(state.session.lastSyncedAt, nowIso),
    };

    const existingReceipt = this.receipts.get(state.receiptId);
    const updatedReceipt: ParkingReceipt = {
      receiptId: state.receiptId,
      sessionId: state.session.id,
      providerReference:
        existingReceipt?.providerReference ??
        state.session.providerTicketRef ??
        state.session.id,
      issuedAt: nowIso,
      total: eur(finalCostMinorUnits),
      items: [
        {
          label: `Estacionamiento efectivo ${state.zoneConfig.zoneCode} (${formatDurationLabel(effectiveElapsedSeconds)})`,
          amount: eur(finalCostMinorUnits),
        },
      ],
      providerName: OPS_PROVIDER_NAME,
    };

    const historyEntry: HistoryEntry = {
      id: historyId,
      operationType: 'stop',
      vehicle: cloneValue(intent.vehicle),
      zoneRef: state.zoneConfig.zoneCode,
      startedAt: state.session.startedAt,
      endedAt: nowIso,
      amount: eur(finalCostMinorUnits),
      status: 'ENDED',
      paymentStatus: finalPaymentStatus,
      providerRef: opRef,
    };

    const executedRecord: ExecutedOperationRecord = {
      providerRef: opRef,
      intentKind: 'stop',
      vehicle: cloneValue(intent.vehicle),
      sessionSnapshot: cloneValue(updatedSession),
      receiptSnapshot: cloneValue(updatedReceipt),
    };

    // Atomic commit block
    this.balanceMinorUnits = newBalance;
    state.session = updatedSession;
    this.receipts.set(state.receiptId, updatedReceipt);
    this.executedByProviderRef.set(opRef, executedRecord);
    this.appendHistory(nowMs, historyEntry);
    record.consumed = true;
    this.stateDirty = true;

    return {
      kind: 'confirmed',
      session: cloneValue(updatedSession),
      providerRef: opRef,
      receipt: cloneValue(updatedReceipt),
    };
  }

  private confirmCancelNotice(record: PreparedRecord, nowMs: number): ParkingOutcome {
    const intent = record.prepared.intent;
    const noticeState =
      record.noticeRef !== undefined ? this.notices.get(record.noticeRef) : undefined;
    if (
      intent.kind !== 'cancel-notice' ||
      noticeState === undefined ||
      noticeState.cancelled ||
      !noticeState.notice.cancellable
    ) {
      return this.rejected(
        'CONFLICT',
        `Notice "${intent.kind === 'cancel-notice' ? intent.noticeRef : ''}" cannot be cancelled`,
        'OPS_NOTICE_NOT_CANCELLABLE',
      );
    }

    if (!this.isNoticeCancellableAt(noticeState, nowMs)) {
      return this.rejected(
        'CONFLICT',
        `Cancellation deadline expired for notice "${noticeState.notice.noticeRef}"`,
        'OPS_NOTICE_DEADLINE_EXPIRED',
      );
    }

    const amountMinorUnits = noticeState.notice.amount.minorUnits;
    if (this.balanceMinorUnits < amountMinorUnits) {
      return this.rejected(
        'INSUFFICIENT_BALANCE',
        `Insufficient balance: need ${amountMinorUnits} cents, have ${this.balanceMinorUnits} cents`,
        'OPS_INSUFFICIENT_BALANCE',
      );
    }

    const opRef = this.generateId('opref');
    const receiptId = this.generateId('rcpt');
    const historyId = this.generateId('hist');
    if (
      this.receipts.has(receiptId) ||
      this.receiptsByTicketRef.has(opRef) ||
      this.executedByProviderRef.has(opRef) ||
      this.historyIds.has(historyId)
    ) {
      return this.rejected('CONFLICT', 'Generated identifier collision', 'OPS_ID_COLLISION');
    }

    const nowIso = formatValidIsoFromMs(nowMs);
    const newBalance = this.balanceMinorUnits - amountMinorUnits;

    const receipt: ParkingReceipt = {
      receiptId,
      providerReference: opRef,
      issuedAt: nowIso,
      total: cloneValue(noticeState.notice.amount),
      items: [
        {
          label: `Anulación denuncia ${noticeState.notice.noticeRef}`,
          amount: cloneValue(noticeState.notice.amount),
        },
      ],
      providerName: OPS_PROVIDER_NAME,
    };

    const historyEntry: HistoryEntry = {
      id: historyId,
      operationType: 'cancel-notice',
      vehicle: cloneValue(noticeState.notice.vehicle),
      ...(noticeState.notice.zoneRef !== undefined
        ? { zoneRef: noticeState.notice.zoneRef }
        : {}),
      startedAt: nowIso,
      endedAt: nowIso,
      amount: cloneValue(noticeState.notice.amount),
      status: 'ENDED',
      paymentStatus: 'BALANCE_DEDUCTED',
      providerRef: opRef,
    };

    const executedRecord: ExecutedOperationRecord = {
      providerRef: opRef,
      intentKind: 'cancel-notice',
      vehicle: cloneValue(noticeState.notice.vehicle),
      receiptSnapshot: cloneValue(receipt),
    };

    // Atomic commit block
    this.balanceMinorUnits = newBalance;
    noticeState.cancelled = true;
    this.receipts.set(receiptId, receipt);
    this.receiptsByTicketRef.set(opRef, receiptId);
    this.executedByProviderRef.set(opRef, executedRecord);
    this.appendHistory(nowMs, historyEntry);
    record.consumed = true;
    this.stateDirty = true;

    return {
      kind: 'confirmed',
      providerRef: opRef,
      receipt: cloneValue(receipt),
    };
  }

  private assertNotInMutation(): void {
    if (this.inMutation) {
      throw new SdkError(
        'CONFLICT',
        'Reentrant provider access during active mutation is not permitted',
        { providerCode: 'OPS_REENTRANT_MUTATION' },
      );
    }
  }

  private runAtomicMutation<T>(fn: () => T): T {
    this.inMutation = true;
    try {
      return fn();
    } finally {
      const shouldNotify = this.stateDirty;
      this.stateDirty = false;
      this.inMutation = false;
      if (shouldNotify) {
        this.emitStateChangeSafely();
      }
    }
  }

  private flushStateChangeIfDirty(): void {
    if (!this.stateDirty || this.inMutation) {
      return;
    }
    this.stateDirty = false;
    this.emitStateChangeSafely();
  }

  private emitStateChangeSafely(): void {
    if (this.onStateChange === undefined) {
      return;
    }
    try {
      this.onStateChange(this.buildStateSnapshot());
    } catch {
      // No propagar errores de persistencia de snapshot fuera del proveedor.
    }
  }

  private buildStateSnapshot(): SandboxOpsStateSnapshot {
    return {
      version: 1,
      maxObservedNowMs: this.maxObservedNowMs,
      balanceMinorUnits: this.balanceMinorUnits,
      pricingVersion: this.pricingVersion,
      historySeq: this.historySeq,
      vehicles: this.vehicles.map((vehicle) => cloneValue(vehicle)),
      sessions: [...this.sessions.values()].map((state) => ({
        session: cloneValue(state.session),
        zoneCode: state.zoneConfig.zoneCode,
        tariffRef: state.tariff.tariffRef,
        paidMinorUnits: state.paidMinorUnits,
        paymentRef: state.paymentRef,
        receiptId: state.receiptId,
      })),
      receipts: [...this.receipts.values()].map((receipt) => cloneValue(receipt)),
      receiptsByTicketRef: [...this.receiptsByTicketRef.entries()],
      executedByProviderRef: [...this.executedByProviderRef.values()].map((rec) => ({
        providerRef: rec.providerRef,
        intentKind: rec.intentKind,
        ...(rec.vehicle !== undefined ? { vehicle: cloneValue(rec.vehicle) } : {}),
        ...(rec.sessionSnapshot !== undefined
          ? { sessionSnapshot: cloneValue(rec.sessionSnapshot) }
          : {}),
        ...(rec.receiptSnapshot !== undefined
          ? { receiptSnapshot: cloneValue(rec.receiptSnapshot) }
          : {}),
      })),
      notices: [...this.notices.values()].map((rec) => ({
        notice: cloneValue(rec.notice),
        cancelled: rec.cancelled,
      })),
      pendingRecharges: this.getPendingRecharges(),
      history: this.history.map((rec) => ({
        seq: rec.seq,
        occurredAtMs: rec.occurredAtMs,
        entry: cloneValue(rec.entry),
      })),
    };
  }

  private hydrateState(snapshot: SandboxOpsStateSnapshot): void {
    if (
      typeof snapshot !== 'object' ||
      snapshot === null ||
      snapshot.version !== 1
    ) {
      throw new SdkError('VALIDATION_ERROR', 'Invalid SandboxOpsProvider initialState version');
    }

    if (snapshot.maxObservedNowMs !== undefined) {
      if (!Number.isSafeInteger(snapshot.maxObservedNowMs)) {
        throw new SdkError(
          'VALIDATION_ERROR',
          'initialState.maxObservedNowMs must be a safe integer',
        );
      }
      formatValidIsoFromMs(snapshot.maxObservedNowMs, 'initialState.maxObservedNowMs');
      if (snapshot.maxObservedNowMs > this.maxObservedNowMs) {
        this.maxObservedNowMs = snapshot.maxObservedNowMs;
      }
    }

    if (!Number.isSafeInteger(snapshot.balanceMinorUnits) || snapshot.balanceMinorUnits < 0) {
      throw new SdkError(
        'VALIDATION_ERROR',
        'initialState.balanceMinorUnits must be a non-negative safe integer',
      );
    }
    if (!Number.isSafeInteger(snapshot.pricingVersion) || snapshot.pricingVersion <= 0) {
      throw new SdkError(
        'VALIDATION_ERROR',
        'initialState.pricingVersion must be a positive safe integer',
      );
    }
    if (!Number.isSafeInteger(snapshot.historySeq) || snapshot.historySeq < 0) {
      throw new SdkError(
        'VALIDATION_ERROR',
        'initialState.historySeq must be a non-negative safe integer',
      );
    }
    if (
      !Array.isArray(snapshot.vehicles) ||
      !Array.isArray(snapshot.sessions) ||
      !Array.isArray(snapshot.receipts) ||
      !Array.isArray(snapshot.receiptsByTicketRef) ||
      !Array.isArray(snapshot.executedByProviderRef) ||
      !Array.isArray(snapshot.notices) ||
      !Array.isArray(snapshot.pendingRecharges) ||
      !Array.isArray(snapshot.history)
    ) {
      throw new SdkError('VALIDATION_ERROR', 'initialState collections must be arrays');
    }

    this.balanceMinorUnits = snapshot.balanceMinorUnits;
    this.pricingVersion = snapshot.pricingVersion;
    this.historySeq = snapshot.historySeq;
    this.vehicles = this.deduplicateVehicles(snapshot.vehicles);

    for (const rawReceipt of snapshot.receipts) {
      const receipt = parseInput(parkingReceiptSchema, rawReceipt, 'initialState.receipt');
      if (this.receipts.has(receipt.receiptId)) {
        throw new SdkError('VALIDATION_ERROR', `Duplicate receiptId "${receipt.receiptId}"`);
      }
      this.receipts.set(receipt.receiptId, cloneValue(receipt));
    }

    for (const entry of snapshot.receiptsByTicketRef) {
      if (
        !Array.isArray(entry) ||
        entry.length !== 2 ||
        typeof entry[0] !== 'string' ||
        entry[0].trim().length === 0 ||
        typeof entry[1] !== 'string' ||
        !this.receipts.has(entry[1])
      ) {
        throw new SdkError('VALIDATION_ERROR', 'Invalid initialState.receiptsByTicketRef entry');
      }
      this.receiptsByTicketRef.set(entry[0], entry[1]);
    }

    for (const rawSessionRec of snapshot.sessions) {
      if (typeof rawSessionRec !== 'object' || rawSessionRec === null) {
        throw new SdkError('VALIDATION_ERROR', 'Invalid initialState.sessions entry');
      }
      const session = parseInput(
        parkingSessionSchema,
        rawSessionRec.session,
        'initialState.session',
      );
      if (session.cityId !== this.cityId || session.providerId !== this.id) {
        throw new SdkError(
          'VALIDATION_ERROR',
          `Hydrated session "${session.id}" does not belong to "${this.id}" / "${this.cityId}"`,
        );
      }
      if (this.sessions.has(session.id)) {
        throw new SdkError('VALIDATION_ERROR', `Duplicate session id "${session.id}"`);
      }
      const zoneConfig =
        typeof rawSessionRec.zoneCode === 'string'
          ? this.zonesByCode.get(rawSessionRec.zoneCode.trim().toUpperCase())
          : undefined;
      if (zoneConfig === undefined) {
        throw new SdkError(
          'VALIDATION_ERROR',
          `Unknown zoneCode "${String(rawSessionRec.zoneCode)}" in initialState`,
        );
      }
      const tariff = zoneConfig.tariffs.find((t) => t.tariffRef === rawSessionRec.tariffRef);
      if (tariff === undefined) {
        throw new SdkError(
          'VALIDATION_ERROR',
          `Unknown tariffRef "${String(rawSessionRec.tariffRef)}" in initialState`,
        );
      }
      if (
        !Number.isSafeInteger(rawSessionRec.paidMinorUnits) ||
        rawSessionRec.paidMinorUnits < 0 ||
        typeof rawSessionRec.paymentRef !== 'string' ||
        rawSessionRec.paymentRef.trim().length === 0 ||
        typeof rawSessionRec.receiptId !== 'string' ||
        !this.receipts.has(rawSessionRec.receiptId)
      ) {
        throw new SdkError(
          'VALIDATION_ERROR',
          `Invalid payment or receipt metadata for session "${session.id}"`,
        );
      }
      if (session.providerTicketRef !== undefined) {
        if (this.sessionsByTicketRef.has(session.providerTicketRef)) {
          throw new SdkError(
            'VALIDATION_ERROR',
            `Duplicate providerTicketRef "${session.providerTicketRef}" in initialState`,
          );
        }
        this.sessionsByTicketRef.set(session.providerTicketRef, session.id);
      }
      this.sessions.set(session.id, {
        session: cloneValue(session),
        zoneConfig,
        tariff,
        paidMinorUnits: rawSessionRec.paidMinorUnits,
        paymentRef: rawSessionRec.paymentRef,
        receiptId: rawSessionRec.receiptId,
      });
    }

    const validIntentKinds: ReadonlySet<string> = new Set([
      'start',
      'extend',
      'stop',
      'cancel-notice',
    ]);
    for (const rawExecuted of snapshot.executedByProviderRef) {
      if (
        typeof rawExecuted !== 'object' ||
        rawExecuted === null ||
        typeof rawExecuted.providerRef !== 'string' ||
        rawExecuted.providerRef.trim().length === 0 ||
        !validIntentKinds.has(rawExecuted.intentKind) ||
        this.executedByProviderRef.has(rawExecuted.providerRef)
      ) {
        throw new SdkError('VALIDATION_ERROR', 'Invalid initialState.executedByProviderRef entry');
      }
      const vehicle =
        rawExecuted.vehicle !== undefined ? validateVehicle(rawExecuted.vehicle) : undefined;
      const sessionSnapshot =
        rawExecuted.sessionSnapshot !== undefined
          ? cloneValue(
              parseInput(
                parkingSessionSchema,
                rawExecuted.sessionSnapshot,
                'initialState.executedSession',
              ),
            )
          : undefined;
      const receiptSnapshot =
        rawExecuted.receiptSnapshot !== undefined
          ? cloneValue(
              parseInput(
                parkingReceiptSchema,
                rawExecuted.receiptSnapshot,
                'initialState.executedReceipt',
              ),
            )
          : undefined;
      this.executedByProviderRef.set(rawExecuted.providerRef, {
        providerRef: rawExecuted.providerRef,
        intentKind: rawExecuted.intentKind,
        ...(vehicle !== undefined ? { vehicle: cloneValue(vehicle) } : {}),
        ...(sessionSnapshot !== undefined ? { sessionSnapshot } : {}),
        ...(receiptSnapshot !== undefined ? { receiptSnapshot } : {}),
      });
    }

    for (const rawNoticeRec of snapshot.notices) {
      if (
        typeof rawNoticeRec !== 'object' ||
        rawNoticeRec === null ||
        typeof rawNoticeRec.cancelled !== 'boolean'
      ) {
        throw new SdkError('VALIDATION_ERROR', 'Invalid initialState.notices entry');
      }
      const notice = parseInput(parkingNoticeSchema, rawNoticeRec.notice, 'initialState.notice');
      if (normalizePlate(notice.vehicle.plate).length === 0) {
        throw new SdkError(
          'VALIDATION_ERROR',
          `Notice "${notice.noticeRef}" vehicle plate must be alphanumeric`,
        );
      }
      if (this.notices.has(notice.noticeRef)) {
        throw new SdkError('VALIDATION_ERROR', `Duplicate noticeRef "${notice.noticeRef}"`);
      }
      this.notices.set(notice.noticeRef, {
        notice: cloneValue(notice),
        cancelled: rawNoticeRec.cancelled,
      });
    }

    for (const rawRecharge of snapshot.pendingRecharges) {
      if (
        typeof rawRecharge !== 'object' ||
        rawRecharge === null ||
        typeof rawRecharge.orderRef !== 'string' ||
        rawRecharge.orderRef.trim().length === 0 ||
        typeof rawRecharge.completed !== 'boolean' ||
        this.pendingRecharges.has(rawRecharge.orderRef)
      ) {
        throw new SdkError('VALIDATION_ERROR', 'Invalid initialState.pendingRecharges entry');
      }
      const amount = parseInput(moneySchema, rawRecharge.amount, 'initialState.rechargeAmount');
      if (amount.minorUnits <= 0) {
        throw new SdkError('VALIDATION_ERROR', 'Recharge amount must be positive');
      }
      const createdAt = parseInput(
        isoDateTimeSchema,
        rawRecharge.createdAt,
        'initialState.rechargeCreatedAt',
      );
      this.pendingRecharges.set(rawRecharge.orderRef, {
        orderRef: rawRecharge.orderRef,
        amount: cloneValue(amount),
        createdAt,
        completed: rawRecharge.completed,
      });
    }

    for (const rawHist of snapshot.history) {
      if (
        typeof rawHist !== 'object' ||
        rawHist === null ||
        !Number.isSafeInteger(rawHist.seq) ||
        rawHist.seq <= 0 ||
        !Number.isFinite(rawHist.occurredAtMs)
      ) {
        throw new SdkError('VALIDATION_ERROR', 'Invalid initialState.history entry');
      }
      const entry = parseInput(historyEntrySchema, rawHist.entry, 'initialState.historyEntry');
      if (this.historyIds.has(entry.id)) {
        throw new SdkError('VALIDATION_ERROR', `Duplicate history id "${entry.id}"`);
      }
      if (rawHist.seq > this.historySeq) {
        this.historySeq = rawHist.seq;
      }
      this.historyIds.add(entry.id);
      this.history.push({
        seq: rawHist.seq,
        occurredAtMs: Math.trunc(rawHist.occurredAtMs),
        entry: cloneValue(entry),
      });
    }
  }

  private effectiveNowMs(): number {
    const raw = this.clock.nowMs();
    formatValidIsoFromMs(raw, 'Clock nowMs()');
    const truncated = Math.trunc(raw);
    if (truncated > this.maxObservedNowMs) {
      this.maxObservedNowMs = truncated;
    }
    return this.maxObservedNowMs;
  }

  private effectiveNowIso(): IsoDateTime {
    return formatValidIsoFromMs(this.effectiveNowMs(), 'Clock nowMs()');
  }

  private generateId(prefix: string): string {
    const generated = this.idGenerator.nextId(prefix);
    if (typeof generated !== 'string' || generated.trim().length === 0) {
      throw new SdkError('VALIDATION_ERROR', `IdGenerator returned an invalid id for "${prefix}"`);
    }
    return generated;
  }

  private isNoticeCancellableAt(noticeState: NoticeState, nowMs: number): boolean {
    if (noticeState.cancelled || !noticeState.notice.cancellable) {
      return false;
    }
    if (noticeState.notice.deadlineAt === undefined) {
      return true;
    }
    return nowMs < Date.parse(noticeState.notice.deadlineAt);
  }

  private expireElapsedSessionsAt(nowMs: number): void {
    const nowIso = formatValidIsoFromMs(nowMs);

    for (const state of this.sessions.values()) {
      if (state.session.status !== 'ACTIVE' || state.session.confirmedEndAt === undefined) {
        continue;
      }
      if (nowMs >= Date.parse(state.session.confirmedEndAt)) {
        state.session = {
          ...state.session,
          status: 'EXPIRED',
          endedAt: state.session.confirmedEndAt,
          extensionPermitted: false,
          lastSyncedAt: maxIso(state.session.lastSyncedAt, nowIso),
        };
        this.stateDirty = true;
      }
    }
  }

  private findActiveSessionByVehicle(vehicle: VehicleRef): SessionState | undefined {
    const targetKey = vehicleKey(vehicle);
    for (const state of this.sessions.values()) {
      if (
        state.session.status === 'ACTIVE' &&
        vehicleKey(state.session.vehicle) === targetKey
      ) {
        return state;
      }
    }
    return undefined;
  }

  private findActiveSessionByRefAndVehicle(
    ticketRef: string,
    vehicle: VehicleRef,
    cityId: string,
  ): SessionState | undefined {
    const mappedSessionId = this.sessionsByTicketRef.get(ticketRef);
    const state =
      mappedSessionId !== undefined
        ? this.sessions.get(mappedSessionId)
        : this.sessions.get(ticketRef);
    if (
      state === undefined ||
      state.session.status !== 'ACTIVE' ||
      state.session.cityId !== cityId ||
      vehicleKey(state.session.vehicle) !== vehicleKey(vehicle)
    ) {
      return undefined;
    }
    return state;
  }

  private deduplicateVehicles(vehicles: readonly VehicleRef[]): VehicleRef[] {
    const dedup = new Map<string, VehicleRef>();
    for (const rawVehicle of vehicles) {
      const validated = validateVehicle(rawVehicle);
      dedup.set(vehicleKey(validated), cloneValue(validated));
    }
    return [...dedup.values()];
  }

  private appendHistory(occurredAtMs: number, entry: HistoryEntry): void {
    this.historySeq += 1;
    this.historyIds.add(entry.id);
    this.history.push({
      seq: this.historySeq,
      occurredAtMs,
      entry,
    });
  }

  private validateContext(ctx: Context): void {
    assertNotAborted(ctx.signal);
    if (ctx.providerId !== this.id) {
      throw new SdkError(
        'VALIDATION_ERROR',
        `Context providerId "${ctx.providerId}" does not match "${this.id}"`,
      );
    }
    if (ctx.cityId.trim().length === 0 || ctx.correlationId.trim().length === 0) {
      throw new SdkError(
        'VALIDATION_ERROR',
        'Context cityId and correlationId must be non-empty',
      );
    }
  }

  private validateMutationContext(ctx: MutationContext): void {
    this.validateContext(ctx);
    if (ctx.operationId.trim().length === 0 || ctx.idempotencyKey.trim().length === 0) {
      throw new SdkError(
        'VALIDATION_ERROR',
        'MutationContext operationId and idempotencyKey must be non-empty',
      );
    }
  }

  private consumeFault(
    target: SandboxOperationTarget,
    phase: 'pre' | 'post',
    intentKind?: ParkingIntent['kind'] | undefined,
  ): InternalFaultRule | undefined {
    const index = this.faults.findIndex((rule) => {
      if (rule.target !== target || rule.remainingCalls <= 0) {
        return false;
      }
      if (phase === 'pre' && rule.kind === 'timeout-after-execute') {
        return false;
      }
      if (phase === 'post' && rule.kind !== 'timeout-after-execute') {
        return false;
      }
      if (rule.intentKind !== undefined && rule.intentKind !== intentKind) {
        return false;
      }
      return true;
    });

    if (index === -1) {
      return undefined;
    }

    const rule = this.faults[index]!;
    rule.remainingCalls -= 1;
    if (rule.remainingCalls <= 0) {
      this.faults.splice(index, 1);
    }
    return rule;
  }

  private evaluatePreFaultOutcome(
    target: SandboxOperationTarget,
    intentKind?: ParkingIntent['kind'] | undefined,
  ): ParkingOutcome | undefined {
    const fault = this.consumeFault(target, 'pre', intentKind);
    if (fault === undefined) {
      return undefined;
    }
    return this.applyPreFaultAsOutcome(fault);
  }

  private applyPreFaultAsOutcome(fault: InternalFaultRule): ParkingOutcome {
    switch (fault.kind) {
      case 'timeout-before-execute':
        throw new SdkError(
          'OUTCOME_UNKNOWN',
          fault.message ?? 'Simulated timeout before execution',
          {
            retryable: false,
            ...(fault.providerCode !== undefined ? { providerCode: fault.providerCode } : {}),
          },
        );
      case 'offline':
        throw new SdkError('OFFLINE', fault.message ?? 'Simulated offline transport', {
          retryable: true,
          ...(fault.providerCode !== undefined ? { providerCode: fault.providerCode } : {}),
        });
      case 'reject-next':
        return this.rejected(
          fault.errorCode ?? 'PROVIDER_ERROR',
          fault.message ?? 'Simulated provider rejection',
          fault.providerCode,
        );
      case 'price-changed':
        return this.rejected(
          'QUOTE_EXPIRED',
          fault.message ?? 'Tariff or quote changed before confirmation',
          fault.providerCode ?? 'OPS_PRICE_CHANGED',
        );
      case 'timeout-after-execute':
        throw new SdkError(
          'OUTCOME_UNKNOWN',
          fault.message ?? 'Simulated timeout after server execution',
          { retryable: false },
        );
    }
  }

  private throwIfPreFault(target: SandboxOperationTarget): void {
    const fault = this.consumeFault(target, 'pre');
    if (fault === undefined) {
      return;
    }
    switch (fault.kind) {
      case 'timeout-before-execute':
      case 'timeout-after-execute':
        throw new SdkError(
          'OUTCOME_UNKNOWN',
          fault.message ?? 'Simulated timeout before execution',
          {
            retryable: false,
            ...(fault.providerCode !== undefined ? { providerCode: fault.providerCode } : {}),
          },
        );
      case 'offline':
        throw new SdkError('OFFLINE', fault.message ?? 'Simulated offline transport', {
          retryable: true,
          ...(fault.providerCode !== undefined ? { providerCode: fault.providerCode } : {}),
        });
      case 'reject-next':
      case 'price-changed':
        throw new SdkError(
          fault.errorCode ?? 'PROVIDER_ERROR',
          fault.message ?? 'Simulated provider rejection',
          {
            retryable: false,
            ...(fault.providerCode !== undefined ? { providerCode: fault.providerCode } : {}),
          },
        );
    }
  }

  private rejected(
    code: SdkErrorCode,
    message: string,
    providerCode?: string | undefined,
  ): Extract<ParkingOutcome, { kind: 'rejected' }> {
    return {
      kind: 'rejected',
      code,
      message,
      ...(providerCode !== undefined ? { providerCode } : {}),
    };
  }
}
