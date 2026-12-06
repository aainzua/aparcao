import type { ExternalAction } from '../contracts/session';
import { SdkError } from '../errors';

export interface ExternalNavigator {
  open(action: ExternalAction): Promise<void>;
}

/** Valida que una acción externa usa HTTPS y coincide exactamente con su host permitido. */
export function assertExternalActionSafe(action: ExternalAction): URL {
  let parsed: URL;
  try {
    parsed = new URL(action.url);
  } catch (error) {
    throw new SdkError('VALIDATION_ERROR', `Invalid external action URL: ${action.url}`, {
      cause: error,
    });
  }

  if (parsed.protocol !== 'https:') {
    throw new SdkError(
      'VALIDATION_ERROR',
      `External actions must use HTTPS (received "${parsed.protocol}")`,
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
  'plate',
  'pan',
  'cvv',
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
    normalized.includes('secret')
  );
}

function redactValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = isSensitiveKey(k) ? '[REDACTED]' : redactValue(v);
    }
    return out;
  }
  return value;
}

/** Redacta claves sensibles (tokens, contraseñas, mui, matrículas, coordenadas y pago) para logs. */
export function redactSensitiveFields(
  fields: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    result[key] = isSensitiveKey(key) ? '[REDACTED]' : redactValue(value);
  }
  return result;
}
