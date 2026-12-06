import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MutableClock,
  ProviderRegistry,
  RandomIdGenerator,
  SdkError,
  SequentialIdGenerator,
  createParkingClient,
  type ParkingOutcome,
  type ParkingProvider,
  type ParkingSession,
} from '@aparcao/parking-sdk';
import {
  DEFAULT_ZARAGOZA_VEHICLE,
  SANDBOX_OPS_PROVIDER_ID,
  SandboxOpsProvider,
  ZARAGOZA_CITY_ID,
  createSandboxOpsBinding,
  type SandboxOpsStateSnapshot,
} from '@aparcao/provider-sandbox';
import {
  ExpoSqliteOperationStore,
  SqliteSandboxStateStore,
  type SqliteDriver,
  type SqliteExecutor,
  type SqliteParam,
} from '../src/index';

const tempDirs: string[] = [];
const openDbs: DatabaseSync[] = [];

function trackDb(db: DatabaseSync): DatabaseSync {
  openDbs.push(db);
  return db;
}

afterEach(() => {
  for (const db of openDbs.splice(0, openDbs.length)) {
    try {
      db.close();
    } catch {
      // ignore if already closed
    }
  }
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createNodeSqliteDriver(db: DatabaseSync): SqliteDriver {
  const executor: SqliteExecutor = {
    async execAsync(source: string): Promise<void> {
      db.exec(source);
    },
    async runAsync(source: string, params: SqliteParam[]): Promise<unknown> {
      return db.prepare(source).run(...params);
    },
    async getFirstAsync<T>(
      source: string,
      params: SqliteParam[],
    ): Promise<T | null> {
      const row = db.prepare(source).get(...params) as T | undefined;
      return row ?? null;
    },
    async getAllAsync<T>(source: string, params: SqliteParam[]): Promise<T[]> {
      return db.prepare(source).all(...params) as T[];
    },
  };

  const runTxn = async (task: () => Promise<void>): Promise<void> => {
    db.exec('BEGIN');
    try {
      await task();
      db.exec('COMMIT');
    } catch (error) {
      try {
        if (db.isTransaction) {
          db.exec('ROLLBACK');
        }
      } catch {
        // Ignorar si SQLite ya revirtió automáticamente
      }
      throw error;
    }
  };

  return {
    ...executor,
    withTransactionAsync: runTxn,
    withExclusiveTransactionAsync: async (
      task: (txn: SqliteExecutor) => Promise<void>,
    ): Promise<void> => {
      await runTxn(() => task(executor));
    },
  };
}

function createClientOverSqlite(params: {
  db: DatabaseSync;
  sandboxOps: SandboxOpsProvider;
  clock: MutableClock;
  idPrefix: string;
}) {
  const store = new ExpoSqliteOperationStore(createNodeSqliteDriver(params.db));
  const registry = new ProviderRegistry();
  registry.registerParkingProvider(params.sandboxOps);
  const client = createParkingClient({
    registry,
    operationStore: store,
    clock: params.clock,
    idGenerator: new SequentialIdGenerator(params.idPrefix),
    environment: 'demo',
    bindings: [createSandboxOpsBinding()],
  });
  return { store, client };
}

describe('@aparcao/sdk-react-native SQLite orchestrator end-to-end', () => {
  it('persists intent in SQLite, blocks double-tap across SQLite restart, and recovers timeout-after-execute without duplicating session', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aparcao-orch-sqlite-'));
    tempDirs.push(tmpDir);
    const dbFile = path.join(tmpDir, 'aparcao-orch.db');

    const clock = new MutableClock('2026-12-06T12:00:00.000Z');
    const sandboxOps = new SandboxOpsProvider({
      clock,
      idGenerator: new SequentialIdGenerator('ops'),
      initialBalanceMinorUnits: 1500,
    });

    // Sesión 1 de app (db1)
    const db1 = new DatabaseSync(dbFile);
    const instance1 = createClientOverSqlite({
      db: db1,
      sandboxOps,
      clock,
      idPrefix: 'boot1',
    });
    await instance1.store.initialize();

    sandboxOps.injectFault({
      kind: 'timeout-after-execute',
      target: 'confirm',
      intentKind: 'start',
    });

    const startUnknown = await instance1.client.startParking({
      cityId: ZARAGOZA_CITY_ID,
      zoneRef: 'ESRO',
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
      durationSeconds: 3600,
    });
    expect(startUnknown.outcome.kind).toBe('unknown');
    expect(startUnknown.operation.status).toBe('UNKNOWN');
    expect(sandboxOps.getCallCounts().confirm).toBe(1);

    // Doble pulsación antes del reinicio bloqueada por SQLite
    await expect(
      instance1.client.startParking({
        cityId: ZARAGOZA_CITY_ID,
        zoneRef: 'ESRO',
        vehicle: { plate: '1234-abc', country: 'ES' },
        durationSeconds: 3600,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    db1.close();

    // Reinicio real: db2 + nueva instancia de ExpoSqliteOperationStore y ParkingClient
    const db2 = new DatabaseSync(dbFile);
    const instance2 = createClientOverSqlite({
      db: db2,
      sandboxOps,
      clock,
      idPrefix: 'boot2',
    });
    await instance2.store.initialize();

    // Antes de recuperar, SQLite sigue bloqueando doble pulsación con CONFLICT
    await expect(
      instance2.client.startParking({
        cityId: ZARAGOZA_CITY_ID,
        zoneRef: 'ESRO',
        vehicle: { plate: ' 1234 abc ', country: 'ES' },
        durationSeconds: 3600,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    // Reconciliación sin idempotencyKey nativa tras reinicio
    const recovered = await instance2.client.recoverPendingOperations();
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.resolution).toBe('reconciled_confirmed');
    expect(recovered[0]?.safeToRetry).toBe(false);
    expect(recovered[0]?.operation.status).toBe('ACTIVE');
    expect(recovered[0]?.session?.status).toBe('ACTIVE');
    expect(sandboxOps.getCallCounts().confirm).toBe(1);
    expect(
      (await instance2.client.getBalance({ cityId: ZARAGOZA_CITY_ID })).minorUnits,
    ).toBe(1380);

    db2.close();

    // Tercera reapertura SQLite (db3): la sesión sigue persistida y sin pendientes
    const db3 = new DatabaseSync(dbFile);
    const instance3 = createClientOverSqlite({
      db: db3,
      sandboxOps,
      clock,
      idPrefix: 'boot3',
    });
    await instance3.store.initialize();

    expect(await instance3.client.getPendingOperations()).toHaveLength(0);
    const persistedSessions = await instance3.client.getLocalSessions({
      activeOnly: true,
    });
    expect(persistedSessions).toHaveLength(1);
    expect(persistedSessions[0]?.zoneRef).toBe('ESRO');
    expect(sandboxOps.getCallCounts().confirm).toBe(1);

    db3.close();
  });

  it('recovers timeout-before-execute safely for retry, and recovers stop timeout-after-execute across SQLite restart with exact refund', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aparcao-orch-stop-'));
    tempDirs.push(tmpDir);
    const dbFile = path.join(tmpDir, 'aparcao-stop.db');

    const clock = new MutableClock('2026-12-06T12:00:00.000Z');
    const sandboxOps = new SandboxOpsProvider({
      clock,
      idGenerator: new SequentialIdGenerator('ops'),
      initialBalanceMinorUnits: 1500,
    });

    // 1. timeout-before-execute al aparcar
    const db1 = new DatabaseSync(dbFile);
    const instance1 = createClientOverSqlite({
      db: db1,
      sandboxOps,
      clock,
      idPrefix: 's1',
    });
    await instance1.store.initialize();

    sandboxOps.injectFault({
      kind: 'timeout-before-execute',
      target: 'confirm',
      intentKind: 'start',
    });
    const failedStart = await instance1.client.startParking({
      cityId: ZARAGOZA_CITY_ID,
      zoneRef: 'ESRO',
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
      durationSeconds: 3600,
    });
    expect(failedStart.operation.status).toBe('UNKNOWN');
    db1.close();

    // 2. Reinicio -> antes de caducar quote queda still_unknown; tras expirar reconcilia no ejecutado -> reintento manual -> stop con timeout-after-execute
    const db2 = new DatabaseSync(dbFile);
    const instance2 = createClientOverSqlite({
      db: db2,
      sandboxOps,
      clock,
      idPrefix: 's2',
    });
    await instance2.store.initialize();

    const recPremature = await instance2.client.recoverPendingOperations();
    expect(recPremature[0]?.resolution).toBe('still_unknown');
    expect(recPremature[0]?.safeToRetry).toBe(false);

    clock.advanceBySeconds(361);
    const recStart = await instance2.client.recoverPendingOperations();
    expect(recStart).toHaveLength(1);
    expect(recStart[0]?.resolution).toBe('reconciled_not_executed');
    expect(recStart[0]?.safeToRetry).toBe(true);
    expect(recStart[0]?.operation.status).toBe('REJECTED');
    expect(
      (await instance2.client.getBalance({ cityId: ZARAGOZA_CITY_ID })).minorUnits,
    ).toBe(1500);

    const retryStart = await instance2.client.startParking({
      cityId: ZARAGOZA_CITY_ID,
      zoneRef: 'ESRO',
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
      durationSeconds: 3600,
    });
    expect(retryStart.outcome.kind).toBe('confirmed');
    const ticketRef =
      retryStart.outcome.kind === 'confirmed'
        ? retryStart.outcome.session!.providerTicketRef!
        : '';
    expect((await instance2.client.getBalance({ cityId: ZARAGOZA_CITY_ID })).minorUnits).toBe(
      1380,
    );

    // Avanzar 15 min -> 30 cents consumidos, 90 cents reembolso
    clock.advanceBySeconds(900);
    sandboxOps.injectFault({
      kind: 'timeout-after-execute',
      target: 'confirm',
      intentKind: 'stop',
    });

    const stopUnknown = await instance2.client.stopParking({
      cityId: ZARAGOZA_CITY_ID,
      ticketRef,
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
    });
    expect(stopUnknown.operation.status).toBe('UNKNOWN');
    expect((await instance2.client.getLocalSessions())[0]?.status).toBe(
      'STOP_PENDING',
    );
    db2.close();

    // 3. Reinicio tras stop con timeout-after-execute -> recupera ENDED + REFUNDED sin duplicar confirm
    const db3 = new DatabaseSync(dbFile);
    const instance3 = createClientOverSqlite({
      db: db3,
      sandboxOps,
      clock,
      idPrefix: 's3',
    });
    await instance3.store.initialize();

    const recStop = await instance3.client.recoverPendingOperations();
    expect(recStop).toHaveLength(1);
    expect(recStop[0]?.resolution).toBe('reconciled_confirmed');
    expect(recStop[0]?.safeToRetry).toBe(false);
    expect(recStop[0]?.operation.status).toBe('ENDED');
    expect(recStop[0]?.operation.paymentStatus).toBe('REFUNDED');
    expect(recStop[0]?.session?.status).toBe('ENDED');
    expect(recStop[0]?.session?.settlement?.refundedAmount?.minorUnits).toBe(90);
    expect(
      (await instance3.client.getBalance({ cityId: ZARAGOZA_CITY_ID })).minorUnits,
    ).toBe(1470);
    expect(sandboxOps.getCallCounts().confirm).toBe(3);

    db3.close();
  });

  it('enforces atomic SQLite saveOperationAndSession rollback, concurrent multi-client claim rejection, and cold process restart recovery', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aparcao-sqlite-atom-'));
    tempDirs.push(tmpDir);
    const dbFile = path.join(tmpDir, 'aparcao-atom.db');

    const clock = new MutableClock('2026-12-06T12:00:00.000Z');
    const db1 = new DatabaseSync(dbFile);
    const store1 = new ExpoSqliteOperationStore(createNodeSqliteDriver(db1));
    await store1.initialize();

    // 1. Rollback atómico en saveOperationAndSession si falla validación de sesión
    await store1.saveOperation({
      id: 'op-atom-1',
      idempotencyKey: 'idem-atom-1',
      intentHash: 'sha256:atom1',
      intent: {
        kind: 'start',
        zoneRef: 'ESRO',
        vehicle: DEFAULT_ZARAGOZA_VEHICLE,
        durationSeconds: 3600,
      },
      cityId: ZARAGOZA_CITY_ID,
      providerId: 'sandbox-ops',
      environment: 'demo',
      status: 'CONFIRM_PENDING',
      paymentStatus: 'PENDING',
      correlationId: 'corr-atom-1',
      createdAt: '2026-12-06T12:00:00.000Z',
      updatedAt: '2026-12-06T12:00:00.000Z',
    });
    await store1.saveSession({
      id: 'sess-atom-existing',
      cityId: ZARAGOZA_CITY_ID,
      providerId: 'sandbox-ops',
      adapterVersion: '0.1.0',
      mode: 'sandbox',
      environment: 'demo',
      flow: 'prepaid-with-refund',
      status: 'ENDED',
      paymentStatus: 'SETTLED',
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
      zoneRef: 'ESRO',
      startedAt: '2026-12-06T11:00:00.000Z',
      endedAt: '2026-12-06T11:30:00.000Z',
      lastSyncedAt: '2026-12-06T11:30:00.000Z',
    });

    await expect(
      store1.saveOperationAndSession({
        operation: {
          id: 'op-atom-1',
          idempotencyKey: 'idem-atom-1',
          intentHash: 'sha256:atom1',
          intent: {
            kind: 'start',
            zoneRef: 'ESRO',
            vehicle: DEFAULT_ZARAGOZA_VEHICLE,
            durationSeconds: 3600,
          },
          cityId: ZARAGOZA_CITY_ID,
          providerId: 'sandbox-ops',
          environment: 'demo',
          status: 'ACTIVE',
          paymentStatus: 'BALANCE_DEDUCTED',
          correlationId: 'corr-atom-1',
          createdAt: '2026-12-06T12:00:00.000Z',
          updatedAt: '2026-12-06T12:01:00.000Z',
        },
        session: {
          id: 'sess-atom-existing',
          cityId: ZARAGOZA_CITY_ID,
          providerId: 'sandbox-ops',
          adapterVersion: '0.1.0',
          mode: 'sandbox',
          environment: 'demo',
          flow: 'prepaid-with-refund',
          status: 'ACTIVE', // Regresión inválida ENDED -> ACTIVE debe revertir también op-atom-1
          paymentStatus: 'BALANCE_DEDUCTED',
          vehicle: DEFAULT_ZARAGOZA_VEHICLE,
          zoneRef: 'ESRO',
          startedAt: '2026-12-06T11:00:00.000Z',
          lastSyncedAt: '2026-12-06T12:01:00.000Z',
        },
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect((await store1.getOperation('op-atom-1'))?.status).toBe('CONFIRM_PENDING');

    // 2. Dos clientes compartiendo distinto driver sobre mismo archivo SQLite o mismo store -> solo 1 llega a confirm
    const sandboxA = new SandboxOpsProvider({
      clock,
      idGenerator: new SequentialIdGenerator('opsA'),
      initialBalanceMinorUnits: 1500,
    });
    const registryA = new ProviderRegistry();
    registryA.registerParkingProvider(sandboxA);
    const clientA = createParkingClient({
      registry: registryA,
      operationStore: store1,
      clock,
      idGenerator: new SequentialIdGenerator('cliA'),
      environment: 'demo',
      bindings: [createSandboxOpsBinding()],
    });
    const clientB = createParkingClient({
      registry: registryA,
      operationStore: store1,
      clock,
      idGenerator: new SequentialIdGenerator('cliB'),
      environment: 'demo',
      bindings: [createSandboxOpsBinding()],
    });

    const vehicle2 = { plate: '8899 JKL', country: 'ES' } as const;
    sandboxA.injectFault({
      kind: 'timeout-before-execute',
      target: 'confirm',
      intentKind: 'start',
    });
    const [resA, resB] = await Promise.allSettled([
      clientA.startParking({
        cityId: ZARAGOZA_CITY_ID,
        zoneRef: 'ESRO',
        vehicle: vehicle2,
        durationSeconds: 3600,
      }),
      clientB.startParking({
        cityId: ZARAGOZA_CITY_ID,
        zoneRef: 'ESRO',
        vehicle: { plate: '8899-jkl', country: 'ES' },
        durationSeconds: 3600,
      }),
    ]);
    const fulfilled = [resA, resB].filter((r) => r.status === 'fulfilled');
    const rejected = [resA, resB].filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(sandboxA.getCallCounts().confirm).toBe(1);
    db1.close();

    // 3. Muerte completa de proceso: nueva instancia limpia de SandboxOpsProvider + nueva SQLite DB
    const dbCold = new DatabaseSync(dbFile);
    const freshSandbox = new SandboxOpsProvider({
      clock,
      idGenerator: new SequentialIdGenerator('coldOps'),
      initialBalanceMinorUnits: 1500,
    });
    const coldClient = createClientOverSqlite({
      db: dbCold,
      sandboxOps: freshSandbox,
      clock,
      idPrefix: 'cold',
    });
    await coldClient.store.initialize();

    await expect(
      coldClient.store.claimOperation({
        operation: {
          id: 'op-claim-dup',
          idempotencyKey: 'idem-claim-dup',
          intentHash: 'sha256:claimdup',
          intent: {
            kind: 'start',
            zoneRef: 'ESRO',
            vehicle: { plate: '8899-jkl', country: 'ES' },
            durationSeconds: 3600,
          },
          cityId: ZARAGOZA_CITY_ID,
          providerId: 'sandbox-ops',
          environment: 'demo',
          status: 'CREATED',
          paymentStatus: 'NOT_REQUIRED',
          correlationId: 'corr-claim-dup',
          createdAt: clock.nowIso(),
          updatedAt: clock.nowIso(),
        },
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    const coldRecEarly = await coldClient.client.recoverPendingOperations();
    expect(coldRecEarly.some((r) => r.operation.intent.kind === 'start' && r.resolution === 'still_unknown')).toBe(
      true,
    );

    clock.advanceBySeconds(361);
    const coldRecAfterExpiry = await coldClient.client.recoverPendingOperations();
    const coldStartRec = coldRecAfterExpiry.find(
      (r) =>
        r.operation.intent.kind === 'start' &&
        r.operation.intent.vehicle.plate.replace(/[\s-]+/g, '').toUpperCase() ===
          '8899JKL',
    );
    expect(coldStartRec?.resolution).toBe('reconciled_not_executed');
    expect(coldStartRec?.safeToRetry).toBe(true);
    dbCold.close();
  });

  it('proves real SQLite trigger rollback on saveOperationAndSession, multi-wrapper lockScope sharing, and cross-connection CAS protection against stale recovery writes', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aparcao-sqlite-m5-'));
    tempDirs.push(tmpDir);
    const dbFile = path.join(tmpDir, 'aparcao-m5.db');
    const clock = new MutableClock('2026-12-06T12:00:00.000Z');

    // 1. Rollback SQL real: upsertOperationInTx sí escribe en SQLite y un trigger en INSERT sessions aborta
    const dbRoll = trackDb(new DatabaseSync(dbFile));
    const storeRoll = new ExpoSqliteOperationStore(createNodeSqliteDriver(dbRoll));
    await storeRoll.initialize();

    await storeRoll.saveOperation({
      id: 'op-real-rollback',
      idempotencyKey: 'idem-real-rollback',
      intentHash: 'sha256:rollback',
      intent: {
        kind: 'start',
        zoneRef: 'ESRO',
        vehicle: DEFAULT_ZARAGOZA_VEHICLE,
        durationSeconds: 3600,
      },
      cityId: ZARAGOZA_CITY_ID,
      providerId: 'sandbox-ops',
      environment: 'demo',
      status: 'CONFIRM_PENDING',
      paymentStatus: 'PENDING',
      correlationId: 'corr-roll',
      createdAt: '2026-12-06T12:00:00.000Z',
      updatedAt: '2026-12-06T12:00:00.000Z',
    });

    dbRoll.exec(`
      CREATE TRIGGER fail_session_insert BEFORE INSERT ON sessions
      BEGIN
        SELECT RAISE(ABORT, 'simulated sqlite disk failure on sessions insert');
      END;
    `);

    await expect(
      storeRoll.saveOperationAndSession({
        operation: {
          id: 'op-real-rollback',
          idempotencyKey: 'idem-real-rollback',
          intentHash: 'sha256:rollback',
          intent: {
            kind: 'start',
            zoneRef: 'ESRO',
            vehicle: DEFAULT_ZARAGOZA_VEHICLE,
            durationSeconds: 3600,
          },
          cityId: ZARAGOZA_CITY_ID,
          providerId: 'sandbox-ops',
          environment: 'demo',
          status: 'ACTIVE',
          paymentStatus: 'BALANCE_DEDUCTED',
          correlationId: 'corr-roll',
          createdAt: '2026-12-06T12:00:00.000Z',
          updatedAt: '2026-12-06T12:01:00.000Z',
        },
        session: {
          id: 'sess-should-rollback',
          cityId: ZARAGOZA_CITY_ID,
          providerId: 'sandbox-ops',
          adapterVersion: '0.1.0',
          mode: 'sandbox',
          environment: 'demo',
          flow: 'prepaid-with-refund',
          status: 'ACTIVE',
          paymentStatus: 'BALANCE_DEDUCTED',
          vehicle: DEFAULT_ZARAGOZA_VEHICLE,
          zoneRef: 'ESRO',
          startedAt: '2026-12-06T12:00:00.000Z',
          confirmedEndAt: '2026-12-06T13:00:00.000Z',
          lastSyncedAt: '2026-12-06T12:01:00.000Z',
        },
        expectedOperationStatus: 'CONFIRM_PENDING',
        expectedOperationUpdatedAt: '2026-12-06T12:00:00.000Z',
      }),
    ).rejects.toThrow(/simulated sqlite disk failure/);

    expect((await storeRoll.getOperation('op-real-rollback'))?.status).toBe(
      'CONFIRM_PENDING',
    );
    expect(await storeRoll.getSession('sess-should-rollback')).toBeNull();
    dbRoll.exec('DROP TRIGGER fail_session_insert;');
    dbRoll.close();

    // 2. Dos ExpoSqliteOperationStore wrappers distintos sobre el mismo SqliteDriver comparten lockScope
    const dbShared = trackDb(new DatabaseSync(dbFile));
    const sharedDriver = createNodeSqliteDriver(dbShared);
    const wrapperA = new ExpoSqliteOperationStore(sharedDriver);
    const wrapperB = new ExpoSqliteOperationStore(sharedDriver);
    await wrapperA.initialize();

    let confirmResolve!: () => void;
    let confirmEnteredResolve!: () => void;
    const confirmEntered = new Promise<void>((res) => {
      confirmEnteredResolve = res;
    });
    const confirmGate = new Promise<void>((res) => {
      confirmResolve = res;
    });
    let confirmCalls = 0;

    const underlyingSandbox = new SandboxOpsProvider({
      clock,
      idGenerator: new SequentialIdGenerator('m5ops'),
      initialBalanceMinorUnits: 1500,
    });
    const origConfirm = underlyingSandbox.confirm.bind(underlyingSandbox);
    underlyingSandbox.confirm = async (req, ctx): Promise<ParkingOutcome> => {
      confirmCalls += 1;
      confirmEnteredResolve();
      await confirmGate;
      return origConfirm(req, ctx);
    };
    const registry = new ProviderRegistry();
    registry.registerParkingProvider(underlyingSandbox);

    const clientWrapperA = createParkingClient({
      registry,
      operationStore: wrapperA,
      clock,
      idGenerator: new SequentialIdGenerator('wrapA'),
      environment: 'demo',
      bindings: [createSandboxOpsBinding()],
    });
    const clientWrapperB = createParkingClient({
      registry,
      operationStore: wrapperB,
      clock,
      idGenerator: new SequentialIdGenerator('wrapB'),
      environment: 'demo',
      bindings: [createSandboxOpsBinding()],
    });

    const raceVehicle = { plate: '3344 MMM', country: 'ES' } as const;
    const inflightStart = clientWrapperA.startParking({
      cityId: ZARAGOZA_CITY_ID,
      zoneRef: 'ESRO',
      vehicle: raceVehicle,
      durationSeconds: 3600,
    });
    await expect(
      clientWrapperB.startParking({
        cityId: ZARAGOZA_CITY_ID,
        zoneRef: 'ESRO',
        vehicle: { plate: '3344-mmm', country: 'ES' },
        durationSeconds: 3600,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    await confirmEntered;
    // El segundo wrapper compartiendo el driver ve la operación en vuelo -> skipped_in_flight
    const recDuringFlight = await clientWrapperB.recoverPendingOperations();
    const skipped = recDuringFlight.find((r) => r.resolution === 'skipped_in_flight');
    expect(skipped).toBeDefined();

    confirmResolve();
    const startDone = await inflightStart;
    expect(startDone.operation.status).toBe('ACTIVE');
    expect(confirmCalls).toBe(1);
    dbShared.close();

    // 3. Dos conexiones SQLite distintas al mismo archivo: CAS protege contra sobrescritura de recovery obsoleta
    const dbConn1 = trackDb(new DatabaseSync(dbFile));
    const dbConn2 = trackDb(new DatabaseSync(dbFile));
    const connStore1 = new ExpoSqliteOperationStore(createNodeSqliteDriver(dbConn1));
    const connStore2 = new ExpoSqliteOperationStore(createNodeSqliteDriver(dbConn2));
    await connStore1.initialize();

    await connStore1.saveOperation({
      id: 'op-cas-race',
      idempotencyKey: 'idem-cas-race',
      intentHash: 'sha256:casrace',
      intent: {
        kind: 'start',
        zoneRef: 'ESRO',
        vehicle: { plate: '7777 RRR', country: 'ES' },
        durationSeconds: 3600,
      },
      cityId: ZARAGOZA_CITY_ID,
      providerId: 'sandbox-ops',
      environment: 'demo',
      status: 'CREATED',
      paymentStatus: 'NOT_REQUIRED',
      correlationId: 'corr-cas-race',
      createdAt: '2026-12-06T12:00:00.000Z',
      updatedAt: '2026-12-06T12:00:00.000Z',
    });

    // Conexión 1 avanza CREATED -> PREPARING -> CONFIRM_PENDING -> ACTIVE
    await connStore1.saveOperation(
      {
        id: 'op-cas-race',
        idempotencyKey: 'idem-cas-race',
        intentHash: 'sha256:casrace',
        intent: {
          kind: 'start',
          zoneRef: 'ESRO',
          vehicle: { plate: '7777 RRR', country: 'ES' },
          durationSeconds: 3600,
        },
        cityId: ZARAGOZA_CITY_ID,
        providerId: 'sandbox-ops',
        environment: 'demo',
        status: 'ACTIVE',
        paymentStatus: 'BALANCE_DEDUCTED',
        correlationId: 'corr-cas-race',
        createdAt: '2026-12-06T12:00:00.000Z',
        updatedAt: '2026-12-06T12:00:05.000Z',
      },
      {
        expectedStatus: 'CREATED',
        expectedUpdatedAt: '2026-12-06T12:00:00.000Z',
      },
    );

    // Conexión 2 intenta escribir desde snapshot obsoleto CREATED con CAS o regresar ACTIVE -> UNKNOWN -> CONFLICT
    await expect(
      connStore2.saveOperation(
        {
          id: 'op-cas-race',
          idempotencyKey: 'idem-cas-race',
          intentHash: 'sha256:casrace',
          intent: {
            kind: 'start',
            zoneRef: 'ESRO',
            vehicle: { plate: '7777 RRR', country: 'ES' },
            durationSeconds: 3600,
          },
          cityId: ZARAGOZA_CITY_ID,
          providerId: 'sandbox-ops',
          environment: 'demo',
          status: 'REJECTED',
          paymentStatus: 'NOT_REQUIRED',
          correlationId: 'corr-cas-race',
          createdAt: '2026-12-06T12:00:00.000Z',
          updatedAt: '2026-12-06T12:00:02.000Z',
        },
        {
          expectedStatus: 'CREATED',
          expectedUpdatedAt: '2026-12-06T12:00:00.000Z',
        },
      ),
    ).rejects.toSatisfy((err: unknown) => err instanceof SdkError && err.code === 'CONFLICT');

    expect((await connStore2.getOperation('op-cas-race'))?.status).toBe('ACTIVE');

    // Recovery obsoleto en connStore2 sobre operación CONFIRM_PENDING mientras connStore1 la confirma a ACTIVE
    await connStore1.saveOperation({
      id: 'op-cas-rec-race',
      idempotencyKey: 'idem-cas-rec-race',
      intentHash: 'sha256:casrecrace',
      intent: {
        kind: 'start',
        zoneRef: 'ESRO',
        vehicle: { plate: '9911 TTT', country: 'ES' },
        durationSeconds: 3600,
      },
      cityId: ZARAGOZA_CITY_ID,
      providerId: 'sandbox-ops',
      environment: 'demo',
      status: 'CONFIRM_PENDING',
      paymentStatus: 'PENDING',
      correlationId: 'corr-cas-rec-race',
      createdAt: '2026-12-06T12:00:00.000Z',
      updatedAt: '2026-12-06T12:00:00.000Z',
    });

    const slowSandbox = new SandboxOpsProvider({
      clock,
      idGenerator: new SequentialIdGenerator('slowCas'),
      initialBalanceMinorUnits: 1500,
    });
    const origGetActive = slowSandbox.getActiveSessions.bind(slowSandbox);
    let recEnteredResolve!: () => void;
    let recReleaseResolve!: () => void;
    const recEntered = new Promise<void>((r) => {
      recEnteredResolve = r;
    });
    const recRelease = new Promise<void>((r) => {
      recReleaseResolve = r;
    });
    slowSandbox.getActiveSessions = async (v, ctx) => {
      recEnteredResolve();
      await recRelease;
      return origGetActive(v, ctx);
    };
    const casReg = new ProviderRegistry();
    casReg.registerParkingProvider(slowSandbox);
    const casRecClient2 = createParkingClient({
      registry: casReg,
      operationStore: connStore2,
      clock,
      environment: 'demo',
      bindings: [createSandboxOpsBinding()],
    });

    const recPromise = casRecClient2.reconcileOperation('op-cas-rec-race');
    await recEntered;
    await connStore1.saveOperation({
      id: 'op-cas-rec-race',
      idempotencyKey: 'idem-cas-rec-race',
      intentHash: 'sha256:casrecrace',
      intent: {
        kind: 'start',
        zoneRef: 'ESRO',
        vehicle: { plate: '9911 TTT', country: 'ES' },
        durationSeconds: 3600,
      },
      cityId: ZARAGOZA_CITY_ID,
      providerId: 'sandbox-ops',
      environment: 'demo',
      status: 'ACTIVE',
      paymentStatus: 'BALANCE_DEDUCTED',
      correlationId: 'corr-cas-rec-race',
      createdAt: '2026-12-06T12:00:00.000Z',
      updatedAt: '2026-12-06T12:00:10.000Z',
    });
    recReleaseResolve();

    const recCasRes = await recPromise;
    expect(recCasRes.resolution).toBe('already_terminal');
    expect(recCasRes.operation.status).toBe('ACTIVE');
    expect((await connStore1.getOperation('op-cas-rec-race'))?.status).toBe('ACTIVE');

    dbConn1.close();
    dbConn2.close();

    // 4. Carrera REAL solapada (Promise.all con escrituras simultáneas entre dos conexiones SQLite aisladas en BD propia)
    const overlapDbFile = path.join(tmpDir, 'aparcao-m5-overlap.db');
    const ovDb1 = trackDb(new DatabaseSync(overlapDbFile));
    const ovDb2 = trackDb(new DatabaseSync(overlapDbFile));
    let sqliteBusyObserved = 0;

    const makeAsyncDriver = (db: DatabaseSync, holdBeforeTaskMs: number): SqliteDriver => {
      const base = createNodeSqliteDriver(db);
      const driver: SqliteDriver = {
        ...base,
        async getFirstAsync(src, p) {
          await Promise.resolve();
          return base.getFirstAsync(src, p);
        },
        async runAsync(src, p) {
          await Promise.resolve();
          return base.runAsync(src, p);
        },
        async withExclusiveTransactionAsync(task) {
          try {
            db.exec('BEGIN IMMEDIATE');
          } catch (err) {
            if (err instanceof Error && /locked/i.test(err.message)) {
              sqliteBusyObserved += 1;
            }
            throw err;
          }
          try {
            if (holdBeforeTaskMs > 0) {
              await new Promise<void>((r) => setTimeout(r, holdBeforeTaskMs));
            }
            await task(driver);
            db.exec('COMMIT');
          } catch (err) {
            try {
              if (db.isTransaction) db.exec('ROLLBACK');
            } catch {
              // ignore
            }
            throw err;
          }
        },
      };
      return driver;
    };

    const busyDriver1 = makeAsyncDriver(ovDb1, 15);
    const asyncDriver2 = makeAsyncDriver(ovDb2, 0);
    const overlapBusyStore1 = new ExpoSqliteOperationStore(busyDriver1);
    const overlapStore2 = new ExpoSqliteOperationStore(asyncDriver2);
    await overlapBusyStore1.initialize();

    await overlapBusyStore1.saveOperation({
      id: 'op-overlap-sqlite',
      idempotencyKey: 'idem-overlap-sqlite',
      intentHash: 'sha256:overlapsqlite',
      intent: {
        kind: 'start',
        zoneRef: 'ESRO',
        vehicle: { plate: '5544 VVV', country: 'ES' },
        durationSeconds: 3600,
      },
      cityId: ZARAGOZA_CITY_ID,
      providerId: 'sandbox-ops',
      environment: 'demo',
      status: 'UNKNOWN',
      paymentStatus: 'UNKNOWN',
      correlationId: 'corr-overlap',
      revision: 1,
      createdAt: '2026-12-06T12:00:00.000Z',
      updatedAt: '2026-12-06T12:00:00.000Z',
    });

    const overlapClock = new MutableClock('2026-12-06T12:00:00.000Z');
    const overlapProviderWin = new SandboxOpsProvider({
      clock: overlapClock,
      idGenerator: new SequentialIdGenerator('ovWin'),
      initialBalanceMinorUnits: 1500,
    });
    const prepWin = await overlapProviderWin.prepare(
      {
        kind: 'start',
        zoneRef: 'ESRO',
        vehicle: { plate: '5544 VVV', country: 'ES' },
        durationSeconds: 3600,
      },
      { cityId: ZARAGOZA_CITY_ID, providerId: 'sandbox-ops', correlationId: 'ov-c1' },
    );
    if ('kind' in prepWin) throw new Error('Expected prepared');
    await overlapProviderWin.confirm(
      { prepared: prepWin, selectedStep: prepWin.timeSteps?.[0] },
      {
        cityId: ZARAGOZA_CITY_ID,
        providerId: 'sandbox-ops',
        correlationId: 'ov-c1',
        operationId: 'op-overlap-sqlite',
        idempotencyKey: 'idem-overlap-sqlite',
      },
    );
    const ovReg1 = new ProviderRegistry();
    ovReg1.registerParkingProvider(overlapProviderWin);
    const ovReg2 = new ProviderRegistry();
    ovReg2.registerParkingProvider(overlapProviderWin);

    const ovClient1 = createParkingClient({
      registry: ovReg1,
      operationStore: overlapBusyStore1,
      clock: overlapClock,
      environment: 'demo',
      bindings: [createSandboxOpsBinding()],
    });
    const ovClient2 = createParkingClient({
      registry: ovReg2,
      operationStore: overlapStore2,
      clock: overlapClock,
      environment: 'demo',
      bindings: [createSandboxOpsBinding()],
    });

    const [ovRes1, ovRes2] = await Promise.all([
      ovClient1.reconcileOperation('op-overlap-sqlite'),
      ovClient2.reconcileOperation('op-overlap-sqlite'),
    ]);
    const ovResolutions = [ovRes1.resolution, ovRes2.resolution];
    expect(sqliteBusyObserved).toBeGreaterThanOrEqual(1);
    expect(ovResolutions).toContain('reconciled_confirmed');
    expect(
      ovResolutions.some(
        (r) => r === 'already_terminal' || r === 'skipped_in_flight',
      ),
    ).toBe(true);
    expect((await overlapStore2.getOperation('op-overlap-sqlite'))?.status).toBe(
      'ACTIVE',
    );

    ovDb1.close();
    ovDb2.close();
  });

  it('prevents cross-connection SQLite passive expiry from overwriting a concurrent live refresh via expectedSession CAS and lastSyncedAt advancement (H6)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aparcao-h6-cross-conn-'));
    tempDirs.push(tmpDir);
    const dbFile = path.join(tmpDir, 'aparcao-h6-cross-conn.db');

    const db1 = trackDb(new DatabaseSync(dbFile));
    const db2 = trackDb(new DatabaseSync(dbFile));
    const store1 = new ExpoSqliteOperationStore(createNodeSqliteDriver(db1));
    const store2 = new ExpoSqliteOperationStore(createNodeSqliteDriver(db2));
    await store1.initialize();

    const makeActiveRow = (
      id: string,
      paymentStatus: ParkingSession['paymentStatus'],
    ): ParkingSession => ({
      id,
      cityId: ZARAGOZA_CITY_ID,
      providerId: 'sandbox-ops',
      adapterVersion: '0.1.0',
      mode: 'sandbox',
      environment: 'demo',
      flow: 'prepaid-with-refund',
      status: 'ACTIVE',
      paymentStatus,
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
      zoneRef: 'ESRO',
      tariffRef: 'rot',
      startedAt: '2026-12-06T11:00:00.000Z',
      confirmedEndAt: '2026-12-06T12:00:00.000Z',
      extensionPermitted: true,
      refundable: true,
      providerTicketRef: `tkt-${id}`,
      providerOperationRef: 'opref-same',
      lastSyncedAt: '2026-12-06T11:30:00.000Z',
    });

    const createActiveProvider = (
      getSessions: () => Promise<ParkingSession[]>,
    ): ParkingProvider => ({
      id: 'sandbox-ops',
      mode: 'sandbox',
      adapterVersion: '0.1.0',
      describe: async () => ({
        providerId: 'sandbox-ops',
        adapterVersion: '0.1.0',
        mode: 'sandbox',
        authMethod: 'none',
        flows: ['prepaid-with-refund'],
        capabilities: { TICKET_LOOKUP: 'verified' },
        supportsNativeIdempotency: false,
      }),
      prepare: async () => {
        throw new SdkError('UNSUPPORTED_CAPABILITY', 'Not used');
      },
      confirm: async () => {
        throw new SdkError('UNSUPPORTED_CAPABILITY', 'Not used');
      },
      getActiveSessions: async () => getSessions(),
    });

    // Subcaso A: conexión 2 cambia solo paymentStatus (mismos status, lastSyncedAt, confirmedEndAt, providerOperationRef)
    const rowA = makeActiveRow('sess-cross-a', 'BALANCE_DEDUCTED');
    await store1.saveSession(rowA);

    const pauseDeferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };

    const origSave1 = store1.saveSession.bind(store1);
    const saveEnteredA = pauseDeferred();
    const saveReleaseA = pauseDeferred();
    let activeMode: 'subA' | 'subB' = 'subA';
    store1.saveSession = async (sess, cond) => {
      if (
        activeMode === 'subA' &&
        sess.id === 'sess-cross-a' &&
        sess.status === 'EXPIRED'
      ) {
        saveEnteredA.resolve();
        await saveReleaseA.promise;
      } else if (
        activeMode === 'subB' &&
        sess.id === 'sess-cross-b' &&
        sess.status === 'EXPIRED'
      ) {
        saveEnteredB.resolve();
        await saveReleaseB.promise;
      }
      await origSave1(sess, cond);
    };

    const saveEnteredB = pauseDeferred();
    const saveReleaseB = pauseDeferred();

    const clock1 = new MutableClock('2026-12-06T12:30:00.000Z');
    const clock2 = new MutableClock('2026-12-06T11:30:00.000Z');
    const reg1 = new ProviderRegistry();
    reg1.registerParkingProvider(createActiveProvider(async () => []));
    const reg2 = new ProviderRegistry();
    reg2.registerParkingProvider(
      createActiveProvider(async () =>
        activeMode === 'subA'
          ? [makeActiveRow('sess-cross-a', 'CAPTURED')]
          : [makeActiveRow('sess-cross-b', 'BALANCE_DEDUCTED')],
      ),
    );

    const client1 = createParkingClient({
      registry: reg1,
      operationStore: store1,
      clock: clock1,
      environment: 'demo',
      bindings: [createSandboxOpsBinding()],
    });
    const client2 = createParkingClient({
      registry: reg2,
      operationStore: store2,
      clock: clock2,
      environment: 'demo',
      bindings: [createSandboxOpsBinding()],
    });

    const query1A = client1.getActiveSessions({
      cityId: ZARAGOZA_CITY_ID,
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
    });
    await saveEnteredA.promise;
    await client2.getActiveSessions({
      cityId: ZARAGOZA_CITY_ID,
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
    });
    saveReleaseA.resolve();
    await query1A;

    const afterCrossA = await store2.getSession('sess-cross-a');
    expect(afterCrossA?.status).toBe('ACTIVE');
    expect(afterCrossA?.paymentStatus).toBe('CAPTURED');

    // Subcaso B: conexión 2 corre más tarde (12:30Z) con payload idéntico y lastSyncedAt avanza bloqueando expiración en conexión 1
    activeMode = 'subB';
    await store2.saveSession({
      ...afterCrossA!,
      status: 'ENDED',
      endedAt: '2026-12-06T12:00:00.000Z',
      lastSyncedAt: '2026-12-06T12:30:00.000Z',
    });
    const rowB = makeActiveRow('sess-cross-b', 'BALANCE_DEDUCTED');
    await store1.saveSession(rowB);
    clock2.advanceBySeconds(3600); // 12:30:00Z

    const query1B = client1.getActiveSessions({
      cityId: ZARAGOZA_CITY_ID,
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
    });
    await saveEnteredB.promise;
    await client2.getActiveSessions({
      cityId: ZARAGOZA_CITY_ID,
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
    });
    saveReleaseB.resolve();
    await query1B;

    const afterCrossB = await store2.getSession('sess-cross-b');
    expect(afterCrossB?.status).toBe('ACTIVE');
    expect(afterCrossB?.lastSyncedAt).toBe('2026-12-06T12:30:00.000Z');

    db1.close();
    db2.close();
  });

  it('persists active and ended tickets across native restarts using SqliteSandboxStateStore without losing active tickets or colliding on IDs', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aparcao-restart-reg-'));
    tempDirs.push(tmpDir);
    const opsDbPath = path.join(tmpDir, 'aparcao-demo.db');
    const stateDbPath = path.join(tmpDir, 'aparcao-sandbox-state.db');

    const clock = new MutableClock('2026-12-06T10:00:00.000Z');

    // Launch 1: start an active ticket and flush real SqliteSandboxStateStore
    const opsDb1 = trackDb(new DatabaseSync(opsDbPath));
    const stateDb1 = trackDb(new DatabaseSync(stateDbPath));
    const store1 = new ExpoSqliteOperationStore(createNodeSqliteDriver(opsDb1));
    const stateStore1 = new SqliteSandboxStateStore(createNodeSqliteDriver(stateDb1));
    await Promise.all([store1.initialize(), stateStore1.initialize()]);

    const sandbox1 = new SandboxOpsProvider({
      clock,
      idGenerator: new RandomIdGenerator(),
      initialBalanceMinorUnits: 1500,
      onStateChange: (snapshot) => {
        stateStore1
          .enqueueSave(SANDBOX_OPS_PROVIDER_ID, snapshot)
          .catch(() => undefined);
      },
    });
    const reg1 = new ProviderRegistry();
    reg1.registerParkingProvider(sandbox1);
    const client1 = createParkingClient({
      registry: reg1,
      operationStore: store1,
      clock,
      idGenerator: new RandomIdGenerator(),
      environment: 'demo',
      bindings: [createSandboxOpsBinding()],
    });

    const startRes1 = await client1.startParking({
      cityId: ZARAGOZA_CITY_ID,
      zoneRef: 'ESRO',
      durationSeconds: 3600,
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
    });
    expect(startRes1.outcome.kind).toBe('confirmed');
    if (startRes1.outcome.kind !== 'confirmed' || !startRes1.outcome.session) {
      throw new Error('Expected confirmed start in launch 1');
    }
    const firstSessionId = startRes1.outcome.session.id;
    const firstTicketRef = startRes1.outcome.session.providerTicketRef!;
    await stateStore1.flush();

    opsDb1.close();
    stateDb1.close();

    // Launch 2: reopen SQLite + rehydrate via real SqliteSandboxStateStore -> active ticket survives and can be extended & stopped
    const opsDb2 = trackDb(new DatabaseSync(opsDbPath));
    const stateDb2 = trackDb(new DatabaseSync(stateDbPath));
    const store2 = new ExpoSqliteOperationStore(createNodeSqliteDriver(opsDb2));
    const stateStore2 = new SqliteSandboxStateStore(createNodeSqliteDriver(stateDb2));
    await Promise.all([store2.initialize(), stateStore2.initialize()]);

    const loaded2 = await stateStore2.load<SandboxOpsStateSnapshot>(
      SANDBOX_OPS_PROVIDER_ID,
    );
    expect(loaded2).not.toBeNull();

    const sandbox2 = new SandboxOpsProvider({
      clock,
      idGenerator: new RandomIdGenerator(),
      initialState: loaded2 ?? undefined,
      onStateChange: (snapshot) => {
        stateStore2
          .enqueueSave(SANDBOX_OPS_PROVIDER_ID, snapshot)
          .catch(() => undefined);
      },
    });
    const reg2 = new ProviderRegistry();
    reg2.registerParkingProvider(sandbox2);
    const client2 = createParkingClient({
      registry: reg2,
      operationStore: store2,
      clock,
      idGenerator: new RandomIdGenerator(),
      environment: 'demo',
      bindings: [createSandboxOpsBinding()],
    });

    expect(await client2.recoverPendingOperations()).toEqual([]);
    const activeAfterRestart = await client2.getActiveSessions({
      cityId: ZARAGOZA_CITY_ID,
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
    });
    expect(activeAfterRestart).toHaveLength(1);
    expect(activeAfterRestart[0]?.id).toBe(firstSessionId);
    expect(await client2.getBalance({ cityId: ZARAGOZA_CITY_ID })).toEqual({
      minorUnits: 1380,
      currency: 'EUR',
    });

    const extendRes = await client2.extendParking({
      cityId: ZARAGOZA_CITY_ID,
      ticketRef: firstTicketRef,
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
      durationSeconds: 900,
    });
    expect(extendRes.outcome.kind).toBe('confirmed');

    clock.advanceBySeconds(900);
    const stopRes = await client2.stopParking({
      cityId: ZARAGOZA_CITY_ID,
      ticketRef: firstTicketRef,
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
    });
    expect(stopRes.outcome.kind).toBe('confirmed');
    await stateStore2.flush();

    opsDb2.close();
    stateDb2.close();

    // Launch 3: ENDED ticket in SQLite + rehydrated sandbox -> new purchase succeeds without ID collision or CONFLICT
    const opsDb3 = trackDb(new DatabaseSync(opsDbPath));
    const stateDb3 = trackDb(new DatabaseSync(stateDbPath));
    const store3 = new ExpoSqliteOperationStore(createNodeSqliteDriver(opsDb3));
    const stateStore3 = new SqliteSandboxStateStore(createNodeSqliteDriver(stateDb3));
    await Promise.all([store3.initialize(), stateStore3.initialize()]);

    const loaded3 = await stateStore3.load<SandboxOpsStateSnapshot>(
      SANDBOX_OPS_PROVIDER_ID,
    );
    const sandbox3 = new SandboxOpsProvider({
      clock,
      idGenerator: new RandomIdGenerator(),
      initialState: loaded3 ?? undefined,
      onStateChange: (snapshot) => {
        stateStore3
          .enqueueSave(SANDBOX_OPS_PROVIDER_ID, snapshot)
          .catch(() => undefined);
      },
    });
    const reg3 = new ProviderRegistry();
    reg3.registerParkingProvider(sandbox3);
    const client3 = createParkingClient({
      registry: reg3,
      operationStore: store3,
      clock,
      idGenerator: new RandomIdGenerator(),
      environment: 'demo',
      bindings: [createSandboxOpsBinding()],
    });

    await client3.recoverPendingOperations();
    const startRes2 = await client3.startParking({
      cityId: ZARAGOZA_CITY_ID,
      zoneRef: 'ESNA',
      durationSeconds: 1800,
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
    });
    expect(startRes2.outcome.kind).toBe('confirmed');
    if (startRes2.outcome.kind !== 'confirmed' || !startRes2.outcome.session) {
      throw new Error('Expected confirmed new purchase in launch 3');
    }
    expect(startRes2.outcome.session.id).not.toBe(firstSessionId);
    await stateStore3.flush();

    opsDb3.close();
    stateDb3.close();

    // Launch 4: ENDED ticket in SQLite + fresh sandbox (missing snapshot fallback) -> RandomIdGenerator avoids ID reuse/CONFLICT
    const opsDb4 = trackDb(new DatabaseSync(opsDbPath));
    const store4 = new ExpoSqliteOperationStore(createNodeSqliteDriver(opsDb4));
    await store4.initialize();

    const sandbox4 = new SandboxOpsProvider({
      clock,
      idGenerator: new RandomIdGenerator(),
      initialBalanceMinorUnits: 1500,
    });
    const reg4 = new ProviderRegistry();
    reg4.registerParkingProvider(sandbox4);
    const client4 = createParkingClient({
      registry: reg4,
      operationStore: store4,
      clock,
      idGenerator: new RandomIdGenerator(),
      environment: 'demo',
      bindings: [createSandboxOpsBinding()],
    });

    await client4.recoverPendingOperations();
    const startRes3 = await client4.startParking({
      cityId: ZARAGOZA_CITY_ID,
      zoneRef: 'ESRO',
      durationSeconds: 1800,
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
    });
    expect(startRes3.outcome.kind).toBe('confirmed');
    if (startRes3.outcome.kind !== 'confirmed' || !startRes3.outcome.session) {
      throw new Error('Expected confirmed purchase in launch 4 without CONFLICT');
    }
    expect(startRes3.outcome.session.id).not.toBe(firstSessionId);
    expect(startRes3.outcome.session.id).not.toBe(startRes2.outcome.session.id);

    opsDb4.close();
  });

  it('rejects flush() when a SQLite sandbox state write fails and recovers on a subsequent flush() once writes succeed', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aparcao-state-fail-'));
    tempDirs.push(tmpDir);
    const stateDbPath = path.join(tmpDir, 'aparcao-sandbox-state.db');

    const db1 = trackDb(new DatabaseSync(stateDbPath));
    const baseDriver = createNodeSqliteDriver(db1);
    let failWrites = false;

    const faultDriver: SqliteDriver = {
      ...baseDriver,
      runAsync: async (source: string, params: SqliteParam[]) => {
        if (failWrites && source.includes('INSERT INTO sandbox_ops_state')) {
          throw new Error('Simulated disk I/O error during sandbox state save');
        }
        return baseDriver.runAsync(source, params);
      },
      withTransactionAsync: baseDriver.withTransactionAsync,
      withExclusiveTransactionAsync: async (
        task: (txn: SqliteExecutor) => Promise<void>,
      ) => {
        const wrappedTxn: SqliteExecutor = {
          ...baseDriver,
          runAsync: async (source: string, params: SqliteParam[]) => {
            if (failWrites && source.includes('INSERT INTO sandbox_ops_state')) {
              throw new Error('Simulated disk I/O error during sandbox state save');
            }
            return baseDriver.runAsync(source, params);
          },
        };
        await baseDriver.withTransactionAsync(() => task(wrappedTxn));
      },
    };

    const stateStore = new SqliteSandboxStateStore(faultDriver);
    await stateStore.initialize();

    const clock = new MutableClock('2026-12-06T10:00:00.000Z');
    const sandbox = new SandboxOpsProvider({
      clock,
      idGenerator: new RandomIdGenerator(),
      initialBalanceMinorUnits: 1500,
      onStateChange: (snapshot) => {
        stateStore
          .enqueueSave(SANDBOX_OPS_PROVIDER_ID, snapshot)
          .catch(() => undefined);
      },
    });
    const reg = new ProviderRegistry();
    reg.registerParkingProvider(sandbox);
    const client = createParkingClient({
      registry: reg,
      operationStore: new ExpoSqliteOperationStore(
        createNodeSqliteDriver(trackDb(new DatabaseSync(':memory:'))),
      ),
      clock,
      idGenerator: new RandomIdGenerator(),
      environment: 'demo',
      bindings: [createSandboxOpsBinding()],
    });
    await (
      client.orchestrator as unknown as {
        operationStore: ExpoSqliteOperationStore;
      }
    ).operationStore.initialize();

    // Persist initial state cleanly (balance 1380 after 120c start)
    const start1 = await client.startParking({
      cityId: ZARAGOZA_CITY_ID,
      zoneRef: 'ESRO',
      durationSeconds: 3600,
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
    });
    expect(start1.outcome.kind).toBe('confirmed');
    await stateStore.flush();

    // Inject write failure during stop -> flush() MUST reject rather than silently succeeding
    failWrites = true;
    const stopRes = await client.stopParking({
      cityId: ZARAGOZA_CITY_ID,
      ticketRef:
        start1.outcome.kind === 'confirmed'
          ? start1.outcome.session!.providerTicketRef!
          : '',
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
    });
    expect(stopRes.outcome.kind).toBe('confirmed');

    await expect(stateStore.flush()).rejects.toMatchObject({ code: 'CONFLICT' });

    // A fresh reader before recovery still sees the older persisted snapshot (1380)
    const dbReaderBefore = trackDb(new DatabaseSync(stateDbPath));
    const readerBefore = new SqliteSandboxStateStore(createNodeSqliteDriver(dbReaderBefore));
    const snapBefore = await readerBefore.load<SandboxOpsStateSnapshot>(
      SANDBOX_OPS_PROVIDER_ID,
    );
    expect(snapBefore?.balanceMinorUnits).toBe(1380);
    dbReaderBefore.close();

    // Clear write failure -> subsequent flush() retries desired snapshot and persists updated balance (1500)
    failWrites = false;
    await stateStore.flush();

    const dbReaderAfter = trackDb(new DatabaseSync(stateDbPath));
    const readerAfter = new SqliteSandboxStateStore(createNodeSqliteDriver(dbReaderAfter));
    const snapAfter = await readerAfter.load<SandboxOpsStateSnapshot>(
      SANDBOX_OPS_PROVIDER_ID,
    );
    expect(snapAfter?.balanceMinorUnits).toBe(1500);
    expect(snapAfter?.sessions[0]?.session.status).toBe('ENDED');

    dbReaderAfter.close();
    db1.close();
  });

  it('rejects flush() when SQLite COMMIT fails after a successful UPDATE and recovers on subsequent flush()', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aparcao-commit-fail-'));
    tempDirs.push(tmpDir);
    const stateDbPath = path.join(tmpDir, 'aparcao-sandbox-state.db');

    const db1 = trackDb(new DatabaseSync(stateDbPath));
    const baseDriver = createNodeSqliteDriver(db1);
    let failNextCommit = false;

    const commitFaultDriver: SqliteDriver = {
      ...baseDriver,
      withTransactionAsync: async (task: () => Promise<void>) => {
        db1.exec('BEGIN');
        try {
          await task();
          if (failNextCommit) {
            throw new Error('Simulated SQLite COMMIT failure');
          }
          db1.exec('COMMIT');
        } catch (error) {
          if (db1.isTransaction) {
            db1.exec('ROLLBACK');
          }
          throw error;
        }
      },
      withExclusiveTransactionAsync: async (
        task: (txn: SqliteExecutor) => Promise<void>,
      ) => {
        db1.exec('BEGIN');
        try {
          await task(baseDriver);
          if (failNextCommit) {
            throw new Error('Simulated SQLite COMMIT failure');
          }
          db1.exec('COMMIT');
        } catch (error) {
          if (db1.isTransaction) {
            db1.exec('ROLLBACK');
          }
          throw error;
        }
      },
    };

    const stateStore = new SqliteSandboxStateStore(commitFaultDriver);
    await stateStore.initialize();

    const clock = new MutableClock('2026-12-06T10:00:00.000Z');
    const sandbox = new SandboxOpsProvider({
      clock,
      idGenerator: new RandomIdGenerator(),
      initialBalanceMinorUnits: 1500,
      onStateChange: (snapshot) => {
        stateStore
          .enqueueSave(SANDBOX_OPS_PROVIDER_ID, snapshot)
          .catch(() => undefined);
      },
    });
    const reg = new ProviderRegistry();
    reg.registerParkingProvider(sandbox);
    const opStore = new ExpoSqliteOperationStore(
      createNodeSqliteDriver(trackDb(new DatabaseSync(':memory:'))),
    );
    await opStore.initialize();
    const client = createParkingClient({
      registry: reg,
      operationStore: opStore,
      clock,
      idGenerator: new RandomIdGenerator(),
      environment: 'demo',
      bindings: [createSandboxOpsBinding()],
    });

    // Persist initial state (balance 1380)
    const startRes = await client.startParking({
      cityId: ZARAGOZA_CITY_ID,
      zoneRef: 'ESRO',
      durationSeconds: 3600,
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
    });
    expect(startRes.outcome.kind).toBe('confirmed');
    await stateStore.flush();

    // Fail COMMIT on next transaction after UPDATE executes and rolls back
    failNextCommit = true;
    const stopRes = await client.stopParking({
      cityId: ZARAGOZA_CITY_ID,
      ticketRef:
        startRes.outcome.kind === 'confirmed'
          ? startRes.outcome.session!.providerTicketRef!
          : '',
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
    });
    expect(stopRes.outcome.kind).toBe('confirmed');

    // flush() MUST still reject (because COMMIT failed & retry also fails on COMMIT)
    await expect(stateStore.flush()).rejects.toMatchObject({ code: 'CONFLICT' });

    // Disk state was rolled back to 1380
    const dbReaderBefore = trackDb(new DatabaseSync(stateDbPath));
    const readerBefore = new SqliteSandboxStateStore(
      createNodeSqliteDriver(dbReaderBefore),
    );
    expect(
      (
        await readerBefore.load<SandboxOpsStateSnapshot>(
          SANDBOX_OPS_PROVIDER_ID,
        )
      )?.balanceMinorUnits,
    ).toBe(1380);
    dbReaderBefore.close();

    // Clear commit fault -> next flush() retries and commits balance 1500
    failNextCommit = false;
    await stateStore.flush();

    const dbReaderAfter = trackDb(new DatabaseSync(stateDbPath));
    const readerAfter = new SqliteSandboxStateStore(
      createNodeSqliteDriver(dbReaderAfter),
    );
    const snapAfter = await readerAfter.load<SandboxOpsStateSnapshot>(
      SANDBOX_OPS_PROVIDER_ID,
    );
    expect(snapAfter?.balanceMinorUnits).toBe(1500);
    expect(snapAfter?.sessions[0]?.session.status).toBe('ENDED');

    dbReaderAfter.close();
    db1.close();
  });
});
