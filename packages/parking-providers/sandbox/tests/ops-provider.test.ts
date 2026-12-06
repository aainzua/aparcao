import { describe, expect, it } from 'vitest';
import {
  MutableClock,
  ProviderRegistry,
  ProviderResolver,
  SDK_VERSION,
  SdkError,
  SequentialIdGenerator,
  assertExternalActionSafe,
  externalActionSchema,
  freeSpaceSchema,
  historyEntrySchema,
  moneySchema,
  parkingNoticeSchema,
  parkingOutcomeSchema,
  parkingReceiptSchema,
  parkingSessionSchema,
  preparedOperationSchema,
  providerDescriptorSchema,
  vehicleRefSchema,
  type Context,
  type IdGenerator,
  type MutationContext,
  type PreparedOperation,
  type VehicleRef,
} from '@aparcao/parking-sdk';
import {
  DEFAULT_ZARAGOZA_VEHICLE,
  SANDBOX_OPS_PROVIDER_ID,
  SANDBOX_REDSYS_HOST,
  SANDBOX_REDSYS_URL,
  SandboxOpsProvider,
  ZARAGOZA_CITY_ID,
  createSandboxOpsBinding,
  type SandboxOpsStateSnapshot,
} from '../src/index';

function makeCtx(overrides: Partial<Context> = {}): Context {
  return {
    cityId: ZARAGOZA_CITY_ID,
    providerId: SANDBOX_OPS_PROVIDER_ID,
    correlationId: 'corr-1',
    ...overrides,
  };
}

function makeMutationCtx(
  opSeq: number,
  overrides: Partial<MutationContext> = {},
): MutationContext {
  return {
    cityId: ZARAGOZA_CITY_ID,
    providerId: SANDBOX_OPS_PROVIDER_ID,
    correlationId: `corr-${opSeq}`,
    operationId: `local-op-${opSeq}`,
    idempotencyKey: `idem-${opSeq}`,
    ...overrides,
  };
}

function assertPrepared(result: unknown): PreparedOperation {
  const parsed = preparedOperationSchema.safeParse(result);
  if (!parsed.success) {
    throw new Error(`Expected PreparedOperation, got: ${JSON.stringify(result)}`);
  }
  return parsed.data;
}

describe('SandboxOpsProvider', () => {
  it('registers cleanly with ProviderRegistry, passes verifyProviderDescriptor and resolves via ProviderResolver', async () => {
    const clock = new MutableClock('2026-12-06T12:00:00.000Z');
    const provider = new SandboxOpsProvider({
      clock,
      idGenerator: new SequentialIdGenerator('ops'),
    });

    const registry = new ProviderRegistry();
    registry.registerParkingProvider(provider);

    const descriptor = await registry.verifyProviderDescriptor(
      SANDBOX_OPS_PROVIDER_ID,
      makeCtx(),
    );
    expect(providerDescriptorSchema.parse(descriptor)).toEqual(descriptor);
    expect(descriptor.mode).toBe('sandbox');
    expect(descriptor.authMethod).toBe('none');
    expect(descriptor.flows).toEqual(['prepaid-with-refund']);
    expect(descriptor.supportsNativeIdempotency).toBe(false);
    expect(Object.keys(descriptor.capabilities).sort()).toEqual([
      'BALANCE',
      'CANCEL_NOTICE',
      'EXTEND',
      'FREE_SPACES',
      'LIST_NOTICES',
      'OPERATION_LOOKUP',
      'PROVIDER_VEHICLES',
      'RECEIPT',
      'RECHARGE',
      'START',
      'STOP',
      'STOP_PREVIEW',
      'TICKET_LOOKUP',
      'TIME_STEPS',
    ]);

    const resolver = new ProviderResolver(registry);
    const binding = createSandboxOpsBinding();

    const resolved = resolver.resolve({
      cityId: ZARAGOZA_CITY_ID,
      zoneId: 'ESRO',
      environment: 'demo',
      operation: 'new_session',
      bindings: [binding],
      sdkVersion: SDK_VERSION,
      nowIso: clock.nowIso(),
    });
    expect(resolved.kind).toBe('resolved');
    if (resolved.kind === 'resolved') {
      expect(resolved.provider).toBe(provider);
    }

    const blockedInProd = resolver.resolve({
      cityId: ZARAGOZA_CITY_ID,
      environment: 'prod-real',
      operation: 'new_session',
      bindings: [binding],
      sdkVersion: SDK_VERSION,
      nowIso: clock.nowIso(),
    });
    expect(blockedInProd).toEqual({ kind: 'unavailable', reason: 'NO_BINDING' });
  });

  it('executes full start -> extend -> STOP_PREVIEW -> stop cycle with exact cents refund, receipts and snapshot lookup', async () => {
    const clock = new MutableClock('2026-12-06T10:00:00.000Z');
    const provider = new SandboxOpsProvider({
      clock,
      idGenerator: new SequentialIdGenerator('ops'),
      initialBalanceMinorUnits: 1000,
    });
    const ctx = makeCtx();

    expect(await provider.getBalance(ctx)).toEqual({ minorUnits: 1000, currency: 'EUR' });

    // 1. Prepare START in ESRO (8 steps of 15 min up to 2h)
    const preparedStart = assertPrepared(
      await provider.prepare(
        {
          kind: 'start',
          zoneRef: 'esro',
          tariffRef: 'rot',
          vehicle: DEFAULT_ZARAGOZA_VEHICLE,
          spaceId: 'SPC-ESRO-01',
        },
        ctx,
      ),
    );
    expect(preparedStart.timeSteps).toHaveLength(8);
    expect(preparedStart.timeSteps?.[0]?.durationSeconds).toBe(900);
    expect(preparedStart.timeSteps?.[0]?.cost).toEqual({ minorUnits: 30, currency: 'EUR' });
    expect(preparedStart.availableTariffs?.map((t) => t.tariffRef)).toEqual(['rot', 'res']);

    const step30 = preparedStart.timeSteps![1]!;
    const startOutcome = parkingOutcomeSchema.parse(
      await provider.confirm(
        { prepared: preparedStart, selectedStep: step30 },
        makeMutationCtx(1),
      ),
    );
    expect(startOutcome.kind).toBe('confirmed');
    if (startOutcome.kind !== 'confirmed' || !startOutcome.session) {
      throw new Error('Expected confirmed start outcome with session');
    }

    const activeSession = parkingSessionSchema.parse(startOutcome.session);
    expect(activeSession.environment).toBe('demo');
    expect(activeSession.mode).toBe('sandbox');
    expect(activeSession.flow).toBe('prepaid-with-refund');
    expect(activeSession.status).toBe('ACTIVE');
    expect(activeSession.paymentStatus).toBe('BALANCE_DEDUCTED');
    expect(activeSession.refundable).toBe(true);
    expect(activeSession.zoneRef).toBe('ESRO');
    expect(activeSession.startedAt).toBe('2026-12-06T10:00:00.000Z');
    expect(activeSession.confirmedEndAt).toBe('2026-12-06T10:30:00.000Z');
    expect(await provider.getBalance(ctx)).toEqual({ minorUnits: 940, currency: 'EUR' });

    const ticketRef = activeSession.providerTicketRef!;
    const startProviderRef = startOutcome.providerRef!;

    // 2. Extend by 30 min (total 60 min -> additional 60 cents)
    clock.advanceBySeconds(900); // 10:15:00Z
    const preparedExtend = assertPrepared(
      await provider.prepare(
        {
          kind: 'extend',
          ticketRef,
          vehicle: { plate: '1234-abc', country: 'ES' },
          durationSeconds: 1800,
        },
        ctx,
      ),
    );
    expect(preparedExtend.accumulated).toEqual({
      durationSeconds: 1800,
      amount: { minorUnits: 60, currency: 'EUR' },
    });
    expect(preparedExtend.quote?.total).toEqual({ minorUnits: 60, currency: 'EUR' });
    expect(preparedExtend.timeSteps).toHaveLength(6);

    const extendOutcome = parkingOutcomeSchema.parse(
      await provider.confirm(
        { prepared: preparedExtend, selectedStep: preparedExtend.timeSteps![1]! },
        makeMutationCtx(2),
      ),
    );
    expect(extendOutcome.kind).toBe('confirmed');
    if (extendOutcome.kind !== 'confirmed' || !extendOutcome.session) {
      throw new Error('Expected confirmed extend outcome');
    }
    expect(extendOutcome.session.confirmedEndAt).toBe('2026-12-06T11:00:00.000Z');
    expect(await provider.getBalance(ctx)).toEqual({ minorUnits: 880, currency: 'EUR' });

    // 3. STOP_PREVIEW at 10:25:00Z (1500s elapsed -> 50c consumed, 70c refund)
    clock.advanceBySeconds(600);
    const preparedStop = assertPrepared(
      await provider.prepare(
        { kind: 'stop', ticketRef, vehicle: DEFAULT_ZARAGOZA_VEHICLE },
        ctx,
      ),
    );
    expect(preparedStop.quote).toEqual({
      base: { minorUnits: 120, currency: 'EUR' },
      total: { minorUnits: 50, currency: 'EUR' },
      refund: { minorUnits: 70, currency: 'EUR' },
    });

    const stopOutcome = parkingOutcomeSchema.parse(
      await provider.confirm({ prepared: preparedStop }, makeMutationCtx(3)),
    );
    expect(stopOutcome.kind).toBe('confirmed');
    if (stopOutcome.kind !== 'confirmed' || !stopOutcome.session || !stopOutcome.receipt) {
      throw new Error('Expected confirmed stop outcome');
    }

    const endedSession = parkingSessionSchema.parse(stopOutcome.session);
    expect(endedSession.status).toBe('ENDED');
    expect(endedSession.paymentStatus).toBe('REFUNDED');
    expect(endedSession.endedAt).toBe('2026-12-06T10:25:00.000Z');
    expect(endedSession.extensionPermitted).toBe(false);
    expect(endedSession.settlement?.authorizedAmount?.minorUnits).toBe(120);
    expect(endedSession.settlement?.settledAmount?.minorUnits).toBe(50);
    expect(endedSession.settlement?.refundedAmount?.minorUnits).toBe(70);
    expect(await provider.getBalance(ctx)).toEqual({ minorUnits: 950, currency: 'EUR' });

    expect(await provider.getActiveSessions(DEFAULT_ZARAGOZA_VEHICLE, ctx)).toEqual([]);

    const receipt = parkingReceiptSchema.parse(
      await provider.getReceipt({ sessionId: endedSession.id, providerTicketRef: ticketRef }, ctx),
    );
    expect(receipt.total).toEqual({ minorUnits: 50, currency: 'EUR' });
    expect(receipt.items.reduce((acc, item) => acc + item.amount.minorUnits, 0)).toBe(50);

    const history = await provider.getHistory({ vehicle: DEFAULT_ZARAGOZA_VEHICLE }, ctx);
    expect(history).toHaveLength(3);
    for (const entry of history) {
      expect(historyEntrySchema.parse(entry)).toEqual(entry);
    }
    expect(history.map((h) => h.operationType)).toEqual(['stop', 'extend', 'start']);

    // lookupOperation requires providerRef and returns operation-specific snapshots
    expect(
      await provider.lookupOperation(
        { operationId: preparedStart.operationId, vehicle: DEFAULT_ZARAGOZA_VEHICLE },
        ctx,
      ),
    ).toEqual({ kind: 'unknown' });

    const startLookup = await provider.lookupOperation(
      {
        operationId: preparedStart.operationId,
        providerRef: startProviderRef,
        vehicle: DEFAULT_ZARAGOZA_VEHICLE,
      },
      ctx,
    );
    expect(startLookup.kind).toBe('confirmed');
    if (startLookup.kind === 'confirmed') {
      expect(startLookup.session?.status).toBe('ACTIVE');
      expect(startLookup.session?.providerOperationRef).toBe(startProviderRef);
      expect(startLookup.receipt?.total).toEqual({ minorUnits: 60, currency: 'EUR' });
    }

    const stopLookup = await provider.lookupOperation(
      {
        operationId: preparedStop.operationId,
        providerRef: stopOutcome.providerRef!,
        vehicle: DEFAULT_ZARAGOZA_VEHICLE,
      },
      ctx,
    );
    expect(stopLookup.kind).toBe('confirmed');
    if (stopLookup.kind === 'confirmed') {
      expect(stopLookup.session?.status).toBe('ENDED');
      expect(stopLookup.receipt?.total).toEqual({ minorUnits: 50, currency: 'EUR' });
    }
  });

  it('computes exact integer-cents refunds (930s -> 31c charge, 89c refund) and handles delayed confirmation & clock rollback safely', async () => {
    const clock = new MutableClock('2026-12-06T12:00:00.000Z');
    const provider = new SandboxOpsProvider({
      clock,
      idGenerator: new SequentialIdGenerator('ops'),
      initialBalanceMinorUnits: 1000,
      quoteTtlSeconds: 300,
    });
    const ctx = makeCtx();

    // Start at 12:00, delay confirmation until 12:02 -> session matches selected step endAt (13:00)
    const prepStart = assertPrepared(
      await provider.prepare(
        {
          kind: 'start',
          zoneRef: 'ESRO',
          durationSeconds: 3600,
          vehicle: DEFAULT_ZARAGOZA_VEHICLE,
        },
        ctx,
      ),
    );
    clock.advanceBySeconds(120); // 12:02:00Z
    const confirmed = await provider.confirm({ prepared: prepStart }, makeMutationCtx(1));
    expect(confirmed.kind).toBe('confirmed');
    if (confirmed.kind !== 'confirmed' || !confirmed.session) {
      throw new Error('Expected confirmed session');
    }
    expect(confirmed.session.startedAt).toBe('2026-12-06T12:00:00.000Z');
    expect(confirmed.session.confirmedEndAt).toBe('2026-12-06T13:00:00.000Z');

    // Roll clock backwards before startedAt and execute stop -> high-water mark keeps endedAt >= startedAt
    const rollbackClock = new MutableClock('2026-12-06T12:00:00.000Z');
    const rollbackProvider = new SandboxOpsProvider({
      clock: rollbackClock,
      initialBalanceMinorUnits: 500,
    });
    const prepRbStart = assertPrepared(
      await rollbackProvider.prepare(
        {
          kind: 'start',
          zoneRef: 'ESRO',
          durationSeconds: 3600,
          vehicle: DEFAULT_ZARAGOZA_VEHICLE,
        },
        ctx,
      ),
    );
    const rbStart = await rollbackProvider.confirm({ prepared: prepRbStart }, makeMutationCtx(10));
    if (rbStart.kind !== 'confirmed' || !rbStart.session) {
      throw new Error('Expected confirmed rollback session');
    }
    rollbackClock.setNow('2026-12-06T11:59:00.000Z');
    const prepRbStop = assertPrepared(
      await rollbackProvider.prepare(
        {
          kind: 'stop',
          ticketRef: rbStart.session.providerTicketRef!,
          vehicle: DEFAULT_ZARAGOZA_VEHICLE,
        },
        ctx,
      ),
    );
    const rbStop = await rollbackProvider.confirm({ prepared: prepRbStop }, makeMutationCtx(11));
    if (rbStop.kind !== 'confirmed' || !rbStop.session) {
      throw new Error('Expected confirmed rollback stop session');
    }
    expect(Date.parse(rbStop.session.endedAt!)).toBeGreaterThanOrEqual(
      Date.parse(rbStop.session.startedAt),
    );
    expect(rbStop.session.endedAt).toBe('2026-12-06T12:00:00.000Z');

    // Advance clock to 930s after 12:00 (12:15:30Z): 930 * 120 / 3600 = 31c exact (no float 32c drift!)
    clock.setNow('2026-12-06T12:15:30.000Z');
    const prepStop930 = assertPrepared(
      await provider.prepare(
        {
          kind: 'stop',
          ticketRef: confirmed.session.providerTicketRef!,
          vehicle: DEFAULT_ZARAGOZA_VEHICLE,
        },
        ctx,
      ),
    );
    expect(prepStop930.quote).toEqual({
      base: { minorUnits: 120, currency: 'EUR' },
      total: { minorUnits: 31, currency: 'EUR' },
      refund: { minorUnits: 89, currency: 'EUR' },
    });

    // Delay stop confirmation by 4 minutes (charge changes from 31c to 39c -> QUOTE_EXPIRED)
    clock.advanceBySeconds(240);
    expect(
      await provider.confirm({ prepared: prepStop930 }, makeMutationCtx(2)),
    ).toMatchObject({ kind: 'rejected', code: 'QUOTE_EXPIRED' });

    // Re-preview at 12:19:30Z (1170s -> 39c charge, 81c refund) and confirm immediately
    const prepStop1170 = assertPrepared(
      await provider.prepare(
        {
          kind: 'stop',
          ticketRef: confirmed.session.providerTicketRef!,
          vehicle: DEFAULT_ZARAGOZA_VEHICLE,
        },
        ctx,
      ),
    );
    expect(prepStop1170.quote).toEqual({
      base: { minorUnits: 120, currency: 'EUR' },
      total: { minorUnits: 39, currency: 'EUR' },
      refund: { minorUnits: 81, currency: 'EUR' },
    });

    const stopConfirm = await provider.confirm({ prepared: prepStop1170 }, makeMutationCtx(3));
    expect(stopConfirm.kind).toBe('confirmed');
    expect(await provider.getBalance(ctx)).toEqual({ minorUnits: 961, currency: 'EUR' });

    // Roll clock backwards after quote expiry -> expired quote stays QUOTE_EXPIRED permanently
    const prepWillExpire = assertPrepared(
      await provider.prepare(
        {
          kind: 'start',
          zoneRef: 'ESRO',
          durationSeconds: 900,
          vehicle: DEFAULT_ZARAGOZA_VEHICLE,
        },
        ctx,
      ),
    );
    clock.advanceBySeconds(300);
    expect(
      await provider.confirm({ prepared: prepWillExpire }, makeMutationCtx(4)),
    ).toMatchObject({ kind: 'rejected', code: 'QUOTE_EXPIRED' });

    clock.setNow('2026-12-06T12:20:00.000Z');
    expect(
      await provider.confirm({ prepared: prepWillExpire }, makeMutationCtx(5)),
    ).toMatchObject({ kind: 'rejected', code: 'QUOTE_EXPIRED' });
  });

  it('handles non-refundable resident tariff and automatic expiration', async () => {
    const clock = new MutableClock('2026-12-06T09:00:00.000Z');
    const provider = new SandboxOpsProvider({
      clock,
      idGenerator: new SequentialIdGenerator('ops'),
      initialBalanceMinorUnits: 500,
    });
    const ctx = makeCtx();

    const prepRes = assertPrepared(
      await provider.prepare(
        {
          kind: 'start',
          zoneRef: 'ESNA',
          tariffRef: 'res',
          durationSeconds: 1800,
          vehicle: DEFAULT_ZARAGOZA_VEHICLE,
        },
        ctx,
      ),
    );
    const startRes = await provider.confirm({ prepared: prepRes }, makeMutationCtx(1));
    if (startRes.kind !== 'confirmed' || !startRes.session) {
      throw new Error('Expected confirmed resident session');
    }
    expect(startRes.session.refundable).toBe(false);

    clock.advanceBySeconds(600);
    const prepStop = assertPrepared(
      await provider.prepare(
        {
          kind: 'stop',
          ticketRef: startRes.session.providerTicketRef!,
          vehicle: DEFAULT_ZARAGOZA_VEHICLE,
        },
        ctx,
      ),
    );
    expect(prepStop.quote).toEqual({
      base: { minorUnits: 20, currency: 'EUR' },
      total: { minorUnits: 20, currency: 'EUR' },
      refund: { minorUnits: 0, currency: 'EUR' },
    });

    const stopRes = await provider.confirm({ prepared: prepStop }, makeMutationCtx(2));
    expect(stopRes.kind).toBe('confirmed');
    if (stopRes.kind === 'confirmed' && stopRes.session) {
      expect(stopRes.session.paymentStatus).toBe('SETTLED');
      expect(stopRes.session.settlement?.refundedAmount).toBeUndefined();
    }
    expect(await provider.getBalance(ctx)).toEqual({ minorUnits: 480, currency: 'EUR' });

    const prepExp = assertPrepared(
      await provider.prepare(
        {
          kind: 'start',
          zoneRef: 'ESUN',
          durationSeconds: 900,
          vehicle: DEFAULT_ZARAGOZA_VEHICLE,
        },
        ctx,
      ),
    );
    const expStart = await provider.confirm({ prepared: prepExp }, makeMutationCtx(3));
    if (expStart.kind !== 'confirmed' || !expStart.session) {
      throw new Error('Expected confirmed session');
    }

    clock.advanceBySeconds(900);
    expect(await provider.getActiveSessions(DEFAULT_ZARAGOZA_VEHICLE, ctx)).toEqual([]);
    expect(
      await provider.prepare(
        {
          kind: 'extend',
          ticketRef: expStart.session.providerTicketRef!,
          vehicle: DEFAULT_ZARAGOZA_VEHICLE,
          durationSeconds: 900,
        },
        ctx,
      ),
    ).toMatchObject({ kind: 'rejected', code: 'CONFLICT' });
  });

  it('rejects cartographic zone IDs, tampered quotes/steps/authRefs, insufficient balance and supports TextEncoder-free recharge', async () => {
    const clock = new MutableClock('2026-12-06T12:00:00.000Z');
    const provider = new SandboxOpsProvider({
      clock,
      initialBalanceMinorUnits: 50,
      quoteTtlSeconds: 120,
    });
    const ctx = makeCtx();

    // Reject cartographic ID in both zoneRef and custom zoneTariffs constructor
    expect(
      await provider.prepare(
        { kind: 'start', zoneRef: 'sandbox:zgz:zone:esro', vehicle: DEFAULT_ZARAGOZA_VEHICLE },
        ctx,
      ),
    ).toMatchObject({ kind: 'rejected', code: 'ZONE_UNKNOWN' });

    expect(
      () =>
        new SandboxOpsProvider({
          zoneTariffs: [
            {
              zoneCode: 'sandbox:zgz:zone:esro',
              zoneLabel: 'Bad Carto Zone',
              maxDurationSeconds: 3600,
              stepSeconds: 900,
              tariffs: [
                {
                  tariffRef: 'rot',
                  code: 'ROT',
                  label: 'Rotación',
                  right: 'visitor',
                  refundable: true,
                  minorUnitsPerHour: 120,
                  minChargeMinorUnits: 30,
                },
              ],
            },
          ],
        }),
    ).toThrowError(SdkError);

    // Insufficient balance preserves quote for confirm after recharge
    const prepOneHour = assertPrepared(
      await provider.prepare(
        {
          kind: 'start',
          zoneRef: 'ESRO',
          durationSeconds: 3600,
          vehicle: DEFAULT_ZARAGOZA_VEHICLE,
        },
        ctx,
      ),
    );
    expect(
      await provider.confirm({ prepared: prepOneHour }, makeMutationCtx(1)),
    ).toMatchObject({ kind: 'rejected', code: 'INSUFFICIENT_BALANCE' });

    // Recharge works even when globalThis.TextEncoder is unavailable (pure-TS UTF-8 Base64)
    const originalTextEncoder = globalThis.TextEncoder;
    Object.defineProperty(globalThis, 'TextEncoder', {
      value: undefined,
      configurable: true,
      writable: true,
    });
    let rechargeAction;
    try {
      rechargeAction = externalActionSchema.parse(
        await provider.startRecharge({ minorUnits: 1000, currency: 'EUR' }, makeMutationCtx(2)),
      );
    } finally {
      Object.defineProperty(globalThis, 'TextEncoder', {
        value: originalTextEncoder,
        configurable: true,
        writable: true,
      });
    }

    assertExternalActionSafe(rechargeAction);
    expect(rechargeAction.kind).toBe('form_post');
    expect(rechargeAction.url).toBe(SANDBOX_REDSYS_URL);
    expect(rechargeAction.allowedHost).toBe(SANDBOX_REDSYS_HOST);
    expect(await provider.getBalance(ctx)).toEqual({ minorUnits: 50, currency: 'EUR' });

    if (rechargeAction.kind === 'form_post') {
      const orderRef = rechargeAction.fields['Ds_Order']!;
      expect(provider.completeSimulatedRecharge(orderRef)).toEqual({
        minorUnits: 1050,
        currency: 'EUR',
      });
      expect(() => provider.completeSimulatedRecharge(orderRef)).toThrowError(SdkError);
    }

    // Tampered quote, authorization ref, and selectedStep rejected
    expect(
      await provider.confirm(
        {
          prepared: {
            ...prepOneHour,
            quote: {
              base: { minorUnits: 1, currency: 'EUR' },
              total: { minorUnits: 1, currency: 'EUR' },
            },
          },
        },
        makeMutationCtx(3),
      ),
    ).toMatchObject({ kind: 'rejected', code: 'VALIDATION_ERROR', providerCode: 'OPS_QUOTE_TAMPERED' });

    expect(
      await provider.confirm(
        {
          prepared: {
            ...prepOneHour,
            providerAuthorizationRef: 'auth-forged',
          },
        },
        makeMutationCtx(4),
      ),
    ).toMatchObject({ kind: 'rejected', code: 'VALIDATION_ERROR', providerCode: 'OPS_QUOTE_TAMPERED' });

    expect(
      await provider.confirm(
        {
          prepared: prepOneHour,
          selectedStep: {
            durationSeconds: 3600,
            endAt: prepOneHour.timeSteps![3]!.endAt,
            cost: { minorUnits: 1, currency: 'EUR' },
          },
        },
        makeMutationCtx(5),
      ),
    ).toMatchObject({ kind: 'rejected', code: 'VALIDATION_ERROR' });

    // Original untampered quote still confirms cleanly
    expect((await provider.confirm({ prepared: prepOneHour }, makeMutationCtx(6))).kind).toBe(
      'confirmed',
    );
  });

  it('guards against reentrant IdGenerator, atomic port failures and MAX_SAFE_INTEGER balance overflow', async () => {
    // 1. Reentrant IdGenerator calling confirm inside nextId('sess') cannot double-charge or create 2 tickets
    const clock = new MutableClock('2026-12-06T12:00:00.000Z');
    let seq = 0;
    let reentrantPromise: Promise<unknown> | undefined;
    let reentryTarget: {
      provider: SandboxOpsProvider;
      prepared: PreparedOperation;
    } | null = null;

    const reentrantIdGen: IdGenerator = {
      nextId(prefix = 'id') {
        seq += 1;
        if (prefix === 'sess' && reentryTarget !== null) {
          const target = reentryTarget;
          reentryTarget = null;
          reentrantPromise = target.provider.confirm(
            { prepared: target.prepared },
            makeMutationCtx(99),
          );
        }
        return `${prefix}-${seq}`;
      },
    };

    const reentrantProvider = new SandboxOpsProvider({
      clock,
      idGenerator: reentrantIdGen,
      initialBalanceMinorUnits: 120,
    });
    const prepReentrant = assertPrepared(
      await reentrantProvider.prepare(
        {
          kind: 'start',
          zoneRef: 'ESRO',
          durationSeconds: 3600,
          vehicle: DEFAULT_ZARAGOZA_VEHICLE,
        },
        makeCtx(),
      ),
    );
    reentryTarget = { provider: reentrantProvider, prepared: prepReentrant };
    const mainOutcome = await reentrantProvider.confirm(
      { prepared: prepReentrant },
      makeMutationCtx(1),
    );
    expect(mainOutcome.kind).toBe('confirmed');
    expect(reentrantPromise).toBeDefined();
    await expect(reentrantPromise).resolves.toMatchObject({
      kind: 'rejected',
      code: 'CONFLICT',
      providerCode: 'OPS_REENTRANT_MUTATION',
    });
    expect(await reentrantProvider.getBalance(makeCtx())).toEqual({
      minorUnits: 0,
      currency: 'EUR',
    });
    expect(await reentrantProvider.getActiveSessions(DEFAULT_ZARAGOZA_VEHICLE, makeCtx())).toHaveLength(1);

    // 1b. Reentrant read (getActiveSessions) inside confirmExtend nextId('opref') cannot expire or corrupt session
    let extendReadPromise: Promise<unknown> | undefined;
    let triggerReadOnExtend = false;
    let extSeq = 0;
    const extClock = new MutableClock('2026-12-06T12:00:00.000Z');
    const extBox: { provider?: SandboxOpsProvider } = {};
    const extReentrantIdGen: IdGenerator = {
      nextId(prefix = 'id') {
        extSeq += 1;
        if (prefix === 'opref' && triggerReadOnExtend && extBox.provider !== undefined) {
          triggerReadOnExtend = false;
          extClock.advanceBySeconds(120);
          extendReadPromise = extBox.provider.getActiveSessions(
            DEFAULT_ZARAGOZA_VEHICLE,
            makeCtx(),
          );
        }
        return `${prefix}-${extSeq}`;
      },
    };
    const extProvider = new SandboxOpsProvider({
      clock: extClock,
      idGenerator: extReentrantIdGen,
      initialBalanceMinorUnits: 500,
    });
    extBox.provider = extProvider;
    const prepExtStart = assertPrepared(
      await extProvider.prepare(
        {
          kind: 'start',
          zoneRef: 'ESRO',
          durationSeconds: 900,
          vehicle: DEFAULT_ZARAGOZA_VEHICLE,
        },
        makeCtx(),
      ),
    );
    const extStartOutcome = await extProvider.confirm({ prepared: prepExtStart }, makeMutationCtx(1));
    if (extStartOutcome.kind !== 'confirmed' || !extStartOutcome.session) {
      throw new Error('Expected confirmed session');
    }
    extClock.advanceBySeconds(840); // 12:14:00Z (session still active, 1 min left)
    const prepExtMove = assertPrepared(
      await extProvider.prepare(
        {
          kind: 'extend',
          ticketRef: extStartOutcome.session.providerTicketRef!,
          vehicle: DEFAULT_ZARAGOZA_VEHICLE,
          durationSeconds: 900,
        },
        makeCtx(),
      ),
    );
    triggerReadOnExtend = true;
    const extConfirmOutcome = await extProvider.confirm({ prepared: prepExtMove }, makeMutationCtx(2));
    expect(extendReadPromise).toBeDefined();
    await expect(extendReadPromise).rejects.toMatchObject({
      code: 'CONFLICT',
      providerCode: 'OPS_REENTRANT_MUTATION',
    });
    expect(extConfirmOutcome.kind).toBe('confirmed');
    if (extConfirmOutcome.kind === 'confirmed') {
      expect(extConfirmOutcome.session?.status).toBe('ACTIVE');
    }
    expect(await extProvider.getActiveSessions(DEFAULT_ZARAGOZA_VEHICLE, makeCtx())).toHaveLength(1);

    // 1c. Invalid / year-10000 clock samples throw VALIDATION_ERROR without poisoning maxObservedNowMs
    let customNowMs = Date.parse('2026-12-06T12:00:00.000Z');
    const customClock = {
      nowMs: () => customNowMs,
      nowIso: () => new Date(customNowMs).toISOString(),
    };
    const clockGuardProvider = new SandboxOpsProvider({ clock: customClock });
    customNowMs = 1e20;
    await expect(clockGuardProvider.getBalance(makeCtx())).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    customNowMs = Date.UTC(10000, 0, 1);
    await expect(clockGuardProvider.getBalance(makeCtx())).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    customNowMs = Date.parse('2026-12-06T12:05:00.000Z');
    expect(await clockGuardProvider.getBalance(makeCtx())).toEqual({
      minorUnits: 1500,
      currency: 'EUR',
    });

    // 1d. Duplicate history ID from IdGenerator rejects with OPS_ID_COLLISION cleanly
    let dupHistCount = 0;
    let otherSeq = 0;
    const dupHistProvider = new SandboxOpsProvider({
      clock,
      initialBalanceMinorUnits: 500,
      idGenerator: {
        nextId(prefix = 'id') {
          if (prefix === 'hist') {
            dupHistCount += 1;
            return 'hist-constant';
          }
          otherSeq += 1;
          return `${prefix}-${otherSeq}`;
        },
      },
    });
    const prepDup1 = assertPrepared(
      await dupHistProvider.prepare(
        {
          kind: 'start',
          zoneRef: 'ESRO',
          durationSeconds: 900,
          vehicle: DEFAULT_ZARAGOZA_VEHICLE,
        },
        makeCtx(),
      ),
    );
    expect((await dupHistProvider.confirm({ prepared: prepDup1 }, makeMutationCtx(1))).kind).toBe(
      'confirmed',
    );
    const prepDup2 = assertPrepared(
      await dupHistProvider.prepare(
        {
          kind: 'start',
          zoneRef: 'ESRO',
          durationSeconds: 900,
          vehicle: { plate: '9999 XYZ', country: 'ES' },
        },
        makeCtx(),
      ),
    );
    expect(
      await dupHistProvider.confirm({ prepared: prepDup2 }, makeMutationCtx(2)),
    ).toMatchObject({ kind: 'rejected', code: 'CONFLICT', providerCode: 'OPS_ID_COLLISION' });
    expect(dupHistCount).toBe(2);
    expect(await dupHistProvider.getBalance(makeCtx())).toEqual({ minorUnits: 470, currency: 'EUR' });

    // 2. Failing IdGenerator on 'hist' commits ZERO partial state (balance, sessions, history, quote unconsumed)
    let failHist = true;
    let fSeq = 0;
    const flakyHistIdGen: IdGenerator = {
      nextId(prefix = 'id') {
        if (prefix === 'hist' && failHist) {
          throw new Error('ID generator failure on hist');
        }
        fSeq += 1;
        return `${prefix}-${fSeq}`;
      },
    };
    const atomicProvider = new SandboxOpsProvider({
      clock,
      idGenerator: flakyHistIdGen,
      initialBalanceMinorUnits: 500,
    });
    const prepAtomic = assertPrepared(
      await atomicProvider.prepare(
        {
          kind: 'start',
          zoneRef: 'ESRO',
          durationSeconds: 1800,
          vehicle: DEFAULT_ZARAGOZA_VEHICLE,
        },
        makeCtx(),
      ),
    );
    await expect(
      atomicProvider.confirm({ prepared: prepAtomic }, makeMutationCtx(1)),
    ).rejects.toThrow('ID generator failure on hist');

    expect(await atomicProvider.getBalance(makeCtx())).toEqual({
      minorUnits: 500,
      currency: 'EUR',
    });
    expect(await atomicProvider.getActiveSessions(DEFAULT_ZARAGOZA_VEHICLE, makeCtx())).toEqual([]);
    expect(await atomicProvider.getHistory({}, makeCtx())).toEqual([]);

    // Once ID generator recovers, the SAME quote can still be confirmed cleanly!
    failHist = false;
    expect((await atomicProvider.confirm({ prepared: prepAtomic }, makeMutationCtx(2))).kind).toBe(
      'confirmed',
    );
    expect(await atomicProvider.getBalance(makeCtx())).toEqual({
      minorUnits: 440,
      currency: 'EUR',
    });
    expect(await atomicProvider.getHistory({}, makeCtx())).toHaveLength(1);

    // 3. MAX_SAFE_INTEGER overflow guard on recharge & refund
    const maxBalanceProvider = new SandboxOpsProvider({
      clock,
      initialBalanceMinorUnits: Number.MAX_SAFE_INTEGER,
    });
    const action = await maxBalanceProvider.startRecharge(
      { minorUnits: 1, currency: 'EUR' },
      makeMutationCtx(1),
    );
    if (action.kind !== 'form_post') {
      throw new Error('Expected form_post action');
    }
    const orderRef = action.fields['Ds_Order']!;
    expect(() => maxBalanceProvider.completeSimulatedRecharge(orderRef)).toThrowError(SdkError);
    expect(await maxBalanceProvider.getBalance(makeCtx())).toEqual({
      minorUnits: Number.MAX_SAFE_INTEGER,
      currency: 'EUR',
    });
    expect(maxBalanceProvider.getPendingRecharges()[0]?.completed).toBe(false);

    // Overflow on stop refund when balance was topped up while session active
    const refundOverflowProvider = new SandboxOpsProvider({
      clock,
      initialBalanceMinorUnits: 120,
    });
    const prepOvStart = assertPrepared(
      await refundOverflowProvider.prepare(
        {
          kind: 'start',
          zoneRef: 'ESRO',
          durationSeconds: 3600,
          vehicle: DEFAULT_ZARAGOZA_VEHICLE,
        },
        makeCtx(),
      ),
    );
    const ovStart = await refundOverflowProvider.confirm({ prepared: prepOvStart }, makeMutationCtx(1));
    if (ovStart.kind !== 'confirmed' || !ovStart.session) {
      throw new Error('Expected confirmed session');
    }
    const bigTopUp = await refundOverflowProvider.startRecharge(
      { minorUnits: Number.MAX_SAFE_INTEGER, currency: 'EUR' },
      makeMutationCtx(2),
    );
    if (bigTopUp.kind !== 'form_post') {
      throw new Error('Expected form_post action');
    }
    refundOverflowProvider.completeSimulatedRecharge(bigTopUp.fields['Ds_Order']!);
    const prepOvStop = assertPrepared(
      await refundOverflowProvider.prepare(
        {
          kind: 'stop',
          ticketRef: ovStart.session.providerTicketRef!,
          vehicle: DEFAULT_ZARAGOZA_VEHICLE,
        },
        makeCtx(),
      ),
    );
    expect(
      await refundOverflowProvider.confirm({ prepared: prepOvStop }, makeMutationCtx(3)),
    ).toMatchObject({ kind: 'rejected', code: 'CONFLICT', providerCode: 'OPS_BALANCE_OVERFLOW' });
    expect(await refundOverflowProvider.getActiveSessions(DEFAULT_ZARAGOZA_VEHICLE, makeCtx())).toHaveLength(1);
    expect(await refundOverflowProvider.getBalance(makeCtx())).toEqual({
      minorUnits: Number.MAX_SAFE_INTEGER,
      currency: 'EUR',
    });
  });

  it('supports vehicles sync, independent radiusMinutes/maxResults free spaces and deadline-consistent notices', async () => {
    const clock = new MutableClock('2026-12-06T12:00:00.000Z');
    const provider = new SandboxOpsProvider({
      clock,
      initialBalanceMinorUnits: 500,
    });
    const ctx = makeCtx();

    // Vehicles sync
    const vehiclesToSync: VehicleRef[] = [
      { plate: ' 1234-abc ', country: 'ES' },
      { plate: '1234 ABC', country: 'ES' },
      { plate: '5678 DEF', country: 'ES', environmentalBadge: 'ECO' },
    ];
    await provider.syncProviderVehicles(vehiclesToSync, makeMutationCtx(1));
    const synced = await provider.getProviderVehicles(ctx);
    expect(synced).toHaveLength(2);
    expect(vehicleRefSchema.parse(synced[1])).toEqual({
      plate: '5678 DEF',
      country: 'ES',
      environmentalBadge: 'ECO',
    });

    // Free spaces: radiusMinutes tested independently of maxResults
    const within5Min = await provider.getFreeSpaces(
      { coordinates: [-0.8809, 41.6516], radiusMinutes: 5 },
      ctx,
    );
    expect(within5Min.map((s) => s.spaceId)).toEqual(['SPC-ESRO-01', 'SPC-ESRO-02']);

    const limitedOnly = await provider.getFreeSpaces(
      { coordinates: [-0.8809, 41.6516], maxResults: 3 },
      ctx,
    );
    expect(limitedOnly).toHaveLength(3);
    for (const space of limitedOnly) {
      expect(freeSpaceSchema.parse(space)).toEqual(space);
    }

    // Notice deadline consistency across listNotices, prepare, and confirm
    const noticesAtStart = await provider.listNotices(DEFAULT_ZARAGOZA_VEHICLE, ctx);
    expect(noticesAtStart).toHaveLength(2);
    expect(noticesAtStart[0]?.cancellable).toBe(true);
    for (const notice of noticesAtStart) {
      expect(parkingNoticeSchema.parse(notice)).toEqual(notice);
    }

    // Cancel non-cancellable rejected
    expect(
      await provider.prepare(
        {
          kind: 'cancel-notice',
          noticeRef: 'DEN-ZGZ-DEMO-002',
          vehicle: DEFAULT_ZARAGOZA_VEHICLE,
        },
        ctx,
      ),
    ).toMatchObject({ kind: 'rejected', code: 'CONFLICT' });

    // Test exact deadline behavior on isolated provider (deadline = 12:00 + 2h = 14:00)
    const deadlineClock = new MutableClock('2026-12-06T12:00:00.000Z');
    const deadlineProvider = new SandboxOpsProvider({
      clock: deadlineClock,
      initialBalanceMinorUnits: 500,
    });
    deadlineClock.advanceBySeconds(7140); // 13:59:00Z (60s before deadline)
    const prepBeforeDeadline = assertPrepared(
      await deadlineProvider.prepare(
        {
          kind: 'cancel-notice',
          noticeRef: 'DEN-ZGZ-DEMO-001',
          vehicle: DEFAULT_ZARAGOZA_VEHICLE,
        },
        ctx,
      ),
    );
    deadlineClock.advanceBySeconds(60); // exact deadline 14:00:00Z
    expect(
      await deadlineProvider.confirm({ prepared: prepBeforeDeadline }, makeMutationCtx(1)),
    ).toMatchObject({ kind: 'rejected', code: 'QUOTE_EXPIRED' });
    const noticesAtDeadline = await deadlineProvider.listNotices(DEFAULT_ZARAGOZA_VEHICLE, ctx);
    expect(noticesAtDeadline[0]?.cancellable).toBe(false);
    expect(
      await deadlineProvider.prepare(
        {
          kind: 'cancel-notice',
          noticeRef: 'DEN-ZGZ-DEMO-001',
          vehicle: DEFAULT_ZARAGOZA_VEHICLE,
        },
        ctx,
      ),
    ).toMatchObject({ kind: 'rejected', code: 'CONFLICT', providerCode: 'OPS_NOTICE_DEADLINE_EXPIRED' });

    // Valid cancel-notice on original provider
    const prepCancel = assertPrepared(
      await provider.prepare(
        {
          kind: 'cancel-notice',
          noticeRef: 'DEN-ZGZ-DEMO-001',
          vehicle: DEFAULT_ZARAGOZA_VEHICLE,
        },
        ctx,
      ),
    );
    const cancelOutcome = await provider.confirm({ prepared: prepCancel }, makeMutationCtx(2));
    expect(cancelOutcome.kind).toBe('confirmed');
    expect(moneySchema.parse(await provider.getBalance(ctx))).toEqual({
      minorUnits: 200,
      currency: 'EUR',
    });
    expect(
      (await provider.listNotices(DEFAULT_ZARAGOZA_VEHICLE, ctx)).map((n) => n.noticeRef),
    ).toEqual(['DEN-ZGZ-DEMO-002']);
  });

  it('simulates timeout-after-execute (with history/lookup reconciliation), price-changed across outstanding quotes, offline and reject-next', async () => {
    const clock = new MutableClock('2026-12-06T12:00:00.000Z');
    const provider = new SandboxOpsProvider({
      clock,
      idGenerator: new SequentialIdGenerator('ops'),
      initialBalanceMinorUnits: 1000,
    });
    const ctx = makeCtx();

    // 1. timeout-before-execute leaves balance & sessions untouched
    const prep1 = assertPrepared(
      await provider.prepare(
        {
          kind: 'start',
          zoneRef: 'ESRO',
          durationSeconds: 1800,
          vehicle: DEFAULT_ZARAGOZA_VEHICLE,
        },
        ctx,
      ),
    );
    provider.injectFault({ kind: 'timeout-before-execute', target: 'confirm' });
    await expect(
      provider.confirm({ prepared: prep1 }, makeMutationCtx(1)),
    ).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN', retryable: false });
    expect(await provider.getBalance(ctx)).toEqual({ minorUnits: 1000, currency: 'EUR' });

    // 2. timeout-after-execute commits session & history AND throws OUTCOME_UNKNOWN
    provider.injectFault({ kind: 'timeout-after-execute', target: 'confirm', intentKind: 'start' });
    await expect(
      provider.confirm({ prepared: prep1 }, makeMutationCtx(2)),
    ).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN', retryable: false });

    expect(await provider.getBalance(ctx)).toEqual({ minorUnits: 940, currency: 'EUR' });
    const recoveredSessions = await provider.getActiveSessions(DEFAULT_ZARAGOZA_VEHICLE, ctx);
    expect(recoveredSessions).toHaveLength(1);
    const startRefFromSession = recoveredSessions[0]!.providerOperationRef!;
    const ticketRef = recoveredSessions[0]!.providerTicketRef!;

    const historyAfterTimeout = await provider.getHistory({ vehicle: DEFAULT_ZARAGOZA_VEHICLE }, ctx);
    expect(historyAfterTimeout).toHaveLength(1);
    expect(historyAfterTimeout[0]).toMatchObject({
      operationType: 'start',
      amount: { minorUnits: 60, currency: 'EUR' },
      providerRef: startRefFromSession,
      status: 'ACTIVE',
    });

    const lookupAfterTimeout = await provider.lookupOperation(
      {
        operationId: prep1.operationId,
        providerRef: startRefFromSession,
        vehicle: DEFAULT_ZARAGOZA_VEHICLE,
      },
      ctx,
    );
    expect(lookupAfterTimeout.kind).toBe('confirmed');

    // 3. price-changed invalidates ALL outstanding quotes across vehicles
    const prepExt1 = assertPrepared(
      await provider.prepare(
        { kind: 'extend', ticketRef, vehicle: DEFAULT_ZARAGOZA_VEHICLE, durationSeconds: 900 },
        ctx,
      ),
    );
    const prepStart2 = assertPrepared(
      await provider.prepare(
        {
          kind: 'start',
          zoneRef: 'ESNA',
          durationSeconds: 900,
          vehicle: { plate: '5678 DEF', country: 'ES' },
        },
        ctx,
      ),
    );
    provider.injectFault({ kind: 'price-changed', target: 'confirm' });
    expect(
      await provider.confirm({ prepared: prepExt1 }, makeMutationCtx(3)),
    ).toMatchObject({ kind: 'rejected', code: 'QUOTE_EXPIRED' });
    expect(
      await provider.confirm({ prepared: prepStart2 }, makeMutationCtx(4)),
    ).toMatchObject({ kind: 'rejected', code: 'QUOTE_EXPIRED' });

    // 4. offline & reject-next & timeout-after-execute on stop
    provider.injectFault({ kind: 'offline', target: 'getFreeSpaces' });
    await expect(
      provider.getFreeSpaces({ coordinates: [-0.8809, 41.6516] }, ctx),
    ).rejects.toMatchObject({ code: 'OFFLINE', retryable: true });

    provider.injectFault({
      kind: 'reject-next',
      target: 'prepare',
      intentKind: 'stop',
      errorCode: 'RATE_LIMITED',
      providerCode: 'OPS_429',
    });
    expect(
      await provider.prepare({ kind: 'stop', ticketRef, vehicle: DEFAULT_ZARAGOZA_VEHICLE }, ctx),
    ).toMatchObject({ kind: 'rejected', code: 'RATE_LIMITED', providerCode: 'OPS_429' });

    clock.advanceBySeconds(900); // 15m -> 30c consumed, 30c refund
    const prepStop = assertPrepared(
      await provider.prepare({ kind: 'stop', ticketRef, vehicle: DEFAULT_ZARAGOZA_VEHICLE }, ctx),
    );
    provider.injectFault({ kind: 'timeout-after-execute', target: 'confirm', intentKind: 'stop' });
    await expect(
      provider.confirm({ prepared: prepStop }, makeMutationCtx(5)),
    ).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' });

    expect(await provider.getActiveSessions(DEFAULT_ZARAGOZA_VEHICLE, ctx)).toEqual([]);
    expect(await provider.getBalance(ctx)).toEqual({ minorUnits: 970, currency: 'EUR' });
    const historyAfterStop = await provider.getHistory({ vehicle: DEFAULT_ZARAGOZA_VEHICLE }, ctx);
    expect(historyAfterStop[0]).toMatchObject({
      operationType: 'stop',
      amount: { minorUnits: 30, currency: 'EUR' },
      paymentStatus: 'REFUNDED',
      status: 'ENDED',
    });

    const counts = provider.getCallCounts();
    expect(counts.prepare).toBeGreaterThanOrEqual(5);
    expect(counts.confirm).toBeGreaterThanOrEqual(5);

    // Invalid fault rules (including empty message/providerCode) rejected
    expect(() =>
      provider.injectFault({ kind: 'reject-next', target: 'prepare', message: '' }),
    ).toThrowError(SdkError);
    expect(() =>
      provider.injectFault({ kind: 'reject-next', target: 'prepare', providerCode: '  ' }),
    ).toThrowError(SdkError);
    expect(() =>
      provider.injectFault({ kind: 'timeout-after-execute', target: 'prepare' }),
    ).toThrowError(SdkError);
    expect(() =>
      provider.injectFault({ kind: 'price-changed', target: 'prepare' }),
    ).toThrowError(SdkError);
    expect(() =>
      provider.injectFault({ kind: 'price-changed', target: 'confirm', errorCode: 'CONFLICT' }),
    ).toThrowError(SdkError);
    expect(() =>
      provider.injectFault({ kind: 'offline', target: 'getBalance', intentKind: 'start' }),
    ).toThrowError(SdkError);
  });

  it('exports, notifies, and rehydrates full SandboxOpsProvider state safely across restarts', async () => {
    const clock = new MutableClock('2026-12-06T10:00:00.000Z');
    const snapshots: SandboxOpsStateSnapshot[] = [];
    const provider1 = new SandboxOpsProvider({
      clock,
      initialBalanceMinorUnits: 2000,
      onStateChange: (snapshot) => {
        snapshots.push(snapshot);
      },
    });

    const ctx: Context = {
      cityId: ZARAGOZA_CITY_ID,
      providerId: SANDBOX_OPS_PROVIDER_ID,
      correlationId: 'corr-snap-1',
    };

    const prepStart = assertPrepared(
      await provider1.prepare(
        {
          kind: 'start',
          zoneRef: 'ESRO',
          durationSeconds: 3600,
          vehicle: DEFAULT_ZARAGOZA_VEHICLE,
        },
        ctx,
      ),
    );
    const startOutcome = await provider1.confirm(
      { prepared: prepStart },
      {
        ...ctx,
        operationId: prepStart.operationId,
        idempotencyKey: 'idem-snap-1',
      },
    );
    expect(startOutcome.kind).toBe('confirmed');
    if (startOutcome.kind !== 'confirmed' || !startOutcome.session) {
      throw new Error('Expected confirmed start outcome');
    }

    await provider1.syncProviderVehicles(
      [DEFAULT_ZARAGOZA_VEHICLE, { plate: '9999 ZZZ', country: 'ES' }],
      {
        ...ctx,
        operationId: 'sync-1',
        idempotencyKey: 'idem-sync-1',
      },
    );

    const action = await provider1.startRecharge(
      { minorUnits: 500, currency: 'EUR' },
      {
        ...ctx,
        operationId: 'rech-1',
        idempotencyKey: 'idem-rech-1',
      },
    );
    if (action.kind !== 'form_post') {
      throw new Error('Expected form_post action');
    }
    expect(snapshots.length).toBeGreaterThanOrEqual(3);

    // Hydrate a fresh instance from the serialized JSON snapshot
    const serialized = JSON.parse(
      JSON.stringify(provider1.exportState()),
    ) as SandboxOpsStateSnapshot;
    const provider2 = new SandboxOpsProvider({
      clock,
      initialState: serialized,
    });

    expect(await provider2.getBalance(ctx)).toEqual({ minorUnits: 1880, currency: 'EUR' });
    expect(await provider2.getProviderVehicles(ctx)).toHaveLength(2);
    const active = await provider2.getActiveSessions(DEFAULT_ZARAGOZA_VEHICLE, ctx);
    expect(active).toHaveLength(1);
    expect(active[0]?.id).toBe(startOutcome.session.id);

    const receipt = await provider2.getReceipt(
      { providerTicketRef: startOutcome.session.providerTicketRef! },
      ctx,
    );
    expect(receipt.total).toEqual({ minorUnits: 120, currency: 'EUR' });

    const lookup = await provider2.lookupOperation(
      { operationId: prepStart.operationId, providerRef: startOutcome.providerRef },
      ctx,
    );
    expect(lookup.kind).toBe('confirmed');

    // Completing pending recharge works seamlessly after rehydration
    const newBal = provider2.completeSimulatedRecharge(action.fields['Ds_Order']!);
    expect(newBal).toEqual({ minorUnits: 2380, currency: 'EUR' });

    // Advancing clock past endAt in rehydrated provider expires the active ticket and emits snapshot
    const snapshots2: SandboxOpsStateSnapshot[] = [];
    const provider3 = new SandboxOpsProvider({
      clock,
      initialState: JSON.parse(JSON.stringify(provider2.exportState())) as SandboxOpsStateSnapshot,
      onStateChange: (snap) => snapshots2.push(snap),
    });
    clock.advanceBySeconds(3601);
    expect(await provider3.getActiveSessions(DEFAULT_ZARAGOZA_VEHICLE, ctx)).toEqual([]);
    expect(snapshots2).toHaveLength(1);
    expect(snapshots2[0]?.sessions[0]?.session.status).toBe('EXPIRED');

    // Invalid snapshot is rejected deterministically
    expect(
      () =>
        new SandboxOpsProvider({
          initialState: {
            ...serialized,
            version: 2 as unknown as 1,
          },
        }),
    ).toThrowError(SdkError);
  });
});
