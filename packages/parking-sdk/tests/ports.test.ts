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

  it('enforces HttpPolicy in assertUrlAllowedByPolicy and FetchHttpTransport', async () => {
    const strictPolicy = { allowedHosts: ['api.aparcao.es'] };
    expect(assertUrlAllowedByPolicy('https://api.aparcao.es/v1/config', strictPolicy).hostname).toBe(
      'api.aparcao.es',
    );
    expect(() =>
      assertUrlAllowedByPolicy('http://api.aparcao.es/v1/config', strictPolicy),
    ).toThrowError(SdkError);
    expect(() =>
      assertUrlAllowedByPolicy('https://evil.example.com/steal', strictPolicy),
    ).toThrowError(SdkError);

    const devPolicy = {
      allowedHosts: ['81.47.179.119'],
      allowCleartextHttp: true,
    };
    expect(
      assertUrlAllowedByPolicy(
        'http://81.47.179.119:5499/OPSUserWebServicesGeosLab/WSUserManagement.asmx',
        devPolicy,
      ).port,
    ).toBe('5499');

    const transport = new FetchHttpTransport(strictPolicy, async (input, init) => {
      expect(input).toBe('https://api.aparcao.es/v1/cities');
      expect(init?.method).toBe('GET');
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

    const offlineTransport = new FetchHttpTransport(strictPolicy, async () => {
      throw new TypeError('network down');
    });
    await expect(
      offlineTransport.send({ method: 'GET', url: 'https://api.aparcao.es/v1/cities' }),
    ).rejects.toMatchObject({ code: 'OFFLINE', retryable: true });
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

  it('persists operations, enforces idempotency conflicts and filters sessions in InMemoryOperationStore', async () => {
    const store = new InMemoryOperationStore();
    const pendingOp: OperationRecord = {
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
      status: 'CONFIRM_PENDING',
      paymentStatus: 'PENDING',
      correlationId: 'corr-1',
      createdAt: '2026-12-06T12:00:00Z',
      updatedAt: '2026-12-06T12:00:00Z',
    };

    await store.saveOperation(pendingOp);
    expect(await store.getOperation('op-1')).toEqual(pendingOp);
    expect(await store.getOperationByIdempotencyKey('sandbox', 'idem-1')).toEqual(pendingOp);
    expect(await store.listPendingOperations('demo')).toHaveLength(1);
    expect(await store.listPendingOperations('dev-real')).toHaveLength(0);

    // Reintento idéntico permitido
    await store.saveOperation({
      ...pendingOp,
      status: 'ACTIVE',
      paymentStatus: 'BALANCE_DEDUCTED',
      updatedAt: '2026-12-06T12:00:05Z',
    });
    expect(await store.listPendingOperations('demo')).toHaveLength(0);

    // Misma clave de idempotencia con distinto intentHash -> CONFLICT
    await expect(
      store.saveOperation({
        ...pendingOp,
        id: 'op-2',
        intentHash: 'hash-b',
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    await store.saveSession(zaragozaActiveSession);
    await store.saveSession({
      ...zaragozaActiveSession,
      id: 'sess-demo-ended',
      providerId: 'sandbox',
      environment: 'demo',
      status: 'ENDED',
      lastSyncedAt: '2026-12-06T12:01:00Z',
    });

    expect(await store.getSession(zaragozaActiveSession.id)).toEqual(zaragozaActiveSession);
    expect(await store.listSessions({ activeOnly: true })).toHaveLength(1);
    expect(await store.listSessions({ environment: 'demo' })).toHaveLength(1);
  });

  it('validates external actions and redacts sensitive log fields', () => {
    expect(assertExternalActionSafe(zaragozaRedsysAction).hostname).toBe('sis.redsys.es');
    expect(() =>
      assertExternalActionSafe({
        kind: 'redirect',
        url: 'http://sis.redsys.es/pay',
        allowedHost: 'sis.redsys.es',
        purpose: 'recharge',
      }),
    ).toThrowError(SdkError);
    expect(() =>
      assertExternalActionSafe({
        kind: 'redirect',
        url: 'https://phishing.example.com/pay',
        allowedHost: 'sis.redsys.es',
        purpose: 'recharge',
      }),
    ).toThrowError(SdkError);

    const logger = new NoopLogger();
    logger.log('info', 'smoke');

    const redacted = redactSensitiveFields({
      cityId: 'zaragoza',
      mui: '12345',
      authHash: 'secret-ah',
      vehicle: { plate: '1234ABC', country: 'ES' },
      nested: [{ password: 'pw', lat: 41.65, lon: -0.88, ok: true }],
    });

    expect(redacted).toEqual({
      cityId: 'zaragoza',
      mui: '[REDACTED]',
      authHash: '[REDACTED]',
      vehicle: { plate: '[REDACTED]', country: 'ES' },
      nested: [{ password: '[REDACTED]', lat: '[REDACTED]', lon: '[REDACTED]', ok: true }],
    });
  });
});
