import {
  operationRecordSchema,
  type OperationRecord,
} from '../contracts/operations';
import {
  normalizePlate,
  type IsoDateTime,
  type Money,
  type RuntimeEnvironment,
} from '../contracts/primitives';
import {
  parkingSessionSchema,
  type ParkingSession,
  type SessionStatus,
  type Settlement,
} from '../contracts/session';
import { SdkError } from '../errors';

export interface TokenScope {
  readonly accountId: string;
  readonly providerId: string;
}

export interface SecureTokenStore {
  get(scope: TokenScope, slot: string): Promise<string | null>;
  set(scope: TokenScope, slot: string, value: string): Promise<void>;
  delete(scope: TokenScope, slot: string): Promise<void>;
  clearScope(scope: TokenScope): Promise<void>;
}

export class InMemorySecureTokenStore implements SecureTokenStore {
  private readonly store = new Map<string, Map<string, string>>();

  private scopeKey(scope: TokenScope): string {
    return `${scope.accountId}\0${scope.providerId}`;
  }

  async get(scope: TokenScope, slot: string): Promise<string | null> {
    return this.store.get(this.scopeKey(scope))?.get(slot) ?? null;
  }

  async set(scope: TokenScope, slot: string, value: string): Promise<void> {
    const key = this.scopeKey(scope);
    let slots = this.store.get(key);
    if (!slots) {
      slots = new Map<string, string>();
      this.store.set(key, slots);
    }
    slots.set(slot, value);
  }

  async delete(scope: TokenScope, slot: string): Promise<void> {
    const key = this.scopeKey(scope);
    const slots = this.store.get(key);
    if (!slots) {
      return;
    }
    slots.delete(slot);
    if (slots.size === 0) {
      this.store.delete(key);
    }
  }

  async clearScope(scope: TokenScope): Promise<void> {
    this.store.delete(this.scopeKey(scope));
  }
}

export interface SessionListFilter {
  readonly environment?: RuntimeEnvironment | undefined;
  readonly providerId?: string | undefined;
  readonly activeOnly?: boolean | undefined;
}

export const PENDING_OPERATION_STATUSES: readonly SessionStatus[] = [
  'CREATED',
  'PREPARING',
  'PREPARED',
  'CONFIRM_PENDING',
  'ACTION_REQUIRED',
  'EXTEND_PENDING',
  'STOP_PENDING',
  'UNKNOWN',
] as const;

export const TERMINAL_OPERATION_STATUSES: readonly SessionStatus[] = [
  'ENDED',
  'EXPIRED',
  'REJECTED',
] as const;

export const ACTIVE_SESSION_STATUSES: readonly SessionStatus[] = [
  'ACTIVE',
  'EXTEND_PENDING',
  'STOP_PENDING',
] as const;

export interface OperationClaimRequest {
  readonly operation: OperationRecord;
  readonly conflictKeys?: readonly string[] | undefined;
}

export interface OperationSaveCondition {
  readonly expectedStatus?: SessionStatus | undefined;
  readonly expectedUpdatedAt?: IsoDateTime | undefined;
  readonly expectedRevision?: number | undefined;
}

export interface SessionSaveCondition {
  readonly expectedStatus?: SessionStatus | undefined;
  readonly expectedLastSyncedAt?: IsoDateTime | undefined;
  readonly expectedConfirmedEndAt?: IsoDateTime | null | undefined;
  readonly expectedProviderOperationRef?: string | null | undefined;
  readonly expectedSession?: ParkingSession | null | undefined;
}

export interface AtomicOperationCommit {
  readonly operation: OperationRecord;
  readonly session?: ParkingSession | undefined;
  readonly expectedOperationStatus?: SessionStatus | undefined;
  readonly expectedOperationUpdatedAt?: IsoDateTime | undefined;
  readonly expectedOperationRevision?: number | undefined;
}

export function computeOperationConflictKeys(
  operation: Pick<
    OperationRecord,
    'environment' | 'cityId' | 'intent' | 'reconciliation'
  >,
): string[] {
  const env = operation.environment;
  const intent = operation.intent;
  switch (intent.kind) {
    case 'start': {
      const plate = normalizePlate(intent.vehicle.plate);
      const country = intent.vehicle.country.trim().toUpperCase();
      return [`vehicle:${env}:${plate}:${country}`];
    }
    case 'extend':
    case 'stop': {
      const plate = normalizePlate(intent.vehicle.plate);
      const country = intent.vehicle.country.trim().toUpperCase();
      const keys = [
        `vehicle:${env}:${plate}:${country}`,
        `ticket:${env}:${operation.cityId}:${intent.ticketRef}`,
      ];
      if (operation.reconciliation?.sessionId !== undefined) {
        keys.push(`session:${env}:${operation.reconciliation.sessionId}`);
      }
      return keys;
    }
    case 'cancel-notice':
      return [`notice:${env}:${operation.cityId}:${intent.noticeRef}`];
  }
}

export interface OperationStore {
  readonly lockScope?: object | undefined;
  saveOperation(
    record: OperationRecord,
    condition?: OperationSaveCondition | undefined,
  ): Promise<void>;
  claimOperation?(request: OperationClaimRequest): Promise<void>;
  saveOperationAndSession?(commit: AtomicOperationCommit): Promise<void>;
  getOperation(operationId: string): Promise<OperationRecord | null>;
  getOperationByIdempotencyKey(
    environment: RuntimeEnvironment,
    providerId: string,
    idempotencyKey: string,
  ): Promise<OperationRecord | null>;
  listPendingOperations(
    environment?: RuntimeEnvironment | undefined,
  ): Promise<OperationRecord[]>;
  saveSession(
    session: ParkingSession,
    condition?: SessionSaveCondition | undefined,
  ): Promise<void>;
  getSession(sessionId: string): Promise<ParkingSession | null>;
  listSessions(filter?: SessionListFilter | undefined): Promise<ParkingSession[]>;
}

export function assertOperationConditionMatches(
  existing: OperationRecord | null,
  condition?: OperationSaveCondition | undefined,
): void {
  if (condition === undefined) {
    return;
  }
  if (
    condition.expectedStatus !== undefined &&
    existing?.status !== condition.expectedStatus
  ) {
    throw new SdkError(
      'CONFLICT',
      `Operation status precondition mismatch: expected "${condition.expectedStatus}", got "${existing?.status ?? 'none'}"`,
    );
  }
  if (
    condition.expectedUpdatedAt !== undefined &&
    existing?.updatedAt !== condition.expectedUpdatedAt
  ) {
    throw new SdkError(
      'CONFLICT',
      `Operation timestamp precondition mismatch: expected "${condition.expectedUpdatedAt}", got "${existing?.updatedAt ?? 'none'}"`,
    );
  }
  if (
    condition.expectedRevision !== undefined &&
    (existing === null || (existing.revision ?? 0) !== condition.expectedRevision)
  ) {
    throw new SdkError(
      'CONFLICT',
      `Operation revision precondition mismatch: expected ${condition.expectedRevision}, got ${existing === null ? 'none' : String(existing.revision ?? 0)}`,
    );
  }
}

export function assertSessionConditionMatches(
  existing: ParkingSession | null,
  condition?: SessionSaveCondition | undefined,
): void {
  if (condition === undefined) {
    return;
  }
  if (
    condition.expectedStatus !== undefined &&
    existing?.status !== condition.expectedStatus
  ) {
    throw new SdkError(
      'CONFLICT',
      `Session status precondition mismatch: expected "${condition.expectedStatus}", got "${existing?.status ?? 'none'}"`,
    );
  }
  if (
    condition.expectedLastSyncedAt !== undefined &&
    existing?.lastSyncedAt !== condition.expectedLastSyncedAt
  ) {
    throw new SdkError(
      'CONFLICT',
      `Session timestamp precondition mismatch: expected "${condition.expectedLastSyncedAt}", got "${existing?.lastSyncedAt ?? 'none'}"`,
    );
  }
  if (condition.expectedConfirmedEndAt !== undefined) {
    if (existing === null) {
      throw new SdkError(
        'CONFLICT',
        'Session confirmedEndAt precondition mismatch: session does not exist',
      );
    }
    const actualEndAt = existing.confirmedEndAt ?? null;
    if (actualEndAt !== condition.expectedConfirmedEndAt) {
      throw new SdkError(
        'CONFLICT',
        `Session confirmedEndAt precondition mismatch: expected "${String(condition.expectedConfirmedEndAt)}", got "${String(actualEndAt)}"`,
      );
    }
  }
  if (condition.expectedProviderOperationRef !== undefined) {
    if (existing === null) {
      throw new SdkError(
        'CONFLICT',
        'Session providerOperationRef precondition mismatch: session does not exist',
      );
    }
    const actualOpRef = existing.providerOperationRef ?? null;
    if (actualOpRef !== condition.expectedProviderOperationRef) {
      throw new SdkError(
        'CONFLICT',
        `Session providerOperationRef precondition mismatch: expected "${String(condition.expectedProviderOperationRef)}", got "${String(actualOpRef)}"`,
      );
    }
  }
  if (condition.expectedSession !== undefined) {
    if (condition.expectedSession === null) {
      if (existing !== null) {
        throw new SdkError(
          'CONFLICT',
          `Session precondition mismatch: expected absent session, got "${existing.id}"`,
        );
      }
    } else if (
      existing === null ||
      !sessionsStructurallyEqual(existing, condition.expectedSession)
    ) {
      throw new SdkError(
        'CONFLICT',
        `Session snapshot precondition mismatch for "${condition.expectedSession.id}"`,
      );
    }
  }
}

function sameInstant(a: IsoDateTime, b: IsoDateTime): boolean {
  return Date.parse(a) === Date.parse(b);
}

function sameOptionalInstant(
  a?: IsoDateTime | undefined,
  b?: IsoDateTime | undefined,
): boolean {
  if (a === undefined || b === undefined) {
    return a === b;
  }
  return sameInstant(a, b);
}

function sameMoney(a?: Money | undefined, b?: Money | undefined): boolean {
  if (a === undefined || b === undefined) {
    return a === b;
  }
  return a.minorUnits === b.minorUnits && a.currency === b.currency;
}

function sameSettlement(
  a?: Settlement | undefined,
  b?: Settlement | undefined,
): boolean {
  if (a === undefined || b === undefined) {
    return a === b;
  }
  return (
    sameMoney(a.authorizedAmount, b.authorizedAmount) &&
    sameMoney(a.capturedAmount, b.capturedAmount) &&
    sameMoney(a.settledAmount, b.settledAmount) &&
    sameMoney(a.refundedAmount, b.refundedAmount) &&
    sameMoney(a.releasedHoldAmount, b.releasedHoldAmount) &&
    a.providerPaymentRef === b.providerPaymentRef &&
    sameInstant(a.updatedAt, b.updatedAt)
  );
}

/** Compara estructuralmente todas las propiedades de dos sesiones de aparcamiento. */
export function sessionsStructurallyEqual(
  a: ParkingSession,
  b: ParkingSession,
): boolean {
  return (
    a.id === b.id &&
    a.cityId === b.cityId &&
    a.providerId === b.providerId &&
    a.adapterVersion === b.adapterVersion &&
    a.mode === b.mode &&
    a.environment === b.environment &&
    a.flow === b.flow &&
    a.status === b.status &&
    a.paymentStatus === b.paymentStatus &&
    a.vehicle.plate === b.vehicle.plate &&
    a.vehicle.country === b.vehicle.country &&
    a.vehicle.environmentalBadge === b.vehicle.environmentalBadge &&
    a.zoneRef === b.zoneRef &&
    a.zoneLabel === b.zoneLabel &&
    a.tariffRef === b.tariffRef &&
    sameInstant(a.startedAt, b.startedAt) &&
    sameOptionalInstant(a.confirmedEndAt, b.confirmedEndAt) &&
    sameOptionalInstant(a.maxEndAt, b.maxEndAt) &&
    sameOptionalInstant(a.endedAt, b.endedAt) &&
    a.extensionPermitted === b.extensionPermitted &&
    a.refundable === b.refundable &&
    a.providerTicketRef === b.providerTicketRef &&
    a.providerOperationRef === b.providerOperationRef &&
    sameSettlement(a.settlement, b.settlement) &&
    sameInstant(a.lastSyncedAt, b.lastSyncedAt)
  );
}

export function assertOperationTransitionValid(
  existing: OperationRecord,
  incoming: OperationRecord,
): void {
  if (
    existing.environment !== incoming.environment ||
    existing.providerId !== incoming.providerId ||
    existing.cityId !== incoming.cityId ||
    existing.idempotencyKey !== incoming.idempotencyKey ||
    existing.intentHash !== incoming.intentHash
  ) {
    throw new SdkError(
      'CONFLICT',
      `Operation "${incoming.id}" cannot mutate immutable identity fields`,
    );
  }

  if (Date.parse(incoming.updatedAt) < Date.parse(existing.updatedAt)) {
    throw new SdkError(
      'CONFLICT',
      `Stale operation snapshot rejected for "${incoming.id}"`,
    );
  }

  if (
    existing.revision !== undefined &&
    (incoming.revision === undefined || incoming.revision < existing.revision)
  ) {
    throw new SdkError(
      'CONFLICT',
      `Stale or missing operation revision rejected for "${incoming.id}"`,
    );
  }

  if (
    !PENDING_OPERATION_STATUSES.includes(existing.status) &&
    incoming.status !== existing.status
  ) {
    throw new SdkError(
      'CONFLICT',
      `Operation "${incoming.id}" cannot transition from completed status "${existing.status}" to "${incoming.status}"`,
    );
  }
}

export function assertSessionTransitionValid(
  existing: ParkingSession,
  incoming: ParkingSession,
): void {
  if (
    existing.environment !== incoming.environment ||
    existing.providerId !== incoming.providerId ||
    existing.cityId !== incoming.cityId ||
    existing.mode !== incoming.mode
  ) {
    throw new SdkError(
      'CONFLICT',
      `Session "${incoming.id}" cannot mutate immutable identity fields`,
    );
  }

  if (Date.parse(incoming.lastSyncedAt) < Date.parse(existing.lastSyncedAt)) {
    throw new SdkError(
      'CONFLICT',
      `Stale session snapshot rejected for "${incoming.id}"`,
    );
  }

  if (
    TERMINAL_OPERATION_STATUSES.includes(existing.status) &&
    incoming.status !== existing.status
  ) {
    throw new SdkError(
      'CONFLICT',
      `Session "${incoming.id}" cannot transition from terminal status "${existing.status}" to "${incoming.status}"`,
    );
  }

  if (
    existing.confirmedEndAt !== undefined &&
    incoming.confirmedEndAt !== undefined &&
    Date.parse(incoming.confirmedEndAt) < Date.parse(existing.confirmedEndAt)
  ) {
    throw new SdkError(
      'CONFLICT',
      `Session "${incoming.id}" cannot regress confirmedEndAt`,
    );
  }
}

export class InMemoryOperationStore implements OperationStore {
  private readonly operations = new Map<string, OperationRecord>();
  private readonly idempotencyIndex = new Map<string, string>();
  private readonly sessions = new Map<string, ParkingSession>();

  private idempotencyCompositeKey(
    environment: RuntimeEnvironment,
    providerId: string,
    idempotencyKey: string,
  ): string {
    return `${environment}\0${providerId}\0${idempotencyKey}`;
  }

  async saveOperation(
    record: OperationRecord,
    condition?: OperationSaveCondition | undefined,
  ): Promise<void> {
    const validated = operationRecordSchema.parse(record);
    const compositeKey = this.idempotencyCompositeKey(
      validated.environment,
      validated.providerId,
      validated.idempotencyKey,
    );

    const existingById = this.operations.get(validated.id);
    assertOperationConditionMatches(existingById ?? null, condition);
    if (existingById) {
      assertOperationTransitionValid(existingById, validated);
    }

    const existingIdByKey = this.idempotencyIndex.get(compositeKey);
    if (existingIdByKey !== undefined) {
      const existingByKey = this.operations.get(existingIdByKey);
      if (
        existingByKey &&
        (existingByKey.id !== validated.id ||
          existingByKey.intentHash !== validated.intentHash)
      ) {
        throw new SdkError(
          'CONFLICT',
          `Idempotency key "${validated.idempotencyKey}" already used with a different operation or intentHash`,
        );
      }
    }

    this.operations.set(validated.id, validated);
    this.idempotencyIndex.set(compositeKey, validated.id);
  }

  async claimOperation(request: OperationClaimRequest): Promise<void> {
    const validated = operationRecordSchema.parse(request.operation);
    const compositeKey = this.idempotencyCompositeKey(
      validated.environment,
      validated.providerId,
      validated.idempotencyKey,
    );

    if (this.operations.has(validated.id)) {
      throw new SdkError(
        'CONFLICT',
        `Operation "${validated.id}" already exists`,
      );
    }

    if (this.idempotencyIndex.has(compositeKey)) {
      throw new SdkError(
        'CONFLICT',
        `Idempotency key "${validated.idempotencyKey}" already used for provider "${validated.providerId}"`,
      );
    }

    const incomingKeys = new Set([
      ...computeOperationConflictKeys(validated),
      ...(request.conflictKeys ?? []),
    ]);

    for (const op of this.operations.values()) {
      if (
        op.environment !== validated.environment ||
        !PENDING_OPERATION_STATUSES.includes(op.status)
      ) {
        continue;
      }
      for (const existingKey of computeOperationConflictKeys(op)) {
        if (incomingKeys.has(existingKey)) {
          throw new SdkError(
            'CONFLICT',
            `Pending operation "${op.id}" (${op.status}) conflicts with new operation`,
          );
        }
      }
    }

    this.operations.set(validated.id, validated);
    this.idempotencyIndex.set(compositeKey, validated.id);
  }

  async saveOperationAndSession(commit: AtomicOperationCommit): Promise<void> {
    const validatedOp = operationRecordSchema.parse(commit.operation);
    const compositeKey = this.idempotencyCompositeKey(
      validatedOp.environment,
      validatedOp.providerId,
      validatedOp.idempotencyKey,
    );

    const existingById = this.operations.get(validatedOp.id);
    if (
      commit.expectedOperationStatus !== undefined ||
      commit.expectedOperationUpdatedAt !== undefined ||
      commit.expectedOperationRevision !== undefined
    ) {
      assertOperationConditionMatches(existingById ?? null, {
        expectedStatus: commit.expectedOperationStatus,
        expectedUpdatedAt: commit.expectedOperationUpdatedAt,
        expectedRevision: commit.expectedOperationRevision,
      });
    }
    if (existingById) {
      assertOperationTransitionValid(existingById, validatedOp);
    }

    const existingIdByKey = this.idempotencyIndex.get(compositeKey);
    if (existingIdByKey !== undefined) {
      const existingByKey = this.operations.get(existingIdByKey);
      if (
        existingByKey &&
        (existingByKey.id !== validatedOp.id ||
          existingByKey.intentHash !== validatedOp.intentHash)
      ) {
        throw new SdkError(
          'CONFLICT',
          `Idempotency key "${validatedOp.idempotencyKey}" already used with a different operation or intentHash`,
        );
      }
    }

    let validatedSession: ParkingSession | undefined;
    if (commit.session !== undefined) {
      validatedSession = parkingSessionSchema.parse(commit.session);
      const existingSession = this.sessions.get(validatedSession.id);
      if (existingSession) {
        assertSessionTransitionValid(existingSession, validatedSession);
      }
    }

    this.operations.set(validatedOp.id, validatedOp);
    this.idempotencyIndex.set(compositeKey, validatedOp.id);
    if (validatedSession !== undefined) {
      this.sessions.set(validatedSession.id, validatedSession);
    }
  }

  async getOperation(operationId: string): Promise<OperationRecord | null> {
    const found = this.operations.get(operationId);
    return found ? operationRecordSchema.parse(found) : null;
  }

  async getOperationByIdempotencyKey(
    environment: RuntimeEnvironment,
    providerId: string,
    idempotencyKey: string,
  ): Promise<OperationRecord | null> {
    const existingId = this.idempotencyIndex.get(
      this.idempotencyCompositeKey(environment, providerId, idempotencyKey),
    );
    if (existingId === undefined) {
      return null;
    }
    return this.getOperation(existingId);
  }

  async listPendingOperations(
    environment?: RuntimeEnvironment | undefined,
  ): Promise<OperationRecord[]> {
    const results: OperationRecord[] = [];
    for (const op of this.operations.values()) {
      if (environment !== undefined && op.environment !== environment) {
        continue;
      }
      if (PENDING_OPERATION_STATUSES.includes(op.status)) {
        results.push(operationRecordSchema.parse(op));
      }
    }
    results.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    return results;
  }

  async saveSession(
    session: ParkingSession,
    condition?: SessionSaveCondition | undefined,
  ): Promise<void> {
    const validated = parkingSessionSchema.parse(session);
    const existing = this.sessions.get(validated.id);
    assertSessionConditionMatches(existing ?? null, condition);
    if (existing) {
      assertSessionTransitionValid(existing, validated);
    }
    this.sessions.set(validated.id, validated);
  }

  async getSession(sessionId: string): Promise<ParkingSession | null> {
    const found = this.sessions.get(sessionId);
    return found ? parkingSessionSchema.parse(found) : null;
  }

  async listSessions(filter?: SessionListFilter | undefined): Promise<ParkingSession[]> {
    const results: ParkingSession[] = [];
    for (const session of this.sessions.values()) {
      if (filter?.environment !== undefined && session.environment !== filter.environment) {
        continue;
      }
      if (filter?.providerId !== undefined && session.providerId !== filter.providerId) {
        continue;
      }
      if (filter?.activeOnly === true && !ACTIVE_SESSION_STATUSES.includes(session.status)) {
        continue;
      }
      results.push(parkingSessionSchema.parse(session));
    }
    results.sort((a, b) => Date.parse(b.lastSyncedAt) - Date.parse(a.lastSyncedAt));
    return results;
  }
}
