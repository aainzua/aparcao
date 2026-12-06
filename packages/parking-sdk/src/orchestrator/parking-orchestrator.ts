import { SDK_VERSION } from '../version';
import {
  freeSpacesRequestSchema,
  type FreeSpace,
  type FreeSpacesRequest,
} from '../contracts/geography';
import {
  historyRequestSchema,
  parkingIntentSchema,
  parkingOutcomeSchema,
  preparedOperationSchema,
  receiptRequestSchema,
  type OperationReconciliationContext,
  type OperationRecord,
  type ParkingIntent,
  type ParkingOutcome,
  type PreparedOperation,
} from '../contracts/operations';
import {
  moneySchema,
  normalizePlate,
  runtimeEnvironmentSchema,
  vehicleRefSchema,
  type Capability,
  type IsoDateTime,
  type Money,
  type RuntimeEnvironment,
  type SdkErrorCode,
  type VehicleRef,
} from '../contracts/primitives';
import type {
  Context,
  MutationContext,
  ParkingMapProvider,
  ParkingProvider,
  ProviderBinding,
  ProviderDescriptor,
} from '../contracts/providers';
import {
  parkingSessionSchema,
  timeStepOptionSchema,
  type ExternalAction,
  type HistoryEntry,
  type ParkingNotice,
  type ParkingReceipt,
  type ParkingSession,
  type PaymentStatus,
  type SessionStatus,
  type TimeStepOption,
} from '../contracts/session';
import { SdkError } from '../errors';
import { SystemClock, type Clock } from '../ports/clock';
import { RandomIdGenerator, type IdGenerator } from '../ports/id-generator';
import {
  NoopLogger,
  assertExternalActionSafe,
  redactSensitiveFields,
  type ExternalNavigator,
  type LogLevel,
  type Logger,
} from '../ports/navigator-and-logger';
import {
  ACTIVE_SESSION_STATUSES,
  TERMINAL_OPERATION_STATUSES,
  computeOperationConflictKeys,
  sessionsStructurallyEqual,
  type OperationStore,
  type SessionListFilter,
} from '../ports/storage';
import { ProviderRegistry } from '../registry/provider-registry';
import {
  ProviderResolver,
  type ResolveOperationKind,
  type UnavailableReason,
} from '../registry/provider-resolver';
import { canonicalizeIntent, computeIntentHash } from './hash';
import {
  assertValidOperationStatusTransition,
  confirmedStatusForIntent,
  isPendingOperationStatus,
  pendingStatusForIntent,
} from './state-machine';

const DEFAULT_MAX_RETRIES = 3;
const MAX_ALLOWED_RETRIES = 100;
const DEFAULT_BASE_DELAY_MS = 250;
const DEFAULT_MAX_DELAY_MS = 5000;
const DEFAULT_JITTER_RATIO = 0.2;
const DEFAULT_RECONCILIATION_WINDOW_MS = 300_000;
const DEFAULT_CLOCK_SKEW_TOLERANCE_MS = 60_000;
const DAY_MS = 86_400_000;

const DEFINITIVE_REJECTION_ERROR_CODES: ReadonlySet<SdkErrorCode> = new Set([
  'VALIDATION_ERROR',
  'INSUFFICIENT_BALANCE',
  'QUOTE_EXPIRED',
  'ZONE_UNKNOWN',
  'AUTH_REQUIRED',
  'UNSUPPORTED_CAPABILITY',
]);

const CONFIRMED_PAID_PAYMENT_STATUSES: ReadonlySet<PaymentStatus> = new Set([
  'BALANCE_DEDUCTED',
  'PREAUTHORIZED',
  'CAPTURED',
  'SETTLED',
]);

const UNCONFIRMED_PAYMENT_STATUSES: ReadonlySet<PaymentStatus> = new Set([
  'UNKNOWN',
  'PENDING',
  'FAILED',
]);

const storeInFlightLocks = new WeakMap<object, Set<string>>();
const storeMutationEpochs = new WeakMap<object, number>();
const storePendingRecharges = new WeakMap<
  object,
  Map<string, { readonly amount: Money; readonly action: ExternalAction }>
>();

function getLockScope(store: OperationStore): object {
  return store.lockScope ?? store;
}

function getStoreLocks(store: OperationStore): Set<string> {
  const scope = getLockScope(store);
  let locks = storeInFlightLocks.get(scope);
  if (!locks) {
    locks = new Set<string>();
    storeInFlightLocks.set(scope, locks);
  }
  return locks;
}

function getMutationEpoch(store: OperationStore): number {
  return storeMutationEpochs.get(getLockScope(store)) ?? 0;
}

function bumpMutationEpoch(store: OperationStore): void {
  const scope = getLockScope(store);
  storeMutationEpochs.set(scope, (storeMutationEpochs.get(scope) ?? 0) + 1);
}

function getStoreRechargeCache(
  store: OperationStore,
): Map<string, { readonly amount: Money; readonly action: ExternalAction }> {
  const scope = getLockScope(store);
  let cache = storePendingRecharges.get(scope);
  if (!cache) {
    cache = new Map();
    storePendingRecharges.set(scope, cache);
  }
  return cache;
}

function withoutTransientReconciliationFields(
  rec?: OperationReconciliationContext | undefined,
): OperationReconciliationContext | undefined {
  if (rec === undefined) {
    return undefined;
  }
  const { pendingAction: _omitAction, pendingCommit: _omitCommit, ...rest } = rec;
  void _omitAction;
  void _omitCommit;
  return rest;
}

function stripPendingCommit(
  rec?: OperationReconciliationContext | undefined,
): OperationReconciliationContext | undefined {
  if (rec === undefined) {
    return undefined;
  }
  const { pendingCommit: _omitCommit, ...rest } = rec;
  void _omitCommit;
  return rest;
}

function sameInstant(a: IsoDateTime, b: IsoDateTime): boolean {
  return Date.parse(a) === Date.parse(b);
}

const PAYMENT_STATUS_RANK: Readonly<Record<PaymentStatus, number>> = {
  UNKNOWN: 0,
  NOT_REQUIRED: 1,
  PENDING: 1,
  FAILED: 2,
  PREAUTHORIZED: 3,
  BALANCE_DEDUCTED: 4,
  CAPTURED: 5,
  HOLD_RELEASED: 6,
  SETTLED: 6,
  REFUND_PENDING: 7,
  REFUNDED: 8,
};

function hasSettlementEvidence(
  settlement: ParkingSession['settlement'],
): boolean {
  if (settlement === undefined) {
    return false;
  }
  return (
    settlement.authorizedAmount !== undefined ||
    settlement.capturedAmount !== undefined ||
    settlement.settledAmount !== undefined ||
    settlement.refundedAmount !== undefined ||
    settlement.releasedHoldAmount !== undefined ||
    settlement.providerPaymentRef !== undefined
  );
}

function mergeSettlement(
  existing: ParkingSession['settlement'],
  journaled: ParkingSession['settlement'],
  preferExisting: boolean,
): ParkingSession['settlement'] {
  const existingHasEvidence = hasSettlementEvidence(existing);
  const incomingHasEvidence = hasSettlementEvidence(journaled);
  if (!existingHasEvidence && !incomingHasEvidence) {
    if (existing === undefined) {
      return journaled;
    }
    if (journaled === undefined) {
      return existing;
    }
    return {
      updatedAt: maxIso(existing.updatedAt, journaled.updatedAt),
    };
  }
  if (!existingHasEvidence) {
    return journaled;
  }
  if (!incomingHasEvidence) {
    return existing;
  }
  const primary = preferExisting ? existing! : journaled!;
  const secondary = preferExisting ? journaled! : existing!;
  const authorizedAmount = primary.authorizedAmount ?? secondary.authorizedAmount;
  const capturedAmount = primary.capturedAmount ?? secondary.capturedAmount;
  const settledAmount = primary.settledAmount ?? secondary.settledAmount;
  const refundedAmount = primary.refundedAmount ?? secondary.refundedAmount;
  const releasedHoldAmount =
    primary.releasedHoldAmount ?? secondary.releasedHoldAmount;
  const providerPaymentRef =
    primary.providerPaymentRef ?? secondary.providerPaymentRef;

  return {
    ...(authorizedAmount !== undefined ? { authorizedAmount } : {}),
    ...(capturedAmount !== undefined ? { capturedAmount } : {}),
    ...(settledAmount !== undefined ? { settledAmount } : {}),
    ...(refundedAmount !== undefined ? { refundedAmount } : {}),
    ...(releasedHoldAmount !== undefined ? { releasedHoldAmount } : {}),
    ...(providerPaymentRef !== undefined ? { providerPaymentRef } : {}),
    updatedAt: preferExisting
      ? existing!.updatedAt
      : maxIso(existing!.updatedAt, journaled!.updatedAt),
  };
}

function mergeJournaledSession(
  existing: ParkingSession,
  journaled: ParkingSession,
): ParkingSession {
  const existingRank = PAYMENT_STATUS_RANK[existing.paymentStatus];
  const journaledRank = PAYMENT_STATUS_RANK[journaled.paymentStatus];
  const existingSyncMs = Date.parse(existing.lastSyncedAt);
  const journaledSyncMs = Date.parse(journaled.lastSyncedAt);
  const existingEndMoreAdvanced =
    existing.confirmedEndAt !== undefined &&
    journaled.confirmedEndAt !== undefined &&
    Date.parse(existing.confirmedEndAt) > Date.parse(journaled.confirmedEndAt);
  const existingHasSettlementEvidence = hasSettlementEvidence(
    existing.settlement,
  );
  const existingSettMs = existingHasSettlementEvidence
    ? Date.parse(existing.settlement!.updatedAt)
    : Number.NEGATIVE_INFINITY;
  const journaledSettMs =
    journaled.settlement !== undefined
      ? Date.parse(journaled.settlement.updatedAt)
      : Number.NEGATIVE_INFINITY;

  const mergedStatus: SessionStatus = TERMINAL_OPERATION_STATUSES.includes(
    existing.status,
  )
    ? existing.status
    : TERMINAL_OPERATION_STATUSES.includes(journaled.status)
      ? journaled.status
      : existing.status === 'ACTIVE' || journaled.status === 'ACTIVE'
        ? 'ACTIVE'
        : journaled.status;

  const preferExistingFinancial =
    existingRank > journaledRank ||
    (existingRank === journaledRank &&
      (existingSettMs > journaledSettMs ||
        (existingSettMs === journaledSettMs &&
          (existingSyncMs > journaledSyncMs || existingEndMoreAdvanced))));
  const journaledHasSettlementEvidence = hasSettlementEvidence(
    journaled.settlement,
  );
  const preferExistingSettlement =
    preferExistingFinancial ||
    (existingHasSettlementEvidence && !journaledHasSettlementEvidence);

  const mergedPaymentStatus: PaymentStatus =
    journaledRank > existingRank
      ? journaled.paymentStatus
      : existingRank > journaledRank
        ? existing.paymentStatus
        : existingSyncMs > journaledSyncMs || existingEndMoreAdvanced
          ? existing.paymentStatus
          : journaled.paymentStatus;

  const mergedSettlement = mergeSettlement(
    existing.settlement,
    journaled.settlement,
    preferExistingSettlement,
  );
  const mergedConfirmedEndAt =
    existing.confirmedEndAt !== undefined &&
    journaled.confirmedEndAt !== undefined
      ? maxIso(existing.confirmedEndAt, journaled.confirmedEndAt)
      : (existing.confirmedEndAt ?? journaled.confirmedEndAt);
  const mergedMaxEndAt =
    existing.maxEndAt !== undefined && journaled.maxEndAt !== undefined
      ? maxIso(existing.maxEndAt, journaled.maxEndAt)
      : (existing.maxEndAt ?? journaled.maxEndAt);
  const mergedEndedAt = TERMINAL_OPERATION_STATUSES.includes(mergedStatus)
    ? existing.status === mergedStatus && journaled.status !== mergedStatus
      ? (existing.endedAt ?? journaled.endedAt)
      : existing.endedAt !== undefined && journaled.endedAt !== undefined
        ? preferExistingFinancial
          ? existing.endedAt
          : journaled.endedAt
        : (journaled.endedAt ?? existing.endedAt)
    : (existing.endedAt ?? journaled.endedAt);

  const mergedExtensionPermitted = TERMINAL_OPERATION_STATUSES.includes(
    mergedStatus,
  )
    ? false
    : existingEndMoreAdvanced
      ? existing.extensionPermitted
      : (journaled.extensionPermitted ?? existing.extensionPermitted);

  const mergedProviderOperationRef =
    journaledRank > existingRank
      ? (journaled.providerOperationRef ?? existing.providerOperationRef)
      : preferExistingFinancial
        ? (existing.providerOperationRef ?? journaled.providerOperationRef)
        : (journaled.providerOperationRef ?? existing.providerOperationRef);

  const mergedProviderTicketRef = preferExistingFinancial
    ? (existing.providerTicketRef ?? journaled.providerTicketRef)
    : (journaled.providerTicketRef ?? existing.providerTicketRef);

  const mergedZoneLabel = existing.zoneLabel ?? journaled.zoneLabel;
  const mergedTariffRef = existing.tariffRef ?? journaled.tariffRef;
  const mergedRefundable = existing.refundable ?? journaled.refundable;

  return {
    ...existing,
    status: mergedStatus,
    paymentStatus: mergedPaymentStatus,
    lastSyncedAt: maxIso(existing.lastSyncedAt, journaled.lastSyncedAt),
    ...(mergedZoneLabel !== undefined ? { zoneLabel: mergedZoneLabel } : {}),
    ...(mergedTariffRef !== undefined ? { tariffRef: mergedTariffRef } : {}),
    ...(mergedConfirmedEndAt !== undefined
      ? { confirmedEndAt: mergedConfirmedEndAt }
      : {}),
    ...(mergedMaxEndAt !== undefined ? { maxEndAt: mergedMaxEndAt } : {}),
    ...(mergedEndedAt !== undefined ? { endedAt: mergedEndedAt } : {}),
    ...(mergedExtensionPermitted !== undefined
      ? { extensionPermitted: mergedExtensionPermitted }
      : {}),
    ...(mergedRefundable !== undefined ? { refundable: mergedRefundable } : {}),
    ...(mergedProviderTicketRef !== undefined
      ? { providerTicketRef: mergedProviderTicketRef }
      : {}),
    ...(mergedProviderOperationRef !== undefined
      ? { providerOperationRef: mergedProviderOperationRef }
      : {}),
    ...(mergedSettlement !== undefined ? { settlement: mergedSettlement } : {}),
  };
}

function sessionsShareIdentity(a: ParkingSession, b: ParkingSession): boolean {
  return (
    a.environment === b.environment &&
    a.providerId === b.providerId &&
    a.cityId === b.cityId &&
    a.mode === b.mode &&
    sameVehicle(a.vehicle, b.vehicle) &&
    normalizeZone(a.zoneRef) === normalizeZone(b.zoneRef) &&
    (a.providerTicketRef === undefined ||
      b.providerTicketRef === undefined ||
      a.providerTicketRef === b.providerTicketRef)
  );
}

function settlementDropsExistingEvidence(
  existing: ParkingSession['settlement'],
  incoming: ParkingSession['settlement'],
): boolean {
  if (!hasSettlementEvidence(existing)) {
    return false;
  }
  if (incoming === undefined) {
    return true;
  }
  if (Date.parse(incoming.updatedAt) < Date.parse(existing!.updatedAt)) {
    return true;
  }
  return (
    (existing!.authorizedAmount !== undefined &&
      incoming.authorizedAmount === undefined) ||
    (existing!.capturedAmount !== undefined &&
      incoming.capturedAmount === undefined) ||
    (existing!.settledAmount !== undefined &&
      incoming.settledAmount === undefined) ||
    (existing!.refundedAmount !== undefined &&
      incoming.refundedAmount === undefined) ||
    (existing!.releasedHoldAmount !== undefined &&
      incoming.releasedHoldAmount === undefined) ||
    (existing!.providerPaymentRef !== undefined &&
      incoming.providerPaymentRef === undefined)
  );
}

function mergeLiveSession(
  existing: ParkingSession,
  incoming: ParkingSession,
  queryStartedIso: IsoDateTime,
): ParkingSession {
  const existingRank = PAYMENT_STATUS_RANK[existing.paymentStatus];
  const incomingRank = PAYMENT_STATUS_RANK[incoming.paymentStatus];
  const existingHasSettlementEvidence = hasSettlementEvidence(
    existing.settlement,
  );
  const existingSettMs = existingHasSettlementEvidence
    ? Date.parse(existing.settlement!.updatedAt)
    : Number.NEGATIVE_INFINITY;
  const incomingSettMs =
    incoming.settlement !== undefined
      ? Date.parse(incoming.settlement.updatedAt)
      : Number.NEGATIVE_INFINITY;
  const incomingHasSettlementEvidence = hasSettlementEvidence(
    incoming.settlement,
  );

  const preferExistingSettlement =
    existingRank > incomingRank ||
    (existingHasSettlementEvidence && !incomingHasSettlementEvidence) ||
    (existingRank === incomingRank && existingSettMs >= incomingSettMs);

  const mergedPaymentStatus: PaymentStatus =
    incomingRank >= existingRank
      ? incoming.paymentStatus
      : existing.paymentStatus;
  const mergedSettlement = mergeSettlement(
    existing.settlement,
    incoming.settlement,
    preferExistingSettlement,
  );
  const mergedConfirmedEndAt =
    existing.confirmedEndAt !== undefined &&
    incoming.confirmedEndAt !== undefined
      ? maxIso(existing.confirmedEndAt, incoming.confirmedEndAt)
      : (incoming.confirmedEndAt ?? existing.confirmedEndAt);
  const mergedMaxEndAt =
    existing.maxEndAt !== undefined && incoming.maxEndAt !== undefined
      ? maxIso(existing.maxEndAt, incoming.maxEndAt)
      : (incoming.maxEndAt ?? existing.maxEndAt);
  const mergedEndedAt = incoming.endedAt ?? existing.endedAt;
  const mergedProviderTicketRef =
    incoming.providerTicketRef ?? existing.providerTicketRef;
  const preferExistingOpRef =
    existingRank > incomingRank ||
    (existingRank === incomingRank &&
      ((existingHasSettlementEvidence && !incomingHasSettlementEvidence) ||
        (existingSettMs >= incomingSettMs &&
          existingHasSettlementEvidence &&
          settlementDropsExistingEvidence(
            existing.settlement,
            incoming.settlement,
          ))));
  const mergedProviderOperationRef = preferExistingOpRef
    ? (existing.providerOperationRef ?? incoming.providerOperationRef)
    : (incoming.providerOperationRef ?? existing.providerOperationRef);
  const mergedZoneLabel = incoming.zoneLabel ?? existing.zoneLabel;
  const mergedTariffRef = incoming.tariffRef ?? existing.tariffRef;
  const mergedRefundable = incoming.refundable ?? existing.refundable;
  const mergedExtensionPermitted =
    incoming.extensionPermitted ?? existing.extensionPermitted;

  return {
    ...incoming,
    paymentStatus: mergedPaymentStatus,
    lastSyncedAt: maxIso(
      maxIso(existing.lastSyncedAt, incoming.lastSyncedAt),
      queryStartedIso,
    ),
    ...(mergedZoneLabel !== undefined ? { zoneLabel: mergedZoneLabel } : {}),
    ...(mergedTariffRef !== undefined ? { tariffRef: mergedTariffRef } : {}),
    ...(mergedConfirmedEndAt !== undefined
      ? { confirmedEndAt: mergedConfirmedEndAt }
      : {}),
    ...(mergedMaxEndAt !== undefined ? { maxEndAt: mergedMaxEndAt } : {}),
    ...(mergedEndedAt !== undefined ? { endedAt: mergedEndedAt } : {}),
    ...(mergedExtensionPermitted !== undefined
      ? { extensionPermitted: mergedExtensionPermitted }
      : {}),
    ...(mergedRefundable !== undefined ? { refundable: mergedRefundable } : {}),
    ...(mergedProviderTicketRef !== undefined
      ? { providerTicketRef: mergedProviderTicketRef }
      : {}),
    ...(mergedProviderOperationRef !== undefined
      ? { providerOperationRef: mergedProviderOperationRef }
      : {}),
    ...(mergedSettlement !== undefined ? { settlement: mergedSettlement } : {}),
  };
}

function sessionMatchesTargetTicket(
  session: ParkingSession,
  op: OperationRecord,
  intent: Extract<ParkingIntent, { kind: 'extend' | 'stop' }>,
  localSession: ParkingSession | undefined,
): boolean {
  return (
    session.environment === op.environment &&
    sameVehicle(session.vehicle, intent.vehicle) &&
    (session.id === intent.ticketRef ||
      session.providerTicketRef === intent.ticketRef ||
      (localSession !== undefined &&
        (session.id === localSession.id ||
          (localSession.providerTicketRef !== undefined &&
            session.providerTicketRef === localSession.providerTicketRef))))
  );
}

function sessionMatchesTargetIdentity(
  session: ParkingSession,
  op: OperationRecord,
  intent: Extract<ParkingIntent, { kind: 'extend' | 'stop' }>,
  localSession: ParkingSession | undefined,
): boolean {
  if (!sessionMatchesTargetTicket(session, op, intent, localSession)) {
    return false;
  }
  if (session.providerId !== op.providerId || session.cityId !== op.cityId) {
    return false;
  }
  const expectedZone = normalizeZone(
    op.reconciliation?.zoneRef ?? localSession?.zoneRef,
  );
  if (expectedZone !== undefined && normalizeZone(session.zoneRef) !== expectedZone) {
    return false;
  }
  const expectedSessionId = op.reconciliation?.sessionId ?? localSession?.id;
  if (expectedSessionId !== undefined && session.id !== expectedSessionId) {
    return false;
  }
  const expectedTicketRef =
    localSession?.providerTicketRef ??
    (expectedSessionId !== undefined && intent.ticketRef !== expectedSessionId
      ? intent.ticketRef
      : undefined);
  if (
    expectedTicketRef !== undefined &&
    session.providerTicketRef !== expectedTicketRef
  ) {
    return false;
  }
  return true;
}

function assertSessionMatchesOperation(
  session: ParkingSession,
  op: OperationRecord,
  expectedProviderId: string,
  expectedEnvironment: RuntimeEnvironment,
  localSession?: ParkingSession | undefined,
): void {
  if (session.environment !== expectedEnvironment) {
    throw new SdkError(
      'VALIDATION_ERROR',
      `Provider "${expectedProviderId}" returned session for environment "${session.environment}" in "${expectedEnvironment}"`,
    );
  }
  if (session.providerId !== expectedProviderId) {
    throw new SdkError(
      'VALIDATION_ERROR',
      `Provider "${expectedProviderId}" returned session belonging to provider "${session.providerId}"`,
    );
  }
  if (session.cityId !== op.cityId) {
    throw new SdkError(
      'VALIDATION_ERROR',
      `Provider "${expectedProviderId}" returned session for city "${session.cityId}", expected "${op.cityId}"`,
    );
  }
  const opVehicle = intentVehicle(op.intent);
  if (opVehicle !== undefined && !sameVehicle(session.vehicle, opVehicle)) {
    throw new SdkError(
      'VALIDATION_ERROR',
      `Provider "${expectedProviderId}" returned session for a different vehicle`,
    );
  }
  const expectedZone =
    op.intent.kind === 'start'
      ? normalizeZone(op.intent.zoneRef)
      : normalizeZone(op.reconciliation?.zoneRef ?? localSession?.zoneRef);
  if (
    expectedZone !== undefined &&
    normalizeZone(session.zoneRef) !== expectedZone
  ) {
    throw new SdkError(
      'VALIDATION_ERROR',
      `Provider "${expectedProviderId}" returned session for zone "${session.zoneRef}", expected "${expectedZone}"`,
    );
  }
  if (op.intent.kind === 'extend' || op.intent.kind === 'stop') {
    const expectedSessionId = op.reconciliation?.sessionId ?? localSession?.id;
    if (expectedSessionId !== undefined && session.id !== expectedSessionId) {
      throw new SdkError(
        'VALIDATION_ERROR',
        `Provider "${expectedProviderId}" returned session "${session.id}", expected "${expectedSessionId}"`,
      );
    }
    const expectedTicketRef =
      localSession?.providerTicketRef ??
      (expectedSessionId !== undefined && op.intent.ticketRef !== expectedSessionId
        ? op.intent.ticketRef
        : undefined);
    if (
      expectedTicketRef !== undefined &&
      session.providerTicketRef !== expectedTicketRef
    ) {
      throw new SdkError(
        'VALIDATION_ERROR',
        `Provider "${expectedProviderId}" returned ticketRef "${session.providerTicketRef ?? 'none'}", expected "${expectedTicketRef}"`,
      );
    }
    const matchesTicket =
      session.id === op.intent.ticketRef ||
      session.providerTicketRef === op.intent.ticketRef ||
      (expectedSessionId !== undefined && session.id === expectedSessionId);
    if (!matchesTicket) {
      throw new SdkError(
        'VALIDATION_ERROR',
        `Provider "${expectedProviderId}" returned session "${session.id}" not matching ticket "${op.intent.ticketRef}"`,
      );
    }
  }
}

export interface ParkingOrchestratorConfig {
  readonly registry: ProviderRegistry;
  readonly resolver?: ProviderResolver | undefined;
  readonly operationStore: OperationStore;
  readonly clock?: Clock | undefined;
  readonly idGenerator?: IdGenerator | undefined;
  readonly logger?: Logger | undefined;
  readonly externalNavigator?: ExternalNavigator | undefined;
  readonly environment: RuntimeEnvironment;
  readonly bindings: readonly ProviderBinding[] | (() => readonly ProviderBinding[]);
  readonly sdkVersion?: string | undefined;
  readonly devProvidersEnabled?: boolean | undefined;
  readonly autoReconcileOnUnknown?: boolean | undefined;
}

export interface PrepareOperationRequest {
  readonly cityId: string;
  readonly intent: ParkingIntent;
  readonly preferredProviderId?: string | undefined;
  readonly preferredBindingId?: string | undefined;
  readonly correlationId?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

export type PrepareOperationResult =
  | {
      readonly kind: 'prepared';
      readonly prepared: PreparedOperation;
      readonly providerId: string;
      readonly binding?: ProviderBinding | undefined;
    }
  | {
      readonly kind: 'outcome';
      readonly outcome: ParkingOutcome;
      readonly providerId: string;
      readonly binding?: ProviderBinding | undefined;
    };

export interface ExecuteOperationBaseRequest {
  readonly cityId: string;
  readonly selectedStep?: TimeStepOption | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly preferredProviderId?: string | undefined;
  readonly preferredBindingId?: string | undefined;
  readonly correlationId?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly autoReconcileOnUnknown?: boolean | undefined;
}

export type ExecuteOperationRequest =
  | (ExecuteOperationBaseRequest & {
      readonly intent: ParkingIntent;
      readonly prepared?: undefined;
    })
  | (ExecuteOperationBaseRequest & {
      readonly prepared: PreparedOperation;
      readonly intent?: ParkingIntent | undefined;
    });

export type ReconciliationResolution =
  | 'reconciled_confirmed'
  | 'reconciled_rejected'
  | 'reconciled_not_executed'
  | 'abandoned_before_confirm'
  | 'still_action_required'
  | 'still_unknown'
  | 'provider_unavailable'
  | 'skipped_in_flight'
  | 'already_terminal';

export interface OperationReconciliationResult {
  readonly operation: OperationRecord;
  readonly resolution: ReconciliationResolution;
  readonly safeToRetry: boolean;
  readonly session?: ParkingSession | undefined;
  readonly action?: ExternalAction | undefined;
}

export interface OperationExecutionResult {
  readonly operation: OperationRecord;
  readonly outcome: ParkingOutcome;
  readonly providerId: string;
  readonly binding?: ProviderBinding | undefined;
  readonly reconciliation?: OperationReconciliationResult | undefined;
}

export interface RecoverOperationsOptions {
  readonly signal?: AbortSignal | undefined;
  readonly maxRetries?: number | undefined;
  readonly baseDelayMs?: number | undefined;
  readonly maxDelayMs?: number | undefined;
  readonly jitterRatio?: number | undefined;
  readonly sleep?:
    | ((ms: number, signal?: AbortSignal | undefined) => Promise<void>)
    | undefined;
  readonly random?: (() => number) | undefined;
  readonly reconciliationWindowMs?: number | undefined;
  readonly clockSkewToleranceMs?: number | undefined;
}

export interface CityProviderQueryRequest {
  readonly cityId: string;
  readonly zoneId?: string | undefined;
  readonly preferredProviderId?: string | undefined;
  readonly preferredBindingId?: string | undefined;
  readonly correlationId?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface GetActiveSessionsRequest extends CityProviderQueryRequest {
  readonly vehicle: VehicleRef;
}

export interface GetHistoryRequest extends CityProviderQueryRequest {
  readonly vehicle?: VehicleRef | undefined;
  readonly days?: number | undefined;
  readonly limit?: number | undefined;
}

export interface GetReceiptRequest extends CityProviderQueryRequest {
  readonly sessionId?: string | undefined;
  readonly providerTicketRef: string;
}

export interface StartRechargeRequest {
  readonly cityId: string;
  readonly amount: Money;
  readonly preferredProviderId?: string | undefined;
  readonly preferredBindingId?: string | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly correlationId?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly openExternally?: boolean | undefined;
}

export interface StartRechargeResult {
  readonly providerId: string;
  readonly action: ExternalAction;
}

export interface SyncProviderVehiclesRequest {
  readonly cityId: string;
  readonly vehicles: readonly VehicleRef[];
  readonly preferredProviderId?: string | undefined;
  readonly preferredBindingId?: string | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly correlationId?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface GetFreeSpacesRequest
  extends CityProviderQueryRequest,
    FreeSpacesRequest {}

export interface ListNoticesRequest extends CityProviderQueryRequest {
  readonly vehicle: VehicleRef;
}

interface ResolvedProvider {
  readonly provider: ParkingProvider;
  readonly binding?: ProviderBinding | undefined;
}

function assertNonEmptyString(value: string, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new SdkError('VALIDATION_ERROR', `${label} must be a non-empty string`);
  }
  return value;
}

function assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new SdkError('VALIDATION_ERROR', 'Operation aborted by caller');
  }
}

function validateVehicleStrict(vehicle: VehicleRef): VehicleRef {
  const parsed = vehicleRefSchema.safeParse(vehicle);
  if (!parsed.success || normalizePlate(parsed.data.plate).length === 0) {
    throw new SdkError(
      'VALIDATION_ERROR',
      'Vehicle plate must contain alphanumeric characters',
      parsed.success ? undefined : { cause: parsed.error },
    );
  }
  return parsed.data;
}

function safeErrorMessageForCode(code: SdkErrorCode): string {
  switch (code) {
    case 'UNSUPPORTED_CAPABILITY':
      return 'Operation or capability is not supported by provider';
    case 'AUTH_REQUIRED':
      return 'Provider authentication is required';
    case 'INSUFFICIENT_BALANCE':
      return 'Insufficient prepaid balance';
    case 'QUOTE_EXPIRED':
      return 'Prepared quote has expired or pricing changed';
    case 'ZONE_UNKNOWN':
      return 'Parking zone is unknown or unavailable';
    case 'RATE_LIMITED':
      return 'Provider rate limit exceeded';
    case 'OFFLINE':
      return 'Provider transport is offline';
    case 'OUTCOME_UNKNOWN':
      return 'Operation outcome is unknown';
    case 'VALIDATION_ERROR':
      return 'Invalid operation parameters';
    case 'CONFLICT':
      return 'Operation conflicts with current state';
    case 'PROVIDER_ERROR':
      return 'Provider rejected or failed to process request';
  }
}

function maxIso(a: IsoDateTime, b?: IsoDateTime | undefined): IsoDateTime {
  if (b === undefined) {
    return a;
  }
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

function sameVehicle(a: VehicleRef, b: VehicleRef): boolean {
  return (
    normalizePlate(a.plate) === normalizePlate(b.plate) &&
    a.country.trim().toUpperCase() === b.country.trim().toUpperCase()
  );
}

function normalizeZone(zone: string | undefined): string | undefined {
  return zone?.trim().toUpperCase();
}

function intentVehicle(intent: ParkingIntent): VehicleRef | undefined {
  return intent.kind === 'cancel-notice' ? intent.vehicle : intent.vehicle;
}

function buildOperationLockKeys(
  environment: RuntimeEnvironment,
  cityId: string,
  intent: ParkingIntent,
): string[] {
  return computeOperationConflictKeys({ environment, cityId, intent });
}

function mapUnavailableReasonToError(
  reason: UnavailableReason,
  cityId: string,
  operation: ResolveOperationKind,
): SdkError {
  switch (reason) {
    case 'NO_BINDING':
      return new SdkError(
        'ZONE_UNKNOWN',
        `No provider binding found for city "${cityId}"`,
      );
    case 'PROVIDER_NOT_REGISTERED':
      return new SdkError(
        'PROVIDER_ERROR',
        `Resolved provider for city "${cityId}" is not registered`,
      );
    case 'DEV_DISABLED':
    case 'ENVIRONMENT_NOT_ALLOWED':
    case 'EXPIRED':
    case 'SDK_VERSION_TOO_LOW':
    case 'OPERATION_DISABLED':
      return new SdkError(
        'UNSUPPORTED_CAPABILITY',
        `Operation "${operation}" unavailable in city "${cityId}": ${reason}`,
      );
  }
}

function hasAnyCapability(
  descriptor: ProviderDescriptor,
  capabilities: readonly Capability[],
): boolean {
  return capabilities.some((cap) => descriptor.capabilities[cap] !== undefined);
}

function assertNativeLookupContract(
  provider: ParkingProvider,
  descriptor: ProviderDescriptor,
): void {
  if (
    descriptor.supportsNativeIdempotency &&
    typeof provider.lookupOperation !== 'function'
  ) {
    throw new SdkError(
      'VALIDATION_ERROR',
      `Provider "${provider.id}" declares supportsNativeIdempotency without lookupOperation`,
    );
  }
}

function assertPrepareCapability(
  descriptor: ProviderDescriptor,
  intent: ParkingIntent,
): void {
  switch (intent.kind) {
    case 'start':
      if (
        !hasAnyCapability(descriptor, [
          'TIME_STEPS',
          'QUOTE',
          'START',
          'EXTERNAL_CHECKOUT',
        ])
      ) {
        throw new SdkError(
          'UNSUPPORTED_CAPABILITY',
          `Provider "${descriptor.providerId}" does not support preparing start operations`,
        );
      }
      return;
    case 'extend':
      if (!hasAnyCapability(descriptor, ['EXTEND'])) {
        throw new SdkError(
          'UNSUPPORTED_CAPABILITY',
          `Provider "${descriptor.providerId}" does not support EXTEND`,
        );
      }
      return;
    case 'stop':
      if (!hasAnyCapability(descriptor, ['STOP_PREVIEW'])) {
        throw new SdkError(
          'UNSUPPORTED_CAPABILITY',
          `Provider "${descriptor.providerId}" does not support STOP_PREVIEW`,
        );
      }
      return;
    case 'cancel-notice':
      if (!hasAnyCapability(descriptor, ['CANCEL_NOTICE'])) {
        throw new SdkError(
          'UNSUPPORTED_CAPABILITY',
          `Provider "${descriptor.providerId}" does not support CANCEL_NOTICE`,
        );
      }
      return;
  }
}

function assertExecuteCapability(
  descriptor: ProviderDescriptor,
  intent: ParkingIntent,
): void {
  switch (intent.kind) {
    case 'start':
      if (!hasAnyCapability(descriptor, ['START', 'EXTERNAL_CHECKOUT'])) {
        throw new SdkError(
          'UNSUPPORTED_CAPABILITY',
          `Provider "${descriptor.providerId}" does not support START`,
        );
      }
      return;
    case 'extend':
      if (!hasAnyCapability(descriptor, ['EXTEND'])) {
        throw new SdkError(
          'UNSUPPORTED_CAPABILITY',
          `Provider "${descriptor.providerId}" does not support EXTEND`,
        );
      }
      return;
    case 'stop':
      if (!hasAnyCapability(descriptor, ['STOP'])) {
        throw new SdkError(
          'UNSUPPORTED_CAPABILITY',
          `Provider "${descriptor.providerId}" does not support STOP`,
        );
      }
      return;
    case 'cancel-notice':
      if (!hasAnyCapability(descriptor, ['CANCEL_NOTICE'])) {
        throw new SdkError(
          'UNSUPPORTED_CAPABILITY',
          `Provider "${descriptor.providerId}" does not support CANCEL_NOTICE`,
        );
      }
      return;
  }
}

function selectEffectiveStep(
  intent: ParkingIntent,
  prepared: PreparedOperation,
  selectedStep: TimeStepOption | undefined,
): TimeStepOption | undefined {
  if (selectedStep !== undefined) {
    return selectedStep;
  }
  const steps = prepared.timeSteps;
  if (steps === undefined || steps.length === 0) {
    return undefined;
  }
  if (intent.kind === 'start') {
    if (intent.durationSeconds !== undefined) {
      return (
        steps.find((step) => step.durationSeconds >= intent.durationSeconds!) ??
        steps[0]
      );
    }
    return steps.find((step) => step.durationSeconds === 3600) ?? steps[0];
  }
  if (intent.kind === 'extend') {
    return (
      steps.find((step) => step.durationSeconds >= intent.durationSeconds) ??
      steps[0]
    );
  }
  return undefined;
}

function buildReconciliationContext(params: {
  intent: ParkingIntent;
  prepared: PreparedOperation;
  selectedStep?: TimeStepOption | undefined;
  localSession?: ParkingSession | undefined;
  provider: ParkingProvider;
  fallbackNowIso: IsoDateTime;
}): OperationReconciliationContext {
  const { intent, prepared, selectedStep, localSession, provider, fallbackNowIso } =
    params;
  const effectiveStep = selectEffectiveStep(intent, prepared, selectedStep);
  const expectedAmount = effectiveStep?.cost ?? prepared.quote?.total;
  const expectedDurationSeconds =
    effectiveStep?.durationSeconds ??
    (intent.kind === 'start' || intent.kind === 'extend'
      ? intent.durationSeconds
      : undefined);

  let preparedAt = prepared.provenance?.preparedAt ?? fallbackNowIso;
  if (
    prepared.provenance === undefined &&
    intent.kind === 'start' &&
    effectiveStep !== undefined
  ) {
    const startMs =
      Date.parse(effectiveStep.endAt) - effectiveStep.durationSeconds * 1000;
    if (Number.isFinite(startMs)) {
      preparedAt = new Date(startMs).toISOString();
    }
  }

  let expectedEndAt = effectiveStep?.endAt;
  if (expectedEndAt === undefined) {
    if (intent.kind === 'start' && intent.durationSeconds !== undefined) {
      expectedEndAt = new Date(
        Date.parse(preparedAt) + intent.durationSeconds * 1000,
      ).toISOString();
    } else if (
      intent.kind === 'extend' &&
      localSession?.confirmedEndAt !== undefined
    ) {
      expectedEndAt = new Date(
        Date.parse(localSession.confirmedEndAt) + intent.durationSeconds * 1000,
      ).toISOString();
    }
  }

  const zoneRef =
    intent.kind === 'start'
      ? intent.zoneRef.trim().toUpperCase()
      : localSession?.zoneRef;
  const tariffRef =
    intent.kind === 'start'
      ? (intent.tariffRef ?? prepared.availableTariffs?.[0]?.tariffRef)
      : localSession?.tariffRef;
  const previousPaidMinorUnits =
    localSession?.settlement?.capturedAmount?.minorUnits ??
    localSession?.settlement?.authorizedAmount?.minorUnits;

  return {
    ...(localSession !== undefined ? { sessionId: localSession.id } : {}),
    ...(zoneRef !== undefined ? { zoneRef } : {}),
    ...(tariffRef !== undefined ? { tariffRef } : {}),
    ...(expectedAmount !== undefined ? { expectedAmount } : {}),
    ...(prepared.quote?.refund !== undefined
      ? { expectedRefund: prepared.quote.refund }
      : {}),
    ...(expectedDurationSeconds !== undefined ? { expectedDurationSeconds } : {}),
    ...(expectedEndAt !== undefined ? { expectedEndAt } : {}),
    ...(localSession?.confirmedEndAt !== undefined
      ? { previousConfirmedEndAt: localSession.confirmedEndAt }
      : {}),
    ...(localSession?.providerOperationRef !== undefined
      ? { previousProviderOperationRef: localSession.providerOperationRef }
      : {}),
    ...(localSession?.startedAt !== undefined
      ? { sessionStartedAt: localSession.startedAt }
      : {}),
    ...(previousPaidMinorUnits !== undefined ? { previousPaidMinorUnits } : {}),
    preparedOperationId: prepared.operationId,
    preparedAt,
    ...(prepared.expiresAt !== undefined
      ? { preparedExpiresAt: prepared.expiresAt }
      : {}),
    ...(prepared.providerAuthorizationRef !== undefined
      ? { providerAuthorizationRef: prepared.providerAuthorizationRef }
      : {}),
    providerMode: provider.mode,
  };
}

function defaultSleep(
  ms: number,
  signal?: AbortSignal | undefined,
): Promise<void> {
  assertNotAborted(signal);
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new SdkError('VALIDATION_ERROR', 'Operation aborted by caller'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function validateBackoffOptions(
  options: RecoverOperationsOptions | undefined,
): {
  readonly maxRetries: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly jitterRatio: number;
  readonly reconciliationWindowMs: number;
  readonly clockSkewToleranceMs: number;
  readonly random: () => number;
  readonly sleep: (ms: number, signal?: AbortSignal | undefined) => Promise<void>;
} {
  const maxRetries = options?.maxRetries ?? DEFAULT_MAX_RETRIES;
  if (
    !Number.isFinite(maxRetries) ||
    !Number.isInteger(maxRetries) ||
    maxRetries < 0 ||
    maxRetries > MAX_ALLOWED_RETRIES
  ) {
    throw new SdkError(
      'VALIDATION_ERROR',
      `maxRetries must be an integer between 0 and ${MAX_ALLOWED_RETRIES}`,
    );
  }

  const baseDelayMs = options?.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  if (!Number.isFinite(baseDelayMs) || baseDelayMs < 0) {
    throw new SdkError(
      'VALIDATION_ERROR',
      'baseDelayMs must be a finite non-negative number',
    );
  }

  const maxDelayMs = options?.maxDelayMs ?? Math.max(baseDelayMs, DEFAULT_MAX_DELAY_MS);
  if (!Number.isFinite(maxDelayMs) || maxDelayMs < baseDelayMs) {
    throw new SdkError(
      'VALIDATION_ERROR',
      'maxDelayMs must be a finite number >= baseDelayMs',
    );
  }

  const jitterRatio = options?.jitterRatio ?? DEFAULT_JITTER_RATIO;
  if (!Number.isFinite(jitterRatio) || jitterRatio < 0 || jitterRatio > 1) {
    throw new SdkError(
      'VALIDATION_ERROR',
      'jitterRatio must be a finite number between 0 and 1',
    );
  }

  const reconciliationWindowMs =
    options?.reconciliationWindowMs ?? DEFAULT_RECONCILIATION_WINDOW_MS;
  if (!Number.isFinite(reconciliationWindowMs) || reconciliationWindowMs < 0) {
    throw new SdkError(
      'VALIDATION_ERROR',
      'reconciliationWindowMs must be a finite non-negative number',
    );
  }

  const clockSkewToleranceMs =
    options?.clockSkewToleranceMs ?? DEFAULT_CLOCK_SKEW_TOLERANCE_MS;
  if (!Number.isFinite(clockSkewToleranceMs) || clockSkewToleranceMs < 0) {
    throw new SdkError(
      'VALIDATION_ERROR',
      'clockSkewToleranceMs must be a finite non-negative number',
    );
  }

  return {
    maxRetries,
    baseDelayMs,
    maxDelayMs,
    jitterRatio,
    reconciliationWindowMs,
    clockSkewToleranceMs,
    random: options?.random ?? Math.random,
    sleep: options?.sleep ?? defaultSleep,
  };
}

async function withBackoffRetry<T>(
  fn: () => Promise<T>,
  options: RecoverOperationsOptions | undefined,
): Promise<T> {
  const cfg = validateBackoffOptions(options);

  for (let attempt = 0; ; attempt += 1) {
    assertNotAborted(options?.signal);
    try {
      return await fn();
    } catch (error) {
      const retryable =
        attempt < cfg.maxRetries &&
        error instanceof SdkError &&
        (error.code === 'OFFLINE' || error.code === 'RATE_LIMITED');
      if (!retryable) {
        throw error;
      }

      const exponential = Math.min(cfg.maxDelayMs, cfg.baseDelayMs * 2 ** attempt);
      const rawRandom = cfg.random();
      const clampedRandom = Number.isFinite(rawRandom)
        ? Math.min(1, Math.max(0, rawRandom))
        : 0.5;
      const jitterFactor = 1 + (clampedRandom * 2 - 1) * cfg.jitterRatio;
      const delayMs = Math.min(
        cfg.maxDelayMs,
        Math.max(0, Math.round(exponential * jitterFactor)),
      );
      await cfg.sleep(delayMs, options?.signal);
    }
  }
}

function isEntryFromKnownPriorSession(
  entry: HistoryEntry,
  otherLocalSessions: readonly ParkingSession[],
  opWindowStartMs: number,
  skewMs: number,
): boolean {
  for (const session of otherLocalSessions) {
    const endedStrictlyBefore =
      session.endedAt !== undefined &&
      Date.parse(session.endedAt) <= opWindowStartMs;
    const startedStrictlyBefore =
      Date.parse(session.startedAt) < opWindowStartMs - skewMs;

    if (!endedStrictlyBefore && !startedStrictlyBefore) {
      continue;
    }
    if (
      entry.providerRef !== undefined &&
      session.providerOperationRef !== undefined &&
      entry.providerRef === session.providerOperationRef
    ) {
      return true;
    }
    if (
      entry.operationType === 'start' &&
      entry.startedAt !== undefined &&
      sameInstant(entry.startedAt, session.startedAt) &&
      sameVehicle(entry.vehicle, session.vehicle) &&
      normalizeZone(entry.zoneRef) === normalizeZone(session.zoneRef)
    ) {
      return true;
    }
  }
  return false;
}

function amountsMatch(
  expected: Money | undefined,
  actual: Money | undefined,
): boolean {
  if (expected === undefined || actual === undefined) {
    return true;
  }
  return (
    expected.minorUnits === actual.minorUnits && expected.currency === actual.currency
  );
}

/**
 * Orquestador transaccional client-first del SDK:
 * - Persiste cada intención (incluido `prepareOperation`) en `OperationStore` antes de enviar mutaciones.
 * - Bloquea dobles pulsaciones concurrentes por `OperationStore` compartido y frente a pendientes en SQLite.
 * - Aplica doble estrategia de reconciliación (con y sin `idempotencyKey` nativa) sin reenviar `confirm`.
 */
export class ParkingOrchestrator {
  private readonly registry: ProviderRegistry;
  private readonly resolver: ProviderResolver;
  private readonly operationStore: OperationStore;
  private readonly clock: Clock;
  private readonly idGenerator: IdGenerator;
  private readonly logger: Logger;
  private readonly externalNavigator?: ExternalNavigator | undefined;
  private readonly environment: RuntimeEnvironment;
  private readonly bindingsSource:
    | readonly ProviderBinding[]
    | (() => readonly ProviderBinding[]);
  private readonly sdkVersion: string;
  private readonly devProvidersEnabled: boolean;
  private readonly autoReconcileOnUnknown: boolean;

  constructor(config: ParkingOrchestratorConfig) {
    this.registry = config.registry;
    this.resolver = config.resolver ?? new ProviderResolver(config.registry);
    this.operationStore = config.operationStore;
    this.clock = config.clock ?? new SystemClock();
    this.idGenerator = config.idGenerator ?? new RandomIdGenerator();
    this.logger = config.logger ?? new NoopLogger();
    this.externalNavigator = config.externalNavigator;
    this.environment = runtimeEnvironmentSchema.parse(config.environment);
    this.bindingsSource = config.bindings;
    this.sdkVersion = config.sdkVersion ?? SDK_VERSION;
    this.devProvidersEnabled = config.devProvidersEnabled ?? false;
    this.autoReconcileOnUnknown = config.autoReconcileOnUnknown ?? false;
  }

  getEnvironment(): RuntimeEnvironment {
    return this.environment;
  }

  getMapProvider(id: string): ParkingMapProvider | undefined {
    return this.registry.getMapProvider(id);
  }

  async describeProvider(
    req: CityProviderQueryRequest,
  ): Promise<ProviderDescriptor> {
    assertNonEmptyString(req.cityId, 'cityId');
    assertNotAborted(req.signal);
    const { provider } = this.resolveProvider(req.cityId, 'query', req);
    const ctx = this.createContext(req.cityId, provider.id, req.correlationId, req.signal);
    return this.registry.verifyProviderDescriptor(provider.id, ctx);
  }

  async prepareOperation(
    req: PrepareOperationRequest,
  ): Promise<PrepareOperationResult> {
    assertNonEmptyString(req.cityId, 'cityId');
    assertNotAborted(req.signal);

    const parsedIntent = parkingIntentSchema.safeParse(req.intent);
    if (!parsedIntent.success) {
      throw new SdkError('VALIDATION_ERROR', 'Invalid parkingIntent', {
        cause: parsedIntent.error,
      });
    }
    const intent = parsedIntent.data;
    const vehicle = intentVehicle(intent);
    if (vehicle !== undefined) {
      validateVehicleStrict(vehicle);
    }

    const acquiredLockKeys = this.acquireLocksOrThrow(
      buildOperationLockKeys(this.environment, req.cityId, intent),
    );

    try {
      let localSession: ParkingSession | undefined;
      if (intent.kind === 'extend' || intent.kind === 'stop') {
        localSession = await this.findLocalSessionForTicket(
          req.cityId,
          intent.ticketRef,
          intent.vehicle,
        );
        if (localSession !== undefined) {
          this.acquireSessionAndTicketLocks(
            localSession,
            req.cityId,
            acquiredLockKeys,
          );
        }
      }

      const extraKeys = this.extraConflictKeysForSession(req.cityId, localSession);
      if (typeof this.operationStore.claimOperation !== 'function') {
        await this.assertNoPersistedOperationConflict(
          req.cityId,
          intent,
          localSession,
        );
      }

      const { provider, binding } = this.resolveProviderForIntent(
        req.cityId,
        intent,
        localSession,
        req.preferredProviderId,
        req.preferredBindingId,
      );

      const correlationId = req.correlationId ?? this.idGenerator.nextId('corr');
      const ctx = this.createContext(req.cityId, provider.id, correlationId, req.signal);
      const descriptor = await this.registry.verifyProviderDescriptor(provider.id, ctx);
      assertPrepareCapability(descriptor, intent);
      assertNativeLookupContract(provider, descriptor);

      const operationId = this.idGenerator.nextId('op');
      const idempotencyKey = this.idGenerator.nextId('idem');
      const createdAt = this.nextTimestampIso();
      let operation: OperationRecord = {
        id: operationId,
        idempotencyKey,
        intentHash: computeIntentHash(intent),
        intent,
        cityId: req.cityId,
        providerId: provider.id,
        environment: this.environment,
        status: 'CREATED',
        paymentStatus: 'NOT_REQUIRED',
        correlationId,
        revision: 0,
        reconciliation: {
          ...this.initialReconciliationFields(intent, localSession, provider),
          previewOnly: true,
        },
        createdAt,
        updatedAt: createdAt,
      };
      await this.claimOrSaveOperation(operation, extraKeys);
      operation = await this.transitionAndSaveOperation(operation, 'PREPARING');

      this.log('debug', 'Preparing parking operation', {
        operationId: operation.id,
        cityId: req.cityId,
        providerId: provider.id,
        intentKind: intent.kind,
        environment: this.environment,
      });

      let rawResult: PreparedOperation | ParkingOutcome;
      try {
        rawResult = await provider.prepare(intent, ctx);
      } catch (error) {
        const code: SdkErrorCode =
          error instanceof SdkError ? error.code : 'OUTCOME_UNKNOWN';
        const safeMsg = safeErrorMessageForCode(code);
        if (DEFINITIVE_REJECTION_ERROR_CODES.has(code)) {
          await this.transitionAndSaveOperation(operation, 'REJECTED', {
            paymentStatus: 'FAILED',
            reconciliation: {
              ...operation.reconciliation,
              safeToRetry: true,
              lastErrorCode: code,
              lastErrorMessage: safeMsg,
            },
          });
        } else {
          await this.transitionAndSaveOperation(operation, 'UNKNOWN', {
            paymentStatus: 'UNKNOWN',
            reconciliation: {
              ...operation.reconciliation,
              safeToRetry: false,
              requiresManualReview: true,
              lastErrorCode: code,
              lastErrorMessage: safeMsg,
            },
          });
        }
        throw error;
      }

      if ('kind' in rawResult) {
        const execOutcome = await this.handleOutcomeFromStatus({
          operation,
          rawOutcome: rawResult,
          provider,
          binding,
          localSession,
          autoReconcile: false,
        });
        return {
          kind: 'outcome',
          outcome: execOutcome.outcome,
          providerId: provider.id,
          binding,
        };
      }

      const prepared = preparedOperationSchema.parse(rawResult);
      const preparedAt = this.nextTimestampIso(operation.updatedAt);
      const preparedWithProvenance: PreparedOperation = {
        ...prepared,
        provenance: {
          environment: this.environment,
          providerId: provider.id,
          cityId: req.cityId,
          ...(binding !== undefined ? { bindingId: binding.id } : {}),
          providerMode: provider.mode,
          adapterVersion: provider.adapterVersion,
          preparedAt,
        },
      };

      const reconCtx = buildReconciliationContext({
        intent,
        prepared: preparedWithProvenance,
        localSession,
        provider,
        fallbackNowIso: preparedAt,
      });

      operation = await this.transitionAndSaveOperation(operation, 'PREPARED', {
        reconciliation: {
          ...operation.reconciliation,
          ...reconCtx,
        },
      });
      await this.transitionAndSaveOperation(operation, 'EXPIRED', {
        paymentStatus: 'NOT_REQUIRED',
        reconciliation: {
          ...operation.reconciliation,
          safeToRetry: true,
          requiresManualReview: false,
        },
      });

      return {
        kind: 'prepared',
        prepared: preparedWithProvenance,
        providerId: provider.id,
        binding,
      };
    } finally {
      this.releaseLocks(acquiredLockKeys);
    }
  }

  async executeOperation(
    req: ExecuteOperationRequest,
  ): Promise<OperationExecutionResult> {
    assertNonEmptyString(req.cityId, 'cityId');
    assertNotAborted(req.signal);

    let suppliedPrepared: PreparedOperation | undefined;
    let effectiveIntent: ParkingIntent;

    if (req.prepared !== undefined) {
      const parsedPrepared = preparedOperationSchema.safeParse(req.prepared);
      if (!parsedPrepared.success) {
        throw new SdkError('VALIDATION_ERROR', 'Invalid prepared operation', {
          cause: parsedPrepared.error,
        });
      }
      suppliedPrepared = parsedPrepared.data;
      if (suppliedPrepared.provenance === undefined) {
        throw new SdkError(
          'VALIDATION_ERROR',
          'Prepared operation is missing provenance metadata',
        );
      }
      const prov = suppliedPrepared.provenance;
      if (prov.environment !== this.environment) {
        throw new SdkError(
          'VALIDATION_ERROR',
          `Prepared operation belongs to environment "${prov.environment}", not "${this.environment}"`,
        );
      }
      if (prov.cityId !== req.cityId) {
        throw new SdkError(
          'VALIDATION_ERROR',
          `Prepared operation city "${prov.cityId}" does not match "${req.cityId}"`,
        );
      }
      if (
        req.preferredProviderId !== undefined &&
        req.preferredProviderId !== prov.providerId
      ) {
        throw new SdkError(
          'VALIDATION_ERROR',
          `Prepared operation provider "${prov.providerId}" does not match preferred provider "${req.preferredProviderId}"`,
        );
      }
      if (
        req.preferredBindingId !== undefined &&
        req.preferredBindingId !== prov.bindingId
      ) {
        throw new SdkError(
          'VALIDATION_ERROR',
          `Prepared operation binding "${prov.bindingId ?? 'unbound'}" does not match preferred binding "${req.preferredBindingId}"`,
        );
      }

      if (req.intent !== undefined) {
        const parsedIntent = parkingIntentSchema.safeParse(req.intent);
        if (!parsedIntent.success) {
          throw new SdkError('VALIDATION_ERROR', 'Invalid parkingIntent', {
            cause: parsedIntent.error,
          });
        }
        if (
          canonicalizeIntent(parsedIntent.data) !==
          canonicalizeIntent(suppliedPrepared.intent)
        ) {
          throw new SdkError(
            'VALIDATION_ERROR',
            'Supplied intent does not match prepared operation intent',
          );
        }
      }
      effectiveIntent = suppliedPrepared.intent;
    } else {
      const parsedIntent = parkingIntentSchema.safeParse(req.intent);
      if (!parsedIntent.success) {
        throw new SdkError('VALIDATION_ERROR', 'Invalid parkingIntent', {
          cause: parsedIntent.error,
        });
      }
      effectiveIntent = parsedIntent.data;
    }

    let selectedStep: TimeStepOption | undefined;
    if (req.selectedStep !== undefined) {
      const parsedStep = timeStepOptionSchema.safeParse(req.selectedStep);
      if (!parsedStep.success) {
        throw new SdkError('VALIDATION_ERROR', 'Invalid selectedStep', {
          cause: parsedStep.error,
        });
      }
      selectedStep = parsedStep.data;
    }

    const vehicle = intentVehicle(effectiveIntent);
    if (vehicle !== undefined) {
      validateVehicleStrict(vehicle);
    }

    if (req.idempotencyKey !== undefined) {
      assertNonEmptyString(req.idempotencyKey, 'idempotencyKey');
    }

    // Bloqueo anti-doble-pulsación síncrono compartido por OperationStore antes del primer `await`
    const acquiredLockKeys = this.acquireLocksOrThrow(
      buildOperationLockKeys(this.environment, req.cityId, effectiveIntent),
    );

    try {
      let localSession: ParkingSession | undefined;
      if (effectiveIntent.kind === 'extend' || effectiveIntent.kind === 'stop') {
        localSession = await this.findLocalSessionForTicket(
          req.cityId,
          effectiveIntent.ticketRef,
          effectiveIntent.vehicle,
        );
        if (localSession !== undefined) {
          this.acquireSessionAndTicketLocks(
            localSession,
            req.cityId,
            acquiredLockKeys,
          );
        }
      }

      const extraKeys = this.extraConflictKeysForSession(req.cityId, localSession);
      if (typeof this.operationStore.claimOperation !== 'function') {
        await this.assertNoPersistedOperationConflict(
          req.cityId,
          effectiveIntent,
          localSession,
        );
      }

      const resolvedPreferredProvider =
        suppliedPrepared?.provenance?.providerId ?? req.preferredProviderId;
      const resolvedPreferredBinding =
        suppliedPrepared?.provenance?.bindingId ?? req.preferredBindingId;

      const { provider, binding } = this.resolveProviderForIntent(
        req.cityId,
        effectiveIntent,
        localSession,
        resolvedPreferredProvider,
        resolvedPreferredBinding,
      );

      if (suppliedPrepared?.provenance !== undefined) {
        const prov = suppliedPrepared.provenance;
        if (
          provider.id !== prov.providerId ||
          provider.mode !== prov.providerMode ||
          provider.adapterVersion !== prov.adapterVersion ||
          binding?.id !== prov.bindingId
        ) {
          throw new SdkError(
            'VALIDATION_ERROR',
            'Prepared operation provenance does not match resolved provider or binding',
          );
        }
      }

      const idempotencyKey =
        req.idempotencyKey ?? this.idGenerator.nextId('idem');
      const duplicateKeyOp =
        await this.operationStore.getOperationByIdempotencyKey(
          this.environment,
          provider.id,
          idempotencyKey,
        );
      if (duplicateKeyOp !== null) {
        throw new SdkError(
          'CONFLICT',
          `Idempotency key "${idempotencyKey}" already exists for provider "${provider.id}"`,
        );
      }

      const correlationId = req.correlationId ?? this.idGenerator.nextId('corr');
      const ctx = this.createContext(req.cityId, provider.id, correlationId, req.signal);
      const descriptor = await this.registry.verifyProviderDescriptor(provider.id, ctx);
      assertExecuteCapability(descriptor, effectiveIntent);
      assertNativeLookupContract(provider, descriptor);

      const operationId = this.idGenerator.nextId('op');
      const intentHash = computeIntentHash(effectiveIntent, selectedStep);
      const createdAt = this.nextTimestampIso();

      let operation: OperationRecord = {
        id: operationId,
        idempotencyKey,
        intentHash,
        intent: effectiveIntent,
        cityId: req.cityId,
        providerId: provider.id,
        environment: this.environment,
        status: 'CREATED',
        paymentStatus: 'NOT_REQUIRED',
        correlationId,
        revision: 0,
        reconciliation: this.initialReconciliationFields(
          effectiveIntent,
          localSession,
          provider,
        ),
        createdAt,
        updatedAt: createdAt,
      };
      await this.claimOrSaveOperation(operation, extraKeys);

      let prepared: PreparedOperation;
      if (suppliedPrepared === undefined) {
        operation = await this.transitionAndSaveOperation(operation, 'PREPARING');

        let rawPrepare: PreparedOperation | ParkingOutcome;
        try {
          rawPrepare = await provider.prepare(effectiveIntent, ctx);
        } catch (error) {
          const code =
            error instanceof SdkError ? error.code : 'OUTCOME_UNKNOWN';
          const safeMsg = safeErrorMessageForCode(code);
          const providerCode =
            error instanceof SdkError ? error.providerCode : undefined;

          if (DEFINITIVE_REJECTION_ERROR_CODES.has(code)) {
            operation = await this.transitionAndSaveOperation(operation, 'REJECTED', {
              paymentStatus: 'FAILED',
              reconciliation: {
                ...operation.reconciliation,
                safeToRetry: true,
                lastErrorCode: code,
                lastErrorMessage: safeMsg,
              },
            });

            this.log('warn', 'Parking operation prepare rejected', {
              operationId: operation.id,
              providerId: provider.id,
              cityId: req.cityId,
              errorCode: code,
              environment: this.environment,
            });

            return {
              operation,
              outcome: {
                kind: 'rejected',
                code,
                message: safeMsg,
                ...(providerCode !== undefined ? { providerCode } : {}),
              },
              providerId: provider.id,
              binding,
            };
          }

          operation = await this.transitionAndSaveOperation(operation, 'UNKNOWN', {
            paymentStatus: 'UNKNOWN',
            reconciliation: {
              ...operation.reconciliation,
              safeToRetry: false,
              requiresManualReview: true,
              lastErrorCode: code,
              lastErrorMessage: safeMsg,
            },
          });

          this.log('warn', 'Parking operation prepare outcome uncertain', {
            operationId: operation.id,
            providerId: provider.id,
            cityId: req.cityId,
            errorCode: code,
            environment: this.environment,
          });

          const shouldAutoReconcile =
            req.autoReconcileOnUnknown ?? this.autoReconcileOnUnknown;
          if (shouldAutoReconcile) {
            const reconciled = await this.reconcileLockedOperation(
              operation,
              undefined,
            );
            return this.executionResultFromReconciliation(
              reconciled,
              provider.id,
              binding,
            );
          }

          return {
            operation,
            outcome: { kind: 'unknown' },
            providerId: provider.id,
            binding,
          };
        }

        if ('kind' in rawPrepare) {
          return await this.handleOutcomeFromStatus({
            operation,
            rawOutcome: rawPrepare,
            provider,
            binding,
            localSession,
            autoReconcile:
              req.autoReconcileOnUnknown ?? this.autoReconcileOnUnknown,
          });
        }

        prepared = preparedOperationSchema.parse(rawPrepare);
      } else {
        prepared = suppliedPrepared;
      }

      const reconciliationCtx = buildReconciliationContext({
        intent: effectiveIntent,
        prepared,
        selectedStep,
        localSession,
        provider,
        fallbackNowIso: operation.createdAt,
      });

      operation = await this.transitionAndSaveOperation(operation, 'PREPARED', {
        reconciliation: {
          ...operation.reconciliation,
          ...reconciliationCtx,
        },
      });

      const pendingStatus = pendingStatusForIntent(effectiveIntent);
      const confirmAttemptedAt = this.nextTimestampIso(operation.updatedAt);
      operation = await this.transitionAndSaveOperation(operation, pendingStatus, {
        paymentStatus: 'PENDING',
        reconciliation: {
          ...operation.reconciliation,
          confirmAttemptedAt,
          safeToRetry: false,
        },
      });

      if (
        (effectiveIntent.kind === 'extend' || effectiveIntent.kind === 'stop') &&
        localSession !== undefined &&
        localSession.status === 'ACTIVE'
      ) {
        localSession = await this.saveSessionForMutation({
          ...localSession,
          status: pendingStatus,
          lastSyncedAt: this.nextTimestampIso(localSession.lastSyncedAt),
        });
      }

      if (req.signal?.aborted) {
        if (
          localSession !== undefined &&
          (localSession.status === 'EXTEND_PENDING' ||
            localSession.status === 'STOP_PENDING')
        ) {
          await this.saveSessionForMutation({
            ...localSession,
            status: 'ACTIVE',
            lastSyncedAt: this.nextTimestampIso(localSession.lastSyncedAt),
          });
        }
        operation = await this.transitionAndSaveOperation(operation, 'REJECTED', {
          paymentStatus: 'NOT_REQUIRED',
          reconciliation: {
            ...operation.reconciliation,
            safeToRetry: true,
            lastErrorCode: 'VALIDATION_ERROR',
            lastErrorMessage: safeErrorMessageForCode('VALIDATION_ERROR'),
          },
        });
        return {
          operation,
          outcome: {
            kind: 'rejected',
            code: 'VALIDATION_ERROR',
            message: 'Operation aborted before confirm',
          },
          providerId: provider.id,
          binding,
        };
      }

      const mutationCtx: MutationContext = {
        ...ctx,
        operationId: operation.id,
        idempotencyKey: operation.idempotencyKey,
      };

      this.log('info', 'Confirming parking operation', {
        operationId: operation.id,
        providerId: provider.id,
        cityId: req.cityId,
        intentKind: effectiveIntent.kind,
        environment: this.environment,
      });

      const { provenance: _omitProvenance, ...providerPrepared } = prepared;
      void _omitProvenance;

      let rawOutcome: ParkingOutcome;
      try {
        rawOutcome = await provider.confirm(
          {
            prepared: providerPrepared,
            ...(selectedStep !== undefined ? { selectedStep } : {}),
          },
          mutationCtx,
        );
      } catch (error) {
        const code: SdkErrorCode =
          error instanceof SdkError ? error.code : 'OUTCOME_UNKNOWN';
        const safeMsg = safeErrorMessageForCode(code);
        const providerCode =
          error instanceof SdkError ? error.providerCode : undefined;

        if (DEFINITIVE_REJECTION_ERROR_CODES.has(code)) {
          if (
            localSession !== undefined &&
            (localSession.status === 'EXTEND_PENDING' ||
              localSession.status === 'STOP_PENDING')
          ) {
            await this.saveSessionForMutation({
              ...localSession,
              status: 'ACTIVE',
              lastSyncedAt: this.nextTimestampIso(localSession.lastSyncedAt),
            });
          }

          operation = await this.transitionAndSaveOperation(operation, 'REJECTED', {
            paymentStatus: 'FAILED',
            reconciliation: {
              ...operation.reconciliation,
              safeToRetry: true,
              lastErrorCode: code,
              lastErrorMessage: safeMsg,
            },
          });

          return {
            operation,
            outcome: {
              kind: 'rejected',
              code,
              message: safeMsg,
              ...(providerCode !== undefined ? { providerCode } : {}),
            },
            providerId: provider.id,
            binding,
          };
        }

        // Nunca reenviar `confirm`: persistir UNKNOWN y reconciliar si procede.
        operation = await this.transitionAndSaveOperation(operation, 'UNKNOWN', {
          paymentStatus: 'UNKNOWN',
          reconciliation: {
            ...operation.reconciliation,
            safeToRetry: false,
            requiresManualReview: true,
            lastErrorCode: code,
            lastErrorMessage: safeMsg,
          },
        });

        this.log('warn', 'Confirmation outcome uncertain; persisted UNKNOWN', {
          operationId: operation.id,
          providerId: provider.id,
          cityId: req.cityId,
          errorCode: code,
          environment: this.environment,
        });

        const shouldAutoReconcile =
          req.autoReconcileOnUnknown ?? this.autoReconcileOnUnknown;
        if (shouldAutoReconcile) {
          const reconciled = await this.reconcileLockedOperation(
            operation,
            undefined,
          );
          return this.executionResultFromReconciliation(
            reconciled,
            provider.id,
            binding,
          );
        }

        return {
          operation,
          outcome: { kind: 'unknown' },
          providerId: provider.id,
          binding,
        };
      }

      return await this.handleOutcomeFromStatus({
        operation,
        rawOutcome,
        provider,
        binding,
        localSession,
        autoReconcile:
          req.autoReconcileOnUnknown ?? this.autoReconcileOnUnknown,
      });
    } finally {
      this.releaseLocks(acquiredLockKeys);
    }
  }

  async recoverPendingOperations(
    options?: RecoverOperationsOptions | undefined,
  ): Promise<OperationReconciliationResult[]> {
    assertNotAborted(options?.signal);
    validateBackoffOptions(options);
    const pendingOps = await this.operationStore.listPendingOperations(
      this.environment,
    );
    const chronological = [...pendingOps].sort(
      (a, b) =>
        Date.parse(a.createdAt) - Date.parse(b.createdAt) ||
        Date.parse(a.updatedAt) - Date.parse(b.updatedAt),
    );

    const locks = getStoreLocks(this.operationStore);
    const results: OperationReconciliationResult[] = [];
    for (const op of chronological) {
      assertNotAborted(options?.signal);
      const lockKeys = this.buildLockKeysForOperation(op);
      if (lockKeys.some((key) => locks.has(key))) {
        results.push({
          operation: op,
          resolution: 'skipped_in_flight',
          safeToRetry: false,
        });
        continue;
      }

      const acquired = this.acquireLocksOrThrow(lockKeys);
      try {
        const freshOp = await this.operationStore.getOperation(op.id);
        if (freshOp === null || !isPendingOperationStatus(freshOp.status)) {
          const current = freshOp ?? op;
          results.push({
            operation: current,
            resolution: 'already_terminal',
            safeToRetry: current.reconciliation?.safeToRetry === true,
          });
          continue;
        }
        if (freshOp.reconciliation?.sessionId !== undefined) {
          const sessionKey = `session:${freshOp.environment}:${freshOp.reconciliation.sessionId}`;
          if (!acquired.includes(sessionKey)) {
            if (locks.has(sessionKey)) {
              results.push({
                operation: freshOp,
                resolution: 'skipped_in_flight',
                safeToRetry: false,
              });
              continue;
            }
            this.acquireAdditionalLockOrThrow(sessionKey, acquired);
          }
        }
        const result = await this.reconcileLockedOperation(freshOp, options);
        results.push(result);
      } finally {
        this.releaseLocks(acquired);
      }
    }

    return results;
  }

  async reconcileOperation(
    operationId: string,
    options?: RecoverOperationsOptions | undefined,
  ): Promise<OperationReconciliationResult> {
    assertNonEmptyString(operationId, 'operationId');
    assertNotAborted(options?.signal);
    validateBackoffOptions(options);

    const op = await this.operationStore.getOperation(operationId);
    if (op === null) {
      throw new SdkError(
        'VALIDATION_ERROR',
        `Operation "${operationId}" was not found`,
      );
    }
    if (op.environment !== this.environment) {
      throw new SdkError(
        'CONFLICT',
        `Operation "${operationId}" belongs to environment "${op.environment}", not "${this.environment}"`,
      );
    }
    if (!isPendingOperationStatus(op.status)) {
      return {
        operation: op,
        resolution: 'already_terminal',
        safeToRetry: op.reconciliation?.safeToRetry === true,
      };
    }

    const acquired = this.acquireLocksOrThrow(this.buildLockKeysForOperation(op));
    try {
      const freshOp = await this.operationStore.getOperation(operationId);
      if (freshOp === null) {
        throw new SdkError(
          'VALIDATION_ERROR',
          `Operation "${operationId}" was not found`,
        );
      }
      if (!isPendingOperationStatus(freshOp.status)) {
        return {
          operation: freshOp,
          resolution: 'already_terminal',
          safeToRetry: freshOp.reconciliation?.safeToRetry === true,
        };
      }
      return await this.reconcileLockedOperation(freshOp, options);
    } finally {
      this.releaseLocks(acquired);
    }
  }

  async getActiveSessions(
    req: GetActiveSessionsRequest,
  ): Promise<ParkingSession[]> {
    assertNonEmptyString(req.cityId, 'cityId');
    assertNotAborted(req.signal);
    const vehicle = validateVehicleStrict(req.vehicle);

    const { provider } = this.resolveProvider(req.cityId, 'query', req);
    const ctx = this.createContext(req.cityId, provider.id, req.correlationId, req.signal);
    const descriptor = await this.registry.verifyProviderDescriptor(provider.id, ctx);

    if (
      descriptor.capabilities.TICKET_LOOKUP === undefined ||
      typeof provider.getActiveSessions !== 'function'
    ) {
      throw new SdkError(
        'UNSUPPORTED_CAPABILITY',
        `Provider "${provider.id}" does not support TICKET_LOOKUP`,
      );
    }

    const queryStartedAtMs = this.clock.nowMs();
    const queryStartedIso = new Date(queryStartedAtMs).toISOString();
    const queryStartedEpoch = getMutationEpoch(this.operationStore);
    const liveSessionsRaw = await provider.getActiveSessions(vehicle, ctx);
    const liveSessions = liveSessionsRaw
      .map((raw) => {
        const parsed = parkingSessionSchema.parse(raw);
        if (parsed.environment !== this.environment) {
          throw new SdkError(
            'VALIDATION_ERROR',
            `Provider "${provider.id}" returned session for environment "${parsed.environment}" in "${this.environment}"`,
          );
        }
        return parsed;
      })
      .filter(
        (session) =>
          session.providerId === provider.id &&
          session.cityId === req.cityId &&
          sameVehicle(session.vehicle, vehicle),
      );

    const pendingOps = await this.operationStore.listPendingOperations(
      this.environment,
    );
    const pendingSessionIds = new Set<string>();
    const pendingVehicles = new Set<string>();
    for (const op of pendingOps) {
      if (op.reconciliation?.sessionId !== undefined) {
        pendingSessionIds.add(op.reconciliation.sessionId);
      }
      const opVehicle = intentVehicle(op.intent);
      if (opVehicle !== undefined) {
        pendingVehicles.add(
          `${normalizePlate(opVehicle.plate)}:${opVehicle.country.trim().toUpperCase()}`,
        );
      }
    }

    const targetVehicleKey = `${normalizePlate(vehicle.plate)}:${vehicle.country.trim().toUpperCase()}`;
    const vehicleLockKey = `vehicle:${this.environment}:${targetVehicleKey}`;
    const liveIds = new Set(liveSessions.map((s) => s.id));
    let expectedEpoch = queryStartedEpoch;

    for (const session of liveSessions) {
      const sessionVehicleKey = `${normalizePlate(session.vehicle.plate)}:${session.vehicle.country.trim().toUpperCase()}`;
      const locked = this.isAnyLockHeld([
        `vehicle:${this.environment}:${sessionVehicleKey}`,
        `session:${this.environment}:${session.id}`,
        ...(session.providerTicketRef !== undefined
          ? [`ticket:${this.environment}:${session.cityId}:${session.providerTicketRef}`]
          : []),
      ]);
      if (pendingSessionIds.has(session.id) || locked) {
        continue;
      }
      const existing = await this.operationStore.getSession(session.id);
      if (existing !== null) {
        if (!sessionsShareIdentity(existing, session)) {
          continue;
        }
        const incomingSyncMs = Date.parse(session.lastSyncedAt);
        const existingSyncMs = Date.parse(existing.lastSyncedAt);
        if (incomingSyncMs < existingSyncMs) {
          continue;
        }
        if (
          hasSettlementEvidence(existing.settlement) &&
          session.settlement !== undefined &&
          Date.parse(session.settlement.updatedAt) <
            Date.parse(existing.settlement!.updatedAt)
        ) {
          continue;
        }
        if (
          getMutationEpoch(this.operationStore) !== expectedEpoch &&
          existingSyncMs >= queryStartedAtMs
        ) {
          continue;
        }
        if (
          incomingSyncMs === existingSyncMs &&
          (PAYMENT_STATUS_RANK[session.paymentStatus] <
            PAYMENT_STATUS_RANK[existing.paymentStatus] ||
            settlementDropsExistingEvidence(
              existing.settlement,
              session.settlement,
            ) ||
            (existing.confirmedEndAt !== undefined &&
              (session.confirmedEndAt === undefined ||
                Date.parse(session.confirmedEndAt) <
                  Date.parse(existing.confirmedEndAt))) ||
            (existing.providerTicketRef !== undefined &&
              session.providerTicketRef === undefined) ||
            (existing.providerOperationRef !== undefined &&
              session.providerOperationRef === undefined))
        ) {
          continue;
        }
      }
      const sessionToPersist: ParkingSession =
        existing !== null
          ? mergeLiveSession(existing, session, queryStartedIso)
          : {
              ...session,
              lastSyncedAt: maxIso(session.lastSyncedAt, queryStartedIso),
            };
      try {
        await this.operationStore.saveSession(sessionToPersist, {
          expectedSession: existing,
        });
        bumpMutationEpoch(this.operationStore);
        expectedEpoch += 1;
      } catch (error) {
        if (error instanceof SdkError && error.code === 'CONFLICT') {
          continue;
        }
        throw error;
      }
    }

    if (
      getMutationEpoch(this.operationStore) === expectedEpoch &&
      !pendingVehicles.has(targetVehicleKey) &&
      !this.isAnyLockHeld([vehicleLockKey])
    ) {
      const localSessions = await this.operationStore.listSessions({
        environment: this.environment,
        providerId: provider.id,
        activeOnly: true,
      });
      for (const local of localSessions) {
        if (
          getMutationEpoch(this.operationStore) !== expectedEpoch ||
          this.isAnyLockHeld([vehicleLockKey])
        ) {
          break;
        }
        const localLocks = [
          `session:${this.environment}:${local.id}`,
          ...(local.providerTicketRef !== undefined
            ? [`ticket:${this.environment}:${local.cityId}:${local.providerTicketRef}`]
            : []),
        ];
        if (
          local.cityId === req.cityId &&
          sameVehicle(local.vehicle, vehicle) &&
          local.status === 'ACTIVE' &&
          !liveIds.has(local.id) &&
          !pendingSessionIds.has(local.id) &&
          !this.isAnyLockHeld(localLocks)
        ) {
          const localSyncedMs = Date.parse(local.lastSyncedAt);
          const localStartedMs = Date.parse(local.startedAt);
          const endMs =
            local.confirmedEndAt !== undefined
              ? Date.parse(local.confirmedEndAt)
              : Number.POSITIVE_INFINITY;
          if (
            localSyncedMs >= queryStartedAtMs ||
            localStartedMs >= queryStartedAtMs ||
            endMs > queryStartedAtMs
          ) {
            continue;
          }
          try {
            await this.operationStore.saveSession(
              {
                ...local,
                status: 'EXPIRED',
                endedAt: local.confirmedEndAt!,
                extensionPermitted: false,
                lastSyncedAt: maxIso(
                  queryStartedIso,
                  local.lastSyncedAt,
                ),
              },
              {
                expectedStatus: local.status,
                expectedLastSyncedAt: local.lastSyncedAt,
                expectedConfirmedEndAt: local.confirmedEndAt ?? null,
                expectedProviderOperationRef: local.providerOperationRef ?? null,
                expectedSession: local,
              },
            );
            bumpMutationEpoch(this.operationStore);
            expectedEpoch += 1;
          } catch (error) {
            if (error instanceof SdkError && error.code === 'CONFLICT') {
              continue;
            }
            throw error;
          }
        }
      }
    }

    return liveSessions;
  }

  async getLocalSessions(
    filter?: Omit<SessionListFilter, 'environment'> | undefined,
  ): Promise<ParkingSession[]> {
    return this.operationStore.listSessions({
      ...filter,
      environment: this.environment,
    });
  }

  async getPendingOperations(): Promise<OperationRecord[]> {
    return this.operationStore.listPendingOperations(this.environment);
  }

  async getHistory(req: GetHistoryRequest): Promise<HistoryEntry[]> {
    assertNonEmptyString(req.cityId, 'cityId');
    assertNotAborted(req.signal);
    const vehicle =
      req.vehicle !== undefined ? validateVehicleStrict(req.vehicle) : undefined;
    const historyReq = historyRequestSchema.parse({
      ...(vehicle !== undefined ? { vehicle } : {}),
      ...(req.days !== undefined ? { days: req.days } : {}),
      ...(req.limit !== undefined ? { limit: req.limit } : {}),
    });

    const { provider } = this.resolveProvider(req.cityId, 'query', req);
    const ctx = this.createContext(req.cityId, provider.id, req.correlationId, req.signal);
    const descriptor = await this.registry.verifyProviderDescriptor(provider.id, ctx);

    if (
      descriptor.capabilities.OPERATION_LOOKUP === undefined ||
      typeof provider.getHistory !== 'function'
    ) {
      throw new SdkError(
        'UNSUPPORTED_CAPABILITY',
        `Provider "${provider.id}" does not support history queries`,
      );
    }

    return provider.getHistory(historyReq, ctx);
  }

  async getReceipt(req: GetReceiptRequest): Promise<ParkingReceipt> {
    assertNonEmptyString(req.cityId, 'cityId');
    assertNotAborted(req.signal);
    const receiptReq = receiptRequestSchema.parse({
      ...(req.sessionId !== undefined ? { sessionId: req.sessionId } : {}),
      providerTicketRef: req.providerTicketRef,
    });

    const { provider } = this.resolveProvider(req.cityId, 'query', req);
    const ctx = this.createContext(req.cityId, provider.id, req.correlationId, req.signal);
    const descriptor = await this.registry.verifyProviderDescriptor(provider.id, ctx);

    if (
      descriptor.capabilities.RECEIPT === undefined ||
      typeof provider.getReceipt !== 'function'
    ) {
      throw new SdkError(
        'UNSUPPORTED_CAPABILITY',
        `Provider "${provider.id}" does not support RECEIPT`,
      );
    }

    return provider.getReceipt(receiptReq, ctx);
  }

  async getBalance(req: CityProviderQueryRequest): Promise<Money> {
    assertNonEmptyString(req.cityId, 'cityId');
    assertNotAborted(req.signal);

    const { provider } = this.resolveProvider(req.cityId, 'query', req);
    const ctx = this.createContext(req.cityId, provider.id, req.correlationId, req.signal);
    const descriptor = await this.registry.verifyProviderDescriptor(provider.id, ctx);

    if (
      descriptor.capabilities.BALANCE === undefined ||
      typeof provider.getBalance !== 'function'
    ) {
      throw new SdkError(
        'UNSUPPORTED_CAPABILITY',
        `Provider "${provider.id}" does not support BALANCE`,
      );
    }

    return provider.getBalance(ctx);
  }

  async startRecharge(
    req: StartRechargeRequest,
  ): Promise<StartRechargeResult> {
    assertNonEmptyString(req.cityId, 'cityId');
    assertNotAborted(req.signal);
    const parsedAmount = moneySchema.safeParse(req.amount);
    if (!parsedAmount.success || parsedAmount.data.minorUnits <= 0) {
      throw new SdkError(
        'VALIDATION_ERROR',
        'Recharge amount must be greater than zero',
        parsedAmount.success ? undefined : { cause: parsedAmount.error },
      );
    }
    if (req.idempotencyKey !== undefined) {
      assertNonEmptyString(req.idempotencyKey, 'idempotencyKey');
    }
    if (req.openExternally === true && this.externalNavigator === undefined) {
      throw new SdkError(
        'UNSUPPORTED_CAPABILITY',
        'ExternalNavigator is not configured',
      );
    }

    const { provider } = this.resolveProvider(req.cityId, 'new_session', req);
    const lockKeys = this.acquireLocksOrThrow([
      `recharge:${this.environment}:${provider.id}`,
    ]);

    try {
      const ctx = this.createContext(req.cityId, provider.id, req.correlationId, req.signal);
      const descriptor = await this.registry.verifyProviderDescriptor(provider.id, ctx);

      if (
        descriptor.capabilities.RECHARGE === undefined ||
        typeof provider.startRecharge !== 'function'
      ) {
        throw new SdkError(
          'UNSUPPORTED_CAPABILITY',
          `Provider "${provider.id}" does not support RECHARGE`,
        );
      }

      const rechargeCache = getStoreRechargeCache(this.operationStore);
      const cacheKey =
        req.idempotencyKey !== undefined
          ? `${this.environment}\0${provider.id}\0${req.idempotencyKey}`
          : undefined;
      let action: ExternalAction;

      const cached =
        cacheKey !== undefined ? rechargeCache.get(cacheKey) : undefined;
      if (cached !== undefined) {
        if (
          cached.amount.minorUnits !== parsedAmount.data.minorUnits ||
          cached.amount.currency !== parsedAmount.data.currency
        ) {
          throw new SdkError(
            'CONFLICT',
            `Recharge idempotencyKey "${req.idempotencyKey}" already used with a different amount`,
          );
        }
        action = cached.action;
      } else {
        const mutationCtx: MutationContext = {
          ...ctx,
          operationId: this.idGenerator.nextId('rech'),
          idempotencyKey: req.idempotencyKey ?? this.idGenerator.nextId('idem'),
        };

        action = await provider.startRecharge(parsedAmount.data, mutationCtx);
        assertExternalActionSafe(action);
        if (cacheKey !== undefined) {
          rechargeCache.set(cacheKey, {
            amount: parsedAmount.data,
            action,
          });
        }
      }

      if (req.openExternally === true) {
        await this.externalNavigator!.open(action);
      }
      if (cacheKey !== undefined) {
        rechargeCache.delete(cacheKey);
      }

      this.log('info', 'Started external balance recharge', {
        cityId: req.cityId,
        providerId: provider.id,
        actionKind: action.kind,
        purpose: action.purpose,
        environment: this.environment,
      });

      return { providerId: provider.id, action };
    } finally {
      this.releaseLocks(lockKeys);
    }
  }

  async getProviderVehicles(
    req: CityProviderQueryRequest,
  ): Promise<VehicleRef[]> {
    assertNonEmptyString(req.cityId, 'cityId');
    assertNotAborted(req.signal);

    const { provider } = this.resolveProvider(req.cityId, 'query', req);
    const ctx = this.createContext(req.cityId, provider.id, req.correlationId, req.signal);
    const descriptor = await this.registry.verifyProviderDescriptor(provider.id, ctx);

    if (
      descriptor.capabilities.PROVIDER_VEHICLES === undefined ||
      typeof provider.getProviderVehicles !== 'function'
    ) {
      throw new SdkError(
        'UNSUPPORTED_CAPABILITY',
        `Provider "${provider.id}" does not support PROVIDER_VEHICLES`,
      );
    }

    return provider.getProviderVehicles(ctx);
  }

  async syncProviderVehicles(req: SyncProviderVehiclesRequest): Promise<void> {
    assertNonEmptyString(req.cityId, 'cityId');
    assertNotAborted(req.signal);
    if (!Array.isArray(req.vehicles)) {
      throw new SdkError('VALIDATION_ERROR', 'vehicles must be an array');
    }
    const validatedVehicles = req.vehicles.map((v) => validateVehicleStrict(v));

    const { provider } = this.resolveProvider(req.cityId, 'new_session', req);
    const lockKeys = this.acquireLocksOrThrow([
      `vehicles-sync:${this.environment}:${provider.id}`,
    ]);

    try {
      const ctx = this.createContext(req.cityId, provider.id, req.correlationId, req.signal);
      const descriptor = await this.registry.verifyProviderDescriptor(provider.id, ctx);

      if (
        descriptor.capabilities.PROVIDER_VEHICLES === undefined ||
        typeof provider.syncProviderVehicles !== 'function'
      ) {
        throw new SdkError(
          'UNSUPPORTED_CAPABILITY',
          `Provider "${provider.id}" does not support PROVIDER_VEHICLES sync`,
        );
      }

      const mutationCtx: MutationContext = {
        ...ctx,
        operationId: this.idGenerator.nextId('vsync'),
        idempotencyKey: req.idempotencyKey ?? this.idGenerator.nextId('idem'),
      };

      await provider.syncProviderVehicles(validatedVehicles, mutationCtx);
    } finally {
      this.releaseLocks(lockKeys);
    }
  }

  async getFreeSpaces(req: GetFreeSpacesRequest): Promise<FreeSpace[]> {
    assertNonEmptyString(req.cityId, 'cityId');
    assertNotAborted(req.signal);
    const parsedReq = freeSpacesRequestSchema.safeParse({
      coordinates: req.coordinates,
      ...(req.radiusMinutes !== undefined
        ? { radiusMinutes: req.radiusMinutes }
        : {}),
      ...(req.maxResults !== undefined ? { maxResults: req.maxResults } : {}),
    });
    if (!parsedReq.success) {
      throw new SdkError('VALIDATION_ERROR', 'Invalid freeSpacesRequest', {
        cause: parsedReq.error,
      });
    }

    const { provider } = this.resolveProvider(req.cityId, 'query', req);
    const ctx = this.createContext(req.cityId, provider.id, req.correlationId, req.signal);
    const descriptor = await this.registry.verifyProviderDescriptor(provider.id, ctx);

    if (
      descriptor.capabilities.FREE_SPACES === undefined ||
      typeof provider.getFreeSpaces !== 'function'
    ) {
      throw new SdkError(
        'UNSUPPORTED_CAPABILITY',
        `Provider "${provider.id}" does not support FREE_SPACES`,
      );
    }

    this.log('debug', 'Querying free parking spaces', {
      cityId: req.cityId,
      providerId: provider.id,
      radiusMinutes: parsedReq.data.radiusMinutes,
      maxResults: parsedReq.data.maxResults,
      environment: this.environment,
    });

    return provider.getFreeSpaces(parsedReq.data, ctx);
  }

  async listNotices(req: ListNoticesRequest): Promise<ParkingNotice[]> {
    assertNonEmptyString(req.cityId, 'cityId');
    assertNotAborted(req.signal);
    const vehicle = validateVehicleStrict(req.vehicle);

    const { provider } = this.resolveProvider(req.cityId, 'query', req);
    const ctx = this.createContext(req.cityId, provider.id, req.correlationId, req.signal);
    const descriptor = await this.registry.verifyProviderDescriptor(provider.id, ctx);

    if (
      descriptor.capabilities.LIST_NOTICES === undefined ||
      typeof provider.listNotices !== 'function'
    ) {
      throw new SdkError(
        'UNSUPPORTED_CAPABILITY',
        `Provider "${provider.id}" does not support LIST_NOTICES`,
      );
    }

    return provider.listNotices(vehicle, ctx);
  }

  private getBindings(): readonly ProviderBinding[] {
    return typeof this.bindingsSource === 'function'
      ? this.bindingsSource()
      : this.bindingsSource;
  }

  private createContext(
    cityId: string,
    providerId: string,
    correlationId?: string | undefined,
    signal?: AbortSignal | undefined,
  ): Context {
    return {
      cityId,
      providerId,
      correlationId: correlationId ?? this.idGenerator.nextId('corr'),
      ...(signal !== undefined ? { signal } : {}),
    };
  }

  private nextTimestampIso(floorIso?: IsoDateTime | undefined): IsoDateTime {
    return maxIso(this.clock.nowIso(), floorIso);
  }

  private log(
    level: LogLevel,
    message: string,
    fields?: Readonly<Record<string, unknown>> | undefined,
  ): void {
    const traceFields: Record<string, unknown> = {
      ...(fields ?? {}),
      traceId: this.idGenerator.nextId('trace'),
    };
    delete traceFields.correlationId;
    this.logger.log(level, message, redactSensitiveFields(traceFields));
  }

  private isAnyLockHeld(keys: readonly string[]): boolean {
    const locks = getStoreLocks(this.operationStore);
    return keys.some((key) => locks.has(key));
  }

  private acquireLocksOrThrow(keys: readonly string[]): string[] {
    const locks = getStoreLocks(this.operationStore);
    for (const key of keys) {
      if (locks.has(key)) {
        throw new SdkError(
          'CONFLICT',
          'Concurrent conflicting parking operation already in progress',
        );
      }
    }
    const acquired: string[] = [];
    for (const key of keys) {
      if (!locks.has(key)) {
        locks.add(key);
        acquired.push(key);
      }
    }
    bumpMutationEpoch(this.operationStore);
    return acquired;
  }

  private acquireAdditionalLockOrThrow(
    key: string,
    acquired: string[],
  ): void {
    const locks = getStoreLocks(this.operationStore);
    if (locks.has(key)) {
      throw new SdkError(
        'CONFLICT',
        'Concurrent conflicting parking session operation already in progress',
      );
    }
    locks.add(key);
    acquired.push(key);
    bumpMutationEpoch(this.operationStore);
  }

  private releaseLocks(keys: readonly string[]): void {
    const locks = getStoreLocks(this.operationStore);
    for (const key of keys) {
      locks.delete(key);
    }
  }

  private acquireSessionAndTicketLocks(
    session: ParkingSession,
    cityId: string,
    acquired: string[],
  ): void {
    const extraKeys = [
      `session:${this.environment}:${session.id}`,
      `ticket:${this.environment}:${cityId}:${session.id}`,
      ...(session.providerTicketRef !== undefined
        ? [`ticket:${this.environment}:${cityId}:${session.providerTicketRef}`]
        : []),
    ];
    for (const key of extraKeys) {
      if (!acquired.includes(key)) {
        this.acquireAdditionalLockOrThrow(key, acquired);
      }
    }
  }

  private extraConflictKeysForSession(
    cityId: string,
    session: ParkingSession | undefined,
  ): string[] {
    if (session === undefined) {
      return [];
    }
    return [
      `session:${this.environment}:${session.id}`,
      `ticket:${this.environment}:${cityId}:${session.id}`,
      ...(session.providerTicketRef !== undefined
        ? [`ticket:${this.environment}:${cityId}:${session.providerTicketRef}`]
        : []),
    ];
  }

  private buildLockKeysForOperation(op: OperationRecord): string[] {
    return computeOperationConflictKeys(op);
  }

  private initialReconciliationFields(
    intent: ParkingIntent,
    localSession: ParkingSession | undefined,
    provider: ParkingProvider,
  ): OperationReconciliationContext {
    return {
      ...(intent.kind === 'start'
        ? { zoneRef: intent.zoneRef.trim().toUpperCase() }
        : localSession?.zoneRef !== undefined
          ? { zoneRef: localSession.zoneRef }
          : {}),
      ...(intent.kind === 'start' && intent.tariffRef !== undefined
        ? { tariffRef: intent.tariffRef }
        : {}),
      ...(localSession !== undefined ? { sessionId: localSession.id } : {}),
      ...(localSession?.confirmedEndAt !== undefined
        ? { previousConfirmedEndAt: localSession.confirmedEndAt }
        : {}),
      ...(localSession?.providerOperationRef !== undefined
        ? { previousProviderOperationRef: localSession.providerOperationRef }
        : {}),
      ...(localSession?.startedAt !== undefined
        ? { sessionStartedAt: localSession.startedAt }
        : {}),
      providerMode: provider.mode,
    };
  }

  private async claimOrSaveOperation(
    operation: OperationRecord,
    extraConflictKeys: readonly string[],
  ): Promise<void> {
    bumpMutationEpoch(this.operationStore);
    if (typeof this.operationStore.claimOperation === 'function') {
      await this.operationStore.claimOperation({
        operation,
        conflictKeys: extraConflictKeys,
      });
      return;
    }
    await this.operationStore.saveOperation(operation);
  }

  private resolveProvider(
    cityId: string,
    operation: ResolveOperationKind,
    options?: {
      readonly zoneId?: string | undefined;
      readonly preferredProviderId?: string | undefined;
      readonly preferredBindingId?: string | undefined;
    },
  ): ResolvedProvider {
    const result = this.resolver.resolve({
      cityId,
      zoneId: options?.zoneId,
      environment: this.environment,
      operation,
      bindings: this.getBindings(),
      sdkVersion: this.sdkVersion,
      nowIso: this.clock.nowIso(),
      devProvidersEnabled: this.devProvidersEnabled,
      preferredProviderId: options?.preferredProviderId,
      preferredBindingId: options?.preferredBindingId,
    });

    if (result.kind === 'resolved') {
      return { provider: result.provider, binding: result.binding };
    }
    if (result.kind === 'ambiguous') {
      throw new SdkError(
        'CONFLICT',
        `Multiple providers match city "${cityId}" for "${operation}"`,
      );
    }
    throw mapUnavailableReasonToError(result.reason, cityId, operation);
  }

  private resolveProviderForIntent(
    cityId: string,
    intent: ParkingIntent,
    localSession: ParkingSession | undefined,
    preferredProviderId?: string | undefined,
    preferredBindingId?: string | undefined,
  ): ResolvedProvider {
    if (intent.kind === 'stop' && localSession !== undefined) {
      const sessionResult = this.resolver.resolveForSession({
        session: localSession,
        bindings: this.getBindings(),
        devProvidersEnabled: this.devProvidersEnabled,
      });
      if (sessionResult.kind === 'resolved') {
        if (
          (preferredProviderId !== undefined &&
            sessionResult.provider.id !== preferredProviderId) ||
          (preferredBindingId !== undefined &&
            sessionResult.binding?.id !== preferredBindingId)
        ) {
          throw new SdkError(
            'VALIDATION_ERROR',
            'Resolved session provider or binding does not match requested provenance',
          );
        }
        return {
          provider: sessionResult.provider,
          binding: sessionResult.binding,
        };
      }
      throw mapUnavailableReasonToError(sessionResult.reason, cityId, 'query');
    }

    const operation: ResolveOperationKind =
      intent.kind === 'extend'
        ? 'extend'
        : intent.kind === 'stop'
          ? 'query'
          : 'new_session';

    const zoneId =
      intent.kind === 'start' ? intent.zoneRef : localSession?.zoneRef;

    return this.resolveProvider(cityId, operation, {
      zoneId,
      preferredProviderId: preferredProviderId ?? localSession?.providerId,
      preferredBindingId,
    });
  }

  private async findLocalSessionForTicket(
    cityId: string,
    ticketRef: string,
    vehicle: VehicleRef,
    providerId?: string | undefined,
  ): Promise<ParkingSession | undefined> {
    const sessions = await this.operationStore.listSessions({
      environment: this.environment,
      ...(providerId !== undefined ? { providerId } : {}),
    });
    const candidates = sessions.filter(
      (s) =>
        s.cityId === cityId &&
        (providerId === undefined || s.providerId === providerId) &&
        sameVehicle(s.vehicle, vehicle) &&
        (s.id === ticketRef || s.providerTicketRef === ticketRef),
    );
    if (candidates.length === 0) {
      return undefined;
    }
    return (
      candidates.find((s) => ACTIVE_SESSION_STATUSES.includes(s.status)) ??
      candidates[0]
    );
  }

  private async assertNoPersistedOperationConflict(
    cityId: string,
    intent: ParkingIntent,
    localSession: ParkingSession | undefined,
  ): Promise<void> {
    const pendingOps = await this.operationStore.listPendingOperations(
      this.environment,
    );
    const incomingKeys = new Set([
      ...buildOperationLockKeys(this.environment, cityId, intent),
      ...this.extraConflictKeysForSession(cityId, localSession),
    ]);

    for (const pending of pendingOps) {
      for (const existingKey of computeOperationConflictKeys(pending)) {
        if (incomingKeys.has(existingKey)) {
          throw new SdkError(
            'CONFLICT',
            `Pending operation "${pending.id}" (${pending.status}) conflicts with new operation`,
          );
        }
      }
    }
  }

  private buildNextOperation(
    current: OperationRecord,
    nextStatus: SessionStatus,
    updates: {
      readonly paymentStatus?: PaymentStatus | undefined;
      readonly providerRef?: string | undefined;
      readonly reconciliation?: OperationReconciliationContext | undefined;
      readonly allowSameStatus?: boolean | undefined;
    } = {},
  ): OperationRecord {
    assertValidOperationStatusTransition(
      current.status,
      nextStatus,
      current.id,
      updates.allowSameStatus ? { allowSame: true } : undefined,
    );

    return {
      ...current,
      status: nextStatus,
      paymentStatus: updates.paymentStatus ?? current.paymentStatus,
      revision: (current.revision ?? 0) + 1,
      ...(updates.providerRef !== undefined
        ? { providerRef: updates.providerRef }
        : current.providerRef !== undefined
          ? { providerRef: current.providerRef }
          : {}),
      ...(updates.reconciliation !== undefined
        ? { reconciliation: updates.reconciliation }
        : current.reconciliation !== undefined
          ? { reconciliation: current.reconciliation }
          : {}),
      updatedAt: this.nextTimestampIso(current.updatedAt),
    };
  }

  private async transitionAndSaveOperation(
    current: OperationRecord,
    nextStatus: SessionStatus,
    updates: {
      readonly paymentStatus?: PaymentStatus | undefined;
      readonly providerRef?: string | undefined;
      readonly reconciliation?: OperationReconciliationContext | undefined;
      readonly allowSameStatus?: boolean | undefined;
      readonly preservePendingCommit?: boolean | undefined;
    } = {},
  ): Promise<OperationRecord> {
    bumpMutationEpoch(this.operationStore);
    const sanitizedUpdates =
      updates.reconciliation !== undefined
        ? {
            ...updates,
            reconciliation: updates.preservePendingCommit
              ? updates.reconciliation
              : nextStatus === 'ACTION_REQUIRED'
                ? stripPendingCommit(updates.reconciliation)
                : withoutTransientReconciliationFields(updates.reconciliation),
          }
        : updates;
    const next = this.buildNextOperation(current, nextStatus, sanitizedUpdates);
    await this.operationStore.saveOperation(next, {
      expectedStatus: current.status,
      expectedUpdatedAt: current.updatedAt,
      expectedRevision: current.revision ?? 0,
    });
    return next;
  }

  private async prepareSessionForMutation(
    session: ParkingSession,
  ): Promise<ParkingSession> {
    const parsed = parkingSessionSchema.parse(session);
    if (parsed.environment !== this.environment) {
      throw new SdkError(
        'VALIDATION_ERROR',
        `Session "${parsed.id}" environment "${parsed.environment}" does not match "${this.environment}"`,
      );
    }

    const existing = await this.operationStore.getSession(parsed.id);
    if (existing === null) {
      return parsed;
    }
    if (!sessionsShareIdentity(existing, parsed)) {
      return {
        ...parsed,
        lastSyncedAt: maxIso(parsed.lastSyncedAt, existing.lastSyncedAt),
      };
    }

    const existingRank = PAYMENT_STATUS_RANK[existing.paymentStatus];
    const incomingRank = PAYMENT_STATUS_RANK[parsed.paymentStatus];
    const existingHasSettlementEvidence = hasSettlementEvidence(
      existing.settlement,
    );
    const existingSettMs = existingHasSettlementEvidence
      ? Date.parse(existing.settlement!.updatedAt)
      : Number.NEGATIVE_INFINITY;
    const incomingSettMs =
      parsed.settlement !== undefined
        ? Date.parse(parsed.settlement.updatedAt)
        : Number.NEGATIVE_INFINITY;
    const incomingHasSettlementEvidence = hasSettlementEvidence(
      parsed.settlement,
    );
    const preferExistingSettlement =
      existingRank > incomingRank ||
      (existingHasSettlementEvidence && !incomingHasSettlementEvidence) ||
      (existingRank === incomingRank && existingSettMs > incomingSettMs);

    const mergedPaymentStatus: PaymentStatus =
      incomingRank >= existingRank
        ? parsed.paymentStatus
        : existing.paymentStatus;
    const mergedSettlement = mergeSettlement(
      existing.settlement,
      parsed.settlement,
      preferExistingSettlement,
    );
    const mergedConfirmedEndAt =
      parsed.confirmedEndAt ?? existing.confirmedEndAt;
    const mergedMaxEndAt =
      parsed.maxEndAt !== undefined && existing.maxEndAt !== undefined
        ? maxIso(parsed.maxEndAt, existing.maxEndAt)
        : (parsed.maxEndAt ?? existing.maxEndAt);
    const mergedEndedAt = parsed.endedAt ?? existing.endedAt;
    const mergedExtensionPermitted = TERMINAL_OPERATION_STATUSES.includes(
      parsed.status,
    )
      ? false
      : (parsed.extensionPermitted ?? existing.extensionPermitted);
    const mergedProviderTicketRef =
      parsed.providerTicketRef ?? existing.providerTicketRef;
    const mergedProviderOperationRef =
      existingRank > incomingRank
        ? (existing.providerOperationRef ?? parsed.providerOperationRef)
        : (parsed.providerOperationRef ?? existing.providerOperationRef);
    const mergedZoneLabel = parsed.zoneLabel ?? existing.zoneLabel;
    const mergedTariffRef = parsed.tariffRef ?? existing.tariffRef;
    const mergedRefundable = parsed.refundable ?? existing.refundable;

    return {
      ...parsed,
      paymentStatus: mergedPaymentStatus,
      lastSyncedAt: maxIso(parsed.lastSyncedAt, existing.lastSyncedAt),
      ...(mergedZoneLabel !== undefined ? { zoneLabel: mergedZoneLabel } : {}),
      ...(mergedTariffRef !== undefined ? { tariffRef: mergedTariffRef } : {}),
      ...(mergedConfirmedEndAt !== undefined
        ? { confirmedEndAt: mergedConfirmedEndAt }
        : {}),
      ...(mergedMaxEndAt !== undefined ? { maxEndAt: mergedMaxEndAt } : {}),
      ...(mergedEndedAt !== undefined ? { endedAt: mergedEndedAt } : {}),
      ...(mergedExtensionPermitted !== undefined
        ? { extensionPermitted: mergedExtensionPermitted }
        : {}),
      ...(mergedRefundable !== undefined ? { refundable: mergedRefundable } : {}),
      ...(mergedProviderTicketRef !== undefined
        ? { providerTicketRef: mergedProviderTicketRef }
        : {}),
      ...(mergedProviderOperationRef !== undefined
        ? { providerOperationRef: mergedProviderOperationRef }
        : {}),
      ...(mergedSettlement !== undefined ? { settlement: mergedSettlement } : {}),
    };
  }

  private async saveSessionForMutation(
    session: ParkingSession,
  ): Promise<ParkingSession> {
    bumpMutationEpoch(this.operationStore);
    const monotonic = await this.prepareSessionForMutation(session);
    await this.operationStore.saveSession(monotonic);
    return monotonic;
  }

  private async persistOperationAndSession(
    currentOp: OperationRecord,
    nextStatus: SessionStatus,
    updates: {
      readonly paymentStatus?: PaymentStatus | undefined;
      readonly providerRef?: string | undefined;
      readonly reconciliation?: OperationReconciliationContext | undefined;
      readonly allowSameStatus?: boolean | undefined;
      readonly pendingResolution?:
        | 'reconciled_confirmed'
        | 'reconciled_rejected'
        | 'reconciled_not_executed'
        | 'still_action_required'
        | 'still_unknown'
        | undefined;
    },
    session?: ParkingSession | undefined,
  ): Promise<{
    readonly operation: OperationRecord;
    readonly session?: ParkingSession | undefined;
  }> {
    bumpMutationEpoch(this.operationStore);
    const preparedSession =
      session !== undefined
        ? await this.prepareSessionForMutation(session)
        : undefined;
    const baseReconciliation =
      updates.reconciliation ?? currentOp.reconciliation;
    const cleanedReconciliation =
      nextStatus === 'ACTION_REQUIRED'
        ? stripPendingCommit(baseReconciliation)
        : withoutTransientReconciliationFields(baseReconciliation);
    const nextOp = this.buildNextOperation(currentOp, nextStatus, {
      ...updates,
      ...(cleanedReconciliation !== undefined
        ? { reconciliation: cleanedReconciliation }
        : {}),
    });

    if (typeof this.operationStore.saveOperationAndSession === 'function') {
      await this.operationStore.saveOperationAndSession({
        operation: nextOp,
        ...(preparedSession !== undefined ? { session: preparedSession } : {}),
        expectedOperationStatus: currentOp.status,
        expectedOperationUpdatedAt: currentOp.updatedAt,
        expectedOperationRevision: currentOp.revision ?? 0,
      });
      return {
        operation: nextOp,
        ...(preparedSession !== undefined ? { session: preparedSession } : {}),
      };
    }

    if (preparedSession !== undefined) {
      // Store sin transacción multi-tabla: escribir journal durable completo antes de mutar sesión
      const pendingResolution =
        updates.pendingResolution ??
        (nextOp.status === 'REJECTED'
          ? 'reconciled_rejected'
          : nextOp.status === 'ACTION_REQUIRED'
            ? 'still_action_required'
            : nextOp.status === 'UNKNOWN'
              ? 'still_unknown'
              : 'reconciled_confirmed');
      const journalRevision = (currentOp.revision ?? 0) + 1;
      const journalOp: OperationRecord = {
        ...currentOp,
        ...(nextOp.providerRef !== undefined
          ? { providerRef: nextOp.providerRef }
          : {}),
        revision: journalRevision,
        reconciliation: {
          ...nextOp.reconciliation,
          sessionId: preparedSession.id,
          pendingCommit: {
            status: nextOp.status,
            paymentStatus: nextOp.paymentStatus,
            session: preparedSession,
            safeToRetry: nextOp.reconciliation?.safeToRetry === true,
            requiresManualReview:
              nextOp.reconciliation?.requiresManualReview === true,
            resolution: pendingResolution,
            ...(nextOp.providerRef !== undefined
              ? { providerRef: nextOp.providerRef }
              : {}),
            ...(nextOp.status === 'ACTION_REQUIRED' &&
            nextOp.reconciliation?.pendingAction !== undefined
              ? { pendingAction: nextOp.reconciliation.pendingAction }
              : {}),
          },
        },
        updatedAt: this.nextTimestampIso(currentOp.updatedAt),
      };
      await this.operationStore.saveOperation(journalOp, {
        expectedStatus: currentOp.status,
        expectedUpdatedAt: currentOp.updatedAt,
        expectedRevision: currentOp.revision ?? 0,
      });
      await this.operationStore.saveSession(preparedSession);
      const finalOp: OperationRecord = {
        ...nextOp,
        revision: journalRevision + 1,
        updatedAt: this.nextTimestampIso(journalOp.updatedAt),
      };
      await this.operationStore.saveOperation(finalOp, {
        expectedStatus: journalOp.status,
        expectedUpdatedAt: journalOp.updatedAt,
        expectedRevision: journalRevision,
      });
      return { operation: finalOp, session: preparedSession };
    }

    await this.operationStore.saveOperation(nextOp, {
      expectedStatus: currentOp.status,
      expectedUpdatedAt: currentOp.updatedAt,
      expectedRevision: currentOp.revision ?? 0,
    });
    return { operation: nextOp };
  }

  private async handleOutcomeFromStatus(params: {
    operation: OperationRecord;
    rawOutcome: ParkingOutcome;
    provider: ParkingProvider;
    binding?: ProviderBinding | undefined;
    localSession?: ParkingSession | undefined;
    autoReconcile: boolean;
  }): Promise<OperationExecutionResult> {
    const { provider, binding, autoReconcile, localSession } = params;
    let { operation } = params;
    const outcome = parkingOutcomeSchema.parse(params.rawOutcome);

    switch (outcome.kind) {
      case 'confirmed': {
        let sessionToSave: ParkingSession | undefined;
        if (outcome.session !== undefined) {
          try {
            assertSessionMatchesOperation(
              outcome.session,
              operation,
              provider.id,
              this.environment,
              localSession,
            );
          } catch (error) {
            await this.transitionAndSaveOperation(operation, 'UNKNOWN', {
              allowSameStatus: operation.status === 'UNKNOWN',
              paymentStatus: 'UNKNOWN',
              reconciliation: {
                ...withoutTransientReconciliationFields(operation.reconciliation),
                safeToRetry: false,
                requiresManualReview: true,
                lastErrorCode: 'VALIDATION_ERROR',
                lastErrorMessage: safeErrorMessageForCode('VALIDATION_ERROR'),
              },
            });
            throw error;
          }
          sessionToSave = outcome.session;
        } else if (operation.intent.kind === 'stop' && localSession !== undefined) {
          const nowIso = this.nextTimestampIso(localSession.lastSyncedAt);
          sessionToSave = {
            ...localSession,
            status: 'ENDED',
            endedAt: nowIso,
            paymentStatus:
              outcome.receipt !== undefined ? 'SETTLED' : localSession.paymentStatus,
            extensionPermitted: false,
            ...(outcome.providerRef !== undefined
              ? { providerOperationRef: outcome.providerRef }
              : {}),
            lastSyncedAt: nowIso,
          };
        }

        const nextStatus = confirmedStatusForIntent(operation.intent, sessionToSave);
        const nextPaymentStatus: PaymentStatus =
          sessionToSave?.paymentStatus ??
          (operation.intent.kind === 'cancel-notice' ||
          operation.intent.kind === 'stop'
            ? 'SETTLED'
            : 'BALANCE_DEDUCTED');
        const nextProviderRef =
          outcome.providerRef ?? sessionToSave?.providerOperationRef;

        const saved = await this.persistOperationAndSession(
          operation,
          nextStatus,
          {
            paymentStatus: nextPaymentStatus,
            ...(nextProviderRef !== undefined ? { providerRef: nextProviderRef } : {}),
            reconciliation: {
              ...operation.reconciliation,
              ...(sessionToSave !== undefined
                ? {
                    sessionId: sessionToSave.id,
                    ...(sessionToSave.confirmedEndAt !== undefined
                      ? { previousConfirmedEndAt: sessionToSave.confirmedEndAt }
                      : {}),
                    ...(sessionToSave.providerOperationRef !== undefined
                      ? {
                          previousProviderOperationRef:
                            sessionToSave.providerOperationRef,
                        }
                      : {}),
                  }
                : {}),
              safeToRetry: false,
              requiresManualReview: false,
            },
          },
          sessionToSave,
        );
        operation = saved.operation;

        this.log('info', 'Parking operation confirmed', {
          operationId: operation.id,
          providerId: provider.id,
          cityId: operation.cityId,
          status: operation.status,
          paymentStatus: operation.paymentStatus,
          environment: this.environment,
        });

        return {
          operation,
          outcome: {
            ...outcome,
            ...(saved.session !== undefined ? { session: saved.session } : {}),
          },
          providerId: provider.id,
          binding,
        };
      }

      case 'action_required': {
        assertExternalActionSafe(outcome.action);
        operation = await this.transitionAndSaveOperation(
          operation,
          'ACTION_REQUIRED',
          {
            allowSameStatus: operation.status === 'ACTION_REQUIRED',
            paymentStatus: 'PENDING',
            reconciliation: {
              ...withoutTransientReconciliationFields(operation.reconciliation),
              pendingAction: outcome.action,
              safeToRetry: false,
            },
          },
        );
        return {
          operation,
          outcome,
          providerId: provider.id,
          binding,
        };
      }

      case 'rejected': {
        const safeMsg = safeErrorMessageForCode(outcome.code);
        let restoredSession: ParkingSession | undefined;
        if (
          localSession !== undefined &&
          (localSession.status === 'EXTEND_PENDING' ||
            localSession.status === 'STOP_PENDING')
        ) {
          restoredSession = {
            ...localSession,
            status: 'ACTIVE',
            lastSyncedAt: this.nextTimestampIso(localSession.lastSyncedAt),
          };
        }

        const saved = await this.persistOperationAndSession(
          operation,
          'REJECTED',
          {
            paymentStatus: 'FAILED',
            reconciliation: {
              ...operation.reconciliation,
              safeToRetry: true,
              lastErrorCode: outcome.code,
              lastErrorMessage: safeMsg,
            },
          },
          restoredSession,
        );
        operation = saved.operation;

        this.log('info', 'Parking operation rejected by provider', {
          operationId: operation.id,
          providerId: provider.id,
          cityId: operation.cityId,
          errorCode: outcome.code,
          environment: this.environment,
        });

        return {
          operation,
          outcome,
          providerId: provider.id,
          binding,
        };
      }

      case 'pending':
      case 'unknown': {
        operation = await this.transitionAndSaveOperation(operation, 'UNKNOWN', {
          paymentStatus: 'UNKNOWN',
          ...(outcome.providerRef !== undefined
            ? { providerRef: outcome.providerRef }
            : {}),
          reconciliation: {
            ...operation.reconciliation,
            safeToRetry: false,
            requiresManualReview: true,
          },
        });

        if (autoReconcile) {
          const reconciled = await this.reconcileLockedOperation(
            operation,
            undefined,
          );
          return this.executionResultFromReconciliation(
            reconciled,
            provider.id,
            binding,
          );
        }

        return {
          operation,
          outcome,
          providerId: provider.id,
          binding,
        };
      }
    }
  }

  private executionResultFromReconciliation(
    reconciled: OperationReconciliationResult,
    providerId: string,
    binding: ProviderBinding | undefined,
  ): OperationExecutionResult {
    let outcome: ParkingOutcome;
    switch (reconciled.resolution) {
      case 'reconciled_confirmed':
        outcome = {
          kind: 'confirmed',
          ...(reconciled.session !== undefined
            ? { session: reconciled.session }
            : {}),
          ...(reconciled.operation.providerRef !== undefined
            ? { providerRef: reconciled.operation.providerRef }
            : {}),
        };
        break;
      case 'reconciled_rejected':
      case 'reconciled_not_executed':
      case 'abandoned_before_confirm':
        outcome = {
          kind: 'rejected',
          code:
            reconciled.operation.reconciliation?.lastErrorCode ?? 'PROVIDER_ERROR',
          message:
            reconciled.operation.reconciliation?.lastErrorMessage ??
            'Operation was not executed',
        };
        break;
      case 'still_action_required':
        outcome =
          reconciled.action !== undefined
            ? { kind: 'action_required', action: reconciled.action }
            : {
                kind: 'unknown',
                ...(reconciled.operation.providerRef !== undefined
                  ? { providerRef: reconciled.operation.providerRef }
                  : {}),
              };
        break;
      default:
        outcome = {
          kind: 'unknown',
          ...(reconciled.operation.providerRef !== undefined
            ? { providerRef: reconciled.operation.providerRef }
            : {}),
        };
        break;
    }

    return {
      operation: reconciled.operation,
      outcome,
      providerId,
      binding,
      reconciliation: reconciled,
    };
  }

  private async reconcileLockedOperation(
    initialOp: OperationRecord,
    options: RecoverOperationsOptions | undefined,
  ): Promise<OperationReconciliationResult> {
    try {
      return await this.reconcileLockedOperationBody(initialOp, options);
    } catch (error) {
      if (error instanceof SdkError && error.code === 'CONFLICT') {
        const latest = await this.operationStore.getOperation(initialOp.id);
        if (
          latest === null ||
          latest.status !== initialOp.status ||
          latest.updatedAt !== initialOp.updatedAt ||
          (latest.revision ?? 0) !== (initialOp.revision ?? 0) ||
          initialOp.reconciliation?.pendingCommit !== undefined ||
          latest.reconciliation?.pendingCommit !== undefined ||
          error.message.includes('contended with concurrent writer')
        ) {
          if (latest !== null && !isPendingOperationStatus(latest.status)) {
            return {
              operation: latest,
              resolution: 'already_terminal',
              safeToRetry: latest.reconciliation?.safeToRetry === true,
            };
          }
          return {
            operation: latest ?? initialOp,
            resolution: 'skipped_in_flight',
            safeToRetry: false,
          };
        }
        try {
          return await this.markStillUnknownOrActionRequired(initialOp, error);
        } catch (fallbackError) {
          if (
            fallbackError instanceof SdkError &&
            fallbackError.code === 'CONFLICT'
          ) {
            const refreshed = await this.operationStore.getOperation(initialOp.id);
            if (refreshed !== null && !isPendingOperationStatus(refreshed.status)) {
              return {
                operation: refreshed,
                resolution: 'already_terminal',
                safeToRetry: refreshed.reconciliation?.safeToRetry === true,
              };
            }
            return {
              operation: refreshed ?? initialOp,
              resolution: 'skipped_in_flight',
              safeToRetry: false,
            };
          }
          throw fallbackError;
        }
      }
      throw error;
    }
  }

  private async reconcileLockedOperationBody(
    initialOp: OperationRecord,
    options: RecoverOperationsOptions | undefined,
  ): Promise<OperationReconciliationResult> {
    let op = initialOp;

    const pendingCommit = op.reconciliation?.pendingCommit;
    if (pendingCommit !== undefined) {
      const journaledSession = parkingSessionSchema.parse(pendingCommit.session);
      const opVehicle = intentVehicle(op.intent);
      if (
        journaledSession.environment !== op.environment ||
        journaledSession.providerId !== op.providerId ||
        journaledSession.cityId !== op.cityId ||
        (opVehicle !== undefined && !sameVehicle(journaledSession.vehicle, opVehicle))
      ) {
        return this.markStillUnknownOrActionRequired(
          op,
          new SdkError(
            'VALIDATION_ERROR',
            `Journaled session "${journaledSession.id}" does not match operation "${op.id}" identity`,
          ),
          { forceUnknown: true },
        );
      }

      const MAX_JOURNAL_REPLAY_ATTEMPTS = 5;
      let committedSession: ParkingSession | undefined;
      for (let attempt = 0; attempt < MAX_JOURNAL_REPLAY_ATTEMPTS; attempt += 1) {
        const existingSession = await this.operationStore.getSession(
          journaledSession.id,
        );
        if (
          existingSession !== null &&
          !sessionsShareIdentity(existingSession, journaledSession)
        ) {
          return this.markStillUnknownOrActionRequired(
            op,
            new SdkError(
              'CONFLICT',
              `Stored session "${existingSession.id}" identity does not match journaled operation "${op.id}"`,
            ),
            { forceUnknown: true },
          );
        }
        const targetSession =
          existingSession === null
            ? journaledSession
            : mergeJournaledSession(existingSession, journaledSession);

        if (
          existingSession !== null &&
          sessionsStructurallyEqual(existingSession, targetSession)
        ) {
          committedSession = existingSession;
          break;
        }

        try {
          bumpMutationEpoch(this.operationStore);
          await this.operationStore.saveSession(targetSession, {
            expectedSession: existingSession,
          });
          committedSession = targetSession;
          break;
        } catch (error) {
          if (
            error instanceof SdkError &&
            error.code === 'CONFLICT' &&
            attempt + 1 < MAX_JOURNAL_REPLAY_ATTEMPTS
          ) {
            continue;
          }
          throw error;
        }
      }
      if (committedSession === undefined) {
        throw new SdkError(
          'CONFLICT',
          `Journal replay contended for session "${pendingCommit.session.id}"`,
        );
      }
      const preservedAction =
        pendingCommit.status === 'ACTION_REQUIRED'
          ? (pendingCommit.pendingAction ?? op.reconciliation?.pendingAction)
          : undefined;
      const finalized = await this.transitionAndSaveOperation(
        op,
        pendingCommit.status,
        {
          allowSameStatus: op.status === pendingCommit.status,
          paymentStatus: pendingCommit.paymentStatus,
          ...(pendingCommit.providerRef !== undefined
            ? { providerRef: pendingCommit.providerRef }
            : {}),
          reconciliation: {
            ...withoutTransientReconciliationFields(op.reconciliation),
            sessionId: committedSession.id,
            ...(committedSession.confirmedEndAt !== undefined
              ? { previousConfirmedEndAt: committedSession.confirmedEndAt }
              : {}),
            ...(committedSession.providerOperationRef !== undefined
              ? {
                  previousProviderOperationRef:
                    committedSession.providerOperationRef,
                }
              : {}),
            ...(preservedAction !== undefined
              ? { pendingAction: preservedAction }
              : {}),
            safeToRetry: pendingCommit.safeToRetry,
            requiresManualReview: pendingCommit.requiresManualReview,
          },
        },
      );

      if (pendingCommit.status === 'ACTION_REQUIRED') {
        return {
          operation: finalized,
          resolution: 'still_action_required',
          safeToRetry: false,
          ...(preservedAction !== undefined ? { action: preservedAction } : {}),
          session: committedSession,
        };
      }
      if (pendingCommit.status === 'UNKNOWN') {
        return {
          operation: finalized,
          resolution: 'still_unknown',
          safeToRetry: false,
          session: committedSession,
        };
      }
      if (pendingCommit.status === 'REJECTED') {
        return {
          operation: finalized,
          resolution: pendingCommit.resolution ?? 'reconciled_rejected',
          safeToRetry: pendingCommit.safeToRetry,
          session: committedSession,
        };
      }
      return {
        operation: finalized,
        resolution: 'reconciled_confirmed',
        safeToRetry: false,
        session: committedSession,
      };
    }

    // Solo CREATED y PREPARED (nunca invocaron prepare/confirm) pueden abandonarse sin consultar proveedor.
    // PREPARING se reconcilia contra el proveedor por si prepare tuvo efecto remoto.
    if (op.status === 'CREATED' || op.status === 'PREPARED') {
      op = await this.transitionAndSaveOperation(op, 'REJECTED', {
        paymentStatus: 'NOT_REQUIRED',
        reconciliation: {
          ...withoutTransientReconciliationFields(op.reconciliation),
          safeToRetry: true,
          requiresManualReview: false,
          lastErrorCode: 'OUTCOME_UNKNOWN',
          lastErrorMessage: safeErrorMessageForCode('OUTCOME_UNKNOWN'),
        },
      });
      return {
        operation: op,
        resolution: 'abandoned_before_confirm',
        safeToRetry: true,
      };
    }

    const registeredProvider = this.registry.getParkingProvider(op.providerId);
    const resolvedMode =
      op.reconciliation?.providerMode ??
      registeredProvider?.mode ??
      this.getBindings().find(
        (b) =>
          b.providerId === op.providerId && b.environment === op.environment,
      )?.mode ??
      'direct';

    const resolved = this.resolver.resolveForSession({
      session: {
        cityId: op.cityId,
        providerId: op.providerId,
        mode: resolvedMode,
        environment: op.environment,
      },
      bindings: this.getBindings(),
      devProvidersEnabled: this.devProvidersEnabled,
    });

    if (resolved.kind === 'unavailable') {
      return {
        operation: op,
        resolution: 'provider_unavailable',
        safeToRetry: false,
      };
    }

    const provider = resolved.provider;
    const ctx = this.createContext(
      op.cityId,
      provider.id,
      op.correlationId,
      options?.signal,
    );

    const localSession = await this.findLocalSessionForOperation(op);

    let descriptor: ProviderDescriptor;
    try {
      descriptor = await withBackoffRetry(
        () => this.registry.verifyProviderDescriptor(provider.id, ctx),
        options,
      );
    } catch (error) {
      if (options?.signal?.aborted) {
        throw error;
      }
      return this.markStillUnknownOrActionRequired(op, error);
    }

    if (descriptor.supportsNativeIdempotency) {
      return this.reconcileWithNativeIdempotency(
        op,
        provider,
        ctx,
        localSession,
        options,
      );
    }

    return this.reconcileWithoutNativeIdempotency(
      op,
      provider,
      ctx,
      localSession,
      options,
    );
  }

  private async findLocalSessionForOperation(
    op: OperationRecord,
  ): Promise<ParkingSession | undefined> {
    if (op.reconciliation?.sessionId !== undefined) {
      const byId = await this.operationStore.getSession(
        op.reconciliation.sessionId,
      );
      const opVehicle = intentVehicle(op.intent);
      if (
        byId !== null &&
        byId.environment === op.environment &&
        byId.providerId === op.providerId &&
        byId.cityId === op.cityId &&
        (opVehicle === undefined || sameVehicle(byId.vehicle, opVehicle))
      ) {
        return byId;
      }
    }
    if (op.intent.kind === 'extend' || op.intent.kind === 'stop') {
      return this.findLocalSessionForTicket(
        op.cityId,
        op.intent.ticketRef,
        op.intent.vehicle,
        op.providerId,
      );
    }
    return undefined;
  }

  private async markStillUnknownOrActionRequired(
    op: OperationRecord,
    error: unknown,
    options?: { readonly forceUnknown?: boolean | undefined } | undefined,
  ): Promise<OperationReconciliationResult> {
    const code: SdkErrorCode =
      error instanceof SdkError ? error.code : 'OUTCOME_UNKNOWN';
    const safeMsg = safeErrorMessageForCode(code);

    const preservedPendingCommit = op.reconciliation?.pendingCommit;
    if (op.status === 'ACTION_REQUIRED' && options?.forceUnknown !== true) {
      const updated = await this.transitionAndSaveOperation(
        op,
        'ACTION_REQUIRED',
        {
          allowSameStatus: true,
          preservePendingCommit: preservedPendingCommit !== undefined,
          reconciliation: {
            ...op.reconciliation,
            safeToRetry: false,
            lastErrorCode: code,
            lastErrorMessage: safeMsg,
          },
        },
      );
      return {
        operation: updated,
        resolution: 'still_action_required',
        safeToRetry: false,
        ...(updated.reconciliation?.pendingAction !== undefined
          ? { action: updated.reconciliation.pendingAction }
          : {}),
      };
    }

    const updated = await this.transitionAndSaveOperation(op, 'UNKNOWN', {
      allowSameStatus: op.status === 'UNKNOWN',
      paymentStatus: 'UNKNOWN',
      preservePendingCommit: preservedPendingCommit !== undefined,
      reconciliation: {
        ...withoutTransientReconciliationFields(op.reconciliation),
        ...(preservedPendingCommit !== undefined
          ? { pendingCommit: preservedPendingCommit }
          : {}),
        safeToRetry: false,
        requiresManualReview: true,
        lastErrorCode: code,
        lastErrorMessage: safeMsg,
      },
    });
    return {
      operation: updated,
      resolution: 'still_unknown',
      safeToRetry: false,
    };
  }

  private async persistUnresolvedReconciliation(
    op: OperationRecord,
    extraReconciliation: Partial<OperationReconciliationContext> = {},
    session?: ParkingSession | undefined,
  ): Promise<OperationReconciliationResult> {
    if (op.status === 'ACTION_REQUIRED') {
      const updated = await this.transitionAndSaveOperation(
        op,
        'ACTION_REQUIRED',
        {
          allowSameStatus: true,
          reconciliation: {
            ...op.reconciliation,
            ...extraReconciliation,
            safeToRetry: false,
          },
        },
      );
      return {
        operation: updated,
        resolution: 'still_action_required',
        safeToRetry: false,
        ...(updated.reconciliation?.pendingAction !== undefined
          ? { action: updated.reconciliation.pendingAction }
          : {}),
        ...(session !== undefined ? { session } : {}),
      };
    }

    const updated = await this.transitionAndSaveOperation(op, 'UNKNOWN', {
      allowSameStatus: op.status === 'UNKNOWN',
      paymentStatus: 'UNKNOWN',
      reconciliation: {
        ...withoutTransientReconciliationFields(op.reconciliation),
        ...extraReconciliation,
        safeToRetry: false,
        requiresManualReview: true,
      },
    });
    return {
      operation: updated,
      resolution: 'still_unknown',
      safeToRetry: false,
      ...(session !== undefined ? { session } : {}),
    };
  }

  private async reconcileWithNativeIdempotency(
    op: OperationRecord,
    provider: ParkingProvider,
    ctx: Context,
    localSession: ParkingSession | undefined,
    options: RecoverOperationsOptions | undefined,
  ): Promise<OperationReconciliationResult> {
    if (typeof provider.lookupOperation !== 'function') {
      return this.markStillUnknownOrActionRequired(
        op,
        new SdkError(
          'VALIDATION_ERROR',
          `Provider "${provider.id}" declares supportsNativeIdempotency without lookupOperation`,
        ),
      );
    }

    const vehicle = intentVehicle(op.intent);
    let outcome: ParkingOutcome;
    try {
      const rawOutcome = await withBackoffRetry(
        () =>
          provider.lookupOperation!(
            {
              operationId: op.id,
              ...(op.providerRef !== undefined
                ? { providerRef: op.providerRef }
                : {}),
              ...(vehicle !== undefined ? { vehicle } : {}),
            },
            ctx,
          ),
        options,
      );
      outcome = parkingOutcomeSchema.parse(rawOutcome);
      if (outcome.kind === 'confirmed' && outcome.session !== undefined) {
        assertSessionMatchesOperation(
          outcome.session,
          op,
          provider.id,
          this.environment,
          localSession,
        );
      } else if (outcome.kind === 'action_required') {
        assertExternalActionSafe(outcome.action);
      }
    } catch (error) {
      if (options?.signal?.aborted) {
        throw error;
      }
      return this.markStillUnknownOrActionRequired(op, error);
    }

    switch (outcome.kind) {
      case 'confirmed': {
        let sessionToSave: ParkingSession | undefined;
        if (outcome.session !== undefined) {
          sessionToSave = outcome.session;
        } else if (op.intent.kind === 'stop' && localSession !== undefined) {
          const nowIso = this.nextTimestampIso(localSession.lastSyncedAt);
          sessionToSave = {
            ...localSession,
            status: 'ENDED',
            endedAt: nowIso,
            paymentStatus:
              outcome.receipt !== undefined
                ? 'SETTLED'
                : localSession.paymentStatus,
            extensionPermitted: false,
            ...(outcome.providerRef !== undefined
              ? { providerOperationRef: outcome.providerRef }
              : {}),
            lastSyncedAt: nowIso,
          };
        }

        const nextStatus = confirmedStatusForIntent(op.intent, sessionToSave);
        const nextPaymentStatus: PaymentStatus =
          sessionToSave?.paymentStatus ??
          (op.intent.kind === 'cancel-notice' || op.intent.kind === 'stop'
            ? 'SETTLED'
            : 'BALANCE_DEDUCTED');
        const nextProviderRef =
          outcome.providerRef ?? sessionToSave?.providerOperationRef;

        const saved = await this.persistOperationAndSession(
          op,
          nextStatus,
          {
            paymentStatus: nextPaymentStatus,
            ...(nextProviderRef !== undefined
              ? { providerRef: nextProviderRef }
              : {}),
            reconciliation: {
              ...withoutTransientReconciliationFields(op.reconciliation),
              ...(sessionToSave !== undefined
                ? { sessionId: sessionToSave.id }
                : {}),
              safeToRetry: false,
              requiresManualReview: false,
            },
          },
          sessionToSave,
        );

        return {
          operation: saved.operation,
          resolution: 'reconciled_confirmed',
          safeToRetry: false,
          ...(saved.session !== undefined ? { session: saved.session } : {}),
        };
      }

      case 'rejected': {
        let restoredSession: ParkingSession | undefined;
        if (
          localSession !== undefined &&
          (localSession.status === 'EXTEND_PENDING' ||
            localSession.status === 'STOP_PENDING')
        ) {
          restoredSession = {
            ...localSession,
            status: 'ACTIVE',
            lastSyncedAt: this.nextTimestampIso(localSession.lastSyncedAt),
          };
        }
        const saved = await this.persistOperationAndSession(
          op,
          'REJECTED',
          {
            paymentStatus: 'FAILED',
            reconciliation: {
              ...withoutTransientReconciliationFields(op.reconciliation),
              safeToRetry: true,
              requiresManualReview: false,
              lastErrorCode: outcome.code,
              lastErrorMessage: safeErrorMessageForCode(outcome.code),
            },
          },
          restoredSession,
        );
        return {
          operation: saved.operation,
          resolution: 'reconciled_rejected',
          safeToRetry: true,
        };
      }

      case 'action_required': {
        const updatedOp = await this.transitionAndSaveOperation(
          op,
          'ACTION_REQUIRED',
          {
            allowSameStatus: op.status === 'ACTION_REQUIRED',
            paymentStatus: 'PENDING',
            reconciliation: {
              ...withoutTransientReconciliationFields(op.reconciliation),
              pendingAction: outcome.action,
              safeToRetry: false,
            },
          },
        );
        return {
          operation: updatedOp,
          resolution: 'still_action_required',
          safeToRetry: false,
          action: outcome.action,
        };
      }

      case 'pending':
      case 'unknown': {
        const updatedOp = await this.transitionAndSaveOperation(op, 'UNKNOWN', {
          allowSameStatus: op.status === 'UNKNOWN',
          paymentStatus: 'UNKNOWN',
          ...(outcome.providerRef !== undefined
            ? { providerRef: outcome.providerRef }
            : {}),
          reconciliation: {
            ...withoutTransientReconciliationFields(op.reconciliation),
            safeToRetry: false,
            requiresManualReview: true,
          },
        });
        return {
          operation: updatedOp,
          resolution: 'still_unknown',
          safeToRetry: false,
        };
      }
    }
  }

  private async reconcileWithoutNativeIdempotency(
    op: OperationRecord,
    provider: ParkingProvider,
    ctx: Context,
    localSession: ParkingSession | undefined,
    options: RecoverOperationsOptions | undefined,
  ): Promise<OperationReconciliationResult> {
    const validatedOptions = validateBackoffOptions(options);
    const vehicle = intentVehicle(op.intent);
    const nowIso = this.nextTimestampIso(op.updatedAt);
    const nowMs = Date.parse(nowIso);
    const opWindowStartMs = Date.parse(
      op.reconciliation?.preparedAt ?? op.createdAt,
    );
    const opWindowEndMs = Math.max(
      opWindowStartMs,
      Date.parse(op.reconciliation?.confirmAttemptedAt ?? op.createdAt),
    );
    const windowMs = validatedOptions.reconciliationWindowMs;
    const skewMs = validatedOptions.clockSkewToleranceMs;
    const preparedExpiresAtMs =
      op.reconciliation?.preparedExpiresAt !== undefined
        ? Date.parse(op.reconciliation.preparedExpiresAt)
        : undefined;
    const canProveNonExecution =
      op.status !== 'ACTION_REQUIRED' &&
      preparedExpiresAtMs !== undefined &&
      nowMs >= preparedExpiresAtMs + skewMs;

    const providerSessions = await this.operationStore.listSessions({
      environment: this.environment,
      providerId: provider.id,
    });
    const otherLocalSessions = providerSessions.filter(
      (s) =>
        s.id !== localSession?.id &&
        (op.reconciliation?.sessionId === undefined ||
          s.id !== op.reconciliation.sessionId),
    );

    let activeSessions: ParkingSession[] | undefined;
    if (
      vehicle !== undefined &&
      op.intent.kind !== 'cancel-notice' &&
      typeof provider.getActiveSessions === 'function'
    ) {
      try {
        const rawActive = await withBackoffRetry(
          () => provider.getActiveSessions!(vehicle, ctx),
          options,
        );
        activeSessions = rawActive.map((raw) => {
          const parsed = parkingSessionSchema.parse(raw);
          if (parsed.environment !== this.environment) {
            throw new SdkError(
              'VALIDATION_ERROR',
              `Provider "${provider.id}" returned session for unexpected environment`,
            );
          }
          return parsed;
        });
      } catch (error) {
        if (options?.signal?.aborted) {
          throw error;
        }
        return this.markStillUnknownOrActionRequired(op, error);
      }
    }

    let historyEntries: HistoryEntry[] | undefined;
    if (typeof provider.getHistory === 'function') {
      const elapsedDays = Math.max(
        2,
        Math.ceil(Math.max(0, nowMs - opWindowStartMs) / DAY_MS) + 1,
      );
      try {
        historyEntries = await withBackoffRetry(
          () =>
            provider.getHistory!(
              {
                ...(vehicle !== undefined ? { vehicle } : {}),
                days: elapsedDays,
                limit: 100,
              },
              ctx,
            ),
          options,
        );
      } catch (error) {
        if (options?.signal?.aborted) {
          throw error;
        }
        return this.markStillUnknownOrActionRequired(op, error);
      }
    }

    let notices: ParkingNotice[] | undefined;
    if (
      op.intent.kind === 'cancel-notice' &&
      vehicle !== undefined &&
      typeof provider.listNotices === 'function'
    ) {
      try {
        notices = await withBackoffRetry(
          () => provider.listNotices!(vehicle, ctx),
          options,
        );
      } catch (error) {
        if (options?.signal?.aborted) {
          throw error;
        }
        return this.markStillUnknownOrActionRequired(op, error);
      }
    }

    if (op.intent.kind === 'cancel-notice') {
      return this.reconcileCancelNoticeWithoutIdempotency({
        op,
        intent: op.intent,
        notices,
        historyEntries,
        opWindowStartMs,
        opWindowEndMs,
        windowMs,
        skewMs,
        canProveNonExecution,
      });
    }

    switch (op.intent.kind) {
      case 'start':
        return this.reconcileStartWithoutIdempotency({
          op,
          intent: op.intent,
          localSession,
          activeSessions,
          historyEntries,
          otherLocalSessions,
          opWindowStartMs,
          opWindowEndMs,
          windowMs,
          skewMs,
          nowMs,
          canProveNonExecution,
        });

      case 'extend':
        return this.reconcileExtendWithoutIdempotency({
          op,
          intent: op.intent,
          localSession,
          activeSessions,
          historyEntries,
          opWindowStartMs,
          opWindowEndMs,
          windowMs,
          skewMs,
          nowMs,
          nowIso,
          canProveNonExecution,
        });

      case 'stop':
        return this.reconcileStopWithoutIdempotency({
          op,
          intent: op.intent,
          localSession,
          activeSessions,
          historyEntries,
          opWindowStartMs,
          opWindowEndMs,
          windowMs,
          skewMs,
          nowMs,
          nowIso,
          canProveNonExecution,
        });
    }
  }

  private async reconcileStartWithoutIdempotency(params: {
    op: OperationRecord;
    intent: Extract<ParkingIntent, { kind: 'start' }>;
    localSession: ParkingSession | undefined;
    activeSessions: readonly ParkingSession[] | undefined;
    historyEntries: readonly HistoryEntry[] | undefined;
    otherLocalSessions: readonly ParkingSession[];
    opWindowStartMs: number;
    opWindowEndMs: number;
    windowMs: number;
    skewMs: number;
    nowMs: number;
    canProveNonExecution: boolean;
  }): Promise<OperationReconciliationResult> {
    const {
      op,
      intent,
      localSession,
      activeSessions,
      historyEntries,
      otherLocalSessions,
      opWindowStartMs,
      opWindowEndMs,
      windowMs,
      skewMs,
      nowMs,
      canProveNonExecution,
    } = params;
    const expectedZone =
      normalizeZone(op.reconciliation?.zoneRef) ?? normalizeZone(intent.zoneRef);
    const expectedEndAtMs =
      op.reconciliation?.expectedEndAt !== undefined
        ? Date.parse(op.reconciliation.expectedEndAt)
        : undefined;

    if (activeSessions !== undefined) {
      const vehicleActive = activeSessions.filter(
        (s) =>
          s.environment === op.environment &&
          s.providerId === op.providerId &&
          s.cityId === op.cityId &&
          sameVehicle(s.vehicle, intent.vehicle),
      );

      const matchedActives = vehicleActive.filter((s) => {
        if (expectedZone !== undefined && normalizeZone(s.zoneRef) !== expectedZone) {
          return false;
        }
        if (
          op.reconciliation?.tariffRef !== undefined &&
          s.tariffRef !== undefined &&
          s.tariffRef !== op.reconciliation.tariffRef
        ) {
          return false;
        }
        const startedMs = Date.parse(s.startedAt);
        if (
          startedMs < opWindowStartMs - skewMs ||
          startedMs > opWindowEndMs + windowMs
        ) {
          return false;
        }
        if (expectedEndAtMs !== undefined && s.confirmedEndAt !== undefined) {
          if (Math.abs(Date.parse(s.confirmedEndAt) - expectedEndAtMs) > skewMs) {
            return false;
          }
        }
        const sessionAmount =
          s.settlement?.authorizedAmount ??
          s.settlement?.capturedAmount ??
          s.settlement?.settledAmount;
        if (!amountsMatch(op.reconciliation?.expectedAmount, sessionAmount)) {
          return false;
        }
        return true;
      });

      if (matchedActives.length === 1) {
        const matchedActive = matchedActives[0]!;
        if (UNCONFIRMED_PAYMENT_STATUSES.has(matchedActive.paymentStatus)) {
          return this.persistUnresolvedReconciliation(
            op,
            { sessionId: matchedActive.id, requiresManualReview: true },
            matchedActive,
          );
        }
        const nextStatus = confirmedStatusForIntent(op.intent, matchedActive);
        const saved = await this.persistOperationAndSession(
          op,
          nextStatus,
          {
            paymentStatus: matchedActive.paymentStatus,
            ...(matchedActive.providerOperationRef !== undefined
              ? { providerRef: matchedActive.providerOperationRef }
              : {}),
            reconciliation: {
              ...op.reconciliation,
              sessionId: matchedActive.id,
              safeToRetry: false,
              requiresManualReview: false,
            },
          },
          matchedActive,
        );
        return {
          operation: saved.operation,
          resolution: 'reconciled_confirmed',
          safeToRetry: false,
          ...(saved.session !== undefined ? { session: saved.session } : {}),
        };
      }

      if (vehicleActive.length > 0) {
        const persistedActives: ParkingSession[] = [];
        for (const s of vehicleActive) {
          try {
            const prepared = await this.prepareSessionForMutation(s);
            await this.operationStore.saveSession(prepared);
            bumpMutationEpoch(this.operationStore);
            persistedActives.push(prepared);
          } catch (error) {
            if (!(error instanceof SdkError && error.code === 'CONFLICT')) {
              throw error;
            }
          }
        }
        return this.persistUnresolvedReconciliation(
          op,
          { requiresManualReview: true },
          persistedActives[0] ?? vehicleActive[0],
        );
      }
    }

    if (historyEntries !== undefined) {
      const candidateStarts = historyEntries.filter(
        (entry) =>
          entry.operationType === 'start' &&
          sameVehicle(entry.vehicle, intent.vehicle) &&
          !isEntryFromKnownPriorSession(
            entry,
            otherLocalSessions,
            opWindowStartMs,
            skewMs,
          ),
      );

      const matchedHistories = candidateStarts.filter((entry) => {
        if (
          expectedZone !== undefined &&
          entry.zoneRef !== undefined &&
          normalizeZone(entry.zoneRef) !== expectedZone
        ) {
          return false;
        }
        if (entry.startedAt === undefined) {
          return false;
        }
        const startedMs = Date.parse(entry.startedAt);
        if (
          startedMs < opWindowStartMs - skewMs ||
          startedMs > opWindowEndMs + windowMs
        ) {
          return false;
        }
        if (expectedEndAtMs !== undefined && entry.endedAt !== undefined) {
          if (Math.abs(Date.parse(entry.endedAt) - expectedEndAtMs) > skewMs) {
            return false;
          }
        }
        if (!amountsMatch(op.reconciliation?.expectedAmount, entry.amount)) {
          return false;
        }
        return true;
      });

      if (matchedHistories.length === 1) {
        const matchedHistory = matchedHistories[0]!;
        if (UNCONFIRMED_PAYMENT_STATUSES.has(matchedHistory.paymentStatus)) {
          return this.persistUnresolvedReconciliation(op, {
            requiresManualReview: true,
          });
        }
        const terminalStatus: SessionStatus =
          matchedHistory.endedAt !== undefined &&
          Date.parse(matchedHistory.endedAt) <= nowMs
            ? 'EXPIRED'
            : 'ENDED';
        const updatedOp = await this.transitionAndSaveOperation(op, terminalStatus, {
          paymentStatus: matchedHistory.paymentStatus,
          ...(matchedHistory.providerRef !== undefined
            ? { providerRef: matchedHistory.providerRef }
            : {}),
          reconciliation: {
            ...op.reconciliation,
            safeToRetry: false,
            requiresManualReview: false,
          },
        });
        return {
          operation: updatedOp,
          resolution: 'reconciled_confirmed',
          safeToRetry: false,
        };
      }

      const ambiguousRecentStart =
        matchedHistories.length > 1 ||
        candidateStarts.some((entry) => {
          if (entry.startedAt === undefined) {
            if (
              entry.endedAt !== undefined &&
              Date.parse(entry.endedAt) < opWindowStartMs - skewMs
            ) {
              return false;
            }
            return true;
          }
          const startedMs = Date.parse(entry.startedAt);
          return (
            startedMs >= opWindowStartMs - skewMs &&
            startedMs <= opWindowEndMs + windowMs
          );
        });

      if (ambiguousRecentStart) {
        return this.persistUnresolvedReconciliation(op, {
          requiresManualReview: true,
        });
      }
    }

    // Si existe sesión local creada en la ventana de este start (p. ej. crash entre guardar sesión y operación)
    const ambiguousLocal =
      localSession ??
      otherLocalSessions.find((s) => {
        if (!sameVehicle(s.vehicle, intent.vehicle)) {
          return false;
        }
        if (s.endedAt !== undefined && Date.parse(s.endedAt) <= opWindowStartMs) {
          return false;
        }
        const startedMs = Date.parse(s.startedAt);
        return (
          startedMs >= opWindowStartMs - skewMs &&
          startedMs <= opWindowEndMs + windowMs
        );
      });
    if (ambiguousLocal !== undefined) {
      return this.persistUnresolvedReconciliation(
        op,
        {
          sessionId: ambiguousLocal.id,
          requiresManualReview: true,
        },
        ambiguousLocal,
      );
    }

    if (
      canProveNonExecution &&
      activeSessions !== undefined &&
      historyEntries !== undefined
    ) {
      const updatedOp = await this.transitionAndSaveOperation(op, 'REJECTED', {
        paymentStatus: 'FAILED',
        reconciliation: {
          ...withoutTransientReconciliationFields(op.reconciliation),
          safeToRetry: true,
          requiresManualReview: false,
          lastErrorCode: op.reconciliation?.lastErrorCode ?? 'OUTCOME_UNKNOWN',
          lastErrorMessage: safeErrorMessageForCode('OUTCOME_UNKNOWN'),
        },
      });
      return {
        operation: updatedOp,
        resolution: 'reconciled_not_executed',
        safeToRetry: true,
      };
    }

    return this.persistUnresolvedReconciliation(op, {
      requiresManualReview: true,
    });
  }

  private async reconcileExtendWithoutIdempotency(params: {
    op: OperationRecord;
    intent: Extract<ParkingIntent, { kind: 'extend' }>;
    localSession: ParkingSession | undefined;
    activeSessions: readonly ParkingSession[] | undefined;
    historyEntries: readonly HistoryEntry[] | undefined;
    opWindowStartMs: number;
    opWindowEndMs: number;
    windowMs: number;
    skewMs: number;
    nowMs: number;
    nowIso: IsoDateTime;
    canProveNonExecution: boolean;
  }): Promise<OperationReconciliationResult> {
    const {
      op,
      intent,
      localSession,
      activeSessions,
      historyEntries,
      opWindowStartMs,
      opWindowEndMs,
      windowMs,
      skewMs,
      nowMs,
      nowIso,
      canProveNonExecution,
    } = params;
    const expectedEndAtMs =
      op.reconciliation?.expectedEndAt !== undefined
        ? Date.parse(op.reconciliation.expectedEndAt)
        : undefined;
    const prevEndAtIso =
      op.reconciliation?.previousConfirmedEndAt ?? localSession?.confirmedEndAt;
    const prevEndAtMs =
      prevEndAtIso !== undefined ? Date.parse(prevEndAtIso) : undefined;
    const prevOpRef = op.reconciliation?.previousProviderOperationRef;
    const expectedDurationMs =
      op.reconciliation?.expectedDurationSeconds !== undefined
        ? op.reconciliation.expectedDurationSeconds * 1000
        : undefined;
    const extendToleranceMs =
      expectedDurationMs !== undefined
        ? Math.min(skewMs, Math.max(1000, Math.floor(expectedDurationMs / 4)))
        : Math.min(skewMs, 15_000);

    const rawTargetActives =
      activeSessions?.filter((s) =>
        sessionMatchesTargetTicket(s, op, intent, localSession),
      ) ?? [];
    const conflictingActives = rawTargetActives.filter(
      (s) => !sessionMatchesTargetIdentity(s, op, intent, localSession),
    );
    const matchingActives = rawTargetActives.filter((s) =>
      sessionMatchesTargetIdentity(s, op, intent, localSession),
    );

    if (conflictingActives.length > 0 || matchingActives.length > 1) {
      return this.persistUnresolvedReconciliation(op, {
        requiresManualReview: true,
      });
    }

    const matchingActive = matchingActives[0];

    if (matchingActive !== undefined && expectedEndAtMs !== undefined) {
      const endMs =
        matchingActive.confirmedEndAt !== undefined
          ? Date.parse(matchingActive.confirmedEndAt)
          : undefined;
      const matchesExpectedEnd =
        endMs !== undefined &&
        Math.abs(endMs - expectedEndAtMs) <= extendToleranceMs &&
        (prevEndAtMs === undefined || endMs > prevEndAtMs);

      const prevPaid = op.reconciliation?.previousPaidMinorUnits;
      const expectedInc = op.reconciliation?.expectedAmount?.minorUnits;
      const actualPaid =
        matchingActive.settlement?.capturedAmount?.minorUnits ??
        matchingActive.settlement?.authorizedAmount?.minorUnits;
      const requiresPaidEvidence =
        expectedInc !== undefined && expectedInc > 0;
      const activePaymentStatusConfirmed = requiresPaidEvidence
        ? CONFIRMED_PAID_PAYMENT_STATUSES.has(matchingActive.paymentStatus)
        : !UNCONFIRMED_PAYMENT_STATUSES.has(matchingActive.paymentStatus);
      const activePaymentVerified =
        activePaymentStatusConfirmed &&
        (!requiresPaidEvidence ||
          (prevPaid !== undefined &&
            actualPaid !== undefined &&
            actualPaid - prevPaid === expectedInc));
      const activePaymentContradicted =
        prevPaid !== undefined &&
        actualPaid !== undefined &&
        expectedInc !== undefined &&
        actualPaid - prevPaid !== expectedInc;

      if (matchesExpectedEnd && activePaymentVerified) {
        const saved = await this.persistOperationAndSession(
          op,
          'ACTIVE',
          {
            paymentStatus: matchingActive.paymentStatus,
            ...(matchingActive.providerOperationRef !== undefined
              ? { providerRef: matchingActive.providerOperationRef }
              : {}),
            reconciliation: {
              ...withoutTransientReconciliationFields(op.reconciliation),
              sessionId: matchingActive.id,
              safeToRetry: false,
              requiresManualReview: false,
            },
          },
          matchingActive,
        );
        return {
          operation: saved.operation,
          resolution: 'reconciled_confirmed',
          safeToRetry: false,
          ...(saved.session !== undefined ? { session: saved.session } : {}),
        };
      }

      if (
        endMs !== undefined &&
        prevEndAtMs !== undefined &&
        endMs > prevEndAtMs &&
        activePaymentContradicted
      ) {
        return this.persistUnresolvedReconciliation(op, {
          requiresManualReview: true,
        });
      }
    }

    const candidateExtends =
      historyEntries?.filter(
        (entry) =>
          entry.operationType === 'extend' &&
          sameVehicle(entry.vehicle, intent.vehicle) &&
          (prevOpRef === undefined ||
            entry.providerRef === undefined ||
            entry.providerRef !== prevOpRef) &&
          (op.reconciliation?.zoneRef === undefined ||
            entry.zoneRef === undefined ||
            normalizeZone(entry.zoneRef) ===
              normalizeZone(op.reconciliation.zoneRef)) &&
          (localSession?.startedAt === undefined ||
            entry.startedAt === undefined ||
            sameInstant(entry.startedAt, localSession.startedAt)),
      ) ?? [];

    const windowCandidateExtends = candidateExtends.filter((entry) => {
      if (entry.endedAt === undefined) {
        return true;
      }
      const entryEndMs = Date.parse(entry.endedAt);
      if (prevEndAtMs !== undefined && entryEndMs <= prevEndAtMs) {
        return false;
      }
      if (localSession === undefined && entryEndMs < opWindowStartMs - skewMs) {
        return false;
      }
      return expectedEndAtMs === undefined
        ? entryEndMs >= opWindowStartMs - skewMs &&
            entryEndMs <= opWindowEndMs + windowMs
        : Math.abs(entryEndMs - expectedEndAtMs) <= extendToleranceMs;
    });

    const ambiguousExtendsWithoutEnd = candidateExtends.some(
      (entry) => entry.endedAt === undefined,
    );

    if (historyEntries !== undefined && expectedEndAtMs !== undefined) {
      const matchedExtends = candidateExtends.filter((entry) => {
        if (entry.endedAt === undefined) {
          return false;
        }
        const entryEndMs = Date.parse(entry.endedAt);
        if (Math.abs(entryEndMs - expectedEndAtMs) > extendToleranceMs) {
          return false;
        }
        if (prevEndAtMs !== undefined && entryEndMs <= prevEndAtMs) {
          return false;
        }
        if (localSession === undefined && entryEndMs < opWindowStartMs) {
          return false;
        }
        if (!amountsMatch(op.reconciliation?.expectedAmount, entry.amount)) {
          return false;
        }
        return true;
      });

      if (matchedExtends.length > 1) {
        return this.persistUnresolvedReconciliation(op, {
          requiresManualReview: true,
        });
      }

      if (matchedExtends.length === 1) {
        const matchedExtend = matchedExtends[0]!;
        const requiresPaidEvidence =
          op.reconciliation?.expectedAmount !== undefined &&
          op.reconciliation.expectedAmount.minorUnits > 0;
        const extendPaymentConfirmed = requiresPaidEvidence
          ? CONFIRMED_PAID_PAYMENT_STATUSES.has(matchedExtend.paymentStatus)
          : !UNCONFIRMED_PAYMENT_STATUSES.has(matchedExtend.paymentStatus);
        if (!extendPaymentConfirmed) {
          return this.persistUnresolvedReconciliation(op, {
            requiresManualReview: true,
          });
        }
        let sessionToSave: ParkingSession | undefined;
        if (matchingActive !== undefined) {
          sessionToSave = {
            ...matchingActive,
            confirmedEndAt:
              matchedExtend.endedAt ?? matchingActive.confirmedEndAt,
            ...(matchedExtend.providerRef !== undefined
              ? { providerOperationRef: matchedExtend.providerRef }
              : {}),
            lastSyncedAt: maxIso(nowIso, matchingActive.lastSyncedAt),
          };
        } else if (localSession !== undefined) {
          const newEndIso = matchedExtend.endedAt ?? localSession.confirmedEndAt;
          const ended =
            newEndIso !== undefined && Date.parse(newEndIso) <= nowMs;
          sessionToSave = {
            ...localSession,
            status: ended ? 'EXPIRED' : 'ENDED',
            confirmedEndAt: newEndIso,
            endedAt: newEndIso ?? nowIso,
            extensionPermitted: false,
            ...(matchedExtend.providerRef !== undefined
              ? { providerOperationRef: matchedExtend.providerRef }
              : {}),
            lastSyncedAt: maxIso(nowIso, localSession.lastSyncedAt),
          };
        }

        const nextOpStatus: SessionStatus =
          sessionToSave !== undefined && sessionToSave.status === 'ACTIVE'
            ? 'ACTIVE'
            : matchedExtend.endedAt !== undefined &&
                Date.parse(matchedExtend.endedAt) <= nowMs
              ? 'EXPIRED'
              : 'ENDED';

        const saved = await this.persistOperationAndSession(
          op,
          nextOpStatus,
          {
            paymentStatus: matchedExtend.paymentStatus,
            ...(matchedExtend.providerRef !== undefined
              ? { providerRef: matchedExtend.providerRef }
              : {}),
            reconciliation: {
              ...withoutTransientReconciliationFields(op.reconciliation),
              ...(sessionToSave !== undefined ? { sessionId: sessionToSave.id } : {}),
              safeToRetry: false,
              requiresManualReview: false,
            },
          },
          sessionToSave,
        );
        return {
          operation: saved.operation,
          resolution: 'reconciled_confirmed',
          safeToRetry: false,
          ...(saved.session !== undefined ? { session: saved.session } : {}),
        };
      }
    }

    if (matchingActive !== undefined) {
      const endMs =
        matchingActive.confirmedEndAt !== undefined
          ? Date.parse(matchingActive.confirmedEndAt)
          : undefined;
      if (
        endMs !== undefined &&
        prevEndAtMs !== undefined &&
        endMs > prevEndAtMs
      ) {
        return this.persistUnresolvedReconciliation(op, {
          requiresManualReview: true,
        });
      }
    }

    if (ambiguousExtendsWithoutEnd || windowCandidateExtends.length > 0) {
      return this.persistUnresolvedReconciliation(op, {
        requiresManualReview: true,
      });
    }

    if (
      canProveNonExecution &&
      matchingActive !== undefined &&
      prevEndAtIso !== undefined &&
      matchingActive.confirmedEndAt !== undefined &&
      sameInstant(matchingActive.confirmedEndAt, prevEndAtIso) &&
      historyEntries !== undefined
    ) {
      const saved = await this.persistOperationAndSession(
        op,
        'REJECTED',
        {
          paymentStatus: 'FAILED',
          pendingResolution: 'reconciled_not_executed',
          reconciliation: {
            ...withoutTransientReconciliationFields(op.reconciliation),
            safeToRetry: true,
            requiresManualReview: false,
            lastErrorCode: op.reconciliation?.lastErrorCode ?? 'OUTCOME_UNKNOWN',
            lastErrorMessage: safeErrorMessageForCode('OUTCOME_UNKNOWN'),
          },
        },
        matchingActive,
      );
      return {
        operation: saved.operation,
        resolution: 'reconciled_not_executed',
        safeToRetry: true,
        ...(saved.session !== undefined ? { session: saved.session } : {}),
      };
    }

    if (
      canProveNonExecution &&
      activeSessions !== undefined &&
      matchingActive === undefined &&
      historyEntries !== undefined
    ) {
      let sessionToSave: ParkingSession | undefined;
      if (
        localSession !== undefined &&
        !TERMINAL_OPERATION_STATUSES.includes(localSession.status)
      ) {
        const endIso = localSession.confirmedEndAt ?? nowIso;
        sessionToSave = {
          ...localSession,
          status:
            localSession.confirmedEndAt !== undefined &&
            Date.parse(localSession.confirmedEndAt) <= nowMs
              ? 'EXPIRED'
              : 'ENDED',
          endedAt: endIso,
          extensionPermitted: false,
          lastSyncedAt: maxIso(nowIso, localSession.lastSyncedAt),
        };
      }
      const saved = await this.persistOperationAndSession(
        op,
        'REJECTED',
        {
          paymentStatus: 'FAILED',
          pendingResolution: 'reconciled_not_executed',
          reconciliation: {
            ...withoutTransientReconciliationFields(op.reconciliation),
            safeToRetry: false,
            requiresManualReview: false,
            lastErrorCode: op.reconciliation?.lastErrorCode ?? 'CONFLICT',
            lastErrorMessage: safeErrorMessageForCode('CONFLICT'),
          },
        },
        sessionToSave,
      );
      return {
        operation: saved.operation,
        resolution: 'reconciled_not_executed',
        safeToRetry: false,
        ...(saved.session !== undefined ? { session: saved.session } : {}),
      };
    }

    return this.persistUnresolvedReconciliation(op, {
      requiresManualReview: true,
    });
  }

  private async reconcileStopWithoutIdempotency(params: {
    op: OperationRecord;
    intent: Extract<ParkingIntent, { kind: 'stop' }>;
    localSession: ParkingSession | undefined;
    activeSessions: readonly ParkingSession[] | undefined;
    historyEntries: readonly HistoryEntry[] | undefined;
    opWindowStartMs: number;
    opWindowEndMs: number;
    windowMs: number;
    skewMs: number;
    nowMs: number;
    nowIso: IsoDateTime;
    canProveNonExecution: boolean;
  }): Promise<OperationReconciliationResult> {
    const {
      op,
      intent,
      localSession,
      activeSessions,
      historyEntries,
      opWindowStartMs,
      opWindowEndMs,
      windowMs,
      skewMs,
      nowMs,
      nowIso,
      canProveNonExecution,
    } = params;
    const prevOpRef = op.reconciliation?.previousProviderOperationRef;

    const rawTargetActives =
      activeSessions?.filter((s) =>
        sessionMatchesTargetTicket(s, op, intent, localSession),
      ) ?? [];
    const conflictingActives = rawTargetActives.filter(
      (s) => !sessionMatchesTargetIdentity(s, op, intent, localSession),
    );
    const matchingActives = rawTargetActives.filter((s) =>
      sessionMatchesTargetIdentity(s, op, intent, localSession),
    );

    if (conflictingActives.length > 0 || matchingActives.length > 1) {
      return this.persistUnresolvedReconciliation(op, {
        requiresManualReview: true,
      });
    }

    const matchingActive = matchingActives[0];

    const expectedStart =
      op.reconciliation?.sessionStartedAt ?? localSession?.startedAt;
    const candidateStops =
      historyEntries?.filter((entry) => {
        if (
          entry.operationType !== 'stop' ||
          !sameVehicle(entry.vehicle, intent.vehicle)
        ) {
          return false;
        }
        if (
          prevOpRef !== undefined &&
          entry.providerRef !== undefined &&
          entry.providerRef === prevOpRef
        ) {
          return false;
        }
        if (
          expectedStart !== undefined &&
          entry.startedAt !== undefined &&
          !sameInstant(entry.startedAt, expectedStart)
        ) {
          return false;
        }
        return true;
      }) ?? [];

    const windowCandidateStops = candidateStops.filter((entry) => {
      if (entry.endedAt === undefined) {
        return true;
      }
      const endedMs = Date.parse(entry.endedAt);
      return (
        endedMs >= opWindowStartMs - skewMs &&
        endedMs <= opWindowEndMs + windowMs
      );
    });

    const matchedStops = windowCandidateStops.filter(
      (entry) =>
        entry.endedAt !== undefined &&
        amountsMatch(op.reconciliation?.expectedAmount, entry.amount),
    );

    if (matchingActive !== undefined) {
      if (windowCandidateStops.length > 0) {
        return this.persistUnresolvedReconciliation(op, {
          requiresManualReview: true,
        });
      }
      if (canProveNonExecution && historyEntries !== undefined) {
        const saved = await this.persistOperationAndSession(
          op,
          'REJECTED',
          {
            paymentStatus: 'FAILED',
            pendingResolution: 'reconciled_not_executed',
            reconciliation: {
              ...withoutTransientReconciliationFields(op.reconciliation),
              safeToRetry: true,
              requiresManualReview: false,
              lastErrorCode: op.reconciliation?.lastErrorCode ?? 'OUTCOME_UNKNOWN',
              lastErrorMessage: safeErrorMessageForCode('OUTCOME_UNKNOWN'),
            },
          },
          matchingActive,
        );
        return {
          operation: saved.operation,
          resolution: 'reconciled_not_executed',
          safeToRetry: true,
          ...(saved.session !== undefined ? { session: saved.session } : {}),
        };
      }

      return this.persistUnresolvedReconciliation(op, {
        requiresManualReview: true,
      });
    }

    if (
      matchedStops.length > 1 ||
      (matchedStops.length === 0 && windowCandidateStops.length > 0)
    ) {
      return this.persistUnresolvedReconciliation(op, {
        requiresManualReview: true,
      });
    }

    if (matchedStops.length === 1) {
      const matchedStop = matchedStops[0]!;
      let sessionToSave: ParkingSession | undefined;
      if (localSession !== undefined) {
        const endedAt = matchedStop.endedAt ?? nowIso;
        const paidMinor =
          localSession.settlement?.capturedAmount?.minorUnits ??
          localSession.settlement?.authorizedAmount?.minorUnits;
        const authoritativeRefundMinor =
          matchedStop.paymentStatus === 'REFUNDED' &&
          paidMinor !== undefined &&
          paidMinor > matchedStop.amount.minorUnits
            ? paidMinor - matchedStop.amount.minorUnits
            : undefined;

        sessionToSave = {
          ...localSession,
          status: 'ENDED',
          endedAt,
          paymentStatus: matchedStop.paymentStatus,
          extensionPermitted: false,
          ...(matchedStop.providerRef !== undefined
            ? { providerOperationRef: matchedStop.providerRef }
            : {}),
          settlement: {
            ...localSession.settlement,
            settledAmount: matchedStop.amount,
            ...(authoritativeRefundMinor !== undefined
              ? {
                  refundedAmount: {
                    minorUnits: authoritativeRefundMinor,
                    currency: 'EUR',
                  },
                }
              : {}),
            updatedAt: endedAt,
          },
          lastSyncedAt: maxIso(nowIso, localSession.lastSyncedAt),
        };
      }

      // Si el estado financiero aún es no confirmado (UNKNOWN/PENDING/FAILED), mantenemos la operación pendiente de revisión
      if (UNCONFIRMED_PAYMENT_STATUSES.has(matchedStop.paymentStatus)) {
        const targetStatus: SessionStatus =
          op.status === 'ACTION_REQUIRED' ? 'ACTION_REQUIRED' : 'UNKNOWN';
        const saved = await this.persistOperationAndSession(
          op,
          targetStatus,
          {
            allowSameStatus:
              op.status === 'UNKNOWN' || op.status === 'ACTION_REQUIRED',
            paymentStatus:
              op.status === 'ACTION_REQUIRED'
                ? op.paymentStatus
                : matchedStop.paymentStatus === 'FAILED'
                  ? 'FAILED'
                  : 'UNKNOWN',
            ...(matchedStop.providerRef !== undefined
              ? { providerRef: matchedStop.providerRef }
              : {}),
            reconciliation: {
              ...op.reconciliation,
              ...(sessionToSave !== undefined
                ? { sessionId: sessionToSave.id }
                : {}),
              safeToRetry: false,
              requiresManualReview: true,
            },
          },
          sessionToSave,
        );
        return {
          operation: saved.operation,
          resolution:
            op.status === 'ACTION_REQUIRED'
              ? 'still_action_required'
              : 'still_unknown',
          safeToRetry: false,
          ...(op.status === 'ACTION_REQUIRED' &&
          saved.operation.reconciliation?.pendingAction !== undefined
            ? { action: saved.operation.reconciliation.pendingAction }
            : {}),
          ...(saved.session !== undefined ? { session: saved.session } : {}),
        };
      }

      const saved = await this.persistOperationAndSession(
        op,
        'ENDED',
        {
          paymentStatus: matchedStop.paymentStatus,
          ...(matchedStop.providerRef !== undefined
            ? { providerRef: matchedStop.providerRef }
            : {}),
          reconciliation: {
            ...withoutTransientReconciliationFields(op.reconciliation),
            ...(sessionToSave !== undefined ? { sessionId: sessionToSave.id } : {}),
            safeToRetry: false,
            requiresManualReview: false,
          },
        },
        sessionToSave,
      );
      return {
        operation: saved.operation,
        resolution: 'reconciled_confirmed',
        safeToRetry: false,
        ...(saved.session !== undefined ? { session: saved.session } : {}),
      };
    }

    if (
      canProveNonExecution &&
      activeSessions !== undefined &&
      historyEntries !== undefined &&
      localSession !== undefined &&
      !TERMINAL_OPERATION_STATUSES.includes(localSession.status)
    ) {
      const confirmedEndMs =
        localSession.confirmedEndAt !== undefined
          ? Date.parse(localSession.confirmedEndAt)
          : undefined;

      if (confirmedEndMs !== undefined && confirmedEndMs <= nowMs) {
        const expiredSession: ParkingSession = {
          ...localSession,
          status: 'EXPIRED',
          endedAt: localSession.confirmedEndAt!,
          extensionPermitted: false,
          lastSyncedAt: maxIso(nowIso, localSession.lastSyncedAt),
        };
        const saved = await this.persistOperationAndSession(
          op,
          'REJECTED',
          {
            paymentStatus: 'FAILED',
            pendingResolution: 'reconciled_not_executed',
            reconciliation: {
              ...withoutTransientReconciliationFields(op.reconciliation),
              safeToRetry: false,
              requiresManualReview: false,
              lastErrorCode: op.reconciliation?.lastErrorCode ?? 'CONFLICT',
              lastErrorMessage: safeErrorMessageForCode('CONFLICT'),
            },
          },
          expiredSession,
        );
        return {
          operation: saved.operation,
          resolution: 'reconciled_not_executed',
          safeToRetry: false,
          ...(saved.session !== undefined ? { session: saved.session } : {}),
        };
      }
    }

    return this.persistUnresolvedReconciliation(op, {
      requiresManualReview: true,
    });
  }

  private async reconcileCancelNoticeWithoutIdempotency(params: {
    op: OperationRecord;
    intent: Extract<ParkingIntent, { kind: 'cancel-notice' }>;
    notices: readonly ParkingNotice[] | undefined;
    historyEntries: readonly HistoryEntry[] | undefined;
    opWindowStartMs: number;
    opWindowEndMs: number;
    windowMs: number;
    skewMs: number;
    canProveNonExecution: boolean;
  }): Promise<OperationReconciliationResult> {
    const {
      op,
      intent,
      notices,
      historyEntries,
      opWindowStartMs,
      opWindowEndMs,
      windowMs,
      skewMs,
      canProveNonExecution,
    } = params;

    if (notices !== undefined) {
      const stillPresent = notices.some((n) => n.noticeRef === intent.noticeRef);
      if (stillPresent) {
        if (canProveNonExecution) {
          const updatedOp = await this.transitionAndSaveOperation(op, 'REJECTED', {
            paymentStatus: 'FAILED',
            reconciliation: {
              ...withoutTransientReconciliationFields(op.reconciliation),
              safeToRetry: true,
              requiresManualReview: false,
              lastErrorCode: op.reconciliation?.lastErrorCode ?? 'OUTCOME_UNKNOWN',
              lastErrorMessage: safeErrorMessageForCode('OUTCOME_UNKNOWN'),
            },
          });
          return {
            operation: updatedOp,
            resolution: 'reconciled_not_executed',
            safeToRetry: true,
          };
        }

        return this.persistUnresolvedReconciliation(op, {
          requiresManualReview: true,
        });
      }
    }

    if (historyEntries !== undefined) {
      const candidateCancels = historyEntries.filter(
        (entry) =>
          entry.operationType === 'cancel-notice' &&
          (intent.vehicle === undefined ||
            sameVehicle(entry.vehicle, intent.vehicle)),
      );

      const matchedCancels = candidateCancels.filter((entry) => {
        const moveIso = entry.endedAt ?? entry.startedAt;
        if (moveIso === undefined) {
          return false;
        }
        const moveMs = Date.parse(moveIso);
        if (moveMs < opWindowStartMs - skewMs || moveMs > opWindowEndMs + windowMs) {
          return false;
        }
        if (!amountsMatch(op.reconciliation?.expectedAmount, entry.amount)) {
          return false;
        }
        return true;
      });

      if (matchedCancels.length === 1) {
        const matchedCancel = matchedCancels[0]!;
        const hasNoticeSpecificEvidence =
          (intent.vehicle !== undefined && notices !== undefined) ||
          (op.providerRef !== undefined &&
            matchedCancel.providerRef !== undefined &&
            matchedCancel.providerRef === op.providerRef);

        if (hasNoticeSpecificEvidence) {
          if (UNCONFIRMED_PAYMENT_STATUSES.has(matchedCancel.paymentStatus)) {
            return this.persistUnresolvedReconciliation(op, {
              requiresManualReview: true,
            });
          }
          const updatedOp = await this.transitionAndSaveOperation(op, 'ENDED', {
            paymentStatus: matchedCancel.paymentStatus,
            ...(matchedCancel.providerRef !== undefined
              ? { providerRef: matchedCancel.providerRef }
              : {}),
            reconciliation: {
              ...withoutTransientReconciliationFields(op.reconciliation),
              safeToRetry: false,
              requiresManualReview: false,
            },
          });
          return {
            operation: updatedOp,
            resolution: 'reconciled_confirmed',
            safeToRetry: false,
          };
        }
      }
    }

    return this.persistUnresolvedReconciliation(op, {
      requiresManualReview: true,
    });
  }
}
