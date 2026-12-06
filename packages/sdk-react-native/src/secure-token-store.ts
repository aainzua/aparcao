import {
  SdkError,
  type SecureTokenStore,
  type TokenScope,
} from '@aparcao/parking-sdk';
import type * as ExpoSecureStore from 'expo-secure-store';

export interface SecureStoreDriver {
  getItemAsync(key: string): Promise<string | null>;
  setItemAsync(key: string, value: string): Promise<void>;
  deleteItemAsync(key: string): Promise<void>;
}

// Verificación en compile-time de compatibilidad estructural con expo-secure-store
export type AssertExpoSecureStoreDriverCompatible =
  typeof ExpoSecureStore extends SecureStoreDriver ? true : never;

function encodeSegment(raw: string, label: string): string {
  if (raw.length === 0) {
    throw new SdkError('VALIDATION_ERROR', `SecureStore ${label} cannot be empty`);
  }
  let out = '';
  for (const ch of raw) {
    if (/^[A-Za-z0-9-]$/.test(ch)) {
      out += ch;
    } else {
      out += `_${ch.codePointAt(0)?.toString(16) ?? '0'}`;
    }
  }
  return out;
}

/** Construye una clave compatible con expo-secure-store ([A-Za-z0-9._-]). */
export function buildSecureStoreKey(scope: TokenScope, slot: string): string {
  const account = encodeSegment(scope.accountId, 'accountId');
  const provider = encodeSegment(scope.providerId, 'providerId');
  const safeSlot = encodeSegment(slot, 'slot');
  return `aparcao.tok.${account}.${provider}.${safeSlot}`;
}

function buildScopeIndexKey(scope: TokenScope): string {
  const account = encodeSegment(scope.accountId, 'accountId');
  const provider = encodeSegment(scope.providerId, 'providerId');
  return `aparcao.idx.${account}.${provider}`;
}

export class ExpoSecureTokenStore implements SecureTokenStore {
  constructor(private readonly driver: SecureStoreDriver) {}

  async get(scope: TokenScope, slot: string): Promise<string | null> {
    return this.driver.getItemAsync(buildSecureStoreKey(scope, slot));
  }

  async set(scope: TokenScope, slot: string, value: string): Promise<void> {
    const key = buildSecureStoreKey(scope, slot);
    await this.driver.setItemAsync(key, value);

    const slots = await this.readIndex(scope);
    if (!slots.includes(slot)) {
      slots.push(slot);
      await this.writeIndex(scope, slots);
    }
  }

  async delete(scope: TokenScope, slot: string): Promise<void> {
    await this.driver.deleteItemAsync(buildSecureStoreKey(scope, slot));
    const slots = await this.readIndex(scope);
    const remaining = slots.filter((item) => item !== slot);
    if (remaining.length !== slots.length) {
      await this.writeIndex(scope, remaining);
    }
  }

  async clearScope(scope: TokenScope): Promise<void> {
    const slots = await this.readIndex(scope);
    for (const slot of slots) {
      await this.driver.deleteItemAsync(buildSecureStoreKey(scope, slot));
    }
    await this.driver.deleteItemAsync(buildScopeIndexKey(scope));
  }

  private async readIndex(scope: TokenScope): Promise<string[]> {
    const raw = await this.driver.getItemAsync(buildScopeIndexKey(scope));
    if (raw === null) {
      return [];
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.filter((item): item is string => typeof item === 'string');
      }
      return [];
    } catch {
      return [];
    }
  }

  private async writeIndex(scope: TokenScope, slots: string[]): Promise<void> {
    const indexKey = buildScopeIndexKey(scope);
    if (slots.length === 0) {
      await this.driver.deleteItemAsync(indexKey);
      return;
    }
    await this.driver.setItemAsync(indexKey, JSON.stringify(slots));
  }
}
