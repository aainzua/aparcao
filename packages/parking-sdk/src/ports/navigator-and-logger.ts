import type { ExternalAction } from '../contracts/session';
import { SdkError } from '../errors';

export interface ExternalNavigator {
  open(action: ExternalAction): Promise<void>;
}

/** Valida que una acción externa usa HTTPS, carece de credenciales en la URL y coincide con su host permitido. */
export function assertExternalActionSafe(action: ExternalAction): URL {
  let parsed: URL;
  try {
    parsed = new URL(action.url);
  } catch {
    throw new SdkError('VALIDATION_ERROR', 'Invalid external action URL');
  }

  const safeTarget = `${parsed.origin}${parsed.pathname}`;

  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new SdkError(
      'VALIDATION_ERROR',
      `External action URLs with embedded credentials are not allowed (${safeTarget})`,
    );
  }

  if (parsed.protocol !== 'https:') {
    throw new SdkError(
      'VALIDATION_ERROR',
      `External actions must use HTTPS (received "${parsed.protocol}" for ${safeTarget})`,
    );
  }

  if (parsed.hostname.toLowerCase() !== action.allowedHost.toLowerCase()) {
    throw new SdkError(
      'VALIDATION_ERROR',
      `External action host "${parsed.hostname}" does not match allowedHost "${action.allowedHost}"`,
    );
  }

  return parsed;
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface Logger {
  log(
    level: LogLevel,
    message: string,
    fields?: Readonly<Record<string, unknown>> | undefined,
  ): void;
}

export class NoopLogger implements Logger {
  log(
    level: LogLevel,
    message: string,
    fields?: Readonly<Record<string, unknown>> | undefined,
  ): void {
    // Intencionalmente vacío para ejecuciones sin salida de trazas.
    void level;
    void message;
    void fields;
  }
}

const SENSITIVE_KEY_NAMES = new Set([
  'token',
  'accesstoken',
  'refreshtoken',
  'password',
  'pw',
  'secret',
  'mui',
  'mobileuserid',
  'ah',
  'authhash',
  'authorization',
  'cookie',
  'setcookie',
  'plate',
  'platenumber',
  'pan',
  'cvv',
  'cardnumber',
  'dsmerchantparameters',
  'dssignature',
  'signature',
  'iban',
  'nif',
  'dni',
  'email',
  'phone',
  'mobile',
  'address',
  'apikey',
  'bearer',
  'credential',
  'lat',
  'lon',
  'lng',
  'latitude',
  'longitude',
  'coordinates',
]);

function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (SENSITIVE_KEY_NAMES.has(normalized)) {
    return true;
  }
  return (
    normalized.includes('token') ||
    normalized.includes('password') ||
    normalized.includes('secret') ||
    normalized.includes('cookie') ||
    normalized.includes('signature') ||
    normalized.includes('credential') ||
    normalized.includes('apikey') ||
    normalized.includes('cardnumber') ||
    normalized.includes('platenumber')
  );
}

function sanitizeErrorMessage(message: string): string {
  return message.replace(/https?:\/\/[^\s]+/gi, (match) => {
    try {
      const parsed = new URL(match);
      return `${parsed.origin}${parsed.pathname}`;
    } catch {
      return '[REDACTED_URL]';
    }
  });
}

function createSafeRecord(): Record<string, unknown> {
  return Object.create(null) as Record<string, unknown>;
}

function setSafeProperty(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function redactValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
  }

  if (value instanceof Error) {
    const out = createSafeRecord();
    setSafeProperty(out, 'name', value.name);
    setSafeProperty(out, 'message', sanitizeErrorMessage(value.message));
    return out;
  }

  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, seen));
  }

  if (typeof Headers !== 'undefined' && value instanceof Headers) {
    const out = createSafeRecord();
    value.forEach((headerVal, headerKey) => {
      setSafeProperty(
        out,
        headerKey,
        isSensitiveKey(headerKey) ? '[REDACTED]' : headerVal,
      );
    });
    return out;
  }

  if (value instanceof Map) {
    const entries: unknown[] = [];
    for (const [k, v] of value.entries()) {
      const keyStr = typeof k === 'string' ? k : '';
      entries.push([
        k,
        keyStr.length > 0 && isSensitiveKey(keyStr)
          ? '[REDACTED]'
          : redactValue(v, seen),
      ]);
    }
    return entries;
  }

  if (value instanceof Set) {
    return Array.from(value.values()).map((item) => redactValue(item, seen));
  }

  const out = createSafeRecord();
  for (const key of Object.keys(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc) {
      continue;
    }
    if (isSensitiveKey(key)) {
      setSafeProperty(out, key, '[REDACTED]');
      continue;
    }
    if (!('value' in desc)) {
      setSafeProperty(out, key, '[Getter]');
      continue;
    }
    setSafeProperty(out, key, redactValue(desc.value, seen));
  }
  return out;
}

/** Redacta claves sensibles (tokens, contraseñas, mui, matrículas, coordenadas, Redsys y pago) de forma segura para logs. */
export function redactSensitiveFields(
  fields: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const seen = new WeakSet<object>();
  seen.add(fields);
  const result = createSafeRecord();
  for (const key of Object.keys(fields)) {
    const desc = Object.getOwnPropertyDescriptor(fields, key);
    if (!desc) {
      continue;
    }
    if (isSensitiveKey(key)) {
      setSafeProperty(result, key, '[REDACTED]');
      continue;
    }
    if (!('value' in desc)) {
      setSafeProperty(result, key, '[Getter]');
      continue;
    }
    setSafeProperty(result, key, redactValue(desc.value, seen));
  }
  return result;
}
