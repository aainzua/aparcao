import { isoDateTimeSchema, type IsoDateTime } from '../contracts/primitives';
import { SdkError } from '../errors';

export interface Clock {
  nowMs(): number;
  nowIso(): IsoDateTime;
}

export class SystemClock implements Clock {
  nowMs(): number {
    return Date.now();
  }

  nowIso(): IsoDateTime {
    return new Date(this.nowMs()).toISOString();
  }
}

function parseIsoOrMs(value: IsoDateTime | number): number {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new SdkError('VALIDATION_ERROR', 'Clock timestamp must be a finite number');
    }
    return Math.trunc(value);
  }
  const parsedIso = isoDateTimeSchema.safeParse(value);
  if (!parsedIso.success) {
    throw new SdkError('VALIDATION_ERROR', `Invalid ISO datetime for clock: ${value}`);
  }
  return Date.parse(parsedIso.data);
}

/** Reloj determinista controlable para sandbox y pruebas. */
export class MutableClock implements Clock {
  private currentMs: number;

  constructor(initialIsoOrMs: IsoDateTime | number = '2026-12-06T12:00:00.000Z') {
    this.currentMs = parseIsoOrMs(initialIsoOrMs);
  }

  nowMs(): number {
    return this.currentMs;
  }

  nowIso(): IsoDateTime {
    return new Date(this.currentMs).toISOString();
  }

  advanceBySeconds(seconds: number): void {
    if (!Number.isFinite(seconds)) {
      throw new SdkError('VALIDATION_ERROR', 'advanceBySeconds requires a finite number');
    }
    this.currentMs += Math.trunc(seconds * 1000);
  }

  setNow(isoOrMs: IsoDateTime | number): void {
    this.currentMs = parseIsoOrMs(isoOrMs);
  }
}
