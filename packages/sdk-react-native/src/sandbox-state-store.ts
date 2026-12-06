import { SdkError } from '@aparcao/parking-sdk';
import type { SqliteDriver, SqliteExecutor } from './sqlite-operation-store';

const MAX_SQLITE_BUSY_RETRIES = 6;

interface PayloadRow {
  payload_json: string;
}

interface DesiredSnapshotEntry {
  readonly revision: number;
  readonly serialized: string;
}

function isSqliteBusyError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const rec = error as Record<string, unknown>;
  if (
    rec['code'] === 'SQLITE_BUSY' ||
    rec['errcode'] === 5 ||
    rec['errcode'] === 261
  ) {
    return true;
  }
  const msg = typeof rec['message'] === 'string' ? rec['message'] : '';
  return /SQLITE_BUSY|database is locked|database table is locked/i.test(msg);
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Almacén SQLite duradero para persistir el estado del simulador Sandbox entre reinicios nativos. */
export class SqliteSandboxStateStore {
  private writeQueue: Promise<unknown> = Promise.resolve();
  private revisionCounter = 0;
  private readonly desiredByKey = new Map<string, DesiredSnapshotEntry>();
  private readonly persistedRevisionByKey = new Map<string, number>();
  private readonly lastErrorByKey = new Map<string, unknown>();

  constructor(private readonly db: SqliteDriver) {}

  async initialize(): Promise<void> {
    await this.runSerialized(() =>
      this.executeTransaction(async (tx) => {
        await tx.execAsync(`
          CREATE TABLE IF NOT EXISTS sandbox_ops_state (
            provider_id TEXT PRIMARY KEY,
            updated_at TEXT NOT NULL,
            payload_json TEXT NOT NULL
          );
        `);
      }),
    );
  }

  async load<T extends { readonly version: number }>(
    providerId: string,
  ): Promise<T | null> {
    await this.writeQueue;
    const row = await this.runReadWithBusyRetry(() =>
      this.db.getFirstAsync<PayloadRow>(
        'SELECT payload_json FROM sandbox_ops_state WHERE provider_id = ?',
        [providerId],
      ),
    );
    if (row === null) {
      return null;
    }

    try {
      const parsed: unknown = JSON.parse(row.payload_json);
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        (parsed as Record<string, unknown>)['version'] !== 1
      ) {
        return null;
      }
      return parsed as T;
    } catch {
      return null;
    }
  }

  enqueueSave<T>(providerId: string, snapshot: T): Promise<void> {
    const serialized = JSON.stringify(snapshot);
    const revision = ++this.revisionCounter;
    this.desiredByKey.set(providerId, { revision, serialized });

    return this.runSerialized(async () => {
      const latest = this.desiredByKey.get(providerId);
      if (latest === undefined || latest.revision < revision) {
        return;
      }
      await this.commitEntry(providerId, latest);
    });
  }

  clear(providerId: string): Promise<void> {
    this.desiredByKey.delete(providerId);
    this.persistedRevisionByKey.delete(providerId);
    this.lastErrorByKey.delete(providerId);

    return this.runSerialized(() =>
      this.executeTransaction(async (tx) => {
        await tx.runAsync(
          'DELETE FROM sandbox_ops_state WHERE provider_id = ?',
          [providerId],
        );
      }),
    );
  }

  async flush(): Promise<void> {
    await this.writeQueue;

    const retriedRevisionByKey = new Map<string, number>();

    for (;;) {
      let pendingEntry: readonly [string, DesiredSnapshotEntry] | null = null;
      for (const [key, desired] of this.desiredByKey.entries()) {
        const persisted = this.persistedRevisionByKey.get(key) ?? 0;
        if (persisted < desired.revision || this.lastErrorByKey.has(key)) {
          pendingEntry = [key, desired];
          break;
        }
      }

      if (pendingEntry === null) {
        return;
      }

      const [key, desired] = pendingEntry;
      if ((retriedRevisionByKey.get(key) ?? 0) >= desired.revision) {
        throw new SdkError(
          'CONFLICT',
          'Failed to persist sandbox state to SQLite',
          { cause: this.lastErrorByKey.get(key) },
        );
      }
      retriedRevisionByKey.set(key, desired.revision);

      try {
        await this.runSerialized(async () => {
          const latest = this.desiredByKey.get(key);
          if (latest === undefined) {
            return;
          }
          await this.commitEntry(key, latest);
        });
      } catch (error) {
        throw new SdkError(
          'CONFLICT',
          'Failed to persist sandbox state to SQLite',
          { cause: error },
        );
      }
    }
  }

  private async commitEntry(
    providerId: string,
    entry: DesiredSnapshotEntry,
  ): Promise<void> {
    try {
      // Marca la revisión como persistida únicamente tras confirmar el COMMIT de SQLite.
      await this.executeTransaction(async (tx) => {
        await tx.runAsync(
          `INSERT INTO sandbox_ops_state (provider_id, updated_at, payload_json)
           VALUES (?, ?, ?)
           ON CONFLICT(provider_id) DO UPDATE SET
             updated_at = excluded.updated_at,
             payload_json = excluded.payload_json`,
          [providerId, new Date().toISOString(), entry.serialized],
        );
      });
      const prevPersisted = this.persistedRevisionByKey.get(providerId) ?? 0;
      if (entry.revision > prevPersisted) {
        this.persistedRevisionByKey.set(providerId, entry.revision);
      }
      if (this.desiredByKey.get(providerId)?.revision === entry.revision) {
        this.lastErrorByKey.delete(providerId);
      }
    } catch (error) {
      this.lastErrorByKey.set(providerId, error);
      throw error;
    }
  }

  private async runReadWithBusyRetry<T>(fn: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await fn();
      } catch (error) {
        if (!isSqliteBusyError(error) || attempt >= MAX_SQLITE_BUSY_RETRIES) {
          throw error;
        }
        await delayMs(10 * (attempt + 1));
      }
    }
  }

  private runSerialized(task: () => Promise<void>): Promise<void> {
    const run = this.writeQueue.then(task, task);
    this.writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async executeTransaction(
    task: (tx: SqliteExecutor) => Promise<void>,
  ): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        if (typeof this.db.withExclusiveTransactionAsync === 'function') {
          await this.db.withExclusiveTransactionAsync(async (txn) => {
            await task(txn);
          });
          return;
        }

        await this.db.withTransactionAsync(async () => {
          await task(this.db);
        });
        return;
      } catch (error) {
        if (!isSqliteBusyError(error) || attempt >= MAX_SQLITE_BUSY_RETRIES) {
          throw error;
        }
        await delayMs(10 * (attempt + 1));
      }
    }
  }
}
