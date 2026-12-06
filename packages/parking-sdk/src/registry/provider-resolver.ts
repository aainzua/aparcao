import type { IsoDateTime, RuntimeEnvironment } from '../contracts/primitives';
import type { ParkingProvider, ProviderBinding } from '../contracts/providers';
import { ProviderRegistry } from './provider-registry';

function parseSemverParts(version: string): [number, number, number] {
  const clean = version.split('-')[0]?.split('+')[0] ?? '0.0.0';
  const parts = clean.split('.');
  const major = Number.parseInt(parts[0] ?? '0', 10);
  const minor = Number.parseInt(parts[1] ?? '0', 10);
  const patch = Number.parseInt(parts[2] ?? '0', 10);
  return [
    Number.isFinite(major) ? major : 0,
    Number.isFinite(minor) ? minor : 0,
    Number.isFinite(patch) ? patch : 0,
  ];
}

export function compareSemver(a: string, b: string): number {
  const [aMaj, aMin, aPatch] = parseSemverParts(a);
  const [bMaj, bMin, bPatch] = parseSemverParts(b);
  if (aMaj !== bMaj) {
    return aMaj > bMaj ? 1 : -1;
  }
  if (aMin !== bMin) {
    return aMin > bMin ? 1 : -1;
  }
  if (aPatch !== bPatch) {
    return aPatch > bPatch ? 1 : -1;
  }
  return 0;
}

export type ResolveOperationKind = 'new_session' | 'extend' | 'query';

export interface ResolveProviderRequest {
  readonly cityId: string;
  readonly zoneId?: string | undefined;
  readonly environment: RuntimeEnvironment;
  readonly operation: ResolveOperationKind;
  readonly bindings: readonly ProviderBinding[];
  readonly sdkVersion: string;
  readonly nowIso: IsoDateTime;
  readonly devProvidersEnabled?: boolean | undefined;
  readonly preferredProviderId?: string | undefined;
}

export interface ResolvedCandidate {
  readonly provider: ParkingProvider;
  readonly binding: ProviderBinding;
}

export type UnavailableReason =
  | 'NO_BINDING'
  | 'DEV_DISABLED'
  | 'EXPIRED'
  | 'SDK_VERSION_TOO_LOW'
  | 'OPERATION_DISABLED'
  | 'PROVIDER_NOT_REGISTERED';

export type ResolveProviderResult =
  | {
      readonly kind: 'resolved';
      readonly provider: ParkingProvider;
      readonly binding: ProviderBinding;
    }
  | {
      readonly kind: 'ambiguous';
      readonly candidates: ResolvedCandidate[];
    }
  | {
      readonly kind: 'unavailable';
      readonly reason: UnavailableReason;
    };

function isOperationEnabled(
  binding: ProviderBinding,
  operation: ResolveOperationKind,
): boolean {
  switch (operation) {
    case 'new_session':
      return binding.newSessionsEnabled;
    case 'extend':
      return binding.extensionsEnabled;
    case 'query':
      return binding.queriesEnabled;
  }
}

export class ProviderResolver {
  constructor(private readonly registry: ProviderRegistry) {}

  resolve(request: ResolveProviderRequest): ResolveProviderResult {
    const scopeBindings = request.bindings.filter((binding) => {
      if (!binding.enabled) {
        return false;
      }
      if (binding.cityId !== request.cityId || binding.environment !== request.environment) {
        return false;
      }
      if (binding.zoneIds !== undefined && binding.zoneIds.length > 0) {
        return request.zoneId !== undefined && binding.zoneIds.includes(request.zoneId);
      }
      return true;
    });

    if (scopeBindings.length === 0) {
      return { kind: 'unavailable', reason: 'NO_BINDING' };
    }

    if (request.environment === 'dev-real' && request.devProvidersEnabled !== true) {
      return { kind: 'unavailable', reason: 'DEV_DISABLED' };
    }

    const nowMs = Date.parse(request.nowIso);
    const activeBindings = scopeBindings.filter((binding) => {
      const fromMs = Date.parse(binding.validFrom);
      if (Number.isNaN(fromMs) || nowMs < fromMs) {
        return false;
      }
      if (binding.validUntil !== undefined) {
        const untilMs = Date.parse(binding.validUntil);
        if (Number.isNaN(untilMs) || nowMs > untilMs) {
          return false;
        }
      }
      return true;
    });
    if (activeBindings.length === 0) {
      return { kind: 'unavailable', reason: 'EXPIRED' };
    }

    const compatibleBindings = activeBindings.filter(
      (binding) => compareSemver(request.sdkVersion, binding.minimumSdkVersion) >= 0,
    );
    if (compatibleBindings.length === 0) {
      return { kind: 'unavailable', reason: 'SDK_VERSION_TOO_LOW' };
    }

    const allowedBindings = compatibleBindings.filter((binding) =>
      isOperationEnabled(binding, request.operation),
    );
    if (allowedBindings.length === 0) {
      return { kind: 'unavailable', reason: 'OPERATION_DISABLED' };
    }

    const candidates: ResolvedCandidate[] = [];
    for (const binding of allowedBindings) {
      const provider = this.registry.getParkingProvider(binding.providerId);
      if (provider && provider.mode === binding.mode) {
        candidates.push({ provider, binding });
      }
    }

    if (candidates.length === 0) {
      return { kind: 'unavailable', reason: 'PROVIDER_NOT_REGISTERED' };
    }

    if (candidates.length === 1) {
      const single = candidates[0]!;
      return {
        kind: 'resolved',
        provider: single.provider,
        binding: single.binding,
      };
    }

    if (request.preferredProviderId !== undefined) {
      const preferred = candidates.find(
        (candidate) => candidate.provider.id === request.preferredProviderId,
      );
      if (preferred) {
        return {
          kind: 'resolved',
          provider: preferred.provider,
          binding: preferred.binding,
        };
      }
    }

    return { kind: 'ambiguous', candidates };
  }
}
