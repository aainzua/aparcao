import { describe, expect, it } from 'vitest';
import {
  InMemoryOperationStore,
  MutableClock,
  ParkingOrchestrator,
  ProviderRegistry,
  SdkError,
  SequentialIdGenerator,
  assertValidOperationStatusTransition,
  canTransitionOperationStatus,
  canonicalizeIntent,
  computeIntentHash,
  confirmedStatusForIntent,
  createParkingClient,
  pendingStatusForIntent,
  sha256Hex,
  type ExternalNavigator,
  type HistoryEntry,
  type Logger,
  type OperationRecord,
  type OperationStore,
  type ParkingIntent,
  type ParkingNotice,
  type ParkingOutcome,
  type ParkingProvider,
  type ParkingSession,
  type PreparedOperation,
  type ProviderBinding,
  type ProviderDescriptor,
  type VehicleRef,
} from '../src/index';

const VEHICLE_A: VehicleRef = { plate: '1234 ABC', country: 'ES' };
const VEHICLE_A_VARIANT: VehicleRef = { plate: ' 1234-abc ', country: 'ES' };

function makeBinding(overrides: Partial<ProviderBinding> = {}): ProviderBinding {
  return {
    id: 'bind-zgz-demo',
    cityId: 'zaragoza',
    providerId: 'mock-provider',
    mode: 'sandbox',
    environment: 'demo',
    enabled: true,
    newSessionsEnabled: true,
    extensionsEnabled: true,
    queriesEnabled: true,
    minimumSdkVersion: '0.1.0',
    validFrom: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

function makeSession(overrides: Partial<ParkingSession> = {}): ParkingSession {
  return {
    id: 'sess-1',
    cityId: 'zaragoza',
    providerId: 'mock-provider',
    adapterVersion: '0.1.0',
    mode: 'sandbox',
    environment: 'demo',
    flow: 'prepaid-with-refund',
    status: 'ACTIVE',
    paymentStatus: 'BALANCE_DEDUCTED',
    vehicle: VEHICLE_A,
    zoneRef: 'ESRO',
    tariffRef: 'rot',
    startedAt: '2026-12-06T12:00:00.000Z',
    confirmedEndAt: '2026-12-06T13:00:00.000Z',
    extensionPermitted: true,
    refundable: true,
    providerTicketRef: 'tkt-1',
    providerOperationRef: 'opref-1',
    settlement: {
      authorizedAmount: { minorUnits: 120, currency: 'EUR' },
      capturedAmount: { minorUnits: 120, currency: 'EUR' },
      updatedAt: '2026-12-06T12:00:00.000Z',
    },
    lastSyncedAt: '2026-12-06T12:00:00.000Z',
    ...overrides,
  };
}

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createRecordingStore(): {
  store: InMemoryOperationStore;
  savedStatuses: Array<{ id: string; status: OperationRecord['status'] }>;
  failOnStatus?: OperationRecord['status'] | undefined;
} {
  const store = new InMemoryOperationStore();
  const state = {
    store,
    savedStatuses: [] as Array<{ id: string; status: OperationRecord['status'] }>,
    failOnStatus: undefined as OperationRecord['status'] | undefined,
  };

  const origSaveOp = store.saveOperation.bind(store);
  const origClaimOp = store.claimOperation.bind(store);
  const origSaveOpAndSess = store.saveOperationAndSession.bind(store);

  store.claimOperation = async (request): Promise<void> => {
    if (state.failOnStatus === request.operation.status) {
      throw new SdkError('PROVIDER_ERROR', `Simulated SQLite write failure on ${request.operation.status}`);
    }
    state.savedStatuses.push({
      id: request.operation.id,
      status: request.operation.status,
    });
    await origClaimOp(request);
  };

  store.saveOperation = async (record: OperationRecord, condition): Promise<void> => {
    if (state.failOnStatus === record.status) {
      throw new SdkError('PROVIDER_ERROR', `Simulated SQLite write failure on ${record.status}`);
    }
    await origSaveOp(record, condition);
    state.savedStatuses.push({ id: record.id, status: record.status });
  };

  store.saveOperationAndSession = async (commit): Promise<void> => {
    if (state.failOnStatus === commit.operation.status) {
      throw new SdkError('PROVIDER_ERROR', `Simulated SQLite write failure on ${commit.operation.status}`);
    }
    state.savedStatuses.push({
      id: commit.operation.id,
      status: commit.operation.status,
    });
    await origSaveOpAndSess(commit);
  };

  return state;
}

function createMockProvider(options: {
  id?: string;
  mode?: ParkingProvider['mode'];
  supportsNativeIdempotency?: boolean;
  describe?: ParkingProvider['describe'];
  prepare?: ParkingProvider['prepare'];
  confirm?: ParkingProvider['confirm'];
  lookupOperation?: ParkingProvider['lookupOperation'];
  getActiveSessions?: ParkingProvider['getActiveSessions'];
  getHistory?: ParkingProvider['getHistory'];
  listNotices?: ParkingProvider['listNotices'];
  startRecharge?: ParkingProvider['startRecharge'];
  getFreeSpaces?: ParkingProvider['getFreeSpaces'];
}): ParkingProvider {
  const id = options.id ?? 'mock-provider';
  const mode = options.mode ?? 'sandbox';
  const supportsNativeIdempotency = options.supportsNativeIdempotency ?? false;

  const capabilities: ProviderDescriptor['capabilities'] = {
    TIME_STEPS: 'verified',
    START: 'verified',
    EXTEND: 'verified',
    STOP_PREVIEW: 'verified',
    STOP: 'verified',
    CANCEL_NOTICE: 'verified',
    ...(options.getActiveSessions ? { TICKET_LOOKUP: 'verified' as const } : {}),
    ...(options.lookupOperation || options.getHistory
      ? { OPERATION_LOOKUP: 'verified' as const }
      : {}),
    ...(options.startRecharge ? { RECHARGE: 'verified' as const } : {}),
    ...(options.getFreeSpaces ? { FREE_SPACES: 'verified' as const } : {}),
    ...(options.listNotices ? { LIST_NOTICES: 'verified' as const } : {}),
  };

  const descriptor: ProviderDescriptor = {
    providerId: id,
    adapterVersion: '0.1.0',
    mode,
    authMethod: 'none',
    flows: ['prepaid-with-refund'],
    capabilities,
    supportsNativeIdempotency,
  };

  const provider: ParkingProvider = {
    id,
    mode,
    adapterVersion: '0.1.0',
    describe: options.describe ?? (async () => descriptor),
    prepare:
      options.prepare ??
      (async (intent: ParkingIntent): Promise<PreparedOperation> => {
        const amountMinor = intent.kind === 'cancel-notice' ? 300 : 120;
        return {
          operationId: 'prep-1',
          intent,
          expiresAt: '2026-12-06T12:05:00.000Z',
          quote: {
            base: { minorUnits: amountMinor, currency: 'EUR' },
            total: { minorUnits: amountMinor, currency: 'EUR' },
          },
          ...(intent.kind === 'start' || intent.kind === 'extend'
            ? {
                timeSteps: [
                  {
                    durationSeconds: 3600,
                    endAt: '2026-12-06T13:00:00.000Z',
                    cost: { minorUnits: 120, currency: 'EUR' },
                  },
                ],
              }
            : {}),
        };
      }),
    confirm:
      options.confirm ??
      (async () => ({
        kind: 'confirmed',
        session: makeSession({ providerId: id, mode }),
        providerRef: 'opref-1',
      })),
    ...(options.lookupOperation ? { lookupOperation: options.lookupOperation } : {}),
    ...(options.getActiveSessions
      ? { getActiveSessions: options.getActiveSessions }
      : {}),
    ...(options.getHistory ? { getHistory: options.getHistory } : {}),
    ...(options.listNotices ? { listNotices: options.listNotices } : {}),
    ...(options.startRecharge ? { startRecharge: options.startRecharge } : {}),
    ...(options.getFreeSpaces ? { getFreeSpaces: options.getFreeSpaces } : {}),
  };

  return provider;
}

describe('@aparcao/parking-sdk orchestrator & state machine', () => {
  it('enforces valid state-machine transitions and computes deterministic canonical SHA-256 intent hashes', () => {
    // Vectores estándar FIPS 180-4 para sha256Hex puro (incluyendo UTF-8 multibyte)
    expect(sha256Hex('')).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(sha256Hex('Zaragoza € 🚗')).toHaveLength(64);

    // Normalización canónica de matrícula y zona
    const intent1: ParkingIntent = {
      kind: 'start',
      zoneRef: ' esro ',
      vehicle: { plate: '1234 abc', country: 'es' as 'ES' },
      durationSeconds: 3600,
    };
    const intent2: ParkingIntent = {
      kind: 'start',
      zoneRef: 'ESRO',
      vehicle: { plate: '1234-ABC', country: 'ES' },
      durationSeconds: 3600,
    };
    expect(canonicalizeIntent(intent1)).toBe(canonicalizeIntent(intent2));
    expect(computeIntentHash(intent1)).toBe(computeIntentHash(intent2));
    expect(computeIntentHash(intent1)).toMatch(/^sha256:[0-9a-f]{64}$/);

    // Máquina de estados
    expect(canTransitionOperationStatus('CREATED', 'PREPARING')).toBe(true);
    expect(canTransitionOperationStatus('CONFIRM_PENDING', 'UNKNOWN')).toBe(true);
    expect(canTransitionOperationStatus('UNKNOWN', 'ACTIVE')).toBe(true);
    expect(canTransitionOperationStatus('ENDED', 'ACTIVE')).toBe(false);
    expect(canTransitionOperationStatus('ACTIVE', 'ACTIVE')).toBe(false);
    expect(canTransitionOperationStatus('ACTIVE', 'ACTIVE', { allowSame: true })).toBe(
      true,
    );
    expect(() =>
      assertValidOperationStatusTransition('REJECTED', 'ACTIVE', 'op-test'),
    ).toThrowError(SdkError);

    expect(pendingStatusForIntent(intent1)).toBe('CONFIRM_PENDING');
    expect(
      pendingStatusForIntent({
        kind: 'extend',
        ticketRef: 't1',
        vehicle: VEHICLE_A,
        durationSeconds: 900,
      }),
    ).toBe('EXTEND_PENDING');
    expect(
      pendingStatusForIntent({
        kind: 'stop',
        ticketRef: 't1',
        vehicle: VEHICLE_A,
      }),
    ).toBe('STOP_PENDING');
    expect(confirmedStatusForIntent(intent1)).toBe('ACTIVE');
    expect(
      confirmedStatusForIntent({
        kind: 'stop',
        ticketRef: 't1',
        vehicle: VEHICLE_A,
      }),
    ).toBe('ENDED');
  });

  it('persists operation CREATED -> PREPARING -> PREPARED -> CONFIRM_PENDING strictly BEFORE calling confirm and aborts mutation if persistence fails', async () => {
    const recording = createRecordingStore();
    const clock = new MutableClock('2026-12-06T12:00:00.000Z');
    const registry = new ProviderRegistry();

    let statusesAtConfirm: string[] = [];
    let confirmCalls = 0;

    const provider = createMockProvider({
      confirm: async () => {
        confirmCalls += 1;
        statusesAtConfirm = recording.savedStatuses.map((s) => s.status);
        return {
          kind: 'confirmed',
          session: makeSession(),
          providerRef: 'opref-1',
        };
      },
    });
    registry.registerParkingProvider(provider);

    const client = createParkingClient({
      registry,
      operationStore: recording.store,
      clock,
      idGenerator: new SequentialIdGenerator('sdk'),
      environment: 'demo',
      bindings: [makeBinding()],
    });

    const result = await client.startParking({
      cityId: 'zaragoza',
      zoneRef: 'ESRO',
      vehicle: VEHICLE_A,
      durationSeconds: 3600,
    });

    expect(confirmCalls).toBe(1);
    expect(statusesAtConfirm).toEqual([
      'CREATED',
      'PREPARING',
      'PREPARED',
      'CONFIRM_PENDING',
    ]);
    expect(recording.savedStatuses.map((s) => s.status)).toEqual([
      'CREATED',
      'PREPARING',
      'PREPARED',
      'CONFIRM_PENDING',
      'ACTIVE',
    ]);
    expect(result.operation.status).toBe('ACTIVE');

    // Si falla el guardado de CONFIRM_PENDING en SQLite/OperationStore, nunca llama a confirm
    const failingRecording = createRecordingStore();
    failingRecording.failOnStatus = 'CONFIRM_PENDING';
    let confirmAfterFail = 0;
    const registry2 = new ProviderRegistry();
    registry2.registerParkingProvider(
      createMockProvider({
        confirm: async () => {
          confirmAfterFail += 1;
          return { kind: 'confirmed', session: makeSession() };
        },
      }),
    );
    const orchestrator2 = new ParkingOrchestrator({
      registry: registry2,
      operationStore: failingRecording.store,
      clock,
      idGenerator: new SequentialIdGenerator('sdk2'),
      environment: 'demo',
      bindings: [makeBinding()],
    });

    await expect(
      orchestrator2.executeOperation({
        cityId: 'zaragoza',
        intent: {
          kind: 'start',
          zoneRef: 'ESRO',
          vehicle: VEHICLE_A,
          durationSeconds: 3600,
        },
      }),
    ).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
    expect(confirmAfterFail).toBe(0);
  });

  it('blocks concurrent double-tap (Promise.all with plate normalization), cancel-notice double-tap and persisted pending conflicts across restarts', async () => {
    const store = new InMemoryOperationStore();
    const clock = new MutableClock('2026-12-06T12:00:00.000Z');
    const registry = new ProviderRegistry();
    const confirmEntered = createDeferred<void>();
    const confirmGate = createDeferred<ParkingOutcome>();
    let confirmCalls = 0;

    const provider = createMockProvider({
      confirm: async (req) => {
        confirmCalls += 1;
        if (req.prepared.intent.kind === 'cancel-notice') {
          return { kind: 'confirmed', providerRef: 'opref-notice' };
        }
        confirmEntered.resolve();
        return confirmGate.promise;
      },
    });
    registry.registerParkingProvider(provider);

    const client = createParkingClient({
      registry,
      operationStore: store,
      clock,
      idGenerator: new SequentialIdGenerator('dt'),
      environment: 'demo',
      bindings: [makeBinding()],
    });
    const siblingClient = createParkingClient({
      registry,
      operationStore: store,
      clock,
      idGenerator: new SequentialIdGenerator('dt2'),
      environment: 'demo',
      bindings: [makeBinding()],
    });

    // Doble pulsación simultánea entre dos clientes compartiendo el mismo store
    const firstPromise = client.startParking({
      cityId: 'zaragoza',
      zoneRef: 'ESRO',
      vehicle: VEHICLE_A,
      durationSeconds: 3600,
    });
    const secondPromise = siblingClient.startParking({
      cityId: 'zaragoza',
      zoneRef: 'ESRO',
      vehicle: VEHICLE_A_VARIANT,
      durationSeconds: 3600,
    });

    await expect(secondPromise).rejects.toMatchObject({ code: 'CONFLICT' });
    await confirmEntered.promise;

    // Mientras start está en vuelo (CONFIRM_PENDING persistido), recoverPendingOperations lo omite explícitamente
    const pendingDuringFlight = await client.getPendingOperations();
    expect(pendingDuringFlight).toHaveLength(1);
    const duringInFlight = await client.recoverPendingOperations();
    expect(duringInFlight).toHaveLength(1);
    expect(duringInFlight[0]?.resolution).toBe('skipped_in_flight');

    confirmGate.resolve({
      kind: 'confirmed',
      session: makeSession(),
      providerRef: 'opref-start',
    });
    const firstResult = await firstPromise;
    expect(firstResult.outcome.kind).toBe('confirmed');
    expect(confirmCalls).toBe(1);

    // Doble pulsación concurrente en cancelNotice
    const noticeGate = createDeferred<ParkingOutcome>();
    const registryNotice = new ProviderRegistry();
    registryNotice.registerParkingProvider(
      createMockProvider({
        confirm: async () => noticeGate.promise,
      }),
    );
    const noticeClient = createParkingClient({
      registry: registryNotice,
      operationStore: new InMemoryOperationStore(),
      clock,
      environment: 'demo',
      bindings: [makeBinding()],
    });
    const n1 = noticeClient.cancelNotice({
      cityId: 'zaragoza',
      noticeRef: 'DEN-1',
      vehicle: VEHICLE_A,
    });
    const n2 = noticeClient.cancelNotice({
      cityId: 'zaragoza',
      noticeRef: 'DEN-1',
      vehicle: VEHICLE_A,
    });
    await expect(n2).rejects.toMatchObject({ code: 'CONFLICT' });
    noticeGate.resolve({ kind: 'confirmed', providerRef: 'opref-n1' });
    await expect(n1).resolves.toMatchObject({ outcome: { kind: 'confirmed' } });

    // Persistencia de operación UNKNOWN bloquea nuevos intentos tras reiniciar instancia
    await store.saveOperation({
      id: 'op-stuck-unknown',
      idempotencyKey: 'idem-stuck',
      intentHash: 'sha256:stuck',
      intent: {
        kind: 'start',
        zoneRef: 'ESRO',
        vehicle: VEHICLE_A,
        durationSeconds: 3600,
      },
      cityId: 'zaragoza',
      providerId: 'mock-provider',
      environment: 'demo',
      status: 'UNKNOWN',
      paymentStatus: 'UNKNOWN',
      correlationId: 'corr-stuck',
      createdAt: '2026-12-06T12:01:00.000Z',
      updatedAt: '2026-12-06T12:01:00.000Z',
    });

    const restartedClient = createParkingClient({
      registry,
      operationStore: store,
      clock,
      environment: 'demo',
      bindings: [makeBinding()],
    });

    await expect(
      restartedClient.startParking({
        cityId: 'zaragoza',
        zoneRef: 'ESRO',
        vehicle: VEHICLE_A_VARIANT,
        durationSeconds: 3600,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    await expect(
      restartedClient.extendParking({
        cityId: 'zaragoza',
        ticketRef: 'sess-1',
        vehicle: VEHICLE_A,
        durationSeconds: 900,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('strictly isolates demo and dev-real/prod-real environments across operations, sessions and reconciliation', async () => {
    const store = new InMemoryOperationStore();
    const clock = new MutableClock('2026-12-06T12:00:00.000Z');
    const registry = new ProviderRegistry();

    const demoProvider = createMockProvider({
      id: 'sandbox-demo',
      mode: 'sandbox',
      confirm: async () => ({
        kind: 'confirmed',
        session: makeSession({
          id: 'sess-demo',
          providerId: 'sandbox-demo',
          mode: 'sandbox',
          environment: 'demo',
        }),
      }),
    });
    const devProvider = createMockProvider({
      id: 'ops-dev',
      mode: 'direct',
      confirm: async () => ({
        kind: 'confirmed',
        session: makeSession({
          id: 'sess-dev',
          providerId: 'ops-dev',
          mode: 'direct',
          environment: 'dev-real',
        }),
      }),
    });
    registry.registerParkingProvider(demoProvider);
    registry.registerParkingProvider(devProvider, { allowedEnvironments: ['dev-real'] });

    const bindings: ProviderBinding[] = [
      makeBinding({
        id: 'b-demo',
        providerId: 'sandbox-demo',
        mode: 'sandbox',
        environment: 'demo',
      }),
      makeBinding({
        id: 'b-dev',
        providerId: 'ops-dev',
        mode: 'direct',
        environment: 'dev-real',
      }),
    ];

    const demoClient = createParkingClient({
      registry,
      operationStore: store,
      clock,
      environment: 'demo',
      bindings,
    });
    const devClient = createParkingClient({
      registry,
      operationStore: store,
      clock,
      environment: 'dev-real',
      bindings,
      devProvidersEnabled: true,
    });

    const demoRes = await demoClient.startParking({
      cityId: 'zaragoza',
      zoneRef: 'ESRO',
      vehicle: VEHICLE_A,
      durationSeconds: 3600,
    });
    expect(demoRes.operation.environment).toBe('demo');

    // Mismo vehículo en entorno dev-real no colisiona con demo
    const devRes = await devClient.startParking({
      cityId: 'zaragoza',
      zoneRef: 'ESRO',
      vehicle: VEHICLE_A,
      durationSeconds: 3600,
    });
    expect(devRes.operation.environment).toBe('dev-real');
    expect((await demoClient.getLocalSessions()).map((s) => s.id)).toEqual(['sess-demo']);
    expect((await devClient.getLocalSessions()).map((s) => s.id)).toEqual(['sess-dev']);

    // Reconciliación cross-environment prohibida
    await expect(devClient.reconcileOperation(demoRes.operation.id)).rejects.toMatchObject({
      code: 'CONFLICT',
    });

    // Rechazar sesión devuelta por proveedor con entorno incorrecto
    const buggyRegistry = new ProviderRegistry();
    buggyRegistry.registerParkingProvider(
      createMockProvider({
        id: 'buggy-sandbox',
        mode: 'sandbox',
        confirm: async () => ({
          kind: 'confirmed',
          session: makeSession({
            id: 'sess-wrong-env',
            providerId: 'buggy-sandbox',
            environment: 'prod-real',
          }),
        }),
      }),
    );
    const buggyClient = createParkingClient({
      registry: buggyRegistry,
      operationStore: store,
      clock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'buggy-sandbox' })],
    });
    await expect(
      buggyClient.startParking({
        cityId: 'zaragoza',
        zoneRef: 'ESRO',
        vehicle: { plate: '9999 ZZZ', country: 'ES' },
        durationSeconds: 3600,
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(await store.getSession('sess-wrong-env')).toBeNull();
  });

  it('reconciles via lookupOperation when supportsNativeIdempotency is true across confirmed, rejected, action_required and unknown', async () => {
    const clock = new MutableClock('2026-12-06T12:00:00.000Z');
    const store = new InMemoryOperationStore();
    const registry = new ProviderRegistry();

    let lookupMode: 'confirmed' | 'rejected' | 'action_required' | 'unknown' =
      'confirmed';
    let confirmCalls = 0;

    const provider = createMockProvider({
      id: 'native-idem',
      supportsNativeIdempotency: true,
      confirm: async () => {
        confirmCalls += 1;
        throw new SdkError('OUTCOME_UNKNOWN', 'Timeout');
      },
      lookupOperation: async (req) => {
        if (lookupMode === 'confirmed') {
          return {
            kind: 'confirmed',
            providerRef: `ref-${req.operationId}`,
            session: makeSession({
              id: `sess-${req.operationId}`,
              providerId: 'native-idem',
              providerOperationRef: `ref-${req.operationId}`,
            }),
          };
        }
        if (lookupMode === 'rejected') {
          return {
            kind: 'rejected',
            code: 'INSUFFICIENT_BALANCE',
            message: 'Insufficient credit',
          };
        }
        if (lookupMode === 'action_required') {
          return {
            kind: 'action_required',
            action: {
              kind: 'redirect',
              url: 'https://pay.example.com/3ds',
              allowedHost: 'pay.example.com',
              purpose: 'checkout',
            },
          };
        }
        return { kind: 'unknown', providerRef: 'pending-ref' };
      },
    });
    registry.registerParkingProvider(provider);

    const client = createParkingClient({
      registry,
      operationStore: store,
      clock,
      idGenerator: new SequentialIdGenerator('nat'),
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'native-idem' })],
    });

    const startRes = await client.startParking({
      cityId: 'zaragoza',
      zoneRef: 'ESRO',
      vehicle: VEHICLE_A,
      durationSeconds: 3600,
    });
    expect(startRes.operation.status).toBe('UNKNOWN');

    // 1. lookupOperation -> confirmed
    lookupMode = 'confirmed';
    const rec1 = await client.reconcileOperation(startRes.operation.id);
    expect(rec1.resolution).toBe('reconciled_confirmed');
    expect(rec1.safeToRetry).toBe(false);
    expect(rec1.operation.status).toBe('ACTIVE');
    expect(confirmCalls).toBe(1);

    // 2. lookupOperation -> action_required -> luego rejected
    const res2 = await client.startParking({
      cityId: 'zaragoza',
      zoneRef: 'ESRO',
      vehicle: { plate: '2222 BBB', country: 'ES' },
      durationSeconds: 3600,
    });
    lookupMode = 'action_required';
    const rec2a = await client.reconcileOperation(res2.operation.id);
    expect(rec2a.resolution).toBe('still_action_required');
    expect(rec2a.operation.status).toBe('ACTION_REQUIRED');

    lookupMode = 'unknown';
    const rec2b = await client.reconcileOperation(res2.operation.id);
    expect(rec2b.resolution).toBe('still_unknown');
    expect(rec2b.operation.reconciliation?.requiresManualReview).toBe(true);

    lookupMode = 'rejected';
    const rec2c = await client.reconcileOperation(res2.operation.id);
    expect(rec2c.resolution).toBe('reconciled_rejected');
    expect(rec2c.safeToRetry).toBe(true);
    expect(rec2c.operation.status).toBe('REJECTED');
    expect(confirmCalls).toBe(2);
  });

  it('reconciles without native idempotency without ever resending confirm, avoiding false positives from prior ended sessions, and retries transient OFFLINE with jittered backoff', async () => {
    const clock = new MutableClock('2026-12-06T12:00:00.000Z');
    const store = new InMemoryOperationStore();
    const registry = new ProviderRegistry();

    // Sesión anterior cerrada 20 segundos antes con misma zona/importe/vehículo
    const previousSession = makeSession({
      id: 'sess-prev',
      status: 'ENDED',
      startedAt: '2026-12-06T11:59:30.000Z',
      confirmedEndAt: '2026-12-06T12:59:30.000Z',
      endedAt: '2026-12-06T11:59:45.000Z',
      providerTicketRef: 'tkt-prev',
      providerOperationRef: 'opref-prev-stop',
      lastSyncedAt: '2026-12-06T11:59:45.000Z',
    });
    await store.saveSession(previousSession);

    const liveActiveSessions: ParkingSession[] = [];
    const liveHistory: HistoryEntry[] = [
      {
        id: 'hist-prev-start',
        operationType: 'start',
        vehicle: VEHICLE_A,
        zoneRef: 'ESRO',
        startedAt: '2026-12-06T11:59:30.000Z',
        endedAt: '2026-12-06T12:59:30.000Z',
        amount: { minorUnits: 120, currency: 'EUR' },
        status: 'ACTIVE',
        paymentStatus: 'BALANCE_DEDUCTED',
        providerRef: 'opref-prev-start',
      },
    ];
    let liveNotices: ParkingNotice[] = [
      {
        noticeRef: 'DEN-77',
        vehicle: VEHICLE_A,
        zoneRef: 'ESRO',
        issuedAt: '2026-12-06T10:00:00.000Z',
        amount: { minorUnits: 300, currency: 'EUR' },
        cancellable: true,
      },
    ];

    let offlineCountdown = 2;
    let confirmCalls = 0;

    const provider = createMockProvider({
      supportsNativeIdempotency: false,
      confirm: async () => {
        confirmCalls += 1;
        throw new SdkError('OUTCOME_UNKNOWN', 'Timeout');
      },
      getActiveSessions: async () => {
        if (offlineCountdown > 0) {
          offlineCountdown -= 1;
          throw new SdkError('OFFLINE', 'Transient offline', { retryable: true });
        }
        return liveActiveSessions;
      },
      getHistory: async () => liveHistory,
      listNotices: async () => liveNotices,
    });
    registry.registerParkingProvider(provider);

    const client = createParkingClient({
      registry,
      operationStore: store,
      clock,
      idGenerator: new SequentialIdGenerator('noidem'),
      environment: 'demo',
      bindings: [makeBinding()],
    });

    // 1. timeout-before-execute: mientras el quote está vigente permanece still_unknown; tras caducar + skewMs reconcilia sin confundir hist-prev-start
    const startFail = await client.startParking({
      cityId: 'zaragoza',
      zoneRef: 'ESRO',
      vehicle: VEHICLE_A,
      durationSeconds: 3600,
    });
    expect(startFail.operation.status).toBe('UNKNOWN');

    const prematureRec = await client.reconcileOperation(startFail.operation.id, {
      maxRetries: 3,
      baseDelayMs: 100,
      maxDelayMs: 500,
      jitterRatio: 0.2,
      random: () => 1,
      sleep: async () => undefined,
    });
    expect(prematureRec.resolution).toBe('still_unknown');
    expect(prematureRec.safeToRetry).toBe(false);

    clock.advanceBySeconds(361);
    offlineCountdown = 2;
    const sleepDelays: number[] = [];
    const recBeforeExec = await client.recoverPendingOperations({
      maxRetries: 3,
      baseDelayMs: 100,
      maxDelayMs: 500,
      jitterRatio: 0.2,
      random: () => 1, // +20% jitter (120, 240; <= maxDelayMs)
      sleep: async (ms) => {
        sleepDelays.push(ms);
      },
    });
    expect(sleepDelays).toEqual([120, 240]);
    expect(recBeforeExec[0]?.resolution).toBe('reconciled_not_executed');
    expect(recBeforeExec[0]?.safeToRetry).toBe(true);
    expect(recBeforeExec[0]?.operation.status).toBe('REJECTED');
    expect(confirmCalls).toBe(1);

    // 2. timeout-after-execute en start cuando el ticket ya expiró antes de recuperar
    const startExpiredRes = await client.startParking({
      cityId: 'zaragoza',
      zoneRef: 'ESRO',
      vehicle: VEHICLE_A,
      durationSeconds: 3600,
    });
    clock.advanceBySeconds(3700);
    liveHistory.push({
      id: 'hist-new-expired',
      operationType: 'start',
      vehicle: VEHICLE_A,
      zoneRef: 'ESRO',
      startedAt: '2026-12-06T12:00:00.000Z',
      endedAt: '2026-12-06T13:00:00.000Z',
      amount: { minorUnits: 120, currency: 'EUR' },
      status: 'ACTIVE',
      paymentStatus: 'BALANCE_DEDUCTED',
      providerRef: 'opref-expired-start',
    });
    const recExpiredStart = await client.reconcileOperation(
      startExpiredRes.operation.id,
    );
    expect(recExpiredStart.resolution).toBe('reconciled_confirmed');
    expect(recExpiredStart.operation.status).toBe('EXPIRED');
    expect(recExpiredStart.safeToRetry).toBe(false);

    // 3. cancel-notice: timeout-before-execute (tras caducar quote) vs timeout-after-execute
    const cancelRes1 = await client.cancelNotice({
      cityId: 'zaragoza',
      noticeRef: 'DEN-77',
      vehicle: VEHICLE_A,
    });
    clock.advanceBySeconds(361);
    const recCancelBefore = await client.reconcileOperation(cancelRes1.operation.id);
    expect(recCancelBefore.resolution).toBe('reconciled_not_executed');
    expect(recCancelBefore.safeToRetry).toBe(true);

    const cancelRes2 = await client.cancelNotice({
      cityId: 'zaragoza',
      noticeRef: 'DEN-77',
      vehicle: VEHICLE_A,
    });
    liveNotices = [];
    liveHistory.push({
      id: 'hist-cancel-77',
      operationType: 'cancel-notice',
      vehicle: VEHICLE_A,
      zoneRef: 'ESRO',
      startedAt: clock.nowIso(),
      endedAt: clock.nowIso(),
      amount: { minorUnits: 300, currency: 'EUR' },
      status: 'ENDED',
      paymentStatus: 'BALANCE_DEDUCTED',
      providerRef: 'opref-cancel-77',
    });
    const recCancelAfter = await client.reconcileOperation(cancelRes2.operation.id);
    expect(recCancelAfter.resolution).toBe('reconciled_confirmed');
    expect(recCancelAfter.operation.status).toBe('ENDED');

    // 4. Operación abandonada en PREPARED tras crash antes de confirm
    await store.saveOperation({
      id: 'op-abandoned-prepared',
      idempotencyKey: 'idem-abandoned',
      intentHash: 'sha256:abandoned',
      intent: {
        kind: 'start',
        zoneRef: 'ESRO',
        vehicle: VEHICLE_A,
        durationSeconds: 3600,
      },
      cityId: 'zaragoza',
      providerId: 'mock-provider',
      environment: 'demo',
      status: 'PREPARED',
      paymentStatus: 'NOT_REQUIRED',
      correlationId: 'corr-abandoned',
      createdAt: clock.nowIso(),
      updatedAt: clock.nowIso(),
    });
    const recAbandoned = await client.reconcileOperation('op-abandoned-prepared');
    expect(recAbandoned.resolution).toBe('abandoned_before_confirm');
    expect(recAbandoned.safeToRetry).toBe(true);
    expect(recAbandoned.operation.status).toBe('REJECTED');
    expect(confirmCalls).toBe(4);
  });

  it('prevents false positives on short extensions (<= skewMs), anchors window at confirmAttemptedAt, and enforces Codex safety invariants across H1-H7, M1-M4 and L1', async () => {
    const clock = new MutableClock('2026-12-06T12:00:00.000Z');
    const store = new InMemoryOperationStore();
    const registry = new ProviderRegistry();

    const activeSession = makeSession({
      id: 'sess-short-ext',
      confirmedEndAt: '2026-12-06T13:00:00.000Z',
      providerTicketRef: 'tkt-short',
      providerOperationRef: 'opref-short-0',
      lastSyncedAt: '2026-12-06T12:00:00.000Z',
    });
    await store.saveSession(activeSession);

    const liveActive: ParkingSession[] = [activeSession];
    const liveHistory: HistoryEntry[] = [];
    let forceOffline = false;

    const provider = createMockProvider({
      supportsNativeIdempotency: false,
      prepare: async (intent) => ({
        operationId: `prep-${intent.kind}`,
        intent,
        expiresAt: new Date(clock.nowMs() + 300_000).toISOString(),
        quote: {
          base: { minorUnits: 120, currency: 'EUR' },
          total: { minorUnits: 120, currency: 'EUR' },
        },
        timeSteps: [
          {
            durationSeconds: intent.kind === 'extend' ? 30 : 3600,
            endAt:
              intent.kind === 'extend'
                ? '2026-12-06T13:00:30.000Z'
                : new Date(clock.nowMs() + 3600_000).toISOString(),
            cost: { minorUnits: 120, currency: 'EUR' },
          },
        ],
      }),
      confirm: async () => {
        throw new SdkError('OUTCOME_UNKNOWN', 'Timeout');
      },
      getActiveSessions: async () => {
        if (forceOffline) {
          throw new SdkError('OFFLINE', 'Offline', { retryable: true });
        }
        return liveActive;
      },
      getHistory: async () => {
        if (forceOffline) {
          throw new SdkError('OFFLINE', 'Offline', { retryable: true });
        }
        return liveHistory;
      },
    });
    registry.registerParkingProvider(provider);

    const client = createParkingClient({
      registry,
      operationStore: store,
      clock,
      idGenerator: new SequentialIdGenerator('anchor'),
      environment: 'demo',
      bindings: [makeBinding()],
    });

    // H7: Extensión de 30s con corrección de 1s en proveedor queda still_unknown (nunca confirmada ni retry)
    const extAmbigRes = await client.extendParking({
      cityId: 'zaragoza',
      ticketRef: 'tkt-short',
      vehicle: VEHICLE_A,
      durationSeconds: 30,
    });
    liveActive[0] = {
      ...activeSession,
      confirmedEndAt: '2026-12-06T13:00:01.000Z',
      providerOperationRef: 'opref-1s-drift',
      lastSyncedAt: '2026-12-06T12:00:01.000Z',
    };
    clock.advanceBySeconds(361);
    const recAmbigExt = await client.reconcileOperation(extAmbigRes.operation.id);
    expect(recAmbigExt.resolution).toBe('still_unknown');
    expect(recAmbigExt.safeToRetry).toBe(false);

    // Restaurar para probar extensión no ejecutada tras expirar quote
    liveActive[0] = activeSession;
    await store.saveOperation({
      ...recAmbigExt.operation,
      status: 'REJECTED',
      reconciliation: {
        ...recAmbigExt.operation.reconciliation,
        safeToRetry: false,
      },
      updatedAt: clock.nowIso(),
    });
    // H1: consultar un REJECTED con safeToRetry: false preserva safeToRetry: false
    const terminalLookup = await client.reconcileOperation(extAmbigRes.operation.id);
    expect(terminalLookup.resolution).toBe('already_terminal');
    expect(terminalLookup.safeToRetry).toBe(false);

    // H1: Start con timeout-before-execute + 1er intento OFFLINE + 2º intento 3h después no confunde nuevo start
    const vehicleB: VehicleRef = { plate: '4455 XYZ', country: 'ES' };
    const startB = await client.startParking({
      cityId: 'zaragoza',
      zoneRef: 'ESRO',
      vehicle: vehicleB,
      durationSeconds: 3600,
    });

    forceOffline = true;
    const offlineRec = await client.reconcileOperation(startB.operation.id, {
      maxRetries: 0,
    });
    expect(offlineRec.resolution).toBe('still_unknown');

    clock.advanceBySeconds(3 * 3600);
    forceOffline = false;
    liveHistory.push({
      id: 'hist-3h-later',
      operationType: 'start',
      vehicle: vehicleB,
      zoneRef: 'ESRO',
      startedAt: clock.nowIso(),
      endedAt: new Date(clock.nowMs() + 3600_000).toISOString(),
      amount: { minorUnits: 120, currency: 'EUR' },
      status: 'ACTIVE',
      paymentStatus: 'BALANCE_DEDUCTED',
      providerRef: 'opref-3h-later',
    });

    const delayedRec = await client.reconcileOperation(startB.operation.id);
    expect(delayedRec.resolution).toBe('reconciled_not_executed');
    expect(delayedRec.safeToRetry).toBe(true);
    expect(delayedRec.operation.status).toBe('REJECTED');

    // L1: maxRetries infinito rechazado y jitter nunca supera maxDelayMs
    await expect(
      client.recoverPendingOperations({ maxRetries: Number.POSITIVE_INFINITY }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('enforces H2 atomic/journaled writes, H3 durable prepare/PREPARING, H4 lock until save completes, H5 provenance isolation and H6 stale active-session protection', async () => {
    const clock = new MutableClock('2026-12-06T12:00:00.000Z');
    const registry = new ProviderRegistry();
    const demoStore = new InMemoryOperationStore();
    const prodStore = new InMemoryOperationStore();

    // H3: prepare devuelve outcome confirmed -> persiste sesión aunque caller solo llamara getParkingOptions
    const sideEffectSession = makeSession({
      id: 'sess-prep-sidefx',
      providerId: 'mock-prep-fx',
      lastSyncedAt: '2026-12-06T12:00:00.000Z',
    });
    registry.registerParkingProvider(
      createMockProvider({
        id: 'mock-prep-fx',
        prepare: async () => ({
          kind: 'confirmed',
          session: sideEffectSession,
          providerRef: 'opref-prep-fx',
        }),
      }),
    );
    const prepFxClient = createParkingClient({
      registry,
      operationStore: new InMemoryOperationStore(),
      clock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'mock-prep-fx' })],
    });
    const prepRes = await prepFxClient.getParkingOptions({
      cityId: 'zaragoza',
      zoneRef: 'ESRO',
      vehicle: VEHICLE_A,
    });
    expect(prepRes.kind).toBe('outcome');
    expect(await prepFxClient.getLocalSessions()).toHaveLength(1);

    // H3: PREPARING interrumpido NO se abandona a ciegas en recovery
    await demoStore.saveOperation({
      id: 'op-interrupted-preparing',
      idempotencyKey: 'idem-prep-int',
      intentHash: 'sha256:prepint',
      intent: {
        kind: 'start',
        zoneRef: 'ESRO',
        vehicle: VEHICLE_A,
        durationSeconds: 3600,
      },
      cityId: 'zaragoza',
      providerId: 'mock-demo',
      environment: 'demo',
      status: 'PREPARING',
      paymentStatus: 'NOT_REQUIRED',
      correlationId: 'corr-prepint',
      createdAt: clock.nowIso(),
      updatedAt: clock.nowIso(),
    });

    // H4: pausa en saveSession durante confirmación sigue manteniendo lock activo para recoverPendingOperations
    const saveEntered = createDeferred<void>();
    const saveGate = createDeferred<void>();
    const origSaveOpAndSess = demoStore.saveOperationAndSession.bind(demoStore);
    let gateOnce = true;
    demoStore.saveOperationAndSession = async (commit) => {
      if (gateOnce && commit.session?.id === 'sess-h4') {
        gateOnce = false;
        saveEntered.resolve();
        await saveGate.promise;
      }
      await origSaveOpAndSess(commit);
    };

    const staleReadGate = createDeferred<ParkingSession[]>();
    let holdActiveRead = false;
    const activeSessionsRef: ParkingSession[] = [];
    const demoProvider = createMockProvider({
      id: 'mock-demo',
      confirm: async (req) => {
        if (req.prepared.intent.kind === 'stop') {
          activeSessionsRef.length = 0;
          return { kind: 'confirmed', providerRef: 'opref-stop-h6' };
        }
        const sess = makeSession({
          id: 'sess-h4',
          providerId: 'mock-demo',
          providerTicketRef: 'tkt-h4',
          lastSyncedAt: clock.nowIso(),
        });
        activeSessionsRef.push(sess);
        return { kind: 'confirmed', session: sess, providerRef: 'opref-h4' };
      },
      getActiveSessions: async () =>
        holdActiveRead ? staleReadGate.promise : activeSessionsRef,
      getHistory: async () => [],
    });
    registry.registerParkingProvider(demoProvider);

    let prodConfirmCalls = 0;
    const prodProvider = createMockProvider({
      id: 'ops-prod',
      mode: 'direct',
      confirm: async () => {
        prodConfirmCalls += 1;
        return { kind: 'confirmed', providerRef: 'prod-ref' };
      },
    });
    registry.registerParkingProvider(prodProvider, {
      allowedEnvironments: ['prod-real'],
    });

    const demoClient = createParkingClient({
      registry,
      operationStore: demoStore,
      clock,
      environment: 'demo',
      bindings: [makeBinding({ id: 'b-demo-h5', providerId: 'mock-demo' })],
    });
    const prodClient = createParkingClient({
      registry,
      operationStore: prodStore,
      clock,
      environment: 'prod-real',
      bindings: [
        makeBinding({
          id: 'b-prod-h5',
          providerId: 'ops-prod',
          mode: 'direct',
          environment: 'prod-real',
        }),
      ],
    });

    // H3: PREPARING interrumpido permanece UNKNOWN (requiresManualReview) sin marcar safeToRetry
    const recPreparing = await demoClient.reconcileOperation(
      'op-interrupted-preparing',
    );
    expect(recPreparing.resolution).toBe('still_unknown');
    expect(recPreparing.safeToRetry).toBe(false);
    await demoStore.saveOperation({
      ...recPreparing.operation,
      status: 'REJECTED',
      reconciliation: {
        ...recPreparing.operation.reconciliation,
        safeToRetry: false,
      },
      updatedAt: clock.nowIso(),
    });

    // H5: Quote preparado en demo rechazado tajantemente al pasarse a cliente prod-real
    const demoOptions = await demoClient.getParkingOptions({
      cityId: 'zaragoza',
      zoneRef: 'ESRO',
      vehicle: VEHICLE_A,
    });
    expect(demoOptions.kind).toBe('prepared');
    if (demoOptions.kind !== 'prepared') {
      throw new Error('Expected prepared');
    }
    await expect(
      prodClient.startParking({
        cityId: 'zaragoza',
        prepared: demoOptions.prepared,
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(prodConfirmCalls).toBe(0);
    expect(await prodClient.getPendingOperations()).toHaveLength(0);

    // H4: Mientras saveOperationAndSession está pausado dentro de startParking, recoverPendingOperations recibe skipped_in_flight
    const startH4Promise = demoClient.startParking({
      cityId: 'zaragoza',
      prepared: demoOptions.prepared,
    });
    await saveEntered.promise;
    const recWhileSaving = await demoClient.recoverPendingOperations();
    expect(recWhileSaving).toHaveLength(1);
    expect(recWhileSaving[0]?.resolution).toBe('skipped_in_flight');
    saveGate.resolve();
    const startH4 = await startH4Promise;
    expect(startH4.outcome.kind).toBe('confirmed');

    // H6: Lectura pausada de getActiveSessions no reabre sesión parada después de stopParking
    const staleSessSnapshot = makeSession({
      id: 'sess-h4',
      providerId: 'mock-demo',
      providerTicketRef: 'tkt-h4',
      status: 'ACTIVE',
      lastSyncedAt: '2026-12-06T12:00:00.000Z',
    });
    holdActiveRead = true;
    const staleQueryPromise = demoClient.getActiveSessions({
      cityId: 'zaragoza',
      vehicle: VEHICLE_A,
    });
    clock.advanceBySeconds(60);
    await demoClient.stopParking({
      cityId: 'zaragoza',
      ticketRef: 'tkt-h4',
      vehicle: VEHICLE_A,
    });
    staleReadGate.resolve([staleSessSnapshot]);
    await staleQueryPromise;
    holdActiveRead = false;
    expect((await demoStore.getSession('sess-h4'))?.status).toBe('ENDED');

    // H2: Store sin saveOperationAndSession que falla en última escritura no pierde rastro tras expirar
    const backingStore = new InMemoryOperationStore();
    let activeWriteCrashedOnce = false;
    const nonAtomicStore: OperationStore = {
      saveOperation: async (record, condition) => {
        if (!activeWriteCrashedOnce && record.status === 'ACTIVE') {
          activeWriteCrashedOnce = true;
          throw new SdkError('PROVIDER_ERROR', 'Crash writing final ACTIVE operation');
        }
        await backingStore.saveOperation(record, condition);
      },
      getOperation: (id) => backingStore.getOperation(id),
      getOperationByIdempotencyKey: (env, pid, key) =>
        backingStore.getOperationByIdempotencyKey(env, pid, key),
      listPendingOperations: (env) => backingStore.listPendingOperations(env),
      saveSession: (sess, condition) => backingStore.saveSession(sess, condition),
      getSession: (id) => backingStore.getSession(id),
      listSessions: (filter) => backingStore.listSessions(filter),
    };
    const h2History: HistoryEntry[] = [];
    const h2Active: ParkingSession[] = [];
    const h2Registry = new ProviderRegistry();
    h2Registry.registerParkingProvider(
      createMockProvider({
        id: 'mock-h2',
        confirm: async () => {
          const sess = makeSession({
            id: 'sess-h2',
            providerId: 'mock-h2',
            startedAt: clock.nowIso(),
            confirmedEndAt: new Date(clock.nowMs() + 3600_000).toISOString(),
            lastSyncedAt: clock.nowIso(),
          });
          h2Active.push(sess);
          h2History.push({
            id: 'hist-h2',
            operationType: 'start',
            vehicle: VEHICLE_A,
            zoneRef: 'ESRO',
            startedAt: sess.startedAt,
            endedAt: sess.confirmedEndAt,
            amount: { minorUnits: 120, currency: 'EUR' },
            status: 'ACTIVE',
            paymentStatus: 'BALANCE_DEDUCTED',
            providerRef: 'opref-h2',
          });
          return { kind: 'confirmed', session: sess, providerRef: 'opref-h2' };
        },
        getActiveSessions: async () => h2Active,
        getHistory: async () => h2History,
      }),
    );
    const h2Client = createParkingClient({
      registry: h2Registry,
      operationStore: nonAtomicStore,
      clock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'mock-h2' })],
    });
    await expect(
      h2Client.startParking({
        cityId: 'zaragoza',
        zoneRef: 'ESRO',
        vehicle: VEHICLE_A,
        durationSeconds: 3600,
      }),
    ).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
    // Simular expiración del ticket y recuperar
    h2Active.length = 0;
    clock.advanceBySeconds(3700);
    const recH2 = await h2Client.recoverPendingOperations();
    expect(recH2).toHaveLength(1);
    expect(recH2[0]?.resolution).toBe('reconciled_confirmed');
    expect(recH2[0]?.safeToRetry).toBe(false);
  });

  it('enforces M1 stop refund evidence, M2 native lookup isolation, M3 log/error privacy and M4 recharge resume without duplicate provider order', async () => {
    const clock = new MutableClock('2026-12-06T12:00:00.000Z');
    const store = new InMemoryOperationStore();
    const registry = new ProviderRegistry();
    const logEvents: Array<{ level: string; message: string; json: string }> = [];

    const logger: Logger = {
      log(level, message, fields) {
        logEvents.push({
          level,
          message,
          json: JSON.stringify(fields ?? {}),
        });
      },
    };
    let shouldFailNavigator = false;
    const openedActions: string[] = [];
    const externalNavigator: ExternalNavigator = {
      async open(action) {
        if (shouldFailNavigator) {
          throw new SdkError('OFFLINE', 'Browser open failed');
        }
        openedActions.push(action.url);
      },
    };

    let rechargeCalls = 0;
    const provider = createMockProvider({
      confirm: async (req) => ({
        kind: 'confirmed',
        session: makeSession({
          providerId: 'mock-provider',
          vehicle:
            req.prepared.intent.kind === 'cancel-notice'
              ? (req.prepared.intent.vehicle ?? VEHICLE_A)
              : req.prepared.intent.vehicle,
        }),
        providerRef: 'opref-privacy',
      }),
      startRecharge: async () => {
        rechargeCalls += 1;
        return {
          kind: 'form_post',
          url: 'https://sis.redsys.es/sis/realizarPago',
          allowedHost: 'sis.redsys.es',
          purpose: 'recharge',
          fields: {
            Ds_SignatureVersion: 'HMAC_SHA256_V1',
            Ds_MerchantParameters: 'SECRET_B64',
            Ds_Signature: 'SECRET_SIG',
          },
        };
      },
      getFreeSpaces: async () => [],
      getActiveSessions: async () => [],
      getHistory: async () => [
        {
          id: 'hist-stop-pending-ref',
          operationType: 'stop',
          vehicle: VEHICLE_A,
          zoneRef: 'ESRO',
          startedAt: '2026-12-06T12:00:00.000Z',
          endedAt: '2026-12-06T12:01:00.000Z',
          amount: { minorUnits: 30, currency: 'EUR' },
          status: 'ENDED',
          paymentStatus: 'REFUND_PENDING',
          providerRef: 'opref-stop-pending-refund',
        },
      ],
    });
    registry.registerParkingProvider(provider);

    // M4: sin externalNavigator, startRecharge({ openExternally: true }) falla ANTES de llamar proveedor
    const noNavClient = createParkingClient({
      registry,
      operationStore: new InMemoryOperationStore(),
      clock,
      environment: 'demo',
      bindings: [makeBinding()],
      idGenerator: new SequentialIdGenerator('privacy-nonav'),
    });
    await expect(
      noNavClient.startRecharge({
        cityId: 'zaragoza',
        amount: { minorUnits: 1000, currency: 'EUR' },
        openExternally: true,
      }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(rechargeCalls).toBe(0);

    const client = createParkingClient({
      registry,
      operationStore: store,
      clock,
      logger,
      externalNavigator,
      environment: 'demo',
      bindings: [makeBinding()],
      idGenerator: new SequentialIdGenerator('privacy'),
    });

    // M3: correlationId malicioso con matrícula nunca aparece en logs
    await client.startParking({
      cityId: 'zaragoza',
      zoneRef: 'ESRO',
      vehicle: { plate: '7788 XYZ', country: 'ES' },
      durationSeconds: 3600,
      correlationId: 'plate-9988ZZZ-secret',
    });

    // M4: fallo al abrir navegador permite reanudar con misma idempotencyKey sin duplicar orden en proveedor
    shouldFailNavigator = true;
    await expect(
      client.startRecharge({
        cityId: 'zaragoza',
        amount: { minorUnits: 1000, currency: 'EUR' },
        idempotencyKey: 'rech-idem-1',
        openExternally: true,
      }),
    ).rejects.toMatchObject({ code: 'OFFLINE' });
    expect(rechargeCalls).toBe(1);

    shouldFailNavigator = false;
    await client.startRecharge({
      cityId: 'zaragoza',
      amount: { minorUnits: 1000, currency: 'EUR' },
      idempotencyKey: 'rech-idem-1',
      openExternally: true,
    });
    expect(rechargeCalls).toBe(1);
    expect(openedActions).toEqual(['https://sis.redsys.es/sis/realizarPago']);

    await client.getFreeSpaces({
      cityId: 'zaragoza',
      coordinates: [-0.8809, 41.6516],
      radiusMinutes: 5,
    });

    const combinedLogs = logEvents.map((e) => `${e.message} ${e.json}`).join('\n');
    expect(logEvents.length).toBeGreaterThanOrEqual(4);
    expect(combinedLogs).not.toContain('7788');
    expect(combinedLogs).not.toContain('9988ZZZ');
    expect(combinedLogs).not.toContain('SECRET_B64');
    expect(combinedLogs).not.toContain('SECRET_SIG');
    expect(combinedLogs).not.toContain('-0.8809');
    expect(combinedLogs).not.toContain('41.6516');

    // M1: Stop con paymentStatus REFUND_PENDING no inventa refundedAmount
    await store.saveSession(
      makeSession({
        id: 'sess-m1',
        status: 'STOP_PENDING',
        startedAt: '2026-12-06T12:00:00.000Z',
        lastSyncedAt: clock.nowIso(),
      }),
    );
    await store.saveOperation({
      id: 'op-stop-m1',
      idempotencyKey: 'idem-stop-m1',
      intentHash: 'sha256:m1',
      intent: { kind: 'stop', ticketRef: 'tkt-1', vehicle: VEHICLE_A },
      cityId: 'zaragoza',
      providerId: 'mock-provider',
      environment: 'demo',
      status: 'STOP_PENDING',
      paymentStatus: 'PENDING',
      correlationId: 'corr-m1',
      reconciliation: {
        sessionId: 'sess-m1',
        sessionStartedAt: '2026-12-06T12:00:00.000Z',
        expectedAmount: { minorUnits: 30, currency: 'EUR' },
        expectedRefund: { minorUnits: 90, currency: 'EUR' },
        providerMode: 'sandbox',
      },
      createdAt: clock.nowIso(),
      updatedAt: clock.nowIso(),
    });
    const recM1 = await client.reconcileOperation('op-stop-m1');
    expect(recM1.resolution).toBe('reconciled_confirmed');
    expect(recM1.session?.paymentStatus).toBe('REFUND_PENDING');
    expect(recM1.session?.settlement?.refundedAmount).toBeUndefined();

    // M2: respuesta nativa malformada en op #1 se aísla y permite recuperar op #2 en el mismo lote
    const m2Registry = new ProviderRegistry();
    const m2Store = new InMemoryOperationStore();
    m2Registry.registerParkingProvider(
      createMockProvider({
        id: 'native-m2',
        supportsNativeIdempotency: true,
        lookupOperation: async (req) => {
          if (req.operationId === 'op-bad-native') {
            return { kind: 'invalid_shape' } as unknown as ParkingOutcome;
          }
          return {
            kind: 'confirmed',
            session: makeSession({
              id: 'sess-good-native',
              providerId: 'native-m2',
              vehicle: { plate: '5555 DDD', country: 'ES' },
            }),
            providerRef: 'ref-good',
          };
        },
      }),
    );
    const m2Client = createParkingClient({
      registry: m2Registry,
      operationStore: m2Store,
      clock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'native-m2' })],
    });
    await m2Store.saveOperation({
      id: 'op-bad-native',
      idempotencyKey: 'k-bad',
      intentHash: 'sha256:bad',
      intent: {
        kind: 'start',
        zoneRef: 'ESRO',
        vehicle: VEHICLE_A,
        durationSeconds: 3600,
      },
      cityId: 'zaragoza',
      providerId: 'native-m2',
      environment: 'demo',
      status: 'UNKNOWN',
      paymentStatus: 'UNKNOWN',
      correlationId: 'c-bad',
      createdAt: '2026-12-06T12:00:00.000Z',
      updatedAt: '2026-12-06T12:00:00.000Z',
    });
    await m2Store.saveOperation({
      id: 'op-good-native',
      idempotencyKey: 'k-good',
      intentHash: 'sha256:good',
      intent: {
        kind: 'start',
        zoneRef: 'ESRO',
        vehicle: { plate: '5555 DDD', country: 'ES' },
        durationSeconds: 3600,
      },
      cityId: 'zaragoza',
      providerId: 'native-m2',
      environment: 'demo',
      status: 'UNKNOWN',
      paymentStatus: 'UNKNOWN',
      correlationId: 'c-good',
      createdAt: '2026-12-06T12:00:05.000Z',
      updatedAt: '2026-12-06T12:00:05.000Z',
    });

    const batchRes = await m2Client.recoverPendingOperations();
    expect(batchRes).toHaveLength(2);
    expect(batchRes[0]?.operation.id).toBe('op-bad-native');
    expect(batchRes[0]?.resolution).toBe('still_unknown');
    expect(batchRes[1]?.operation.id).toBe('op-good-native');
    expect(batchRes[1]?.resolution).toBe('reconciled_confirmed');
  });

  it('remediates Codex Re-review #2 findings (H1-H7, M2, M4): negative tolerances, missing history timestamps, stop journal replay, ACTION_REQUIRED persistence, CAS protection, unbound binding drift, stale getActiveSessions, stop/extend/cancel-notice evidence gaps, native vehicle isolation and sibling recharge resume', async () => {
    const clock = new MutableClock('2026-12-06T12:00:00.000Z');

    // H1a: Negative recovery tolerance options rejected upfront
    const h1Store = new InMemoryOperationStore();
    const h1Registry = new ProviderRegistry();
    h1Registry.registerParkingProvider(createMockProvider({ id: 'p-h1' }));
    const h1Client = createParkingClient({
      registry: h1Registry,
      operationStore: h1Store,
      clock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'p-h1' })],
    });
    await expect(
      h1Client.recoverPendingOperations({ clockSkewToleranceMs: -1 }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(
      h1Client.recoverPendingOperations({ reconciliationWindowMs: -10 }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    // H1b: Start history entry without startedAt keeps UNKNOWN (never false-negative REJECTED)
    const h1bStore = new InMemoryOperationStore();
    const h1bRegistry = new ProviderRegistry();
    h1bRegistry.registerParkingProvider(
      createMockProvider({
        id: 'p-h1b',
        confirm: async () => {
          throw new SdkError('OUTCOME_UNKNOWN', 'Timeout');
        },
        getActiveSessions: async () => [],
        getHistory: async () => [
          {
            id: 'hist-missing-start',
            operationType: 'start',
            vehicle: VEHICLE_A,
            zoneRef: 'ESRO',
            endedAt: new Date(clock.nowMs() + 3600_000).toISOString(),
            amount: { minorUnits: 120, currency: 'EUR' },
            status: 'ACTIVE',
            paymentStatus: 'BALANCE_DEDUCTED',
            providerRef: 'opref-missing-start',
          },
        ],
      }),
    );
    const h1bClient = createParkingClient({
      registry: h1bRegistry,
      operationStore: h1bStore,
      clock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'p-h1b' })],
    });
    const h1bStart = await h1bClient.startParking({
      cityId: 'zaragoza',
      zoneRef: 'ESRO',
      vehicle: VEHICLE_A,
      durationSeconds: 3600,
    });
    clock.advanceBySeconds(361);
    const h1bRec = await h1bClient.reconcileOperation(h1bStart.operation.id);
    expect(h1bRec.resolution).toBe('still_unknown');
    expect(h1bRec.safeToRetry).toBe(false);
    expect(h1bRec.operation.status).toBe('UNKNOWN');

    // H2: Fallback non-atomic store crash on final ENDED stop op replays journal without overwriting ENDED -> EXPIRED
    const h2Clock = new MutableClock('2026-12-06T12:00:00.000Z');
    const h2Backing = new InMemoryOperationStore();
    const h2NonAtomic: OperationStore = {
      saveOperation: async (record, condition) => {
        if (record.status === 'ENDED') {
          throw new SdkError('PROVIDER_ERROR', 'Simulated crash finalizing ENDED op');
        }
        await h2Backing.saveOperation(record, condition);
      },
      getOperation: (id) => h2Backing.getOperation(id),
      getOperationByIdempotencyKey: (e, p, k) =>
        h2Backing.getOperationByIdempotencyKey(e, p, k),
      listPendingOperations: (e) => h2Backing.listPendingOperations(e),
      saveSession: (s, c) => h2Backing.saveSession(s, c),
      getSession: (id) => h2Backing.getSession(id),
      listSessions: (f) => h2Backing.listSessions(f),
    };
    const h2Registry = new ProviderRegistry();
    h2Registry.registerParkingProvider(
      createMockProvider({
        id: 'p-h2-stop',
        confirm: async () => ({
          kind: 'confirmed',
          providerRef: 'opref-stop-h2',
        }),
        getActiveSessions: async () => [],
        getHistory: async () => [], // Vacío: sin journal habría caído a EXPIRED + REJECTED
      }),
    );
    const h2ActiveSess = makeSession({
      id: 'sess-h2-stop',
      providerId: 'p-h2-stop',
      providerTicketRef: 'tkt-h2-stop',
      startedAt: '2026-12-06T12:00:00.000Z',
      confirmedEndAt: '2026-12-06T12:15:00.000Z',
      lastSyncedAt: '2026-12-06T12:00:00.000Z',
    });
    await h2Backing.saveSession(h2ActiveSess);
    const h2StopClient = createParkingClient({
      registry: h2Registry,
      operationStore: h2NonAtomic,
      clock: h2Clock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'p-h2-stop' })],
    });
    await expect(
      h2StopClient.stopParking({
        cityId: 'zaragoza',
        ticketRef: 'tkt-h2-stop',
        vehicle: VEHICLE_A,
      }),
    ).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
    // Recuperación normal con store íntegro + tiempo ya pasado de confirmedEndAt
    h2Clock.advanceBySeconds(1800);
    const h2RecoveryClient = createParkingClient({
      registry: h2Registry,
      operationStore: h2Backing,
      clock: h2Clock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'p-h2-stop' })],
    });
    const h2Recs = await h2RecoveryClient.recoverPendingOperations();
    expect(h2Recs).toHaveLength(1);
    expect(h2Recs[0]?.resolution).toBe('reconciled_confirmed');
    expect(h2Recs[0]?.operation.status).toBe('ENDED');
    expect(h2Recs[0]?.session?.status).toBe('ENDED');
    // Terminal ENDED -> EXPIRED rechazado por assertSessionTransitionValid
    await expect(
      h2Backing.saveSession({
        ...h2Recs[0]!.session!,
        status: 'EXPIRED',
        lastSyncedAt: h2Clock.nowIso(),
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    // H3: Prepare devuelve action_required -> persiste ACTION_REQUIRED + action en recuperación no nativa
    const h3Store = new InMemoryOperationStore();
    const h3Registry = new ProviderRegistry();
    h3Registry.registerParkingProvider(
      createMockProvider({
        id: 'p-h3',
        prepare: async () => ({
          kind: 'action_required',
          action: {
            kind: 'redirect',
            url: 'https://pay.example.com/challenge',
            allowedHost: 'pay.example.com',
            purpose: 'checkout',
          },
        }),
        getActiveSessions: async () => [],
        getHistory: async () => [],
      }),
    );
    const h3Client = createParkingClient({
      registry: h3Registry,
      operationStore: h3Store,
      clock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'p-h3' })],
    });
    const h3Prep = await h3Client.getParkingOptions({
      cityId: 'zaragoza',
      zoneRef: 'ESRO',
      vehicle: VEHICLE_A,
    });
    expect(h3Prep.kind).toBe('outcome');
    clock.advanceBySeconds(400);
    const h3Rec = await h3Client.recoverPendingOperations();
    expect(h3Rec).toHaveLength(1);
    expect(h3Rec[0]?.resolution).toBe('still_action_required');
    expect(h3Rec[0]?.safeToRetry).toBe(false);
    expect(h3Rec[0]?.operation.status).toBe('ACTION_REQUIRED');
    expect(h3Rec[0]?.action?.url).toBe('https://pay.example.com/challenge');

    // H4: Operation COMPLETED (ACTIVE) no puede retroceder a UNKNOWN y CAS bloquea sobrescritura de recovery obsoleta
    const h4Store = new InMemoryOperationStore();
    const h4OpBase: OperationRecord = {
      id: 'op-h4-active',
      idempotencyKey: 'idem-h4',
      intentHash: 'sha256:h4',
      intent: {
        kind: 'start',
        zoneRef: 'ESRO',
        vehicle: VEHICLE_A,
        durationSeconds: 3600,
      },
      cityId: 'zaragoza',
      providerId: 'mock-provider',
      environment: 'demo',
      status: 'CONFIRM_PENDING',
      paymentStatus: 'PENDING',
      correlationId: 'corr-h4',
      createdAt: '2026-12-06T12:00:00.000Z',
      updatedAt: '2026-12-06T12:00:00.000Z',
    };
    await h4Store.saveOperation(h4OpBase);
    await h4Store.saveOperation(
      {
        ...h4OpBase,
        status: 'ACTIVE',
        paymentStatus: 'BALANCE_DEDUCTED',
        updatedAt: '2026-12-06T12:00:05.000Z',
      },
      {
        expectedStatus: 'CONFIRM_PENDING',
        expectedUpdatedAt: '2026-12-06T12:00:00.000Z',
      },
    );
    // ACTIVE -> UNKNOWN prohibido aunque updatedAt sea posterior
    await expect(
      h4Store.saveOperation({
        ...h4OpBase,
        status: 'UNKNOWN',
        paymentStatus: 'UNKNOWN',
        updatedAt: '2026-12-06T12:00:10.000Z',
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    // Precondición CAS obsoleta en saveOperation rechazada
    await expect(
      h4Store.saveOperation(
        {
          ...h4OpBase,
          status: 'ACTIVE',
          updatedAt: '2026-12-06T12:00:10.000Z',
        },
        {
          expectedStatus: 'CONFIRM_PENDING',
          expectedUpdatedAt: '2026-12-06T12:00:00.000Z',
        },
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    // H5: Quote stop sin binding (unbound) rechazado si aparece binding o caller pasa preferredBindingId
    const h5Clock = new MutableClock('2026-12-06T12:00:00.000Z');
    const h5Store = new InMemoryOperationStore();
    const h5Registry = new ProviderRegistry();
    h5Registry.registerParkingProvider(createMockProvider({ id: 'p-h5' }));
    await h5Store.saveSession(
      makeSession({
        id: 'sess-h5',
        providerId: 'p-h5',
        providerTicketRef: 'tkt-h5',
        lastSyncedAt: h5Clock.nowIso(),
      }),
    );
    const h5Bindings: ProviderBinding[] = [];
    const h5Client = createParkingClient({
      registry: h5Registry,
      operationStore: h5Store,
      clock: h5Clock,
      environment: 'demo',
      bindings: () => h5Bindings,
    });
    const h5Preview = await h5Client.previewStop({
      cityId: 'zaragoza',
      ticketRef: 'tkt-h5',
      vehicle: VEHICLE_A,
    });
    expect(h5Preview.kind).toBe('prepared');
    if (h5Preview.kind !== 'prepared') {
      throw new Error('Expected prepared stop preview');
    }
    expect(h5Preview.prepared.provenance?.bindingId).toBeUndefined();
    await expect(
      h5Client.stopParking({
        cityId: 'zaragoza',
        prepared: h5Preview.prepared,
        preferredBindingId: 'unexpected-binding',
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    h5Bindings.push(makeBinding({ id: 'bind-appeared', providerId: 'p-h5' }));
    await expect(
      h5Client.stopParking({
        cityId: 'zaragoza',
        prepared: h5Preview.prepared,
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    // H6: Lectura vacía retrasada de getActiveSessions iniciada en t0 no cierra nueva sesión confirmada
    const h6Clock = new MutableClock('2026-12-06T12:00:00.000Z');
    const h6Store = new InMemoryOperationStore();
    const h6Registry = new ProviderRegistry();
    const h6EmptyGate = createDeferred<ParkingSession[]>();
    let h6ConfirmCount = 0;
    h6Registry.registerParkingProvider(
      createMockProvider({
        id: 'p-h6',
        confirm: async () => {
          h6ConfirmCount += 1;
          return {
            kind: 'confirmed',
            session: makeSession({
              id: `sess-h6-${h6ConfirmCount}`,
              providerId: 'p-h6',
              startedAt: h6Clock.nowIso(),
              confirmedEndAt: new Date(h6Clock.nowMs() + 3600_000).toISOString(),
              lastSyncedAt: h6Clock.nowIso(),
            }),
          };
        },
        getActiveSessions: async () => h6EmptyGate.promise,
      }),
    );
    const h6Client = createParkingClient({
      registry: h6Registry,
      operationStore: h6Store,
      clock: h6Clock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'p-h6' })],
    });
    const h6DelayedQuery = h6Client.getActiveSessions({
      cityId: 'zaragoza',
      vehicle: VEHICLE_A,
    });
    // Confirmar en el mismo milisegundo (t1 === t0) sin esperar al getActiveSessions pendiente
    const h6StartRes = await h6Client.startParking({
      cityId: 'zaragoza',
      zoneRef: 'ESRO',
      vehicle: VEHICLE_A,
      durationSeconds: 3600,
    });
    expect(h6StartRes.operation.status).toBe('ACTIVE');
    h6EmptyGate.resolve([]);
    await h6DelayedQuery;
    expect((await h6Store.getSession('sess-h6-1'))?.status).toBe('ACTIVE');

    // H7a: Stop con getActiveSessions rancio + entrada stop en history -> conflicto -> still_unknown (nunca safeToRetry)
    const h7Store = new InMemoryOperationStore();
    const h7Registry = new ProviderRegistry();
    const h7Clock = new MutableClock('2026-12-06T12:00:00.000Z');
    const h7Sess = makeSession({
      id: 'sess-h7',
      providerId: 'p-h7',
      providerTicketRef: 'tkt-h7',
      providerOperationRef: 'opref-h7-0',
      startedAt: '2026-12-06T12:00:00.000Z',
      confirmedEndAt: '2026-12-06T13:00:00.000Z',
      settlement: {
        authorizedAmount: { minorUnits: 120, currency: 'EUR' },
        capturedAmount: { minorUnits: 120, currency: 'EUR' },
        updatedAt: '2026-12-06T12:00:00.000Z',
      },
      lastSyncedAt: '2026-12-06T12:00:00.000Z',
    });
    await h7Store.saveSession(h7Sess);
    let h7Scenario: 'stop-conflict' | 'extend-unpaid' | 'cancel-other-vehicle' =
      'stop-conflict';
    const OTHER_VEHICLE: VehicleRef = { plate: '0000 BBB', country: 'ES' };
    h7Registry.registerParkingProvider(
      createMockProvider({
        id: 'p-h7',
        prepare: async (intent) => ({
          operationId: 'prep-h7',
          intent,
          expiresAt: new Date(h7Clock.nowMs() + 300_000).toISOString(),
          quote: {
            base: { minorUnits: intent.kind === 'stop' ? 30 : 60, currency: 'EUR' },
            total: { minorUnits: intent.kind === 'stop' ? 30 : 60, currency: 'EUR' },
          },
          ...(intent.kind === 'extend'
            ? {
                timeSteps: [
                  {
                    durationSeconds: 1800,
                    endAt: '2026-12-06T13:30:00.000Z',
                    cost: { minorUnits: 60, currency: 'EUR' },
                  },
                ],
              }
            : {}),
        }),
        confirm: async () => {
          throw new SdkError('OUTCOME_UNKNOWN', 'Timeout');
        },
        getActiveSessions: async () => {
          if (h7Scenario === 'stop-conflict') {
            return [h7Sess];
          }
          if (h7Scenario === 'extend-unpaid') {
            return [
              {
                ...h7Sess,
                confirmedEndAt: '2026-12-06T13:30:00.000Z',
                settlement: undefined, // Sin prueba de cobro ni historial
              },
            ];
          }
          return [];
        },
        getHistory: async () => {
          if (h7Scenario === 'stop-conflict') {
            return [
              {
                id: 'hist-h7-stop',
                operationType: 'stop',
                vehicle: VEHICLE_A,
                zoneRef: 'ESRO',
                startedAt: '2026-12-06T12:00:00.000Z',
                endedAt: '2026-12-06T12:00:05.000Z',
                amount: { minorUnits: 30, currency: 'EUR' },
                status: 'ENDED',
                paymentStatus: 'REFUNDED',
                providerRef: 'opref-h7-stop',
              },
            ];
          }
          if (h7Scenario === 'cancel-other-vehicle') {
            return [
              {
                id: 'hist-other-cancel',
                operationType: 'cancel-notice',
                vehicle: OTHER_VEHICLE,
                zoneRef: 'ESRO',
                endedAt: h7Clock.nowIso(),
                amount: { minorUnits: 60, currency: 'EUR' },
                status: 'ENDED',
                paymentStatus: 'SETTLED',
                providerRef: 'opref-other-cancel',
              },
            ];
          }
          return [];
        },
        listNotices: async () => [],
      }),
    );
    const h7Client = createParkingClient({
      registry: h7Registry,
      operationStore: h7Store,
      clock: h7Clock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'p-h7' })],
    });
    const h7Stop = await h7Client.stopParking({
      cityId: 'zaragoza',
      ticketRef: 'tkt-h7',
      vehicle: VEHICLE_A,
    });
    h7Clock.advanceBySeconds(361);
    const h7RecStop = await h7Client.reconcileOperation(h7Stop.operation.id);
    expect(h7RecStop.resolution).toBe('still_unknown');
    expect(h7RecStop.safeToRetry).toBe(false);
    // Finalizar stop manualmente para liberar el bloqueo de vehículo
    await h7Store.saveOperation({
      ...h7RecStop.operation,
      status: 'REJECTED',
      reconciliation: { ...h7RecStop.operation.reconciliation, safeToRetry: false },
      updatedAt: h7Clock.nowIso(),
    });
    await h7Store.saveSession({
      ...h7Sess,
      status: 'ACTIVE',
      lastSyncedAt: h7Clock.nowIso(),
    });

    // H7b: Extend pagado sin evidencia de pago (settlement ausente y history vacío) queda still_unknown
    h7Scenario = 'extend-unpaid';
    const h7Extend = await h7Client.extendParking({
      cityId: 'zaragoza',
      ticketRef: 'tkt-h7',
      vehicle: VEHICLE_A,
      durationSeconds: 1800,
    });
    h7Clock.advanceBySeconds(361);
    const h7RecExtend = await h7Client.reconcileOperation(h7Extend.operation.id);
    expect(h7RecExtend.resolution).toBe('still_unknown');
    expect(h7RecExtend.safeToRetry).toBe(false);

    // H7c: cancel-notice sin vehículo no confirma con anulación de otro vehículo en history
    h7Scenario = 'cancel-other-vehicle';
    const h7CancelNoVehicle = await h7Client.cancelNotice({
      cityId: 'zaragoza',
      noticeRef: 'DEN-UNKNOWN-VEH',
    });
    const h7RecCancel = await h7Client.reconcileOperation(
      h7CancelNoVehicle.operation.id,
    );
    expect(h7RecCancel.resolution).toBe('still_unknown');
    expect(h7RecCancel.safeToRetry).toBe(false);

    // M2: lookupOperation nativo devolviendo sesión de otro vehículo queda aislado en still_unknown
    const m2VehStore = new InMemoryOperationStore();
    const m2VehRegistry = new ProviderRegistry();
    m2VehRegistry.registerParkingProvider(
      createMockProvider({
        id: 'native-wrong-veh',
        supportsNativeIdempotency: true,
        confirm: async () => {
          throw new SdkError('OUTCOME_UNKNOWN', 'Timeout');
        },
        lookupOperation: async () => ({
          kind: 'confirmed',
          providerRef: 'ref-wrong-veh',
          session: makeSession({
            id: 'sess-wrong-veh',
            providerId: 'native-wrong-veh',
            vehicle: OTHER_VEHICLE,
          }),
        }),
      }),
    );
    const m2VehClient = createParkingClient({
      registry: m2VehRegistry,
      operationStore: m2VehStore,
      clock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'native-wrong-veh' })],
    });
    const m2VehStart = await m2VehClient.startParking({
      cityId: 'zaragoza',
      zoneRef: 'ESRO',
      vehicle: VEHICLE_A,
      durationSeconds: 3600,
    });
    const m2VehRec = await m2VehClient.reconcileOperation(m2VehStart.operation.id);
    expect(m2VehRec.resolution).toBe('still_unknown');
    expect(m2VehRec.operation.reconciliation?.lastErrorCode).toBe('VALIDATION_ERROR');
    expect(await m2VehStore.getSession('sess-wrong-veh')).toBeNull();

    // M4: sibling client compartiendo store reanuda recarga con misma idempotencyKey sin duplicar orden en proveedor
    const m4Store = new InMemoryOperationStore();
    const m4Registry = new ProviderRegistry();
    let m4RechargeCalls = 0;
    let m4NavFail = true;
    const m4Opened: string[] = [];
    m4Registry.registerParkingProvider(
      createMockProvider({
        id: 'p-m4',
        startRecharge: async () => {
          m4RechargeCalls += 1;
          return {
            kind: 'redirect',
            url: 'https://sis.redsys.es/sis/pay',
            allowedHost: 'sis.redsys.es',
            purpose: 'recharge',
          };
        },
      }),
    );
    const sharedNav: ExternalNavigator = {
      async open(action) {
        if (m4NavFail) {
          throw new SdkError('OFFLINE', 'Nav error');
        }
        m4Opened.push(action.url);
      },
    };
    const m4ClientA = createParkingClient({
      registry: m4Registry,
      operationStore: m4Store,
      clock,
      externalNavigator: sharedNav,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'p-m4' })],
    });
    const m4ClientB = createParkingClient({
      registry: m4Registry,
      operationStore: m4Store,
      clock,
      externalNavigator: sharedNav,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'p-m4' })],
    });
    await expect(
      m4ClientA.startRecharge({
        cityId: 'zaragoza',
        amount: { minorUnits: 500, currency: 'EUR' },
        idempotencyKey: 'shared-rech-1',
        openExternally: true,
      }),
    ).rejects.toMatchObject({ code: 'OFFLINE' });
    m4NavFail = false;
    await m4ClientB.startRecharge({
      cityId: 'zaragoza',
      amount: { minorUnits: 500, currency: 'EUR' },
      idempotencyKey: 'shared-rech-1',
      openExternally: true,
    });
    expect(m4RechargeCalls).toBe(1);
    expect(m4Opened).toEqual(['https://sis.redsys.es/sis/pay']);
  });

  it('closes every Final Review Finding (H2a/H2b/H3 journal replay, H4 same-ms revision CAS, H6 stale passive expiry, H7a/H7b stop/extend evidence, M2 stop zone/ticketRef)', async () => {
    const clock = new MutableClock('2026-12-06T12:00:00.000Z');

    // H2a: Fallback journal saved then saveSession crashes on confirmed stop -> replay saves ENDED session + op
    const h2aBacking = new InMemoryOperationStore();
    let failH2aSessionOnce = true;
    const h2aStore: OperationStore = {
      saveOperation: (rec, cond) => h2aBacking.saveOperation(rec, cond),
      getOperation: (id) => h2aBacking.getOperation(id),
      getOperationByIdempotencyKey: (e, p, k) =>
        h2aBacking.getOperationByIdempotencyKey(e, p, k),
      listPendingOperations: (e) => h2aBacking.listPendingOperations(e),
      saveSession: async (sess, cond) => {
        if (failH2aSessionOnce && sess.status === 'ENDED') {
          failH2aSessionOnce = false;
          throw new SdkError('PROVIDER_ERROR', 'Simulated crash during saveSession');
        }
        await h2aBacking.saveSession(sess, cond);
      },
      getSession: (id) => h2aBacking.getSession(id),
      listSessions: (f) => h2aBacking.listSessions(f),
    };
    const h2aReg = new ProviderRegistry();
    h2aReg.registerParkingProvider(
      createMockProvider({
        id: 'p-h2a',
        confirm: async () => ({ kind: 'confirmed', providerRef: 'opref-stop-h2a' }),
        getActiveSessions: async () => [],
        getHistory: async () => [],
      }),
    );
    await h2aBacking.saveSession(
      makeSession({
        id: 'sess-h2a',
        providerId: 'p-h2a',
        providerTicketRef: 'tkt-h2a',
        confirmedEndAt: '2026-12-06T12:10:00.000Z',
        lastSyncedAt: '2026-12-06T12:00:00.000Z',
      }),
    );
    const h2aClient = createParkingClient({
      registry: h2aReg,
      operationStore: h2aStore,
      clock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'p-h2a' })],
    });
    await expect(
      h2aClient.stopParking({
        cityId: 'zaragoza',
        ticketRef: 'tkt-h2a',
        vehicle: VEHICLE_A,
      }),
    ).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
    clock.advanceBySeconds(1800);
    const h2aRec = await h2aClient.recoverPendingOperations();
    expect(h2aRec).toHaveLength(1);
    expect(h2aRec[0]?.resolution).toBe('reconciled_confirmed');
    expect(h2aRec[0]?.operation.status).toBe('ENDED');
    expect(h2aRec[0]?.session?.status).toBe('ENDED');

    // H2b: Journaled REJECTED commit with safeToRetry: false preserves safeToRetry: false upon replay
    const h2bBacking = new InMemoryOperationStore();
    await h2bBacking.saveSession(
      makeSession({
        id: 'sess-h2b',
        providerId: 'mock-provider',
        status: 'STOP_PENDING',
        lastSyncedAt: '2026-12-06T12:00:00.000Z',
      }),
    );
    await h2bBacking.saveOperation({
      id: 'op-h2b-journal',
      idempotencyKey: 'idem-h2b',
      intentHash: 'sha256:h2b',
      intent: { kind: 'stop', ticketRef: 'tkt-h2b', vehicle: VEHICLE_A },
      cityId: 'zaragoza',
      providerId: 'mock-provider',
      environment: 'demo',
      status: 'STOP_PENDING',
      paymentStatus: 'PENDING',
      correlationId: 'corr-h2b',
      revision: 3,
      reconciliation: {
        sessionId: 'sess-h2b',
        pendingCommit: {
          status: 'REJECTED',
          paymentStatus: 'FAILED',
          session: makeSession({
            id: 'sess-h2b',
            providerId: 'mock-provider',
            status: 'EXPIRED',
            endedAt: '2026-12-06T12:05:00.000Z',
            lastSyncedAt: '2026-12-06T12:06:00.000Z',
          }),
          safeToRetry: false,
          requiresManualReview: false,
          resolution: 'reconciled_not_executed',
        },
      },
      createdAt: '2026-12-06T12:00:00.000Z',
      updatedAt: '2026-12-06T12:06:00.000Z',
    });
    const h2bReg = new ProviderRegistry();
    h2bReg.registerParkingProvider(createMockProvider({ id: 'mock-provider' }));
    const h2bClient = createParkingClient({
      registry: h2bReg,
      operationStore: h2bBacking,
      clock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'mock-provider' })],
    });
    const h2bRec = await h2bClient.reconcileOperation('op-h2b-journal');
    expect(h2bRec.resolution).toBe('reconciled_not_executed');
    expect(h2bRec.safeToRetry).toBe(false);
    expect(h2bRec.operation.status).toBe('REJECTED');
    expect(h2bRec.operation.reconciliation?.safeToRetry).toBe(false);

    // H3: Journal replay after ACTION_REQUIRED save crash preserves ACTION_REQUIRED + action
    const h3JBacking = new InMemoryOperationStore();
    let failActionReqOnce = true;
    const h3JStore: OperationStore = {
      saveOperation: async (rec, cond) => {
        if (failActionReqOnce && rec.status === 'ACTION_REQUIRED' && rec.reconciliation?.pendingCommit === undefined) {
          failActionReqOnce = false;
          throw new SdkError('PROVIDER_ERROR', 'Simulated crash on final ACTION_REQUIRED');
        }
        await h3JBacking.saveOperation(rec, cond);
      },
      getOperation: (id) => h3JBacking.getOperation(id),
      getOperationByIdempotencyKey: (e, p, k) =>
        h3JBacking.getOperationByIdempotencyKey(e, p, k),
      listPendingOperations: (e) => h3JBacking.listPendingOperations(e),
      saveSession: (s, c) => h3JBacking.saveSession(s, c),
      getSession: (id) => h3JBacking.getSession(id),
      listSessions: (f) => h3JBacking.listSessions(f),
    };
    const h3PendingAction = {
      kind: 'redirect' as const,
      url: 'https://pay.example.com/3ds-stop',
      allowedHost: 'pay.example.com',
      purpose: 'checkout' as const,
    };
    await h3JBacking.saveSession(
      makeSession({
        id: 'sess-h3j',
        providerId: 'p-h3j',
        providerTicketRef: 'tkt-h3j',
        status: 'STOP_PENDING',
        startedAt: '2026-12-06T12:00:00.000Z',
        lastSyncedAt: '2026-12-06T12:00:00.000Z',
      }),
    );
    await h3JBacking.saveOperation({
      id: 'op-h3j',
      idempotencyKey: 'idem-h3j',
      intentHash: 'sha256:h3j',
      intent: { kind: 'stop', ticketRef: 'tkt-h3j', vehicle: VEHICLE_A },
      cityId: 'zaragoza',
      providerId: 'p-h3j',
      environment: 'demo',
      status: 'ACTION_REQUIRED',
      paymentStatus: 'PENDING',
      correlationId: 'corr-h3j',
      revision: 2,
      reconciliation: {
        sessionId: 'sess-h3j',
        sessionStartedAt: '2026-12-06T12:00:00.000Z',
        pendingAction: h3PendingAction,
      },
      createdAt: '2026-12-06T12:00:00.000Z',
      updatedAt: '2026-12-06T12:00:00.000Z',
    });
    const h3JReg = new ProviderRegistry();
    h3JReg.registerParkingProvider(
      createMockProvider({
        id: 'p-h3j',
        getActiveSessions: async () => [],
        getHistory: async () => [
          {
            id: 'hist-h3j-stop',
            operationType: 'stop',
            vehicle: VEHICLE_A,
            zoneRef: 'ESRO',
            startedAt: '2026-12-06T12:00:00.000Z',
            endedAt: '2026-12-06T12:01:00.000Z',
            amount: { minorUnits: 120, currency: 'EUR' },
            status: 'ENDED',
            paymentStatus: 'UNKNOWN',
            providerRef: 'opref-h3j',
          },
        ],
      }),
    );
    const h3JClientCrash = createParkingClient({
      registry: h3JReg,
      operationStore: h3JStore,
      clock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'p-h3j' })],
    });
    await expect(h3JClientCrash.reconcileOperation('op-h3j')).rejects.toMatchObject({
      code: 'PROVIDER_ERROR',
    });
    const h3JClientRecover = createParkingClient({
      registry: h3JReg,
      operationStore: h3JBacking,
      clock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'p-h3j' })],
    });
    const h3JRes = await h3JClientRecover.reconcileOperation('op-h3j');
    expect(h3JRes.resolution).toBe('still_action_required');
    expect(h3JRes.operation.status).toBe('ACTION_REQUIRED');
    expect(h3JRes.action).toEqual(h3PendingAction);

    // H4: Same-millisecond, same-status recovery blocked by monotonic revision CAS
    const sameMsClock = new MutableClock('2026-12-06T12:00:00.000Z');
    const h4RevBacking = new InMemoryOperationStore();
    await h4RevBacking.saveOperation({
      id: 'op-h4-samems',
      idempotencyKey: 'idem-h4-samems',
      intentHash: 'sha256:h4samems',
      intent: { kind: 'start', zoneRef: 'ESRO', vehicle: VEHICLE_A, durationSeconds: 3600 },
      cityId: 'zaragoza',
      providerId: 'p-h4-samems',
      environment: 'demo',
      status: 'ACTION_REQUIRED',
      paymentStatus: 'PENDING',
      correlationId: 'corr-h4-samems',
      revision: 1,
      reconciliation: {
        pendingAction: {
          kind: 'redirect',
          url: 'https://pay.example.com/v1',
          allowedHost: 'pay.example.com',
          purpose: 'checkout',
        },
      },
      createdAt: sameMsClock.nowIso(),
      updatedAt: sameMsClock.nowIso(),
    });
    const h4LookupEntered = createDeferred<void>();
    const h4LookupGate = createDeferred<ParkingOutcome>();
    let lookupIdx = 0;
    const h4RevReg = new ProviderRegistry();
    h4RevReg.registerParkingProvider(
      createMockProvider({
        id: 'p-h4-samems',
        supportsNativeIdempotency: true,
        lookupOperation: async () => {
          lookupIdx += 1;
          if (lookupIdx === 1) {
            h4LookupEntered.resolve();
            return h4LookupGate.promise;
          }
          return {
            kind: 'action_required',
            action: {
              kind: 'redirect',
              url: 'https://pay.example.com/v2-newer',
              allowedHost: 'pay.example.com',
              purpose: 'checkout',
            },
          };
        },
      }),
    );
    // Clonar stores con distinta referencia manteniendo almacenamiento compartido para simular dos conexiones/procesos en el mismo ms
    const sharedOpsMap = h4RevBacking;
    const h4RevClientA = createParkingClient({
      registry: h4RevReg,
      operationStore: {
        saveOperation: (r, c) => sharedOpsMap.saveOperation(r, c),
        getOperation: (id) => sharedOpsMap.getOperation(id),
        getOperationByIdempotencyKey: (e, p, k) =>
          sharedOpsMap.getOperationByIdempotencyKey(e, p, k),
        listPendingOperations: (e) => sharedOpsMap.listPendingOperations(e),
        saveSession: (s, c) => sharedOpsMap.saveSession(s, c),
        getSession: (id) => sharedOpsMap.getSession(id),
        listSessions: (f) => sharedOpsMap.listSessions(f),
      },
      clock: sameMsClock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'p-h4-samems' })],
    });
    const h4RevClientB = createParkingClient({
      registry: h4RevReg,
      operationStore: {
        saveOperation: (r, c) => sharedOpsMap.saveOperation(r, c),
        getOperation: (id) => sharedOpsMap.getOperation(id),
        getOperationByIdempotencyKey: (e, p, k) =>
          sharedOpsMap.getOperationByIdempotencyKey(e, p, k),
        listPendingOperations: (e) => sharedOpsMap.listPendingOperations(e),
        saveSession: (s, c) => sharedOpsMap.saveSession(s, c),
        getSession: (id) => sharedOpsMap.getSession(id),
        listSessions: (f) => sharedOpsMap.listSessions(f),
      },
      clock: sameMsClock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'p-h4-samems' })],
    });
    const slowRec = h4RevClientA.reconcileOperation('op-h4-samems');
    await h4LookupEntered.promise;
    const fastRec = await h4RevClientB.reconcileOperation('op-h4-samems');
    expect(fastRec.action?.url).toBe('https://pay.example.com/v2-newer');
    h4LookupGate.resolve({
      kind: 'action_required',
      action: {
        kind: 'redirect',
        url: 'https://pay.example.com/v1-stale',
        allowedHost: 'pay.example.com',
        purpose: 'checkout',
      },
    });
    const slowRes = await slowRec;
    expect(slowRes.resolution).toBe('skipped_in_flight');
    expect(
      (await h4RevBacking.getOperation('op-h4-samems'))?.reconciliation?.pendingAction?.url,
    ).toBe('https://pay.example.com/v2-newer');

    // H6: Delayed empty getActiveSessions with stale listSessions snapshot cannot expire session concurrently extended in start-stop mode
    const h6ExtClock = new MutableClock('2026-12-06T12:00:00.000Z');
    const h6ExtBacking = new InMemoryOperationStore();
    const h6ListEntered = createDeferred<void>();
    const h6ListRelease = createDeferred<void>();
    let delayNextList = false;
    const staleLocalSnap: ParkingSession = {
      id: 'sess-h6-ext',
      cityId: 'zaragoza',
      providerId: 'p-h6-ext',
      adapterVersion: '0.1.0',
      mode: 'sandbox',
      environment: 'demo',
      flow: 'start-stop',
      status: 'ACTIVE',
      paymentStatus: 'PREAUTHORIZED',
      vehicle: VEHICLE_A,
      zoneRef: 'ESRO',
      startedAt: '2026-12-06T11:00:00.000Z',
      confirmedEndAt: '2026-12-06T11:30:00.000Z',
      lastSyncedAt: '2026-12-06T11:00:00.000Z',
    };
    await h6ExtBacking.saveSession(staleLocalSnap);
    const h6ExtProxyStore: OperationStore = {
      saveOperation: (r, c) => h6ExtBacking.saveOperation(r, c),
      getOperation: (id) => h6ExtBacking.getOperation(id),
      getOperationByIdempotencyKey: (e, p, k) =>
        h6ExtBacking.getOperationByIdempotencyKey(e, p, k),
      listPendingOperations: (e) => h6ExtBacking.listPendingOperations(e),
      saveSession: (s, c) => h6ExtBacking.saveSession(s, c),
      getSession: (id) => h6ExtBacking.getSession(id),
      listSessions: async (f) => {
        if (delayNextList && f?.activeOnly === true) {
          delayNextList = false;
          h6ListEntered.resolve();
          await h6ListRelease.promise;
          return [staleLocalSnap]; // Instantánea antigua previa a la extensión
        }
        return h6ExtBacking.listSessions(f);
      },
    };
    const h6ExtReg = new ProviderRegistry();
    h6ExtReg.registerParkingProvider(
      createMockProvider({
        id: 'p-h6-ext',
        confirm: async () => ({
          kind: 'confirmed',
          session: {
            id: 'sess-h6-ext',
            cityId: 'zaragoza',
            providerId: 'p-h6-ext',
            adapterVersion: '0.1.0',
            mode: 'sandbox',
            environment: 'demo',
            flow: 'start-stop',
            status: 'ACTIVE',
            paymentStatus: 'PREAUTHORIZED',
            vehicle: VEHICLE_A,
            zoneRef: 'ESRO',
            startedAt: '2026-12-06T11:00:00.000Z',
            lastSyncedAt: h6ExtClock.nowIso(),
          },
          providerRef: 'opref-h6-ext',
        }),
        getActiveSessions: async () => [],
      }),
    );
    const h6QueryClient = createParkingClient({
      registry: h6ExtReg,
      operationStore: h6ExtProxyStore,
      clock: h6ExtClock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'p-h6-ext' })],
    });
    const h6ExtClient = createParkingClient({
      registry: h6ExtReg,
      operationStore: h6ExtBacking,
      clock: h6ExtClock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'p-h6-ext' })],
    });
    delayNextList = true;
    const h6Q = h6QueryClient.getActiveSessions({ cityId: 'zaragoza', vehicle: VEHICLE_A });
    await h6ListEntered.promise;
    await h6ExtClient.extendParking({
      cityId: 'zaragoza',
      ticketRef: 'sess-h6-ext',
      vehicle: VEHICLE_A,
      durationSeconds: 900,
    });
    h6ListRelease.resolve();
    await h6Q;
    expect((await h6ExtBacking.getSession('sess-h6-ext'))?.status).toBe('ACTIVE');

    // H7a (stop con importe distinto al quote) & H7b (extend pagado con paymentStatus UNKNOWN) & M2 (stop zone/providerTicketRef mismatch)
    const h7M2Clock = new MutableClock('2026-12-06T12:00:00.000Z');
    const h7M2Store = new InMemoryOperationStore();
    const h7M2Sess = makeSession({
      id: 'sess-h7m2',
      providerId: 'p-h7m2',
      zoneRef: 'ESRO',
      providerTicketRef: 'tkt-h7m2',
      providerOperationRef: 'opref-h7m2-0',
      startedAt: '2026-12-06T12:00:00.000Z',
      confirmedEndAt: '2026-12-06T13:00:00.000Z',
      settlement: {
        authorizedAmount: { minorUnits: 120, currency: 'EUR' },
        capturedAmount: { minorUnits: 120, currency: 'EUR' },
        updatedAt: '2026-12-06T12:00:00.000Z',
      },
      lastSyncedAt: '2026-12-06T12:00:00.000Z',
    });
    await h7M2Store.saveSession(h7M2Sess);
    let mode72: 'stop-diff-amount' | 'extend-unknown-pay' = 'stop-diff-amount';
    const h7M2Reg = new ProviderRegistry();
    h7M2Reg.registerParkingProvider(
      createMockProvider({
        id: 'p-h7m2',
        prepare: async (intent) => ({
          operationId: 'prep-72',
          intent,
          expiresAt: new Date(h7M2Clock.nowMs() + 300_000).toISOString(),
          quote: {
            base: { minorUnits: intent.kind === 'stop' ? 30 : 60, currency: 'EUR' },
            total: { minorUnits: intent.kind === 'stop' ? 30 : 60, currency: 'EUR' },
          },
          ...(intent.kind === 'extend'
            ? {
                timeSteps: [
                  {
                    durationSeconds: 1800,
                    endAt: '2026-12-06T13:30:00.000Z',
                    cost: { minorUnits: 60, currency: 'EUR' },
                  },
                ],
              }
            : {}),
        }),
        confirm: async () => {
          throw new SdkError('OUTCOME_UNKNOWN', 'Timeout');
        },
        getActiveSessions: async () => (mode72 === 'stop-diff-amount' ? [h7M2Sess] : []),
        getHistory: async () =>
          mode72 === 'stop-diff-amount'
            ? [
                {
                  id: 'hist-stop-diff-amt',
                  operationType: 'stop',
                  vehicle: VEHICLE_A,
                  zoneRef: 'ESRO',
                  startedAt: '2026-12-06T12:00:00.000Z',
                  endedAt: '2026-12-06T12:00:05.000Z',
                  amount: { minorUnits: 45, currency: 'EUR' }, // Difiere del quote (30)
                  status: 'ENDED',
                  paymentStatus: 'REFUNDED',
                  providerRef: 'opref-stop-diff-amt',
                },
              ]
            : [
                {
                  id: 'hist-ext-unknown-pay',
                  operationType: 'extend',
                  vehicle: VEHICLE_A,
                  zoneRef: 'ESRO',
                  startedAt: '2026-12-06T12:00:00.000Z',
                  endedAt: '2026-12-06T13:30:00.000Z',
                  amount: { minorUnits: 60, currency: 'EUR' },
                  status: 'ACTIVE',
                  paymentStatus: 'UNKNOWN', // Pago desconocido
                  providerRef: 'opref-ext-unknown-pay',
                },
              ],
      }),
    );
    const h7M2Client = createParkingClient({
      registry: h7M2Reg,
      operationStore: h7M2Store,
      clock: h7M2Clock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'p-h7m2' })],
    });
    const s7a = await h7M2Client.stopParking({
      cityId: 'zaragoza',
      ticketRef: 'tkt-h7m2',
      vehicle: VEHICLE_A,
    });
    h7M2Clock.advanceBySeconds(361);
    const rec7a = await h7M2Client.reconcileOperation(s7a.operation.id);
    expect(rec7a.resolution).toBe('still_unknown');
    expect(rec7a.safeToRetry).toBe(false);
    await h7M2Store.saveOperation({
      ...rec7a.operation,
      status: 'REJECTED',
      reconciliation: { ...rec7a.operation.reconciliation, safeToRetry: false },
      updatedAt: h7M2Clock.nowIso(),
    });
    await h7M2Store.saveSession({
      ...h7M2Sess,
      status: 'ACTIVE',
      lastSyncedAt: h7M2Clock.nowIso(),
    });

    mode72 = 'extend-unknown-pay';
    const e7b = await h7M2Client.extendParking({
      cityId: 'zaragoza',
      ticketRef: 'tkt-h7m2',
      vehicle: VEHICLE_A,
      durationSeconds: 1800,
    });
    h7M2Clock.advanceBySeconds(361);
    const rec7b = await h7M2Client.reconcileOperation(e7b.operation.id);
    expect(rec7b.resolution).toBe('still_unknown');
    expect(rec7b.safeToRetry).toBe(false);

    // M2: Native stop lookup con session.id igual pero distinta zona y providerTicketRef contradictorio -> still_unknown
    const m2StopStore = new InMemoryOperationStore();
    await m2StopStore.saveSession(
      makeSession({
        id: 'sess-m2stop',
        providerId: 'nat-m2stop',
        zoneRef: 'ESRO',
        providerTicketRef: 'tkt-m2stop',
        lastSyncedAt: '2026-12-06T12:00:00.000Z',
      }),
    );
    const m2StopReg = new ProviderRegistry();
    m2StopReg.registerParkingProvider(
      createMockProvider({
        id: 'nat-m2stop',
        supportsNativeIdempotency: true,
        confirm: async () => {
          throw new SdkError('OUTCOME_UNKNOWN', 'Timeout');
        },
        lookupOperation: async () => ({
          kind: 'confirmed',
          providerRef: 'ref-m2stop',
          session: makeSession({
            id: 'sess-m2stop',
            providerId: 'nat-m2stop',
            zoneRef: 'ESNA',
            providerTicketRef: 'tkt-wrong-ticket',
            status: 'ENDED',
            endedAt: '2026-12-06T12:01:00.000Z',
            lastSyncedAt: '2026-12-06T12:01:00.000Z',
          }),
        }),
      }),
    );
    const m2StopClient = createParkingClient({
      registry: m2StopReg,
      operationStore: m2StopStore,
      clock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'nat-m2stop' })],
    });
    const m2StopRes = await m2StopClient.stopParking({
      cityId: 'zaragoza',
      ticketRef: 'tkt-m2stop',
      vehicle: VEHICLE_A,
    });
    const m2StopRec = await m2StopClient.reconcileOperation(m2StopRes.operation.id);
    expect(m2StopRec.resolution).toBe('still_unknown');
    expect(m2StopRec.operation.reconciliation?.lastErrorCode).toBe('VALIDATION_ERROR');
    expect((await m2StopStore.getSession('sess-m2stop'))?.zoneRef).toBe('ESRO');
  });

  it('closes all Codex Review #4 findings (H2 same-terminal settlement journal, H7a equivalent timezone startedAt, H4 omitted revision guard, H6 multi-session passive expiry, M2 omitted native ticketRef & wrong-zone extension)', async () => {
    const clock = new MutableClock('2026-12-06T12:00:00.000Z');

    // H2: Journal replay actualiza sesión ENDED de UNKNOWN a SETTLED + providerOperationRef nuevo
    const h2SettledStore = new InMemoryOperationStore();
    await h2SettledStore.saveSession(
      makeSession({
        id: 'sess-h2-settle',
        providerId: 'mock-provider',
        status: 'ENDED',
        paymentStatus: 'UNKNOWN',
        providerOperationRef: 'opref-old-unknown',
        endedAt: '2026-12-06T12:05:00.000Z',
        lastSyncedAt: '2026-12-06T12:05:00.000Z',
      }),
    );
    await h2SettledStore.saveOperation({
      id: 'op-h2-settle',
      idempotencyKey: 'idem-h2-settle',
      intentHash: 'sha256:h2settle',
      intent: { kind: 'stop', ticketRef: 'tkt-1', vehicle: VEHICLE_A },
      cityId: 'zaragoza',
      providerId: 'mock-provider',
      environment: 'demo',
      status: 'STOP_PENDING',
      paymentStatus: 'PENDING',
      correlationId: 'corr-h2-settle',
      revision: 2,
      reconciliation: {
        sessionId: 'sess-h2-settle',
        pendingCommit: {
          status: 'ENDED',
          paymentStatus: 'SETTLED',
          providerRef: 'opref-settled-final',
          session: makeSession({
            id: 'sess-h2-settle',
            providerId: 'mock-provider',
            status: 'ENDED',
            paymentStatus: 'SETTLED',
            providerOperationRef: 'opref-settled-final',
            endedAt: '2026-12-06T12:05:00.000Z',
            settlement: {
              authorizedAmount: { minorUnits: 120, currency: 'EUR' },
              settledAmount: { minorUnits: 40, currency: 'EUR' },
              updatedAt: '2026-12-06T12:05:00.000Z',
            },
            lastSyncedAt: '2026-12-06T12:05:00.000Z',
          }),
          safeToRetry: false,
          requiresManualReview: false,
          resolution: 'reconciled_confirmed',
        },
      },
      createdAt: '2026-12-06T12:00:00.000Z',
      updatedAt: '2026-12-06T12:05:00.000Z',
    });
    const h2Reg = new ProviderRegistry();
    h2Reg.registerParkingProvider(createMockProvider({ id: 'mock-provider' }));
    const h2Client = createParkingClient({
      registry: h2Reg,
      operationStore: h2SettledStore,
      clock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'mock-provider' })],
    });
    const h2Res = await h2Client.reconcileOperation('op-h2-settle');
    expect(h2Res.resolution).toBe('reconciled_confirmed');
    expect(h2Res.operation.paymentStatus).toBe('SETTLED');
    expect(h2Res.session?.paymentStatus).toBe('SETTLED');
    expect(h2Res.session?.providerOperationRef).toBe('opref-settled-final');

    // H4: saveOperation público sin revision no puede borrar revision existente
    await expect(
      h2SettledStore.saveOperation({
        ...h2Res.operation,
        revision: undefined,
        updatedAt: '2026-12-06T12:06:00.000Z',
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect((await h2SettledStore.getOperation('op-h2-settle'))?.revision).toBe(3);

    // H7a: Stop con startedAt en zona horaria +01:00 equivalente al instante UTC evita falso reconciled_not_executed
    const tzClock = new MutableClock('2026-12-06T12:00:00.000Z');
    const tzStore = new InMemoryOperationStore();
    const tzSess = makeSession({
      id: 'sess-tz',
      providerId: 'p-tz',
      providerTicketRef: 'tkt-tz',
      startedAt: '2026-12-06T12:00:00.000Z',
      confirmedEndAt: '2026-12-06T13:00:00.000Z',
      lastSyncedAt: '2026-12-06T12:00:00.000Z',
    });
    await tzStore.saveSession(tzSess);
    const tzReg = new ProviderRegistry();
    tzReg.registerParkingProvider(
      createMockProvider({
        id: 'p-tz',
        prepare: async (intent) => ({
          operationId: 'prep-tz',
          intent,
          expiresAt: '2026-12-06T12:05:00.000Z',
          quote: {
            base: { minorUnits: 30, currency: 'EUR' },
            total: { minorUnits: 30, currency: 'EUR' },
          },
        }),
        confirm: async () => {
          throw new SdkError('OUTCOME_UNKNOWN', 'Timeout');
        },
        getActiveSessions: async () => [tzSess], // Rancio activo
        getHistory: async () => [
          {
            id: 'hist-tz-stop',
            operationType: 'stop',
            vehicle: VEHICLE_A,
            zoneRef: 'ESRO',
            startedAt: '2026-12-06T13:00:00+01:00', // Mismo instante UTC que 12:00:00.000Z
            endedAt: '2026-12-06T13:00:10+01:00',
            amount: { minorUnits: 45, currency: 'EUR' },
            status: 'ENDED',
            paymentStatus: 'REFUNDED',
            providerRef: 'opref-tz-stop',
          },
        ],
      }),
    );
    const tzClient = createParkingClient({
      registry: tzReg,
      operationStore: tzStore,
      clock: tzClock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'p-tz' })],
    });
    const tzStop = await tzClient.stopParking({
      cityId: 'zaragoza',
      ticketRef: 'tkt-tz',
      vehicle: VEHICLE_A,
    });
    tzClock.advanceBySeconds(361);
    const tzRec = await tzClient.reconcileOperation(tzStop.operation.id);
    expect(tzRec.resolution).toBe('still_unknown');
    expect(tzRec.safeToRetry).toBe(false);

    // H6: Una lectura vacía de getActiveSessions expira TODAS las sesiones locales ya vencidas (no solo 1)
    const multiExpClock = new MutableClock('2026-12-06T14:00:00.000Z');
    const multiExpStore = new InMemoryOperationStore();
    await multiExpStore.saveSession(
      makeSession({
        id: 'sess-exp-1',
        providerId: 'p-exp',
        startedAt: '2026-12-06T11:00:00.000Z',
        confirmedEndAt: '2026-12-06T12:00:00.000Z',
        lastSyncedAt: '2026-12-06T11:30:00.000Z',
      }),
    );
    await multiExpStore.saveSession(
      makeSession({
        id: 'sess-exp-2',
        providerId: 'p-exp',
        startedAt: '2026-12-06T12:00:00.000Z',
        confirmedEndAt: '2026-12-06T13:00:00.000Z',
        lastSyncedAt: '2026-12-06T12:30:00.000Z',
      }),
    );
    const multiExpReg = new ProviderRegistry();
    multiExpReg.registerParkingProvider(
      createMockProvider({ id: 'p-exp', getActiveSessions: async () => [] }),
    );
    const multiExpClient = createParkingClient({
      registry: multiExpReg,
      operationStore: multiExpStore,
      clock: multiExpClock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'p-exp' })],
    });
    await multiExpClient.getActiveSessions({ cityId: 'zaragoza', vehicle: VEHICLE_A });
    expect((await multiExpStore.getSession('sess-exp-1'))?.status).toBe('EXPIRED');
    expect((await multiExpStore.getSession('sess-exp-2'))?.status).toBe('EXPIRED');

    // M2a: Native stop lookup que omite providerTicketRef conocido -> aislado en still_unknown
    const m2OmitStore = new InMemoryOperationStore();
    await m2OmitStore.saveSession(
      makeSession({
        id: 'sess-m2omit',
        providerId: 'nat-m2omit',
        zoneRef: 'ESRO',
        providerTicketRef: 'tkt-m2omit',
        lastSyncedAt: '2026-12-06T12:00:00.000Z',
      }),
    );
    const m2OmitReg = new ProviderRegistry();
    m2OmitReg.registerParkingProvider(
      createMockProvider({
        id: 'nat-m2omit',
        supportsNativeIdempotency: true,
        confirm: async () => {
          throw new SdkError('OUTCOME_UNKNOWN', 'Timeout');
        },
        lookupOperation: async () => ({
          kind: 'confirmed',
          providerRef: 'ref-m2omit',
          session: makeSession({
            id: 'sess-m2omit',
            providerId: 'nat-m2omit',
            zoneRef: 'ESRO',
            providerTicketRef: undefined, // Omite referencia de ticket conocida
            status: 'ENDED',
            endedAt: '2026-12-06T12:01:00.000Z',
            lastSyncedAt: '2026-12-06T12:01:00.000Z',
          }),
        }),
      }),
    );
    const m2OmitClient = createParkingClient({
      registry: m2OmitReg,
      operationStore: m2OmitStore,
      clock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'nat-m2omit' })],
    });
    const m2OmitStop = await m2OmitClient.stopParking({
      cityId: 'zaragoza',
      ticketRef: 'tkt-m2omit',
      vehicle: VEHICLE_A,
    });
    const m2OmitRec = await m2OmitClient.reconcileOperation(m2OmitStop.operation.id);
    expect(m2OmitRec.resolution).toBe('still_unknown');
    expect(m2OmitRec.operation.reconciliation?.lastErrorCode).toBe('VALIDATION_ERROR');
    expect((await m2OmitStore.getSession('sess-m2omit'))?.providerTicketRef).toBe(
      'tkt-m2omit',
    );

    // M2b: Extend no nativo devolviendo sesión de otra zona (ESNA vs ESRO) con ticket+pago coincidentes -> rechazado a still_unknown
    const m2ZoneClock = new MutableClock('2026-12-06T12:00:00.000Z');
    const m2ZoneStore = new InMemoryOperationStore();
    await m2ZoneStore.saveSession(
      makeSession({
        id: 'sess-m2zone',
        providerId: 'p-m2zone',
        zoneRef: 'ESRO',
        providerTicketRef: 'tkt-m2zone',
        confirmedEndAt: '2026-12-06T13:00:00.000Z',
        settlement: {
          authorizedAmount: { minorUnits: 120, currency: 'EUR' },
          capturedAmount: { minorUnits: 120, currency: 'EUR' },
          updatedAt: '2026-12-06T12:00:00.000Z',
        },
        lastSyncedAt: '2026-12-06T12:00:00.000Z',
      }),
    );
    const m2ZoneReg = new ProviderRegistry();
    m2ZoneReg.registerParkingProvider(
      createMockProvider({
        id: 'p-m2zone',
        prepare: async (intent) => ({
          operationId: 'prep-m2zone',
          intent,
          expiresAt: '2026-12-06T12:05:00.000Z',
          quote: {
            base: { minorUnits: 60, currency: 'EUR' },
            total: { minorUnits: 60, currency: 'EUR' },
          },
          timeSteps: [
            {
              durationSeconds: 1800,
              endAt: '2026-12-06T13:30:00.000Z',
              cost: { minorUnits: 60, currency: 'EUR' },
            },
          ],
        }),
        confirm: async () => {
          throw new SdkError('OUTCOME_UNKNOWN', 'Timeout');
        },
        getActiveSessions: async () => [
          makeSession({
            id: 'sess-m2zone',
            providerId: 'p-m2zone',
            zoneRef: 'ESNA', // Zona conflictiva
            providerTicketRef: 'tkt-m2zone',
            confirmedEndAt: '2026-12-06T13:30:00.000Z',
            settlement: {
              authorizedAmount: { minorUnits: 180, currency: 'EUR' },
              capturedAmount: { minorUnits: 180, currency: 'EUR' },
              updatedAt: '2026-12-06T12:01:00.000Z',
            },
            lastSyncedAt: '2026-12-06T12:01:00.000Z',
          }),
        ],
        getHistory: async () => [],
      }),
    );
    const m2ZoneClient = createParkingClient({
      registry: m2ZoneReg,
      operationStore: m2ZoneStore,
      clock: m2ZoneClock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'p-m2zone' })],
    });
    const m2ZoneExt = await m2ZoneClient.extendParking({
      cityId: 'zaragoza',
      ticketRef: 'tkt-m2zone',
      vehicle: VEHICLE_A,
      durationSeconds: 1800,
    });
    const m2ZoneRec = await m2ZoneClient.reconcileOperation(m2ZoneExt.operation.id);
    expect(m2ZoneRec.resolution).toBe('still_unknown');
    expect(m2ZoneRec.safeToRetry).toBe(false);
    expect((await m2ZoneStore.getSession('sess-m2zone'))?.zoneRef).toBe('ESRO');
  });

  it('closes all Codex Review #5 findings (H2 newer-lastSyncedAt & full settlement journal replay, H6 overlapping getActiveSessions live-refresh vs passive expiry + CAS ref guard, M2 foreign-provider/city start reconciliation isolation)', async () => {
    const clock = new MutableClock('2026-12-06T12:00:00.000Z');

    // H2a: Journal replay actualiza ENDED con paymentStatus=UNKNOWN aunque existing.lastSyncedAt > journaled.lastSyncedAt
    const h2aStore = new InMemoryOperationStore();
    await h2aStore.saveSession(
      makeSession({
        id: 'sess-h2a',
        providerId: 'mock-provider',
        status: 'ENDED',
        paymentStatus: 'UNKNOWN',
        providerOperationRef: 'opref-old',
        endedAt: '2026-12-06T12:05:00.000Z',
        lastSyncedAt: '2026-12-06T12:06:00.000Z',
      }),
    );
    await h2aStore.saveOperation({
      id: 'op-h2a',
      idempotencyKey: 'idem-h2a',
      intentHash: 'sha256:h2a',
      intent: { kind: 'stop', ticketRef: 'tkt-1', vehicle: VEHICLE_A },
      cityId: 'zaragoza',
      providerId: 'mock-provider',
      environment: 'demo',
      status: 'STOP_PENDING',
      paymentStatus: 'PENDING',
      correlationId: 'corr-h2a',
      revision: 2,
      reconciliation: {
        sessionId: 'sess-h2a',
        pendingCommit: {
          status: 'ENDED',
          paymentStatus: 'SETTLED',
          providerRef: 'opref-new',
          session: makeSession({
            id: 'sess-h2a',
            providerId: 'mock-provider',
            status: 'ENDED',
            paymentStatus: 'SETTLED',
            providerOperationRef: 'opref-new',
            endedAt: '2026-12-06T12:05:00.000Z',
            settlement: {
              authorizedAmount: { minorUnits: 120, currency: 'EUR' },
              settledAmount: { minorUnits: 45, currency: 'EUR' },
              releasedHoldAmount: { minorUnits: 75, currency: 'EUR' },
              providerPaymentRef: 'pay-h2a',
              updatedAt: '2026-12-06T12:05:00.000Z',
            },
            lastSyncedAt: '2026-12-06T12:05:00.000Z',
          }),
          safeToRetry: false,
          requiresManualReview: false,
          resolution: 'reconciled_confirmed',
        },
      },
      createdAt: '2026-12-06T12:00:00.000Z',
      updatedAt: '2026-12-06T12:06:00.000Z',
    });
    const h2Reg = new ProviderRegistry();
    h2Reg.registerParkingProvider(createMockProvider({ id: 'mock-provider' }));
    const h2aClient = createParkingClient({
      registry: h2Reg,
      operationStore: h2aStore,
      clock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'mock-provider' })],
    });
    const h2aRes = await h2aClient.reconcileOperation('op-h2a');
    expect(h2aRes.resolution).toBe('reconciled_confirmed');
    expect(h2aRes.operation.status).toBe('ENDED');
    expect(h2aRes.operation.paymentStatus).toBe('SETTLED');
    const h2aPersisted = await h2aStore.getSession('sess-h2a');
    expect(h2aPersisted?.paymentStatus).toBe('SETTLED');
    expect(h2aPersisted?.providerOperationRef).toBe('opref-new');
    expect(h2aPersisted?.settlement?.settledAmount?.minorUnits).toBe(45);
    expect(h2aPersisted?.settlement?.releasedHoldAmount?.minorUnits).toBe(75);
    expect(h2aPersisted?.settlement?.providerPaymentRef).toBe('pay-h2a');
    expect(Date.parse(h2aPersisted!.lastSyncedAt)).toBeGreaterThanOrEqual(
      Date.parse('2026-12-06T12:06:00.000Z'),
    );

    // H2b: Equal-timestamp journal replay persiste diferencias en authorizedAmount/releasedHoldAmount/providerPaymentRef
    const h2bStore = new InMemoryOperationStore();
    await h2bStore.saveSession(
      makeSession({
        id: 'sess-h2b',
        providerId: 'mock-provider',
        status: 'ENDED',
        paymentStatus: 'SETTLED',
        providerOperationRef: 'opref-eq',
        endedAt: '2026-12-06T12:05:00.000Z',
        settlement: {
          authorizedAmount: { minorUnits: 120, currency: 'EUR' },
          settledAmount: { minorUnits: 45, currency: 'EUR' },
          releasedHoldAmount: { minorUnits: 0, currency: 'EUR' },
          providerPaymentRef: 'pay-stale',
          updatedAt: '2026-12-06T12:05:00.000Z',
        },
        lastSyncedAt: '2026-12-06T12:05:00.000Z',
      }),
    );
    await h2bStore.saveOperation({
      id: 'op-h2b',
      idempotencyKey: 'idem-h2b',
      intentHash: 'sha256:h2b',
      intent: { kind: 'stop', ticketRef: 'tkt-1', vehicle: VEHICLE_A },
      cityId: 'zaragoza',
      providerId: 'mock-provider',
      environment: 'demo',
      status: 'STOP_PENDING',
      paymentStatus: 'PENDING',
      correlationId: 'corr-h2b',
      revision: 2,
      reconciliation: {
        sessionId: 'sess-h2b',
        pendingCommit: {
          status: 'ENDED',
          paymentStatus: 'SETTLED',
          providerRef: 'opref-eq',
          session: makeSession({
            id: 'sess-h2b',
            providerId: 'mock-provider',
            status: 'ENDED',
            paymentStatus: 'SETTLED',
            providerOperationRef: 'opref-eq',
            endedAt: '2026-12-06T12:05:00.000Z',
            settlement: {
              authorizedAmount: { minorUnits: 150, currency: 'EUR' },
              settledAmount: { minorUnits: 45, currency: 'EUR' },
              releasedHoldAmount: { minorUnits: 105, currency: 'EUR' },
              providerPaymentRef: 'pay-final',
              updatedAt: '2026-12-06T12:05:00.000Z',
            },
            lastSyncedAt: '2026-12-06T12:05:00.000Z',
          }),
          safeToRetry: false,
          requiresManualReview: false,
          resolution: 'reconciled_confirmed',
        },
      },
      createdAt: '2026-12-06T12:00:00.000Z',
      updatedAt: '2026-12-06T12:05:00.000Z',
    });
    const h2bClient = createParkingClient({
      registry: h2Reg,
      operationStore: h2bStore,
      clock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'mock-provider' })],
    });
    await h2bClient.reconcileOperation('op-h2b');
    const h2bPersisted = await h2bStore.getSession('sess-h2b');
    expect(h2bPersisted?.settlement?.authorizedAmount?.minorUnits).toBe(150);
    expect(h2bPersisted?.settlement?.releasedHoldAmount?.minorUnits).toBe(105);
    expect(h2bPersisted?.settlement?.providerPaymentRef).toBe('pay-final');

    // H6: Lecturas solapadas de getActiveSessions — consulta vieja vacía no expira refresco vivo concurrente y CAS protege providerOperationRef
    const h6Clock = new MutableClock('2026-12-06T12:30:00.000Z');
    const h6Store = new InMemoryOperationStore();
    const initialH6Session = makeSession({
      id: 'sess-h6-race',
      providerId: 'p-h6',
      startedAt: '2026-12-06T11:00:00.000Z',
      confirmedEndAt: '2026-12-06T12:00:00.000Z',
      providerOperationRef: 'opref-old',
      lastSyncedAt: '2026-12-06T11:30:00.000Z',
    });
    await h6Store.saveSession(initialH6Session);

    const listPaused = createDeferred<void>();
    const listEntered = createDeferred<void>();
    const origListSessions = h6Store.listSessions.bind(h6Store);
    let pauseListOnce = true;
    h6Store.listSessions = async (filter) => {
      const rows = await origListSessions(filter);
      if (filter?.activeOnly === true && pauseListOnce) {
        pauseListOnce = false;
        listEntered.resolve();
        await listPaused.promise;
      }
      return rows;
    };

    let activeQueryCall = 0;
    const h6Reg = new ProviderRegistry();
    h6Reg.registerParkingProvider(
      createMockProvider({
        id: 'p-h6',
        getActiveSessions: async () => {
          activeQueryCall += 1;
          if (activeQueryCall === 1) {
            return [];
          }
          return [
            {
              ...initialH6Session,
              providerOperationRef: 'opref-fresh',
            },
          ];
        },
      }),
    );
    const h6Client = createParkingClient({
      registry: h6Reg,
      operationStore: h6Store,
      clock: h6Clock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'p-h6' })],
    });

    const query1Promise = h6Client.getActiveSessions({
      cityId: 'zaragoza',
      vehicle: VEHICLE_A,
    });
    await listEntered.promise;

    await h6Client.getActiveSessions({
      cityId: 'zaragoza',
      vehicle: VEHICLE_A,
    });
    listPaused.resolve();
    await query1Promise;

    const afterH6 = await h6Store.getSession('sess-h6-race');
    expect(afterH6?.status).toBe('ACTIVE');
    expect(afterH6?.providerOperationRef).toBe('opref-fresh');

    await expect(
      h6Store.saveSession(
        {
          ...afterH6!,
          status: 'EXPIRED',
          endedAt: afterH6!.confirmedEndAt!,
          lastSyncedAt: '2026-12-06T12:30:00.000Z',
        },
        {
          expectedStatus: 'ACTIVE',
          expectedLastSyncedAt: afterH6!.lastSyncedAt,
          expectedConfirmedEndAt: afterH6!.confirmedEndAt ?? null,
          expectedProviderOperationRef: 'opref-old',
        },
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    // M2: Reconciliación de start no nativo no persiste ni devuelve sesiones de otro proveedor o ciudad
    const m2ForeignStore = new InMemoryOperationStore();
    const foreignProviderSession = makeSession({
      id: 'sess-foreign-provider',
      cityId: 'zaragoza',
      providerId: 'other-provider',
      startedAt: '2026-12-06T12:00:00.000Z',
      lastSyncedAt: '2026-12-06T12:00:00.000Z',
    });
    const foreignCitySession = makeSession({
      id: 'sess-foreign-city',
      cityId: 'madrid',
      providerId: 'mock-m2-foreign',
      startedAt: '2026-12-06T12:00:00.000Z',
      lastSyncedAt: '2026-12-06T12:00:00.000Z',
    });
    let m2ForeignBatch: ParkingSession[] = [foreignProviderSession];
    const m2ForeignReg = new ProviderRegistry();
    m2ForeignReg.registerParkingProvider(
      createMockProvider({
        id: 'mock-m2-foreign',
        supportsNativeIdempotency: false,
        confirm: async () => {
          throw new SdkError('OUTCOME_UNKNOWN', 'Timeout');
        },
        getActiveSessions: async () => m2ForeignBatch,
        getHistory: async () => [],
      }),
    );
    const m2ForeignClient = createParkingClient({
      registry: m2ForeignReg,
      operationStore: m2ForeignStore,
      clock,
      idGenerator: new SequentialIdGenerator('m2f'),
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'mock-m2-foreign' })],
    });

    const m2ForeignStart1 = await m2ForeignClient.startParking({
      cityId: 'zaragoza',
      zoneRef: 'ESRO',
      vehicle: VEHICLE_A,
      durationSeconds: 3600,
    });
    const m2ForeignRec1 = await m2ForeignClient.reconcileOperation(
      m2ForeignStart1.operation.id,
    );
    expect(m2ForeignRec1.resolution).toBe('still_unknown');
    expect(m2ForeignRec1.safeToRetry).toBe(false);
    expect(m2ForeignRec1.session).toBeUndefined();
    expect(await m2ForeignStore.getSession('sess-foreign-provider')).toBeNull();

    // Limpiar op pendiente antes del segundo start para misma matrícula
    await m2ForeignStore.saveOperation({
      ...m2ForeignRec1.operation,
      status: 'REJECTED',
      updatedAt: '2026-12-06T12:01:00.000Z',
    });
    m2ForeignBatch = [foreignCitySession];
    const m2ForeignStart2 = await m2ForeignClient.startParking({
      cityId: 'zaragoza',
      zoneRef: 'ESRO',
      vehicle: VEHICLE_A,
      durationSeconds: 3600,
    });
    const m2ForeignRec2 = await m2ForeignClient.reconcileOperation(
      m2ForeignStart2.operation.id,
    );
    expect(m2ForeignRec2.resolution).toBe('still_unknown');
    expect(m2ForeignRec2.safeToRetry).toBe(false);
    expect(m2ForeignRec2.session).toBeUndefined();
    expect(await m2ForeignStore.getSession('sess-foreign-city')).toBeNull();
  });

  it('closes all Codex Review #6 findings (H2 monotonic journal merge across active/terminal shortcuts, newer refund preservation, conflict retry/journal preservation, H6 epoch/CAS & foreign-row isolation, M2 non-blocking foreign active row)', async () => {
    const clock = new MutableClock('2026-12-06T12:00:00.000Z');
    const reg = new ProviderRegistry();
    reg.registerParkingProvider(createMockProvider({ id: 'mock-provider' }));

    // Finding #1a (H2): ACTIVE con confirmedEndAt posterior aplica pago/liquidación pendientes sin perder la extensión más reciente
    const f1aStore = new InMemoryOperationStore();
    const baseSess = makeSession({
      id: 'sess-f1a',
      providerId: 'mock-provider',
      status: 'ACTIVE',
      paymentStatus: 'UNKNOWN',
      confirmedEndAt: '2026-12-06T14:00:00.000Z',
      providerOperationRef: 'opref-later-ext',
      lastSyncedAt: '2026-12-06T12:10:00.000Z',
    });
    const { settlement: _omitSett1a, ...sessF1aWithoutSett } = baseSess;
    void _omitSett1a;
    await f1aStore.saveSession(sessF1aWithoutSett);
    await f1aStore.saveOperation({
      id: 'op-f1a',
      idempotencyKey: 'idem-f1a',
      intentHash: 'sha256:f1a',
      intent: {
        kind: 'extend',
        ticketRef: 'tkt-1',
        vehicle: VEHICLE_A,
        durationSeconds: 3600,
      },
      cityId: 'zaragoza',
      providerId: 'mock-provider',
      environment: 'demo',
      status: 'EXTEND_PENDING',
      paymentStatus: 'PENDING',
      correlationId: 'corr-f1a',
      revision: 2,
      reconciliation: {
        sessionId: 'sess-f1a',
        pendingCommit: {
          status: 'ACTIVE',
          paymentStatus: 'CAPTURED',
          providerRef: 'opref-cap',
          session: makeSession({
            id: 'sess-f1a',
            providerId: 'mock-provider',
            status: 'ACTIVE',
            paymentStatus: 'CAPTURED',
            confirmedEndAt: '2026-12-06T13:00:00.000Z',
            providerOperationRef: 'opref-cap',
            settlement: {
              authorizedAmount: { minorUnits: 180, currency: 'EUR' },
              capturedAmount: { minorUnits: 180, currency: 'EUR' },
              updatedAt: '2026-12-06T12:05:00.000Z',
            },
            lastSyncedAt: '2026-12-06T12:05:00.000Z',
          }),
          safeToRetry: false,
          requiresManualReview: false,
          resolution: 'reconciled_confirmed',
        },
      },
      createdAt: '2026-12-06T12:00:00.000Z',
      updatedAt: '2026-12-06T12:05:00.000Z',
    });
    const f1aClient = createParkingClient({
      registry: reg,
      operationStore: f1aStore,
      clock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'mock-provider' })],
    });
    const f1aRes = await f1aClient.reconcileOperation('op-f1a');
    expect(f1aRes.resolution).toBe('reconciled_confirmed');
    const f1aPersisted = await f1aStore.getSession('sess-f1a');
    expect(f1aPersisted?.confirmedEndAt).toBe('2026-12-06T14:00:00.000Z');
    expect(f1aPersisted?.paymentStatus).toBe('CAPTURED');
    expect(f1aPersisted?.settlement?.capturedAmount?.minorUnits).toBe(180);

    // Finding #1b (H2): EXPIRED con paymentStatus=UNKNOWN y journal ENDED/SETTLED conserva EXPIRED pero aplica liquidación SETTLED
    const f1bStore = new InMemoryOperationStore();
    const { settlement: _omitSett1b, ...sessF1bWithoutSett } = makeSession({
      id: 'sess-f1b',
      providerId: 'mock-provider',
      status: 'EXPIRED',
      paymentStatus: 'UNKNOWN',
      endedAt: '2026-12-06T13:00:00.000Z',
      lastSyncedAt: '2026-12-06T13:05:00.000Z',
    });
    void _omitSett1b;
    await f1bStore.saveSession(sessF1bWithoutSett);
    await f1bStore.saveOperation({
      id: 'op-f1b',
      idempotencyKey: 'idem-f1b',
      intentHash: 'sha256:f1b',
      intent: { kind: 'stop', ticketRef: 'tkt-1', vehicle: VEHICLE_A },
      cityId: 'zaragoza',
      providerId: 'mock-provider',
      environment: 'demo',
      status: 'STOP_PENDING',
      paymentStatus: 'PENDING',
      correlationId: 'corr-f1b',
      revision: 2,
      reconciliation: {
        sessionId: 'sess-f1b',
        pendingCommit: {
          status: 'ENDED',
          paymentStatus: 'SETTLED',
          providerRef: 'opref-stop-settle',
          session: makeSession({
            id: 'sess-f1b',
            providerId: 'mock-provider',
            status: 'ENDED',
            paymentStatus: 'SETTLED',
            providerOperationRef: 'opref-stop-settle',
            endedAt: '2026-12-06T12:05:00.000Z',
            settlement: {
              authorizedAmount: { minorUnits: 120, currency: 'EUR' },
              settledAmount: { minorUnits: 45, currency: 'EUR' },
              releasedHoldAmount: { minorUnits: 75, currency: 'EUR' },
              updatedAt: '2026-12-06T12:05:00.000Z',
            },
            lastSyncedAt: '2026-12-06T12:05:00.000Z',
          }),
          safeToRetry: false,
          requiresManualReview: false,
          resolution: 'reconciled_confirmed',
        },
      },
      createdAt: '2026-12-06T12:00:00.000Z',
      updatedAt: '2026-12-06T12:05:00.000Z',
    });
    const f1bClient = createParkingClient({
      registry: reg,
      operationStore: f1bStore,
      clock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'mock-provider' })],
    });
    const f1bRes = await f1bClient.reconcileOperation('op-f1b');
    expect(f1bRes.resolution).toBe('reconciled_confirmed');
    const f1bPersisted = await f1bStore.getSession('sess-f1b');
    expect(f1bPersisted?.status).toBe('EXPIRED');
    expect(f1bPersisted?.paymentStatus).toBe('SETTLED');
    expect(f1bPersisted?.settlement?.settledAmount?.minorUnits).toBe(45);
    expect(f1bPersisted?.settlement?.releasedHoldAmount?.minorUnits).toBe(75);

    // Finding #2 (H2): Journal SETTLED más antiguo NO sobreescribe reembolso REFUNDED más reciente ni borra refundedAmount
    const f2Store = new InMemoryOperationStore();
    await f2Store.saveSession(
      makeSession({
        id: 'sess-f2',
        providerId: 'mock-provider',
        status: 'ENDED',
        paymentStatus: 'REFUNDED',
        providerOperationRef: 'opref-refund-newer',
        endedAt: '2026-12-06T12:10:00.000Z',
        settlement: {
          authorizedAmount: { minorUnits: 120, currency: 'EUR' },
          settledAmount: { minorUnits: 45, currency: 'EUR' },
          refundedAmount: { minorUnits: 75, currency: 'EUR' },
          providerPaymentRef: 'pay-refund',
          updatedAt: '2026-12-06T12:10:00.000Z',
        },
        lastSyncedAt: '2026-12-06T12:10:00.000Z',
      }),
    );
    await f2Store.saveOperation({
      id: 'op-f2',
      idempotencyKey: 'idem-f2',
      intentHash: 'sha256:f2',
      intent: { kind: 'stop', ticketRef: 'tkt-1', vehicle: VEHICLE_A },
      cityId: 'zaragoza',
      providerId: 'mock-provider',
      environment: 'demo',
      status: 'STOP_PENDING',
      paymentStatus: 'PENDING',
      correlationId: 'corr-f2',
      revision: 2,
      reconciliation: {
        sessionId: 'sess-f2',
        pendingCommit: {
          status: 'ENDED',
          paymentStatus: 'SETTLED',
          providerRef: 'opref-settle-older',
          session: makeSession({
            id: 'sess-f2',
            providerId: 'mock-provider',
            status: 'ENDED',
            paymentStatus: 'SETTLED',
            providerOperationRef: 'opref-settle-older',
            endedAt: '2026-12-06T12:05:00.000Z',
            settlement: {
              authorizedAmount: { minorUnits: 120, currency: 'EUR' },
              settledAmount: { minorUnits: 45, currency: 'EUR' },
              updatedAt: '2026-12-06T12:05:00.000Z',
            },
            lastSyncedAt: '2026-12-06T12:05:00.000Z',
          }),
          safeToRetry: false,
          requiresManualReview: false,
          resolution: 'reconciled_confirmed',
        },
      },
      createdAt: '2026-12-06T12:00:00.000Z',
      updatedAt: '2026-12-06T12:05:00.000Z',
    });
    const f2Client = createParkingClient({
      registry: reg,
      operationStore: f2Store,
      clock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'mock-provider' })],
    });
    const f2Res = await f2Client.reconcileOperation('op-f2');
    expect(f2Res.resolution).toBe('reconciled_confirmed');
    const f2Persisted = await f2Store.getSession('sess-f2');
    expect(f2Persisted?.paymentStatus).toBe('REFUNDED');
    expect(f2Persisted?.settlement?.refundedAmount?.minorUnits).toBe(75);
    expect(f2Persisted?.providerOperationRef).toBe('opref-refund-newer');
    expect(f2Persisted?.lastSyncedAt).toBe('2026-12-06T12:10:00.000Z');

    // Finding #3 (H2): Reintento CAS ante conflicto transitorio y preservación de pendingCommit cuando persiste el conflicto
    const f3aStore = new InMemoryOperationStore();
    const f3aInitialSess = makeSession({
      id: 'sess-f3a',
      providerId: 'mock-provider',
      status: 'ACTIVE',
      paymentStatus: 'BALANCE_DEDUCTED',
      confirmedEndAt: '2026-12-06T13:00:00.000Z',
      lastSyncedAt: '2026-12-06T12:00:00.000Z',
    });
    await f3aStore.saveSession(f3aInitialSess);
    await f3aStore.saveOperation({
      id: 'op-f3a',
      idempotencyKey: 'idem-f3a',
      intentHash: 'sha256:f3a',
      intent: {
        kind: 'extend',
        ticketRef: 'tkt-1',
        vehicle: VEHICLE_A,
        durationSeconds: 1800,
      },
      cityId: 'zaragoza',
      providerId: 'mock-provider',
      environment: 'demo',
      status: 'EXTEND_PENDING',
      paymentStatus: 'PENDING',
      correlationId: 'corr-f3a',
      revision: 2,
      reconciliation: {
        sessionId: 'sess-f3a',
        pendingCommit: {
          status: 'ACTIVE',
          paymentStatus: 'CAPTURED',
          providerRef: 'opref-f3a-ext',
          session: makeSession({
            id: 'sess-f3a',
            providerId: 'mock-provider',
            status: 'ACTIVE',
            paymentStatus: 'CAPTURED',
            confirmedEndAt: '2026-12-06T13:30:00.000Z',
            providerOperationRef: 'opref-f3a-ext',
            settlement: {
              authorizedAmount: { minorUnits: 180, currency: 'EUR' },
              capturedAmount: { minorUnits: 180, currency: 'EUR' },
              updatedAt: '2026-12-06T12:05:00.000Z',
            },
            lastSyncedAt: '2026-12-06T12:05:00.000Z',
          }),
          safeToRetry: false,
          requiresManualReview: false,
          resolution: 'reconciled_confirmed',
        },
      },
      createdAt: '2026-12-06T12:00:00.000Z',
      updatedAt: '2026-12-06T12:05:00.000Z',
    });
    const origSaveF3a = f3aStore.saveSession.bind(f3aStore);
    let injectConcurrentUpdateOnce = true;
    f3aStore.saveSession = async (sess, cond) => {
      if (injectConcurrentUpdateOnce && sess.id === 'sess-f3a') {
        injectConcurrentUpdateOnce = false;
        await origSaveF3a({
          ...f3aInitialSess,
          paymentStatus: 'CAPTURED',
          providerOperationRef: 'opref-concurrent-read',
          lastSyncedAt: '2026-12-06T12:06:00.000Z',
        });
      }
      await origSaveF3a(sess, cond);
    };
    const f3aClient = createParkingClient({
      registry: reg,
      operationStore: f3aStore,
      clock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'mock-provider' })],
    });
    const f3aRes = await f3aClient.reconcileOperation('op-f3a');
    expect(f3aRes.resolution).toBe('reconciled_confirmed');
    const f3aPersisted = await f3aStore.getSession('sess-f3a');
    expect(f3aPersisted?.confirmedEndAt).toBe('2026-12-06T13:30:00.000Z');
    expect(f3aPersisted?.lastSyncedAt).toBe('2026-12-06T12:06:00.000Z');
    expect(f3aPersisted?.paymentStatus).toBe('CAPTURED');

    const f3bStore = new InMemoryOperationStore();
    await f3bStore.saveSession(f3aInitialSess);
    await f3bStore.saveOperation({
      id: 'op-f3b',
      idempotencyKey: 'idem-f3b',
      intentHash: 'sha256:f3b',
      intent: { kind: 'stop', ticketRef: 'tkt-1', vehicle: VEHICLE_A },
      cityId: 'zaragoza',
      providerId: 'mock-provider',
      environment: 'demo',
      status: 'STOP_PENDING',
      paymentStatus: 'PENDING',
      correlationId: 'corr-f3b',
      revision: 2,
      reconciliation: {
        sessionId: 'sess-f3a',
        pendingCommit: {
          status: 'ENDED',
          paymentStatus: 'SETTLED',
          providerRef: 'opref-f3b-stop',
          session: makeSession({
            id: 'sess-f3a',
            providerId: 'mock-provider',
            status: 'ENDED',
            paymentStatus: 'SETTLED',
            providerOperationRef: 'opref-f3b-stop',
            endedAt: '2026-12-06T12:05:00.000Z',
            lastSyncedAt: '2026-12-06T12:05:00.000Z',
          }),
          safeToRetry: false,
          requiresManualReview: false,
          resolution: 'reconciled_confirmed',
        },
      },
      createdAt: '2026-12-06T12:00:00.000Z',
      updatedAt: '2026-12-06T12:05:00.000Z',
    });
    const origSaveF3b = f3bStore.saveSession.bind(f3bStore);
    let blockJournalSaves = true;
    f3bStore.saveSession = async (sess, cond) => {
      if (blockJournalSaves && sess.id === 'sess-f3a') {
        throw new SdkError('CONFLICT', 'Simulated persistent session contention');
      }
      await origSaveF3b(sess, cond);
    };
    const f3bClient = createParkingClient({
      registry: reg,
      operationStore: f3bStore,
      clock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'mock-provider' })],
    });
    const f3bContended = await f3bClient.reconcileOperation('op-f3b');
    expect(f3bContended.resolution).toBe('skipped_in_flight');
    const f3bStillJournaled = await f3bStore.getOperation('op-f3b');
    expect(f3bStillJournaled?.status).toBe('STOP_PENDING');
    expect(f3bStillJournaled?.reconciliation?.pendingCommit).toBeDefined();

    blockJournalSaves = false;
    const f3bRecovered = await f3bClient.reconcileOperation('op-f3b');
    expect(f3bRecovered.resolution).toBe('reconciled_confirmed');
    expect(f3bRecovered.operation.status).toBe('ENDED');
    expect((await f3bStore.getSession('sess-f3a'))?.paymentStatus).toBe('SETTLED');

    // Finding #4 (H6): Epoch en proceso aborta expiración cuando solo cambia paymentStatus + expectedSession CAS falla en tienda
    const f4Clock = new MutableClock('2026-12-06T12:30:00.000Z');
    const f4Store = new InMemoryOperationStore();
    const f4Initial = makeSession({
      id: 'sess-f4-pay',
      providerId: 'p-f4',
      startedAt: '2026-12-06T11:00:00.000Z',
      confirmedEndAt: '2026-12-06T12:00:00.000Z',
      paymentStatus: 'BALANCE_DEDUCTED',
      providerOperationRef: 'opref-same',
      lastSyncedAt: '2026-12-06T11:30:00.000Z',
    });
    await f4Store.saveSession(f4Initial);

    const f4OrigList = f4Store.listSessions.bind(f4Store);
    const f4OrigSave = f4Store.saveSession.bind(f4Store);
    const f4Entered = createDeferred<void>();
    const f4Release = createDeferred<void>();
    let f4PauseOnce = true;
    let f4ExpiredSaveAttempts = 0;
    f4Store.listSessions = async (filter) => {
      const rows = await f4OrigList(filter);
      if (filter?.activeOnly === true && f4PauseOnce) {
        f4PauseOnce = false;
        f4Entered.resolve();
        await f4Release.promise;
      }
      return rows;
    };
    f4Store.saveSession = async (sess, cond) => {
      if (sess.id === 'sess-f4-pay' && sess.status === 'EXPIRED') {
        f4ExpiredSaveAttempts += 1;
      }
      await f4OrigSave(sess, cond);
    };

    let f4Call = 0;
    const f4Reg = new ProviderRegistry();
    f4Reg.registerParkingProvider(
      createMockProvider({
        id: 'p-f4',
        getActiveSessions: async () => {
          f4Call += 1;
          return f4Call === 1
            ? []
            : [{ ...f4Initial, paymentStatus: 'CAPTURED' }];
        },
      }),
    );
    const f4Client = createParkingClient({
      registry: f4Reg,
      operationStore: f4Store,
      clock: f4Clock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'p-f4' })],
    });
    const f4Q1 = f4Client.getActiveSessions({
      cityId: 'zaragoza',
      vehicle: VEHICLE_A,
    });
    await f4Entered.promise;
    await f4Client.getActiveSessions({ cityId: 'zaragoza', vehicle: VEHICLE_A });
    f4Release.resolve();
    await f4Q1;

    expect(f4ExpiredSaveAttempts).toBe(0);
    const f4After = await f4Store.getSession('sess-f4-pay');
    expect(f4After?.status).toBe('ACTIVE');
    expect(f4After?.paymentStatus).toBe('CAPTURED');
    await expect(
      f4Store.saveSession(
        {
          ...f4Initial,
          status: 'EXPIRED',
          endedAt: f4Initial.confirmedEndAt!,
          lastSyncedAt: '2026-12-06T12:35:00.000Z',
        },
        { expectedSession: f4Initial },
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    // Finding #5 (H6): Fila extranjera con id compartido se excluye de respuesta y no impide expirar sesión local
    const f5Clock = new MutableClock('2026-12-06T12:30:00.000Z');
    const f5Store = new InMemoryOperationStore();
    await f5Store.saveSession(
      makeSession({
        id: 'sess-shared-id',
        cityId: 'zaragoza',
        providerId: 'p-f5',
        startedAt: '2026-12-06T11:00:00.000Z',
        confirmedEndAt: '2026-12-06T12:00:00.000Z',
        lastSyncedAt: '2026-12-06T11:30:00.000Z',
      }),
    );
    const f5Reg = new ProviderRegistry();
    f5Reg.registerParkingProvider(
      createMockProvider({
        id: 'p-f5',
        getActiveSessions: async () => [
          makeSession({
            id: 'sess-shared-id',
            cityId: 'madrid',
            providerId: 'p-f5',
            startedAt: '2026-12-06T11:00:00.000Z',
            confirmedEndAt: '2026-12-06T13:00:00.000Z',
            lastSyncedAt: '2026-12-06T12:30:00.000Z',
          }),
        ],
      }),
    );
    const f5Client = createParkingClient({
      registry: f5Reg,
      operationStore: f5Store,
      clock: f5Clock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'p-f5' })],
    });
    const f5Live = await f5Client.getActiveSessions({
      cityId: 'zaragoza',
      vehicle: VEHICLE_A,
    });
    expect(f5Live).toHaveLength(0);
    const f5Local = await f5Store.getSession('sess-shared-id');
    expect(f5Local?.cityId).toBe('zaragoza');
    expect(f5Local?.status).toBe('EXPIRED');

    // Finding #6 (M2): Fila activa de otra ciudad no bloquea reconciliación positiva contra getHistory
    const f6Clock = new MutableClock('2026-12-06T12:00:00.000Z');
    const f6Store = new InMemoryOperationStore();
    const f6Reg = new ProviderRegistry();
    f6Reg.registerParkingProvider(
      createMockProvider({
        id: 'p-f6',
        supportsNativeIdempotency: false,
        confirm: async () => {
          throw new SdkError('OUTCOME_UNKNOWN', 'Timeout');
        },
        getActiveSessions: async () => [
          makeSession({
            id: 'sess-madrid-blocker',
            cityId: 'madrid',
            providerId: 'p-f6',
            vehicle: VEHICLE_A,
            startedAt: '2026-12-06T12:00:00.000Z',
            lastSyncedAt: '2026-12-06T12:00:00.000Z',
          }),
        ],
        getHistory: async () => [
          {
            id: 'hist-f6-zgz-start',
            operationType: 'start',
            vehicle: VEHICLE_A,
            zoneRef: 'ESRO',
            startedAt: '2026-12-06T12:00:05.000Z',
            endedAt: '2026-12-06T13:00:05.000Z',
            amount: { minorUnits: 120, currency: 'EUR' },
            status: 'ACTIVE',
            paymentStatus: 'BALANCE_DEDUCTED',
            providerRef: 'opref-f6-zgz',
          },
        ],
      }),
    );
    const f6Client = createParkingClient({
      registry: f6Reg,
      operationStore: f6Store,
      clock: f6Clock,
      idGenerator: new SequentialIdGenerator('f6'),
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'p-f6' })],
    });
    const f6Start = await f6Client.startParking({
      cityId: 'zaragoza',
      zoneRef: 'ESRO',
      vehicle: VEHICLE_A,
      durationSeconds: 3600,
    });
    const f6Rec = await f6Client.reconcileOperation(f6Start.operation.id);
    expect(f6Rec.resolution).toBe('reconciled_confirmed');
    expect(f6Rec.operation.status).toBe('ENDED');
    expect(f6Rec.operation.providerRef).toBe('opref-f6-zgz');
    expect(await f6Store.getSession('sess-madrid-blocker')).toBeNull();
  });

  it('closes all Codex Review #7 findings (journal replay session identity isolation, getActiveSessions monotonic snapshot guard, and pendingCommit preservation in markStillUnknownOrActionRequired)', async () => {
    const reg = new ProviderRegistry();
    reg.registerParkingProvider(createMockProvider({ id: 'mock-provider' }));

    // Finding #1 (High): Journal con id colisionado con sesión de otro proveedor/ciudad se cuarentena sin mutar la sesión ajena ni perder pendingCommit
    const colClock = new MutableClock('2026-12-06T12:00:00.000Z');
    const colStore = new InMemoryOperationStore();
    await colStore.saveSession(
      makeSession({
        id: 'sess-id-collision',
        cityId: 'madrid',
        providerId: 'other-provider',
        status: 'ACTIVE',
        paymentStatus: 'BALANCE_DEDUCTED',
        providerTicketRef: 'tkt-mad',
        lastSyncedAt: '2026-12-06T12:00:00.000Z',
      }),
    );
    await colStore.saveOperation({
      id: 'op-zgz-collision',
      idempotencyKey: 'idem-zgz-col',
      intentHash: 'sha256:zgzcol',
      intent: { kind: 'stop', ticketRef: 'tkt-zgz', vehicle: VEHICLE_A },
      cityId: 'zaragoza',
      providerId: 'mock-provider',
      environment: 'demo',
      status: 'STOP_PENDING',
      paymentStatus: 'PENDING',
      correlationId: 'corr-zgz-col',
      revision: 2,
      reconciliation: {
        sessionId: 'sess-id-collision',
        pendingCommit: {
          status: 'ENDED',
          paymentStatus: 'SETTLED',
          providerRef: 'opref-zgz-settle',
          session: makeSession({
            id: 'sess-id-collision',
            cityId: 'zaragoza',
            providerId: 'mock-provider',
            status: 'ENDED',
            paymentStatus: 'SETTLED',
            providerTicketRef: 'tkt-zgz',
            providerOperationRef: 'opref-zgz-settle',
            endedAt: '2026-12-06T12:05:00.000Z',
            settlement: {
              authorizedAmount: { minorUnits: 120, currency: 'EUR' },
              settledAmount: { minorUnits: 45, currency: 'EUR' },
              updatedAt: '2026-12-06T12:05:00.000Z',
            },
            lastSyncedAt: '2026-12-06T12:05:00.000Z',
          }),
          safeToRetry: false,
          requiresManualReview: false,
          resolution: 'reconciled_confirmed',
        },
      },
      createdAt: '2026-12-06T12:00:00.000Z',
      updatedAt: '2026-12-06T12:05:00.000Z',
    });
    const colClient = createParkingClient({
      registry: reg,
      operationStore: colStore,
      clock: colClock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'mock-provider' })],
    });
    const colRes = await colClient.reconcileOperation('op-zgz-collision');
    expect(colRes.resolution).toBe('still_unknown');
    expect(colRes.safeToRetry).toBe(false);
    expect(colRes.operation.status).toBe('UNKNOWN');
    expect(colRes.operation.reconciliation?.requiresManualReview).toBe(true);
    expect(colRes.operation.reconciliation?.lastErrorCode).toBe('CONFLICT');
    expect(colRes.operation.reconciliation?.pendingCommit).toBeDefined();

    const untouchedMadrid = await colStore.getSession('sess-id-collision');
    expect(untouchedMadrid?.cityId).toBe('madrid');
    expect(untouchedMadrid?.providerId).toBe('other-provider');
    expect(untouchedMadrid?.status).toBe('ACTIVE');
    expect(untouchedMadrid?.paymentStatus).toBe('BALANCE_DEDUCTED');
    expect(untouchedMadrid?.providerTicketRef).toBe('tkt-mad');

    // Finding #2 (Medium): getActiveSessions en T=12:12 con snapshot rancio (12:00 o igual-timestamp sin pago) NO pisa evidencia CAPTURED local más reciente (12:10)
    const staleClock = new MutableClock('2026-12-06T12:12:00.000Z');
    const staleStoreA = new InMemoryOperationStore();
    await staleStoreA.saveSession(
      makeSession({
        id: 'sess-stale-snap-a',
        providerId: 'p-stale',
        status: 'ACTIVE',
        paymentStatus: 'CAPTURED',
        settlement: {
          authorizedAmount: { minorUnits: 120, currency: 'EUR' },
          capturedAmount: { minorUnits: 120, currency: 'EUR' },
          updatedAt: '2026-12-06T12:10:00.000Z',
        },
        lastSyncedAt: '2026-12-06T12:10:00.000Z',
      }),
    );
    const { settlement: _omitStaleSett, ...staleWithoutSett } = makeSession({
      id: 'sess-stale-snap-a',
      providerId: 'p-stale',
      status: 'ACTIVE',
      paymentStatus: 'UNKNOWN',
      lastSyncedAt: '2026-12-06T12:00:00.000Z',
    });
    void _omitStaleSett;
    let returnedSnap: ParkingSession = staleWithoutSett;
    const staleReg = new ProviderRegistry();
    staleReg.registerParkingProvider(
      createMockProvider({
        id: 'p-stale',
        getActiveSessions: async () => [returnedSnap],
      }),
    );
    const staleClientA = createParkingClient({
      registry: staleReg,
      operationStore: staleStoreA,
      clock: staleClock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'p-stale' })],
    });
    await staleClientA.getActiveSessions({
      cityId: 'zaragoza',
      vehicle: VEHICLE_A,
    });
    const afterStaleA = await staleStoreA.getSession('sess-stale-snap-a');
    expect(afterStaleA?.lastSyncedAt).toBe('2026-12-06T12:10:00.000Z');
    expect(afterStaleA?.paymentStatus).toBe('CAPTURED');
    expect(afterStaleA?.settlement?.capturedAmount?.minorUnits).toBe(120);

    // Subcaso B: timestamp igual (12:10 == 12:10) con degradación financiera UNKNOWN / sin settlement también se rechaza
    const staleStoreB = new InMemoryOperationStore();
    await staleStoreB.saveSession(
      makeSession({
        id: 'sess-stale-snap-b',
        providerId: 'p-stale',
        status: 'ACTIVE',
        paymentStatus: 'CAPTURED',
        settlement: {
          authorizedAmount: { minorUnits: 120, currency: 'EUR' },
          capturedAmount: { minorUnits: 120, currency: 'EUR' },
          updatedAt: '2026-12-06T12:10:00.000Z',
        },
        lastSyncedAt: '2026-12-06T12:10:00.000Z',
      }),
    );
    const { settlement: _omitStaleSettB, ...equalTsDegraded } = makeSession({
      id: 'sess-stale-snap-b',
      providerId: 'p-stale',
      status: 'ACTIVE',
      paymentStatus: 'UNKNOWN',
      lastSyncedAt: '2026-12-06T12:10:00.000Z',
    });
    void _omitStaleSettB;
    returnedSnap = equalTsDegraded;
    const staleClientB = createParkingClient({
      registry: staleReg,
      operationStore: staleStoreB,
      clock: staleClock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'p-stale' })],
    });
    await staleClientB.getActiveSessions({
      cityId: 'zaragoza',
      vehicle: VEHICLE_A,
    });
    const afterStaleB = await staleStoreB.getSession('sess-stale-snap-b');
    expect(afterStaleB?.paymentStatus).toBe('CAPTURED');
    expect(afterStaleB?.settlement?.capturedAmount?.minorUnits).toBe(120);
  });

  it('closes all Codex Review #8 findings (provider-scoped ticket fallback in native stop lookup, ACTION_REQUIRED journal collision quarantined to UNKNOWN without checkout action, and equal-timestamp partial settlement guard)', async () => {
    const clock = new MutableClock('2026-12-06T12:00:00.000Z');

    // Finding #1 (High): Native stop confirmation sin session en respuesta NO cierra sesión homónima de otro proveedor
    const stopIsoStore = new InMemoryOperationStore();
    await stopIsoStore.saveSession(
      makeSession({
        id: 'sess-other-prov',
        cityId: 'zaragoza',
        providerId: 'other-provider',
        providerTicketRef: 'tkt-shared',
        status: 'ACTIVE',
        lastSyncedAt: '2026-12-06T12:00:00.000Z',
      }),
    );
    await stopIsoStore.saveOperation({
      id: 'op-stop-prov-a',
      idempotencyKey: 'idem-stop-prov-a',
      intentHash: 'sha256:stopprova',
      intent: { kind: 'stop', ticketRef: 'tkt-shared', vehicle: VEHICLE_A },
      cityId: 'zaragoza',
      providerId: 'prov-a',
      environment: 'demo',
      status: 'STOP_PENDING',
      paymentStatus: 'PENDING',
      correlationId: 'corr-stop-prov-a',
      revision: 1,
      createdAt: '2026-12-06T12:00:00.000Z',
      updatedAt: '2026-12-06T12:00:00.000Z',
    });
    const stopIsoReg = new ProviderRegistry();
    stopIsoReg.registerParkingProvider(
      createMockProvider({
        id: 'prov-a',
        supportsNativeIdempotency: true,
        lookupOperation: async () => ({
          kind: 'confirmed',
          providerRef: 'ref-stop-a',
        }),
      }),
    );
    const stopIsoClient = createParkingClient({
      registry: stopIsoReg,
      operationStore: stopIsoStore,
      clock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'prov-a' })],
    });
    const stopIsoRec = await stopIsoClient.reconcileOperation('op-stop-prov-a');
    expect(stopIsoRec.resolution).toBe('reconciled_confirmed');
    expect(stopIsoRec.operation.status).toBe('ENDED');
    expect((await stopIsoStore.getSession('sess-other-prov'))?.status).toBe(
      'ACTIVE',
    );

    // Finding #2 (Medium): Colisión de journal en ACTION_REQUIRED transiciona a UNKNOWN, retira pendingAction y preserva pendingCommit
    const arStore = new InMemoryOperationStore();
    await arStore.saveSession(
      makeSession({
        id: 'sess-ar-col',
        cityId: 'madrid',
        providerId: 'other-provider',
        providerTicketRef: 'tkt-mad',
        status: 'ACTIVE',
        lastSyncedAt: '2026-12-06T12:00:00.000Z',
      }),
    );
    await arStore.saveOperation({
      id: 'op-ar-col',
      idempotencyKey: 'idem-ar-col',
      intentHash: 'sha256:arcol',
      intent: { kind: 'stop', ticketRef: 'tkt-zgz', vehicle: VEHICLE_A },
      cityId: 'zaragoza',
      providerId: 'mock-provider',
      environment: 'demo',
      status: 'ACTION_REQUIRED',
      paymentStatus: 'PENDING',
      correlationId: 'corr-ar-col',
      revision: 2,
      reconciliation: {
        sessionId: 'sess-ar-col',
        pendingAction: {
          kind: 'redirect',
          url: 'https://checkout.example/pay',
          allowedHost: 'checkout.example',
          purpose: 'checkout',
        },
        pendingCommit: {
          status: 'ENDED',
          paymentStatus: 'SETTLED',
          providerRef: 'opref-zgz-ar',
          session: makeSession({
            id: 'sess-ar-col',
            cityId: 'zaragoza',
            providerId: 'mock-provider',
            providerTicketRef: 'tkt-zgz',
            status: 'ENDED',
            paymentStatus: 'SETTLED',
            endedAt: '2026-12-06T12:05:00.000Z',
            lastSyncedAt: '2026-12-06T12:05:00.000Z',
          }),
          safeToRetry: false,
          requiresManualReview: false,
          resolution: 'reconciled_confirmed',
        },
      },
      createdAt: '2026-12-06T12:00:00.000Z',
      updatedAt: '2026-12-06T12:05:00.000Z',
    });
    const arReg = new ProviderRegistry();
    arReg.registerParkingProvider(createMockProvider({ id: 'mock-provider' }));
    const arClient = createParkingClient({
      registry: arReg,
      operationStore: arStore,
      clock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'mock-provider' })],
    });
    const arRes = await arClient.reconcileOperation('op-ar-col');
    expect(arRes.resolution).toBe('still_unknown');
    expect(arRes.safeToRetry).toBe(false);
    expect(arRes.action).toBeUndefined();
    expect(arRes.operation.status).toBe('UNKNOWN');
    expect(arRes.operation.reconciliation?.requiresManualReview).toBe(true);
    expect(arRes.operation.reconciliation?.pendingAction).toBeUndefined();
    expect(arRes.operation.reconciliation?.pendingCommit).toBeDefined();
    const untouchedArMadrid = await arStore.getSession('sess-ar-col');
    expect(untouchedArMadrid?.cityId).toBe('madrid');
    expect(untouchedArMadrid?.status).toBe('ACTIVE');

    // Finding #3 (Medium): Snapshot equal-timestamp CAPTURED con settlement parcial `{ updatedAt }` NO borra evidencia capturada
    const partialClock = new MutableClock('2026-12-06T12:12:00.000Z');
    const partialStore = new InMemoryOperationStore();
    await partialStore.saveSession(
      makeSession({
        id: 'sess-partial-sett',
        providerId: 'p-partial',
        status: 'ACTIVE',
        paymentStatus: 'CAPTURED',
        settlement: {
          authorizedAmount: { minorUnits: 120, currency: 'EUR' },
          capturedAmount: { minorUnits: 120, currency: 'EUR' },
          providerPaymentRef: 'pay-keep',
          updatedAt: '2026-12-06T12:10:00.000Z',
        },
        lastSyncedAt: '2026-12-06T12:10:00.000Z',
      }),
    );
    const partialReg = new ProviderRegistry();
    partialReg.registerParkingProvider(
      createMockProvider({
        id: 'p-partial',
        getActiveSessions: async () => [
          makeSession({
            id: 'sess-partial-sett',
            providerId: 'p-partial',
            status: 'ACTIVE',
            paymentStatus: 'CAPTURED',
            settlement: {
              updatedAt: '2026-12-06T12:10:00.000Z',
            },
            lastSyncedAt: '2026-12-06T12:10:00.000Z',
          }),
        ],
      }),
    );
    const partialClient = createParkingClient({
      registry: partialReg,
      operationStore: partialStore,
      clock: partialClock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'p-partial' })],
    });
    await partialClient.getActiveSessions({
      cityId: 'zaragoza',
      vehicle: VEHICLE_A,
    });
    const afterPartial = await partialStore.getSession('sess-partial-sett');
    expect(afterPartial?.lastSyncedAt).toBe('2026-12-06T12:10:00.000Z');
    expect(afterPartial?.paymentStatus).toBe('CAPTURED');
    expect(afterPartial?.settlement?.authorizedAmount?.minorUnits).toBe(120);
    expect(afterPartial?.settlement?.capturedAmount?.minorUnits).toBe(120);
    expect(afterPartial?.settlement?.providerPaymentRef).toBe('pay-keep');
  });

  it('closes Codex Review #9 finding (newer-lastSyncedAt snapshots with same-revision partial or degraded payment fields preserve local payment evidence)', async () => {
    const rev9Clock = new MutableClock('2026-12-06T12:12:00.000Z');
    const rev9Store = new InMemoryOperationStore();
    await rev9Store.saveSession(
      makeSession({
        id: 'sess-rev9',
        providerId: 'p-rev9',
        status: 'ACTIVE',
        paymentStatus: 'CAPTURED',
        providerOperationRef: 'opref-keep',
        settlement: {
          authorizedAmount: { minorUnits: 120, currency: 'EUR' },
          capturedAmount: { minorUnits: 120, currency: 'EUR' },
          providerPaymentRef: 'pay-keep',
          updatedAt: '2026-12-06T12:10:00.000Z',
        },
        lastSyncedAt: '2026-12-06T12:10:00.000Z',
      }),
    );

    const { settlement: _omitRev9Sett, ...rev9NoSettBase } = makeSession({
      id: 'sess-rev9',
      providerId: 'p-rev9',
      status: 'ACTIVE',
      paymentStatus: 'UNKNOWN',
      providerOperationRef: 'opref-degraded',
      lastSyncedAt: '2026-12-06T12:13:00.000Z',
    });
    void _omitRev9Sett;

    let rev9NextSnap: ParkingSession = makeSession({
      id: 'sess-rev9',
      providerId: 'p-rev9',
      status: 'ACTIVE',
      paymentStatus: 'CAPTURED',
      providerOperationRef: 'opref-stale',
      settlement: {
        updatedAt: '2026-12-06T12:10:00.000Z',
      },
      lastSyncedAt: '2026-12-06T12:11:00.000Z',
    });

    const rev9Reg = new ProviderRegistry();
    rev9Reg.registerParkingProvider(
      createMockProvider({
        id: 'p-rev9',
        getActiveSessions: async () => [rev9NextSnap],
      }),
    );
    const rev9Client = createParkingClient({
      registry: rev9Reg,
      operationStore: rev9Store,
      clock: rev9Clock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'p-rev9' })],
    });

    // 1. Snapshot con lastSyncedAt posterior (12:11 > 12:10) y misma revisión de settlement parcial conserva capturedAmount, providerPaymentRef y providerOperationRef
    await rev9Client.getActiveSessions({
      cityId: 'zaragoza',
      vehicle: VEHICLE_A,
    });
    const afterPartialRev9 = await rev9Store.getSession('sess-rev9');
    expect(afterPartialRev9?.paymentStatus).toBe('CAPTURED');
    expect(afterPartialRev9?.providerOperationRef).toBe('opref-keep');
    expect(afterPartialRev9?.settlement?.authorizedAmount?.minorUnits).toBe(120);
    expect(afterPartialRev9?.settlement?.capturedAmount?.minorUnits).toBe(120);
    expect(afterPartialRev9?.settlement?.providerPaymentRef).toBe('pay-keep');
    expect(afterPartialRev9?.settlement?.updatedAt).toBe(
      '2026-12-06T12:10:00.000Z',
    );

    // 2. Snapshot más reciente (12:13) degradado a UNKNOWN sin settlement conserva evidencia local CAPTURED
    rev9Clock.advanceBySeconds(60);
    rev9NextSnap = rev9NoSettBase;
    await rev9Client.getActiveSessions({
      cityId: 'zaragoza',
      vehicle: VEHICLE_A,
    });
    const afterDegradedRev9 = await rev9Store.getSession('sess-rev9');
    expect(afterDegradedRev9?.paymentStatus).toBe('CAPTURED');
    expect(afterDegradedRev9?.settlement?.capturedAmount?.minorUnits).toBe(120);
    expect(afterDegradedRev9?.settlement?.providerPaymentRef).toBe('pay-keep');
    expect(afterDegradedRev9?.providerOperationRef).toBe('opref-keep');

    // 3. Una revisión de settlement genuinamente posterior (12:14) SÍ actualiza capturedAmount preservando pay-keep
    rev9Clock.advanceBySeconds(60);
    rev9NextSnap = makeSession({
      id: 'sess-rev9',
      providerId: 'p-rev9',
      status: 'ACTIVE',
      paymentStatus: 'CAPTURED',
      settlement: {
        capturedAmount: { minorUnits: 180, currency: 'EUR' },
        updatedAt: '2026-12-06T12:14:00.000Z',
      },
      lastSyncedAt: '2026-12-06T12:14:00.000Z',
    });
    await rev9Client.getActiveSessions({
      cityId: 'zaragoza',
      vehicle: VEHICLE_A,
    });
    const afterUpgradedRev9 = await rev9Store.getSession('sess-rev9');
    expect(afterUpgradedRev9?.paymentStatus).toBe('CAPTURED');
    expect(afterUpgradedRev9?.settlement?.capturedAmount?.minorUnits).toBe(180);
    expect(afterUpgradedRev9?.settlement?.providerPaymentRef).toBe('pay-keep');
    expect(afterUpgradedRev9?.settlement?.updatedAt).toBe(
      '2026-12-06T12:14:00.000Z',
    );

    // 4. Un snapshot UNKNOWN con settlement.updatedAt posterior vacío NO adelanta settlement.updatedAt local ni bloquea revisión genuina posterior
    const rev10Clock = new MutableClock('2026-12-06T12:11:00.000Z');
    const rev10Store = new InMemoryOperationStore();
    await rev10Store.saveSession(
      makeSession({
        id: 'sess-rev10',
        providerId: 'p-rev10',
        status: 'ACTIVE',
        paymentStatus: 'CAPTURED',
        providerOperationRef: 'opref-keep',
        settlement: {
          authorizedAmount: { minorUnits: 120, currency: 'EUR' },
          capturedAmount: { minorUnits: 120, currency: 'EUR' },
          providerPaymentRef: 'pay-keep',
          updatedAt: '2026-12-06T12:10:00.000Z',
        },
        lastSyncedAt: '2026-12-06T12:10:00.000Z',
      }),
    );
    let rev10Snap: ParkingSession = makeSession({
      id: 'sess-rev10',
      providerId: 'p-rev10',
      status: 'ACTIVE',
      paymentStatus: 'UNKNOWN',
      settlement: {
        updatedAt: '2026-12-06T12:11:00.000Z',
      },
      lastSyncedAt: '2026-12-06T12:11:00.000Z',
    });
    const rev10Reg = new ProviderRegistry();
    rev10Reg.registerParkingProvider(
      createMockProvider({
        id: 'p-rev10',
        getActiveSessions: async () => [rev10Snap],
      }),
    );
    const rev10Client = createParkingClient({
      registry: rev10Reg,
      operationStore: rev10Store,
      clock: rev10Clock,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'p-rev10' })],
    });

    await rev10Client.getActiveSessions({
      cityId: 'zaragoza',
      vehicle: VEHICLE_A,
    });
    const afterEmptyDowngrade = await rev10Store.getSession('sess-rev10');
    expect(afterEmptyDowngrade?.paymentStatus).toBe('CAPTURED');
    expect(afterEmptyDowngrade?.settlement?.capturedAmount?.minorUnits).toBe(120);
    expect(afterEmptyDowngrade?.settlement?.updatedAt).toBe(
      '2026-12-06T12:10:00.000Z',
    );

    rev10Clock.advanceBySeconds(30); // 12:11:30
    rev10Snap = makeSession({
      id: 'sess-rev10',
      providerId: 'p-rev10',
      status: 'ACTIVE',
      paymentStatus: 'CAPTURED',
      settlement: {
        updatedAt: '2026-12-06T12:11:00.000Z',
      },
      lastSyncedAt: '2026-12-06T12:11:30.000Z',
    });
    await rev10Client.getActiveSessions({
      cityId: 'zaragoza',
      vehicle: VEHICLE_A,
    });
    const afterEmptySameRank = await rev10Store.getSession('sess-rev10');
    expect(afterEmptySameRank?.settlement?.capturedAmount?.minorUnits).toBe(120);
    expect(afterEmptySameRank?.settlement?.updatedAt).toBe(
      '2026-12-06T12:10:00.000Z',
    );

    rev10Clock.advanceBySeconds(30); // 12:12:00
    rev10Snap = makeSession({
      id: 'sess-rev10',
      providerId: 'p-rev10',
      status: 'ACTIVE',
      paymentStatus: 'CAPTURED',
      settlement: {
        capturedAmount: { minorUnits: 180, currency: 'EUR' },
        updatedAt: '2026-12-06T12:11:00.000Z',
      },
      lastSyncedAt: '2026-12-06T12:12:00.000Z',
    });
    await rev10Client.getActiveSessions({
      cityId: 'zaragoza',
      vehicle: VEHICLE_A,
    });
    const afterGenuineRev11 = await rev10Store.getSession('sess-rev10');
    expect(afterGenuineRev11?.settlement?.capturedAmount?.minorUnits).toBe(180);
    expect(afterGenuineRev11?.settlement?.providerPaymentRef).toBe('pay-keep');
    expect(afterGenuineRev11?.settlement?.updatedAt).toBe(
      '2026-12-06T12:11:00.000Z',
    );
  });

  it('closes both Codex Review #11 findings (confirmation and journal replay preserve stored payment evidence and revision when incoming settlement is timestamp-only)', async () => {
    // 1. Confirmation path: extendParking con settlement CAPTURED timestamp-only (12:11) conserva 120, pay-keep y revision 12:10
    const rev11Clock1 = new MutableClock('2026-12-06T12:11:00.000Z');
    const rev11Store1 = new InMemoryOperationStore();
    await rev11Store1.saveSession(
      makeSession({
        id: 'sess-rev11-confirm',
        providerId: 'p-rev11',
        providerTicketRef: 'tkt-rev11',
        status: 'ACTIVE',
        paymentStatus: 'CAPTURED',
        confirmedEndAt: '2026-12-06T13:00:00.000Z',
        settlement: {
          authorizedAmount: { minorUnits: 120, currency: 'EUR' },
          capturedAmount: { minorUnits: 120, currency: 'EUR' },
          providerPaymentRef: 'pay-keep',
          updatedAt: '2026-12-06T12:10:00.000Z',
        },
        lastSyncedAt: '2026-12-06T12:10:00.000Z',
      }),
    );

    const rev11ExtendedSession = makeSession({
      id: 'sess-rev11-confirm',
      providerId: 'p-rev11',
      providerTicketRef: 'tkt-rev11',
      status: 'ACTIVE',
      paymentStatus: 'CAPTURED',
      confirmedEndAt: '2026-12-06T13:30:00.000Z',
      providerOperationRef: 'opref-ext-11',
      settlement: {
        updatedAt: '2026-12-06T12:11:00.000Z',
      },
      lastSyncedAt: '2026-12-06T12:11:00.000Z',
    });

    const rev11GenuineSnap1 = makeSession({
      id: 'sess-rev11-confirm',
      providerId: 'p-rev11',
      providerTicketRef: 'tkt-rev11',
      status: 'ACTIVE',
      paymentStatus: 'CAPTURED',
      confirmedEndAt: '2026-12-06T13:30:00.000Z',
      providerOperationRef: 'opref-ext-11',
      settlement: {
        capturedAmount: { minorUnits: 180, currency: 'EUR' },
        updatedAt: '2026-12-06T12:11:00.000Z',
      },
      lastSyncedAt: '2026-12-06T12:12:00.000Z',
    });

    const rev11Reg1 = new ProviderRegistry();
    rev11Reg1.registerParkingProvider(
      createMockProvider({
        id: 'p-rev11',
        prepare: async (intent) => ({
          operationId: 'prep-rev11',
          intent,
          expiresAt: '2026-12-06T12:16:00.000Z',
          quote: {
            base: { minorUnits: 60, currency: 'EUR' },
            total: { minorUnits: 60, currency: 'EUR' },
          },
          timeSteps: [
            {
              durationSeconds: 1800,
              endAt: '2026-12-06T13:30:00.000Z',
              cost: { minorUnits: 60, currency: 'EUR' },
            },
          ],
        }),
        confirm: async () => ({
          kind: 'confirmed',
          providerRef: 'opref-ext-11',
          session: rev11ExtendedSession,
        }),
        getActiveSessions: async () => [rev11GenuineSnap1],
      }),
    );
    const rev11Client1 = createParkingClient({
      registry: rev11Reg1,
      operationStore: rev11Store1,
      clock: rev11Clock1,
      idGenerator: new SequentialIdGenerator('r11c'),
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'p-rev11' })],
    });
    const extConfirmRes = await rev11Client1.extendParking({
      cityId: 'zaragoza',
      ticketRef: 'tkt-rev11',
      vehicle: VEHICLE_A,
      durationSeconds: 1800,
    });
    expect(extConfirmRes.operation.status).toBe('ACTIVE');
    const afterConfirm11 = await rev11Store1.getSession('sess-rev11-confirm');
    expect(afterConfirm11?.confirmedEndAt).toBe('2026-12-06T13:30:00.000Z');
    expect(afterConfirm11?.settlement?.authorizedAmount?.minorUnits).toBe(120);
    expect(afterConfirm11?.settlement?.capturedAmount?.minorUnits).toBe(120);
    expect(afterConfirm11?.settlement?.providerPaymentRef).toBe('pay-keep');
    expect(afterConfirm11?.settlement?.updatedAt).toBe(
      '2026-12-06T12:10:00.000Z',
    );

    rev11Clock1.advanceBySeconds(60); // 12:12
    await rev11Client1.getActiveSessions({
      cityId: 'zaragoza',
      vehicle: VEHICLE_A,
    });
    const afterSnapConfirm11 = await rev11Store1.getSession('sess-rev11-confirm');
    expect(afterSnapConfirm11?.settlement?.capturedAmount?.minorUnits).toBe(180);
    expect(afterSnapConfirm11?.settlement?.providerPaymentRef).toBe('pay-keep');
    expect(afterSnapConfirm11?.settlement?.updatedAt).toBe(
      '2026-12-06T12:11:00.000Z',
    );

    // 2. Restart recovery path: journal CAPTURED timestamp-only (12:11) NO adelanta revision desde 12:10 ni borra 120/pay-keep
    const rev11Clock2 = new MutableClock('2026-12-06T12:12:00.000Z');
    const rev11Store2 = new InMemoryOperationStore();
    await rev11Store2.saveSession(
      makeSession({
        id: 'sess-rev11-journal',
        providerId: 'p-rev11',
        providerTicketRef: 'tkt-rev11',
        status: 'ACTIVE',
        paymentStatus: 'CAPTURED',
        confirmedEndAt: '2026-12-06T13:00:00.000Z',
        settlement: {
          authorizedAmount: { minorUnits: 120, currency: 'EUR' },
          capturedAmount: { minorUnits: 120, currency: 'EUR' },
          providerPaymentRef: 'pay-keep',
          updatedAt: '2026-12-06T12:10:00.000Z',
        },
        lastSyncedAt: '2026-12-06T12:10:00.000Z',
      }),
    );
    await rev11Store2.saveOperation({
      id: 'op-rev11-journal',
      idempotencyKey: 'idem-rev11-journal',
      intentHash: 'sha256:rev11journal',
      intent: {
        kind: 'extend',
        ticketRef: 'tkt-rev11',
        vehicle: VEHICLE_A,
        durationSeconds: 1800,
      },
      cityId: 'zaragoza',
      providerId: 'p-rev11',
      environment: 'demo',
      status: 'EXTEND_PENDING',
      paymentStatus: 'PENDING',
      correlationId: 'corr-rev11-journal',
      revision: 2,
      reconciliation: {
        sessionId: 'sess-rev11-journal',
        pendingCommit: {
          status: 'ACTIVE',
          paymentStatus: 'CAPTURED',
          providerRef: 'opref-j11',
          session: makeSession({
            id: 'sess-rev11-journal',
            providerId: 'p-rev11',
            providerTicketRef: 'tkt-rev11',
            status: 'ACTIVE',
            paymentStatus: 'CAPTURED',
            confirmedEndAt: '2026-12-06T13:30:00.000Z',
            providerOperationRef: 'opref-j11',
            settlement: {
              updatedAt: '2026-12-06T12:11:00.000Z',
            },
            lastSyncedAt: '2026-12-06T12:11:00.000Z',
          }),
          safeToRetry: false,
          requiresManualReview: false,
          resolution: 'reconciled_confirmed',
        },
      },
      createdAt: '2026-12-06T12:10:00.000Z',
      updatedAt: '2026-12-06T12:11:00.000Z',
    });

    const rev11GenuineSnap2 = makeSession({
      id: 'sess-rev11-journal',
      providerId: 'p-rev11',
      providerTicketRef: 'tkt-rev11',
      status: 'ACTIVE',
      paymentStatus: 'CAPTURED',
      confirmedEndAt: '2026-12-06T13:30:00.000Z',
      providerOperationRef: 'opref-j11',
      settlement: {
        capturedAmount: { minorUnits: 180, currency: 'EUR' },
        updatedAt: '2026-12-06T12:11:00.000Z',
      },
      lastSyncedAt: '2026-12-06T12:12:00.000Z',
    });
    const rev11Reg2 = new ProviderRegistry();
    rev11Reg2.registerParkingProvider(
      createMockProvider({
        id: 'p-rev11',
        getActiveSessions: async () => [rev11GenuineSnap2],
      }),
    );
    const rev11Client2 = createParkingClient({
      registry: rev11Reg2,
      operationStore: rev11Store2,
      clock: rev11Clock2,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'p-rev11' })],
    });
    const recJournal11 = await rev11Client2.recoverPendingOperations();
    expect(recJournal11[0]?.resolution).toBe('reconciled_confirmed');
    const afterJournal11 = await rev11Store2.getSession('sess-rev11-journal');
    expect(afterJournal11?.confirmedEndAt).toBe('2026-12-06T13:30:00.000Z');
    expect(afterJournal11?.settlement?.capturedAmount?.minorUnits).toBe(120);
    expect(afterJournal11?.settlement?.providerPaymentRef).toBe('pay-keep');
    expect(afterJournal11?.settlement?.updatedAt).toBe(
      '2026-12-06T12:10:00.000Z',
    );

    await rev11Client2.getActiveSessions({
      cityId: 'zaragoza',
      vehicle: VEHICLE_A,
    });
    const afterSnapJournal11 = await rev11Store2.getSession(
      'sess-rev11-journal',
    );
    expect(afterSnapJournal11?.settlement?.capturedAmount?.minorUnits).toBe(180);
    expect(afterSnapJournal11?.settlement?.providerPaymentRef).toBe('pay-keep');
    expect(afterSnapJournal11?.settlement?.updatedAt).toBe(
      '2026-12-06T12:11:00.000Z',
    );
  });

  it('closes both Codex Review #12 findings (sparse mutations preserve maxEndAt/extensionPermitted/confirmedEndAt and evidence-less 12:11 settlements do not block first 12:10 payment evidence)', async () => {
    // 1a. Confirmación dispersa (sin maxEndAt ni extensionPermitted) conserva valores almacenados
    const sparseClock = new MutableClock('2026-12-06T12:11:00.000Z');
    const sparseStore = new InMemoryOperationStore();
    await sparseStore.saveSession(
      makeSession({
        id: 'sess-rev12-sparse',
        providerId: 'p-rev12',
        providerTicketRef: 'tkt-rev12',
        status: 'ACTIVE',
        paymentStatus: 'CAPTURED',
        confirmedEndAt: '2026-12-06T13:00:00.000Z',
        maxEndAt: '2026-12-06T14:00:00.000Z',
        extensionPermitted: true,
        settlement: {
          authorizedAmount: { minorUnits: 120, currency: 'EUR' },
          capturedAmount: { minorUnits: 120, currency: 'EUR' },
          providerPaymentRef: 'pay-keep',
          updatedAt: '2026-12-06T12:10:00.000Z',
        },
        lastSyncedAt: '2026-12-06T12:10:00.000Z',
      }),
    );

    const {
      maxEndAt: _omitMaxEnd,
      extensionPermitted: _omitExtPerm,
      ...sparseConfirmSess
    } = makeSession({
      id: 'sess-rev12-sparse',
      providerId: 'p-rev12',
      providerTicketRef: 'tkt-rev12',
      status: 'ACTIVE',
      paymentStatus: 'CAPTURED',
      confirmedEndAt: '2026-12-06T13:30:00.000Z',
      providerOperationRef: 'opref-sparse-ext',
      settlement: { updatedAt: '2026-12-06T12:11:00.000Z' },
      lastSyncedAt: '2026-12-06T12:11:00.000Z',
    });
    void _omitMaxEnd;
    void _omitExtPerm;

    const sparseReg = new ProviderRegistry();
    sparseReg.registerParkingProvider(
      createMockProvider({
        id: 'p-rev12',
        prepare: async (intent) => ({
          operationId: 'prep-rev12',
          intent,
          expiresAt: '2026-12-06T12:16:00.000Z',
          quote: {
            base: { minorUnits: 60, currency: 'EUR' },
            total: { minorUnits: 60, currency: 'EUR' },
          },
          timeSteps: [
            {
              durationSeconds: 1800,
              endAt: '2026-12-06T13:30:00.000Z',
              cost: { minorUnits: 60, currency: 'EUR' },
            },
          ],
        }),
        confirm: async () => ({
          kind: 'confirmed',
          providerRef: 'opref-sparse-ext',
          session: sparseConfirmSess,
        }),
      }),
    );
    const sparseClient = createParkingClient({
      registry: sparseReg,
      operationStore: sparseStore,
      clock: sparseClock,
      idGenerator: new SequentialIdGenerator('r12s'),
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'p-rev12' })],
    });
    await sparseClient.extendParking({
      cityId: 'zaragoza',
      ticketRef: 'tkt-rev12',
      vehicle: VEHICLE_A,
      durationSeconds: 1800,
    });
    const afterSparseExt = await sparseStore.getSession('sess-rev12-sparse');
    expect(afterSparseExt?.confirmedEndAt).toBe('2026-12-06T13:30:00.000Z');
    expect(afterSparseExt?.maxEndAt).toBe('2026-12-06T14:00:00.000Z');
    expect(afterSparseExt?.extensionPermitted).toBe(true);
    expect(afterSparseExt?.settlement?.capturedAmount?.minorUnits).toBe(120);
    expect(afterSparseExt?.settlement?.providerPaymentRef).toBe('pay-keep');
    expect(afterSparseExt?.settlement?.updatedAt).toBe(
      '2026-12-06T12:10:00.000Z',
    );

    // 1b. Recuperación ambigua de start sin confirmedEndAt conserva confirmedEndAt local y expira luego normalmente
    const ambigClock = new MutableClock('2026-12-06T12:00:00.000Z');
    const ambigStore = new InMemoryOperationStore();
    await ambigStore.saveSession(
      makeSession({
        id: 'sess-rev12-ambig',
        providerId: 'p-rev12-ambig',
        status: 'ACTIVE',
        startedAt: '2026-12-06T11:00:00.000Z',
        confirmedEndAt: '2026-12-06T13:00:00.000Z',
        maxEndAt: '2026-12-06T14:00:00.000Z',
        lastSyncedAt: '2026-12-06T12:00:00.000Z',
      }),
    );
    const {
      confirmedEndAt: _omitAmbigEnd,
      maxEndAt: _omitAmbigMax,
      ...ambigRemoteSess
    } = makeSession({
      id: 'sess-rev12-ambig',
      providerId: 'p-rev12-ambig',
      status: 'ACTIVE',
      startedAt: '2026-12-06T11:00:00.000Z',
      lastSyncedAt: '2026-12-06T12:01:00.000Z',
    });
    void _omitAmbigEnd;
    void _omitAmbigMax;
    let ambigBatch: ParkingSession[] = [ambigRemoteSess];
    const ambigReg = new ProviderRegistry();
    ambigReg.registerParkingProvider(
      createMockProvider({
        id: 'p-rev12-ambig',
        confirm: async () => {
          throw new SdkError('OUTCOME_UNKNOWN', 'Timeout');
        },
        getActiveSessions: async () => ambigBatch,
        getHistory: async () => [],
      }),
    );
    const ambigClient = createParkingClient({
      registry: ambigReg,
      operationStore: ambigStore,
      clock: ambigClock,
      idGenerator: new SequentialIdGenerator('r12a'),
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'p-rev12-ambig' })],
    });
    const ambigStart = await ambigClient.startParking({
      cityId: 'zaragoza',
      zoneRef: 'ESRO',
      vehicle: VEHICLE_A,
      durationSeconds: 3600,
    });
    const ambigRec = await ambigClient.reconcileOperation(
      ambigStart.operation.id,
    );
    expect(ambigRec.resolution).toBe('still_unknown');
    const afterAmbigRec = await ambigStore.getSession('sess-rev12-ambig');
    expect(afterAmbigRec?.confirmedEndAt).toBe('2026-12-06T13:00:00.000Z');
    expect(afterAmbigRec?.maxEndAt).toBe('2026-12-06T14:00:00.000Z');

    await ambigStore.saveOperation({
      ...ambigRec.operation,
      status: 'REJECTED',
      updatedAt: '2026-12-06T12:02:00.000Z',
    });
    ambigClock.advanceBySeconds(5400); // 13:30 > 13:00 confirmedEndAt
    ambigBatch = [];
    await ambigClient.getActiveSessions({
      cityId: 'zaragoza',
      vehicle: VEHICLE_A,
    });
    expect((await ambigStore.getSession('sess-rev12-ambig'))?.status).toBe(
      'EXPIRED',
    );

    // 2a. Sin settlement previo + confirmación timestamp-only (12:11) NO bloquea primer snapshot real (12:10, 180 EUR, pay-first)
    const noSettClock1 = new MutableClock('2026-12-06T12:11:00.000Z');
    const noSettStore1 = new InMemoryOperationStore();
    const { settlement: _omitNoSett1, ...initialNoSett1 } = makeSession({
      id: 'sess-rev12-nosett-c',
      providerId: 'p-rev12-ns1',
      providerTicketRef: 'tkt-ns1',
      status: 'ACTIVE',
      paymentStatus: 'PREAUTHORIZED',
      confirmedEndAt: '2026-12-06T13:00:00.000Z',
      lastSyncedAt: '2026-12-06T12:00:00.000Z',
    });
    void _omitNoSett1;
    await noSettStore1.saveSession(initialNoSett1);
    const ns1Reg = new ProviderRegistry();
    ns1Reg.registerParkingProvider(
      createMockProvider({
        id: 'p-rev12-ns1',
        prepare: async (intent) => ({
          operationId: 'prep-ns1',
          intent,
          expiresAt: '2026-12-06T12:16:00.000Z',
          quote: {
            base: { minorUnits: 60, currency: 'EUR' },
            total: { minorUnits: 60, currency: 'EUR' },
          },
          timeSteps: [
            {
              durationSeconds: 1800,
              endAt: '2026-12-06T13:30:00.000Z',
              cost: { minorUnits: 60, currency: 'EUR' },
            },
          ],
        }),
        confirm: async () => ({
          kind: 'confirmed',
          providerRef: 'opref-ns1',
          session: makeSession({
            id: 'sess-rev12-nosett-c',
            providerId: 'p-rev12-ns1',
            providerTicketRef: 'tkt-ns1',
            status: 'ACTIVE',
            paymentStatus: 'CAPTURED',
            confirmedEndAt: '2026-12-06T13:30:00.000Z',
            settlement: { updatedAt: '2026-12-06T12:11:00.000Z' },
            lastSyncedAt: '2026-12-06T12:11:00.000Z',
          }),
        }),
        getActiveSessions: async () => [
          makeSession({
            id: 'sess-rev12-nosett-c',
            providerId: 'p-rev12-ns1',
            providerTicketRef: 'tkt-ns1',
            status: 'ACTIVE',
            paymentStatus: 'CAPTURED',
            confirmedEndAt: '2026-12-06T13:30:00.000Z',
            settlement: {
              capturedAmount: { minorUnits: 180, currency: 'EUR' },
              providerPaymentRef: 'pay-first',
              updatedAt: '2026-12-06T12:10:00.000Z',
            },
            lastSyncedAt: '2026-12-06T12:12:00.000Z',
          }),
        ],
      }),
    );
    const ns1Client = createParkingClient({
      registry: ns1Reg,
      operationStore: noSettStore1,
      clock: noSettClock1,
      idGenerator: new SequentialIdGenerator('r12n1'),
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'p-rev12-ns1' })],
    });
    await ns1Client.extendParking({
      cityId: 'zaragoza',
      ticketRef: 'tkt-ns1',
      vehicle: VEHICLE_A,
      durationSeconds: 1800,
    });
    noSettClock1.advanceBySeconds(60); // 12:12
    await ns1Client.getActiveSessions({
      cityId: 'zaragoza',
      vehicle: VEHICLE_A,
    });
    const afterNs1 = await noSettStore1.getSession('sess-rev12-nosett-c');
    expect(afterNs1?.settlement?.capturedAmount?.minorUnits).toBe(180);
    expect(afterNs1?.settlement?.providerPaymentRef).toBe('pay-first');
    expect(afterNs1?.settlement?.updatedAt).toBe('2026-12-06T12:10:00.000Z');

    // 2b. Sin settlement previo + journal replay timestamp-only (12:11) NO bloquea primer snapshot real (12:10, 180 EUR, pay-first)
    const noSettClock2 = new MutableClock('2026-12-06T12:12:00.000Z');
    const noSettStore2 = new InMemoryOperationStore();
    const { settlement: _omitNoSett2, ...initialNoSett2 } = makeSession({
      id: 'sess-rev12-nosett-j',
      providerId: 'p-rev12-ns2',
      providerTicketRef: 'tkt-ns2',
      status: 'ACTIVE',
      paymentStatus: 'PREAUTHORIZED',
      confirmedEndAt: '2026-12-06T13:00:00.000Z',
      lastSyncedAt: '2026-12-06T12:00:00.000Z',
    });
    void _omitNoSett2;
    await noSettStore2.saveSession(initialNoSett2);
    await noSettStore2.saveOperation({
      id: 'op-rev12-ns2',
      idempotencyKey: 'idem-rev12-ns2',
      intentHash: 'sha256:rev12ns2',
      intent: {
        kind: 'extend',
        ticketRef: 'tkt-ns2',
        vehicle: VEHICLE_A,
        durationSeconds: 1800,
      },
      cityId: 'zaragoza',
      providerId: 'p-rev12-ns2',
      environment: 'demo',
      status: 'EXTEND_PENDING',
      paymentStatus: 'PENDING',
      correlationId: 'corr-rev12-ns2',
      revision: 2,
      reconciliation: {
        sessionId: 'sess-rev12-nosett-j',
        pendingCommit: {
          status: 'ACTIVE',
          paymentStatus: 'CAPTURED',
          providerRef: 'opref-ns2',
          session: makeSession({
            id: 'sess-rev12-nosett-j',
            providerId: 'p-rev12-ns2',
            providerTicketRef: 'tkt-ns2',
            status: 'ACTIVE',
            paymentStatus: 'CAPTURED',
            confirmedEndAt: '2026-12-06T13:30:00.000Z',
            settlement: { updatedAt: '2026-12-06T12:11:00.000Z' },
            lastSyncedAt: '2026-12-06T12:11:00.000Z',
          }),
          safeToRetry: false,
          requiresManualReview: false,
          resolution: 'reconciled_confirmed',
        },
      },
      createdAt: '2026-12-06T12:10:00.000Z',
      updatedAt: '2026-12-06T12:11:00.000Z',
    });
    const ns2Reg = new ProviderRegistry();
    ns2Reg.registerParkingProvider(
      createMockProvider({
        id: 'p-rev12-ns2',
        getActiveSessions: async () => [
          makeSession({
            id: 'sess-rev12-nosett-j',
            providerId: 'p-rev12-ns2',
            providerTicketRef: 'tkt-ns2',
            status: 'ACTIVE',
            paymentStatus: 'CAPTURED',
            confirmedEndAt: '2026-12-06T13:30:00.000Z',
            settlement: {
              capturedAmount: { minorUnits: 180, currency: 'EUR' },
              providerPaymentRef: 'pay-first',
              updatedAt: '2026-12-06T12:10:00.000Z',
            },
            lastSyncedAt: '2026-12-06T12:12:00.000Z',
          }),
        ],
      }),
    );
    const ns2Client = createParkingClient({
      registry: ns2Reg,
      operationStore: noSettStore2,
      clock: noSettClock2,
      environment: 'demo',
      bindings: [makeBinding({ providerId: 'p-rev12-ns2' })],
    });
    await ns2Client.recoverPendingOperations();
    await ns2Client.getActiveSessions({
      cityId: 'zaragoza',
      vehicle: VEHICLE_A,
    });
    const afterNs2 = await noSettStore2.getSession('sess-rev12-nosett-j');
    expect(afterNs2?.settlement?.capturedAmount?.minorUnits).toBe(180);
    expect(afterNs2?.settlement?.providerPaymentRef).toBe('pay-first');
    expect(afterNs2?.settlement?.updatedAt).toBe('2026-12-06T12:10:00.000Z');
  });
});
