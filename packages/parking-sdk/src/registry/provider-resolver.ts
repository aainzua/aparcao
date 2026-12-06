import {
  isoDateTimeSchema,
  type IsoDateTime,
  type RuntimeEnvironment,
} from '../contracts/primitives';
import type { ParkingProvider, ProviderBinding } from '../contracts/providers';
import type { ParkingSession } from '../contracts/session';
import { SdkError } from '../errors';
import {
  isModeCompatibleWithEnvironment,
  ProviderRegistry,
} from './provider-registry';

const SEMVER_REGEX =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
}

function parseSemver(version: string): ParsedSemver {
  const match = SEMVER_REGEX.exec(version);
  if (!match) {
    throw new SdkError('VALIDATION_ERROR', `Invalid SemVer version: "${version}"`);
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const prerelease = match[4] ? match[4].split('.') : [];
  return { major, minor, patch, prerelease };
}

function comparePrereleaseIdentifiers(
  aParts: readonly string[],
  bParts: readonly string[],
): number {
  if (aParts.length === 0 && bParts.length === 0) {
    return 0;
  }
  if (aParts.length === 0) {
    return 1;
  }
  if (bParts.length === 0) {
    return -1;
  }

  const len = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < len; i += 1) {
    const aId = aParts[i];
    const bId = bParts[i];
    if (aId === undefined) {
      return -1;
    }
    if (bId === undefined) {
      return 1;
    }
    const aNum = /^\d+$/.test(aId) ? Number(aId) : undefined;
    const bNum = /^\d+$/.test(bId) ? Number(bId) : undefined;

    if (aNum !== undefined && bNum !== undefined) {
      if (aNum !== bNum) {
        return aNum > bNum ? 1 : -1;
      }
    } else if (aNum !== undefined) {
      return -1;
    } else if (bNum !== undefined) {
      return 1;
    } else if (aId !== bId) {
      return aId > bId ? 1 : -1;
    }
  }
  return 0;
}

/** Compara versiones siguiendo precedencia SemVer 2.0.0 completa (incluyendo prereleases). */
export function compareSemver(a: string, b: string): number {
  const parsedA = parseSemver(a);
  const parsedB = parseSemver(b);

  if (parsedA.major !== parsedB.major) {
    return parsedA.major > parsedB.major ? 1 : -1;
  }
  if (parsedA.minor !== parsedB.minor) {
    return parsedA.minor > parsedB.minor ? 1 : -1;
  }
  if (parsedA.patch !== parsedB.patch) {
    return parsedA.patch > parsedB.patch ? 1 : -1;
  }

  return comparePrereleaseIdentifiers(parsedA.prerelease, parsedB.prerelease);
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
  readonly preferredBindingId?: string | undefined;
}

export interface ResolvedCandidate {
  readonly provider: ParkingProvider;
  readonly binding: ProviderBinding;
}

export type UnavailableReason =
  | 'NO_BINDING'
  | 'DEV_DISABLED'
  | 'ENVIRONMENT_NOT_ALLOWED'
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

function bindingSpecificityScore(binding: ProviderBinding): number {
  if (binding.zoneIds !== undefined && binding.zoneIds.length > 0) {
    return 1_000_000 - Math.min(binding.zoneIds.length, 999_999);
  }
  return 0;
}

function selectMostSpecificPerProvider(
  candidates: readonly ResolvedCandidate[],
): ResolvedCandidate[] {
  const byProvider = new Map<string, ResolvedCandidate>();
  for (const candidate of candidates) {
    const existing = byProvider.get(candidate.provider.id);
    if (!existing) {
      byProvider.set(candidate.provider.id, candidate);
      continue;
    }
    if (
      bindingSpecificityScore(candidate.binding) >
      bindingSpecificityScore(existing.binding)
    ) {
      byProvider.set(candidate.provider.id, candidate);
    }
  }
  return [...byProvider.values()];
}

export interface ResolveSessionProviderRequest {
  readonly session: Pick<
    ParkingSession,
    'cityId' | 'providerId' | 'mode' | 'environment'
  >;
  readonly bindings?: readonly ProviderBinding[] | undefined;
  readonly devProvidersEnabled?: boolean | undefined;
}

export type ResolveSessionProviderResult =
  | {
      readonly kind: 'resolved';
      readonly provider: ParkingProvider;
      readonly binding?: ProviderBinding | undefined;
    }
  | {
      readonly kind: 'unavailable';
      readonly reason: UnavailableReason;
    };

export class ProviderResolver {
  constructor(private readonly registry: ProviderRegistry) {}

  resolveForSession(
    request: ResolveSessionProviderRequest,
  ): ResolveSessionProviderResult {
    const { session } = request;

    if (session.environment === 'dev-real' && request.devProvidersEnabled !== true) {
      return { kind: 'unavailable', reason: 'DEV_DISABLED' };
    }

    const provider = this.registry.getParkingProvider(session.providerId);
    if (!provider || provider.mode !== session.mode) {
      return { kind: 'unavailable', reason: 'PROVIDER_NOT_REGISTERED' };
    }

    if (
      !isModeCompatibleWithEnvironment(session.mode, session.environment) ||
      !this.registry.isEnvironmentAllowed(provider.id, session.environment)
    ) {
      return { kind: 'unavailable', reason: 'ENVIRONMENT_NOT_ALLOWED' };
    }

    if (request.bindings !== undefined && request.bindings.length > 0) {
      const matching = request.bindings.filter(
        (b) =>
          b.cityId === session.cityId &&
          b.providerId === session.providerId &&
          b.environment === session.environment &&
          b.mode === session.mode,
      );
      if (matching.length > 0) {
        const queryable = matching.find((b) => b.enabled && b.queriesEnabled);
        if (!queryable) {
          return { kind: 'unavailable', reason: 'OPERATION_DISABLED' };
        }
        return { kind: 'resolved', provider, binding: queryable };
      }
    }

    return { kind: 'resolved', provider };
  }

  resolve(request: ResolveProviderRequest): ResolveProviderResult {
    const parsedNow = isoDateTimeSchema.safeParse(request.nowIso);
    if (!parsedNow.success) {
      throw new SdkError(
        'VALIDATION_ERROR',
        `Invalid resolver timestamp: "${request.nowIso}"`,
      );
    }
    parseSemver(request.sdkVersion);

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

    const nowMs = Date.parse(parsedNow.data);
    const activeBindings = scopeBindings.filter((binding) => {
      const fromMs = Date.parse(binding.validFrom);
      if (Number.isNaN(fromMs) || nowMs < fromMs) {
        return false;
      }
      if (request.operation !== 'query' && binding.validUntil !== undefined) {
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

    const registeredBindings = allowedBindings.filter((binding) => {
      const provider = this.registry.getParkingProvider(binding.providerId);
      return provider !== undefined && provider.mode === binding.mode;
    });
    if (registeredBindings.length === 0) {
      return { kind: 'unavailable', reason: 'PROVIDER_NOT_REGISTERED' };
    }

    const candidates: ResolvedCandidate[] = [];
    for (const binding of registeredBindings) {
      if (!isModeCompatibleWithEnvironment(binding.mode, request.environment)) {
        continue;
      }
      if (!this.registry.isEnvironmentAllowed(binding.providerId, request.environment)) {
        continue;
      }
      const provider = this.registry.getParkingProvider(binding.providerId);
      if (provider) {
        candidates.push({ provider, binding });
      }
    }

    if (candidates.length === 0) {
      return { kind: 'unavailable', reason: 'ENVIRONMENT_NOT_ALLOWED' };
    }

    if (request.preferredBindingId !== undefined) {
      const preferredBinding = candidates.find(
        (candidate) => candidate.binding.id === request.preferredBindingId,
      );
      if (preferredBinding) {
        return {
          kind: 'resolved',
          provider: preferredBinding.provider,
          binding: preferredBinding.binding,
        };
      }
    }

    const deduplicated = selectMostSpecificPerProvider(candidates);

    if (deduplicated.length === 1) {
      const single = deduplicated[0]!;
      return {
        kind: 'resolved',
        provider: single.provider,
        binding: single.binding,
      };
    }

    if (request.preferredProviderId !== undefined) {
      const preferred = deduplicated.find(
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

    return { kind: 'ambiguous', candidates: deduplicated };
  }
}
