import {
  SdkError,
  type ConfirmRequest,
  type Context,
  type ExternalAction,
  type FreeSpace,
  type FreeSpacesRequest,
  type HistoryEntry,
  type HistoryRequest,
  type Money,
  type MutationContext,
  type OperationLookup,
  type ParkingIntent,
  type ParkingNotice,
  type ParkingOutcome,
  type ParkingProvider,
  type ParkingReceipt,
  type ParkingSession,
  type PreparedOperation,
  type ProviderDescriptor,
  type ReceiptRequest,
  type SdkErrorCode,
  type VehicleRef,
} from '@aparcao/parking-sdk';
import type {
  TestkitFaultHooks,
  TestkitFaultKind,
  TestkitFaultRule,
  TestkitFaultTarget,
} from './types';

export type SpyCallTarget = TestkitFaultTarget | 'describe';

export interface FaultInjectingProviderHandle {
  readonly provider: ParkingProvider;
  injectFault(rule: TestkitFaultRule): void;
  clearFaults(): void;
  getCallCounts(): Readonly<Record<SpyCallTarget, number>>;
  resetCallCounts(): void;
  asTestkitFaultHooks(): TestkitFaultHooks;
}

interface InternalFaultRule {
  readonly kind: TestkitFaultKind;
  readonly target: TestkitFaultTarget;
  readonly intentKind?: ParkingIntent['kind'] | undefined;
  remainingCalls: number;
  readonly errorCode?: SdkErrorCode | undefined;
  readonly providerCode?: string | undefined;
  readonly message?: string | undefined;
}

function createEmptyCallCounts(): Record<SpyCallTarget, number> {
  return {
    describe: 0,
    prepare: 0,
    confirm: 0,
    getActiveSessions: 0,
    getHistory: 0,
    lookupOperation: 0,
    getReceipt: 0,
    getBalance: 0,
    startRecharge: 0,
    getProviderVehicles: 0,
    syncProviderVehicles: 0,
    getFreeSpaces: 0,
    listNotices: 0,
  };
}

function assertNotAborted(signal?: AbortSignal | undefined): void {
  if (signal?.aborted) {
    const reason = signal.reason;
    if (reason instanceof Error) {
      throw reason;
    }
    const err = new Error('Operation aborted');
    err.name = 'AbortError';
    throw err;
  }
}

/** Envuelve un ParkingProvider con contadores de llamadas e inyección determinista de fallos para pruebas de conformidad. */
export function createFaultInjectingProvider(
  inner: ParkingProvider,
): FaultInjectingProviderHandle {
  const faults: InternalFaultRule[] = [];
  let callCounts = createEmptyCallCounts();

  function consumeFault(
    target: TestkitFaultTarget,
    phase: 'pre' | 'post',
    intentKind?: ParkingIntent['kind'],
  ): InternalFaultRule | undefined {
    const index = faults.findIndex((rule) => {
      if (rule.target !== target || rule.remainingCalls <= 0) {
        return false;
      }
      const isPost = rule.kind === 'timeout-after-execute';
      if ((phase === 'post') !== isPost) {
        return false;
      }
      if (rule.intentKind !== undefined && rule.intentKind !== intentKind) {
        return false;
      }
      return true;
    });
    if (index < 0) {
      return undefined;
    }
    const matched = faults[index]!;
    matched.remainingCalls -= 1;
    if (matched.remainingCalls <= 0) {
      faults.splice(index, 1);
    }
    return matched;
  }

  function applyPreFaultAsError(fault: InternalFaultRule): never {
    if (fault.kind === 'offline') {
      throw new SdkError(
        'OFFLINE',
        fault.message ?? 'Simulated offline error',
        {
          retryable: true,
          ...(fault.providerCode !== undefined
            ? { providerCode: fault.providerCode }
            : {}),
        },
      );
    }
    throw new SdkError(
      'OUTCOME_UNKNOWN',
      fault.message ?? 'Simulated timeout before provider execution',
      {
        retryable: false,
        ...(fault.providerCode !== undefined
          ? { providerCode: fault.providerCode }
          : {}),
      },
    );
  }

  function evaluatePreFaultOutcome(
    target: 'prepare' | 'confirm',
    intentKind: ParkingIntent['kind'],
  ): ParkingOutcome | undefined {
    const fault = consumeFault(target, 'pre', intentKind);
    if (fault === undefined) {
      return undefined;
    }
    if (fault.kind === 'offline' || fault.kind === 'timeout-before-execute') {
      applyPreFaultAsError(fault);
    }
    if (fault.kind === 'price-changed') {
      return {
        kind: 'rejected',
        code: 'QUOTE_EXPIRED',
        message: fault.message ?? 'Simulated pricing change before confirmation',
        ...(fault.providerCode !== undefined
          ? { providerCode: fault.providerCode }
          : {}),
      };
    }
    return {
      kind: 'rejected',
      code: fault.errorCode ?? 'PROVIDER_ERROR',
      message: fault.message ?? 'Simulated provider rejection',
      ...(fault.providerCode !== undefined
        ? { providerCode: fault.providerCode }
        : {}),
    };
  }

  function prepareCall(
    target: TestkitFaultTarget,
    signal?: AbortSignal | undefined,
  ): void {
    assertNotAborted(signal);
    callCounts[target] += 1;
    const fault = consumeFault(target, 'pre');
    if (fault !== undefined) {
      applyPreFaultAsError(fault);
    }
  }

  function injectFault(rule: TestkitFaultRule): void {
    const target: TestkitFaultTarget = rule.target ?? 'confirm';
    const remainingCalls = rule.remainingCalls ?? 1;
    if (!Number.isSafeInteger(remainingCalls) || remainingCalls <= 0) {
      throw new SdkError(
        'VALIDATION_ERROR',
        'Fault remainingCalls must be a positive safe integer',
      );
    }
    if (rule.message !== undefined && rule.message.trim().length === 0) {
      throw new SdkError(
        'VALIDATION_ERROR',
        'Fault message must be non-empty when provided',
      );
    }
    if (
      rule.providerCode !== undefined &&
      rule.providerCode.trim().length === 0
    ) {
      throw new SdkError(
        'VALIDATION_ERROR',
        'Fault providerCode must be non-empty when provided',
      );
    }
    if (rule.kind === 'timeout-after-execute' && target !== 'confirm') {
      throw new SdkError(
        'VALIDATION_ERROR',
        'Fault "timeout-after-execute" is only valid for target "confirm"',
      );
    }
    if (rule.kind === 'price-changed' && target !== 'confirm') {
      throw new SdkError(
        'VALIDATION_ERROR',
        'Fault "price-changed" is only valid for target "confirm"',
      );
    }
    if (
      rule.kind === 'price-changed' &&
      rule.errorCode !== undefined &&
      rule.errorCode !== 'QUOTE_EXPIRED'
    ) {
      throw new SdkError(
        'VALIDATION_ERROR',
        'Fault "price-changed" only supports errorCode "QUOTE_EXPIRED"',
      );
    }
    if (
      rule.kind === 'reject-next' &&
      target !== 'prepare' &&
      target !== 'confirm'
    ) {
      throw new SdkError(
        'VALIDATION_ERROR',
        'Fault "reject-next" is only valid for targets "prepare" and "confirm"',
      );
    }
    if (
      rule.intentKind !== undefined &&
      target !== 'prepare' &&
      target !== 'confirm'
    ) {
      throw new SdkError(
        'VALIDATION_ERROR',
        'Fault intentKind filter is only valid for targets "prepare" and "confirm"',
      );
    }

    faults.push({
      kind: rule.kind,
      target,
      remainingCalls,
      ...(rule.intentKind !== undefined ? { intentKind: rule.intentKind } : {}),
      ...(rule.errorCode !== undefined ? { errorCode: rule.errorCode } : {}),
      ...(rule.providerCode !== undefined
        ? { providerCode: rule.providerCode }
        : {}),
      ...(rule.message !== undefined ? { message: rule.message } : {}),
    });
  }

  function clearFaults(): void {
    faults.length = 0;
  }

  function getCallCounts(): Readonly<Record<SpyCallTarget, number>> {
    return { ...callCounts };
  }

  function resetCallCounts(): void {
    callCounts = createEmptyCallCounts();
  }

  const provider: ParkingProvider = {
    id: inner.id,
    mode: inner.mode,
    adapterVersion: inner.adapterVersion,

    describe: async (ctx: Context): Promise<ProviderDescriptor> => {
      assertNotAborted(ctx.signal);
      callCounts.describe += 1;
      return inner.describe(ctx);
    },

    prepare: async (
      intent: ParkingIntent,
      ctx: Context,
    ): Promise<PreparedOperation | ParkingOutcome> => {
      assertNotAborted(ctx.signal);
      callCounts.prepare += 1;
      const faultOutcome = evaluatePreFaultOutcome('prepare', intent.kind);
      if (faultOutcome !== undefined) {
        return faultOutcome;
      }
      return inner.prepare(intent, ctx);
    },

    confirm: async (
      req: ConfirmRequest,
      ctx: MutationContext,
    ): Promise<ParkingOutcome> => {
      assertNotAborted(ctx.signal);
      callCounts.confirm += 1;
      const intentKind = req.prepared.intent.kind;
      const faultOutcome = evaluatePreFaultOutcome('confirm', intentKind);
      if (faultOutcome !== undefined) {
        return faultOutcome;
      }

      const outcome = await inner.confirm(req, ctx);
      if (outcome.kind === 'confirmed') {
        const postFault = consumeFault('confirm', 'post', intentKind);
        if (postFault !== undefined) {
          throw new SdkError(
            'OUTCOME_UNKNOWN',
            postFault.message ??
              'Simulated timeout after provider execution',
            {
              retryable: false,
              ...(postFault.providerCode !== undefined
                ? { providerCode: postFault.providerCode }
                : {}),
            },
          );
        }
      }
      return outcome;
    },

    ...(typeof inner.getActiveSessions === 'function'
      ? {
          getActiveSessions: async (
            vehicle: VehicleRef,
            ctx: Context,
          ): Promise<ParkingSession[]> => {
            prepareCall('getActiveSessions', ctx.signal);
            return inner.getActiveSessions!(vehicle, ctx);
          },
        }
      : {}),

    ...(typeof inner.lookupOperation === 'function'
      ? {
          lookupOperation: async (
            req: OperationLookup,
            ctx: Context,
          ): Promise<ParkingOutcome> => {
            prepareCall('lookupOperation', ctx.signal);
            return inner.lookupOperation!(req, ctx);
          },
        }
      : {}),

    ...(typeof inner.getHistory === 'function'
      ? {
          getHistory: async (
            req: HistoryRequest,
            ctx: Context,
          ): Promise<HistoryEntry[]> => {
            prepareCall('getHistory', ctx.signal);
            return inner.getHistory!(req, ctx);
          },
        }
      : {}),

    ...(typeof inner.getReceipt === 'function'
      ? {
          getReceipt: async (
            req: ReceiptRequest,
            ctx: Context,
          ): Promise<ParkingReceipt> => {
            prepareCall('getReceipt', ctx.signal);
            return inner.getReceipt!(req, ctx);
          },
        }
      : {}),

    ...(typeof inner.getBalance === 'function'
      ? {
          getBalance: async (ctx: Context): Promise<Money> => {
            prepareCall('getBalance', ctx.signal);
            return inner.getBalance!(ctx);
          },
        }
      : {}),

    ...(typeof inner.startRecharge === 'function'
      ? {
          startRecharge: async (
            amount: Money,
            ctx: MutationContext,
          ): Promise<ExternalAction> => {
            prepareCall('startRecharge', ctx.signal);
            return inner.startRecharge!(amount, ctx);
          },
        }
      : {}),

    ...(typeof inner.getProviderVehicles === 'function'
      ? {
          getProviderVehicles: async (ctx: Context): Promise<VehicleRef[]> => {
            prepareCall('getProviderVehicles', ctx.signal);
            return inner.getProviderVehicles!(ctx);
          },
        }
      : {}),

    ...(typeof inner.syncProviderVehicles === 'function'
      ? {
          syncProviderVehicles: async (
            vehicles: VehicleRef[],
            ctx: MutationContext,
          ): Promise<void> => {
            prepareCall('syncProviderVehicles', ctx.signal);
            return inner.syncProviderVehicles!(vehicles, ctx);
          },
        }
      : {}),

    ...(typeof inner.getFreeSpaces === 'function'
      ? {
          getFreeSpaces: async (
            req: FreeSpacesRequest,
            ctx: Context,
          ): Promise<FreeSpace[]> => {
            prepareCall('getFreeSpaces', ctx.signal);
            return inner.getFreeSpaces!(req, ctx);
          },
        }
      : {}),

    ...(typeof inner.listNotices === 'function'
      ? {
          listNotices: async (
            vehicle: VehicleRef,
            ctx: Context,
          ): Promise<ParkingNotice[]> => {
            prepareCall('listNotices', ctx.signal);
            return inner.listNotices!(vehicle, ctx);
          },
        }
      : {}),
  };

  return {
    provider,
    injectFault,
    clearFaults,
    getCallCounts,
    resetCallCounts,
    asTestkitFaultHooks: (): TestkitFaultHooks => ({
      injectRejectNext: (params) =>
        injectFault({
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
        injectFault({
          kind: 'timeout-after-execute',
          target: params.target,
          intentKind: params.intentKind,
          ...(params.message !== undefined ? { message: params.message } : {}),
        }),
      injectTimeoutBeforeExecute: (params) =>
        injectFault({
          kind: 'timeout-before-execute',
          target: params.target,
          intentKind: params.intentKind,
          ...(params.message !== undefined ? { message: params.message } : {}),
        }),
      injectPriceChanged: () =>
        injectFault({
          kind: 'price-changed',
          target: 'confirm',
        }),
      injectOffline: (params) =>
        injectFault({
          kind: 'offline',
          target: params.target,
          ...(params.remainingCalls !== undefined
            ? { remainingCalls: params.remainingCalls }
            : {}),
        }),
      clearFaults,
    }),
  };
}
