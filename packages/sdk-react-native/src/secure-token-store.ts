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

function encodeUtf16Hex(raw: string, label: string): string {
  if (raw.length === 0) {
    throw new SdkError('VALIDATION_ERROR', `SecureStore ${label} cannot be empty`);
  }
  let hex = '';
  for (let i = 0; i < raw.length; i += 1) {
    hex += raw.charCodeAt(i).toString(16).padStart(4, '0');
  }
  return hex;
}

/** Construye una clave inyectiva y versionada compatible con expo-secure-store ([A-Za-z0-9._-]). */
export function buildSecureStoreKey(scope: TokenScope, slot: string): string {
  const account = encodeUtf16Hex(scope.accountId, 'accountId');
  const provider = encodeUtf16Hex(scope.providerId, 'providerId');
  const safeSlot = encodeUtf16Hex(slot, 'slot');
  return `aparcao.v1.tok.${account}.${provider}.${safeSlot}`;
}

function buildScopeIndexKey(scope: TokenScope): string {
  const account = encodeUtf16Hex(scope.accountId, 'accountId');
  const provider = encodeUtf16Hex(scope.providerId, 'providerId');
  return `aparcao.v1.idx.${account}.${provider}`;
}

const driverScopeQueues = new WeakMap<
  SecureStoreDriver,
  Map<string, Promise<unknown>>
>();

function getDriverQueueMap(
  driver: SecureStoreDriver,
): Map<string, Promise<unknown>> {
  let map = driverScopeQueues.get(driver);
  if (!map) {
    map = new Map<string, Promise<unknown>>();
    driverScopeQueues.set(driver, map);
  }
  return map;
}

export class ExpoSecureTokenStore implements SecureTokenStore {
  constructor(private readonly driver: SecureStoreDriver) {}

  async get(scope: TokenScope, slot: string): Promise<string | null> {
    const key = buildSecureStoreKey(scope, slot);
    return this.runSerialized(scope, () => this.driver.getItemAsync(key));
  }

  async set(scope: TokenScope, slot: string, value: string): Promise<void> {
    const key = buildSecureStoreKey(scope, slot);
    await this.runSerialized(scope, async () => {
      const slots = await this.readIndex(scope);
      const alreadyIndexed = slots.includes(slot);
      if (!alreadyIndexed) {
        const nextSlots = [...slots, slot];
        await this.writeIndex(scope, nextSlots);
      }

      try {
        await this.driver.setItemAsync(key, value);
      } catch (error) {
        if (!alreadyIndexed) {
          await this.writeIndex(scope, slots).catch(() => undefined);
        }
        throw error;
      }
    });
  }

  async delete(scope: TokenScope, slot: string): Promise<void> {
    const key = buildSecureStoreKey(scope, slot);
    await this.runSerialized(scope, async () => {
      await this.driver.deleteItemAsync(key);
      const slots = await this.readIndex(scope);
      const remaining = slots.filter((item) => item !== slot);
      if (remaining.length !== slots.length) {
        await this.writeIndex(scope, remaining);
      }
    });
  }

  async clearScope(scope: TokenScope): Promise<void> {
    await this.runSerialized(scope, async () => {
      const slots = await this.readIndex(scope);
      for (const slot of slots) {
        await this.driver.deleteItemAsync(buildSecureStoreKey(scope, slot));
      }
      await this.driver.deleteItemAsync(buildScopeIndexKey(scope));
    });
  }

  private runSerialized<T>(scope: TokenScope, task: () => Promise<T>): Promise<T> {
    const scopeId = buildScopeIndexKey(scope);
    const queues = getDriverQueueMap(this.driver);
    const previous = queues.get(scopeId) ?? Promise.resolve();

    const current = previous.then(task, task);
    const tail = current.then(
      () => undefined,
      () => undefined,
    );
    queues.set(scopeId, tail);

    return current.finally(() => {
      if (queues.get(scopeId) === tail) {
        queues.delete(scopeId);
      }
    });
  }

  private async readIndex(scope: TokenScope): Promise<string[]> {
    const raw = await this.driver.getItemAsync(buildScopeIndexKey(scope));
    if (raw === null) {
      return [];
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new SdkError(
        'VALIDATION_ERROR',
        'Corrupted SecureStore slot index JSON for scope',
      );
    }
    if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string')) {
      throw new SdkError(
        'VALIDATION_ERROR',
        'Invalid SecureStore slot index format for scope',
      );
    }
    return [...parsed];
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
