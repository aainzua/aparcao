import type { ParkingIntent } from '../contracts/operations';
import type { ParkingSession, SessionStatus } from '../contracts/session';
import { SdkError } from '../errors';
import {
  PENDING_OPERATION_STATUSES,
  TERMINAL_OPERATION_STATUSES,
} from '../ports/storage';

export const OPERATION_TRANSITIONS: Readonly<
  Record<SessionStatus, readonly SessionStatus[]>
> = Object.freeze({
  CREATED: ['PREPARING', 'PREPARED', 'REJECTED'],
  PREPARING: [
    'PREPARED',
    'ACTION_REQUIRED',
    'ACTIVE',
    'ENDED',
    'EXPIRED',
    'REJECTED',
    'UNKNOWN',
  ],
  PREPARED: ['CONFIRM_PENDING', 'EXTEND_PENDING', 'STOP_PENDING', 'REJECTED', 'EXPIRED'],
  CONFIRM_PENDING: [
    'ACTIVE',
    'ENDED',
    'EXPIRED',
    'ACTION_REQUIRED',
    'REJECTED',
    'UNKNOWN',
  ],
  ACTION_REQUIRED: [
    'CONFIRM_PENDING',
    'EXTEND_PENDING',
    'STOP_PENDING',
    'ACTIVE',
    'ENDED',
    'EXPIRED',
    'REJECTED',
    'UNKNOWN',
  ],
  ACTIVE: ['EXTEND_PENDING', 'STOP_PENDING', 'ENDED', 'EXPIRED'],
  EXTEND_PENDING: [
    'ACTIVE',
    'ENDED',
    'EXPIRED',
    'ACTION_REQUIRED',
    'REJECTED',
    'UNKNOWN',
  ],
  STOP_PENDING: [
    'ENDED',
    'ACTIVE',
    'EXPIRED',
    'ACTION_REQUIRED',
    'REJECTED',
    'UNKNOWN',
  ],
  UNKNOWN: ['ACTIVE', 'ENDED', 'EXPIRED', 'REJECTED', 'ACTION_REQUIRED'],
  ENDED: [],
  EXPIRED: [],
  REJECTED: [],
});

export const PRE_CONFIRM_OPERATION_STATUSES: readonly SessionStatus[] = Object.freeze([
  'CREATED',
  'PREPARING',
  'PREPARED',
]);

export interface TransitionValidationOptions {
  readonly allowSame?: boolean | undefined;
}

/** Comprueba si una transición de estado de operación está permitida por la máquina de estados. */
export function canTransitionOperationStatus(
  from: SessionStatus,
  to: SessionStatus,
  options?: TransitionValidationOptions | undefined,
): boolean {
  if (from === to) {
    return options?.allowSame === true;
  }
  return OPERATION_TRANSITIONS[from].includes(to);
}

/** Lanza CONFLICT si una transición de estado de operación no es válida. */
export function assertValidOperationStatusTransition(
  from: SessionStatus,
  to: SessionStatus,
  operationId: string,
  options?: TransitionValidationOptions | undefined,
): void {
  if (!canTransitionOperationStatus(from, to, options)) {
    throw new SdkError(
      'CONFLICT',
      `Invalid operation status transition for "${operationId}": "${from}" -> "${to}"`,
    );
  }
}

export function isPreConfirmOperationStatus(status: SessionStatus): boolean {
  return PRE_CONFIRM_OPERATION_STATUSES.includes(status);
}

export function isPendingOperationStatus(status: SessionStatus): boolean {
  return PENDING_OPERATION_STATUSES.includes(status);
}

export function isTerminalOperationStatus(status: SessionStatus): boolean {
  return TERMINAL_OPERATION_STATUSES.includes(status);
}

export function pendingStatusForIntent(
  intent: ParkingIntent,
): 'CONFIRM_PENDING' | 'EXTEND_PENDING' | 'STOP_PENDING' {
  switch (intent.kind) {
    case 'start':
    case 'cancel-notice':
      return 'CONFIRM_PENDING';
    case 'extend':
      return 'EXTEND_PENDING';
    case 'stop':
      return 'STOP_PENDING';
  }
}

export function confirmedStatusForIntent(
  intent: ParkingIntent,
  session?: ParkingSession | undefined,
): SessionStatus {
  if (intent.kind === 'stop' || intent.kind === 'cancel-notice') {
    return 'ENDED';
  }
  if (
    session !== undefined &&
    (session.status === 'ACTIVE' ||
      session.status === 'ENDED' ||
      session.status === 'EXPIRED')
  ) {
    return session.status;
  }
  return 'ACTIVE';
}
