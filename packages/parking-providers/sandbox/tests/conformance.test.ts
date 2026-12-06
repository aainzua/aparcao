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
  createFaultInjectingProvider,
  makePlateVariant,
  registerProviderConformanceSuite,
  type TestkitHarness,
  type TestkitScenarioOptions,
} from '@aparcao/provider-testkit';
import {
  DEFAULT_ZARAGOZA_VEHICLE,
  SANDBOX_OPS_PROVIDER_ID,
  SandboxOpsProvider,
  ZARAGOZA_CITY_ID,
  createSandboxOpsBinding,
} from '../src/index';

function createSandboxHarness(
  scenario?: TestkitScenarioOptions,
): TestkitHarness {
  const clock = new MutableClock(
    scenario?.initialClockIso ?? '2026-12-06T12:00:00.000Z',
  );
  const store = new InMemoryOperationStore();
  const sandboxOps = new SandboxOpsProvider({
    clock,
    idGenerator: new SequentialIdGenerator('ops'),
    initialBalanceMinorUnits: scenario?.initialBalanceMinorUnits ?? 1500,
  });
  const registry = new ProviderRegistry();
  registry.registerParkingProvider(sandboxOps);
  const binding = createSandboxOpsBinding();

  const client = createParkingClient({
    registry,
    operationStore: store,
    clock,
    idGenerator: new SequentialIdGenerator('sdk'),
    environment: 'demo',
    bindings: [binding],
    autoReconcileOnUnknown: scenario?.autoReconcileOnUnknown ?? false,
  });

  return {
    provider: sandboxOps,
    binding,
    clock,
    operationStore: store,
    registry,
    client,
    cityId: ZARAGOZA_CITY_ID,
    environment: 'demo',
    validZoneRef: 'ESRO',
    invalidZoneRef: 'ZZZZ',
    cartographicZoneId: 'sandbox:zgz:zone:esro',
    vehicle: DEFAULT_ZARAGOZA_VEHICLE,
    startDurationSeconds: 3600,
    extendDurationSeconds: 900,
    stopAdvanceSeconds: 900,
    quoteTtlAdvanceSeconds: 361,
    cancellableNoticeRef: 'DEN-ZGZ-DEMO-001',
    nonCancellableNoticeRef: 'DEN-ZGZ-DEMO-002',
    nonRefundableTariffRef: 'res',
    rechargeAmount: { minorUnits: 500, currency: 'EUR' },
    getConfirmCallCount: () => sandboxOps.getCallCounts().confirm,
    completeRecharge: (action: ExternalAction) => {
      if (action.kind !== 'form_post') {
        throw new Error(`Expected form_post action, got "${action.kind}"`);
      }
      const orderRef = action.fields['Ds_Order'];
      if (!orderRef) {
        throw new Error('Missing Ds_Order field in Redsys recharge action');
      }
      sandboxOps.completeSimulatedRecharge(orderRef);
    },
    faults: {
      injectRejectNext: (params) =>
        sandboxOps.injectFault({
          kind: 'reject-next',
          target: params.target,
          errorCode: params.code,
          ...(params.intentKind !== undefined
            ? { intentKind: params.intentKind }
            : {}),
          ...(params.providerCode !== undefined
            ? { providerCode: params.providerCode }
            : {}),
          ...(params.message !== undefined ? { message: params.message } : {}),
        }),
      injectTimeoutAfterExecute: (params) =>
        sandboxOps.injectFault({
          kind: 'timeout-after-execute',
          target: params.target,
          intentKind: params.intentKind,
          ...(params.message !== undefined ? { message: params.message } : {}),
        }),
      injectTimeoutBeforeExecute: (params) =>
        sandboxOps.injectFault({
          kind: 'timeout-before-execute',
          target: params.target,
          intentKind: params.intentKind,
          ...(params.message !== undefined ? { message: params.message } : {}),
        }),
      injectPriceChanged: () =>
        sandboxOps.injectFault({
          kind: 'price-changed',
          target: 'confirm',
        }),
      injectOffline: (params) =>
        sandboxOps.injectFault({
          kind: 'offline',
          target: params.target,
          ...(params.remainingCalls !== undefined
            ? { remainingCalls: params.remainingCalls }
            : {}),
        }),
      clearFaults: () => sandboxOps.clearFaults(),
    },
  };
}

registerProviderConformanceSuite({
  suiteName: '@aparcao/provider-sandbox SandboxOpsProvider conformance',
  createHarness: createSandboxHarness,
  insufficientBalanceMinorUnits: 50,
  extendInsufficientBalanceMinorUnits: 130,
  expectedFlows: ['prepaid-with-refund'],
  expectedNativeIdempotency: false,
  expectedCapabilities: [
    'TIME_STEPS',
    'START',
    'EXTEND',
    'STOP_PREVIEW',
    'STOP',
    'TICKET_LOOKUP',
    'OPERATION_LOOKUP',
    'RECEIPT',
    'BALANCE',
    'RECHARGE',
    'PROVIDER_VEHICLES',
    'FREE_SPACES',
    'LIST_NOTICES',
    'CANCEL_NOTICE',
  ],
});

describe('@aparcao/provider-sandbox testkit spy & anti-duplication checks', () => {
  it('reconciles timeout-after-execute through createFaultInjectingProvider and rejects post-recovery duplicate start attempts', async () => {
    const clock = new MutableClock('2026-12-06T12:00:00.000Z');
    const store = new InMemoryOperationStore();
    const inner = new SandboxOpsProvider({
      clock,
      idGenerator: new SequentialIdGenerator('ops'),
      initialBalanceMinorUnits: 1500,
    });
    const spy = createFaultInjectingProvider(inner);
    const registry = new ProviderRegistry();
    registry.registerParkingProvider(spy.provider);

    const client = createParkingClient({
      registry,
      operationStore: store,
      clock,
      idGenerator: new SequentialIdGenerator('sdk'),
      environment: 'demo',
      bindings: [createSandboxOpsBinding()],
      autoReconcileOnUnknown: false,
    });

    spy.injectFault({
      kind: 'timeout-after-execute',
      target: 'confirm',
      intentKind: 'start',
    });

    const unknownStart = await client.startParking({
      cityId: ZARAGOZA_CITY_ID,
      zoneRef: 'ESRO',
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
      durationSeconds: 3600,
    });
    expect(unknownStart.outcome.kind).toBe('unknown');
    expect(unknownStart.operation.status).toBe('UNKNOWN');
    expect(spy.getCallCounts().confirm).toBe(1);
    expect(inner.getCallCounts().confirm).toBe(1);

    const recovered = await client.recoverPendingOperations();
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.resolution).toBe('reconciled_confirmed');
    expect(recovered[0]?.safeToRetry).toBe(false);
    expect(recovered[0]?.operation.status).toBe('ACTIVE');
    expect(spy.getCallCounts().confirm).toBe(1);
    expect(inner.getCallCounts().confirm).toBe(1);

    // Even after reconciliation finishes, starting a duplicate session with a plate variant is rejected
    const dupRes = await client.startParking({
      cityId: ZARAGOZA_CITY_ID,
      zoneRef: 'ESRO',
      vehicle: {
        ...DEFAULT_ZARAGOZA_VEHICLE,
        plate: makePlateVariant(DEFAULT_ZARAGOZA_VEHICLE.plate),
      },
      durationSeconds: 3600,
    });
    expect(dupRes.outcome).toMatchObject({
      kind: 'rejected',
      code: 'CONFLICT',
      providerCode: 'OPS_ACTIVE_SESSION_EXISTS',
    });
    expect(dupRes.operation.status).toBe('REJECTED');

    const active = await client.getActiveSessions({
      cityId: ZARAGOZA_CITY_ID,
      vehicle: DEFAULT_ZARAGOZA_VEHICLE,
    });
    expect(active).toHaveLength(1);
    expect(active[0]?.providerId).toBe(SANDBOX_OPS_PROVIDER_ID);
    expect(
      (await client.getBalance({ cityId: ZARAGOZA_CITY_ID })).minorUnits,
    ).toBe(1380);
  });
});
