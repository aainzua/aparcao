import {
  SdkError,
  normalizePlate,
  type Coordinates,
  type FreeSpace,
  type HistoryEntry,
  type Money,
  type ParkingMeter,
  type ParkingNotice,
  type ParkingOutcome,
  type ParkingReceipt,
  type ParkingSegment,
  type ParkingSession,
  type ParkingZone,
  type PreparedOperation,
  type ProviderDescriptor,
  type RuntimeEnvironment,
  type TariffOption,
  type TimeStepOption,
  type VehicleRef,
} from '@aparcao/parking-sdk';
import {
  DEFAULT_ZARAGOZA_VEHICLE,
  ZARAGOZA_CITY_ID,
} from '@aparcao/provider-sandbox';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  getDemoRuntime,
  type DemoRuntime,
  type DemoStorageBackend,
} from '../../runtime/demo-runtime';
import {
  ZARAGOZA_CITY_NAME,
  ZARAGOZA_MAP_BOUNDS,
  ZARAGOZA_SIMULATED_GPS_POINTS,
  buildPreparedStartSelectionKey,
  buildStartSelectionKey,
  deriveUiCapabilities,
  describeStartupRecoveries,
  findNearestZone,
  formatOutcomeRejectionSpanish,
  formatSdkErrorSpanish,
  formatStopRefundSummary,
  getDefaultStepIndex,
  normalizeUserPlateInput,
  shouldShowDemoBanner,
  type ProviderUiCapabilities,
} from './parking-model';

export type ModalKind =
  | 'none'
  | 'menu'
  | 'city'
  | 'vehicles'
  | 'history'
  | 'notices'
  | 'settings'
  | 'extend'
  | 'stop'
  | 'recharge'
  | 'receipt';

export interface FeedbackBanner {
  readonly tone: 'info' | 'success' | 'warning' | 'error';
  readonly message: string;
  readonly actionKind?: 'open-recharge' | 'reconcile' | 'refresh-quote' | undefined;
}

export interface PendingRechargeOrder {
  readonly orderRef: string;
  readonly amountMinorUnits: number;
  readonly allowedHost: string;
}

interface PreparedStartEntry {
  readonly selectionKey: string;
  readonly prepared: PreparedOperation;
}

export interface ParkingControllerState {
  readonly bootStatus: 'loading' | 'ready' | 'error';
  readonly bootError: string | null;
  readonly environment: RuntimeEnvironment;
  readonly storageBackend: DemoStorageBackend | null;
  readonly cityName: string;
  readonly descriptor: ProviderDescriptor | null;
  readonly capabilities: ProviderUiCapabilities;
  readonly zones: readonly ParkingZone[];
  readonly segments: readonly ParkingSegment[];
  readonly meters: readonly ParkingMeter[];
  readonly gpsPointIndex: number;
  readonly gpsCoordinates: Coordinates;
  readonly gpsLabel: string;
  readonly gpsZoneCode: string | null;
  readonly selectedZoneCode: string | null;
  readonly selectedZone: ParkingZone | null;
  readonly confirmedZoneCode: string | null;
  readonly zoneConfirmedManually: boolean;
  readonly freeSpacesEnabled: boolean;
  readonly freeSpacesLoading: boolean;
  readonly freeSpaces: readonly FreeSpace[];
  readonly selectedSpaceId: string | null;
  readonly vehicles: readonly VehicleRef[];
  readonly selectedVehicle: VehicleRef;
  readonly balance: Money | null;
  readonly activeSession: ParkingSession | null;
  readonly activeSessionIsLocalFallback: boolean;
  readonly showDemoBanner: boolean;
  readonly nowMs: number;
  readonly isPreparingStart: boolean;
  readonly prepareError: string | null;
  readonly preparedStart: PreparedOperation | null;
  readonly availableTariffs: readonly TariffOption[];
  readonly selectedTariffRef: string | undefined;
  readonly timeSteps: readonly TimeStepOption[];
  readonly selectedStepIndex: number;
  readonly selectedStep: TimeStepOption | null;
  readonly isSubmittingMutation: boolean;
  readonly feedback: FeedbackBanner | null;
  readonly pendingOperationsCount: number;
  readonly startupRecoveryCount: number;
  readonly activeModal: ModalKind;
  readonly extendSteps: readonly TimeStepOption[];
  readonly extendStepIndex: number;
  readonly preparedExtend: PreparedOperation | null;
  readonly preparedStop: PreparedOperation | null;
  readonly modalLoading: boolean;
  readonly modalError: string | null;
  readonly modalNotice: string | null;
  readonly pendingRechargeOrder: PendingRechargeOrder | null;
  readonly historyEntries: readonly HistoryEntry[];
  readonly notices: readonly ParkingNotice[];
  readonly selectedNoticeForCancel: ParkingNotice | null;
  readonly preparedCancelNotice: PreparedOperation | null;
  readonly activeReceipt: ParkingReceipt | null;
  readonly hasInsufficientBalance: boolean;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function isPreparedExpired(prepared: PreparedOperation | null, nowMs: number): boolean {
  if (prepared === null || prepared.expiresAt === undefined) {
    return false;
  }
  const expiresMs = Date.parse(prepared.expiresAt);
  return Number.isFinite(expiresMs) && nowMs >= expiresMs;
}

function sameTicketAndVehicle(
  intent: PreparedOperation['intent'],
  expectedKind: 'extend' | 'stop',
  ticketRef: string,
  vehicle: VehicleRef,
): boolean {
  if (intent.kind !== expectedKind) {
    return false;
  }
  if (intent.kind !== 'extend' && intent.kind !== 'stop') {
    return false;
  }
  return (
    intent.ticketRef === ticketRef &&
    normalizePlate(intent.vehicle.plate) === normalizePlate(vehicle.plate) &&
    intent.vehicle.country === vehicle.country
  );
}

export function useParkingController() {
  const runtimeRef = useRef<DemoRuntime | null>(null);
  const mountedRef = useRef(true);
  const mutationInFlightRef = useRef(false);

  const prepareReqIdRef = useRef(0);
  const prepareAbortRef = useRef<AbortController | null>(null);
  const sessionReqIdRef = useRef(0);
  const freeSpacesReqIdRef = useRef(0);
  const freeSpacesAbortRef = useRef<AbortController | null>(null);
  const modalSessionIdRef = useRef(0);
  const modalAbortRef = useRef<AbortController | null>(null);
  const noticePreviewReqIdRef = useRef(0);

  const prevDurationSecondsRef = useRef<number | undefined>(3600);
  const expiredRefreshKeyRef = useRef<string | null>(null);
  const receiptCacheRef = useRef<Map<string, ParkingReceipt>>(new Map());
  const currentSelectionKeyRef = useRef('');
  const latestRefreshStartOptionsRef = useRef<() => Promise<void>>(
    async () => undefined,
  );

  const [bootStatus, setBootStatus] = useState<'loading' | 'ready' | 'error'>(
    'loading',
  );
  const [bootError, setBootError] = useState<string | null>(null);
  const [cityId, setCityId] = useState<string>(ZARAGOZA_CITY_ID);
  const [environment, setEnvironment] = useState<RuntimeEnvironment>('demo');
  const [storageBackend, setStorageBackend] = useState<DemoStorageBackend | null>(
    null,
  );
  const [descriptor, setDescriptor] = useState<ProviderDescriptor | null>(null);

  const [zones, setZones] = useState<readonly ParkingZone[]>([]);
  const [segments, setSegments] = useState<readonly ParkingSegment[]>([]);
  const [meters, setMeters] = useState<readonly ParkingMeter[]>([]);

  const [gpsPointIndex, setGpsPointIndex] = useState(0);
  const [gpsZoneCode, setGpsZoneCode] = useState<string | null>(null);
  const [selectedZoneCode, setSelectedZoneCode] = useState<string | null>(null);
  const [confirmedZoneCode, setConfirmedZoneCode] = useState<string | null>(
    null,
  );

  const [freeSpacesEnabled, setFreeSpacesEnabled] = useState(false);
  const [freeSpacesLoading, setFreeSpacesLoading] = useState(false);
  const [freeSpaces, setFreeSpaces] = useState<readonly FreeSpace[]>([]);
  const [selectedSpaceId, setSelectedSpaceId] = useState<string | null>(null);

  const [vehicles, setVehicles] = useState<readonly VehicleRef[]>([
    DEFAULT_ZARAGOZA_VEHICLE,
  ]);
  const [selectedVehicle, setSelectedVehicle] = useState<VehicleRef>(
    DEFAULT_ZARAGOZA_VEHICLE,
  );
  const [balance, setBalance] = useState<Money | null>(null);

  const [activeSession, setActiveSession] = useState<ParkingSession | null>(
    null,
  );
  const [activeSessionIsLocalFallback, setActiveSessionIsLocalFallback] =
    useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [isPreparingStart, setIsPreparingStart] = useState(false);
  const [prepareError, setPrepareError] = useState<string | null>(null);
  const [preparedStartEntry, setPreparedStartEntry] =
    useState<PreparedStartEntry | null>(null);
  const [availableTariffs, setAvailableTariffs] = useState<
    readonly TariffOption[]
  >([]);
  const [selectedTariffRef, setSelectedTariffRef] = useState<string | undefined>(
    undefined,
  );
  const [timeSteps, setTimeSteps] = useState<readonly TimeStepOption[]>([]);
  const [selectedStepIndex, setSelectedStepIndex] = useState(0);

  const [isSubmittingMutation, setIsSubmittingMutation] = useState(false);
  const [feedback, setFeedback] = useState<FeedbackBanner | null>(null);
  const [pendingOperationsCount, setPendingOperationsCount] = useState(0);
  const [startupRecoveryCount, setStartupRecoveryCount] = useState(0);

  const [activeModal, setActiveModal] = useState<ModalKind>('none');
  const [modalLoading, setModalLoading] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);
  const [modalNotice, setModalNotice] = useState<string | null>(null);

  const [preparedExtend, setPreparedExtend] = useState<PreparedOperation | null>(
    null,
  );
  const [extendSteps, setExtendSteps] = useState<readonly TimeStepOption[]>([]);
  const [extendStepIndex, setExtendStepIndex] = useState(0);

  const [preparedStop, setPreparedStop] = useState<PreparedOperation | null>(
    null,
  );
  const [pendingRechargeOrder, setPendingRechargeOrder] =
    useState<PendingRechargeOrder | null>(null);

  const [historyEntries, setHistoryEntries] = useState<readonly HistoryEntry[]>(
    [],
  );
  const [notices, setNotices] = useState<readonly ParkingNotice[]>([]);
  const [selectedNoticeForCancel, setSelectedNoticeForCancel] =
    useState<ParkingNotice | null>(null);
  const [preparedCancelNotice, setPreparedCancelNotice] =
    useState<PreparedOperation | null>(null);
  const [activeReceipt, setActiveReceipt] = useState<ParkingReceipt | null>(
    null,
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      prepareAbortRef.current?.abort();
      freeSpacesAbortRef.current?.abort();
      modalAbortRef.current?.abort();
    };
  }, []);

  const capabilities = useMemo(
    () => deriveUiCapabilities(descriptor),
    [descriptor],
  );

  const currentGpsPoint =
    ZARAGOZA_SIMULATED_GPS_POINTS[gpsPointIndex] ??
    ZARAGOZA_SIMULATED_GPS_POINTS[0]!;

  const selectedZone = useMemo(() => {
    if (selectedZoneCode === null) {
      return null;
    }
    return (
      zones.find((zone) => zone.localZoneCode === selectedZoneCode) ?? null
    );
  }, [zones, selectedZoneCode]);

  const zoneConfirmedManually =
    selectedZoneCode !== null && confirmedZoneCode === selectedZoneCode;

  const currentSelectionKey = useMemo(
    () =>
      buildStartSelectionKey({
        cityId,
        zoneRef: selectedZoneCode,
        vehicle: selectedVehicle,
        tariffRef: selectedTariffRef,
        spaceId: selectedSpaceId,
      }),
    [
      cityId,
      selectedSpaceId,
      selectedTariffRef,
      selectedVehicle,
      selectedZoneCode,
    ],
  );
  currentSelectionKeyRef.current = currentSelectionKey;

  const preparedStart = useMemo(() => {
    if (
      preparedStartEntry === null ||
      preparedStartEntry.selectionKey !== currentSelectionKey
    ) {
      return null;
    }
    return preparedStartEntry.prepared;
  }, [currentSelectionKey, preparedStartEntry]);

  const selectedStep = useMemo(() => {
    if (preparedStart === null || timeSteps.length === 0) {
      return null;
    }
    return timeSteps[selectedStepIndex] ?? timeSteps[0] ?? null;
  }, [preparedStart, selectedStepIndex, timeSteps]);

  const showDemoBanner = useMemo(
    () => shouldShowDemoBanner(environment, activeSession),
    [environment, activeSession],
  );

  const hasInsufficientBalance = useMemo(() => {
    if (!capabilities.showBalance || balance === null || selectedStep === null) {
      return false;
    }
    return balance.minorUnits < selectedStep.cost.minorUnits;
  }, [capabilities.showBalance, balance, selectedStep]);

  const invalidateStartQuote = useCallback(() => {
    prepareReqIdRef.current += 1;
    prepareAbortRef.current?.abort();
    setPreparedStartEntry(null);
    setTimeSteps([]);
    setAvailableTariffs([]);
    setPrepareError(null);
    setIsPreparingStart(false);
  }, []);

  const beginModalSession = useCallback(
    (
      nextModal: ModalKind,
      options?: { readonly loading?: boolean; readonly notice?: string | null },
    ): { readonly sessionId: number; readonly signal: AbortSignal } => {
      modalSessionIdRef.current += 1;
      noticePreviewReqIdRef.current += 1;
      modalAbortRef.current?.abort();
      const controller = new AbortController();
      modalAbortRef.current = controller;

      setActiveModal(nextModal);
      setModalLoading(options?.loading ?? false);
      setModalError(null);
      setModalNotice(options?.notice ?? null);
      setPreparedExtend(null);
      setExtendSteps([]);
      setExtendStepIndex(0);
      setPreparedStop(null);
      setPendingRechargeOrder(null);
      setSelectedNoticeForCancel(null);
      setPreparedCancelNotice(null);
      setActiveReceipt(null);

      return {
        sessionId: modalSessionIdRef.current,
        signal: controller.signal,
      };
    },
    [],
  );

  const closeModal = useCallback(() => {
    modalSessionIdRef.current += 1;
    noticePreviewReqIdRef.current += 1;
    modalAbortRef.current?.abort();
    modalAbortRef.current = null;

    setActiveModal('none');
    setModalLoading(false);
    setModalError(null);
    setModalNotice(null);
    setPreparedExtend(null);
    setExtendSteps([]);
    setExtendStepIndex(0);
    setPreparedStop(null);
    setPendingRechargeOrder(null);
    setSelectedNoticeForCancel(null);
    setPreparedCancelNotice(null);
    setActiveReceipt(null);
  }, []);

  const flushSandboxStateSafely = useCallback(
    async (runtime: DemoRuntime): Promise<boolean> => {
      try {
        await runtime.flushSandboxState();
        return true;
      } catch {
        return false;
      }
    },
    [],
  );

  const cacheReceipt = useCallback(
    (receipt: ParkingReceipt | undefined, providerRef?: string) => {
      if (receipt === undefined) {
        return;
      }
      receiptCacheRef.current.set(receipt.providerReference, receipt);
      if (receipt.sessionId !== undefined) {
        receiptCacheRef.current.set(receipt.sessionId, receipt);
      }
      if (providerRef !== undefined) {
        receiptCacheRef.current.set(providerRef, receipt);
      }
    },
    [],
  );

  const refreshBalance = useCallback(
    async (
      runtime: DemoRuntime,
      caps: ProviderUiCapabilities,
    ): Promise<void> => {
      if (!caps.showBalance) {
        if (mountedRef.current) {
          setBalance(null);
        }
        return;
      }
      try {
        const nextBalance = await runtime.client.getBalance({
          cityId: runtime.cityId,
        });
        if (mountedRef.current) {
          setBalance(nextBalance);
        }
      } catch {
        // Mantiene el saldo conocido si una consulta puntual falla.
      }
    },
    [],
  );

  const refreshPendingOperationsCount = useCallback(
    async (runtime: DemoRuntime): Promise<number> => {
      try {
        const pending = await runtime.client.getPendingOperations();
        if (mountedRef.current) {
          setPendingOperationsCount(pending.length);
        }
        return pending.length;
      } catch {
        return 0;
      }
    },
    [],
  );

  const loadActiveSessionForVehicle = useCallback(
    async (
      runtime: DemoRuntime,
      caps: ProviderUiCapabilities,
      vehicle: VehicleRef,
    ): Promise<ParkingSession | null> => {
      const reqId = ++sessionReqIdRef.current;

      if (caps.canLookupTickets) {
        try {
          const liveSessions = await runtime.client.getActiveSessions({
            cityId: runtime.cityId,
            vehicle,
          });
          if (!mountedRef.current || reqId !== sessionReqIdRef.current) {
            return null;
          }
          const current = liveSessions[0] ?? null;
          setActiveSession(current);
          setActiveSessionIsLocalFallback(false);
          return current;
        } catch (error) {
          if (
            !(error instanceof SdkError) ||
            (error.code !== 'OFFLINE' && error.code !== 'UNSUPPORTED_CAPABILITY')
          ) {
            throw error;
          }
        }
      }

      const localSessions = await runtime.client.getLocalSessions({
        activeOnly: true,
      });
      if (!mountedRef.current || reqId !== sessionReqIdRef.current) {
        return null;
      }
      const targetPlate = normalizePlate(vehicle.plate);
      const localMatch =
        localSessions.find(
          (session) =>
            session.cityId === runtime.cityId &&
            normalizePlate(session.vehicle.plate) === targetPlate &&
            session.vehicle.country === vehicle.country,
        ) ?? null;

      setActiveSession(localMatch);
      setActiveSessionIsLocalFallback(localMatch !== null);
      return localMatch;
    },
    [],
  );

  const bootstrap = useCallback(async () => {
    setBootStatus('loading');
    setBootError(null);

    try {
      const runtime = await getDemoRuntime();
      if (!mountedRef.current) {
        return;
      }
      runtimeRef.current = runtime;
      setCityId(runtime.cityId);
      setEnvironment(runtime.environment);
      setStorageBackend(runtime.storageBackend);
      setStartupRecoveryCount(runtime.startupRecoveries.length);

      const [nextDescriptor, loadedZones, loadedSegments, loadedMeters] =
        await Promise.all([
          runtime.client.describeProvider({ cityId: runtime.cityId }),
          runtime.mapProvider.getZones(runtime.cityId, ZARAGOZA_MAP_BOUNDS),
          runtime.mapProvider.getSegments
            ? runtime.mapProvider.getSegments(
                runtime.cityId,
                ZARAGOZA_MAP_BOUNDS,
              )
            : Promise.resolve([]),
          runtime.mapProvider.getMeters
            ? runtime.mapProvider.getMeters(runtime.cityId, ZARAGOZA_MAP_BOUNDS)
            : Promise.resolve([]),
        ]);

      if (!mountedRef.current) {
        return;
      }

      const nextCaps = deriveUiCapabilities(nextDescriptor);
      setDescriptor(nextDescriptor);
      setZones(loadedZones);
      setSegments(loadedSegments);
      setMeters(loadedMeters);

      let initialVehicles: VehicleRef[] = [DEFAULT_ZARAGOZA_VEHICLE];
      if (nextCaps.supportsProviderVehicles) {
        try {
          const remoteVehicles = await runtime.client.getProviderVehicles({
            cityId: runtime.cityId,
          });
          if (remoteVehicles.length > 0) {
            initialVehicles = remoteVehicles;
          }
        } catch {
          // Conserva la matrícula local por defecto si falla la consulta inicial.
        }
      }

      if (!mountedRef.current) {
        return;
      }

      const initialVehicle = initialVehicles[0] ?? DEFAULT_ZARAGOZA_VEHICLE;
      setVehicles(initialVehicles);
      setSelectedVehicle(initialVehicle);

      const initialGps = ZARAGOZA_SIMULATED_GPS_POINTS[0]!;
      const detectedZone = findNearestZone(initialGps.coordinates, loadedZones);
      const initialZoneCode =
        detectedZone?.localZoneCode ?? loadedZones[0]?.localZoneCode ?? null;
      setGpsPointIndex(0);
      setGpsZoneCode(initialZoneCode);
      setSelectedZoneCode(initialZoneCode);
      setConfirmedZoneCode(null);

      await refreshBalance(runtime, nextCaps);
      const active = await loadActiveSessionForVehicle(
        runtime,
        nextCaps,
        initialVehicle,
      );
      if (active !== null && mountedRef.current) {
        setSelectedZoneCode(active.zoneRef);
      }

      await refreshPendingOperationsCount(runtime);

      if (!mountedRef.current) {
        return;
      }

      const confirmedRecoveries = runtime.startupRecoveries.filter(
        (rec) => rec.resolution === 'reconciled_confirmed',
      ).length;
      const recoveryMsg = describeStartupRecoveries(
        runtime.startupRecoveries.length,
        confirmedRecoveries,
      );
      if (recoveryMsg !== null) {
        setFeedback({ tone: 'info', message: recoveryMsg });
      }

      setBootStatus('ready');
    } catch (error) {
      if (!mountedRef.current) {
        return;
      }
      setBootError(formatSdkErrorSpanish(error));
      setBootStatus('error');
    }
  }, [
    loadActiveSessionForVehicle,
    refreshBalance,
    refreshPendingOperationsCount,
  ]);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  // Reloj en vivo de 1 s durante sesiones activas + refresco único al alcanzar confirmedEndAt.
  useEffect(() => {
    if (activeSession === null) {
      expiredRefreshKeyRef.current = null;
      return;
    }

    setNowMs(Date.now());
    const interval = setInterval(() => {
      const currentMs = Date.now();
      setNowMs(currentMs);

      if (
        activeSession.flow !== 'start-stop' &&
        activeSession.confirmedEndAt !== undefined
      ) {
        const endMs = Date.parse(activeSession.confirmedEndAt);
        const key = `${activeSession.id}:${activeSession.confirmedEndAt}`;
        if (
          Number.isFinite(endMs) &&
          currentMs >= endMs &&
          expiredRefreshKeyRef.current !== key
        ) {
          expiredRefreshKeyRef.current = key;
          const runtime = runtimeRef.current;
          if (runtime !== null) {
            void loadActiveSessionForVehicle(
              runtime,
              capabilities,
              activeSession.vehicle,
            ).then((refreshed) => {
              if (refreshed === null && mountedRef.current) {
                setConfirmedZoneCode(null);
                setFeedback({
                  tone: 'info',
                  message: 'El tiempo de tu ticket ha finalizado.',
                });
                void Promise.all([
                  refreshBalance(runtime, capabilities),
                  flushSandboxStateSafely(runtime),
                ]);
              }
            });
          }
        }
      }
    }, 1000);

    return () => clearInterval(interval);
  }, [
    activeSession,
    capabilities,
    loadActiveSessionForVehicle,
    refreshBalance,
  ]);

  // Cierra modales dependientes de sesión activa si la sesión expira o deja de estar activa.
  useEffect(() => {
    if (
      activeSession === null &&
      (activeModal === 'extend' || activeModal === 'stop')
    ) {
      closeModal();
    }
  }, [activeModal, activeSession, closeModal]);

  const refreshStartOptions = useCallback(async () => {
    const runtime = runtimeRef.current;
    if (
      runtime === null ||
      bootStatus !== 'ready' ||
      activeSession !== null ||
      !capabilities.canStart ||
      selectedZoneCode === null
    ) {
      invalidateStartQuote();
      return;
    }

    const targetKey = buildStartSelectionKey({
      cityId: runtime.cityId,
      zoneRef: selectedZoneCode,
      vehicle: selectedVehicle,
      tariffRef: selectedTariffRef,
      spaceId: selectedSpaceId,
    });

    prepareAbortRef.current?.abort();
    const controller = new AbortController();
    prepareAbortRef.current = controller;
    const reqId = ++prepareReqIdRef.current;

    // Invalidamos cualquier cotización previa antes de consultar al proveedor.
    setPreparedStartEntry(null);
    setTimeSteps([]);
    setAvailableTariffs([]);
    setPrepareError(null);
    setIsPreparingStart(true);

    try {
      const result = await runtime.client.getParkingOptions({
        cityId: runtime.cityId,
        zoneRef: selectedZoneCode,
        vehicle: selectedVehicle,
        ...(selectedTariffRef !== undefined
          ? { tariffRef: selectedTariffRef }
          : {}),
        ...(selectedSpaceId !== null ? { spaceId: selectedSpaceId } : {}),
        signal: controller.signal,
      });

      if (
        !mountedRef.current ||
        reqId !== prepareReqIdRef.current ||
        targetKey !== currentSelectionKeyRef.current
      ) {
        return;
      }

      if (result.kind === 'outcome') {
        setPreparedStartEntry(null);
        setTimeSteps([]);
        setAvailableTariffs([]);
        setPrepareError(
          result.outcome.kind === 'rejected'
            ? formatOutcomeRejectionSpanish(result.outcome)
            : 'No se pudo preparar la cotización para esta zona.',
        );
        return;
      }

      const prepared = result.prepared;
      if (
        buildPreparedStartSelectionKey(runtime.cityId, prepared) !== targetKey
      ) {
        setPreparedStartEntry(null);
        setTimeSteps([]);
        setAvailableTariffs([]);
        setPrepareError(
          'La cotización devuelta no coincide con la selección actual.',
        );
        return;
      }

      const steps = prepared.timeSteps ?? [];
      const tariffs = prepared.availableTariffs ?? [];

      setPreparedStartEntry({ selectionKey: targetKey, prepared });
      setTimeSteps(steps);
      setAvailableTariffs(tariffs);
      setPrepareError(null);

      const desiredDuration = prevDurationSecondsRef.current;
      const preservedIdx =
        desiredDuration !== undefined
          ? steps.findIndex((step) => step.durationSeconds === desiredDuration)
          : -1;
      const nextIdx =
        preservedIdx >= 0 ? preservedIdx : getDefaultStepIndex(steps);
      setSelectedStepIndex(nextIdx);
      const chosenStep = steps[nextIdx];
      if (chosenStep !== undefined) {
        prevDurationSecondsRef.current = chosenStep.durationSeconds;
      }
    } catch (error) {
      if (
        isAbortError(error) ||
        !mountedRef.current ||
        reqId !== prepareReqIdRef.current ||
        targetKey !== currentSelectionKeyRef.current
      ) {
        return;
      }
      setPreparedStartEntry(null);
      setPrepareError(formatSdkErrorSpanish(error));
    } finally {
      if (mountedRef.current && reqId === prepareReqIdRef.current) {
        setIsPreparingStart(false);
      }
    }
  }, [
    activeSession,
    bootStatus,
    capabilities.canStart,
    invalidateStartQuote,
    selectedSpaceId,
    selectedTariffRef,
    selectedVehicle,
    selectedZoneCode,
  ]);

  latestRefreshStartOptionsRef.current = refreshStartOptions;

  useEffect(() => {
    void refreshStartOptions();
  }, [refreshStartOptions]);

  const loadFreeSpaces = useCallback(
    async (coords: Coordinates) => {
      const runtime = runtimeRef.current;
      if (runtime === null || !capabilities.showFreeSpaces) {
        return;
      }
      freeSpacesAbortRef.current?.abort();
      const controller = new AbortController();
      freeSpacesAbortRef.current = controller;
      const reqId = ++freeSpacesReqIdRef.current;
      setFreeSpacesLoading(true);

      try {
        const spaces = await runtime.client.getFreeSpaces({
          cityId: runtime.cityId,
          coordinates: coords,
          radiusMinutes: 45,
          maxResults: 20,
          signal: controller.signal,
        });
        if (!mountedRef.current || reqId !== freeSpacesReqIdRef.current) {
          return;
        }
        setFreeSpaces(spaces);
      } catch (error) {
        if (
          isAbortError(error) ||
          !mountedRef.current ||
          reqId !== freeSpacesReqIdRef.current
        ) {
          return;
        }
        setFeedback({
          tone: 'warning',
          message: formatSdkErrorSpanish(error),
        });
      } finally {
        if (mountedRef.current && reqId === freeSpacesReqIdRef.current) {
          setFreeSpacesLoading(false);
        }
      }
    },
    [capabilities.showFreeSpaces],
  );

  const toggleFreeSpaces = useCallback(() => {
    if (!capabilities.showFreeSpaces) {
      return;
    }
    setFreeSpacesEnabled((prev) => {
      const next = !prev;
      if (next) {
        void loadFreeSpaces(currentGpsPoint.coordinates);
      } else {
        freeSpacesAbortRef.current?.abort();
        setFreeSpaces([]);
        setSelectedSpaceId(null);
      }
      return next;
    });
  }, [capabilities.showFreeSpaces, currentGpsPoint.coordinates, loadFreeSpaces]);

  const selectZoneFromMap = useCallback(
    (zoneCode: string) => {
      setConfirmedZoneCode(zoneCode);
      setFeedback(null);
      const changed =
        zoneCode !== selectedZoneCode ||
        selectedTariffRef !== undefined ||
        selectedSpaceId !== null;
      if (!changed) {
        if (preparedStart === null && !isPreparingStart) {
          void latestRefreshStartOptionsRef.current();
        }
        return;
      }
      invalidateStartQuote();
      setSelectedZoneCode(zoneCode);
      setSelectedTariffRef(undefined);
      setSelectedSpaceId(null);
    },
    [
      invalidateStartQuote,
      isPreparingStart,
      preparedStart,
      selectedSpaceId,
      selectedTariffRef,
      selectedZoneCode,
    ],
  );

  const selectFreeSpace = useCallback(
    (space: FreeSpace) => {
      const targetZoneCode = space.zoneCode ?? selectedZoneCode;
      const changed =
        space.spaceId !== selectedSpaceId ||
        targetZoneCode !== selectedZoneCode ||
        selectedTariffRef !== undefined;
      if (changed) {
        invalidateStartQuote();
      }
      setSelectedSpaceId(space.spaceId);
      if (space.zoneCode !== undefined) {
        setSelectedZoneCode(space.zoneCode);
        setConfirmedZoneCode(space.zoneCode);
        setSelectedTariffRef(undefined);
      }
      setFeedback({
        tone: 'info',
        message: `Plaza libre ${space.spaceId} seleccionada (~${space.availableMinutes ?? 10} min est.). Comprueba la señalización física.`,
      });
      if (!changed && preparedStart === null && !isPreparingStart) {
        void latestRefreshStartOptionsRef.current();
      }
    },
    [
      invalidateStartQuote,
      isPreparingStart,
      preparedStart,
      selectedSpaceId,
      selectedTariffRef,
      selectedZoneCode,
    ],
  );

  const confirmSelectedZoneManually = useCallback(() => {
    if (selectedZoneCode !== null) {
      setConfirmedZoneCode(selectedZoneCode);
      setFeedback(null);
    }
  }, [selectedZoneCode]);

  const pressGpsButton = useCallback(() => {
    if (zones.length === 0) {
      return;
    }

    setConfirmedZoneCode(null);

    // Si el usuario estaba viendo otra zona, vuelve a la del GPS actual sin confirmar.
    if (gpsZoneCode !== null && selectedZoneCode !== gpsZoneCode) {
      invalidateStartQuote();
      setSelectedZoneCode(gpsZoneCode);
      setSelectedTariffRef(undefined);
      setSelectedSpaceId(null);
      setFeedback({
        tone: 'info',
        message: `GPS situado en ${currentGpsPoint.label}. Confirma la zona viendo las señales de la vía.`,
      });
      return;
    }

    const nextIdx = (gpsPointIndex + 1) % ZARAGOZA_SIMULATED_GPS_POINTS.length;
    const nextPoint = ZARAGOZA_SIMULATED_GPS_POINTS[nextIdx]!;
    const nextZone = findNearestZone(nextPoint.coordinates, zones);
    const nextCode = nextZone?.localZoneCode ?? gpsZoneCode;
    const changed =
      nextCode !== selectedZoneCode ||
      selectedTariffRef !== undefined ||
      selectedSpaceId !== null;

    if (changed) {
      invalidateStartQuote();
    }

    setGpsPointIndex(nextIdx);
    setGpsZoneCode(nextCode);
    setSelectedZoneCode(nextCode);
    setSelectedTariffRef(undefined);
    setSelectedSpaceId(null);
    setFeedback({
      tone: 'info',
      message: `Ubicación simulada: ${nextPoint.label}. Confirma la zona según la señalización.`,
    });

    if (!changed && preparedStart === null && !isPreparingStart) {
      void latestRefreshStartOptionsRef.current();
    }

    if (freeSpacesEnabled) {
      void loadFreeSpaces(nextPoint.coordinates);
    }
  }, [
    currentGpsPoint.label,
    freeSpacesEnabled,
    gpsPointIndex,
    gpsZoneCode,
    invalidateStartQuote,
    isPreparingStart,
    loadFreeSpaces,
    preparedStart,
    selectedSpaceId,
    selectedTariffRef,
    selectedZoneCode,
    zones,
  ]);

  const selectTariff = useCallback(
    (tariffRef: string) => {
      setFeedback(null);
      const effectiveTariffRef =
        selectedTariffRef ?? availableTariffs[0]?.tariffRef;
      if (tariffRef === effectiveTariffRef) {
        if (preparedStart === null && !isPreparingStart) {
          void latestRefreshStartOptionsRef.current();
        }
        return;
      }
      invalidateStartQuote();
      setSelectedTariffRef(tariffRef);
    },
    [
      availableTariffs,
      invalidateStartQuote,
      isPreparingStart,
      preparedStart,
      selectedTariffRef,
    ],
  );

  const stepDuration = useCallback(
    (delta: -1 | 1) => {
      if (timeSteps.length === 0) {
        return;
      }
      setSelectedStepIndex((prev) => {
        const next = Math.max(0, Math.min(timeSteps.length - 1, prev + delta));
        const nextStep = timeSteps[next];
        if (nextStep !== undefined) {
          prevDurationSecondsRef.current = nextStep.durationSeconds;
        }
        return next;
      });
    },
    [timeSteps],
  );

  const handleStartOutcome = useCallback(
    async (
      runtime: DemoRuntime,
      outcome: ParkingOutcome,
      submittedKey: string,
      reconciledSession?: ParkingSession,
    ) => {
      if (outcome.kind === 'confirmed' || reconciledSession !== undefined) {
        if (outcome.kind === 'confirmed') {
          cacheReceipt(outcome.receipt, outcome.providerRef);
        }
        const confirmedSession =
          (outcome.kind === 'confirmed' ? outcome.session : undefined) ??
          reconciledSession ??
          null;
        setActiveSession(confirmedSession);
        setActiveSessionIsLocalFallback(false);
        setSelectedSpaceId(null);
        setConfirmedZoneCode(null);
        if (confirmedSession !== null) {
          setSelectedZoneCode(confirmedSession.zoneRef);
        }
        const [, , persistedOk] = await Promise.all([
          refreshBalance(runtime, capabilities),
          refreshPendingOperationsCount(runtime),
          flushSandboxStateSafely(runtime),
        ]);
        const baseMsg =
          reconciledSession !== undefined && outcome.kind !== 'confirmed'
            ? 'Operación recuperada y estacionamiento confirmado sin duplicados.'
            : 'Estacionamiento iniciado en modo simulación.';
        setFeedback({
          tone: persistedOk ? 'success' : 'warning',
          message: persistedOk
            ? baseMsg
            : `${baseMsg} Aviso: no se pudo guardar el estado del simulador en SQLite.`,
        });
        return;
      }

      if (outcome.kind === 'rejected') {
        if (outcome.code === 'QUOTE_EXPIRED') {
          if (currentSelectionKeyRef.current === submittedKey) {
            await latestRefreshStartOptionsRef.current();
          }
          setFeedback({
            tone: 'warning',
            message: formatOutcomeRejectionSpanish(outcome),
            actionKind: 'refresh-quote',
          });
          return;
        }
        if (outcome.code === 'INSUFFICIENT_BALANCE') {
          setFeedback({
            tone: 'error',
            message: formatOutcomeRejectionSpanish(outcome),
            actionKind: capabilities.canRecharge ? 'open-recharge' : undefined,
          });
          return;
        }
        setFeedback({
          tone: 'error',
          message: formatOutcomeRejectionSpanish(outcome),
        });
        return;
      }

      await refreshPendingOperationsCount(runtime);
      setFeedback({
        tone: 'warning',
        message: capabilities.canLookupOperations
          ? 'No se pudo confirmar la respuesta del proveedor. Comprueba el estado para reconciliar.'
          : 'No se pudo confirmar la respuesta del proveedor; se comprobará al reiniciar.',
        ...(capabilities.canLookupOperations ? { actionKind: 'reconcile' } : {}),
      });
    },
    [
      cacheReceipt,
      capabilities,
      refreshBalance,
      refreshPendingOperationsCount,
    ],
  );

  const startParking = useCallback(async () => {
    if (mutationInFlightRef.current) {
      return;
    }
    const runtime = runtimeRef.current;
    if (
      runtime === null ||
      !capabilities.canStart ||
      activeSession !== null ||
      selectedZone === null
    ) {
      return;
    }
    if (confirmedZoneCode !== selectedZone.localZoneCode) {
      setFeedback({
        tone: 'warning',
        message:
          'Confirma manualmente la zona verificando la señalización física antes de iniciar.',
      });
      return;
    }

    const submittedKey = currentSelectionKeyRef.current;
    const matchedEntry =
      preparedStartEntry !== null &&
      preparedStartEntry.selectionKey === submittedKey &&
      buildPreparedStartSelectionKey(
        runtime.cityId,
        preparedStartEntry.prepared,
      ) === submittedKey
        ? preparedStartEntry
        : null;

    if (matchedEntry === null) {
      void latestRefreshStartOptionsRef.current();
      return;
    }

    if (isPreparedExpired(matchedEntry.prepared, Date.now())) {
      if (currentSelectionKeyRef.current === submittedKey) {
        await latestRefreshStartOptionsRef.current();
      }
      setFeedback({
        tone: 'warning',
        message:
          'La cotización ha caducado. Hemos actualizado el importe; revisa y confirma de nuevo.',
      });
      return;
    }
    if (timeSteps.length > 0 && selectedStep === null) {
      return;
    }

    mutationInFlightRef.current = true;
    setIsSubmittingMutation(true);
    setFeedback(null);

    try {
      const result = await runtime.client.startParking({
        cityId: runtime.cityId,
        prepared: matchedEntry.prepared,
        ...(selectedStep !== null ? { selectedStep } : {}),
      });
      if (!mountedRef.current) {
        return;
      }
      const reconciledSession =
        result.reconciliation?.resolution === 'reconciled_confirmed'
          ? result.reconciliation.session
          : undefined;
      await handleStartOutcome(
        runtime,
        result.outcome,
        submittedKey,
        reconciledSession,
      );
    } catch (error) {
      if (!mountedRef.current) {
        return;
      }
      await refreshPendingOperationsCount(runtime);
      if (error instanceof SdkError && error.code === 'OUTCOME_UNKNOWN') {
        setFeedback({
          tone: 'warning',
          message: formatSdkErrorSpanish(error),
          ...(capabilities.canLookupOperations
            ? { actionKind: 'reconcile' }
            : {}),
        });
      } else if (
        error instanceof SdkError &&
        error.code === 'INSUFFICIENT_BALANCE'
      ) {
        setFeedback({
          tone: 'error',
          message: formatSdkErrorSpanish(error),
          actionKind: capabilities.canRecharge ? 'open-recharge' : undefined,
        });
      } else {
        setFeedback({
          tone: 'error',
          message: formatSdkErrorSpanish(error),
        });
      }
    } finally {
      mutationInFlightRef.current = false;
      if (mountedRef.current) {
        setIsSubmittingMutation(false);
      }
    }
  }, [
    activeSession,
    capabilities.canLookupOperations,
    capabilities.canRecharge,
    capabilities.canStart,
    confirmedZoneCode,
    handleStartOutcome,
    preparedStartEntry,
    refreshPendingOperationsCount,
    selectedStep,
    selectedZone,
    timeSteps.length,
  ]);

  const refreshExtendOptions = useCallback(
    async (noticeMessage?: string) => {
      const runtime = runtimeRef.current;
      if (
        runtime === null ||
        !capabilities.canExtend ||
        activeSession === null ||
        activeSession.flow === 'start-stop'
      ) {
        return;
      }

      const targetTicketRef =
        activeSession.providerTicketRef ?? activeSession.id;
      const { sessionId, signal } = beginModalSession('extend', {
        loading: true,
        notice: noticeMessage ?? null,
      });

      try {
        const result = await runtime.client.getExtendOptions({
          cityId: runtime.cityId,
          ticketRef: targetTicketRef,
          vehicle: activeSession.vehicle,
          durationSeconds: 900,
          signal,
        });
        if (!mountedRef.current || sessionId !== modalSessionIdRef.current) {
          return;
        }
        if (result.kind === 'outcome') {
          setModalError(
            result.outcome.kind === 'rejected'
              ? formatOutcomeRejectionSpanish(result.outcome)
              : 'No es posible ampliar esta sesión ahora.',
          );
          return;
        }
        const steps = result.prepared.timeSteps ?? [];
        setPreparedExtend(result.prepared);
        setExtendSteps(steps);
        setExtendStepIndex(0);
      } catch (error) {
        if (
          isAbortError(error) ||
          !mountedRef.current ||
          sessionId !== modalSessionIdRef.current
        ) {
          return;
        }
        setModalError(formatSdkErrorSpanish(error));
      } finally {
        if (mountedRef.current && sessionId === modalSessionIdRef.current) {
          setModalLoading(false);
        }
      }
    },
    [activeSession, beginModalSession, capabilities.canExtend],
  );

  const openExtendModal = useCallback(async () => {
    await refreshExtendOptions();
  }, [refreshExtendOptions]);

  const stepExtendDuration = useCallback(
    (delta: -1 | 1) => {
      if (extendSteps.length === 0) {
        return;
      }
      setExtendStepIndex((prev) =>
        Math.max(0, Math.min(extendSteps.length - 1, prev + delta)),
      );
    },
    [extendSteps.length],
  );

  const confirmExtend = useCallback(async () => {
    if (mutationInFlightRef.current) {
      return;
    }
    const runtime = runtimeRef.current;
    const chosenStep = extendSteps[extendStepIndex] ?? null;
    if (runtime === null || activeSession === null || chosenStep === null) {
      return;
    }

    const expectedTicketRef =
      activeSession.providerTicketRef ?? activeSession.id;
    if (
      preparedExtend === null ||
      !sameTicketAndVehicle(
        preparedExtend.intent,
        'extend',
        expectedTicketRef,
        activeSession.vehicle,
      )
    ) {
      await refreshExtendOptions(
        'Hemos actualizado los tramos de ampliación para tu ticket actual. Revisa y confirma.',
      );
      return;
    }

    if (isPreparedExpired(preparedExtend, Date.now())) {
      await refreshExtendOptions(
        'La cotización de ampliación ha caducado. Hemos actualizado el importe; revisa y confirma.',
      );
      return;
    }

    mutationInFlightRef.current = true;
    setIsSubmittingMutation(true);
    setModalError(null);
    const submitModalSessionId = modalSessionIdRef.current;

    try {
      const result = await runtime.client.extendParking({
        cityId: runtime.cityId,
        prepared: preparedExtend,
        selectedStep: chosenStep,
      });
      if (!mountedRef.current) {
        return;
      }

      const reconciledSession =
        result.reconciliation?.resolution === 'reconciled_confirmed'
          ? result.reconciliation.session
          : undefined;

      if (
        result.outcome.kind === 'confirmed' ||
        reconciledSession !== undefined
      ) {
        if (result.outcome.kind === 'confirmed') {
          cacheReceipt(result.outcome.receipt, result.outcome.providerRef);
        }
        const updatedSession =
          (result.outcome.kind === 'confirmed'
            ? result.outcome.session
            : undefined) ??
          reconciledSession ??
          activeSession;
        setActiveSession(updatedSession);
        setActiveSessionIsLocalFallback(false);
        const [, , persistedOk] = await Promise.all([
          refreshBalance(runtime, capabilities),
          refreshPendingOperationsCount(runtime),
          flushSandboxStateSafely(runtime),
        ]);
        if (submitModalSessionId === modalSessionIdRef.current) {
          closeModal();
        }
        setFeedback({
          tone: persistedOk ? 'success' : 'warning',
          message: persistedOk
            ? 'Estacionamiento ampliado correctamente.'
            : 'Estacionamiento ampliado, pero no se pudo guardar el estado del simulador en SQLite.',
        });
        return;
      }

      if (submitModalSessionId !== modalSessionIdRef.current) {
        return;
      }

      if (result.outcome.kind === 'rejected') {
        if (result.outcome.code === 'QUOTE_EXPIRED') {
          await refreshExtendOptions(
            'La cotización de ampliación ha caducado. Hemos actualizado los importes; revisa y vuelve a confirmar.',
          );
          return;
        }
        setModalError(formatOutcomeRejectionSpanish(result.outcome));
        return;
      }

      await refreshPendingOperationsCount(runtime);
      if (mountedRef.current && submitModalSessionId === modalSessionIdRef.current) {
        closeModal();
      }
      setFeedback({
        tone: 'warning',
        message: capabilities.canLookupOperations
          ? 'Ampliación pendiente de confirmación. Comprueba el estado para reconciliar.'
          : 'Ampliación pendiente de confirmación; se comprobará al reiniciar.',
        ...(capabilities.canLookupOperations ? { actionKind: 'reconcile' } : {}),
      });
    } catch (error) {
      if (!mountedRef.current) {
        return;
      }
      await refreshPendingOperationsCount(runtime);
      if (submitModalSessionId === modalSessionIdRef.current) {
        setModalError(formatSdkErrorSpanish(error));
      }
    } finally {
      mutationInFlightRef.current = false;
      if (mountedRef.current) {
        setIsSubmittingMutation(false);
      }
    }
  }, [
    activeSession,
    cacheReceipt,
    capabilities,
    closeModal,
    extendStepIndex,
    extendSteps,
    preparedExtend,
    refreshBalance,
    refreshExtendOptions,
    refreshPendingOperationsCount,
  ]);

  const refreshStopPreview = useCallback(
    async (noticeMessage?: string) => {
      const runtime = runtimeRef.current;
      if (runtime === null || !capabilities.canStop || activeSession === null) {
        return;
      }

      const expectedTicketRef =
        activeSession.providerTicketRef ?? activeSession.id;

      if (!capabilities.canStopPreview) {
        beginModalSession('stop', {
          loading: false,
          notice: noticeMessage ?? null,
        });
        return;
      }

      const { sessionId, signal } = beginModalSession('stop', {
        loading: true,
        notice: noticeMessage ?? null,
      });

      try {
        const result = await runtime.client.previewStop({
          cityId: runtime.cityId,
          ticketRef: expectedTicketRef,
          vehicle: activeSession.vehicle,
          signal,
        });
        if (!mountedRef.current || sessionId !== modalSessionIdRef.current) {
          return;
        }
        if (result.kind === 'outcome') {
          setModalError(
            result.outcome.kind === 'rejected'
              ? formatOutcomeRejectionSpanish(result.outcome)
              : 'No se pudo calcular la liquidación de parada.',
          );
          return;
        }
        setPreparedStop(result.prepared);
      } catch (error) {
        if (
          isAbortError(error) ||
          !mountedRef.current ||
          sessionId !== modalSessionIdRef.current
        ) {
          return;
        }
        setModalError(formatSdkErrorSpanish(error));
      } finally {
        if (mountedRef.current && sessionId === modalSessionIdRef.current) {
          setModalLoading(false);
        }
      }
    },
    [
      activeSession,
      beginModalSession,
      capabilities.canStop,
      capabilities.canStopPreview,
    ],
  );

  const openStopModal = useCallback(async () => {
    await refreshStopPreview();
  }, [refreshStopPreview]);

  const confirmStop = useCallback(async () => {
    if (mutationInFlightRef.current) {
      return;
    }
    const runtime = runtimeRef.current;
    if (runtime === null || !capabilities.canStop || activeSession === null) {
      return;
    }

    const expectedTicketRef =
      activeSession.providerTicketRef ?? activeSession.id;

    if (capabilities.canStopPreview) {
      if (
        preparedStop === null ||
        !sameTicketAndVehicle(
          preparedStop.intent,
          'stop',
          expectedTicketRef,
          activeSession.vehicle,
        )
      ) {
        await refreshStopPreview(
          'Hemos actualizado la vista previa de parada para tu ticket actual. Revisa y confirma.',
        );
        return;
      }
      if (isPreparedExpired(preparedStop, Date.now())) {
        await refreshStopPreview(
          'El importe consumido ha cambiado desde la vista previa. Hemos recalculado el reembolso; revisa y confirma.',
        );
        return;
      }
    }

    mutationInFlightRef.current = true;
    setIsSubmittingMutation(true);
    setModalError(null);
    const submitModalSessionId = modalSessionIdRef.current;

    try {
      const result =
        preparedStop !== null
          ? await runtime.client.stopParking({
              cityId: runtime.cityId,
              prepared: preparedStop,
            })
          : await runtime.client.stopParking({
              cityId: runtime.cityId,
              ticketRef: expectedTicketRef,
              vehicle: activeSession.vehicle,
            });

      if (!mountedRef.current) {
        return;
      }

      const reconciled =
        result.reconciliation?.resolution === 'reconciled_confirmed';
      if (result.outcome.kind === 'confirmed' || reconciled) {
        if (result.outcome.kind === 'confirmed') {
          cacheReceipt(result.outcome.receipt, result.outcome.providerRef);
        }
        const refundUnits = preparedStop?.quote?.refund?.minorUnits;
        const finalUnits =
          result.outcome.kind === 'confirmed'
            ? result.outcome.receipt?.total.minorUnits ??
              preparedStop?.quote?.total.minorUnits
            : preparedStop?.quote?.total.minorUnits;

        setActiveSession(null);
        setActiveSessionIsLocalFallback(false);
        setConfirmedZoneCode(null);
        if (submitModalSessionId === modalSessionIdRef.current) {
          closeModal();
        }
        const [, , persistedOk] = await Promise.all([
          refreshBalance(runtime, capabilities),
          refreshPendingOperationsCount(runtime),
          flushSandboxStateSafely(runtime),
        ]);
        const stopSummary = formatStopRefundSummary(refundUnits, finalUnits);
        setFeedback({
          tone: persistedOk ? 'success' : 'warning',
          message: persistedOk
            ? stopSummary
            : `${stopSummary} Aviso: no se pudo guardar el estado del simulador en SQLite.`,
        });
        return;
      }

      if (submitModalSessionId !== modalSessionIdRef.current) {
        return;
      }

      if (result.outcome.kind === 'rejected') {
        if (result.outcome.code === 'QUOTE_EXPIRED' && capabilities.canStopPreview) {
          await refreshStopPreview(
            'El importe consumido ha cambiado desde la vista previa. Hemos actualizado el reembolso; revisa y confirma de nuevo.',
          );
          return;
        }
        setModalError(formatOutcomeRejectionSpanish(result.outcome));
        return;
      }

      await refreshPendingOperationsCount(runtime);
      if (mountedRef.current && submitModalSessionId === modalSessionIdRef.current) {
        closeModal();
      }
      setFeedback({
        tone: 'warning',
        message: capabilities.canLookupOperations
          ? 'Parada pendiente de confirmación. Usa «Comprobar estado» para reconciliar.'
          : 'Parada pendiente de confirmación; se comprobará al reiniciar.',
        ...(capabilities.canLookupOperations ? { actionKind: 'reconcile' } : {}),
      });
    } catch (error) {
      if (!mountedRef.current) {
        return;
      }
      await refreshPendingOperationsCount(runtime);
      if (submitModalSessionId === modalSessionIdRef.current) {
        setModalError(formatSdkErrorSpanish(error));
      }
    } finally {
      mutationInFlightRef.current = false;
      if (mountedRef.current) {
        setIsSubmittingMutation(false);
      }
    }
  }, [
    activeSession,
    cacheReceipt,
    capabilities,
    closeModal,
    preparedStop,
    refreshBalance,
    refreshPendingOperationsCount,
    refreshStopPreview,
  ]);

  const openRechargeModal = useCallback(() => {
    if (!capabilities.canRecharge) {
      return;
    }
    beginModalSession('recharge');
  }, [beginModalSession, capabilities.canRecharge]);

  const initiateRecharge = useCallback(
    async (amountMinorUnits: number) => {
      if (mutationInFlightRef.current) {
        return;
      }
      const runtime = runtimeRef.current;
      if (runtime === null || !capabilities.canRecharge) {
        return;
      }

      mutationInFlightRef.current = true;
      setIsSubmittingMutation(true);
      setModalError(null);
      const sessionId = modalSessionIdRef.current;

      try {
        const res = await runtime.client.startRecharge({
          cityId: runtime.cityId,
          amount: { minorUnits: amountMinorUnits, currency: 'EUR' },
          openExternally: false,
          signal: modalAbortRef.current?.signal,
        });
        if (!mountedRef.current || sessionId !== modalSessionIdRef.current) {
          return;
        }
        if (res.action.kind !== 'form_post') {
          setModalError(
            'El proveedor devolvió una redirección externa no simulable en este flujo.',
          );
          return;
        }
        const orderRef = res.action.fields['Ds_Order'];
        if (orderRef === undefined || orderRef.trim().length === 0) {
          setModalError('No se recibió el identificador de pedido Redsys.');
          return;
        }
        const persistedOk = await flushSandboxStateSafely(runtime);
        if (!mountedRef.current || sessionId !== modalSessionIdRef.current) {
          return;
        }
        if (!persistedOk) {
          setModalNotice(
            'Orden creada, pero no se pudo guardar en SQLite. Confirma la recarga antes de cerrar la app.',
          );
        }
        setPendingRechargeOrder({
          orderRef,
          amountMinorUnits,
          allowedHost: res.action.allowedHost,
        });
      } catch (error) {
        if (
          !isAbortError(error) &&
          mountedRef.current &&
          sessionId === modalSessionIdRef.current
        ) {
          setModalError(formatSdkErrorSpanish(error));
        }
      } finally {
        mutationInFlightRef.current = false;
        if (mountedRef.current) {
          setIsSubmittingMutation(false);
        }
      }
    },
    [capabilities.canRecharge],
  );

  const confirmSimulatedRecharge = useCallback(async () => {
    if (mutationInFlightRef.current) {
      return;
    }
    const runtime = runtimeRef.current;
    if (runtime === null || pendingRechargeOrder === null) {
      return;
    }

    mutationInFlightRef.current = true;
    setIsSubmittingMutation(true);
    setModalError(null);
    const submitModalSessionId = modalSessionIdRef.current;

    try {
      const updatedBalance = runtime.completeSimulatedRecharge(
        pendingRechargeOrder.orderRef,
      );
      setBalance(updatedBalance);
      const persistedOk = await flushSandboxStateSafely(runtime);
      if (submitModalSessionId === modalSessionIdRef.current) {
        closeModal();
      }
      setFeedback({
        tone: persistedOk ? 'success' : 'warning',
        message: persistedOk
          ? 'Saldo ficticio recargado correctamente.'
          : 'Saldo ficticio recargado, pero no se pudo guardar el estado del simulador en SQLite.',
      });
    } catch (error) {
      if (
        mountedRef.current &&
        submitModalSessionId === modalSessionIdRef.current
      ) {
        setModalError(formatSdkErrorSpanish(error));
      }
    } finally {
      mutationInFlightRef.current = false;
      if (mountedRef.current) {
        setIsSubmittingMutation(false);
      }
    }
  }, [closeModal, flushSandboxStateSafely, pendingRechargeOrder]);

  const selectVehicle = useCallback(
    async (vehicle: VehicleRef) => {
      closeModal();
      const isSameVehicle =
        normalizePlate(vehicle.plate) ===
          normalizePlate(selectedVehicle.plate) &&
        vehicle.country === selectedVehicle.country;
      if (isSameVehicle) {
        if (
          activeSession === null &&
          preparedStart === null &&
          !isPreparingStart
        ) {
          void latestRefreshStartOptionsRef.current();
        }
        return;
      }

      invalidateStartQuote();
      setConfirmedZoneCode(null);
      setSelectedVehicle(vehicle);

      const runtime = runtimeRef.current;
      if (runtime === null) {
        return;
      }
      try {
        const session = await loadActiveSessionForVehicle(
          runtime,
          capabilities,
          vehicle,
        );
        if (session !== null && mountedRef.current) {
          setSelectedZoneCode(session.zoneRef);
        }
      } catch (error) {
        if (mountedRef.current) {
          setFeedback({
            tone: 'warning',
            message: formatSdkErrorSpanish(error),
          });
        }
      }
    },
    [
      activeSession,
      capabilities,
      closeModal,
      invalidateStartQuote,
      isPreparingStart,
      loadActiveSessionForVehicle,
      preparedStart,
      selectedVehicle.country,
      selectedVehicle.plate,
    ],
  );

  const addVehicle = useCallback(
    async (rawPlate: string): Promise<string | null> => {
      const normalized = normalizeUserPlateInput(rawPlate);
      if (!normalized.ok) {
        return normalized.error;
      }

      const targetKey = normalizePlate(normalized.plate);
      const existing = vehicles.find(
        (v) => normalizePlate(v.plate) === targetKey,
      );
      if (existing !== undefined) {
        await selectVehicle(existing);
        return null;
      }

      const nextVehicle: VehicleRef = {
        plate: normalized.plate,
        country: 'ES',
      };
      const nextList = [...vehicles, nextVehicle];
      setVehicles(nextList);

      const runtime = runtimeRef.current;
      if (runtime !== null && capabilities.canSyncVehicles) {
        try {
          await runtime.client.syncProviderVehicles({
            cityId: runtime.cityId,
            vehicles: nextList,
          });
          await flushSandboxStateSafely(runtime);
        } catch {
          // Conserva la matrícula localmente aunque el proveedor no sincronice.
        }
      }

      await selectVehicle(nextVehicle);
      return null;
    },
    [capabilities.canSyncVehicles, selectVehicle, vehicles],
  );

  const removeVehicle = useCallback(
    async (plateToRemove: string) => {
      if (vehicles.length <= 1) {
        return;
      }
      const removeKey = normalizePlate(plateToRemove);
      if (
        activeSession !== null &&
        normalizePlate(activeSession.vehicle.plate) === removeKey
      ) {
        setModalError(
          'No puedes eliminar la matrícula mientras tiene una sesión activa.',
        );
        return;
      }

      const nextList = vehicles.filter(
        (v) => normalizePlate(v.plate) !== removeKey,
      );
      if (nextList.length === 0) {
        return;
      }

      setVehicles(nextList);
      if (normalizePlate(selectedVehicle.plate) === removeKey) {
        invalidateStartQuote();
        setConfirmedZoneCode(null);
        const fallbackVehicle = nextList[0]!;
        setSelectedVehicle(fallbackVehicle);
        const runtime = runtimeRef.current;
        if (runtime !== null) {
          void loadActiveSessionForVehicle(
            runtime,
            capabilities,
            fallbackVehicle,
          ).then((session) => {
            if (session !== null && mountedRef.current) {
              setSelectedZoneCode(session.zoneRef);
            }
          });
        }
      }

      const runtime = runtimeRef.current;
      if (runtime !== null && capabilities.canSyncVehicles) {
        try {
          await runtime.client.syncProviderVehicles({
            cityId: runtime.cityId,
            vehicles: nextList,
          });
          await flushSandboxStateSafely(runtime);
        } catch {
          // Conserva la eliminación local.
        }
      }
    },
    [
      activeSession,
      capabilities,
      invalidateStartQuote,
      loadActiveSessionForVehicle,
      selectedVehicle.plate,
      vehicles,
    ],
  );

  const openHistoryModal = useCallback(async () => {
    const runtime = runtimeRef.current;
    if (runtime === null || !capabilities.showHistory) {
      return;
    }
    const { sessionId, signal } = beginModalSession('history', {
      loading: true,
    });

    try {
      const entries = await runtime.client.getHistory({
        cityId: runtime.cityId,
        limit: 30,
        signal,
      });
      if (!mountedRef.current || sessionId !== modalSessionIdRef.current) {
        return;
      }
      setHistoryEntries(entries);
    } catch (error) {
      if (
        !isAbortError(error) &&
        mountedRef.current &&
        sessionId === modalSessionIdRef.current
      ) {
        setModalError(formatSdkErrorSpanish(error));
      }
    } finally {
      if (mountedRef.current && sessionId === modalSessionIdRef.current) {
        setModalLoading(false);
      }
    }
  }, [beginModalSession, capabilities.showHistory]);

  const openReceipt = useCallback(
    async (providerTicketRef: string, sessionIdParam?: string) => {
      const runtime = runtimeRef.current;
      if (runtime === null || !capabilities.canViewReceipt) {
        return;
      }

      const { sessionId, signal } = beginModalSession('receipt', {
        loading: true,
      });

      try {
        const receipt = await runtime.client.getReceipt({
          cityId: runtime.cityId,
          providerTicketRef,
          ...(sessionIdParam !== undefined ? { sessionId: sessionIdParam } : {}),
          signal,
        });
        if (!mountedRef.current || sessionId !== modalSessionIdRef.current) {
          return;
        }
        cacheReceipt(receipt, providerTicketRef);
        setActiveReceipt(receipt);
      } catch (error) {
        if (
          isAbortError(error) ||
          !mountedRef.current ||
          sessionId !== modalSessionIdRef.current
        ) {
          return;
        }
        const cached =
          receiptCacheRef.current.get(providerTicketRef) ??
          (sessionIdParam !== undefined
            ? receiptCacheRef.current.get(sessionIdParam)
            : undefined);
        if (cached !== undefined) {
          setActiveReceipt(cached);
        } else {
          setModalError(formatSdkErrorSpanish(error));
        }
      } finally {
        if (mountedRef.current && sessionId === modalSessionIdRef.current) {
          setModalLoading(false);
        }
      }
    },
    [beginModalSession, cacheReceipt, capabilities.canViewReceipt],
  );

  const openNoticesModal = useCallback(async () => {
    const runtime = runtimeRef.current;
    if (runtime === null || !capabilities.showNotices) {
      return;
    }
    const { sessionId, signal } = beginModalSession('notices', {
      loading: true,
    });

    try {
      const list = await runtime.client.listNotices({
        cityId: runtime.cityId,
        vehicle: selectedVehicle,
        signal,
      });
      if (!mountedRef.current || sessionId !== modalSessionIdRef.current) {
        return;
      }
      setNotices(list);
    } catch (error) {
      if (
        !isAbortError(error) &&
        mountedRef.current &&
        sessionId === modalSessionIdRef.current
      ) {
        setModalError(formatSdkErrorSpanish(error));
      }
    } finally {
      if (mountedRef.current && sessionId === modalSessionIdRef.current) {
        setModalLoading(false);
      }
    }
  }, [beginModalSession, capabilities.showNotices, selectedVehicle]);

  const openCancelNoticePreview = useCallback(
    async (notice: ParkingNotice) => {
      const runtime = runtimeRef.current;
      if (runtime === null || !capabilities.canCancelNotice) {
        return;
      }
      const sessionId = modalSessionIdRef.current;
      const previewReqId = ++noticePreviewReqIdRef.current;
      setModalLoading(true);
      setModalError(null);

      try {
        const res = await runtime.client.previewCancelNotice({
          cityId: runtime.cityId,
          noticeRef: notice.noticeRef,
          vehicle: notice.vehicle,
          signal: modalAbortRef.current?.signal,
        });
        if (
          !mountedRef.current ||
          sessionId !== modalSessionIdRef.current ||
          previewReqId !== noticePreviewReqIdRef.current
        ) {
          return;
        }
        if (res.kind === 'outcome') {
          setModalError(
            res.outcome.kind === 'rejected'
              ? formatOutcomeRejectionSpanish(res.outcome)
              : 'No se pudo preparar la anulación de la denuncia.',
          );
          return;
        }
        setSelectedNoticeForCancel(notice);
        setPreparedCancelNotice(res.prepared);
      } catch (error) {
        if (
          !isAbortError(error) &&
          mountedRef.current &&
          sessionId === modalSessionIdRef.current &&
          previewReqId === noticePreviewReqIdRef.current
        ) {
          setModalError(formatSdkErrorSpanish(error));
        }
      } finally {
        if (
          mountedRef.current &&
          sessionId === modalSessionIdRef.current &&
          previewReqId === noticePreviewReqIdRef.current
        ) {
          setModalLoading(false);
        }
      }
    },
    [capabilities.canCancelNotice],
  );

  const confirmCancelNotice = useCallback(async () => {
    if (mutationInFlightRef.current) {
      return;
    }
    const runtime = runtimeRef.current;
    if (
      runtime === null ||
      !capabilities.canCancelNotice ||
      preparedCancelNotice === null
    ) {
      return;
    }

    mutationInFlightRef.current = true;
    setIsSubmittingMutation(true);
    setModalError(null);
    const sessionId = modalSessionIdRef.current;

    try {
      const res = await runtime.client.cancelNotice({
        cityId: runtime.cityId,
        prepared: preparedCancelNotice,
      });
      if (!mountedRef.current) {
        return;
      }
      const reconciled =
        res.reconciliation?.resolution === 'reconciled_confirmed';
      if (res.outcome.kind === 'confirmed' || reconciled) {
        if (res.outcome.kind === 'confirmed') {
          cacheReceipt(res.outcome.receipt, res.outcome.providerRef);
        }
        await Promise.all([
          refreshBalance(runtime, capabilities),
          refreshPendingOperationsCount(runtime),
          flushSandboxStateSafely(runtime),
        ]);
        if (!mountedRef.current || sessionId !== modalSessionIdRef.current) {
          setFeedback({
            tone: 'success',
            message: 'Denuncia anulada en modo simulación.',
          });
          return;
        }
        setSelectedNoticeForCancel(null);
        setPreparedCancelNotice(null);
        const updatedList = await runtime.client.listNotices({
          cityId: runtime.cityId,
          vehicle: selectedVehicle,
          signal: modalAbortRef.current?.signal,
        });
        if (mountedRef.current && sessionId === modalSessionIdRef.current) {
          setNotices(updatedList);
          setFeedback({
            tone: 'success',
            message: 'Denuncia anulada en modo simulación.',
          });
        }
        return;
      }
      if (sessionId !== modalSessionIdRef.current) {
        return;
      }
      if (res.outcome.kind === 'rejected') {
        setModalError(formatOutcomeRejectionSpanish(res.outcome));
        return;
      }
      setModalError('La anulación quedó pendiente de comprobación.');
    } catch (error) {
      if (
        !isAbortError(error) &&
        mountedRef.current &&
        sessionId === modalSessionIdRef.current
      ) {
        setModalError(formatSdkErrorSpanish(error));
      }
    } finally {
      mutationInFlightRef.current = false;
      if (mountedRef.current) {
        setIsSubmittingMutation(false);
      }
    }
  }, [
    cacheReceipt,
    capabilities,
    preparedCancelNotice,
    refreshBalance,
    refreshPendingOperationsCount,
    selectedVehicle,
  ]);

  const clearCancelNoticePreview = useCallback(() => {
    noticePreviewReqIdRef.current += 1;
    setSelectedNoticeForCancel(null);
    setPreparedCancelNotice(null);
    setModalError(null);
    setModalLoading(false);
  }, []);

  const reconcilePendingOperations = useCallback(async () => {
    const runtime = runtimeRef.current;
    if (runtime === null || !capabilities.canLookupOperations) {
      return;
    }
    const sessionId = modalSessionIdRef.current;
    const isSettingsOpen = activeModal === 'settings';
    if (isSettingsOpen) {
      setModalLoading(true);
    }

    try {
      const results = await runtime.client.recoverPendingOperations();
      if (!mountedRef.current) {
        return;
      }
      const [, , , persistedOk] = await Promise.all([
        loadActiveSessionForVehicle(runtime, capabilities, selectedVehicle),
        refreshBalance(runtime, capabilities),
        refreshPendingOperationsCount(runtime),
        flushSandboxStateSafely(runtime),
      ]);
      const confirmed = results.filter(
        (item) => item.resolution === 'reconciled_confirmed',
      ).length;
      const baseMsg =
        results.length === 0
          ? 'No hay operaciones pendientes de reconciliar.'
          : confirmed > 0
            ? `Reconciliadas ${confirmed} operación(es) con el proveedor.`
            : `Comprobadas ${results.length} operación(es) pendiente(s).`;
      setFeedback({
        tone: !persistedOk ? 'warning' : results.length === 0 ? 'info' : 'success',
        message: persistedOk
          ? baseMsg
          : `${baseMsg} Aviso: no se pudo guardar el estado del simulador en SQLite.`,
      });
    } catch (error) {
      if (mountedRef.current) {
        setFeedback({
          tone: 'error',
          message: formatSdkErrorSpanish(error),
        });
      }
    } finally {
      if (
        mountedRef.current &&
        isSettingsOpen &&
        sessionId === modalSessionIdRef.current
      ) {
        setModalLoading(false);
      }
    }
  }, [
    activeModal,
    capabilities,
    loadActiveSessionForVehicle,
    refreshBalance,
    refreshPendingOperationsCount,
    selectedVehicle,
  ]);

  const state: ParkingControllerState = {
    bootStatus,
    bootError,
    environment,
    storageBackend,
    cityName: ZARAGOZA_CITY_NAME,
    descriptor,
    capabilities,
    zones,
    segments,
    meters,
    gpsPointIndex,
    gpsCoordinates: currentGpsPoint.coordinates,
    gpsLabel: currentGpsPoint.label,
    gpsZoneCode,
    selectedZoneCode,
    selectedZone,
    confirmedZoneCode,
    zoneConfirmedManually,
    freeSpacesEnabled,
    freeSpacesLoading,
    freeSpaces,
    selectedSpaceId,
    vehicles,
    selectedVehicle,
    balance,
    activeSession,
    activeSessionIsLocalFallback,
    showDemoBanner,
    nowMs,
    isPreparingStart,
    prepareError,
    preparedStart,
    availableTariffs,
    selectedTariffRef,
    timeSteps,
    selectedStepIndex,
    selectedStep,
    isSubmittingMutation,
    feedback,
    pendingOperationsCount,
    startupRecoveryCount,
    activeModal,
    extendSteps,
    extendStepIndex,
    preparedExtend,
    preparedStop,
    modalLoading,
    modalError,
    modalNotice,
    pendingRechargeOrder,
    historyEntries,
    notices,
    selectedNoticeForCancel,
    preparedCancelNotice,
    activeReceipt,
    hasInsufficientBalance,
  };

  return {
    state,
    actions: {
      retryBootstrap: bootstrap,
      dismissFeedback: () => setFeedback(null),
      selectZoneFromMap,
      selectFreeSpace,
      confirmSelectedZoneManually,
      pressGpsButton,
      toggleFreeSpaces,
      selectTariff,
      stepDuration,
      refreshStartOptions,
      startParking,
      openExtendModal,
      refreshExtendOptions,
      stepExtendDuration,
      confirmExtend,
      openStopModal,
      refreshStopPreview,
      confirmStop,
      openRechargeModal,
      initiateRecharge,
      confirmSimulatedRecharge,
      openMenuModal: () => {
        beginModalSession('menu');
      },
      openCityModal: () => {
        beginModalSession('city');
      },
      openVehiclesModal: () => {
        beginModalSession('vehicles');
      },
      openSettingsModal: () => {
        beginModalSession('settings');
      },
      openHistoryModal,
      openNoticesModal,
      openCancelNoticePreview,
      clearCancelNoticePreview,
      confirmCancelNotice,
      openReceipt,
      selectVehicle,
      addVehicle,
      removeVehicle,
      reconcilePendingOperations,
      closeModal,
    },
  };
}
