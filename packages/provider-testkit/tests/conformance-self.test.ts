import { describe, expect, it } from 'vitest';
import {
  InMemoryOperationStore,
  MutableClock,
  ProviderRegistry,
  SDK_VERSION,
  SdkError,
  SequentialIdGenerator,
  createParkingClient,
  normalizePlate,
  providerBindingSchema,
  type Capability,
  type ConfirmRequest,
  type Context,
  type EvidenceLevel,
  type ExternalAction,
  type HistoryEntry,
  type Money,
  type MutationContext,
  type OperationLookup,
  type ParkingFlow,
  type ParkingIntent,
  type ParkingNotice,
  type ParkingOutcome,
  type ParkingProvider,
  type ParkingReceipt,
  type ParkingSession,
  type PreparedOperation,
  type ProviderDescriptor,
  type TimeStepOption,
  type VehicleRef,
} from '@aparcao/parking-sdk';
import {
  createFaultInjectingProvider,
  registerProviderConformanceSuite,
  type TestkitHarness,
  type TestkitScenarioOptions,
} from '../src/index';

interface ReferenceProviderConfig {
  readonly id: string;
  readonly cityId: string;
  readonly zoneCode: string;
  readonly flow: ParkingFlow;
  readonly supportsNativeIdempotency: boolean;
  readonly clock: MutableClock;
  readonly initialBalanceMinorUnits: number;
}

interface ReferenceProviderHandle {
  readonly provider: ParkingProvider;
  completeRecharge(orderRef: string): void;
}

function eur(minorUnits: number): Money {
  return { minorUnits, currency: 'EUR' };
}

function sameVehicle(a: VehicleRef, b: VehicleRef): boolean {
  return (
    normalizePlate(a.plate) === normalizePlate(b.plate) &&
    a.country === b.country
  );
}

function createReferenceProvider(
  config: ReferenceProviderConfig,
): ReferenceProviderHandle {
  const idGen = new SequentialIdGenerator('ref');
  const preparedMap = new Map<
    string,
    {
      readonly prepared: PreparedOperation;
      readonly expiresAtMs: number;
      readonly defaultCostMinor: number;
      readonly stopRefundMinor?: number;
      readonly stopSettledMinor?: number;
      consumed: boolean;
    }
  >();
  const sessions = new Map<string, ParkingSession>();
  const receipts = new Map<string, ParkingReceipt>();
  const history: HistoryEntry[] = [];
  const executedOps = new Map<string, ParkingOutcome>();
  const pendingRecharges = new Map<string, { amount: Money; done: boolean }>();
  const notices = new Map<string, ParkingNotice>();

  if (config.flow === 'prepaid') {
    notices.set('NOTICE-OK-1', {
      noticeRef: 'NOTICE-OK-1',
      vehicle: { plate: '1234 ABC', country: 'ES' },
      zoneRef: config.zoneCode,
      issuedAt: config.clock.nowIso(),
      amount: eur(300),
      cancellable: true,
      reason: 'Exceso de tiempo (referencia)',
    });
    notices.set('NOTICE-LOCKED-2', {
      noticeRef: 'NOTICE-LOCKED-2',
      vehicle: { plate: '1234 ABC', country: 'ES' },
      zoneRef: config.zoneCode,
      issuedAt: config.clock.nowIso(),
      amount: eur(6000),
      cancellable: false,
      reason: 'Denuncia no anulable (referencia)',
    });
  }

  let balanceMinor = config.initialBalanceMinorUnits;
  const hourlyRateMinor = 120;
  const supportsBalance = config.flow !== 'start-stop';
  const supportsExtend = config.flow !== 'start-stop';
  const supportsStop = config.flow !== 'prepaid';
  const supportsNotices = config.flow === 'prepaid';

  const capabilities: Partial<Record<Capability, EvidenceLevel>> = {
    START: 'verified',
    TICKET_LOOKUP: 'verified',
    OPERATION_LOOKUP: 'verified',
    RECEIPT: 'verified',
    ...(config.flow === 'prepaid-with-refund'
      ? { TIME_STEPS: 'verified' }
      : { QUOTE: 'verified' }),
    ...(supportsExtend ? { EXTEND: 'verified' } : {}),
    ...(supportsStop ? { STOP: 'verified', STOP_PREVIEW: 'verified' } : {}),
    ...(supportsBalance ? { BALANCE: 'verified', RECHARGE: 'verified' } : {}),
    ...(supportsNotices
      ? { LIST_NOTICES: 'verified', CANCEL_NOTICE: 'verified' }
      : {}),
  };

  function buildTimeSteps(
    startMs: number,
    stepsCount: number,
  ): TimeStepOption[] {
    const out: TimeStepOption[] = [];
    for (let i = 1; i <= stepsCount; i += 1) {
      const durationSeconds = i * 900;
      const costMinor = Math.round((durationSeconds * hourlyRateMinor) / 3600);
      out.push({
        durationSeconds,
        endAt: new Date(startMs + durationSeconds * 1000).toISOString(),
        cost: eur(costMinor),
      });
    }
    return out;
  }

  function findActiveSession(
    ticketRef: string,
    vehicle: VehicleRef,
  ): ParkingSession | undefined {
    for (const session of sessions.values()) {
      if (
        session.status === 'ACTIVE' &&
        sameVehicle(session.vehicle, vehicle) &&
        (session.id === ticketRef || session.providerTicketRef === ticketRef)
      ) {
        return session;
      }
    }
    return undefined;
  }

  const provider: ParkingProvider = {
    id: config.id,
    mode: 'sandbox',
    adapterVersion: '0.1.0',

    async describe(): Promise<ProviderDescriptor> {
      return {
        providerId: config.id,
        adapterVersion: '0.1.0',
        mode: 'sandbox',
        authMethod: 'none',
        flows: [config.flow],
        capabilities,
        supportsNativeIdempotency: config.supportsNativeIdempotency,
      };
    },

    async prepare(
      intent: ParkingIntent,
      ctx: Context,
    ): Promise<PreparedOperation | ParkingOutcome> {
      const nowMs = config.clock.nowMs();
      const nowIso = new Date(nowMs).toISOString();
      const expiresAtMs = nowMs + 300_000;
      const expiresAt = new Date(expiresAtMs).toISOString();
      const operationId = idGen.nextId('op');

      if (intent.kind === 'start') {
        if (intent.zoneRef.trim().toUpperCase() !== config.zoneCode) {
          return {
            kind: 'rejected',
            code: 'ZONE_UNKNOWN',
            message: `Unknown zone "${intent.zoneRef}"`,
          };
        }
        if (config.flow === 'start-stop') {
          const maxHold = eur(800);
          const prepared: PreparedOperation = {
            operationId,
            intent: { ...intent, zoneRef: config.zoneCode },
            expiresAt,
            quote: { base: maxHold, total: maxHold },
          };
          preparedMap.set(operationId, {
            prepared,
            expiresAtMs,
            defaultCostMinor: maxHold.minorUnits,
            consumed: false,
          });
          return prepared;
        }

        const duration = intent.durationSeconds ?? 1800;
        const chargeMinor = Math.round((duration * hourlyRateMinor) / 3600);
        const timeSteps =
          config.flow === 'prepaid-with-refund'
            ? buildTimeSteps(nowMs, 4)
            : undefined;
        const prepared: PreparedOperation = {
          operationId,
          intent: { ...intent, zoneRef: config.zoneCode },
          expiresAt,
          quote: { base: eur(chargeMinor), total: eur(chargeMinor) },
          ...(timeSteps !== undefined ? { timeSteps } : {}),
        };
        preparedMap.set(operationId, {
          prepared,
          expiresAtMs,
          defaultCostMinor: chargeMinor,
          consumed: false,
        });
        return prepared;
      }

      if (intent.kind === 'extend') {
        const active = findActiveSession(intent.ticketRef, intent.vehicle);
        if (!active || active.confirmedEndAt === undefined) {
          return {
            kind: 'rejected',
            code: 'CONFLICT',
            message: 'No active extendable session',
          };
        }
        const chargeMinor = Math.round(
          (intent.durationSeconds * hourlyRateMinor) / 3600,
        );
        const endMs = Date.parse(active.confirmedEndAt);
        const timeSteps =
          config.flow === 'prepaid-with-refund'
            ? buildTimeSteps(endMs, 2)
            : undefined;
        const prepared: PreparedOperation = {
          operationId,
          intent,
          expiresAt,
          quote: { base: eur(chargeMinor), total: eur(chargeMinor) },
          ...(timeSteps !== undefined ? { timeSteps } : {}),
        };
        preparedMap.set(operationId, {
          prepared,
          expiresAtMs,
          defaultCostMinor: chargeMinor,
          consumed: false,
        });
        return prepared;
      }

      if (intent.kind === 'stop') {
        const active = findActiveSession(intent.ticketRef, intent.vehicle);
        if (!active) {
          return {
            kind: 'rejected',
            code: 'CONFLICT',
            message: 'Session is not active',
          };
        }
        const elapsedSec = Math.max(
          0,
          Math.floor((nowMs - Date.parse(active.startedAt)) / 1000),
        );
        if (config.flow === 'start-stop') {
          const settledMinor = Math.min(
            800,
            Math.max(10, Math.ceil((elapsedSec * hourlyRateMinor) / 3600)),
          );
          const prepared: PreparedOperation = {
            operationId,
            intent,
            expiresAt,
            quote: { base: eur(800), total: eur(settledMinor) },
            accumulated: {
              durationSeconds: elapsedSec,
              amount: eur(settledMinor),
            },
          };
          preparedMap.set(operationId, {
            prepared,
            expiresAtMs,
            defaultCostMinor: settledMinor,
            stopSettledMinor: settledMinor,
            stopRefundMinor: 0,
            consumed: false,
          });
          return prepared;
        }

        const paidMinor = active.settlement?.capturedAmount?.minorUnits ?? 120;
        const settledMinor = Math.min(
          paidMinor,
          Math.ceil((elapsedSec * hourlyRateMinor) / 3600),
        );
        const refundMinor = paidMinor - settledMinor;
        const prepared: PreparedOperation = {
          operationId,
          intent,
          expiresAt,
          quote: {
            base: eur(paidMinor),
            total: eur(settledMinor),
            refund: eur(refundMinor),
          },
          accumulated: {
            durationSeconds: elapsedSec,
            amount: eur(settledMinor),
          },
        };
        preparedMap.set(operationId, {
          prepared,
          expiresAtMs,
          defaultCostMinor: settledMinor,
          stopSettledMinor: settledMinor,
          stopRefundMinor: refundMinor,
          consumed: false,
        });
        return prepared;
      }

      const notice =
        ctx.cityId === config.cityId
          ? notices.get(intent.noticeRef)
          : undefined;
      if (!notice || !notice.cancellable) {
        return {
          kind: 'rejected',
          code: 'CONFLICT',
          message: `Notice "${intent.noticeRef}" cannot be cancelled`,
        };
      }
      const prepared: PreparedOperation = {
        operationId,
        intent,
        expiresAt,
        quote: { base: notice.amount, total: notice.amount },
      };
      preparedMap.set(operationId, {
        prepared,
        expiresAtMs,
        defaultCostMinor: notice.amount.minorUnits,
        consumed: false,
      });
      void nowIso;
      return prepared;
    },

    async confirm(
      req: ConfirmRequest,
      ctx: MutationContext,
    ): Promise<ParkingOutcome> {
      if (config.supportsNativeIdempotency) {
        const existing = executedOps.get(ctx.operationId);
        if (existing !== undefined) {
          return existing;
        }
      }

      const rec = preparedMap.get(req.prepared.operationId);
      const nowMs = config.clock.nowMs();
      const nowIso = new Date(nowMs).toISOString();
      if (!rec || rec.consumed || nowMs >= rec.expiresAtMs) {
        const rej: ParkingOutcome = {
          kind: 'rejected',
          code: 'QUOTE_EXPIRED',
          message: 'Prepared quote expired or missing',
        };
        if (config.supportsNativeIdempotency) {
          executedOps.set(ctx.operationId, rej);
        }
        return rej;
      }

      const intent = rec.prepared.intent;
      if (intent.kind === 'start') {
        for (const existing of sessions.values()) {
          if (
            existing.status === 'ACTIVE' &&
            sameVehicle(existing.vehicle, intent.vehicle)
          ) {
            return {
              kind: 'rejected',
              code: 'CONFLICT',
              message: 'Active session already exists',
            };
          }
        }
        const chargeMinor = req.selectedStep?.cost.minorUnits ?? rec.defaultCostMinor;
        if (supportsBalance && balanceMinor < chargeMinor) {
          const rej: ParkingOutcome = {
            kind: 'rejected',
            code: 'INSUFFICIENT_BALANCE',
            message: 'Insufficient balance',
          };
          if (config.supportsNativeIdempotency) {
            executedOps.set(ctx.operationId, rej);
          }
          return rej;
        }

        if (supportsBalance) {
          balanceMinor -= chargeMinor;
        }
        const sessionId = idGen.nextId('sess');
        const ticketRef = idGen.nextId('tkt');
        const opRef = idGen.nextId('opref');
        const endAt =
          req.selectedStep?.endAt ??
          (intent.durationSeconds !== undefined
            ? new Date(nowMs + intent.durationSeconds * 1000).toISOString()
            : undefined);
        const session: ParkingSession = {
          id: sessionId,
          cityId: config.cityId,
          providerId: config.id,
          adapterVersion: '0.1.0',
          mode: 'sandbox',
          environment: 'demo',
          flow: config.flow,
          status: 'ACTIVE',
          paymentStatus:
            config.flow === 'start-stop'
              ? 'PREAUTHORIZED'
              : config.flow === 'prepaid'
                ? 'CAPTURED'
                : 'BALANCE_DEDUCTED',
          vehicle: intent.vehicle,
          zoneRef: config.zoneCode,
          startedAt: nowIso,
          ...(config.flow === 'start-stop'
            ? {
                maxEndAt: new Date(nowMs + 14_400_000).toISOString(),
                extensionPermitted: false,
                refundable: false,
              }
            : {
                confirmedEndAt: endAt,
                extensionPermitted: true,
                refundable: config.flow === 'prepaid-with-refund',
              }),
          providerTicketRef: ticketRef,
          providerOperationRef: opRef,
          settlement:
            config.flow === 'start-stop'
              ? { authorizedAmount: eur(chargeMinor), updatedAt: nowIso }
              : {
                  authorizedAmount: eur(chargeMinor),
                  capturedAmount: eur(chargeMinor),
                  updatedAt: nowIso,
                },
          lastSyncedAt: nowIso,
        };
        const receipt: ParkingReceipt = {
          receiptId: idGen.nextId('rcpt'),
          sessionId,
          providerReference: ticketRef,
          issuedAt: nowIso,
          total: eur(chargeMinor),
          items: [{ label: `Start ${config.zoneCode}`, amount: eur(chargeMinor) }],
        };
        sessions.set(sessionId, session);
        receipts.set(ticketRef, receipt);
        history.unshift({
          id: idGen.nextId('hist'),
          operationType: 'start',
          vehicle: intent.vehicle,
          zoneRef: config.zoneCode,
          startedAt: nowIso,
          ...(endAt !== undefined ? { endedAt: endAt } : {}),
          amount: eur(chargeMinor),
          status: 'ACTIVE',
          paymentStatus: session.paymentStatus,
          providerRef: opRef,
        });
        rec.consumed = true;
        const confirmed: ParkingOutcome = {
          kind: 'confirmed',
          session,
          providerRef: opRef,
          receipt,
        };
        if (config.supportsNativeIdempotency) {
          executedOps.set(ctx.operationId, confirmed);
        }
        return confirmed;
      }

      if (intent.kind === 'extend') {
        const active = findActiveSession(intent.ticketRef, intent.vehicle);
        if (!active || active.confirmedEndAt === undefined) {
          return {
            kind: 'rejected',
            code: 'CONFLICT',
            message: 'Session not found',
          };
        }
        const chargeMinor = req.selectedStep?.cost.minorUnits ?? rec.defaultCostMinor;
        if (supportsBalance && balanceMinor < chargeMinor) {
          return {
            kind: 'rejected',
            code: 'INSUFFICIENT_BALANCE',
            message: 'Insufficient balance',
          };
        }
        if (supportsBalance) {
          balanceMinor -= chargeMinor;
        }
        const nextEndAt =
          req.selectedStep?.endAt ??
          new Date(
            Date.parse(active.confirmedEndAt) + intent.durationSeconds * 1000,
          ).toISOString();
        const totalPaid =
          (active.settlement?.capturedAmount?.minorUnits ?? 0) + chargeMinor;
        const opRef = idGen.nextId('opref');
        const updated: ParkingSession = {
          ...active,
          confirmedEndAt: nextEndAt,
          providerOperationRef: opRef,
          settlement: {
            authorizedAmount: eur(totalPaid),
            capturedAmount: eur(totalPaid),
            updatedAt: nowIso,
          },
          lastSyncedAt: nowIso,
        };
        sessions.set(active.id, updated);
        history.unshift({
          id: idGen.nextId('hist'),
          operationType: 'extend',
          vehicle: intent.vehicle,
          zoneRef: active.zoneRef,
          startedAt: active.startedAt,
          endedAt: nextEndAt,
          amount: eur(chargeMinor),
          status: 'ACTIVE',
          paymentStatus: active.paymentStatus,
          providerRef: opRef,
        });
        rec.consumed = true;
        const confirmed: ParkingOutcome = {
          kind: 'confirmed',
          session: updated,
          providerRef: opRef,
        };
        if (config.supportsNativeIdempotency) {
          executedOps.set(ctx.operationId, confirmed);
        }
        return confirmed;
      }

      if (intent.kind === 'stop') {
        const active = findActiveSession(intent.ticketRef, intent.vehicle);
        if (!active) {
          return {
            kind: 'rejected',
            code: 'CONFLICT',
            message: 'Session not active',
          };
        }
        const settledMinor = rec.stopSettledMinor ?? 30;
        const refundMinor = rec.stopRefundMinor ?? 0;
        if (supportsBalance && refundMinor > 0) {
          balanceMinor += refundMinor;
        }
        const opRef = idGen.nextId('opref');
        const paymentStatus =
          config.flow === 'start-stop'
            ? 'SETTLED'
            : refundMinor > 0
              ? 'REFUNDED'
              : 'SETTLED';
        const ended: ParkingSession = {
          ...active,
          status: 'ENDED',
          endedAt: nowIso,
          paymentStatus,
          extensionPermitted: false,
          providerOperationRef: opRef,
          settlement:
            config.flow === 'start-stop'
              ? {
                  authorizedAmount: eur(800),
                  settledAmount: eur(settledMinor),
                  releasedHoldAmount: eur(800 - settledMinor),
                  updatedAt: nowIso,
                }
              : {
                  authorizedAmount:
                    active.settlement?.authorizedAmount ?? eur(settledMinor),
                  capturedAmount:
                    active.settlement?.capturedAmount ?? eur(settledMinor),
                  settledAmount: eur(settledMinor),
                  ...(refundMinor > 0 ? { refundedAmount: eur(refundMinor) } : {}),
                  updatedAt: nowIso,
                },
          lastSyncedAt: nowIso,
        };
        const ticketRef = active.providerTicketRef ?? active.id;
        const receipt: ParkingReceipt = {
          receiptId: idGen.nextId('rcpt'),
          sessionId: active.id,
          providerReference: ticketRef,
          issuedAt: nowIso,
          total: eur(settledMinor),
          items: [{ label: `Stop ${active.zoneRef}`, amount: eur(settledMinor) }],
        };
        sessions.set(active.id, ended);
        receipts.set(ticketRef, receipt);
        history.unshift({
          id: idGen.nextId('hist'),
          operationType: 'stop',
          vehicle: intent.vehicle,
          zoneRef: active.zoneRef,
          startedAt: active.startedAt,
          endedAt: nowIso,
          amount: eur(settledMinor),
          status: 'ENDED',
          paymentStatus,
          providerRef: opRef,
        });
        rec.consumed = true;
        const confirmed: ParkingOutcome = {
          kind: 'confirmed',
          session: ended,
          providerRef: opRef,
          receipt,
        };
        if (config.supportsNativeIdempotency) {
          executedOps.set(ctx.operationId, confirmed);
        }
        return confirmed;
      }

      const notice = notices.get(intent.noticeRef);
      if (!notice || !notice.cancellable) {
        return {
          kind: 'rejected',
          code: 'CONFLICT',
          message: 'Notice cannot be cancelled',
        };
      }
      if (supportsBalance && balanceMinor < notice.amount.minorUnits) {
        return {
          kind: 'rejected',
          code: 'INSUFFICIENT_BALANCE',
          message: 'Insufficient balance',
        };
      }
      if (supportsBalance) {
        balanceMinor -= notice.amount.minorUnits;
      }
      notices.delete(notice.noticeRef);
      const opRef = idGen.nextId('opref');
      rec.consumed = true;
      const confirmed: ParkingOutcome = {
        kind: 'confirmed',
        providerRef: opRef,
      };
      if (config.supportsNativeIdempotency) {
        executedOps.set(ctx.operationId, confirmed);
      }
      return confirmed;
    },

    async getActiveSessions(vehicle: VehicleRef): Promise<ParkingSession[]> {
      return [...sessions.values()].filter(
        (s) => s.status === 'ACTIVE' && sameVehicle(s.vehicle, vehicle),
      );
    },

    async getHistory(): Promise<HistoryEntry[]> {
      return [...history];
    },

    async getReceipt(req): Promise<ParkingReceipt> {
      const found = receipts.get(req.providerTicketRef);
      if (!found) {
        throw new SdkError('VALIDATION_ERROR', 'Receipt not found');
      }
      return found;
    },

    ...(config.supportsNativeIdempotency
      ? {
          async lookupOperation(req: OperationLookup): Promise<ParkingOutcome> {
            return (
              executedOps.get(req.operationId) ?? {
                kind: 'rejected',
                code: 'PROVIDER_ERROR',
                message: 'Operation was never executed',
              }
            );
          },
        }
      : {}),

    ...(supportsBalance
      ? {
          async getBalance(): Promise<Money> {
            return eur(balanceMinor);
          },
          async startRecharge(
            amount: Money,
          ): Promise<ExternalAction> {
            const orderRef = idGen.nextId('ord');
            pendingRecharges.set(orderRef, { amount, done: false });
            return {
              kind: 'redirect',
              url: `https://pay.sandbox.invalid/checkout?order=${encodeURIComponent(orderRef)}`,
              allowedHost: 'pay.sandbox.invalid',
              purpose: 'recharge',
            };
          },
        }
      : {}),

    ...(supportsNotices
      ? {
          async listNotices(vehicle: VehicleRef): Promise<ParkingNotice[]> {
            return [...notices.values()].filter((n) =>
              sameVehicle(n.vehicle, vehicle),
            );
          },
        }
      : {}),
  };

  return {
    provider,
    completeRecharge(orderRef: string): void {
      const rec = pendingRecharges.get(orderRef);
      if (!rec || rec.done) {
        throw new SdkError('CONFLICT', 'Invalid or completed order');
      }
      rec.done = true;
      balanceMinor += rec.amount.minorUnits;
    },
  };
}

function createReferenceHarness(
  params: {
    readonly id: string;
    readonly cityId: string;
    readonly zoneCode: string;
    readonly flow: ParkingFlow;
    readonly supportsNativeIdempotency: boolean;
  },
  scenario?: TestkitScenarioOptions,
): TestkitHarness {
  const clock = new MutableClock(
    scenario?.initialClockIso ?? '2026-12-06T12:00:00.000Z',
  );
  const store = new InMemoryOperationStore();
  const ref = createReferenceProvider({
    id: params.id,
    cityId: params.cityId,
    zoneCode: params.zoneCode,
    flow: params.flow,
    supportsNativeIdempotency: params.supportsNativeIdempotency,
    clock,
    initialBalanceMinorUnits: scenario?.initialBalanceMinorUnits ?? 1500,
  });
  const spy = createFaultInjectingProvider(ref.provider);
  const registry = new ProviderRegistry();
  registry.registerParkingProvider(spy.provider);

  const binding = providerBindingSchema.parse({
    id: `bind-${params.id}`,
    cityId: params.cityId,
    providerId: params.id,
    mode: 'sandbox',
    environment: 'demo',
    enabled: true,
    newSessionsEnabled: true,
    extensionsEnabled: true,
    queriesEnabled: true,
    minimumSdkVersion: SDK_VERSION,
    validFrom: '2026-01-01T00:00:00Z',
  });

  const client = createParkingClient({
    registry,
    operationStore: store,
    clock,
    idGenerator: new SequentialIdGenerator('tk'),
    environment: 'demo',
    bindings: [binding],
    autoReconcileOnUnknown: scenario?.autoReconcileOnUnknown ?? false,
  });

  return {
    provider: spy.provider,
    binding,
    clock,
    operationStore: store,
    registry,
    client,
    cityId: params.cityId,
    environment: 'demo',
    validZoneRef: params.zoneCode,
    invalidZoneRef: 'UNKNOWN_ZONE_ZZZ',
    cartographicZoneId: `carto:${params.cityId}:zone:${params.zoneCode.toLowerCase()}`,
    vehicle: { plate: '1234 ABC', country: 'ES' },
    ...(params.flow === 'start-stop' ? {} : { startDurationSeconds: 1800 }),
    ...(params.flow !== 'start-stop' ? { extendDurationSeconds: 900 } : {}),
    stopAdvanceSeconds: 900,
    quoteTtlAdvanceSeconds: 361,
    ...(params.flow === 'prepaid'
      ? {
          cancellableNoticeRef: 'NOTICE-OK-1',
          nonCancellableNoticeRef: 'NOTICE-LOCKED-2',
        }
      : {}),
    ...(params.flow !== 'start-stop'
      ? {
          rechargeAmount: eur(500),
          completeRecharge: (action: ExternalAction) => {
            if (action.kind !== 'redirect') {
              throw new Error('Expected redirect recharge action');
            }
            const order = new URL(action.url).searchParams.get('order');
            if (!order) {
              throw new Error('Missing order param in recharge URL');
            }
            ref.completeRecharge(order);
          },
        }
      : {}),
    getConfirmCallCount: () => spy.getCallCounts().confirm,
    faults: spy.asTestkitFaultHooks(),
  };
}

describe('createFaultInjectingProvider unit behavior', () => {
  it('preserves optional method absence/presence, validates fault rules, respects AbortSignal, and skips timeout-after-execute on rejected outcomes', async () => {
    const clock = new MutableClock('2026-12-06T12:00:00.000Z');
    const refNoNative = createReferenceProvider({
      id: 'ref-unit-ops',
      cityId: 'zaragoza',
      zoneCode: 'ESRO',
      flow: 'prepaid-with-refund',
      supportsNativeIdempotency: false,
      clock,
      initialBalanceMinorUnits: 50,
    });
    const spy = createFaultInjectingProvider(refNoNative.provider);

    // Optional methods absent on inner remain undefined on spy
    expect(spy.provider.lookupOperation).toBeUndefined();
    expect(spy.provider.listNotices).toBeUndefined();
    expect(typeof spy.provider.getActiveSessions).toBe('function');

    const registry = new ProviderRegistry();
    registry.registerParkingProvider(spy.provider);
    await expect(
      registry.verifyProviderDescriptor(spy.provider.id, {
        cityId: 'zaragoza',
        providerId: spy.provider.id,
        correlationId: 'c1',
      }),
    ).resolves.toMatchObject({ providerId: 'ref-unit-ops' });

    // Validation errors on invalid fault rules
    expect(() =>
      spy.injectFault({ kind: 'reject-next', target: 'prepare', remainingCalls: 0 }),
    ).toThrowError(SdkError);
    expect(() =>
      spy.injectFault({ kind: 'reject-next', target: 'prepare', message: '   ' }),
    ).toThrowError(SdkError);
    expect(() =>
      spy.injectFault({ kind: 'reject-next', target: 'prepare', providerCode: '' }),
    ).toThrowError(SdkError);
    expect(() =>
      spy.injectFault({ kind: 'timeout-after-execute', target: 'prepare' }),
    ).toThrowError(SdkError);
    expect(() =>
      spy.injectFault({ kind: 'price-changed', target: 'prepare' }),
    ).toThrowError(SdkError);
    expect(() =>
      spy.injectFault({
        kind: 'price-changed',
        target: 'confirm',
        errorCode: 'CONFLICT',
      }),
    ).toThrowError(SdkError);
    expect(() =>
      spy.injectFault({ kind: 'reject-next', target: 'getActiveSessions' }),
    ).toThrowError(SdkError);
    expect(() =>
      spy.injectFault({
        kind: 'offline',
        target: 'getBalance',
        intentKind: 'start',
      }),
    ).toThrowError(SdkError);

    // Pre-aborted signal aborts without consuming faults or incrementing call count
    spy.injectFault({ kind: 'offline', target: 'getBalance', remainingCalls: 1 });
    const abortCtrl = new AbortController();
    abortCtrl.abort(new Error('Aborted before call'));
    await expect(
      spy.provider.getBalance!({
        cityId: 'zaragoza',
        providerId: 'ref-unit-ops',
        correlationId: 'c-abort',
        signal: abortCtrl.signal,
      }),
    ).rejects.toThrow('Aborted before call');
    expect(spy.getCallCounts().getBalance).toBe(0);

    // Injected offline fault still intact and fires on next call
    await expect(
      spy.provider.getBalance!({
        cityId: 'zaragoza',
        providerId: 'ref-unit-ops',
        correlationId: 'c-off',
      }),
    ).rejects.toMatchObject({ code: 'OFFLINE', retryable: true });
    expect(spy.getCallCounts().getBalance).toBe(1);

    // timeout-after-execute is NOT consumed when inner.confirm returns 'rejected'
    const prep = await spy.provider.prepare(
      {
        kind: 'start',
        zoneRef: 'ESRO',
        durationSeconds: 3600,
        vehicle: { plate: '1234 ABC', country: 'ES' },
      },
      { cityId: 'zaragoza', providerId: 'ref-unit-ops', correlationId: 'c-p' },
    );
    if ('kind' in prep) {
      throw new Error('Expected prepared');
    }
    spy.injectFault({
      kind: 'timeout-after-execute',
      target: 'confirm',
      intentKind: 'start',
    });
    const rejOutcome = await spy.provider.confirm(
      { prepared: prep },
      {
        cityId: 'zaragoza',
        providerId: 'ref-unit-ops',
        correlationId: 'c-c1',
        operationId: 'op-c1',
        idempotencyKey: 'idem-c1',
      },
    );
    expect(rejOutcome).toMatchObject({
      kind: 'rejected',
      code: 'INSUFFICIENT_BALANCE',
    });

    // Fund wallet and confirm the SAME quote -> armed timeout-after-execute fires AFTER inner confirm creates 1 session
    const rechargeAction = await spy.provider.startRecharge!(
      { minorUnits: 500, currency: 'EUR' },
      {
        cityId: 'zaragoza',
        providerId: 'ref-unit-ops',
        correlationId: 'c-rch',
        operationId: 'op-rch',
        idempotencyKey: 'idem-rch',
      },
    );
    expect(rechargeAction.kind).toBe('redirect');
    if (rechargeAction.kind !== 'redirect') {
      throw new Error('Expected redirect recharge action');
    }
    const order = new URL(rechargeAction.url).searchParams.get('order');
    if (!order) {
      throw new Error('Missing recharge order');
    }
    refNoNative.completeRecharge(order);

    await expect(
      spy.provider.confirm(
        { prepared: prep },
        {
          cityId: 'zaragoza',
          providerId: 'ref-unit-ops',
          correlationId: 'c-c2',
          operationId: 'op-c2',
          idempotencyKey: 'idem-c2',
        },
      ),
    ).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN', retryable: false });
    expect(
      await spy.provider.getActiveSessions!(
        { plate: '1234 ABC', country: 'ES' },
        { cityId: 'zaragoza', providerId: 'ref-unit-ops', correlationId: 'c-s1' },
      ),
    ).toHaveLength(1);
    expect(
      await spy.provider.getBalance!({
        cityId: 'zaragoza',
        providerId: 'ref-unit-ops',
        correlationId: 'c-b1',
      }),
    ).toEqual({ minorUnits: 430, currency: 'EUR' });

    // Next confirm succeeds cleanly because the single-shot fault was consumed on success
    const prepSecond = await spy.provider.prepare(
      {
        kind: 'start',
        zoneRef: 'ESRO',
        durationSeconds: 3600,
        vehicle: { plate: '5678 DEF', country: 'ES' },
      },
      { cityId: 'zaragoza', providerId: 'ref-unit-ops', correlationId: 'c-p2' },
    );
    if ('kind' in prepSecond) {
      throw new Error('Expected prepared second start');
    }
    const secondOutcome = await spy.provider.confirm(
      { prepared: prepSecond },
      {
        cityId: 'zaragoza',
        providerId: 'ref-unit-ops',
        correlationId: 'c-c3',
        operationId: 'op-c3',
        idempotencyKey: 'idem-c3',
      },
    );
    expect(secondOutcome.kind).toBe('confirmed');

    // Clear faults disarms armed faults & reset counters clears call counts
    spy.injectFault({ kind: 'offline', target: 'getBalance', remainingCalls: 1 });
    spy.clearFaults();
    expect(
      await spy.provider.getBalance!({
        cityId: 'zaragoza',
        providerId: 'ref-unit-ops',
        correlationId: 'c-b2',
      }),
    ).toEqual({ minorUnits: 310, currency: 'EUR' });
    spy.resetCallCounts();
    expect(spy.getCallCounts().confirm).toBe(0);
    expect(spy.getCallCounts().getBalance).toBe(0);
  });
});

registerProviderConformanceSuite({
  suiteName: 'Provider conformance: reference prepaid (native idempotency)',
  createHarness: (scenario) =>
    createReferenceHarness(
      {
        id: 'ref-prepaid-native',
        cityId: 'madrid',
        zoneCode: 'MADS',
        flow: 'prepaid',
        supportsNativeIdempotency: true,
      },
      scenario,
    ),
  insufficientBalanceMinorUnits: 30,
  extendInsufficientBalanceMinorUnits: 60,
  expectedFlows: ['prepaid'],
  expectedNativeIdempotency: true,
  expectedCapabilities: [
    'QUOTE',
    'START',
    'EXTEND',
    'TICKET_LOOKUP',
    'OPERATION_LOOKUP',
    'RECEIPT',
    'BALANCE',
    'RECHARGE',
    'LIST_NOTICES',
    'CANCEL_NOTICE',
  ],
});

registerProviderConformanceSuite({
  suiteName: 'Provider conformance: reference start-stop (native idempotency)',
  createHarness: (scenario) =>
    createReferenceHarness(
      {
        id: 'ref-start-stop-native',
        cityId: 'barcelona',
        zoneCode: 'BCNA',
        flow: 'start-stop',
        supportsNativeIdempotency: true,
      },
      scenario,
    ),
  expectedFlows: ['start-stop'],
  expectedNativeIdempotency: true,
  expectedCapabilities: [
    'QUOTE',
    'START',
    'STOP_PREVIEW',
    'STOP',
    'TICKET_LOOKUP',
    'OPERATION_LOOKUP',
    'RECEIPT',
  ],
});

registerProviderConformanceSuite({
  suiteName:
    'Provider conformance: reference prepaid-with-refund (non-native idempotency)',
  createHarness: (scenario) =>
    createReferenceHarness(
      {
        id: 'ref-refund-no-native',
        cityId: 'zaragoza',
        zoneCode: 'ESRO',
        flow: 'prepaid-with-refund',
        supportsNativeIdempotency: false,
      },
      scenario,
    ),
  insufficientBalanceMinorUnits: 30,
  extendInsufficientBalanceMinorUnits: 60,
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
  ],
});
