export interface IdGenerator {
  nextId(prefix?: string | undefined): string;
}

export class RandomIdGenerator implements IdGenerator {
  nextId(prefix?: string | undefined): string {
    const uuid =
      typeof globalThis.crypto?.randomUUID === 'function'
        ? globalThis.crypto.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

    return prefix ? `${prefix}-${uuid}` : uuid;
  }
}

/** Generador determinista de IDs para sandbox y pruebas unitarias. */
export class SequentialIdGenerator implements IdGenerator {
  private counter = 0;

  constructor(private readonly defaultPrefix = 'id') {}

  nextId(prefix?: string | undefined): string {
    this.counter += 1;
    const effectivePrefix = prefix && prefix.length > 0 ? prefix : this.defaultPrefix;
    return `${effectivePrefix}-${this.counter}`;
  }
}
