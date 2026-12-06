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
  createParkingClient,
  type ParkingClient,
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

function createTempDbPair(prefix: string): {
  readonly opsDbPath: string;
  readonly stateDbPath: string;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return {
    opsDbPath: path.join(dir, 'aparcao-demo.db'),
    stateDbPath: path.join(dir, 'aparcao-sandbox-state.db'),
  };
}

afterEach(() => {
  for (const db of openDbs.splice(0, openDbs.length)) {
    try {
      db.close();
    } catch {
      // Ignore already-closed handles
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
    db.exec('BEGIN IMMEDIATE');
    try {
      await task();
      db.exec('COMMIT');
    } catch (error) {
      try {
        if (db.isTransaction) {
          db.exec('ROLLBACK');
        }
      } catch {
        // Ignore rollback if SQLite already reverted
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

interface DualSqliteRuntime {
  readonly opStore: ExpoSqliteOperationStore;
  readonly stateStore: SqliteSandboxStateStore;
  readonly sandboxOps: SandboxOpsProvider;
  readonly client: ParkingClient;
  close(): Promise<void>;
}

async function openDualSqliteRuntime(params: {
  readonly opsDbPath: string;
  readonly stateDbPath: string;
  readonly clock: MutableClock;
  readonly autoReconcileOnUnknown: boolean;
  readonly initialBalanceMinorUnits?: number | undefined;
}): Promise<DualSqliteRuntime> {
  const opsDb = trackDb(new DatabaseSync(params.opsDbPath));
  const stateDb = trackDb(new DatabaseSync(params.stateDbPath));
  const opStore = new ExpoSqliteOperationStore(createNodeSqliteDriver(opsDb));
  const stateStore = new SqliteSandboxStateStore(
    createNodeSqliteDriver(stateDb),
  );
  await Promise.all([opStore.initialize(), stateStore.initialize()]);

  const initialState =
    (await stateStore.load<SandboxOpsStateSnapshot>(SANDBOX_OPS_PROVIDER_ID)) ??
    undefined;

  const sandboxOps = new SandboxOpsProvider({
    clock: params.clock,
    idGenerator: new RandomIdGenerator(),
    initialBalanceMinorUnits: params.initialBalanceMinorUnits ?? 1500,
    ...(initialState !== undefined ? { initialState } : {}),
    onStateChange: (snapshot) => {
      stateStore
        .enqueueSave(SANDBOX_OPS_PROVIDER_ID, snapshot)
        .catch(() => undefined);
    },
  });

  const registry = new ProviderRegistry();
  registry.registerParkingProvider(sandboxOps);

  const client = createParkingClient({
    registry,
    operationStore: opStore,
    clock: params.clock,
    idGenerator: new RandomIdGenerator(),
    environment: 'demo',
    bindings: [createSandboxOpsBinding()],
    autoReconcileOnUnknown: params.autoReconcileOnUnknown,
  });

  return {
    opStore,
    stateStore,
    sandboxOps,
    client,
    close: async () => {
      await stateStore.flush();
      opsDb.close();
      stateDb.close();
    },
  };
}

describe('@aparcao/sdk-react-native S1-08 dual-SQLite end-to-end scenarios', () => {
  it('completes full success lifecycle (start -> extend -> STOP_PREVIEW -> stop) across dual-SQLite cold restarts', async () => {
    const { opsDbPath, stateDbPath } = createTempDbPair('aparcao-s108-ok-');
    const clock = new MutableClock('2026-12-06T10:00:00.000Z');

    // Launch 1: start 1h in ESRO (120c -> balance 1380c)
    const run1 = await openDualSqliteRuntime({
      opsDbPath,
      stateDbPath,
      clock,
      autoReconcileOnUnknown: true,
      initialBalanceMinorUnits: 1500,
    });
    const options = await run1.client.getParkingOptions({
      cityId: ZARAGOZA_CITY_ID,
      zoneRef: 'ESRO',
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
    });
    expect(options.kind).toBe('prepared');
    if (options.kind !== 'prepared') {
      throw new Error('Expected prepared start options');
    }
    const step1h = options.prepared.timeSteps?.find(
      (s) => s.durationSeconds === 3600,
    );
    const startRes = await run1.client.startParking({
      cityId: ZARAGOZA_CITY_ID,
      prepared: options.prepared,
      selectedStep: step1h,
    });
    expect(startRes.outcome.kind).toBe('confirmed');
    expect(startRes.operation.status).toBe('ACTIVE');
    if (startRes.outcome.kind !== 'confirmed' || !startRes.outcome.session) {
      throw new Error('Expected confirmed start outcome with session');
    }
    const startOpId = startRes.operation.id;
    const startSessionId = startRes.outcome.session.id;
    const startEndAt = startRes.outcome.session.confirmedEndAt;
    const ticketRef = startRes.outcome.session.providerTicketRef!;
    await run1.close();

    // Launch 2: assert persisted SQLite session & operation BEFORE querying provider, then extend 15 min (+30c -> balance 1350c)
    const run2 = await openDualSqliteRuntime({
      opsDbPath,
      stateDbPath,
      clock,
      autoReconcileOnUnknown: true,
    });
    expect(await run2.opStore.getSession(startSessionId)).toMatchObject({
      id: startSessionId,
      status: 'ACTIVE',
      paymentStatus: 'BALANCE_DEDUCTED',
      confirmedEndAt: startEndAt,
    });
    expect(await run2.opStore.getOperation(startOpId)).toMatchObject({
      id: startOpId,
      status: 'ACTIVE',
      paymentStatus: 'BALANCE_DEDUCTED',
    });
    const localBeforeRun2Provider = await run2.client.getLocalSessions({
      activeOnly: true,
    });
    expect(localBeforeRun2Provider).toHaveLength(1);
    expect(localBeforeRun2Provider[0]?.id).toBe(startSessionId);

    expect(await run2.client.recoverPendingOperations()).toEqual([]);
    const active2 = await run2.client.getActiveSessions({
      cityId: ZARAGOZA_CITY_ID,
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
    });
    expect(active2).toHaveLength(1);
    expect(active2[0]?.id).toBe(startSessionId);

    const extRes = await run2.client.extendParking({
      cityId: ZARAGOZA_CITY_ID,
      ticketRef,
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
      durationSeconds: 900,
    });
    expect(extRes.outcome.kind).toBe('confirmed');
    expect(extRes.operation.status).toBe('ACTIVE');
    if (extRes.outcome.kind !== 'confirmed' || !extRes.outcome.session) {
      throw new Error('Expected confirmed extend outcome with session');
    }
    const extendOpId = extRes.operation.id;
    const extendedEndAt = extRes.outcome.session.confirmedEndAt;
    expect(
      (await run2.client.getBalance({ cityId: ZARAGOZA_CITY_ID })).minorUnits,
    ).toBe(1350);
    await run2.close();

    // Launch 3: assert extended session & operation in SQLite BEFORE provider calls, then advance 15 min -> previewStop -> stop
    const run3 = await openDualSqliteRuntime({
      opsDbPath,
      stateDbPath,
      clock,
      autoReconcileOnUnknown: true,
    });
    expect(await run3.opStore.getSession(startSessionId)).toMatchObject({
      id: startSessionId,
      status: 'ACTIVE',
      paymentStatus: 'BALANCE_DEDUCTED',
      confirmedEndAt: extendedEndAt,
    });
    expect(await run3.opStore.getOperation(extendOpId)).toMatchObject({
      id: extendOpId,
      status: 'ACTIVE',
      paymentStatus: 'BALANCE_DEDUCTED',
    });

    clock.advanceBySeconds(900);
    const stopPreview = await run3.client.previewStop({
      cityId: ZARAGOZA_CITY_ID,
      ticketRef,
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
    });
    expect(stopPreview.kind).toBe('prepared');
    if (stopPreview.kind !== 'prepared') {
      throw new Error('Expected prepared stop preview');
    }
    expect(stopPreview.prepared.quote?.total.minorUnits).toBe(30);
    expect(stopPreview.prepared.quote?.refund?.minorUnits).toBe(120);

    const stopRes = await run3.client.stopParking({
      cityId: ZARAGOZA_CITY_ID,
      prepared: stopPreview.prepared,
    });
    expect(stopRes.outcome.kind).toBe('confirmed');
    expect(stopRes.operation.status).toBe('ENDED');
    expect(stopRes.operation.paymentStatus).toBe('REFUNDED');
    const stopOpId = stopRes.operation.id;
    await run3.close();

    // Launch 4: assert ENDED + REFUNDED session & operation in SQLite BEFORE querying provider
    const run4 = await openDualSqliteRuntime({
      opsDbPath,
      stateDbPath,
      clock,
      autoReconcileOnUnknown: true,
    });
    expect(await run4.opStore.getSession(startSessionId)).toMatchObject({
      id: startSessionId,
      status: 'ENDED',
      paymentStatus: 'REFUNDED',
      settlement: {
        settledAmount: { minorUnits: 30, currency: 'EUR' },
        refundedAmount: { minorUnits: 120, currency: 'EUR' },
      },
    });
    expect(await run4.opStore.getOperation(stopOpId)).toMatchObject({
      id: stopOpId,
      status: 'ENDED',
      paymentStatus: 'REFUNDED',
    });
    expect(await run4.client.getLocalSessions({ activeOnly: true })).toEqual(
      [],
    );
    const allLocal = await run4.client.getLocalSessions();
    expect(allLocal).toHaveLength(1);
    expect(allLocal[0]?.id).toBe(startSessionId);
    expect(allLocal[0]?.status).toBe('ENDED');
    expect(allLocal[0]?.settlement?.refundedAmount?.minorUnits).toBe(120);
    expect(await run4.client.getPendingOperations()).toEqual([]);

    expect(
      (await run4.client.getBalance({ cityId: ZARAGOZA_CITY_ID })).minorUnits,
    ).toBe(1470);
    expect(
      await run4.client.getActiveSessions({
        cityId: ZARAGOZA_CITY_ID,
        vehicle: DEFAULT_ZARAGOZA_VEHICLE,
      }),
    ).toEqual([]);

    const receipt = await run4.client.getReceipt({
      cityId: ZARAGOZA_CITY_ID,
      providerTicketRef: ticketRef,
    });
    expect(receipt.total.minorUnits).toBe(30);
    await run4.close();
  });

  it('handles definitive rejections (ZONE_UNKNOWN, reject-next, QUOTE_EXPIRED) without corrupting balance or persisted active sessions', async () => {
    const { opsDbPath, stateDbPath } = createTempDbPair('aparcao-s108-rej-');
    const clock = new MutableClock('2026-12-06T12:00:00.000Z');

    const run1 = await openDualSqliteRuntime({
      opsDbPath,
      stateDbPath,
      clock,
      autoReconcileOnUnknown: false,
      initialBalanceMinorUnits: 1500,
    });

    const badZone = await run1.client.startParking({
      cityId: ZARAGOZA_CITY_ID,
      zoneRef: 'ZZZZ',
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
      durationSeconds: 3600,
    });
    expect(badZone.outcome).toMatchObject({
      kind: 'rejected',
      code: 'ZONE_UNKNOWN',
    });
    expect(badZone.operation.status).toBe('REJECTED');

    run1.sandboxOps.injectFault({
      kind: 'reject-next',
      target: 'confirm',
      intentKind: 'start',
      errorCode: 'PROVIDER_ERROR',
    });
    const rejStart = await run1.client.startParking({
      cityId: ZARAGOZA_CITY_ID,
      zoneRef: 'ESRO',
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
      durationSeconds: 3600,
    });
    expect(rejStart.outcome).toMatchObject({
      kind: 'rejected',
      code: 'PROVIDER_ERROR',
    });
    expect(rejStart.operation.status).toBe('REJECTED');

    const prepOptions = await run1.client.getParkingOptions({
      cityId: ZARAGOZA_CITY_ID,
      zoneRef: 'ESRO',
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
      durationSeconds: 3600,
    });
    if (prepOptions.kind !== 'prepared') {
      throw new Error('Expected prepared start');
    }
    run1.sandboxOps.injectFault({ kind: 'price-changed', target: 'confirm' });
    const priceChanged = await run1.client.startParking({
      cityId: ZARAGOZA_CITY_ID,
      prepared: prepOptions.prepared,
    });
    expect(priceChanged.outcome).toMatchObject({
      kind: 'rejected',
      code: 'QUOTE_EXPIRED',
    });
    expect(priceChanged.operation.status).toBe('REJECTED');
    expect(
      (await run1.client.getBalance({ cityId: ZARAGOZA_CITY_ID })).minorUnits,
    ).toBe(1500);

    // Subsequent clean start succeeds
    const okStart = await run1.client.startParking({
      cityId: ZARAGOZA_CITY_ID,
      zoneRef: 'ESRO',
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
      durationSeconds: 3600,
    });
    expect(okStart.outcome.kind).toBe('confirmed');
    if (okStart.outcome.kind !== 'confirmed' || !okStart.outcome.session) {
      throw new Error('Expected confirmed start');
    }
    const okStartOpId = okStart.operation.id;
    const okStartSessionId = okStart.outcome.session.id;
    const originalEndAt = okStart.outcome.session.confirmedEndAt;
    const ticketRef = okStart.outcome.session.providerTicketRef!;
    await run1.close();

    // Launch 2: rejections on extend & stop preserve ACTIVE session and balance
    const run2 = await openDualSqliteRuntime({
      opsDbPath,
      stateDbPath,
      clock,
      autoReconcileOnUnknown: false,
    });
    expect(await run2.opStore.getSession(okStartSessionId)).toMatchObject({
      id: okStartSessionId,
      status: 'ACTIVE',
      paymentStatus: 'BALANCE_DEDUCTED',
      confirmedEndAt: originalEndAt,
    });
    expect(await run2.opStore.getOperation(okStartOpId)).toMatchObject({
      id: okStartOpId,
      status: 'ACTIVE',
      paymentStatus: 'BALANCE_DEDUCTED',
    });

    run2.sandboxOps.injectFault({
      kind: 'reject-next',
      target: 'confirm',
      intentKind: 'extend',
      errorCode: 'PROVIDER_ERROR',
    });
    const rejExtend = await run2.client.extendParking({
      cityId: ZARAGOZA_CITY_ID,
      ticketRef,
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
      durationSeconds: 900,
    });
    expect(rejExtend.outcome).toMatchObject({
      kind: 'rejected',
      code: 'PROVIDER_ERROR',
    });
    expect(rejExtend.operation.status).toBe('REJECTED');
    const rejExtendOpId = rejExtend.operation.id;

    run2.sandboxOps.injectFault({
      kind: 'reject-next',
      target: 'confirm',
      intentKind: 'stop',
      errorCode: 'PROVIDER_ERROR',
    });
    const rejStop = await run2.client.stopParking({
      cityId: ZARAGOZA_CITY_ID,
      ticketRef,
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
    });
    expect(rejStop.outcome).toMatchObject({
      kind: 'rejected',
      code: 'PROVIDER_ERROR',
    });
    expect(rejStop.operation.status).toBe('REJECTED');
    const rejStopOpId = rejStop.operation.id;
    await run2.close();

    // Launch 3: assert SQLite session & rejected operations BEFORE provider queries
    const run3 = await openDualSqliteRuntime({
      opsDbPath,
      stateDbPath,
      clock,
      autoReconcileOnUnknown: false,
    });
    expect(await run3.opStore.getSession(okStartSessionId)).toMatchObject({
      id: okStartSessionId,
      status: 'ACTIVE',
      paymentStatus: 'BALANCE_DEDUCTED',
      confirmedEndAt: originalEndAt,
    });
    expect(await run3.opStore.getOperation(rejExtendOpId)).toMatchObject({
      id: rejExtendOpId,
      status: 'REJECTED',
    });
    expect(await run3.opStore.getOperation(rejStopOpId)).toMatchObject({
      id: rejStopOpId,
      status: 'REJECTED',
    });
    const persisted = await run3.client.getLocalSessions({ activeOnly: true });
    expect(persisted).toHaveLength(1);
    expect(persisted[0]?.id).toBe(okStartSessionId);
    expect(persisted[0]?.status).toBe('ACTIVE');
    expect(persisted[0]?.confirmedEndAt).toBe(originalEndAt);
    expect(await run3.client.getPendingOperations()).toEqual([]);
    expect(
      (await run3.client.getBalance({ cityId: ZARAGOZA_CITY_ID })).minorUnits,
    ).toBe(1380);
    await run3.close();
  });

  it('handles insufficient balance on start and extend across restarts, and recovers only after external recharge settles', async () => {
    // Subcase A: Insufficient balance on start + recharge interrupted by cold restart
    const pairA = createTempDbPair('aparcao-s108-bal-a-');
    const clockA = new MutableClock('2026-12-06T12:00:00.000Z');

    const runA1 = await openDualSqliteRuntime({
      opsDbPath: pairA.opsDbPath,
      stateDbPath: pairA.stateDbPath,
      clock: clockA,
      autoReconcileOnUnknown: true,
      initialBalanceMinorUnits: 50,
    });
    const lowStart = await runA1.client.startParking({
      cityId: ZARAGOZA_CITY_ID,
      zoneRef: 'ESRO',
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
      durationSeconds: 3600,
    });
    expect(lowStart.outcome).toMatchObject({
      kind: 'rejected',
      code: 'INSUFFICIENT_BALANCE',
    });
    expect(lowStart.operation.status).toBe('REJECTED');
    const lowStartOpId = lowStart.operation.id;
    expect(
      (await runA1.client.getBalance({ cityId: ZARAGOZA_CITY_ID })).minorUnits,
    ).toBe(50);

    const recharge = await runA1.client.startRecharge({
      cityId: ZARAGOZA_CITY_ID,
      amount: { minorUnits: 500, currency: 'EUR' },
    });
    expect(recharge.action.kind).toBe('form_post');
    const orderRef =
      recharge.action.kind === 'form_post'
        ? recharge.action.fields['Ds_Order']!
        : '';
    expect((await runA1.client.getBalance({ cityId: ZARAGOZA_CITY_ID })).minorUnits).toBe(
      50,
    );
    await runA1.close();

    // Cold restart before recharge settles -> balance stays 50c; settle recharge -> 550c -> start succeeds (430c)
    const runA2 = await openDualSqliteRuntime({
      opsDbPath: pairA.opsDbPath,
      stateDbPath: pairA.stateDbPath,
      clock: clockA,
      autoReconcileOnUnknown: true,
    });
    expect(await runA2.opStore.getOperation(lowStartOpId)).toMatchObject({
      id: lowStartOpId,
      status: 'REJECTED',
    });
    expect(await runA2.client.getLocalSessions({ activeOnly: true })).toEqual(
      [],
    );
    expect(
      (await runA2.client.getBalance({ cityId: ZARAGOZA_CITY_ID })).minorUnits,
    ).toBe(50);
    expect(runA2.sandboxOps.getPendingRecharges()).toHaveLength(1);
    expect(runA2.sandboxOps.getPendingRecharges()[0]?.completed).toBe(false);

    expect(runA2.sandboxOps.completeSimulatedRecharge(orderRef).minorUnits).toBe(
      550,
    );
    const retryStart = await runA2.client.startParking({
      cityId: ZARAGOZA_CITY_ID,
      zoneRef: 'ESRO',
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
      durationSeconds: 3600,
    });
    expect(retryStart.outcome.kind).toBe('confirmed');
    expect(retryStart.operation.status).toBe('ACTIVE');
    if (
      retryStart.outcome.kind !== 'confirmed' ||
      !retryStart.outcome.session
    ) {
      throw new Error('Expected confirmed retryStart session');
    }
    const retryStartOpId = retryStart.operation.id;
    const retryStartSessionId = retryStart.outcome.session.id;
    const retryStartEndAt = retryStart.outcome.session.confirmedEndAt;
    expect(
      (await runA2.client.getBalance({ cityId: ZARAGOZA_CITY_ID })).minorUnits,
    ).toBe(430);
    await runA2.close();

    const runA3 = await openDualSqliteRuntime({
      opsDbPath: pairA.opsDbPath,
      stateDbPath: pairA.stateDbPath,
      clock: clockA,
      autoReconcileOnUnknown: true,
    });
    expect(await runA3.opStore.getSession(retryStartSessionId)).toMatchObject({
      id: retryStartSessionId,
      status: 'ACTIVE',
      paymentStatus: 'BALANCE_DEDUCTED',
      confirmedEndAt: retryStartEndAt,
    });
    expect(await runA3.opStore.getOperation(retryStartOpId)).toMatchObject({
      id: retryStartOpId,
      status: 'ACTIVE',
      paymentStatus: 'BALANCE_DEDUCTED',
    });
    const activeA3 = await runA3.client.getLocalSessions({ activeOnly: true });
    expect(activeA3).toHaveLength(1);
    expect(activeA3[0]?.id).toBe(retryStartSessionId);
    expect(
      (await runA3.client.getBalance({ cityId: ZARAGOZA_CITY_ID })).minorUnits,
    ).toBe(430);
    await runA3.close();

    // Subcase B: Insufficient balance on extend preserves active session across restart
    const pairB = createTempDbPair('aparcao-s108-bal-b-');
    const clockB = new MutableClock('2026-12-06T12:00:00.000Z');
    const runB1 = await openDualSqliteRuntime({
      opsDbPath: pairB.opsDbPath,
      stateDbPath: pairB.stateDbPath,
      clock: clockB,
      autoReconcileOnUnknown: true,
      initialBalanceMinorUnits: 130,
    });
    const startB = await runB1.client.startParking({
      cityId: ZARAGOZA_CITY_ID,
      zoneRef: 'ESRO',
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
      durationSeconds: 3600,
    });
    expect(startB.outcome.kind).toBe('confirmed');
    if (startB.outcome.kind !== 'confirmed' || !startB.outcome.session) {
      throw new Error('Expected confirmed start');
    }
    const startBOpId = startB.operation.id;
    const startBSessionId = startB.outcome.session.id;
    const endAtB = startB.outcome.session.confirmedEndAt;
    const ticketRefB = startB.outcome.session.providerTicketRef!;
    await runB1.close();

    const runB2 = await openDualSqliteRuntime({
      opsDbPath: pairB.opsDbPath,
      stateDbPath: pairB.stateDbPath,
      clock: clockB,
      autoReconcileOnUnknown: true,
    });
    expect(await runB2.opStore.getSession(startBSessionId)).toMatchObject({
      id: startBSessionId,
      status: 'ACTIVE',
      paymentStatus: 'BALANCE_DEDUCTED',
      confirmedEndAt: endAtB,
    });
    expect(await runB2.opStore.getOperation(startBOpId)).toMatchObject({
      id: startBOpId,
      status: 'ACTIVE',
      paymentStatus: 'BALANCE_DEDUCTED',
    });

    const lowExtend = await runB2.client.extendParking({
      cityId: ZARAGOZA_CITY_ID,
      ticketRef: ticketRefB,
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
      durationSeconds: 900,
    });
    expect(lowExtend.outcome).toMatchObject({
      kind: 'rejected',
      code: 'INSUFFICIENT_BALANCE',
    });
    expect(lowExtend.operation.status).toBe('REJECTED');
    const lowExtendOpId = lowExtend.operation.id;
    await runB2.close();

    const runB3 = await openDualSqliteRuntime({
      opsDbPath: pairB.opsDbPath,
      stateDbPath: pairB.stateDbPath,
      clock: clockB,
      autoReconcileOnUnknown: true,
    });
    expect(await runB3.opStore.getSession(startBSessionId)).toMatchObject({
      id: startBSessionId,
      status: 'ACTIVE',
      paymentStatus: 'BALANCE_DEDUCTED',
      confirmedEndAt: endAtB,
    });
    expect(await runB3.opStore.getOperation(lowExtendOpId)).toMatchObject({
      id: lowExtendOpId,
      status: 'REJECTED',
    });
    const activeB = await runB3.client.getLocalSessions({ activeOnly: true });
    expect(activeB).toHaveLength(1);
    expect(activeB[0]?.id).toBe(startBSessionId);
    expect(activeB[0]?.confirmedEndAt).toBe(endAtB);
    expect(
      (await runB3.client.getBalance({ cityId: ZARAGOZA_CITY_ID })).minorUnits,
    ).toBe(10);
    await runB3.close();
  });

  it('recovers post-execution timeouts on start, extend and stop across dual-SQLite cold restarts without duplicating sessions', async () => {
    // Part A: Deferred recovery (autoReconcileOnUnknown: false) across cold restarts
    const pairA = createTempDbPair('aparcao-s108-to-def-');
    const clockA = new MutableClock('2026-12-06T12:00:00.000Z');

    // A1: start hits timeout-after-execute -> UNKNOWN -> blind retry blocked -> cold restart
    const run1 = await openDualSqliteRuntime({
      opsDbPath: pairA.opsDbPath,
      stateDbPath: pairA.stateDbPath,
      clock: clockA,
      autoReconcileOnUnknown: false,
      initialBalanceMinorUnits: 1500,
    });
    run1.sandboxOps.injectFault({
      kind: 'timeout-after-execute',
      target: 'confirm',
      intentKind: 'start',
    });
    const startUnknown = await run1.client.startParking({
      cityId: ZARAGOZA_CITY_ID,
      zoneRef: 'ESRO',
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
      durationSeconds: 3600,
    });
    expect(startUnknown.outcome.kind).toBe('unknown');
    expect(startUnknown.operation.status).toBe('UNKNOWN');
    const startUnknownOpId = startUnknown.operation.id;
    expect(run1.sandboxOps.getCallCounts().confirm).toBe(1);

    await expect(
      run1.client.startParking({
        cityId: ZARAGOZA_CITY_ID,
        zoneRef: 'ESRO',
        vehicle: { plate: ' 1234-abc ', country: 'ES' },
        durationSeconds: 3600,
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof SdkError && err.code === 'CONFLICT',
    );
    expect(run1.sandboxOps.getCallCounts().confirm).toBe(1);
    await run1.close();

    // A2: cold restart -> assert UNKNOWN persisted -> blind retry blocked -> recoverPendingOperations -> ACTIVE without confirm call
    const run2 = await openDualSqliteRuntime({
      opsDbPath: pairA.opsDbPath,
      stateDbPath: pairA.stateDbPath,
      clock: clockA,
      autoReconcileOnUnknown: false,
    });
    expect(await run2.opStore.getOperation(startUnknownOpId)).toMatchObject({
      id: startUnknownOpId,
      status: 'UNKNOWN',
      paymentStatus: 'UNKNOWN',
    });
    expect(await run2.client.getLocalSessions()).toEqual([]);
    await expect(
      run2.client.startParking({
        cityId: ZARAGOZA_CITY_ID,
        zoneRef: 'ESRO',
        vehicle: { plate: '1234abc', country: 'ES' },
        durationSeconds: 3600,
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof SdkError && err.code === 'CONFLICT',
    );
    expect(run2.sandboxOps.getCallCounts().confirm).toBe(0);

    const recStart = await run2.client.recoverPendingOperations();
    expect(recStart).toHaveLength(1);
    expect(recStart[0]?.resolution).toBe('reconciled_confirmed');
    expect(recStart[0]?.safeToRetry).toBe(false);
    expect(recStart[0]?.operation.status).toBe('ACTIVE');
    expect(run2.sandboxOps.getCallCounts().confirm).toBe(0);

    const activeStartSession = recStart[0]!.session!;
    const ticketRef = activeStartSession.providerTicketRef!;
    expect(await run2.opStore.getOperation(startUnknownOpId)).toMatchObject({
      id: startUnknownOpId,
      status: 'ACTIVE',
      paymentStatus: 'BALANCE_DEDUCTED',
    });
    expect(await run2.opStore.getSession(activeStartSession.id)).toMatchObject({
      id: activeStartSession.id,
      status: 'ACTIVE',
      paymentStatus: 'BALANCE_DEDUCTED',
    });
    expect(
      (await run2.client.getBalance({ cityId: ZARAGOZA_CITY_ID })).minorUnits,
    ).toBe(1380);

    // Post-recovery duplicate start attempt rejected by provider, never creates 2nd session
    const dupAttempt = await run2.client.startParking({
      cityId: ZARAGOZA_CITY_ID,
      zoneRef: 'ESRO',
      vehicle: { plate: ' 1234-abc ', country: 'ES' },
      durationSeconds: 3600,
    });
    expect(dupAttempt.outcome).toMatchObject({
      kind: 'rejected',
      code: 'CONFLICT',
      providerCode: 'OPS_ACTIVE_SESSION_EXISTS',
    });
    expect(
      await run2.client.getActiveSessions({
        cityId: ZARAGOZA_CITY_ID,
        vehicle: DEFAULT_ZARAGOZA_VEHICLE,
      }),
    ).toHaveLength(1);

    // A2 -> extend hits timeout-after-execute -> cold restart
    run2.sandboxOps.injectFault({
      kind: 'timeout-after-execute',
      target: 'confirm',
      intentKind: 'extend',
    });
    const extendUnknown = await run2.client.extendParking({
      cityId: ZARAGOZA_CITY_ID,
      ticketRef,
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
      durationSeconds: 900,
    });
    expect(extendUnknown.outcome.kind).toBe('unknown');
    expect(extendUnknown.operation.status).toBe('UNKNOWN');
    const extendUnknownOpId = extendUnknown.operation.id;
    await run2.close();

    // A3: cold restart -> assert EXTEND_PENDING session & UNKNOWN operation BEFORE recovery, then recover extend -> balance 1350c
    const run3 = await openDualSqliteRuntime({
      opsDbPath: pairA.opsDbPath,
      stateDbPath: pairA.stateDbPath,
      clock: clockA,
      autoReconcileOnUnknown: false,
    });
    expect(await run3.opStore.getOperation(extendUnknownOpId)).toMatchObject({
      id: extendUnknownOpId,
      status: 'UNKNOWN',
      paymentStatus: 'UNKNOWN',
    });
    expect(await run3.opStore.getSession(activeStartSession.id)).toMatchObject({
      id: activeStartSession.id,
      status: 'EXTEND_PENDING',
      confirmedEndAt: activeStartSession.confirmedEndAt,
    });
    const localBeforeRun3Rec = await run3.client.getLocalSessions();
    expect(localBeforeRun3Rec).toHaveLength(1);
    expect(localBeforeRun3Rec[0]).toMatchObject({
      id: activeStartSession.id,
      status: 'EXTEND_PENDING',
    });
    const localActiveBeforeRun3Rec = await run3.client.getLocalSessions({
      activeOnly: true,
    });
    expect(localActiveBeforeRun3Rec).toHaveLength(1);
    expect(localActiveBeforeRun3Rec[0]).toMatchObject({
      id: activeStartSession.id,
      status: 'EXTEND_PENDING',
    });

    const recExtend = await run3.client.recoverPendingOperations();
    expect(recExtend).toHaveLength(1);
    expect(recExtend[0]?.resolution).toBe('reconciled_confirmed');
    expect(recExtend[0]?.safeToRetry).toBe(false);
    expect(recExtend[0]?.operation.status).toBe('ACTIVE');
    expect(run3.sandboxOps.getCallCounts().confirm).toBe(0);
    const extendedEndAt = recExtend[0]!.session!.confirmedEndAt!;
    expect(Date.parse(extendedEndAt)).toBeGreaterThan(
      Date.parse(activeStartSession.confirmedEndAt!),
    );
    expect(await run3.opStore.getOperation(extendUnknownOpId)).toMatchObject({
      id: extendUnknownOpId,
      status: 'ACTIVE',
      paymentStatus: 'BALANCE_DEDUCTED',
    });
    expect(await run3.opStore.getSession(activeStartSession.id)).toMatchObject({
      id: activeStartSession.id,
      status: 'ACTIVE',
      confirmedEndAt: extendedEndAt,
    });
    expect(
      (await run3.client.getBalance({ cityId: ZARAGOZA_CITY_ID })).minorUnits,
    ).toBe(1350);

    // A3 -> advance 900s -> stop hits timeout-after-execute -> cold restart
    clockA.advanceBySeconds(900);
    run3.sandboxOps.injectFault({
      kind: 'timeout-after-execute',
      target: 'confirm',
      intentKind: 'stop',
    });
    const stopUnknown = await run3.client.stopParking({
      cityId: ZARAGOZA_CITY_ID,
      ticketRef,
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
    });
    expect(stopUnknown.outcome.kind).toBe('unknown');
    expect(stopUnknown.operation.status).toBe('UNKNOWN');
    const stopUnknownOpId = stopUnknown.operation.id;
    await run3.close();

    // A4: cold restart -> assert STOP_PENDING session & UNKNOWN operation BEFORE recovery, then recover stop -> ENDED + REFUNDED + 1470c
    const run4 = await openDualSqliteRuntime({
      opsDbPath: pairA.opsDbPath,
      stateDbPath: pairA.stateDbPath,
      clock: clockA,
      autoReconcileOnUnknown: false,
    });
    expect(await run4.opStore.getOperation(stopUnknownOpId)).toMatchObject({
      id: stopUnknownOpId,
      status: 'UNKNOWN',
      paymentStatus: 'UNKNOWN',
    });
    expect(await run4.opStore.getSession(activeStartSession.id)).toMatchObject({
      id: activeStartSession.id,
      status: 'STOP_PENDING',
      confirmedEndAt: extendedEndAt,
    });
    const localBeforeRun4Rec = await run4.client.getLocalSessions();
    expect(localBeforeRun4Rec).toHaveLength(1);
    expect(localBeforeRun4Rec[0]).toMatchObject({
      id: activeStartSession.id,
      status: 'STOP_PENDING',
    });
    const localActiveBeforeRun4Rec = await run4.client.getLocalSessions({
      activeOnly: true,
    });
    expect(localActiveBeforeRun4Rec).toHaveLength(1);
    expect(localActiveBeforeRun4Rec[0]).toMatchObject({
      id: activeStartSession.id,
      status: 'STOP_PENDING',
    });
    const recStop = await run4.client.recoverPendingOperations();
    expect(recStop).toHaveLength(1);
    expect(recStop[0]?.resolution).toBe('reconciled_confirmed');
    expect(recStop[0]?.safeToRetry).toBe(false);
    expect(recStop[0]?.operation.status).toBe('ENDED');
    expect(recStop[0]?.operation.paymentStatus).toBe('REFUNDED');
    expect(recStop[0]?.session?.settlement?.refundedAmount?.minorUnits).toBe(
      120,
    );
    expect(run4.sandboxOps.getCallCounts().confirm).toBe(0);
    expect(await run4.opStore.getOperation(stopUnknownOpId)).toMatchObject({
      id: stopUnknownOpId,
      status: 'ENDED',
      paymentStatus: 'REFUNDED',
    });
    expect(await run4.opStore.getSession(activeStartSession.id)).toMatchObject({
      id: activeStartSession.id,
      status: 'ENDED',
      paymentStatus: 'REFUNDED',
    });
    expect(await run4.client.getLocalSessions({ activeOnly: true })).toEqual(
      [],
    );
    expect(await run4.client.getLocalSessions()).toHaveLength(1);
    expect(
      (await run4.client.getBalance({ cityId: ZARAGOZA_CITY_ID })).minorUnits,
    ).toBe(1470);
    expect(
      await run4.client.getActiveSessions({
        cityId: ZARAGOZA_CITY_ID,
        vehicle: DEFAULT_ZARAGOZA_VEHICLE,
      }),
    ).toEqual([]);
    await run4.close();

    // Part B: Automatic reconciliation (autoReconcileOnUnknown: true, matching demo-runtime.ts)
    const pairB = createTempDbPair('aparcao-s108-to-auto-');
    const clockB = new MutableClock('2026-12-06T12:00:00.000Z');
    const autoRun1 = await openDualSqliteRuntime({
      opsDbPath: pairB.opsDbPath,
      stateDbPath: pairB.stateDbPath,
      clock: clockB,
      autoReconcileOnUnknown: true,
      initialBalanceMinorUnits: 1500,
    });
    autoRun1.sandboxOps.injectFault({
      kind: 'timeout-after-execute',
      target: 'confirm',
      intentKind: 'start',
    });
    const autoRes = await autoRun1.client.startParking({
      cityId: ZARAGOZA_CITY_ID,
      zoneRef: 'ESRO',
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
      durationSeconds: 3600,
    });
    expect(autoRes.outcome.kind).toBe('confirmed');
    expect(autoRes.reconciliation?.resolution).toBe('reconciled_confirmed');
    expect(autoRes.reconciliation?.safeToRetry).toBe(false);
    expect(autoRes.operation.status).toBe('ACTIVE');
    if (autoRes.outcome.kind !== 'confirmed' || !autoRes.outcome.session) {
      throw new Error('Expected auto-reconciled session');
    }
    const autoOpId = autoRes.operation.id;
    const autoSessionId = autoRes.outcome.session.id;
    const autoEndAt = autoRes.outcome.session.confirmedEndAt;
    expect(autoRun1.sandboxOps.getCallCounts().confirm).toBe(1);
    expect(await autoRun1.client.getPendingOperations()).toEqual([]);
    expect(
      (await autoRun1.client.getBalance({ cityId: ZARAGOZA_CITY_ID }))
        .minorUnits,
    ).toBe(1380);
    await autoRun1.close();

    // Cold restart: assert persisted session & operation BEFORE querying provider
    const autoRun2 = await openDualSqliteRuntime({
      opsDbPath: pairB.opsDbPath,
      stateDbPath: pairB.stateDbPath,
      clock: clockB,
      autoReconcileOnUnknown: true,
    });
    expect(await autoRun2.opStore.getSession(autoSessionId)).toMatchObject({
      id: autoSessionId,
      status: 'ACTIVE',
      paymentStatus: 'BALANCE_DEDUCTED',
      confirmedEndAt: autoEndAt,
    });
    expect(await autoRun2.opStore.getOperation(autoOpId)).toMatchObject({
      id: autoOpId,
      status: 'ACTIVE',
      paymentStatus: 'BALANCE_DEDUCTED',
    });
    const localAuto2 = await autoRun2.client.getLocalSessions({
      activeOnly: true,
    });
    expect(localAuto2).toHaveLength(1);
    expect(localAuto2[0]?.id).toBe(autoSessionId);

    expect(await autoRun2.client.recoverPendingOperations()).toEqual([]);
    const remoteAuto2 = await autoRun2.client.getActiveSessions({
      cityId: ZARAGOZA_CITY_ID,
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
    });
    expect(remoteAuto2).toHaveLength(1);
    expect(remoteAuto2[0]?.id).toBe(autoSessionId);
    expect(
      (await autoRun2.client.getBalance({ cityId: ZARAGOZA_CITY_ID }))
        .minorUnits,
    ).toBe(1380);
    await autoRun2.close();
  });
});
