import { describe, expect, it } from 'vitest';
import {
  ProviderRegistry,
  ProviderResolver,
  SdkError,
  assertProviderCapabilities,
  compareSemver,
  validateProviderCapabilities,
  type IntegrationMode,
  type ParkingMapProvider,
  type ParkingProvider,
  type ProviderBinding,
  type ProviderDescriptor,
} from '../src/index';
import { zaragozaActiveSession } from './fixtures';

function createStubProvider(
  id: string,
  mode: IntegrationMode,
  withBalance = true,
  descriptorOverrides: Partial<ProviderDescriptor> = {},
): ParkingProvider {
  const descriptor: ProviderDescriptor = {
    providerId: id,
    adapterVersion: '0.1.0',
    mode,
    authMethod: 'none',
    flows: ['prepaid'],
    capabilities: {
      START: 'proposed',
      BALANCE: 'proposed',
    },
    supportsNativeIdempotency: true,
    ...descriptorOverrides,
  };

  const provider: ParkingProvider = {
    id,
    mode,
    adapterVersion: '0.1.0',
    describe: async () => descriptor,
    prepare: async () => ({ kind: 'rejected', code: 'OFFLINE', message: 'stub' }),
    confirm: async () => ({ kind: 'rejected', code: 'OFFLINE', message: 'stub' }),
  };

  if (withBalance) {
    provider.getBalance = async () => ({ minorUnits: 500, currency: 'EUR' });
  }

  return provider;
}

function makeBinding(overrides: Partial<ProviderBinding> = {}): ProviderBinding {
  return {
    id: 'bind-zgz-demo',
    cityId: 'zaragoza',
    providerId: 'sandbox',
    mode: 'sandbox',
    environment: 'demo',
    enabled: true,
    newSessionsEnabled: true,
    extensionsEnabled: true,
    queriesEnabled: true,
    minimumSdkVersion: '0.1.0',
    validFrom: '2026-12-01T00:00:00Z',
    validUntil: '2026-12-31T23:59:59Z',
    ...overrides,
  };
}

describe('@aparcao/parking-sdk registry & resolver', () => {
  it('registers unique providers, validates mode/environment compatibility and verifies descriptors', async () => {
    const registry = new ProviderRegistry();
    const sandbox = createStubProvider('sandbox', 'sandbox', true);
    const mapStub: ParkingMapProvider = {
      id: 'catalog-api',
      getZones: async () => [],
    };

    registry.registerParkingProvider(sandbox);
    registry.registerMapProvider(mapStub);

    expect(registry.getParkingProvider('sandbox')).toBe(sandbox);
    expect(registry.isEnvironmentAllowed('sandbox', 'demo')).toBe(true);
    expect(registry.isEnvironmentAllowed('sandbox', 'prod-real')).toBe(false);
    expect(registry.getMapProvider('catalog-api')).toBe(mapStub);

    expect(() => registry.registerParkingProvider(sandbox)).toThrowError(SdkError);
    expect(() => registry.registerMapProvider(mapStub)).toThrowError(SdkError);

    // No permitir registrar sandbox para prod-real ni direct para demo
    expect(() =>
      registry.registerParkingProvider(createStubProvider('bad-sandbox', 'sandbox'), {
        allowedEnvironments: ['prod-real'],
      }),
    ).toThrowError(SdkError);
    expect(() =>
      registry.registerParkingProvider(createStubProvider('bad-direct', 'direct'), {
        allowedEnvironments: ['demo'],
      }),
    ).toThrowError(SdkError);

    // Descriptor válido pasa verificación normal
    const verified = await registry.verifyProviderDescriptor('sandbox', {
      cityId: 'zaragoza',
      providerId: 'sandbox',
      correlationId: 'c1',
    });
    expect(verified.providerId).toBe('sandbox');

    // Descriptor con método faltante o mismatch de metadatos rechazado en verifyProviderDescriptor
    const incomplete = createStubProvider('broken', 'sandbox', false);
    registry.registerParkingProvider(incomplete);
    expect(
      validateProviderCapabilities(incomplete, await incomplete.describe({
        cityId: 'zaragoza',
        providerId: 'broken',
        correlationId: 'c1',
      })),
    ).toEqual(['BALANCE']);
    await expect(
      registry.verifyProviderDescriptor('broken', {
        cityId: 'zaragoza',
        providerId: 'broken',
        correlationId: 'c2',
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    const mismatched = createStubProvider('mismatch', 'sandbox', true, {
      adapterVersion: '9.9.9',
    });
    registry.registerParkingProvider(mismatched);
    await expect(
      registry.verifyProviderDescriptor('mismatch', {
        cityId: 'zaragoza',
        providerId: 'mismatch',
        correlationId: 'c3',
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    expect(() =>
      assertProviderCapabilities(
        incomplete,
        {
          providerId: 'broken',
          adapterVersion: '0.1.0',
          mode: 'sandbox',
          authMethod: 'none',
          flows: ['prepaid'],
          capabilities: { BALANCE: 'proposed' },
          supportsNativeIdempotency: true,
        },
      ),
    ).toThrowError(SdkError);
  });

  it('enforces environment coherence, prerelease SemVer, expired queries, specificity and existing session lookup', () => {
    const registry = new ProviderRegistry();
    const sandbox = createStubProvider('sandbox', 'sandbox');
    const opsDev = createStubProvider('zaragoza-ops', 'direct');
    const altDirect = createStubProvider('zaragoza-alt', 'direct');
    registry.registerParkingProvider(sandbox);
    registry.registerParkingProvider(opsDev, { allowedEnvironments: ['dev-real'] });
    registry.registerParkingProvider(altDirect, { allowedEnvironments: ['dev-real'] });

    const resolver = new ProviderResolver(registry);
    const nowIso = '2026-12-06T12:00:00Z';

    // Fechas o SemVer inválidas se rechazan explícitamente
    expect(() =>
      resolver.resolve({
        cityId: 'zaragoza',
        environment: 'demo',
        operation: 'new_session',
        bindings: [makeBinding()],
        sdkVersion: '0.1.0',
        nowIso: 'not-a-date',
      }),
    ).toThrowError(SdkError);

    expect(() =>
      resolver.resolve({
        cityId: 'zaragoza',
        environment: 'demo',
        operation: 'new_session',
        bindings: [makeBinding()],
        sdkVersion: 'invalid-semver',
        nowIso,
      }),
    ).toThrowError(SdkError);

    // Prerelease SemVer: 1.0.0-beta.1 NO satisface mínimo 1.0.0
    expect(compareSemver('1.0.0-beta.1', '1.0.0')).toBe(-1);
    expect(compareSemver('1.0.0-alpha.2', '1.0.0-alpha.10')).toBe(-1);
    expect(
      resolver.resolve({
        cityId: 'zaragoza',
        environment: 'demo',
        operation: 'new_session',
        bindings: [makeBinding({ minimumSdkVersion: '1.0.0' })],
        sdkVersion: '1.0.0-beta.1',
        nowIso,
      }),
    ).toEqual({ kind: 'unavailable', reason: 'SDK_VERSION_TOO_LOW' });

    // Incoherencia entorno/modo: un binding demo no puede usar un adaptador direct
    expect(
      resolver.resolve({
        cityId: 'zaragoza',
        environment: 'demo',
        operation: 'new_session',
        bindings: [
          makeBinding({
            id: 'bind-fake-demo',
            providerId: 'zaragoza-ops',
            mode: 'direct',
            environment: 'demo',
          }),
        ],
        sdkVersion: '0.1.0',
        nowIso,
      }),
    ).toEqual({ kind: 'unavailable', reason: 'ENVIRONMENT_NOT_ALLOWED' });

    // Binding caducado: bloquea new_session pero permite query
    const expiredBinding = makeBinding({ validUntil: '2026-12-05T00:00:00Z' });
    expect(
      resolver.resolve({
        cityId: 'zaragoza',
        environment: 'demo',
        operation: 'new_session',
        bindings: [expiredBinding],
        sdkVersion: '0.1.0',
        nowIso,
      }),
    ).toEqual({ kind: 'unavailable', reason: 'EXPIRED' });

    expect(
      resolver.resolve({
        cityId: 'zaragoza',
        environment: 'demo',
        operation: 'query',
        bindings: [expiredBinding],
        sdkVersion: '0.1.0',
        nowIso,
      }).kind,
    ).toBe('resolved');

    // Consulta directa de una sesión persistida (incluso con binding caducado / newSessionsEnabled: false)
    const sessionLookup = resolver.resolveForSession({
      session: zaragozaActiveSession,
      bindings: [
        makeBinding({
          id: 'bind-zgz-ops-expired',
          providerId: 'zaragoza-ops',
          mode: 'direct',
          environment: 'dev-real',
          newSessionsEnabled: false,
          queriesEnabled: true,
          validUntil: '2026-12-05T00:00:00Z',
        }),
      ],
      devProvidersEnabled: true,
    });
    expect(sessionLookup.kind).toBe('resolved');

    // Bindings solapados del mismo proveedor: gana el más específico (zona) sin depender del orden
    const cityWide = makeBinding({
      id: 'bind-ops-city',
      providerId: 'zaragoza-ops',
      mode: 'direct',
      environment: 'dev-real',
    });
    const zoneSpecific = makeBinding({
      id: 'bind-ops-esro',
      providerId: 'zaragoza-ops',
      mode: 'direct',
      environment: 'dev-real',
      zoneIds: ['ESRO'],
    });

    const resolvedOrder1 = resolver.resolve({
      cityId: 'zaragoza',
      zoneId: 'ESRO',
      environment: 'dev-real',
      operation: 'new_session',
      bindings: [cityWide, zoneSpecific],
      sdkVersion: '0.1.0',
      nowIso,
      devProvidersEnabled: true,
    });
    const resolvedOrder2 = resolver.resolve({
      cityId: 'zaragoza',
      zoneId: 'ESRO',
      environment: 'dev-real',
      operation: 'new_session',
      bindings: [zoneSpecific, cityWide],
      sdkVersion: '0.1.0',
      nowIso,
      devProvidersEnabled: true,
    });
    expect(resolvedOrder1.kind).toBe('resolved');
    expect(resolvedOrder2.kind).toBe('resolved');
    if (resolvedOrder1.kind === 'resolved' && resolvedOrder2.kind === 'resolved') {
      expect(resolvedOrder1.binding.id).toBe('bind-ops-esro');
      expect(resolvedOrder2.binding.id).toBe('bind-ops-esro');
    }

    // Múltiples proveedores diferentes -> ambiguo sin preferredProviderId
    const multiProviderBindings = [
      zoneSpecific,
      makeBinding({
        id: 'bind-alt-esro',
        providerId: 'zaragoza-alt',
        mode: 'direct',
        environment: 'dev-real',
        zoneIds: ['ESRO'],
      }),
    ];
    expect(
      resolver.resolve({
        cityId: 'zaragoza',
        zoneId: 'ESRO',
        environment: 'dev-real',
        operation: 'new_session',
        bindings: multiProviderBindings,
        sdkVersion: '0.1.0',
        nowIso,
        devProvidersEnabled: true,
      }).kind,
    ).toBe('ambiguous');
  });
});
