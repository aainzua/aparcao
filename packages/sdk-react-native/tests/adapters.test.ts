import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { OperationRecord, ParkingSession } from '@aparcao/parking-sdk';
import {
  ExpoSecureTokenStore,
  ExpoSqliteOperationStore,
  SCHEMA_MIGRATIONS,
  buildSecureStoreKey,
  type AssertExpoSecureStoreDriverCompatible,
  type AssertExpoSqliteDriverCompatible,
  type SecureStoreDriver,
  type SqliteDriver,
  type SqliteParam,
} from '../src/index';

const _sqliteCompatible: AssertExpoSqliteDriverCompatible = true;
const _secureStoreCompatible: AssertExpoSecureStoreDriverCompatible = true;

function createNodeSqliteDriver(db: DatabaseSync): SqliteDriver {
  return {
    async execAsync(source: string): Promise<void> {
      db.exec(source);
    },
    async runAsync(source: string, params: SqliteParam[]): Promise<unknown> {
      return db.prepare(source).run(...params);
    },
    async getFirstAsync<T>(source: string, params: SqliteParam[]): Promise<T | null> {
      const row = db.prepare(source).get(...params) as T | undefined;
      return row ?? null;
    },
    async getAllAsync<T>(source: string, params: SqliteParam[]): Promise<T[]> {
      return db.prepare(source).all(...params) as T[];
    },
    async withTransactionAsync(task: () => Promise<void>): Promise<void> {
      db.exec('BEGIN IMMEDIATE');
      try {
        await task();
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

function createInMemorySecureStoreDriver(): {
  driver: SecureStoreDriver;
  rawMap: Map<string, string>;
} {
  const rawMap = new Map<string, string>();
  const assertValidKey = (key: string): void => {
    if (!/^[A-Za-z0-9._-]+$/.test(key)) {
      throw new Error(`Invalid SecureStore key format: ${key}`);
    }
  };

  return {
    rawMap,
    driver: {
      async getItemAsync(key: string): Promise<string | null> {
        assertValidKey(key);
        return rawMap.get(key) ?? null;
      },
      async setItemAsync(key: string, value: string): Promise<void> {
        assertValidKey(key);
        rawMap.set(key, value);
      },
      async deleteItemAsync(key: string): Promise<void> {
        assertValidKey(key);
        rawMap.delete(key);
      },
    },
  };
}

describe('@aparcao/sdk-react-native adapters', () => {
  it('verifies compile-time driver compatibility flags', () => {
    expect(_sqliteCompatible).toBe(true);
    expect(_secureStoreCompatible).toBe(true);
  });

  it('runs idempotent migrations, persists operations/sessions across restarts and enforces conflicts', async () => {
    const db = new DatabaseSync(':memory:');
    const driver = createNodeSqliteDriver(db);
    const store = new ExpoSqliteOperationStore(driver);

    await store.initialize();
    await store.initialize();

    const migrationRows = await driver.getAllAsync<{ version: number }>(
      'SELECT version FROM schema_migrations',
      [],
    );
    expect(migrationRows).toHaveLength(SCHEMA_MIGRATIONS.length);

    const op: OperationRecord = {
      id: 'op-sqlite-1',
      idempotencyKey: 'idem-sqlite-1',
      intentHash: 'intent-hash-1',
      intent: {
        kind: 'start',
        zoneRef: 'ESRO',
        vehicle: { plate: '1234ABC', country: 'ES' },
        durationSeconds: 3600,
      },
      cityId: 'zaragoza',
      providerId: 'sandbox',
      environment: 'demo',
      status: 'CONFIRM_PENDING',
      paymentStatus: 'PENDING',
      correlationId: 'corr-sqlite-1',
      createdAt: '2026-12-06T12:00:00Z',
      updatedAt: '2026-12-06T12:00:00Z',
    };

    const session: ParkingSession = {
      id: 'sess-sqlite-1',
      cityId: 'zaragoza',
      providerId: 'sandbox',
      adapterVersion: '0.1.0',
      mode: 'sandbox',
      environment: 'demo',
      flow: 'prepaid-with-refund',
      status: 'ACTIVE',
      paymentStatus: 'BALANCE_DEDUCTED',
      vehicle: { plate: '1234ABC', country: 'ES' },
      zoneRef: 'ESRO',
      startedAt: '2026-12-06T12:00:00Z',
      confirmedEndAt: '2026-12-06T13:00:00Z',
      lastSyncedAt: '2026-12-06T12:00:02Z',
    };

    await store.saveOperation(op);
    await store.saveSession(session);

    // Simula reinicio de app reinstanciando el store sobre la misma BD SQLite
    const restartedStore = new ExpoSqliteOperationStore(driver);
    await restartedStore.initialize();

    expect(await restartedStore.getOperation('op-sqlite-1')).toEqual(op);
    expect(
      await restartedStore.getOperationByIdempotencyKey('sandbox', 'idem-sqlite-1'),
    ).toEqual(op);
    expect(await restartedStore.listPendingOperations('demo')).toEqual([op]);
    expect(await restartedStore.getSession('sess-sqlite-1')).toEqual(session);
    expect(await restartedStore.listSessions({ activeOnly: true })).toEqual([session]);

    // Colisión de idempotencyKey con distinto intentHash -> CONFLICT
    await expect(
      restartedStore.saveOperation({
        ...op,
        id: 'op-sqlite-2',
        intentHash: 'intent-hash-different',
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    // Reintento idéntico permitido (actualización de estado)
    await restartedStore.saveOperation({
      ...op,
      status: 'ACTIVE',
      paymentStatus: 'BALANCE_DEDUCTED',
      updatedAt: '2026-12-06T12:00:03Z',
    });
    expect(await restartedStore.listPendingOperations('demo')).toHaveLength(0);

    db.close();
  });

  it('builds valid SecureStore keys, isolates scopes and clears scope cleanly', async () => {
    const key = buildSecureStoreKey(
      { accountId: 'user:123@aparcao', providerId: 'zaragoza/ops' },
      'auth:mui',
    );
    expect(key).toMatch(/^[A-Za-z0-9._-]+$/);

    const { driver, rawMap } = createInMemorySecureStoreDriver();
    const tokenStore = new ExpoSecureTokenStore(driver);

    const guestScope = { accountId: 'guest', providerId: 'zaragoza-ops' };
    const accountScope = { accountId: 'acc-1', providerId: 'zaragoza-ops' };

    await tokenStore.set(guestScope, 'mui', 'guest-mui');
    await tokenStore.set(accountScope, 'mui', 'acc-mui');
    await tokenStore.set(accountScope, 'refresh', 'acc-refresh');

    expect(await tokenStore.get(guestScope, 'mui')).toBe('guest-mui');
    expect(await tokenStore.get(accountScope, 'mui')).toBe('acc-mui');

    await tokenStore.delete(accountScope, 'refresh');
    expect(await tokenStore.get(accountScope, 'refresh')).toBeNull();

    await tokenStore.clearScope(accountScope);
    expect(await tokenStore.get(accountScope, 'mui')).toBeNull();
    expect(await tokenStore.get(guestScope, 'mui')).toBe('guest-mui');
    // Solo deben quedar las claves del scope guest (dato + índice)
    expect(rawMap.size).toBe(2);
  });
});
