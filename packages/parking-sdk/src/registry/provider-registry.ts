import type {
  Capability,
  IntegrationMode,
  RuntimeEnvironment,
} from '../contracts/primitives';
import {
  providerDescriptorSchema,
  type Context,
  type ParkingMapProvider,
  type ParkingProvider,
  type ProviderDescriptor,
} from '../contracts/providers';
import { SdkError } from '../errors';

export interface ProviderRegistrationOptions {
  readonly allowedEnvironments?: readonly RuntimeEnvironment[] | undefined;
}

export function defaultEnvironmentsForMode(
  mode: IntegrationMode,
): readonly RuntimeEnvironment[] {
  switch (mode) {
    case 'sandbox':
      return ['demo'];
    case 'direct':
    case 'proxy':
      return ['dev-real', 'prod-real'];
    case 'external':
      return ['demo', 'dev-real', 'prod-real'];
  }
}

export function isModeCompatibleWithEnvironment(
  mode: IntegrationMode,
  environment: RuntimeEnvironment,
): boolean {
  return defaultEnvironmentsForMode(mode).includes(environment);
}

function hasCapabilityImplementation(
  provider: ParkingProvider,
  capability: Capability,
): boolean {
  switch (capability) {
    case 'TIME_STEPS':
    case 'QUOTE':
    case 'START':
    case 'EXTEND':
    case 'STOP_PREVIEW':
    case 'STOP':
    case 'CANCEL_NOTICE':
    case 'EXTERNAL_CHECKOUT':
      return (
        typeof provider.prepare === 'function' &&
        typeof provider.confirm === 'function'
      );
    case 'TICKET_LOOKUP':
      return typeof provider.getActiveSessions === 'function';
    case 'OPERATION_LOOKUP':
      return (
        typeof provider.lookupOperation === 'function' ||
        typeof provider.getHistory === 'function'
      );
    case 'RECEIPT':
      return typeof provider.getReceipt === 'function';
    case 'BALANCE':
      return typeof provider.getBalance === 'function';
    case 'RECHARGE':
      return typeof provider.startRecharge === 'function';
    case 'PROVIDER_VEHICLES':
      return typeof provider.getProviderVehicles === 'function';
    case 'FREE_SPACES':
      return typeof provider.getFreeSpaces === 'function';
    case 'LIST_NOTICES':
      return typeof provider.listNotices === 'function';
  }
}

/** Comprueba qué capacidades declaradas en el descriptor carecen de método en el adaptador. */
export function validateProviderCapabilities(
  provider: ParkingProvider,
  descriptor: ProviderDescriptor,
): Capability[] {
  const missing: Capability[] = [];
  for (const [capability, level] of Object.entries(descriptor.capabilities)) {
    if (level === undefined) {
      continue;
    }
    const typedCap = capability as Capability;
    if (!hasCapabilityImplementation(provider, typedCap)) {
      missing.push(typedCap);
    }
  }
  return missing;
}

/** Valida coherencia de identidad, versión, modo y métodos implementados de un descriptor. */
export function validateProviderDescriptor(
  provider: ParkingProvider,
  descriptor: ProviderDescriptor,
): string[] {
  const issues: string[] = [];

  if (descriptor.providerId !== provider.id) {
    issues.push(
      `descriptor.providerId ("${descriptor.providerId}") does not match provider.id ("${provider.id}")`,
    );
  }
  if (descriptor.mode !== provider.mode) {
    issues.push(
      `descriptor.mode ("${descriptor.mode}") does not match provider.mode ("${provider.mode}")`,
    );
  }
  if (descriptor.adapterVersion !== provider.adapterVersion) {
    issues.push(
      `descriptor.adapterVersion ("${descriptor.adapterVersion}") does not match provider.adapterVersion ("${provider.adapterVersion}")`,
    );
  }

  const missingCaps = validateProviderCapabilities(provider, descriptor);
  if (missingCaps.length > 0) {
    issues.push(
      `declares capabilities without implementation: ${missingCaps.join(', ')}`,
    );
  }

  return issues;
}

/** Lanza VALIDATION_ERROR si un adaptador declara capacidades sin implementación o metadatos inconsistentes. */
export function assertProviderCapabilities(
  provider: ParkingProvider,
  descriptor: ProviderDescriptor,
): void {
  const missing = validateProviderCapabilities(provider, descriptor);
  if (missing.length > 0) {
    throw new SdkError(
      'VALIDATION_ERROR',
      `Provider "${provider.id}" declares capabilities without implementation: ${missing.join(', ')}`,
    );
  }
}

export function assertValidProviderDescriptor(
  provider: ParkingProvider,
  descriptor: ProviderDescriptor,
): void {
  const issues = validateProviderDescriptor(provider, descriptor);
  if (issues.length > 0) {
    throw new SdkError(
      'VALIDATION_ERROR',
      `Provider "${provider.id}" descriptor is invalid: ${issues.join('; ')}`,
    );
  }
}

interface RegisteredParkingEntry {
  readonly provider: ParkingProvider;
  readonly allowedEnvironments: ReadonlySet<RuntimeEnvironment>;
}

export class ProviderRegistry {
  private readonly parkingProviders = new Map<string, RegisteredParkingEntry>();
  private readonly mapProviders = new Map<string, ParkingMapProvider>();

  registerParkingProvider(
    provider: ParkingProvider,
    options?: ProviderRegistrationOptions | undefined,
  ): void {
    if (this.parkingProviders.has(provider.id)) {
      throw new SdkError(
        'CONFLICT',
        `Parking provider "${provider.id}" is already registered`,
      );
    }

    const allowed =
      options?.allowedEnvironments ?? defaultEnvironmentsForMode(provider.mode);
    if (allowed.length === 0) {
      throw new SdkError(
        'VALIDATION_ERROR',
        `Provider "${provider.id}" must allow at least one environment`,
      );
    }

    for (const env of allowed) {
      if (!isModeCompatibleWithEnvironment(provider.mode, env)) {
        throw new SdkError(
          'VALIDATION_ERROR',
          `Mode "${provider.mode}" of provider "${provider.id}" is incompatible with environment "${env}"`,
        );
      }
    }

    this.parkingProviders.set(provider.id, {
      provider,
      allowedEnvironments: new Set(allowed),
    });
  }

  registerMapProvider(provider: ParkingMapProvider): void {
    if (this.mapProviders.has(provider.id)) {
      throw new SdkError(
        'CONFLICT',
        `Map provider "${provider.id}" is already registered`,
      );
    }
    this.mapProviders.set(provider.id, provider);
  }

  getParkingProvider(id: string): ParkingProvider | undefined {
    return this.parkingProviders.get(id)?.provider;
  }

  isEnvironmentAllowed(
    providerId: string,
    environment: RuntimeEnvironment,
  ): boolean {
    const entry = this.parkingProviders.get(providerId);
    return entry ? entry.allowedEnvironments.has(environment) : false;
  }

  async verifyProviderDescriptor(
    providerId: string,
    ctx: Context,
  ): Promise<ProviderDescriptor> {
    const provider = this.getParkingProvider(providerId);
    if (!provider) {
      throw new SdkError(
        'VALIDATION_ERROR',
        `Parking provider "${providerId}" is not registered`,
      );
    }
    const rawDescriptor = await provider.describe(ctx);
    const parsed = providerDescriptorSchema.parse(rawDescriptor);
    assertValidProviderDescriptor(provider, parsed);
    return parsed;
  }

  getMapProvider(id: string): ParkingMapProvider | undefined {
    return this.mapProviders.get(id);
  }

  listParkingProviders(): ParkingProvider[] {
    return [...this.parkingProviders.values()].map((entry) => entry.provider);
  }

  listMapProviders(): ParkingMapProvider[] {
    return [...this.mapProviders.values()];
  }
}
