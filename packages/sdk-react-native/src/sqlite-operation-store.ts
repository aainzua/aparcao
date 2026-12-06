import {
  ACTIVE_SESSION_STATUSES,
  PENDING_OPERATION_STATUSES,
  SdkError,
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

export interface SqliteDriver {
  execAsync(source: string): Promise<void>;
  runAsync(source: string, params: SqliteParam[]): Promise<unknown>;
  getFirstAsync<T>(source: string, params: SqliteParam[]): Promise<T | null>;
  getAllAsync<T>(source: string, params: SqliteParam[]): Promise<T[]>;
  withTransactionAsync(task: () => Promise<void>): Promise<void>;
}

// Verificación en compile-time de compatibilidad estructural con expo-sqlite
export type AssertExpoSqliteDriverCompatible =
  SQLiteDatabase extends SqliteDriver ? true : never;

export interface SqliteMigration {
  readonly version: number;
  readonly sql: string;
}

export const SCHEMA_MIGRATIONS: readonly SqliteMigration[] = [
  {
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
        payload_json TEXT NOT NULL,
        UNIQUE(provider_id, idempotency_key)
      );
      CREATE INDEX IF NOT EXISTS idx_operations_env_status
        ON operations(environment, status, updated_at DESC);

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        provider_id TEXT NOT NULL,
        environment TEXT NOT NULL,
        status TEXT NOT NULL,
        last_synced_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_env_status
        ON sessions(environment, status, last_synced_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sessions_provider_sync
        ON sessions(provider_id, last_synced_at DESC);
    `,
  },
];

interface PayloadRow {
  payload_json: string;
}

interface OperationConflictRow {
  id: string;
  intent_hash: string;
}

interface MigrationVersionRow {
  version: number;
}

export class ExpoSqliteOperationStore implements OperationStore {
  constructor(private readonly db: SqliteDriver) {}

  async initialize(): Promise<void> {
    await this.db.withTransactionAsync(async () => {
      await this.db.execAsync(
        'CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);',
      );

      const appliedRows = await this.db.getAllAsync<MigrationVersionRow>(
        'SELECT version FROM schema_migrations ORDER BY version ASC',
        [],
      );
      const applied = new Set(appliedRows.map((row) => row.version));

      for (const migration of SCHEMA_MIGRATIONS) {
        if (applied.has(migration.version)) {
          continue;
        }
        await this.db.execAsync(migration.sql);
        await this.db.runAsync(
          'INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)',
          [migration.version, new Date().toISOString()],
        );
      }
    });
  }

  async saveOperation(record: OperationRecord): Promise<void> {
    const validated = operationRecordSchema.parse(record);

    await this.db.withTransactionAsync(async () => {
      const existing = await this.db.getFirstAsync<OperationConflictRow>(
        'SELECT id, intent_hash FROM operations WHERE provider_id = ? AND idempotency_key = ?',
        [validated.providerId, validated.idempotencyKey],
      );

      if (
        existing !== null &&
        (existing.id !== validated.id || existing.intent_hash !== validated.intentHash)
      ) {
        throw new SdkError(
          'CONFLICT',
          `Idempotency key "${validated.idempotencyKey}" already used with a different operation or intentHash`,
        );
      }

      await this.db.runAsync(
        `INSERT INTO operations (
          id, provider_id, idempotency_key, intent_hash, environment, status, updated_at, payload_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          provider_id = excluded.provider_id,
          idempotency_key = excluded.idempotency_key,
          intent_hash = excluded.intent_hash,
          environment = excluded.environment,
          status = excluded.status,
          updated_at = excluded.updated_at,
          payload_json = excluded.payload_json`,
        [
          validated.id,
          validated.providerId,
          validated.idempotencyKey,
          validated.intentHash,
          validated.environment,
          validated.status,
          validated.updatedAt,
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
    providerId: string,
    idempotencyKey: string,
  ): Promise<OperationRecord | null> {
    const row = await this.db.getFirstAsync<PayloadRow>(
      'SELECT payload_json FROM operations WHERE provider_id = ? AND idempotency_key = ?',
      [providerId, idempotencyKey],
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

    sql += ' ORDER BY updated_at DESC';

    const rows = await this.db.getAllAsync<PayloadRow>(sql, params);
    return rows.map((row) => operationRecordSchema.parse(JSON.parse(row.payload_json)));
  }

  async saveSession(session: ParkingSession): Promise<void> {
    const validated = parkingSessionSchema.parse(session);
    await this.db.runAsync(
      `INSERT INTO sessions (
        id, provider_id, environment, status, last_synced_at, payload_json
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        provider_id = excluded.provider_id,
        environment = excluded.environment,
        status = excluded.status,
        last_synced_at = excluded.last_synced_at,
        payload_json = excluded.payload_json`,
      [
        validated.id,
        validated.providerId,
        validated.environment,
        validated.status,
        validated.lastSyncedAt,
        JSON.stringify(validated),
      ],
    );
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
    const sql = `SELECT payload_json FROM sessions ${where} ORDER BY last_synced_at DESC`;

    const rows = await this.db.getAllAsync<PayloadRow>(sql, params);
    return rows.map((row) => parkingSessionSchema.parse(JSON.parse(row.payload_json)));
  }
}
