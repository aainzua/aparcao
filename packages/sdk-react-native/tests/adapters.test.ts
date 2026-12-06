import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { OperationRecord, ParkingSession } from '@aparcao/parking-sdk';
import {
  ExpoSecureTokenStore,
  ExpoSqliteOperationStore,
  type AssertExpoSecureStoreDriverCompatible,
  type AssertExpoSqliteDriverCompatible,
  type SecureStoreDriver,
  type SqliteDriver,
  type SqliteExecutor,
  type SqliteParam,
} from '../src/index';
import { buildSecureStoreKey } from '../src/secure-token-store';
import { SCHEMA_MIGRATIONS } from '../src/sqlite-operation-store';

const _sqliteCompatible: AssertExpoSqliteDriverCompatible = true;
const _secureStoreCompatible: AssertExpoSecureStoreDriverCompatible = true;

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createNodeSqliteDriver(
  db: DatabaseSync,
  options: { withExclusive?: boolean; simulateAsyncTick?: boolean } = {},
): SqliteDriver {
  let inTransaction = false;

  const execAsync = async (source: string): Promise<void> => {
    if (options.simulateAsyncTick) {
      await Promise.resolve();
    }
    db.exec(source);
  };
  const runAsync = async (source: string, params: SqliteParam[]): Promise<unknown> => {
    if (options.simulateAsyncTick) {
      await Promise.resolve();
    }
    return db.prepare(source).run(...params);
  };
  const getFirstAsync = async <T>(
    source: string,
    params: SqliteParam[],
  ): Promise<T | null> => {
    if (options.simulateAsyncTick) {
      await Promise.resolve();
    }
    const row = db.prepare(source).get(...params) as T | undefined;
    return row ?? null;
  };
  const getAllAsync = async <T>(
    source: string,
    params: SqliteParam[],
  ): Promise<T[]> => {
    if (options.simulateAsyncTick) {
      await Promise.resolve();
    }
    return db.prepare(source).all(...params) as T[];
  };

  const executor: SqliteExecutor = {
    execAsync,
    runAsync,
    getFirstAsync,
    getAllAsync,
  };

  const runTxn = async (task: () => Promise<void>): Promise<void> => {
    // Simula el comportamiento BEGIN/ROLLBACK no exclusivo de Expo SQLite si hay solape real
    if (inTransaction) {
      throw new Error('cannot start a transaction within a transaction');
    }
    inTransaction = true;
    db.exec('BEGIN');
    try {
      await task();
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    } finally {
      inTransaction = false;
    }
  };

  const driver: SqliteDriver = {
    ...executor,
    withTransactionAsync: runTxn,
  };

  if (options.withExclusive) {
    driver.withExclusiveTransactionAsync = async (
      task: (txn: SqliteExecutor) => Promise<void>,
    ): Promise<void> => {
      await runTxn(() => task(executor));
    };
  }

  return driver;
}

function createInMemorySecureStoreDriver(options: {
  failWriteOnKey?: (key: string) => boolean;
} = {}): {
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
        await Promise.resolve();
        return rawMap.get(key) ?? null;
      },
      async setItemAsync(key: string, value: string): Promise<void> {
        assertValidKey(key);
        await Promise.resolve();
        if (options.failWriteOnKey?.(key)) {
          throw new Error('Simulated SecureStore write failure');
        }
        rawMap.set(key, value);
      },
      async deleteItemAsync(key: string): Promise<void> {
        assertValidKey(key);
        await Promise.resolve();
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

  it('persists operations and sessions in a real file-backed SQLite DB across reopens and filters accurately', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aparcao-sqlite-'));
    tempDirs.push(tmpDir);
    const dbFile = path.join(tmpDir, 'aparcao.db');

    const db1 = new DatabaseSync(dbFile);
    const store1 = new ExpoSqliteOperationStore(
      createNodeSqliteDriver(db1, { withExclusive: true }),
    );
    await store1.initialize();
    await store1.initialize();

    const opDemo: OperationRecord = {
      id: 'op-demo-1',
      idempotencyKey: 'shared-key',
      intentHash: 'hash-demo',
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
      correlationId: 'corr-1',
      createdAt: '2026-12-06T12:00:00+01:00',
      updatedAt: '2026-12-06T12:00:00+01:00', // 11:00:00Z
    };

    // Misma clave de idempotencia en otro entorno con offset UTC posterior
    const opDev: OperationRecord = {
      ...opDemo,
      id: 'op-dev-1',
      intentHash: 'hash-dev',
      environment: 'dev-real',
      status: 'ACTION_REQUIRED',
      updatedAt: '2026-12-06T11:30:00Z', // posterior a 11:00:00Z aunque 11:30 < 12:00 en texto
    };

    const sessActiveZgz: ParkingSession = {
      id: 'sess-zgz-active',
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
      startedAt: '2026-12-06T12:00:00+01:00',
      confirmedEndAt: '2026-12-06T13:00:00+01:00',
      lastSyncedAt: '2026-12-06T11:05:00Z',
    };

    const sessEndedZgz: ParkingSession = {
      ...sessActiveZgz,
      id: 'sess-zgz-ended',
      status: 'ENDED',
      lastSyncedAt: '2026-12-06T12:10:00+01:00', // 11:10:00Z (posterior)
    };

    const sessOtherProvider: ParkingSession = {
      ...sessActiveZgz,
      id: 'sess-dev-other',
      providerId: 'zaragoza-ops',
      mode: 'direct',
      environment: 'dev-real',
      lastSyncedAt: '2026-12-06T11:20:00Z',
    };

    await store1.saveOperation(opDemo);
    await store1.saveOperation(opDev);
    await store1.saveSession(sessActiveZgz);
    await store1.saveSession(sessEndedZgz);
    await store1.saveSession(sessOtherProvider);
    db1.close();

    // Reapertura real del archivo SQLite
    const db2 = new DatabaseSync(dbFile);
    const driver2 = createNodeSqliteDriver(db2, { withExclusive: true });
    const store2 = new ExpoSqliteOperationStore(driver2);
    await store2.initialize();

    const migrationRows = await driver2.getAllAsync<{ version: number }>(
      'SELECT version FROM schema_migrations',
      [],
    );
    expect(migrationRows).toHaveLength(SCHEMA_MIGRATIONS.length);

    expect(
      await store2.getOperationByIdempotencyKey('demo', 'sandbox', 'shared-key'),
    ).toEqual(opDemo);
    expect(
      await store2.getOperationByIdempotencyKey('dev-real', 'sandbox', 'shared-key'),
    ).toEqual(opDev);

    // Orden cronológico real (11:30Z antes que 12:00+01:00 == 11:00Z)
    const pendingAll = await store2.listPendingOperations();
    expect(pendingAll.map((item) => item.id)).toEqual(['op-dev-1', 'op-demo-1']);

    // Filtros combinados excluyendo filas que no corresponden
    expect(
      (
        await store2.listSessions({
          environment: 'demo',
          providerId: 'sandbox',
          activeOnly: true,
        })
      ).map((s) => s.id),
    ).toEqual(['sess-zgz-active']);

    // Rechazo de instantánea obsoleta
    await expect(
      store2.saveOperation({
        ...opDemo,
        status: 'ACTIVE',
        updatedAt: '2026-12-06T11:50:00+01:00',
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    db2.close();
  });

  it('serializes concurrent SQLite writes safely even when driver uses non-exclusive BEGIN', async () => {
    const db = new DatabaseSync(':memory:');
    const driver = createNodeSqliteDriver(db, {
      withExclusive: false,
      simulateAsyncTick: true,
    });
    const storeA = new ExpoSqliteOperationStore(driver);
    const storeB = new ExpoSqliteOperationStore(driver);
    await storeA.initialize();

    await Promise.all(
      Array.from({ length: 8 }, (_, idx) => {
        const targetStore = idx % 2 === 0 ? storeA : storeB;
        return targetStore.saveOperation({
          id: `op-conc-${idx}`,
          idempotencyKey: `key-conc-${idx}`,
          intentHash: `hash-${idx}`,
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
          correlationId: `corr-${idx}`,
          createdAt: '2026-12-06T12:00:00Z',
          updatedAt: `2026-12-06T12:00:0${idx}Z`,
        });
      }),
    );

    expect(await storeA.listPendingOperations('demo')).toHaveLength(8);
    db.close();
  });

  it('builds collision-free UTF-16 hex keys, serializes concurrent scope ops and detects corrupted index', async () => {
    const keyColonA = buildSecureStoreKey(
      { accountId: ':a', providerId: 'zaragoza-ops' },
      'mui',
    );
    const keyGreek = buildSecureStoreKey(
      { accountId: 'Ϊ', providerId: 'zaragoza-ops' },
      'mui',
    );
    expect(keyColonA).toMatch(/^[A-Za-z0-9._-]+$/);
    expect(keyGreek).toMatch(/^[A-Za-z0-9._-]+$/);
    expect(keyColonA).not.toBe(keyGreek);

    const { driver, rawMap } = createInMemorySecureStoreDriver();
    // Dos instancias compartiendo el mismo SecureStoreDriver
    const tokenStoreA = new ExpoSecureTokenStore(driver);
    const tokenStoreB = new ExpoSecureTokenStore(driver);
    const scope = { accountId: 'acc-1', providerId: 'zaragoza-ops' };

    await Promise.all([
      tokenStoreA.set(scope, 'mui', '123'),
      tokenStoreB.set(scope, 'refresh', '456'),
      tokenStoreA.set(scope, 'device', '789'),
    ]);

    expect(await tokenStoreA.get(scope, 'mui')).toBe('123');
    expect(await tokenStoreB.get(scope, 'refresh')).toBe('456');

    await tokenStoreB.clearScope(scope);
    expect(rawMap.size).toBe(0);

    // Fallo al escribir secreto no deja entradas huérfanas ni índice sucio
    const failing = createInMemorySecureStoreDriver({
      failWriteOnKey: (key) => key.includes('.tok.'),
    });
    const failingStore = new ExpoSecureTokenStore(failing.driver);
    await expect(failingStore.set(scope, 'mui', '123')).rejects.toThrow();
    expect(failing.rawMap.size).toBe(0);

    // Índice corrupto lanza error explícito en lugar de silenciarlo
    const corruptKey = [...rawMap.keys()][0];
    expect(corruptKey).toBeUndefined();
    const scopeIndexKey = buildSecureStoreKey(scope, 'mui').replace('.tok.', '.idx.').replace(/\.[^.]+$/, '');
    rawMap.set(scopeIndexKey, '{corrupt-json');
    await expect(tokenStoreA.clearScope(scope)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
  });
});
