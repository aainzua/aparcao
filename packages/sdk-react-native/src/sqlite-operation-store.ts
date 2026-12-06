import {
  ACTIVE_SESSION_STATUSES,
  PENDING_OPERATION_STATUSES,
  SdkError,
  assertOperationTransitionValid,
  assertSessionTransitionValid,
  operationRecordSchema,
  parkingSessionSchema,
  type OperationRecord,
  type OperationStore,
  type ParkingSession,
  type RuntimeEnvironment,
  type SessionListFilter,
} from '@aparcao/parking-sdk';
import type { SQLiteDatabase } from 'expo-sqlite';

export type SqliteParam = string | number | null;

export interface SqliteExecutor {
  execAsync(source: string): Promise<void>;
  runAsync(source: string, params: SqliteParam[]): Promise<unknown>;
  getFirstAsync<T>(source: string, params: SqliteParam[]): Promise<T | null>;
  getAllAsync<T>(source: string, params: SqliteParam[]): Promise<T[]>;
}

export interface SqliteDriver extends SqliteExecutor {
  withTransactionAsync(task: () => Promise<void>): Promise<void>;
  withExclusiveTransactionAsync?(
    task: (txn: SqliteExecutor) => Promise<void>,
  ): Promise<void>;
}

// Verificación en compile-time de compatibilidad estructural con expo-sqlite
export type AssertExpoSqliteDriverCompatible =
  SQLiteDatabase extends SqliteDriver ? true : never;

export interface SqliteMigration {
  readonly version: number;
  readonly sql: string;
}

export const SCHEMA_MIGRATIONS: readonly SqliteMigration[] = Object.freeze([
  Object.freeze({
    version: 1,
    sql: `
      CREATE TABLE IF NOT EXISTS operations (
        id TEXT PRIMARY KEY,
        provider_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        intent_hash TEXT NOT NULL,
        environment TEXT NOT NULL,
        status TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        payload_json TEXT NOT NULL,
        UNIQUE(environment, provider_id, idempotency_key)
      );
      CREATE INDEX IF NOT EXISTS idx_operations_env_status
        ON operations(environment, status, updated_at_ms DESC);

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        provider_id TEXT NOT NULL,
        environment TEXT NOT NULL,
        status TEXT NOT NULL,
        last_synced_at TEXT NOT NULL,
        last_synced_at_ms INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_env_status
        ON sessions(environment, status, last_synced_at_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_sessions_provider_sync
        ON sessions(provider_id, last_synced_at_ms DESC);
    `,
  }),
]);

interface PayloadRow {
  payload_json: string;
}

interface MigrationVersionRow {
  version: number;
}

const driverWriteQueues = new WeakMap<SqliteDriver, Promise<unknown>>();

export class ExpoSqliteOperationStore implements OperationStore {
  constructor(private readonly db: SqliteDriver) {}

  async initialize(): Promise<void> {
    await this.runInTransaction(async (tx) => {
      await tx.execAsync(
        'CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);',
      );

      const appliedRows = await tx.getAllAsync<MigrationVersionRow>(
        'SELECT version FROM schema_migrations ORDER BY version ASC',
        [],
      );
      const applied = new Set(appliedRows.map((row) => row.version));

      for (const migration of SCHEMA_MIGRATIONS) {
        if (applied.has(migration.version)) {
          continue;
        }
        await tx.execAsync(migration.sql);
        await tx.runAsync(
          'INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)',
          [migration.version, new Date().toISOString()],
        );
      }
    });
  }

  async saveOperation(record: OperationRecord): Promise<void> {
    const validated = operationRecordSchema.parse(record);
    const updatedAtMs = Date.parse(validated.updatedAt);

    await this.runInTransaction(async (tx) => {
      const existingByIdRow = await tx.getFirstAsync<PayloadRow>(
        'SELECT payload_json FROM operations WHERE id = ?',
        [validated.id],
      );
      if (existingByIdRow !== null) {
        const existingById = operationRecordSchema.parse(
          JSON.parse(existingByIdRow.payload_json),
        );
        assertOperationTransitionValid(existingById, validated);
      }

      const existingByKeyRow = await tx.getFirstAsync<PayloadRow>(
        'SELECT payload_json FROM operations WHERE environment = ? AND provider_id = ? AND idempotency_key = ?',
        [validated.environment, validated.providerId, validated.idempotencyKey],
      );
      if (existingByKeyRow !== null) {
        const existingByKey = operationRecordSchema.parse(
          JSON.parse(existingByKeyRow.payload_json),
        );
        if (
          existingByKey.id !== validated.id ||
          existingByKey.intentHash !== validated.intentHash
        ) {
          throw new SdkError(
            'CONFLICT',
            `Idempotency key "${validated.idempotencyKey}" already used with a different operation or intentHash`,
          );
        }
      }

      await tx.runAsync(
        `INSERT INTO operations (
          id, provider_id, idempotency_key, intent_hash, environment, status, updated_at, updated_at_ms, payload_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          status = excluded.status,
          updated_at = excluded.updated_at,
          updated_at_ms = excluded.updated_at_ms,
          payload_json = excluded.payload_json`,
        [
          validated.id,
          validated.providerId,
          validated.idempotencyKey,
          validated.intentHash,
          validated.environment,
          validated.status,
          validated.updatedAt,
          updatedAtMs,
          JSON.stringify(validated),
        ],
      );
    });
  }

  async getOperation(operationId: string): Promise<OperationRecord | null> {
    const row = await this.db.getFirstAsync<PayloadRow>(
      'SELECT payload_json FROM operations WHERE id = ?',
      [operationId],
    );
    if (row === null) {
      return null;
    }
    return operationRecordSchema.parse(JSON.parse(row.payload_json));
  }

  async getOperationByIdempotencyKey(
    environment: RuntimeEnvironment,
    providerId: string,
    idempotencyKey: string,
  ): Promise<OperationRecord | null> {
    const row = await this.db.getFirstAsync<PayloadRow>(
      'SELECT payload_json FROM operations WHERE environment = ? AND provider_id = ? AND idempotency_key = ?',
      [environment, providerId, idempotencyKey],
    );
    if (row === null) {
      return null;
    }
    return operationRecordSchema.parse(JSON.parse(row.payload_json));
  }

  async listPendingOperations(
    environment?: RuntimeEnvironment,
  ): Promise<OperationRecord[]> {
    const placeholders = PENDING_OPERATION_STATUSES.map(() => '?').join(', ');
    const params: SqliteParam[] = [...PENDING_OPERATION_STATUSES];
    let sql = `SELECT payload_json FROM operations WHERE status IN (${placeholders})`;

    if (environment !== undefined) {
      sql += ' AND environment = ?';
      params.push(environment);
    }

    sql += ' ORDER BY updated_at_ms DESC';

    const rows = await this.db.getAllAsync<PayloadRow>(sql, params);
    return rows.map((row) => operationRecordSchema.parse(JSON.parse(row.payload_json)));
  }

  async saveSession(session: ParkingSession): Promise<void> {
    const validated = parkingSessionSchema.parse(session);
    const lastSyncedAtMs = Date.parse(validated.lastSyncedAt);

    await this.runInTransaction(async (tx) => {
      const existingRow = await tx.getFirstAsync<PayloadRow>(
        'SELECT payload_json FROM sessions WHERE id = ?',
        [validated.id],
      );
      if (existingRow !== null) {
        const existing = parkingSessionSchema.parse(
          JSON.parse(existingRow.payload_json),
        );
        assertSessionTransitionValid(existing, validated);
      }

      await tx.runAsync(
        `INSERT INTO sessions (
          id, provider_id, environment, status, last_synced_at, last_synced_at_ms, payload_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          status = excluded.status,
          last_synced_at = excluded.last_synced_at,
          last_synced_at_ms = excluded.last_synced_at_ms,
          payload_json = excluded.payload_json`,
        [
          validated.id,
          validated.providerId,
          validated.environment,
          validated.status,
          validated.lastSyncedAt,
          lastSyncedAtMs,
          JSON.stringify(validated),
        ],
      );
    });
  }

  async getSession(sessionId: string): Promise<ParkingSession | null> {
    const row = await this.db.getFirstAsync<PayloadRow>(
      'SELECT payload_json FROM sessions WHERE id = ?',
      [sessionId],
    );
    if (row === null) {
      return null;
    }
    return parkingSessionSchema.parse(JSON.parse(row.payload_json));
  }

  async listSessions(filter?: SessionListFilter): Promise<ParkingSession[]> {
    const clauses: string[] = [];
    const params: SqliteParam[] = [];

    if (filter?.environment !== undefined) {
      clauses.push('environment = ?');
      params.push(filter.environment);
    }
    if (filter?.providerId !== undefined) {
      clauses.push('provider_id = ?');
      params.push(filter.providerId);
    }
    if (filter?.activeOnly === true) {
      const placeholders = ACTIVE_SESSION_STATUSES.map(() => '?').join(', ');
      clauses.push(`status IN (${placeholders})`);
      params.push(...ACTIVE_SESSION_STATUSES);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const sql = `SELECT payload_json FROM sessions ${where} ORDER BY last_synced_at_ms DESC`;

    const rows = await this.db.getAllAsync<PayloadRow>(sql, params);
    return rows.map((row) => parkingSessionSchema.parse(JSON.parse(row.payload_json)));
  }

  private runInTransaction(
    task: (tx: SqliteExecutor) => Promise<void>,
  ): Promise<void> {
    const previous = driverWriteQueues.get(this.db) ?? Promise.resolve();
    const run = previous.then(
      () => this.executeTransaction(task),
      () => this.executeTransaction(task),
    );
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    driverWriteQueues.set(this.db, tail);

    return run.finally(() => {
      if (driverWriteQueues.get(this.db) === tail) {
        driverWriteQueues.delete(this.db);
      }
    });
  }

  private async executeTransaction(
    task: (tx: SqliteExecutor) => Promise<void>,
  ): Promise<void> {
    if (typeof this.db.withExclusiveTransactionAsync === 'function') {
      await this.db.withExclusiveTransactionAsync(async (txn) => {
        await task(txn);
      });
      return;
    }

    await this.db.withTransactionAsync(async () => {
      await task(this.db);
    });
  }
}
