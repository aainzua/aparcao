import { describe, expect, it } from 'vitest';
import {
  InMemoryOperationStore,
  MutableClock,
  ProviderRegistry,
  SequentialIdGenerator,
  createParkingClient,
  type ExternalAction,
} from '@aparcao/parking-sdk';
import {
  DEFAULT_ZARAGOZA_VEHICLE,
  SANDBOX_MAP_PROVIDER_ID,
  SANDBOX_OPS_PROVIDER_ID,
  SandboxMapProvider,
  SandboxOpsProvider,
  ZARAGOZA_CITY_ID,
  createSandboxOpsBinding,
} from '../src/index';

function setupSandboxClient(options: {
  initialBalanceMinorUnits?: number;
  initialClockIso?: string;
} = {}) {
  const clock = new MutableClock(
    options.initialClockIso ?? '2026-12-06T12:00:00.000Z',
  );
  const store = new InMemoryOperationStore();
  const registry = new ProviderRegistry();
  const sandboxOps = new SandboxOpsProvider({
    clock,
    idGenerator: new SequentialIdGenerator('ops'),
    initialBalanceMinorUnits: options.initialBalanceMinorUnits ?? 1500,
  });
  const sandboxMap = new SandboxMapProvider();
  registry.registerParkingProvider(sandboxOps);
  registry.registerMapProvider(sandboxMap);

  const client = createParkingClient({
    registry,
    operationStore: store,
    clock,
    idGenerator: new SequentialIdGenerator('sdk'),
    environment: 'demo',
    bindings: [createSandboxOpsBinding()],
  });

  return { clock, store, sandboxOps, sandboxMap, client };
}

describe('@aparcao/provider-sandbox orchestrator integration', () => {
  it('runs complete UI flow: getParkingOptions -> start -> extend -> previewStop -> stop with exact balance, refund and receipt', async () => {
    const { clock, sandboxOps, client } = setupSandboxClient({
      initialBalanceMinorUnits: 1500,
    });

    expect(client.getMapProvider(SANDBOX_MAP_PROVIDER_ID)).toBeDefined();
    const balance0 = await client.getBalance({ cityId: ZARAGOZA_CITY_ID });
    expect(balance0.minorUnits).toBe(1500);

    // 1. Opciones para ESRO (120 cents/h, pasos de 15 min)
    const options = await client.getParkingOptions({
      cityId: ZARAGOZA_CITY_ID,
      zoneRef: 'ESRO',
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
    });
    expect(options.kind).toBe('prepared');
    if (options.kind !== 'prepared') {
      throw new Error('Expected prepared options');
    }
    const step30m = options.prepared.timeSteps?.find(
      (s) => s.durationSeconds === 1800,
    );
    expect(step30m?.cost.minorUnits).toBe(60);

    // 2. Iniciar aparcamiento con el paso seleccionado
    const startRes = await client.startParking({
      cityId: ZARAGOZA_CITY_ID,
      prepared: options.prepared,
      selectedStep: step30m,
    });
    expect(startRes.outcome.kind).toBe('confirmed');
    expect(startRes.operation.status).toBe('ACTIVE');
    expect((await client.getBalance({ cityId: ZARAGOZA_CITY_ID })).minorUnits).toBe(
      1440,
    );

    const activeSessions = await client.getActiveSessions({
      cityId: ZARAGOZA_CITY_ID,
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
    });
    expect(activeSessions).toHaveLength(1);
    const ticketRef = activeSessions[0]!.providerTicketRef!;

    // 3. Ampliar 15 minutos (+30 cents -> total 90 cents pagados)
    const extendRes = await client.extendParking({
      cityId: ZARAGOZA_CITY_ID,
      ticketRef,
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
      durationSeconds: 900,
    });
    expect(extendRes.outcome.kind).toBe('confirmed');
    expect(extendRes.operation.status).toBe('ACTIVE');
    expect((await client.getBalance({ cityId: ZARAGOZA_CITY_ID })).minorUnits).toBe(
      1410,
    );

    // 4. Avanzar 15m 30s (930s -> ceil(930*120/3600) = 31 cents consumidos, 59 cents reembolso)
    clock.advanceBySeconds(930);
    const stopPreview = await client.previewStop({
      cityId: ZARAGOZA_CITY_ID,
      ticketRef,
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
    });
    expect(stopPreview.kind).toBe('prepared');
    if (stopPreview.kind !== 'prepared') {
      throw new Error('Expected prepared stop preview');
    }
    expect(stopPreview.prepared.quote?.total.minorUnits).toBe(31);
    expect(stopPreview.prepared.quote?.refund?.minorUnits).toBe(59);

    const stopRes = await client.stopParking({
      cityId: ZARAGOZA_CITY_ID,
      prepared: stopPreview.prepared,
    });
    expect(stopRes.outcome.kind).toBe('confirmed');
    expect(stopRes.operation.status).toBe('ENDED');
    expect(stopRes.operation.paymentStatus).toBe('REFUNDED');
    expect((await client.getBalance({ cityId: ZARAGOZA_CITY_ID })).minorUnits).toBe(
      1469,
    );

    const receipt = await client.getReceipt({
      cityId: ZARAGOZA_CITY_ID,
      providerTicketRef: ticketRef,
    });
    expect(receipt.total.minorUnits).toBe(31);

    const localSessions = await client.getLocalSessions();
    expect(localSessions).toHaveLength(1);
    expect(localSessions[0]?.status).toBe('ENDED');
    expect(localSessions[0]?.settlement?.refundedAmount?.minorUnits).toBe(59);

    // 5. Multas, plazas libres y recarga simulada Redsys
    const spaces = await client.getFreeSpaces({
      cityId: ZARAGOZA_CITY_ID,
      coordinates: [-0.8809, 41.6516],
      radiusMinutes: 5,
    });
    expect(spaces.length).toBeGreaterThan(0);

    const notices = await client.listNotices({
      cityId: ZARAGOZA_CITY_ID,
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
    });
    expect(notices.some((n) => n.noticeRef === 'DEN-ZGZ-DEMO-001')).toBe(true);

    const noticePreview = await client.previewCancelNotice({
      cityId: ZARAGOZA_CITY_ID,
      noticeRef: 'DEN-ZGZ-DEMO-001',
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
    });
    expect(noticePreview.kind).toBe('prepared');
    const cancelRes = await client.cancelNotice({
      cityId: ZARAGOZA_CITY_ID,
      noticeRef: 'DEN-ZGZ-DEMO-001',
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
    });
    expect(cancelRes.outcome.kind).toBe('confirmed');
    expect((await client.getBalance({ cityId: ZARAGOZA_CITY_ID })).minorUnits).toBe(
      1169,
    );

    const recharge = await client.startRecharge({
      cityId: ZARAGOZA_CITY_ID,
      amount: { minorUnits: 500, currency: 'EUR' },
    });
    expect(recharge.providerId).toBe(SANDBOX_OPS_PROVIDER_ID);
    const action: ExternalAction = recharge.action;
    expect(action.kind).toBe('form_post');
    if (action.kind === 'form_post') {
      sandboxOps.completeSimulatedRecharge(action.fields['Ds_Order']!);
    }
    expect((await client.getBalance({ cityId: ZARAGOZA_CITY_ID })).minorUnits).toBe(
      1669,
    );
  });

  it('recovers timeout-after-execute and timeout-before-execute on start, extend and stop without duplicating confirm calls', async () => {
    const { clock, sandboxOps, client } = setupSandboxClient({
      initialBalanceMinorUnits: 1500,
    });

    // 1. timeout-before-execute en start -> primero still_unknown; tras expirar quote + skewMs -> safeToRetry: true, saldo intacto, 1 confirm
    sandboxOps.injectFault({
      kind: 'timeout-before-execute',
      target: 'confirm',
      intentKind: 'start',
    });
    const startBefore = await client.startParking({
      cityId: ZARAGOZA_CITY_ID,
      zoneRef: 'ESRO',
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
      durationSeconds: 3600,
    });
    expect(startBefore.operation.status).toBe('UNKNOWN');

    const recBeforeExpiry = await client.recoverPendingOperations();
    expect(recBeforeExpiry[0]?.resolution).toBe('still_unknown');
    expect(recBeforeExpiry[0]?.safeToRetry).toBe(false);

    clock.advanceBySeconds(361);
    const rec1 = await client.recoverPendingOperations();
    expect(rec1).toHaveLength(1);
    expect(rec1[0]?.resolution).toBe('reconciled_not_executed');
    expect(rec1[0]?.safeToRetry).toBe(true);
    expect(rec1[0]?.operation.status).toBe('REJECTED');
    expect(sandboxOps.getCallCounts().confirm).toBe(1);
    expect((await client.getBalance({ cityId: ZARAGOZA_CITY_ID })).minorUnits).toBe(
      1500,
    );

    // 2. timeout-after-execute en start -> reconcilia a ACTIVE sin segundo confirm
    sandboxOps.injectFault({
      kind: 'timeout-after-execute',
      target: 'confirm',
      intentKind: 'start',
    });
    const startAfter = await client.startParking({
      cityId: ZARAGOZA_CITY_ID,
      zoneRef: 'ESRO',
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
      durationSeconds: 3600,
    });
    expect(startAfter.operation.status).toBe('UNKNOWN');

    const rec2 = await client.recoverPendingOperations();
    expect(rec2[0]?.resolution).toBe('reconciled_confirmed');
    expect(rec2[0]?.operation.status).toBe('ACTIVE');
    expect(sandboxOps.getCallCounts().confirm).toBe(2);
    expect((await client.getBalance({ cityId: ZARAGOZA_CITY_ID })).minorUnits).toBe(
      1380,
    );

    const ticketRef = rec2[0]!.session!.providerTicketRef!;

    // 3. timeout-before-execute en extend -> tras expirar quote vuelve a ACTIVE y permite reintento
    sandboxOps.injectFault({
      kind: 'timeout-before-execute',
      target: 'confirm',
      intentKind: 'extend',
    });
    await client.extendParking({
      cityId: ZARAGOZA_CITY_ID,
      ticketRef,
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
      durationSeconds: 900,
    });
    clock.advanceBySeconds(361);
    const rec3 = await client.recoverPendingOperations();
    expect(rec3[0]?.resolution).toBe('reconciled_not_executed');
    expect(rec3[0]?.safeToRetry).toBe(true);
    expect((await client.getLocalSessions({ activeOnly: true }))[0]?.status).toBe(
      'ACTIVE',
    );

    // 4. timeout-after-execute en extend -> reconcilia confirmación y suma saldo
    sandboxOps.injectFault({
      kind: 'timeout-after-execute',
      target: 'confirm',
      intentKind: 'extend',
    });
    await client.extendParking({
      cityId: ZARAGOZA_CITY_ID,
      ticketRef,
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
      durationSeconds: 900,
    });
    const rec4 = await client.recoverPendingOperations();
    expect(rec4[0]?.resolution).toBe('reconciled_confirmed');
    expect(rec4[0]?.operation.status).toBe('ACTIVE');
    expect((await client.getBalance({ cityId: ZARAGOZA_CITY_ID })).minorUnits).toBe(
      1350,
    );

    // 5. timeout-after-execute en stop tras 361s + 900s = 1261s -> ceil(1261*120/3600) = 43c consumidos, 107c reembolso
    clock.advanceBySeconds(900);
    sandboxOps.injectFault({
      kind: 'timeout-after-execute',
      target: 'confirm',
      intentKind: 'stop',
    });
    await client.stopParking({
      cityId: ZARAGOZA_CITY_ID,
      ticketRef,
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
    });
    const rec5 = await client.recoverPendingOperations();
    expect(rec5[0]?.resolution).toBe('reconciled_confirmed');
    expect(rec5[0]?.operation.status).toBe('ENDED');
    expect(rec5[0]?.operation.paymentStatus).toBe('REFUNDED');
    expect(rec5[0]?.session?.status).toBe('ENDED');
    expect(rec5[0]?.session?.settlement?.refundedAmount?.minorUnits).toBe(107);
    expect((await client.getBalance({ cityId: ZARAGOZA_CITY_ID })).minorUnits).toBe(
      1457,
    );
    expect(sandboxOps.getCallCounts().confirm).toBe(5);
  });

  it('handles price-changed (QUOTE_EXPIRED) and INSUFFICIENT_BALANCE cleanly', async () => {
    const { sandboxOps, client } = setupSandboxClient({
      initialBalanceMinorUnits: 50,
    });

    const insufficientRes = await client.startParking({
      cityId: ZARAGOZA_CITY_ID,
      zoneRef: 'ESRO',
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
      durationSeconds: 3600,
    });
    expect(insufficientRes.outcome).toMatchObject({
      kind: 'rejected',
      code: 'INSUFFICIENT_BALANCE',
    });
    expect(insufficientRes.operation.status).toBe('REJECTED');

    const { sandboxOps: ops2, client: client2 } = setupSandboxClient({
      initialBalanceMinorUnits: 1500,
    });
    const options = await client2.getParkingOptions({
      cityId: ZARAGOZA_CITY_ID,
      zoneRef: 'ESRO',
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
    });
    if (options.kind !== 'prepared') {
      throw new Error('Expected prepared');
    }
    ops2.injectFault({
      kind: 'price-changed',
      target: 'confirm',
    });
    const priceChangedRes = await client2.startParking({
      cityId: ZARAGOZA_CITY_ID,
      prepared: options.prepared,
    });
    expect(priceChangedRes.outcome).toMatchObject({
      kind: 'rejected',
      code: 'QUOTE_EXPIRED',
    });
    expect(priceChangedRes.operation.status).toBe('REJECTED');
    expect(sandboxOps.getCallCounts().confirm).toBe(1);
  });
});
