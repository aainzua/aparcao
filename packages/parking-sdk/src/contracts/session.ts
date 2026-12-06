import { z } from 'zod';
import {
  integrationModeSchema,
  isoDateTimeSchema,
  moneySchema,
  parkingFlowSchema,
  parkingRightSchema,
  runtimeEnvironmentSchema,
  vehicleRefSchema,
} from './primitives';

export const tariffOptionSchema = z.object({
  tariffRef: z.string().min(1),
  code: z.string().min(1),
  label: z.string().min(1),
  right: parkingRightSchema,
  refundable: z.boolean(),
});
export type TariffOption = z.infer<typeof tariffOptionSchema>;

export const timeStepOptionSchema = z.object({
  durationSeconds: z.number().int().positive(),
  endAt: isoDateTimeSchema,
  cost: moneySchema,
});
export type TimeStepOption = z.infer<typeof timeStepOptionSchema>;

export const quoteBreakdownSchema = z.object({
  base: moneySchema,
  total: moneySchema,
  fee: moneySchema.optional(),
  tax: moneySchema.optional(),
  refund: moneySchema.optional(),
});
export type QuoteBreakdown = z.infer<typeof quoteBreakdownSchema>;

export const paymentStatusSchema = z.enum([
  'NOT_REQUIRED',
  'BALANCE_DEDUCTED',
  'PREAUTHORIZED',
  'HOLD_RELEASED',
  'PENDING',
  'CAPTURED',
  'SETTLED',
  'REFUND_PENDING',
  'REFUNDED',
  'FAILED',
  'UNKNOWN',
]);
export type PaymentStatus = z.infer<typeof paymentStatusSchema>;

export const sessionStatusSchema = z.enum([
  'CREATED',
  'PREPARING',
  'PREPARED',
  'CONFIRM_PENDING',
  'ACTION_REQUIRED',
  'ACTIVE',
  'EXTEND_PENDING',
  'STOP_PENDING',
  'ENDED',
  'EXPIRED',
  'REJECTED',
  'UNKNOWN',
]);
export type SessionStatus = z.infer<typeof sessionStatusSchema>;

export const settlementSchema = z.object({
  authorizedAmount: moneySchema.optional(),
  capturedAmount: moneySchema.optional(),
  settledAmount: moneySchema.optional(),
  refundedAmount: moneySchema.optional(),
  releasedHoldAmount: moneySchema.optional(),
  providerPaymentRef: z.string().min(1).optional(),
  updatedAt: isoDateTimeSchema,
});
export type Settlement = z.infer<typeof settlementSchema>;

export const parkingSessionSchema = z.object({
  id: z.string().min(1),
  cityId: z.string().min(1),
  providerId: z.string().min(1),
  adapterVersion: z.string().min(1),
  mode: integrationModeSchema,
  environment: runtimeEnvironmentSchema,
  flow: parkingFlowSchema,
  status: sessionStatusSchema,
  paymentStatus: paymentStatusSchema,
  vehicle: vehicleRefSchema,
  zoneRef: z.string().min(1),
  zoneLabel: z.string().min(1).optional(),
  tariffRef: z.string().min(1).optional(),
  startedAt: isoDateTimeSchema,
  confirmedEndAt: isoDateTimeSchema.optional(),
  maxEndAt: isoDateTimeSchema.optional(),
  endedAt: isoDateTimeSchema.optional(),
  extensionPermitted: z.boolean().optional(),
  refundable: z.boolean().optional(),
  providerTicketRef: z.string().min(1).optional(),
  providerOperationRef: z.string().min(1).optional(),
  settlement: settlementSchema.optional(),
  lastSyncedAt: isoDateTimeSchema,
});
export type ParkingSession = z.infer<typeof parkingSessionSchema>;

export const parkingReceiptSchema = z.object({
  receiptId: z.string().min(1),
  sessionId: z.string().min(1).optional(),
  providerReference: z.string().min(1),
  issuedAt: isoDateTimeSchema,
  total: moneySchema,
  tax: moneySchema.optional(),
  items: z
    .array(
      z.object({
        label: z.string().min(1),
        amount: moneySchema,
      }),
    )
    .min(1),
  providerName: z.string().min(1).optional(),
});
export type ParkingReceipt = z.infer<typeof parkingReceiptSchema>;

export const parkingNoticeSchema = z.object({
  noticeRef: z.string().min(1),
  vehicle: vehicleRefSchema,
  zoneRef: z.string().min(1).optional(),
  issuedAt: isoDateTimeSchema,
  amount: moneySchema,
  cancellable: z.boolean(),
  reason: z.string().min(1).optional(),
  deadlineAt: isoDateTimeSchema.optional(),
});
export type ParkingNotice = z.infer<typeof parkingNoticeSchema>;

export const historyEntrySchema = z.object({
  id: z.string().min(1),
  operationType: z.enum(['start', 'extend', 'stop', 'cancel-notice', 'recharge']),
  vehicle: vehicleRefSchema,
  zoneRef: z.string().min(1).optional(),
  startedAt: isoDateTimeSchema.optional(),
  endedAt: isoDateTimeSchema.optional(),
  amount: moneySchema,
  status: sessionStatusSchema,
  paymentStatus: paymentStatusSchema,
  providerRef: z.string().min(1).optional(),
});
export type HistoryEntry = z.infer<typeof historyEntrySchema>;

export const externalActionSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('redirect'),
    url: z.url(),
    allowedHost: z.string().min(1),
    purpose: z.enum(['checkout', 'recharge', 'oauth', 'official_app']),
  }),
  z.object({
    kind: z.literal('form_post'),
    url: z.url(),
    allowedHost: z.string().min(1),
    fields: z.record(z.string(), z.string()),
    purpose: z.enum(['recharge', 'checkout']),
  }),
]);
export type ExternalAction = z.infer<typeof externalActionSchema>;
