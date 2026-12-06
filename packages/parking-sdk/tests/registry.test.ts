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

function createStubProvider(
  id: string,
  mode: IntegrationMode,
  withBalance = true,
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
  it('registers unique parking and map providers and validates declared capabilities', async () => {
    const registry = new ProviderRegistry();
    const sandbox = createStubProvider('sandbox', 'sandbox', true);
    const mapStub: ParkingMapProvider = {
      id: 'catalog-api',
      getZones: async () => [],
    };

    registry.registerParkingProvider(sandbox);
    registry.registerMapProvider(mapStub);

    expect(registry.getParkingProvider('sandbox')).toBe(sandbox);
    expect(registry.getMapProvider('catalog-api')).toBe(mapStub);
    expect(registry.listParkingProviders()).toHaveLength(1);
    expect(registry.listMapProviders()).toHaveLength(1);

    expect(() => registry.registerParkingProvider(sandbox)).toThrowError(SdkError);
    expect(() => registry.registerMapProvider(mapStub)).toThrowError(SdkError);

    const incomplete = createStubProvider('broken', 'sandbox', false);
    const descriptor = await incomplete.describe({
      cityId: 'zaragoza',
      providerId: 'broken',
      correlationId: 'c1',
    });

    expect(validateProviderCapabilities(incomplete, descriptor)).toEqual(['BALANCE']);
    expect(() => assertProviderCapabilities(incomplete, descriptor)).toThrowError(SdkError);
  });

  it('resolves single, ambiguous and preferred candidates and enforces flags/validity/semver', () => {
    const registry = new ProviderRegistry();
    const sandbox = createStubProvider('sandbox', 'sandbox');
    const opsDev = createStubProvider('zaragoza-ops', 'direct');
    const altDirect = createStubProvider('zaragoza-alt', 'direct');
    registry.registerParkingProvider(sandbox);
    registry.registerParkingProvider(opsDev);
    registry.registerParkingProvider(altDirect);

    const resolver = new ProviderResolver(registry);
    const nowIso = '2026-12-06T12:00:00Z';

    // Resolución única en demo
    const demoResult = resolver.resolve({
      cityId: 'zaragoza',
      environment: 'demo',
      operation: 'new_session',
      bindings: [makeBinding()],
      sdkVersion: '0.1.0',
      nowIso,
    });
    expect(demoResult.kind).toBe('resolved');

    // Bloqueo de dev-real cuando devProvidersEnabled no está activo
    const devBlocked = resolver.resolve({
      cityId: 'zaragoza',
      environment: 'dev-real',
      operation: 'new_session',
      bindings: [
        makeBinding({
          id: 'bind-zgz-ops-dev',
          providerId: 'zaragoza-ops',
          mode: 'direct',
          environment: 'dev-real',
        }),
      ],
      sdkVersion: '0.1.0',
      nowIso,
    });
    expect(devBlocked).toEqual({ kind: 'unavailable', reason: 'DEV_DISABLED' });

    // Interruptores independientes: new_session bloqueado, query permitido
    const maintenanceBinding = makeBinding({ newSessionsEnabled: false, queriesEnabled: true });
    expect(
      resolver.resolve({
        cityId: 'zaragoza',
        environment: 'demo',
        operation: 'new_session',
        bindings: [maintenanceBinding],
        sdkVersion: '0.1.0',
        nowIso,
      }),
    ).toEqual({ kind: 'unavailable', reason: 'OPERATION_DISABLED' });

    expect(
      resolver.resolve({
        cityId: 'zaragoza',
        environment: 'demo',
        operation: 'query',
        bindings: [maintenanceBinding],
        sdkVersion: '0.1.0',
        nowIso,
      }).kind,
    ).toBe('resolved');

    // Caducidad y SDK mínimo
    expect(
      resolver.resolve({
        cityId: 'zaragoza',
        environment: 'demo',
        operation: 'new_session',
        bindings: [makeBinding({ validUntil: '2026-12-05T00:00:00Z' })],
        sdkVersion: '0.1.0',
        nowIso,
      }),
    ).toEqual({ kind: 'unavailable', reason: 'EXPIRED' });

    expect(
      resolver.resolve({
        cityId: 'zaragoza',
        environment: 'demo',
        operation: 'new_session',
        bindings: [makeBinding({ minimumSdkVersion: '0.2.0' })],
        sdkVersion: '0.1.0',
        nowIso,
      }),
    ).toEqual({ kind: 'unavailable', reason: 'SDK_VERSION_TOO_LOW' });

    // Múltiples candidatos válidos: ambiguo sin preferencia, resuelto con preferredProviderId
    const multiBindings = [
      makeBinding({
        id: 'bind-ops',
        providerId: 'zaragoza-ops',
        mode: 'direct',
        environment: 'dev-real',
        zoneIds: ['ESRO'],
      }),
      makeBinding({
        id: 'bind-alt',
        providerId: 'zaragoza-alt',
        mode: 'direct',
        environment: 'dev-real',
        zoneIds: ['ESRO'],
      }),
    ];

    const ambiguous = resolver.resolve({
      cityId: 'zaragoza',
      zoneId: 'ESRO',
      environment: 'dev-real',
      operation: 'new_session',
      bindings: multiBindings,
      sdkVersion: '0.1.0',
      nowIso,
      devProvidersEnabled: true,
    });
    expect(ambiguous.kind).toBe('ambiguous');

    const chosen = resolver.resolve({
      cityId: 'zaragoza',
      zoneId: 'ESRO',
      environment: 'dev-real',
      operation: 'new_session',
      bindings: multiBindings,
      sdkVersion: '0.1.0',
      nowIso,
      devProvidersEnabled: true,
      preferredProviderId: 'zaragoza-alt',
    });
    expect(chosen.kind).toBe('resolved');
    if (chosen.kind === 'resolved') {
      expect(chosen.provider.id).toBe('zaragoza-alt');
    }

    expect(compareSemver('0.2.0', '0.1.9')).toBe(1);
    expect(compareSemver('0.1.0', '0.1.0')).toBe(0);
    expect(compareSemver('0.1.0', '1.0.0')).toBe(-1);
  });
});
