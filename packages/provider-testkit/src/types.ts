import type {
  Capability,
  ExternalAction,
  Money,
  MutableClock,
  OperationStore,
  ParkingClient,
  ParkingFlow,
  ParkingIntent,
  ParkingProvider,
  ProviderBinding,
  ProviderRegistry,
  RuntimeEnvironment,
  SdkErrorCode,
  VehicleRef,
} from '@aparcao/parking-sdk';

export type TestkitFaultTarget =
  | 'prepare'
  | 'confirm'
  | 'getActiveSessions'
  | 'getHistory'
  | 'lookupOperation'
  | 'getReceipt'
  | 'getBalance'
  | 'startRecharge'
  | 'getProviderVehicles'
  | 'syncProviderVehicles'
  | 'getFreeSpaces'
  | 'listNotices';

export type TestkitFaultKind =
  | 'reject-next'
  | 'timeout-before-execute'
  | 'timeout-after-execute'
  | 'price-changed'
  | 'offline';

export interface TestkitFaultRule {
  readonly kind: TestkitFaultKind;
  readonly target?: TestkitFaultTarget | undefined;
  readonly intentKind?: ParkingIntent['kind'] | undefined;
  readonly remainingCalls?: number | undefined;
  readonly errorCode?: SdkErrorCode | undefined;
  readonly providerCode?: string | undefined;
  readonly message?: string | undefined;
}

export interface TestkitFaultHooks {
  readonly injectRejectNext?:
    | ((params: {
        readonly target: 'prepare' | 'confirm';
        readonly intentKind?: ParkingIntent['kind'] | undefined;
        readonly code: SdkErrorCode;
        readonly providerCode?: string | undefined;
        readonly message?: string | undefined;
      }) => void)
    | undefined;
  readonly injectTimeoutAfterExecute?:
    | ((params: {
        readonly target: 'confirm';
        readonly intentKind: ParkingIntent['kind'];
        readonly message?: string | undefined;
      }) => void)
    | undefined;
  readonly injectTimeoutBeforeExecute?:
    | ((params: {
        readonly target: 'confirm';
        readonly intentKind: ParkingIntent['kind'];
        readonly message?: string | undefined;
      }) => void)
    | undefined;
  readonly injectPriceChanged?: (() => void) | undefined;
  readonly injectOffline?:
    | ((params: {
        readonly target:
          | 'prepare'
          | 'confirm'
          | 'getActiveSessions'
          | 'getHistory'
          | 'lookupOperation';
        readonly remainingCalls?: number | undefined;
      }) => void)
    | undefined;
  readonly clearFaults?: (() => void) | undefined;
}

export interface TestkitScenarioOptions {
  readonly initialBalanceMinorUnits?: number | undefined;
  readonly autoReconcileOnUnknown?: boolean | undefined;
  readonly initialClockIso?: string | undefined;
}

export interface TestkitHarness {
  readonly provider: ParkingProvider;
  readonly binding: ProviderBinding;
  readonly clock: MutableClock;
  readonly operationStore: OperationStore;
  readonly registry: ProviderRegistry;
  readonly client: ParkingClient;
  readonly cityId: string;
  readonly environment: RuntimeEnvironment;
  readonly validZoneRef: string;
  readonly invalidZoneRef?: string | undefined;
  readonly cartographicZoneId?: string | undefined;
  readonly vehicle: VehicleRef;
  readonly secondVehicle?: VehicleRef | undefined;
  readonly startDurationSeconds?: number | undefined;
  readonly extendDurationSeconds?: number | undefined;
  readonly stopAdvanceSeconds?: number | undefined;
  readonly quoteTtlAdvanceSeconds?: number | undefined;
  readonly cancellableNoticeRef?: string | undefined;
  readonly nonCancellableNoticeRef?: string | undefined;
  readonly nonRefundableTariffRef?: string | undefined;
  readonly rechargeAmount?: Money | undefined;
  readonly getConfirmCallCount: () => number;
  readonly completeRecharge?:
    | ((action: ExternalAction) => Promise<void> | void)
    | undefined;
  readonly faults?: TestkitFaultHooks | undefined;
  readonly cleanup?: (() => Promise<void> | void) | undefined;
}

export interface TestkitFaultCapabilities {
  readonly rejectNext?: boolean | undefined;
  readonly priceChanged?: boolean | undefined;
  readonly timeoutAfterExecute?: boolean | undefined;
  readonly timeoutBeforeExecute?: boolean | undefined;
  readonly offline?: boolean | undefined;
}

export interface ProviderConformanceSuiteOptions {
  readonly suiteName: string;
  readonly createHarness: (
    scenario?: TestkitScenarioOptions,
  ) => Promise<TestkitHarness> | TestkitHarness;
  readonly insufficientBalanceMinorUnits?: number | undefined;
  readonly extendInsufficientBalanceMinorUnits?: number | undefined;
  readonly expectedFlows?: readonly ParkingFlow[] | undefined;
  readonly expectedNativeIdempotency?: boolean | undefined;
  readonly expectedCapabilities?: readonly Capability[] | undefined;
  readonly faultCapabilities?: TestkitFaultCapabilities | undefined;
}
