import {
  SDK_VERSION,
  providerBindingSchema,
  type FreeSpace,
  type ParkingMeter,
  type ParkingNotice,
  type ParkingRight,
  type ParkingSegment,
  type ParkingZone,
  type ProviderBinding,
  type VehicleRef,
} from '@aparcao/parking-sdk';
import { cloneValue, deepFreeze } from './internal';

export const ZARAGOZA_CITY_ID = 'zaragoza';
export const SANDBOX_OPS_PROVIDER_ID = 'sandbox-ops';
export const SANDBOX_MAP_PROVIDER_ID = 'sandbox-map';
export const SANDBOX_REDSYS_URL = 'https://sandbox.redsys.invalid/sis/realizarPago';
export const SANDBOX_REDSYS_HOST = 'sandbox.redsys.invalid';

export const DEFAULT_ZARAGOZA_VEHICLE: VehicleRef = deepFreeze({
  plate: '1234 ABC',
  country: 'ES',
});

export interface SandboxTariffRule {
  readonly tariffRef: string;
  readonly code: string;
  readonly label: string;
  readonly right: ParkingRight;
  readonly refundable: boolean;
  readonly minorUnitsPerHour: number;
  readonly minChargeMinorUnits: number;
}

export interface SandboxZoneTariffConfig {
  readonly zoneCode: string;
  readonly zoneLabel: string;
  readonly maxDurationSeconds: number;
  readonly stepSeconds: number;
  readonly tariffs: readonly SandboxTariffRule[];
}

const DEMO_CATALOG_UPDATED_AT = '2026-12-06T00:00:00Z';

export const ZARAGOZA_SANDBOX_ZONES: readonly ParkingZone[] = deepFreeze([
  {
    id: 'sandbox:zgz:zone:esro',
    cityId: ZARAGOZA_CITY_ID,
    localZoneCode: 'ESRO',
    displayName: 'Zona azul — Centro',
    regulationType: 'AZUL',
    rights: ['visitor', 'resident'],
    center: [-0.8809, 41.6516],
    geometry: {
      type: 'Polygon',
      coordinates: [
        [
          [-0.8845, 41.6495],
          [-0.878, 41.6495],
          [-0.878, 41.6535],
          [-0.8845, 41.6535],
          [-0.8845, 41.6495],
        ],
      ],
    },
    provenance: {
      source: 'sandbox:zaragoza-demo',
      sourceId: 'sandbox:zgz:esro',
      updatedAt: DEMO_CATALOG_UPDATED_AT,
      projectionNormalizedTo: 'EPSG:4326',
    },
  },
  {
    id: 'sandbox:zgz:zone:esna',
    cityId: ZARAGOZA_CITY_ID,
    localZoneCode: 'ESNA',
    displayName: 'Zona naranja — Ebro',
    regulationType: 'NARANJA',
    rights: ['visitor', 'resident'],
    center: [-0.8738, 41.6542],
    geometry: {
      type: 'Polygon',
      coordinates: [
        [
          [-0.8775, 41.652],
          [-0.87, 41.652],
          [-0.87, 41.6565],
          [-0.8775, 41.6565],
          [-0.8775, 41.652],
        ],
      ],
    },
    provenance: {
      source: 'sandbox:zaragoza-demo',
      sourceId: 'sandbox:zgz:esna',
      updatedAt: DEMO_CATALOG_UPDATED_AT,
      projectionNormalizedTo: 'EPSG:4326',
    },
  },
  {
    id: 'sandbox:zgz:zone:esun',
    cityId: ZARAGOZA_CITY_ID,
    localZoneCode: 'ESUN',
    displayName: 'Zona azul — Universidad',
    regulationType: 'AZUL',
    rights: ['visitor', 'resident'],
    center: [-0.8975, 41.6425],
    geometry: {
      type: 'Polygon',
      coordinates: [
        [
          [-0.901, 41.64],
          [-0.894, 41.64],
          [-0.894, 41.645],
          [-0.901, 41.645],
          [-0.901, 41.64],
        ],
      ],
    },
    provenance: {
      source: 'sandbox:zaragoza-demo',
      sourceId: 'sandbox:zgz:esun',
      updatedAt: DEMO_CATALOG_UPDATED_AT,
      projectionNormalizedTo: 'EPSG:4326',
    },
  },
]);

export const ZARAGOZA_SANDBOX_SEGMENTS: readonly ParkingSegment[] = deepFreeze([
  {
    id: 'sandbox:zgz:segment:esro-1',
    cityId: ZARAGOZA_CITY_ID,
    zoneId: 'sandbox:zgz:zone:esro',
    localZoneCode: 'ESRO',
    regulationType: 'AZUL',
    layout: 'Linea',
    capacity: 22,
    geometry: {
      type: 'LineString',
      coordinates: [
        [-0.8828, 41.651],
        [-0.8794, 41.6518],
      ],
    },
    provenance: {
      source: 'sandbox:zaragoza-demo',
      sourceId: 'sandbox:zgz:seg:esro-1',
      updatedAt: DEMO_CATALOG_UPDATED_AT,
      projectionNormalizedTo: 'EPSG:4326',
    },
  },
  {
    id: 'sandbox:zgz:segment:esna-1',
    cityId: ZARAGOZA_CITY_ID,
    zoneId: 'sandbox:zgz:zone:esna',
    localZoneCode: 'ESNA',
    regulationType: 'NARANJA',
    layout: 'Bateria',
    capacity: 18,
    geometry: {
      type: 'LineString',
      coordinates: [
        [-0.876, 41.6532],
        [-0.8715, 41.6552],
      ],
    },
    provenance: {
      source: 'sandbox:zaragoza-demo',
      sourceId: 'sandbox:zgz:seg:esna-1',
      updatedAt: DEMO_CATALOG_UPDATED_AT,
      projectionNormalizedTo: 'EPSG:4326',
    },
  },
  {
    id: 'sandbox:zgz:segment:esun-1',
    cityId: ZARAGOZA_CITY_ID,
    zoneId: 'sandbox:zgz:zone:esun',
    localZoneCode: 'ESUN',
    regulationType: 'AZUL',
    layout: 'Linea',
    capacity: 16,
    geometry: {
      type: 'LineString',
      coordinates: [
        [-0.8995, 41.6414],
        [-0.8955, 41.6435],
      ],
    },
    provenance: {
      source: 'sandbox:zaragoza-demo',
      sourceId: 'sandbox:zgz:seg:esun-1',
      updatedAt: DEMO_CATALOG_UPDATED_AT,
      projectionNormalizedTo: 'EPSG:4326',
    },
  },
]);

export const ZARAGOZA_SANDBOX_METERS: readonly ParkingMeter[] = deepFreeze([
  {
    id: 'sandbox:zgz:meter:esro-01',
    cityId: ZARAGOZA_CITY_ID,
    meterCode: 'ZGZ-EXP-101',
    zoneId: 'sandbox:zgz:zone:esro',
    coordinates: [-0.8812, 41.6514],
    label: 'Expendedor Centro Independencia',
    provenance: {
      source: 'sandbox:zaragoza-demo',
      sourceId: 'sandbox:zgz:meter:esro-01',
      updatedAt: DEMO_CATALOG_UPDATED_AT,
      projectionNormalizedTo: 'EPSG:4326',
    },
  },
  {
    id: 'sandbox:zgz:meter:esna-01',
    cityId: ZARAGOZA_CITY_ID,
    meterCode: 'ZGZ-EXP-201',
    zoneId: 'sandbox:zgz:zone:esna',
    coordinates: [-0.874, 41.654],
    label: 'Expendedor Ribera Ebro',
    provenance: {
      source: 'sandbox:zaragoza-demo',
      sourceId: 'sandbox:zgz:meter:esna-01',
      updatedAt: DEMO_CATALOG_UPDATED_AT,
      projectionNormalizedTo: 'EPSG:4326',
    },
  },
  {
    id: 'sandbox:zgz:meter:esun-01',
    cityId: ZARAGOZA_CITY_ID,
    meterCode: 'ZGZ-EXP-301',
    zoneId: 'sandbox:zgz:zone:esun',
    coordinates: [-0.8972, 41.6422],
    label: 'Expendedor Campus Universidad',
    provenance: {
      source: 'sandbox:zaragoza-demo',
      sourceId: 'sandbox:zgz:meter:esun-01',
      updatedAt: DEMO_CATALOG_UPDATED_AT,
      projectionNormalizedTo: 'EPSG:4326',
    },
  },
]);

export const ZARAGOZA_SANDBOX_FREE_SPACES: readonly FreeSpace[] = deepFreeze([
  {
    spaceId: 'SPC-ESRO-01',
    zoneCode: 'ESRO',
    coordinates: [-0.8809, 41.6516],
    availableMinutes: 12,
  },
  {
    spaceId: 'SPC-ESRO-02',
    zoneCode: 'ESRO',
    coordinates: [-0.8822, 41.6508],
    availableMinutes: 18,
  },
  {
    spaceId: 'SPC-ESNA-01',
    zoneCode: 'ESNA',
    coordinates: [-0.8738, 41.6542],
    availableMinutes: 25,
  },
  {
    spaceId: 'SPC-ESNA-02',
    zoneCode: 'ESNA',
    coordinates: [-0.8752, 41.6534],
    availableMinutes: 8,
  },
  {
    spaceId: 'SPC-ESUN-01',
    zoneCode: 'ESUN',
    coordinates: [-0.8975, 41.6425],
    availableMinutes: 20,
  },
]);

export const ZARAGOZA_SANDBOX_ZONE_TARIFFS: readonly SandboxZoneTariffConfig[] = deepFreeze([
  {
    zoneCode: 'ESRO',
    zoneLabel: 'Zona azul — Centro',
    maxDurationSeconds: 7200,
    stepSeconds: 900,
    tariffs: [
      {
        tariffRef: 'rot',
        code: 'ROT',
        label: 'Rotación',
        right: 'visitor',
        refundable: true,
        minorUnitsPerHour: 120,
        minChargeMinorUnits: 30,
      },
      {
        tariffRef: 'res',
        code: 'RES',
        label: 'Residente',
        right: 'resident',
        refundable: false,
        minorUnitsPerHour: 40,
        minChargeMinorUnits: 20,
      },
    ],
  },
  {
    zoneCode: 'ESNA',
    zoneLabel: 'Zona naranja — Ebro',
    maxDurationSeconds: 10800,
    stepSeconds: 900,
    tariffs: [
      {
        tariffRef: 'rot',
        code: 'ROT',
        label: 'Rotación',
        right: 'visitor',
        refundable: true,
        minorUnitsPerHour: 80,
        minChargeMinorUnits: 20,
      },
      {
        tariffRef: 'res',
        code: 'RES',
        label: 'Residente',
        right: 'resident',
        refundable: false,
        minorUnitsPerHour: 40,
        minChargeMinorUnits: 20,
      },
    ],
  },
  {
    zoneCode: 'ESUN',
    zoneLabel: 'Zona azul — Universidad',
    maxDurationSeconds: 7200,
    stepSeconds: 900,
    tariffs: [
      {
        tariffRef: 'rot',
        code: 'ROT',
        label: 'Rotación',
        right: 'visitor',
        refundable: true,
        minorUnitsPerHour: 120,
        minChargeMinorUnits: 30,
      },
      {
        tariffRef: 'res',
        code: 'RES',
        label: 'Residente',
        right: 'resident',
        refundable: false,
        minorUnitsPerHour: 40,
        minChargeMinorUnits: 20,
      },
    ],
  },
]);

export function createDefaultZaragozaNotices(referenceNowMs: number): ParkingNotice[] {
  const safeNowMs = Number.isFinite(referenceNowMs)
    ? Math.trunc(referenceNowMs)
    : Date.now();
  return [
    {
      noticeRef: 'DEN-ZGZ-DEMO-001',
      vehicle: cloneValue(DEFAULT_ZARAGOZA_VEHICLE),
      zoneRef: 'ESRO',
      issuedAt: new Date(safeNowMs - 1_800_000).toISOString(),
      amount: { minorUnits: 300, currency: 'EUR' },
      cancellable: true,
      reason: 'Exceso de tiempo autorizado (simulación)',
      deadlineAt: new Date(safeNowMs + 7_200_000).toISOString(),
    },
    {
      noticeRef: 'DEN-ZGZ-DEMO-002',
      vehicle: cloneValue(DEFAULT_ZARAGOZA_VEHICLE),
      zoneRef: 'ESNA',
      issuedAt: new Date(safeNowMs - 3_600_000).toISOString(),
      amount: { minorUnits: 6000, currency: 'EUR' },
      cancellable: false,
      reason: 'Estacionamiento en carga y descarga (no anulable en simulación)',
    },
  ];
}

export function createSandboxOpsBinding(
  overrides: Partial<ProviderBinding> = {},
): ProviderBinding {
  const base: Record<string, unknown> = {
    id: 'bind-zaragoza-sandbox-ops',
    cityId: ZARAGOZA_CITY_ID,
    providerId: SANDBOX_OPS_PROVIDER_ID,
    mode: 'sandbox',
    environment: 'demo',
    enabled: true,
    newSessionsEnabled: true,
    extensionsEnabled: true,
    queriesEnabled: true,
    minimumSdkVersion: SDK_VERSION,
    validFrom: '2026-01-01T00:00:00Z',
  };

  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) {
      base[key] = value;
    }
  }

  return providerBindingSchema.parse(base);
}
