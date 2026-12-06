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
  'EXTEND_PENDING',
  'STOP_PENDING',
  'UNKNOWN',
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

export class InMemoryOperationStore implements OperationStore {
  private readonly operations = new Map<string, OperationRecord>();
  private readonly idempotencyIndex = new Map<string, string>();
  private readonly sessions = new Map<string, ParkingSession>();

  private idempotencyCompositeKey(providerId: string, idempotencyKey: string): string {
    return `${providerId}\0${idempotencyKey}`;
  }

  async saveOperation(record: OperationRecord): Promise<void> {
    const validated = operationRecordSchema.parse(record);
    const compositeKey = this.idempotencyCompositeKey(
      validated.providerId,
      validated.idempotencyKey,
    );
    const existingId = this.idempotencyIndex.get(compositeKey);
    if (existingId !== undefined) {
      const existing = this.operations.get(existingId);
      if (
        existing &&
        (existing.id !== validated.id || existing.intentHash !== validated.intentHash)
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
    providerId: string,
    idempotencyKey: string,
  ): Promise<OperationRecord | null> {
    const existingId = this.idempotencyIndex.get(
      this.idempotencyCompositeKey(providerId, idempotencyKey),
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
    results.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return results;
  }

  async saveSession(session: ParkingSession): Promise<void> {
    const validated = parkingSessionSchema.parse(session);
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
    results.sort((a, b) => b.lastSyncedAt.localeCompare(a.lastSyncedAt));
    return results;
  }
}
