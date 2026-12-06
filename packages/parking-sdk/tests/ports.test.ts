import { describe, expect, it } from 'vitest';
import {
  FetchHttpTransport,
  InMemoryOperationStore,
  InMemorySecureTokenStore,
  MutableClock,
  NoopLogger,
  RandomIdGenerator,
  SdkError,
  SequentialIdGenerator,
  SystemClock,
  assertExternalActionSafe,
  assertUrlAllowedByPolicy,
  redactSensitiveFields,
  type OperationRecord,
} from '../src/index';
import { zaragozaActiveSession, zaragozaRedsysAction, zaragozaVehicle } from './fixtures';

describe('@aparcao/parking-sdk ports', () => {
  it('supports SystemClock, MutableClock and ID generators', () => {
    const sys = new SystemClock();
    expect(sys.nowMs()).toBeGreaterThan(0);
    expect(() => Date.parse(sys.nowIso())).not.toThrow();

    const clock = new MutableClock('2026-12-06T12:00:00.000Z');
    expect(clock.nowIso()).toBe('2026-12-06T12:00:00.000Z');
    clock.advanceBySeconds(90);
    expect(clock.nowIso()).toBe('2026-12-06T12:01:30.000Z');
    clock.setNow('2026-12-06T14:00:00.000Z');
    expect(clock.nowMs()).toBe(Date.parse('2026-12-06T14:00:00.000Z'));

    const seq = new SequentialIdGenerator('op');
    expect(seq.nextId()).toBe('op-1');
    expect(seq.nextId('sess')).toBe('sess-2');

    const rnd = new RandomIdGenerator();
    expect(rnd.nextId('req')).toMatch(/^req-/);
  });

  it('enforces origin+port, blocks credentials/redirects and separates pre-abort, timeout and offline errors', async () => {
    const strictPolicy = { allowedOrigins: ['https://api.aparcao.es'] };
    expect(
      assertUrlAllowedByPolicy('https://api.aparcao.es/v1/config', strictPolicy).origin,
    ).toBe('https://api.aparcao.es');

    // Protocolo, puerto, host o credenciales no permitidos
    expect(() =>
      assertUrlAllowedByPolicy('http://api.aparcao.es/v1/config', strictPolicy),
    ).toThrowError(SdkError);
    expect(() =>
      assertUrlAllowedByPolicy('https://api.aparcao.es:8443/v1/config', strictPolicy),
    ).toThrowError(SdkError);
    expect(() =>
      assertUrlAllowedByPolicy('https://evil.example.com/steal', strictPolicy),
    ).toThrowError(SdkError);
    expect(() =>
      assertUrlAllowedByPolicy('https://user:secret@api.aparcao.es/v1/config', strictPolicy),
    ).toThrowError(SdkError);

    const devPolicy = {
      allowedOrigins: ['http://81.47.179.119:5499'],
      allowCleartextHttp: true,
    };
    expect(
      assertUrlAllowedByPolicy(
        'http://81.47.179.119:5499/OPSUserWebServicesGeosLab/WSUserManagement.asmx',
        devPolicy,
      ).port,
    ).toBe('5499');
    // Otro puerto distinto en el mismo host HTTP queda bloqueado
    expect(() =>
      assertUrlAllowedByPolicy('http://81.47.179.119:8080/other', devPolicy),
    ).toThrowError(SdkError);

    // Verifica redirect: 'error' y cabeceras en petición válida
    const transport = new FetchHttpTransport(strictPolicy, async (input, init) => {
      expect(input).toBe('https://api.aparcao.es/v1/cities');
      expect(init?.method).toBe('GET');
      expect(init?.redirect).toBe('error');
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const response = await transport.send({
      method: 'GET',
      url: 'https://api.aparcao.es/v1/cities',
    });
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('application/json');
    expect(response.bodyText).toBe('{"ok":true}');

    // Señal abortada antes de enviar -> VALIDATION_ERROR no reintentable
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      transport.send({
        method: 'POST',
        url: 'https://api.aparcao.es/v1/sessions',
        signal: preAborted.signal,
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', retryable: false });

    // Timeout durante la lectura del body -> OUTCOME_UNKNOWN, no reintentable en POST
    const bodyHangTransport = new FetchHttpTransport(strictPolicy, async () => {
      return {
        status: 200,
        headers: new Headers(),
        text: () => new Promise<string>(() => undefined),
      } as unknown as Response;
    });
    await expect(
      bodyHangTransport.send({
        method: 'POST',
        url: 'https://api.aparcao.es/v1/sessions?secret=123',
        timeoutMs: 15,
      }),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof SdkError &&
        err.code === 'OUTCOME_UNKNOWN' &&
        err.retryable === false &&
        !err.message.includes('secret=123')
      );
    });

    // Fallo de red en POST -> OFFLINE no reintentable y sin query params en el mensaje
    const offlineTransport = new FetchHttpTransport(strictPolicy, async () => {
      throw new TypeError('network down');
    });
    await expect(
      offlineTransport.send({
        method: 'POST',
        url: 'https://api.aparcao.es/v1/sessions?token=abc',
      }),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof SdkError &&
        err.code === 'OFFLINE' &&
        err.retryable === false &&
        !err.message.includes('token=abc')
      );
    });
  });

  it('isolates tokens by account/provider and clears scope in InMemorySecureTokenStore', async () => {
    const store = new InMemorySecureTokenStore();
    const guestZgz = { accountId: 'guest', providerId: 'zaragoza-ops' };
    const userZgz = { accountId: 'usr-1', providerId: 'zaragoza-ops' };
    const userMad = { accountId: 'usr-1', providerId: 'madrid-cim' };

    await store.set(guestZgz, 'mui', '111');
    await store.set(userZgz, 'mui', '222');
    await store.set(userMad, 'access_token', 'tok-mad');

    expect(await store.get(guestZgz, 'mui')).toBe('111');
    expect(await store.get(userZgz, 'mui')).toBe('222');
    expect(await store.get(userMad, 'access_token')).toBe('tok-mad');

    await store.clearScope(userZgz);
    expect(await store.get(userZgz, 'mui')).toBeNull();
    expect(await store.get(guestZgz, 'mui')).toBe('111');
    expect(await store.get(userMad, 'access_token')).toBe('tok-mad');
  });

  it('enforces environment isolation, immutable identity and transition safety in InMemoryOperationStore', async () => {
    const store = new InMemoryOperationStore();
    const baseOp: OperationRecord = {
      id: 'op-1',
      idempotencyKey: 'idem-1',
      intentHash: 'hash-a',
      intent: {
        kind: 'start',
        zoneRef: 'ESRO',
        vehicle: zaragozaVehicle,
        durationSeconds: 3600,
      },
      cityId: 'zaragoza',
      providerId: 'sandbox',
      environment: 'demo',
      status: 'ACTION_REQUIRED',
      paymentStatus: 'PENDING',
      correlationId: 'corr-1',
      createdAt: '2026-12-06T12:00:00+01:00',
      updatedAt: '2026-12-06T12:00:00+01:00',
    };

    await store.saveOperation(baseOp);
    expect(await store.getOperationByIdempotencyKey('demo', 'sandbox', 'idem-1')).toEqual(
      baseOp,
    );
    expect(
      await store.getOperationByIdempotencyKey('dev-real', 'sandbox', 'idem-1'),
    ).toBeNull();
    expect(await store.listPendingOperations('demo')).toHaveLength(1);

    // Misma clave en otro entorno permitida independientemente
    await store.saveOperation({
      ...baseOp,
      id: 'op-dev-1',
      environment: 'dev-real',
      updatedAt: '2026-12-06T11:30:00Z',
    });
    expect(await store.listPendingOperations()).toHaveLength(2);

    // Instantánea obsoleta rechazada
    await expect(
      store.saveOperation({
        ...baseOp,
        status: 'ACTIVE',
        updatedAt: '2026-12-06T11:59:00+01:00',
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    // Cambio de identidad inmutable rechazado
    await expect(
      store.saveOperation({
        ...baseOp,
        intentHash: 'hash-tampered',
        updatedAt: '2026-12-06T12:01:00+01:00',
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    // Transición a terminal y bloqueo de regresión a pendiente
    await store.saveOperation({
      ...baseOp,
      status: 'ENDED',
      paymentStatus: 'BALANCE_DEDUCTED',
      updatedAt: '2026-12-06T12:10:00+01:00',
    });
    expect(await store.listPendingOperations('demo')).toHaveLength(0);
    await expect(
      store.saveOperation({
        ...baseOp,
        status: 'CONFIRM_PENDING',
        updatedAt: '2026-12-06T12:11:00+01:00',
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    await store.saveSession(zaragozaActiveSession);
    expect(await store.listSessions({ activeOnly: true })).toHaveLength(1);
    await expect(
      store.saveSession({
        ...zaragozaActiveSession,
        lastSyncedAt: '2026-12-06T11:00:00+01:00',
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('validates external actions and safely redacts cycles, getters, Redsys, cookies and __proto__', () => {
    expect(assertExternalActionSafe(zaragozaRedsysAction).hostname).toBe('sis.redsys.es');
    expect(() =>
      assertExternalActionSafe({
        kind: 'redirect',
        url: 'https://user:pass@sis.redsys.es/pay',
        allowedHost: 'sis.redsys.es',
        purpose: 'recharge',
      }),
    ).toThrowError(SdkError);

    const logger = new NoopLogger();
    logger.log('info', 'smoke');

    let getterCalled = false;
    const objWithGetter: Record<string, unknown> = {
      safe: 'ok',
    };
    Object.defineProperty(objWithGetter, 'dynamicProp', {
      enumerable: true,
      get() {
        getterCalled = true;
        return 'should-not-run';
      },
    });
    Object.defineProperty(objWithGetter, 'password', {
      enumerable: true,
      get() {
        getterCalled = true;
        return 'secret-pass';
      },
    });

    const circular: Record<string, unknown> = { cityId: 'zaragoza' };
    circular['self'] = circular;

    const protoPayload = JSON.parse('{"__proto__":{"polluted":true},"Cookie":"sid=123"}') as Record<
      string,
      unknown
    >;

    const redacted = redactSensitiveFields({
      cityId: 'zaragoza',
      mui: '12345',
      authHash: 'secret-ah',
      plateNumber: '1234ABC',
      cardNumber: '4111',
      Ds_MerchantParameters: 'base64-payload',
      Ds_Signature: 'sig',
      createdAt: new Date('2026-12-06T12:00:00Z'),
      err: new Error('Failed at https://api.aparcao.es/v1/op?token=leak'),
      circular,
      objWithGetter,
      protoPayload,
    });

    expect(getterCalled).toBe(false);
    expect(Object.getPrototypeOf(redacted)).toBeNull();
    expect(redacted['cityId']).toBe('zaragoza');
    expect(redacted['mui']).toBe('[REDACTED]');
    expect(redacted['authHash']).toBe('[REDACTED]');
    expect(redacted['plateNumber']).toBe('[REDACTED]');
    expect(redacted['cardNumber']).toBe('[REDACTED]');
    expect(redacted['Ds_MerchantParameters']).toBe('[REDACTED]');
    expect(redacted['Ds_Signature']).toBe('[REDACTED]');
    expect(redacted['createdAt']).toBe('2026-12-06T12:00:00.000Z');
    expect(redacted['err']).toEqual({
      name: 'Error',
      message: 'Failed at https://api.aparcao.es/v1/op',
    });
    expect((redacted['circular'] as Record<string, unknown>)['self']).toBe('[Circular]');
    expect((redacted['objWithGetter'] as Record<string, unknown>)['dynamicProp']).toBe('[Getter]');
    expect((redacted['objWithGetter'] as Record<string, unknown>)['password']).toBe('[REDACTED]');
    expect((redacted['protoPayload'] as Record<string, unknown>)['Cookie']).toBe('[REDACTED]');
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });
});
