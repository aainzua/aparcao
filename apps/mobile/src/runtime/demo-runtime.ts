import {
  InMemoryOperationStore,
  ProviderRegistry,
  RandomIdGenerator,
  createParkingClient,
  type Money,
  type OperationReconciliationResult,
  type OperationStore,
  type ParkingClient,
  type ParkingMapProvider,
  type RuntimeEnvironment,
} from '@aparcao/parking-sdk';
import {
  SANDBOX_MAP_PROVIDER_ID,
  SANDBOX_OPS_PROVIDER_ID,
  SandboxMapProvider,
  SandboxOpsProvider,
  ZARAGOZA_CITY_ID,
  createSandboxOpsBinding,
  type PendingRechargeSnapshot,
  type SandboxOpsStateSnapshot,
} from '@aparcao/provider-sandbox';
import {
  ExpoSqliteOperationStore,
  SqliteSandboxStateStore,
} from '@aparcao/sdk-react-native';
import * as SQLite from 'expo-sqlite';
import { Platform } from 'react-native';

export type DemoStorageBackend = 'expo-sqlite' | 'in-memory-web';

export interface DemoRuntime {
  readonly client: ParkingClient;
  readonly mapProvider: ParkingMapProvider;
  readonly environment: RuntimeEnvironment;
  readonly cityId: string;
  readonly storageBackend: DemoStorageBackend;
  readonly startupRecoveries: readonly OperationReconciliationResult[];
  completeSimulatedRecharge(orderRef: string): Money;
  getPendingSimulatedRecharges(): PendingRechargeSnapshot[];
  flushSandboxState(): Promise<void>;
}

const DEMO_SQLITE_DB_NAME = 'aparcao-demo.db';
const DEMO_SANDBOX_STATE_DB_NAME = 'aparcao-sandbox-state.db';
const DEFAULT_SANDBOX_BALANCE_CENTS = 1500;

let runtimePromise: Promise<DemoRuntime> | null = null;

function createSandboxOpsWithFallback(params: {
  initialState: SandboxOpsStateSnapshot | undefined;
  onStateChange: ((snapshot: SandboxOpsStateSnapshot) => void) | undefined;
}): { readonly provider: SandboxOpsProvider; readonly hadInvalidSnapshot: boolean } {
  const baseOptions = {
    id: SANDBOX_OPS_PROVIDER_ID,
    cityId: ZARAGOZA_CITY_ID,
    idGenerator: new RandomIdGenerator(),
    initialBalanceMinorUnits: DEFAULT_SANDBOX_BALANCE_CENTS,
    ...(params.onStateChange !== undefined
      ? { onStateChange: params.onStateChange }
      : {}),
  };

  if (params.initialState === undefined) {
    return {
      provider: new SandboxOpsProvider(baseOptions),
      hadInvalidSnapshot: false,
    };
  }

  try {
    return {
      provider: new SandboxOpsProvider({
        ...baseOptions,
        initialState: params.initialState,
      }),
      hadInvalidSnapshot: false,
    };
  } catch {
    // Si el snapshot guardado es incompatible o corrupto, arrancamos en estado limpio sin bloquear la app.
    return {
      provider: new SandboxOpsProvider(baseOptions),
      hadInvalidSnapshot: true,
    };
  }
}

async function initializeDemoRuntime(): Promise<DemoRuntime> {
  let operationStore: OperationStore;
  let storageBackend: DemoStorageBackend;
  let sandboxStateStore: SqliteSandboxStateStore | null = null;
  let initialSandboxState: SandboxOpsStateSnapshot | undefined;

  if (Platform.OS === 'web') {
    operationStore = new InMemoryOperationStore();
    storageBackend = 'in-memory-web';
  } else {
    const [opsDb, sandboxDb] = await Promise.all([
      SQLite.openDatabaseAsync(DEMO_SQLITE_DB_NAME),
      SQLite.openDatabaseAsync(DEMO_SANDBOX_STATE_DB_NAME),
    ]);
    const sqliteStore = new ExpoSqliteOperationStore(opsDb);
    const stateStore = new SqliteSandboxStateStore(sandboxDb);
    await Promise.all([sqliteStore.initialize(), stateStore.initialize()]);

    operationStore = sqliteStore;
    sandboxStateStore = stateStore;
    storageBackend = 'expo-sqlite';
    initialSandboxState =
      (await stateStore.load<SandboxOpsStateSnapshot>(
        SANDBOX_OPS_PROVIDER_ID,
      )) ?? undefined;
  }

  const mapProvider = new SandboxMapProvider({ id: SANDBOX_MAP_PROVIDER_ID });
  const onStateChange =
    sandboxStateStore !== null
      ? (snapshot: SandboxOpsStateSnapshot) => {
          sandboxStateStore
            .enqueueSave(SANDBOX_OPS_PROVIDER_ID, snapshot)
            .catch(() => undefined);
        }
      : undefined;

  const { provider: sandboxOps, hadInvalidSnapshot } =
    createSandboxOpsWithFallback({
      initialState: initialSandboxState,
      onStateChange,
    });

  if (hadInvalidSnapshot && sandboxStateStore !== null) {
    await sandboxStateStore.clear(SANDBOX_OPS_PROVIDER_ID);
  }

  const registry = new ProviderRegistry();
  registry.registerMapProvider(mapProvider);
  registry.registerParkingProvider(sandboxOps);

  const client = createParkingClient({
    registry,
    operationStore,
    idGenerator: new RandomIdGenerator(),
    environment: 'demo',
    bindings: [createSandboxOpsBinding()],
    autoReconcileOnUnknown: true,
  });

  const startupRecoveries = await client.recoverPendingOperations();
  if (sandboxStateStore !== null) {
    await sandboxStateStore.flush();
  }

  return {
    client,
    mapProvider,
    environment: client.getEnvironment(),
    cityId: ZARAGOZA_CITY_ID,
    storageBackend,
    startupRecoveries,
    completeSimulatedRecharge: (orderRef: string) =>
      sandboxOps.completeSimulatedRecharge(orderRef),
    getPendingSimulatedRecharges: () => sandboxOps.getPendingRecharges(),
    flushSandboxState: async () => {
      if (sandboxStateStore !== null) {
        await sandboxStateStore.flush();
      }
    },
  };
}

/** Inicializa o devuelve el entorno singleton demo (SQLite en nativo + proveedores Sandbox). */
export function getDemoRuntime(): Promise<DemoRuntime> {
  if (runtimePromise === null) {
    runtimePromise = initializeDemoRuntime().catch((error: unknown) => {
      runtimePromise = null;
      throw error;
    });
  }
  return runtimePromise;
}
