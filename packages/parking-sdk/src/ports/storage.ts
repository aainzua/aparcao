import {
  operationRecordSchema,
  type OperationRecord,
} from '../contracts/operations';
import type { RuntimeEnvironment } from '../contracts/primitives';
import {
  parkingSessionSchema,
  type ParkingSession,
  type SessionStatus,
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

export interface OperationStore {
  saveOperation(record: OperationRecord): Promise<void>;
  getOperation(operationId: string): Promise<OperationRecord | null>;
  getOperationByIdempotencyKey(
    environment: RuntimeEnvironment,
    providerId: string,
    idempotencyKey: string,
  ): Promise<OperationRecord | null>;
  listPendingOperations(
    environment?: RuntimeEnvironment | undefined,
  ): Promise<OperationRecord[]>;
  saveSession(session: ParkingSession): Promise<void>;
  getSession(sessionId: string): Promise<ParkingSession | null>;
  listSessions(filter?: SessionListFilter | undefined): Promise<ParkingSession[]>;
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
    TERMINAL_OPERATION_STATUSES.includes(existing.status) &&
    PENDING_OPERATION_STATUSES.includes(incoming.status)
  ) {
    throw new SdkError(
      'CONFLICT',
      `Operation "${incoming.id}" cannot revert from terminal status "${existing.status}" to "${incoming.status}"`,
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

  async saveOperation(record: OperationRecord): Promise<void> {
    const validated = operationRecordSchema.parse(record);
    const compositeKey = this.idempotencyCompositeKey(
      validated.environment,
      validated.providerId,
      validated.idempotencyKey,
    );

    const existingById = this.operations.get(validated.id);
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

  async saveSession(session: ParkingSession): Promise<void> {
    const validated = parkingSessionSchema.parse(session);
    const existing = this.sessions.get(validated.id);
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
