import type { Capability } from '../contracts/primitives';
import type {
  ParkingMapProvider,
  ParkingProvider,
  ProviderDescriptor,
} from '../contracts/providers';
import { SdkError } from '../errors';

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

/** Lanza VALIDATION_ERROR si un adaptador declara capacidades sin implementación. */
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

export class ProviderRegistry {
  private readonly parkingProviders = new Map<string, ParkingProvider>();
  private readonly mapProviders = new Map<string, ParkingMapProvider>();

  registerParkingProvider(provider: ParkingProvider): void {
    if (this.parkingProviders.has(provider.id)) {
      throw new SdkError(
        'CONFLICT',
        `Parking provider "${provider.id}" is already registered`,
      );
    }
    this.parkingProviders.set(provider.id, provider);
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
    return this.parkingProviders.get(id);
  }

  getMapProvider(id: string): ParkingMapProvider | undefined {
    return this.mapProviders.get(id);
  }

  listParkingProviders(): ParkingProvider[] {
    return [...this.parkingProviders.values()];
  }

  listMapProviders(): ParkingMapProvider[] {
    return [...this.mapProviders.values()];
  }
}
