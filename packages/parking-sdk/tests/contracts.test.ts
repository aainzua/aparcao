import { describe, expect, it } from 'vitest';
import {
  boundsSchema,
  confirmRequestSchema,
  externalActionSchema,
  freeSpaceSchema,
  isoDateTimeSchema,
  moneySchema,
  normalizePlate,
  parkingIntentSchema,
  parkingNoticeSchema,
  parkingOutcomeSchema,
  parkingSegmentSchema,
  parkingSessionSchema,
  parkingZoneSchema,
  preparedOperationSchema,
  providerDescriptorSchema,
  settlementSchema,
  timeStepOptionSchema,
  vehicleRefSchema,
} from '../src/index';
import {
  barcelonaActiveSession,
  barcelonaEndedSession,
  barcelonaReleasedSettlement,
  barcelonaStartIntent,
  madridCancelNoticeIntent,
  madridParkingSegment,
  madridPreparedOperation,
  madridVehicle,
  zaragozaActiveSession,
  zaragozaDescriptor,
  zaragozaEsroZone,
  zaragozaFreeSpace,
  zaragozaNotice,
  zaragozaRedsysAction,
  zaragozaStartPrepared,
  zaragozaStopPrepared,
  zaragozaUnknownOutcome,
} from './fixtures';

describe('@aparcao/parking-sdk v1 contracts', () => {
  it('validates Zaragoza OPS fixtures (timeSteps, stop refund, Redsys form_post, free spaces, notices)', () => {
    expect(providerDescriptorSchema.parse(zaragozaDescriptor)).toEqual(zaragozaDescriptor);
    expect(parkingZoneSchema.parse(zaragozaEsroZone)).toEqual(zaragozaEsroZone);
    expect(preparedOperationSchema.parse(zaragozaStartPrepared)).toEqual(zaragozaStartPrepared);
    expect(preparedOperationSchema.parse(zaragozaStopPrepared)).toEqual(zaragozaStopPrepared);
    expect(parkingSessionSchema.parse(zaragozaActiveSession)).toEqual(zaragozaActiveSession);
    expect(externalActionSchema.parse(zaragozaRedsysAction)).toEqual(zaragozaRedsysAction);
    expect(freeSpaceSchema.parse(zaragozaFreeSpace)).toEqual(zaragozaFreeSpace);
    expect(parkingNoticeSchema.parse(zaragozaNotice)).toEqual(zaragozaNotice);
    expect(parkingOutcomeSchema.parse(zaragozaUnknownOutcome)).toEqual(zaragozaUnknownOutcome);

    const confirmReq = confirmRequestSchema.parse({
      prepared: zaragozaStartPrepared,
      selectedStep: zaragozaStartPrepared.timeSteps?.[1],
    });
    expect(confirmReq.selectedStep?.durationSeconds).toBe(3600);
  });

  it('validates Barcelona Start & Stop fixtures (no durationSeconds, maxEndAt, hold release)', () => {
    const intent = parkingIntentSchema.parse(barcelonaStartIntent);
    expect(intent.kind).toBe('start');
    if (intent.kind === 'start') {
      expect(intent.durationSeconds).toBeUndefined();
    }

    const active = parkingSessionSchema.parse(barcelonaActiveSession);
    expect(active.confirmedEndAt).toBeUndefined();
    expect(active.maxEndAt).toBe('2026-12-06T13:00:00+01:00');
    expect(active.paymentStatus).toBe('PREAUTHORIZED');

    expect(settlementSchema.parse(barcelonaReleasedSettlement)).toEqual(
      barcelonaReleasedSettlement,
    );
    const ended = parkingSessionSchema.parse(barcelonaEndedSession);
    expect(ended.status).toBe('ENDED');
    expect(ended.paymentStatus).toBe('HOLD_RELEASED');
  });

  it('validates Madrid CIM fixtures (ECO badge, authorization ref, cancel-notice, segment capacity)', () => {
    expect(vehicleRefSchema.parse(madridVehicle)).toEqual(madridVehicle);
    expect(preparedOperationSchema.parse(madridPreparedOperation)).toEqual(
      madridPreparedOperation,
    );
    expect(parkingIntentSchema.parse(madridCancelNoticeIntent)).toEqual(
      madridCancelNoticeIntent,
    );
    expect(parkingSegmentSchema.parse(madridParkingSegment)).toEqual(madridParkingSegment);
  });

  it('supports partial capabilities and empty capability maps in providerDescriptorSchema', () => {
    const minimal = providerDescriptorSchema.parse({
      providerId: 'external-fallback',
      adapterVersion: '0.1.0',
      mode: 'external',
      authMethod: 'external_only',
      flows: ['prepaid'],
      capabilities: {},
      supportsNativeIdempotency: false,
    });
    expect(minimal.capabilities).toEqual({});

    const subset = providerDescriptorSchema.parse({
      providerId: 'sandbox',
      adapterVersion: '0.1.0',
      mode: 'sandbox',
      authMethod: 'none',
      flows: ['prepaid-with-refund'],
      capabilities: {
        START: 'verified',
        STOP_PREVIEW: 'proposed',
      },
      supportsNativeIdempotency: true,
    });
    expect(subset.capabilities.START).toBe('verified');
    expect(subset.capabilities.CANCEL_NOTICE).toBeUndefined();
  });

  it('rejects invalid primitives, bounds, dates, URLs, time steps and capabilities', () => {
    expect(moneySchema.safeParse({ minorUnits: -1, currency: 'EUR' }).success).toBe(false);
    expect(moneySchema.safeParse({ minorUnits: 12.5, currency: 'EUR' }).success).toBe(false);
    expect(moneySchema.safeParse({ minorUnits: 100, currency: 'USD' }).success).toBe(false);

    expect(isoDateTimeSchema.safeParse('2026-12-06T12:00:00').success).toBe(false);
    expect(isoDateTimeSchema.safeParse('not-a-date').success).toBe(false);

    expect(boundsSchema.safeParse([-0.8, 41.6, -0.9, 41.7]).success).toBe(false);
    expect(boundsSchema.safeParse([-0.9, 41.7, -0.8, 41.6]).success).toBe(false);

    expect(vehicleRefSchema.safeParse({ plate: '   ', country: 'ES' }).success).toBe(false);
    expect(vehicleRefSchema.safeParse({ plate: '1234ABC', country: 'es' }).success).toBe(false);

    expect(
      providerDescriptorSchema.safeParse({
        ...zaragozaDescriptor,
        capabilities: { UNKNOWN_CAP: 'proposed' },
      }).success,
    ).toBe(false);

    expect(
      externalActionSchema.safeParse({
        kind: 'redirect',
        url: 'not-a-valid-url',
        allowedHost: 'sis.redsys.es',
        purpose: 'recharge',
      }).success,
    ).toBe(false);

    expect(
      timeStepOptionSchema.safeParse({
        durationSeconds: 0,
        endAt: '2026-12-06T13:00:00+01:00',
        cost: { minorUnits: 50, currency: 'EUR' },
      }).success,
    ).toBe(false);
  });

  it('normalizes license plates consistently', () => {
    expect(normalizePlate('  1234 - abc ')).toBe('1234ABC');
    expect(normalizePlate('z-1234 ab')).toBe('Z1234AB');
  });
});
