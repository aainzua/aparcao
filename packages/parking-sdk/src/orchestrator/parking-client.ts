import type { FreeSpace } from '../contracts/geography';
import type { OperationRecord, PreparedOperation } from '../contracts/operations';
import type { Money, RuntimeEnvironment, VehicleRef } from '../contracts/primitives';
import type { ParkingMapProvider, ProviderDescriptor } from '../contracts/providers';
import type {
  HistoryEntry,
  ParkingNotice,
  ParkingReceipt,
  ParkingSession,
  TimeStepOption,
} from '../contracts/session';
import { SdkError } from '../errors';
import type { SessionListFilter } from '../ports/storage';
import {
  ParkingOrchestrator,
  type CityProviderQueryRequest,
  type GetActiveSessionsRequest,
  type GetFreeSpacesRequest,
  type GetHistoryRequest,
  type GetReceiptRequest,
  type ListNoticesRequest,
  type OperationExecutionResult,
  type OperationReconciliationResult,
  type ParkingOrchestratorConfig,
  type PrepareOperationResult,
  type RecoverOperationsOptions,
  type StartRechargeRequest,
  type StartRechargeResult,
  type SyncProviderVehiclesRequest,
} from './parking-orchestrator';

export interface ParkingClientCommonOptions {
  readonly cityId: string;
  readonly preferredProviderId?: string | undefined;
  readonly preferredBindingId?: string | undefined;
  readonly correlationId?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface GetParkingOptionsRequest extends ParkingClientCommonOptions {
  readonly zoneRef: string;
  readonly vehicle: VehicleRef;
  readonly tariffRef?: string | undefined;
  readonly durationSeconds?: number | undefined;
  readonly spaceId?: string | undefined;
}

export type StartParkingRequest =
  | (GetParkingOptionsRequest & {
      readonly prepared?: undefined;
      readonly selectedStep?: TimeStepOption | undefined;
      readonly idempotencyKey?: string | undefined;
      readonly autoReconcileOnUnknown?: boolean | undefined;
    })
  | (ParkingClientCommonOptions & {
      readonly prepared: PreparedOperation;
      readonly selectedStep?: TimeStepOption | undefined;
      readonly idempotencyKey?: string | undefined;
      readonly autoReconcileOnUnknown?: boolean | undefined;
    });

export interface GetExtendOptionsRequest extends ParkingClientCommonOptions {
  readonly ticketRef: string;
  readonly vehicle: VehicleRef;
  readonly durationSeconds: number;
}

export type ExtendParkingRequest =
  | (GetExtendOptionsRequest & {
      readonly prepared?: undefined;
      readonly selectedStep?: TimeStepOption | undefined;
      readonly idempotencyKey?: string | undefined;
      readonly autoReconcileOnUnknown?: boolean | undefined;
    })
  | (ParkingClientCommonOptions & {
      readonly prepared: PreparedOperation;
      readonly selectedStep?: TimeStepOption | undefined;
      readonly idempotencyKey?: string | undefined;
      readonly autoReconcileOnUnknown?: boolean | undefined;
    });

export interface PreviewStopRequest extends ParkingClientCommonOptions {
  readonly ticketRef: string;
  readonly vehicle: VehicleRef;
}

export type StopParkingRequest =
  | (PreviewStopRequest & {
      readonly prepared?: undefined;
      readonly idempotencyKey?: string | undefined;
      readonly autoReconcileOnUnknown?: boolean | undefined;
    })
  | (ParkingClientCommonOptions & {
      readonly prepared: PreparedOperation;
      readonly idempotencyKey?: string | undefined;
      readonly autoReconcileOnUnknown?: boolean | undefined;
    });

export interface PreviewCancelNoticeRequest extends ParkingClientCommonOptions {
  readonly noticeRef: string;
  readonly vehicle?: VehicleRef | undefined;
}

export type CancelNoticeRequest =
  | (PreviewCancelNoticeRequest & {
      readonly prepared?: undefined;
      readonly idempotencyKey?: string | undefined;
      readonly autoReconcileOnUnknown?: boolean | undefined;
    })
  | (ParkingClientCommonOptions & {
      readonly prepared: PreparedOperation;
      readonly idempotencyKey?: string | undefined;
      readonly autoReconcileOnUnknown?: boolean | undefined;
    });

function assertPreparedKind(
  prepared: PreparedOperation,
  expectedKind: PreparedOperation['intent']['kind'],
): void {
  if (prepared.intent.kind !== expectedKind) {
    throw new SdkError(
      'VALIDATION_ERROR',
      `Expected prepared intent "${expectedKind}", received "${prepared.intent.kind}"`,
    );
  }
}

/** Fachada de alto nivel para la UI que encapsula resolución de proveedor, persistencia SQLite, anti-doble-pulsación y reconciliación. */
export class ParkingClient {
  readonly orchestrator: ParkingOrchestrator;

  constructor(config: ParkingOrchestratorConfig) {
    this.orchestrator = new ParkingOrchestrator(config);
  }

  getEnvironment(): RuntimeEnvironment {
    return this.orchestrator.getEnvironment();
  }

  getMapProvider(id: string): ParkingMapProvider | undefined {
    return this.orchestrator.getMapProvider(id);
  }

  describeProvider(req: CityProviderQueryRequest): Promise<ProviderDescriptor> {
    return this.orchestrator.describeProvider(req);
  }

  getParkingOptions(req: GetParkingOptionsRequest): Promise<PrepareOperationResult> {
    return this.orchestrator.prepareOperation({
      cityId: req.cityId,
      intent: {
        kind: 'start',
        zoneRef: req.zoneRef,
        vehicle: req.vehicle,
        ...(req.tariffRef !== undefined ? { tariffRef: req.tariffRef } : {}),
        ...(req.durationSeconds !== undefined
          ? { durationSeconds: req.durationSeconds }
          : {}),
        ...(req.spaceId !== undefined ? { spaceId: req.spaceId } : {}),
      },
      preferredProviderId: req.preferredProviderId,
      preferredBindingId: req.preferredBindingId,
      correlationId: req.correlationId,
      signal: req.signal,
    });
  }

  startParking(req: StartParkingRequest): Promise<OperationExecutionResult> {
    if (req.prepared !== undefined) {
      assertPreparedKind(req.prepared, 'start');
      return this.orchestrator.executeOperation({
        cityId: req.cityId,
        prepared: req.prepared,
        selectedStep: req.selectedStep,
        idempotencyKey: req.idempotencyKey,
        preferredProviderId: req.preferredProviderId,
        preferredBindingId: req.preferredBindingId,
        correlationId: req.correlationId,
        signal: req.signal,
        autoReconcileOnUnknown: req.autoReconcileOnUnknown,
      });
    }

    return this.orchestrator.executeOperation({
      cityId: req.cityId,
      intent: {
        kind: 'start',
        zoneRef: req.zoneRef,
        vehicle: req.vehicle,
        ...(req.tariffRef !== undefined ? { tariffRef: req.tariffRef } : {}),
        ...(req.durationSeconds !== undefined
          ? { durationSeconds: req.durationSeconds }
          : {}),
        ...(req.spaceId !== undefined ? { spaceId: req.spaceId } : {}),
      },
      selectedStep: req.selectedStep,
      idempotencyKey: req.idempotencyKey,
      preferredProviderId: req.preferredProviderId,
      preferredBindingId: req.preferredBindingId,
      correlationId: req.correlationId,
      signal: req.signal,
      autoReconcileOnUnknown: req.autoReconcileOnUnknown,
    });
  }

  getExtendOptions(req: GetExtendOptionsRequest): Promise<PrepareOperationResult> {
    return this.orchestrator.prepareOperation({
      cityId: req.cityId,
      intent: {
        kind: 'extend',
        ticketRef: req.ticketRef,
        vehicle: req.vehicle,
        durationSeconds: req.durationSeconds,
      },
      preferredProviderId: req.preferredProviderId,
      preferredBindingId: req.preferredBindingId,
      correlationId: req.correlationId,
      signal: req.signal,
    });
  }

  extendParking(req: ExtendParkingRequest): Promise<OperationExecutionResult> {
    if (req.prepared !== undefined) {
      assertPreparedKind(req.prepared, 'extend');
      return this.orchestrator.executeOperation({
        cityId: req.cityId,
        prepared: req.prepared,
        selectedStep: req.selectedStep,
        idempotencyKey: req.idempotencyKey,
        preferredProviderId: req.preferredProviderId,
        preferredBindingId: req.preferredBindingId,
        correlationId: req.correlationId,
        signal: req.signal,
        autoReconcileOnUnknown: req.autoReconcileOnUnknown,
      });
    }

    return this.orchestrator.executeOperation({
      cityId: req.cityId,
      intent: {
        kind: 'extend',
        ticketRef: req.ticketRef,
        vehicle: req.vehicle,
        durationSeconds: req.durationSeconds,
      },
      selectedStep: req.selectedStep,
      idempotencyKey: req.idempotencyKey,
      preferredProviderId: req.preferredProviderId,
      preferredBindingId: req.preferredBindingId,
      correlationId: req.correlationId,
      signal: req.signal,
      autoReconcileOnUnknown: req.autoReconcileOnUnknown,
    });
  }

  previewStop(req: PreviewStopRequest): Promise<PrepareOperationResult> {
    return this.orchestrator.prepareOperation({
      cityId: req.cityId,
      intent: {
        kind: 'stop',
        ticketRef: req.ticketRef,
        vehicle: req.vehicle,
      },
      preferredProviderId: req.preferredProviderId,
      preferredBindingId: req.preferredBindingId,
      correlationId: req.correlationId,
      signal: req.signal,
    });
  }

  stopParking(req: StopParkingRequest): Promise<OperationExecutionResult> {
    if (req.prepared !== undefined) {
      assertPreparedKind(req.prepared, 'stop');
      return this.orchestrator.executeOperation({
        cityId: req.cityId,
        prepared: req.prepared,
        idempotencyKey: req.idempotencyKey,
        preferredProviderId: req.preferredProviderId,
        preferredBindingId: req.preferredBindingId,
        correlationId: req.correlationId,
        signal: req.signal,
        autoReconcileOnUnknown: req.autoReconcileOnUnknown,
      });
    }

    return this.orchestrator.executeOperation({
      cityId: req.cityId,
      intent: {
        kind: 'stop',
        ticketRef: req.ticketRef,
        vehicle: req.vehicle,
      },
      idempotencyKey: req.idempotencyKey,
      preferredProviderId: req.preferredProviderId,
      preferredBindingId: req.preferredBindingId,
      correlationId: req.correlationId,
      signal: req.signal,
      autoReconcileOnUnknown: req.autoReconcileOnUnknown,
    });
  }

  previewCancelNotice(
    req: PreviewCancelNoticeRequest,
  ): Promise<PrepareOperationResult> {
    return this.orchestrator.prepareOperation({
      cityId: req.cityId,
      intent: {
        kind: 'cancel-notice',
        noticeRef: req.noticeRef,
        ...(req.vehicle !== undefined ? { vehicle: req.vehicle } : {}),
      },
      preferredProviderId: req.preferredProviderId,
      preferredBindingId: req.preferredBindingId,
      correlationId: req.correlationId,
      signal: req.signal,
    });
  }

  cancelNotice(req: CancelNoticeRequest): Promise<OperationExecutionResult> {
    if (req.prepared !== undefined) {
      assertPreparedKind(req.prepared, 'cancel-notice');
      return this.orchestrator.executeOperation({
        cityId: req.cityId,
        prepared: req.prepared,
        idempotencyKey: req.idempotencyKey,
        preferredProviderId: req.preferredProviderId,
        preferredBindingId: req.preferredBindingId,
        correlationId: req.correlationId,
        signal: req.signal,
        autoReconcileOnUnknown: req.autoReconcileOnUnknown,
      });
    }

    return this.orchestrator.executeOperation({
      cityId: req.cityId,
      intent: {
        kind: 'cancel-notice',
        noticeRef: req.noticeRef,
        ...(req.vehicle !== undefined ? { vehicle: req.vehicle } : {}),
      },
      idempotencyKey: req.idempotencyKey,
      preferredProviderId: req.preferredProviderId,
      preferredBindingId: req.preferredBindingId,
      correlationId: req.correlationId,
      signal: req.signal,
      autoReconcileOnUnknown: req.autoReconcileOnUnknown,
    });
  }

  recoverPendingOperations(
    options?: RecoverOperationsOptions | undefined,
  ): Promise<OperationReconciliationResult[]> {
    return this.orchestrator.recoverPendingOperations(options);
  }

  reconcileOperation(
    operationId: string,
    options?: RecoverOperationsOptions | undefined,
  ): Promise<OperationReconciliationResult> {
    return this.orchestrator.reconcileOperation(operationId, options);
  }

  getActiveSessions(req: GetActiveSessionsRequest): Promise<ParkingSession[]> {
    return this.orchestrator.getActiveSessions(req);
  }

  getLocalSessions(
    filter?: Omit<SessionListFilter, 'environment'> | undefined,
  ): Promise<ParkingSession[]> {
    return this.orchestrator.getLocalSessions(filter);
  }

  getPendingOperations(): Promise<OperationRecord[]> {
    return this.orchestrator.getPendingOperations();
  }

  getHistory(req: GetHistoryRequest): Promise<HistoryEntry[]> {
    return this.orchestrator.getHistory(req);
  }

  getReceipt(req: GetReceiptRequest): Promise<ParkingReceipt> {
    return this.orchestrator.getReceipt(req);
  }

  getBalance(req: CityProviderQueryRequest): Promise<Money> {
    return this.orchestrator.getBalance(req);
  }

  startRecharge(req: StartRechargeRequest): Promise<StartRechargeResult> {
    return this.orchestrator.startRecharge(req);
  }

  getProviderVehicles(req: CityProviderQueryRequest): Promise<VehicleRef[]> {
    return this.orchestrator.getProviderVehicles(req);
  }

  syncProviderVehicles(req: SyncProviderVehiclesRequest): Promise<void> {
    return this.orchestrator.syncProviderVehicles(req);
  }

  getFreeSpaces(req: GetFreeSpacesRequest): Promise<FreeSpace[]> {
    return this.orchestrator.getFreeSpaces(req);
  }

  listNotices(req: ListNoticesRequest): Promise<ParkingNotice[]> {
    return this.orchestrator.listNotices(req);
  }
}

export function createParkingClient(
  config: ParkingOrchestratorConfig,
): ParkingClient {
  return new ParkingClient(config);
}
