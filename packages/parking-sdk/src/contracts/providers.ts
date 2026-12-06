import { z } from 'zod';
import type {
  FreeSpace,
  FreeSpacesRequest,
  ParkingMeter,
  ParkingSegment,
  ParkingZone,
} from './geography';
import type {
  ConfirmRequest,
  HistoryRequest,
  OperationLookup,
  ParkingIntent,
  ParkingOutcome,
  PreparedOperation,
  ReceiptRequest,
} from './operations';
import {
  type Bounds,
  capabilitySchema,
  evidenceLevelSchema,
  type IntegrationMode,
  integrationModeSchema,
  isoDateTimeSchema,
  type Money,
  parkingFlowSchema,
  providerAuthMethodSchema,
  runtimeEnvironmentSchema,
  type VehicleRef,
} from './primitives';
import type {
  ExternalAction,
  HistoryEntry,
  ParkingNotice,
  ParkingReceipt,
  ParkingSession,
} from './session';

export const providerDescriptorSchema = z.object({
  providerId: z.string().min(1),
  adapterVersion: z.string().min(1),
  mode: integrationModeSchema,
  authMethod: providerAuthMethodSchema,
  flows: z.array(parkingFlowSchema).min(1),
  capabilities: z.partialRecord(capabilitySchema, evidenceLevelSchema),
  supportsNativeIdempotency: z.boolean(),
});
export type ProviderDescriptor = z.infer<typeof providerDescriptorSchema>;

export const providerBindingSchema = z.object({
  id: z.string().min(1),
  cityId: z.string().min(1),
  zoneIds: z.array(z.string().min(1)).optional(),
  providerId: z.string().min(1),
  mode: integrationModeSchema,
  environment: runtimeEnvironmentSchema,
  enabled: z.boolean(),
  newSessionsEnabled: z.boolean(),
  extensionsEnabled: z.boolean(),
  queriesEnabled: z.boolean(),
  minimumSdkVersion: z
    .string()
    .regex(
      /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/,
    ),
  validFrom: isoDateTimeSchema,
  validUntil: isoDateTimeSchema.optional(),
});
export type ProviderBinding = z.infer<typeof providerBindingSchema>;

export interface Context {
  readonly cityId: string;
  readonly providerId: string;
  readonly correlationId: string;
  readonly signal?: AbortSignal | undefined;
}

export interface MutationContext extends Context {
  readonly operationId: string;
  readonly idempotencyKey: string;
}

/** Proveedor cartográfico independiente del proveedor transaccional. */
export interface ParkingMapProvider {
  readonly id: string;
  getZones(
    cityId: string,
    bounds?: Bounds | undefined,
    signal?: AbortSignal | undefined,
  ): Promise<ParkingZone[]>;
  getSegments?(
    cityId: string,
    bounds: Bounds,
    signal?: AbortSignal | undefined,
  ): Promise<ParkingSegment[]>;
  getMeters?(
    cityId: string,
    bounds: Bounds,
    signal?: AbortSignal | undefined,
  ): Promise<ParkingMeter[]>;
}

/** Proveedor transaccional unificado sobre prepare/confirm y capacidades declarativas. */
export interface ParkingProvider {
  readonly id: string;
  readonly mode: IntegrationMode;
  readonly adapterVersion: string;

  describe(ctx: Context): Promise<ProviderDescriptor>;
  prepare(
    intent: ParkingIntent,
    ctx: Context,
  ): Promise<PreparedOperation | ParkingOutcome>;
  confirm(req: ConfirmRequest, ctx: MutationContext): Promise<ParkingOutcome>;

  getActiveSessions?(vehicle: VehicleRef, ctx: Context): Promise<ParkingSession[]>;
  lookupOperation?(req: OperationLookup, ctx: Context): Promise<ParkingOutcome>;
  getHistory?(req: HistoryRequest, ctx: Context): Promise<HistoryEntry[]>;
  getReceipt?(req: ReceiptRequest, ctx: Context): Promise<ParkingReceipt>;

  getBalance?(ctx: Context): Promise<Money>;
  startRecharge?(amount: Money, ctx: MutationContext): Promise<ExternalAction>;
  getProviderVehicles?(ctx: Context): Promise<VehicleRef[]>;
  syncProviderVehicles?(
    vehicles: VehicleRef[],
    ctx: MutationContext,
  ): Promise<void>;
  getFreeSpaces?(req: FreeSpacesRequest, ctx: Context): Promise<FreeSpace[]>;
  listNotices?(vehicle: VehicleRef, ctx: Context): Promise<ParkingNotice[]>;
}
