import { z } from 'zod';
import {
  integrationModeSchema,
  isoDateTimeSchema,
  moneySchema,
  runtimeEnvironmentSchema,
  sdkErrorCodeSchema,
  vehicleRefSchema,
} from './primitives';
import {
  externalActionSchema,
  parkingReceiptSchema,
  parkingSessionSchema,
  paymentStatusSchema,
  quoteBreakdownSchema,
  sessionStatusSchema,
  tariffOptionSchema,
  timeStepOptionSchema,
} from './session';

export const parkingIntentSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('start'),
    zoneRef: z.string().min(1),
    tariffRef: z.string().min(1).optional(),
    vehicle: vehicleRefSchema,
    durationSeconds: z.number().int().positive().optional(),
    spaceId: z.string().min(1).optional(),
  }),
  z.object({
    kind: z.literal('extend'),
    ticketRef: z.string().min(1),
    vehicle: vehicleRefSchema,
    durationSeconds: z.number().int().positive(),
  }),
  z.object({
    kind: z.literal('stop'),
    ticketRef: z.string().min(1),
    vehicle: vehicleRefSchema,
  }),
  z.object({
    kind: z.literal('cancel-notice'),
    noticeRef: z.string().min(1),
    vehicle: vehicleRefSchema.optional(),
  }),
]);
export type ParkingIntent = z.infer<typeof parkingIntentSchema>;

export const preparedProvenanceSchema = z.object({
  environment: runtimeEnvironmentSchema,
  providerId: z.string().min(1),
  cityId: z.string().min(1),
  bindingId: z.string().min(1).optional(),
  providerMode: integrationModeSchema,
  adapterVersion: z.string().min(1),
  preparedAt: isoDateTimeSchema,
});
export type PreparedProvenance = z.infer<typeof preparedProvenanceSchema>;

export const preparedOperationSchema = z.object({
  operationId: z.string().min(1),
  intent: parkingIntentSchema,
  expiresAt: isoDateTimeSchema.optional(),
  quote: quoteBreakdownSchema.optional(),
  timeSteps: z.array(timeStepOptionSchema).min(1).optional(),
  accumulated: z
    .object({
      durationSeconds: z.number().int().nonnegative(),
      amount: moneySchema,
    })
    .optional(),
  availableTariffs: z.array(tariffOptionSchema).min(1).optional(),
  providerAuthorizationRef: z.string().min(1).optional(),
  provenance: preparedProvenanceSchema.optional(),
});
export type PreparedOperation = z.infer<typeof preparedOperationSchema>;

export const confirmRequestSchema = z.object({
  prepared: preparedOperationSchema,
  selectedStep: timeStepOptionSchema.optional(),
});
export type ConfirmRequest = z.infer<typeof confirmRequestSchema>;

export const parkingOutcomeSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('confirmed'),
    session: parkingSessionSchema.optional(),
    providerRef: z.string().min(1).optional(),
    receipt: parkingReceiptSchema.optional(),
  }),
  z.object({
    kind: z.literal('action_required'),
    action: externalActionSchema,
  }),
  z.object({
    kind: z.literal('pending'),
    providerRef: z.string().min(1).optional(),
  }),
  z.object({
    kind: z.literal('unknown'),
    providerRef: z.string().min(1).optional(),
  }),
  z.object({
    kind: z.literal('rejected'),
    code: sdkErrorCodeSchema,
    message: z.string().min(1),
    providerCode: z.string().min(1).optional(),
  }),
]);
export type ParkingOutcome = z.infer<typeof parkingOutcomeSchema>;

export const operationLookupSchema = z.object({
  operationId: z.string().min(1),
  providerRef: z.string().min(1).optional(),
  vehicle: vehicleRefSchema.optional(),
});
export type OperationLookup = z.infer<typeof operationLookupSchema>;

export const historyRequestSchema = z.object({
  vehicle: vehicleRefSchema.optional(),
  days: z.number().int().positive().optional(),
  limit: z.number().int().positive().optional(),
});
export type HistoryRequest = z.infer<typeof historyRequestSchema>;

export const receiptRequestSchema = z.object({
  sessionId: z.string().min(1).optional(),
  providerTicketRef: z.string().min(1),
});
export type ReceiptRequest = z.infer<typeof receiptRequestSchema>;

export const operationReconciliationContextSchema = z.object({
  sessionId: z.string().min(1).optional(),
  zoneRef: z.string().min(1).optional(),
  tariffRef: z.string().min(1).optional(),
  expectedAmount: moneySchema.optional(),
  expectedRefund: moneySchema.optional(),
  expectedDurationSeconds: z.number().int().positive().optional(),
  expectedEndAt: isoDateTimeSchema.optional(),
  previousConfirmedEndAt: isoDateTimeSchema.optional(),
  previousProviderOperationRef: z.string().min(1).optional(),
  sessionStartedAt: isoDateTimeSchema.optional(),
  preparedOperationId: z.string().min(1).optional(),
  preparedAt: isoDateTimeSchema.optional(),
  preparedExpiresAt: isoDateTimeSchema.optional(),
  confirmAttemptedAt: isoDateTimeSchema.optional(),
  previousPaidMinorUnits: z.number().int().nonnegative().optional(),
  providerAuthorizationRef: z.string().min(1).optional(),
  providerMode: integrationModeSchema.optional(),
  requiresManualReview: z.boolean().optional(),
  safeToRetry: z.boolean().optional(),
  previewOnly: z.boolean().optional(),
  lastErrorCode: sdkErrorCodeSchema.optional(),
  lastErrorMessage: z.string().min(1).optional(),
  pendingAction: externalActionSchema.optional(),
  pendingCommit: z
    .object({
      status: sessionStatusSchema,
      paymentStatus: paymentStatusSchema,
      session: parkingSessionSchema,
      safeToRetry: z.boolean(),
      requiresManualReview: z.boolean(),
      resolution: z
        .enum([
          'reconciled_confirmed',
          'reconciled_rejected',
          'reconciled_not_executed',
          'still_action_required',
          'still_unknown',
        ])
        .optional(),
      providerRef: z.string().min(1).optional(),
      pendingAction: externalActionSchema.optional(),
    })
    .optional(),
});
export type OperationReconciliationContext = z.infer<
  typeof operationReconciliationContextSchema
>;

export const operationRecordSchema = z.object({
  id: z.string().min(1),
  idempotencyKey: z.string().min(1),
  intentHash: z.string().min(1),
  intent: parkingIntentSchema,
  cityId: z.string().min(1),
  providerId: z.string().min(1),
  environment: runtimeEnvironmentSchema,
  status: sessionStatusSchema,
  paymentStatus: paymentStatusSchema,
  correlationId: z.string().min(1),
  providerRef: z.string().min(1).optional(),
  revision: z.number().int().nonnegative().optional(),
  reconciliation: operationReconciliationContextSchema.optional(),
  createdAt: isoDateTimeSchema,
  updatedAt: isoDateTimeSchema,
});
export type OperationRecord = z.infer<typeof operationRecordSchema>;
