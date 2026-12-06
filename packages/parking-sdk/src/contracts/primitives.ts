import { z } from 'zod';

export const integrationModeSchema = z.enum(['sandbox', 'direct', 'proxy', 'external']);
export type IntegrationMode = z.infer<typeof integrationModeSchema>;

export const runtimeEnvironmentSchema = z.enum(['demo', 'dev-real', 'prod-real']);
export type RuntimeEnvironment = z.infer<typeof runtimeEnvironmentSchema>;

export const parkingFlowSchema = z.enum(['prepaid', 'prepaid-with-refund', 'start-stop']);
export type ParkingFlow = z.infer<typeof parkingFlowSchema>;

export const evidenceLevelSchema = z.enum([
  'documented',
  'functional',
  'historical',
  'proposed',
  'unknown',
  'verified',
]);
export type EvidenceLevel = z.infer<typeof evidenceLevelSchema>;

export const capabilitySchema = z.enum([
  'TIME_STEPS',
  'QUOTE',
  'START',
  'EXTEND',
  'STOP_PREVIEW',
  'STOP',
  'TICKET_LOOKUP',
  'OPERATION_LOOKUP',
  'RECEIPT',
  'BALANCE',
  'RECHARGE',
  'PROVIDER_VEHICLES',
  'FREE_SPACES',
  'LIST_NOTICES',
  'CANCEL_NOTICE',
  'EXTERNAL_CHECKOUT',
]);
export type Capability = z.infer<typeof capabilitySchema>;

export const isoDateTimeSchema = z.iso.datetime({ offset: true });
export type IsoDateTime = z.infer<typeof isoDateTimeSchema>;

export const moneySchema = z.object({
  minorUnits: z.number().int().nonnegative(),
  currency: z.literal('EUR'),
});
export type Money = z.infer<typeof moneySchema>;

export const coordinatesSchema = z.tuple([
  z.number().min(-180).max(180),
  z.number().min(-90).max(90),
]);
export type Coordinates = z.infer<typeof coordinatesSchema>;

export const boundsSchema = z
  .tuple([
    z.number().min(-180).max(180),
    z.number().min(-90).max(90),
    z.number().min(-180).max(180),
    z.number().min(-90).max(90),
  ])
  .refine(([west, south, east, north]) => west <= east && south <= north, {
    message: 'Bounds must satisfy west <= east and south <= north',
  });
export type Bounds = z.infer<typeof boundsSchema>;

export const vehicleRefSchema = z.object({
  plate: z.string().trim().min(1).max(20),
  country: z.string().regex(/^[A-Z]{2}$/),
  environmentalBadge: z.string().min(1).optional(),
});
export type VehicleRef = z.infer<typeof vehicleRefSchema>;

/** Normaliza una matrícula a mayúsculas sin espacios ni guiones. */
export function normalizePlate(plate: string): string {
  return plate.trim().toUpperCase().replace(/[\s-]+/g, '');
}

export const parkingRightSchema = z.enum([
  'visitor',
  'resident',
  'commercial_dum',
  'reduced_mobility',
  'other',
]);
export type ParkingRight = z.infer<typeof parkingRightSchema>;

export const providerAuthMethodSchema = z.enum([
  'none',
  'oauth_pkce',
  'credentials_session',
  'proxy_session',
  'external_only',
]);
export type ProviderAuthMethod = z.infer<typeof providerAuthMethodSchema>;

export const sdkErrorCodeSchema = z.enum([
  'UNSUPPORTED_CAPABILITY',
  'AUTH_REQUIRED',
  'INSUFFICIENT_BALANCE',
  'QUOTE_EXPIRED',
  'ZONE_UNKNOWN',
  'RATE_LIMITED',
  'OFFLINE',
  'OUTCOME_UNKNOWN',
  'VALIDATION_ERROR',
  'CONFLICT',
  'PROVIDER_ERROR',
]);
export type SdkErrorCode = z.infer<typeof sdkErrorCodeSchema>;

export const sdkErrorPayloadSchema = z.object({
  code: sdkErrorCodeSchema,
  message: z.string().min(1),
  retryable: z.boolean().optional(),
  providerCode: z.string().min(1).optional(),
});
export type SdkErrorPayload = z.infer<typeof sdkErrorPayloadSchema>;
