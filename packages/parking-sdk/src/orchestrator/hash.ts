import type { ParkingIntent } from '../contracts/operations';
import { normalizePlate, type VehicleRef } from '../contracts/primitives';
import type { TimeStepOption } from '../contracts/session';

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const SHA256_INIT = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

function encodeUtf8(input: string): Uint8Array {
  if (typeof TextEncoder === 'function') {
    return new TextEncoder().encode(input);
  }

  const bytes: number[] = [];
  for (let i = 0; i < input.length; i += 1) {
    let code = input.charCodeAt(i);
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        code = 0x10000 + (((code - 0xd800) << 10) | (next - 0xdc00));
        bytes.push(
          0xf0 | (code >> 18),
          0x80 | ((code >> 12) & 0x3f),
          0x80 | ((code >> 6) & 0x3f),
          0x80 | (code & 0x3f),
        );
      } else {
        bytes.push(0xef, 0xbf, 0xbd);
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes.push(0xef, 0xbf, 0xbd);
    } else {
      bytes.push(
        0xe0 | (code >> 12),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return Uint8Array.from(bytes);
}

/** Implementación pura de SHA-256 compatible con React Native sin dependencias `node:*`. */
export function sha256Hex(input: string): string {
  const bytes = encodeUtf8(input);
  const bitLenHi = Math.floor((bytes.length * 8) / 0x100000000);
  const bitLenLo = (bytes.length * 8) >>> 0;

  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;

  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, bitLenHi, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

  const hash = new Uint32Array(SHA256_INIT);
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = hash[0]!;
    let b = hash[1]!;
    let c = hash[2]!;
    let d = hash[3]!;
    let e = hash[4]!;
    let f = hash[5]!;
    let g = hash[6]!;
    let h = hash[7]!;

    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    hash[0] = (hash[0]! + a) >>> 0;
    hash[1] = (hash[1]! + b) >>> 0;
    hash[2] = (hash[2]! + c) >>> 0;
    hash[3] = (hash[3]! + d) >>> 0;
    hash[4] = (hash[4]! + e) >>> 0;
    hash[5] = (hash[5]! + f) >>> 0;
    hash[6] = (hash[6]! + g) >>> 0;
    hash[7] = (hash[7]! + h) >>> 0;
  }

  let hex = '';
  for (let i = 0; i < hash.length; i += 1) {
    hex += hash[i]!.toString(16).padStart(8, '0');
  }
  return hex;
}

function canonicalVehicle(vehicle: VehicleRef): Record<string, unknown> {
  const out: Record<string, unknown> = {
    country: vehicle.country.trim().toUpperCase(),
    plate: normalizePlate(vehicle.plate),
  };
  if (vehicle.environmentalBadge !== undefined) {
    out.environmentalBadge = vehicle.environmentalBadge;
  }
  return out;
}

function canonicalSortValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalSortValue(item));
  }
  const sorted: Record<string, unknown> = {};
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record).sort()) {
    const entry = record[key];
    if (entry !== undefined) {
      sorted[key] = canonicalSortValue(entry);
    }
  }
  return sorted;
}

/** Serializa una intención de aparcamiento normalizada con orden determinista de claves. */
export function canonicalizeIntent(
  intent: ParkingIntent,
  selectedStep?: TimeStepOption | undefined,
): string {
  let normalizedIntent: Record<string, unknown>;
  switch (intent.kind) {
    case 'start':
      normalizedIntent = {
        kind: intent.kind,
        zoneRef: intent.zoneRef.trim().toUpperCase(),
        vehicle: canonicalVehicle(intent.vehicle),
        ...(intent.tariffRef !== undefined ? { tariffRef: intent.tariffRef } : {}),
        ...(intent.durationSeconds !== undefined
          ? { durationSeconds: intent.durationSeconds }
          : {}),
        ...(intent.spaceId !== undefined ? { spaceId: intent.spaceId } : {}),
      };
      break;
    case 'extend':
      normalizedIntent = {
        kind: intent.kind,
        ticketRef: intent.ticketRef,
        vehicle: canonicalVehicle(intent.vehicle),
        durationSeconds: intent.durationSeconds,
      };
      break;
    case 'stop':
      normalizedIntent = {
        kind: intent.kind,
        ticketRef: intent.ticketRef,
        vehicle: canonicalVehicle(intent.vehicle),
      };
      break;
    case 'cancel-notice':
      normalizedIntent = {
        kind: intent.kind,
        noticeRef: intent.noticeRef,
        ...(intent.vehicle !== undefined
          ? { vehicle: canonicalVehicle(intent.vehicle) }
          : {}),
      };
      break;
  }

  const payload: Record<string, unknown> = {
    intent: normalizedIntent,
    ...(selectedStep !== undefined
      ? {
          selectedStep: {
            durationSeconds: selectedStep.durationSeconds,
            endAt: selectedStep.endAt,
            cost: {
              minorUnits: selectedStep.cost.minorUnits,
              currency: selectedStep.cost.currency,
            },
          },
        }
      : {}),
  };

  return JSON.stringify(canonicalSortValue(payload));
}

/** Calcula el hash SHA-256 determinista de una intención y tramo seleccionado. */
export function computeIntentHash(
  intent: ParkingIntent,
  selectedStep?: TimeStepOption | undefined,
): string {
  return `sha256:${sha256Hex(canonicalizeIntent(intent, selectedStep))}`;
}
