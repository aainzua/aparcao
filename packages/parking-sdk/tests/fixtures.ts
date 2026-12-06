import type {
  ExternalAction,
  FreeSpace,
  ParkingIntent,
  ParkingNotice,
  ParkingOutcome,
  ParkingSegment,
  ParkingSession,
  ParkingZone,
  PreparedOperation,
  ProviderDescriptor,
  Settlement,
  VehicleRef,
} from '../src/index';

export const zaragozaVehicle: VehicleRef = {
  plate: '1234 ABC',
  country: 'ES',
};

export const zaragozaDescriptor: ProviderDescriptor = {
  providerId: 'zaragoza-ops',
  adapterVersion: '0.1.0',
  mode: 'direct',
  authMethod: 'credentials_session',
  flows: ['prepaid-with-refund'],
  capabilities: {
    TIME_STEPS: 'proposed',
    START: 'proposed',
    STOP_PREVIEW: 'proposed',
    STOP: 'proposed',
    TICKET_LOOKUP: 'proposed',
    OPERATION_LOOKUP: 'proposed',
    BALANCE: 'proposed',
    RECHARGE: 'proposed',
    PROVIDER_VEHICLES: 'proposed',
    FREE_SPACES: 'proposed',
    CANCEL_NOTICE: 'proposed',
  },
  supportsNativeIdempotency: false,
};

export const zaragozaEsroZone: ParkingZone = {
  id: 'zgz:zone:esro',
  cityId: 'zaragoza',
  localZoneCode: 'ESRO',
  displayName: 'Zona azul — Centro / ESRO',
  regulationType: 'AZUL',
  rights: ['visitor', 'resident'],
  center: [-0.8809, 41.6516],
  geometry: {
    type: 'Polygon',
    coordinates: [
      [
        [-0.883, 41.6505],
        [-0.879, 41.6505],
        [-0.879, 41.6525],
        [-0.883, 41.6525],
        [-0.883, 41.6505],
      ],
    ],
  },
  provenance: {
    source: 'idezar:MU1_zonas_reguladas',
    sourceId: 'MU1_zonas_reguladas.1',
    updatedAt: '2025-07-15T00:00:00Z',
    projectionNormalizedTo: 'EPSG:4326',
  },
};

export const zaragozaStartPrepared: PreparedOperation = {
  operationId: 'op-zgz-start-001',
  intent: {
    kind: 'start',
    zoneRef: 'ESRO',
    tariffRef: 'rot',
    vehicle: zaragozaVehicle,
    durationSeconds: 3600,
    spaceId: 'SPC-1042',
  },
  expiresAt: '2026-12-06T12:15:00+01:00',
  quote: {
    base: { minorUnits: 120, currency: 'EUR' },
    total: { minorUnits: 120, currency: 'EUR' },
  },
  timeSteps: [
    {
      durationSeconds: 1800,
      endAt: '2026-12-06T12:30:00+01:00',
      cost: { minorUnits: 60, currency: 'EUR' },
    },
    {
      durationSeconds: 3600,
      endAt: '2026-12-06T13:00:00+01:00',
      cost: { minorUnits: 120, currency: 'EUR' },
    },
    {
      durationSeconds: 7200,
      endAt: '2026-12-06T14:00:00+01:00',
      cost: { minorUnits: 255, currency: 'EUR' },
    },
  ],
  accumulated: {
    durationSeconds: 0,
    amount: { minorUnits: 0, currency: 'EUR' },
  },
  availableTariffs: [
    {
      tariffRef: 'rot',
      code: 'ROT',
      label: 'Rotación',
      right: 'visitor',
      refundable: true,
    },
    {
      tariffRef: 'res',
      code: 'RES',
      label: 'Residente',
      right: 'resident',
      refundable: false,
    },
  ],
};

export const zaragozaStopPrepared: PreparedOperation = {
  operationId: 'op-zgz-stop-001',
  intent: {
    kind: 'stop',
    ticketRef: 'OPS-REF-9001',
    vehicle: zaragozaVehicle,
  },
  quote: {
    base: { minorUnits: 120, currency: 'EUR' },
    total: { minorUnits: 75, currency: 'EUR' },
    refund: { minorUnits: 45, currency: 'EUR' },
  },
};

export const zaragozaActiveSession: ParkingSession = {
  id: 'sess-zgz-001',
  cityId: 'zaragoza',
  providerId: 'zaragoza-ops',
  adapterVersion: '0.1.0',
  mode: 'direct',
  environment: 'dev-real',
  flow: 'prepaid-with-refund',
  status: 'ACTIVE',
  paymentStatus: 'BALANCE_DEDUCTED',
  vehicle: zaragozaVehicle,
  zoneRef: 'ESRO',
  zoneLabel: 'Zona azul',
  tariffRef: 'rot',
  startedAt: '2026-12-06T12:00:00+01:00',
  confirmedEndAt: '2026-12-06T13:00:00+01:00',
  extensionPermitted: true,
  refundable: true,
  providerTicketRef: 'OPS-REF-9001',
  lastSyncedAt: '2026-12-06T12:00:05+01:00',
};

export const zaragozaRedsysAction: ExternalAction = {
  kind: 'form_post',
  url: 'https://sis.redsys.es/sis/realizarPago',
  allowedHost: 'sis.redsys.es',
  purpose: 'recharge',
  fields: {
    Ds_SignatureVersion: 'HMAC_SHA256_V1',
    Ds_MerchantParameters: 'eyJEc19BbW91bnQiOiIxMDAwIn0=',
    Ds_Signature: 'demo-signature',
  },
};

export const zaragozaFreeSpace: FreeSpace = {
  spaceId: 'SPC-1042',
  zoneCode: 'ESRO',
  coordinates: [-0.8805, 41.6512],
  availableMinutes: 15,
  updatedAt: '2026-12-06T11:59:00+01:00',
};

export const zaragozaNotice: ParkingNotice = {
  noticeRef: 'DEN-ZGZ-2026-771',
  vehicle: zaragozaVehicle,
  zoneRef: 'ESRO',
  issuedAt: '2026-12-06T10:30:00+01:00',
  amount: { minorUnits: 300, currency: 'EUR' },
  cancellable: true,
  reason: 'Exceso de tiempo autorizado',
  deadlineAt: '2026-12-06T12:30:00+01:00',
};

export const barcelonaStartIntent: ParkingIntent = {
  kind: 'start',
  zoneRef: 'AREA-EIXAMPLE-AZUL',
  vehicle: {
    plate: '5678 DEF',
    country: 'ES',
  },
};

export const barcelonaActiveSession: ParkingSession = {
  id: 'sess-bcn-001',
  cityId: 'barcelona',
  providerId: 'sandbox',
  adapterVersion: '0.1.0',
  mode: 'sandbox',
  environment: 'demo',
  flow: 'start-stop',
  status: 'ACTIVE',
  paymentStatus: 'PREAUTHORIZED',
  vehicle: {
    plate: '5678 DEF',
    country: 'ES',
  },
  zoneRef: 'AREA-EIXAMPLE-AZUL',
  zoneLabel: 'Area Blava',
  startedAt: '2026-12-06T11:00:00+01:00',
  maxEndAt: '2026-12-06T13:00:00+01:00',
  extensionPermitted: false,
  refundable: false,
  providerTicketRef: 'SMOU-HOLD-882',
  settlement: {
    authorizedAmount: { minorUnits: 500, currency: 'EUR' },
    providerPaymentRef: 'PAY-HOLD-882',
    updatedAt: '2026-12-06T11:00:02+01:00',
  },
  lastSyncedAt: '2026-12-06T11:00:02+01:00',
};

export const barcelonaReleasedSettlement: Settlement = {
  authorizedAmount: { minorUnits: 500, currency: 'EUR' },
  settledAmount: { minorUnits: 145, currency: 'EUR' },
  releasedHoldAmount: { minorUnits: 355, currency: 'EUR' },
  providerPaymentRef: 'PAY-HOLD-882',
  updatedAt: '2026-12-06T11:35:00+01:00',
};

export const barcelonaEndedSession: ParkingSession = {
  ...barcelonaActiveSession,
  status: 'ENDED',
  paymentStatus: 'HOLD_RELEASED',
  endedAt: '2026-12-06T11:35:00+01:00',
  settlement: barcelonaReleasedSettlement,
  lastSyncedAt: '2026-12-06T11:35:02+01:00',
};

export const madridVehicle: VehicleRef = {
  plate: '9012 GHI',
  country: 'ES',
  environmentalBadge: 'ECO',
};

export const madridPreparedOperation: PreparedOperation = {
  operationId: 'op-mad-start-001',
  intent: {
    kind: 'start',
    zoneRef: 'SER-011-VERDE',
    tariffRef: '1',
    vehicle: madridVehicle,
    durationSeconds: 3600,
  },
  expiresAt: '2026-12-06T12:03:00+01:00',
  quote: {
    base: { minorUnits: 105, currency: 'EUR' },
    fee: { minorUnits: 0, currency: 'EUR' },
    tax: { minorUnits: 0, currency: 'EUR' },
    total: { minorUnits: 105, currency: 'EUR' },
  },
  providerAuthorizationRef: 'CIM-AUTH-4455',
};

export const madridCancelNoticeIntent: ParkingIntent = {
  kind: 'cancel-notice',
  noticeRef: 'SER-AVISO-99210',
  vehicle: madridVehicle,
};

export const madridParkingSegment: ParkingSegment = {
  id: 'mad:arcgis:layer4:33102',
  cityId: 'madrid',
  zoneId: 'mad:barrio:011',
  localZoneCode: '011',
  regulationType: 'Verde',
  layout: 'Linea',
  capacity: 14,
  geometry: {
    type: 'LineString',
    coordinates: [
      [-3.7038, 40.4168],
      [-3.7031, 40.4172],
    ],
  },
  provenance: {
    source: 'madrid:geoportal:ser:layer4',
    sourceId: '33102',
    updatedAt: '2026-12-06T09:00:00Z',
    projectionNormalizedTo: 'EPSG:4326',
  },
};

export const zaragozaUnknownOutcome: ParkingOutcome = {
  kind: 'unknown',
  providerRef: 'OPS-PENDING-CHECK',
};
