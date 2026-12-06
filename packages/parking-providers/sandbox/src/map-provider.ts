import {
  SdkError,
  boundsSchema,
  parkingMeterSchema,
  parkingSegmentSchema,
  parkingZoneSchema,
  type Bounds,
  type Coordinates,
  type GeoJsonGeometry,
  type ParkingMapProvider,
  type ParkingMeter,
  type ParkingSegment,
  type ParkingZone,
} from '@aparcao/parking-sdk';
import { assertNotAborted, cloneValue } from './internal';
import {
  SANDBOX_MAP_PROVIDER_ID,
  ZARAGOZA_SANDBOX_METERS,
  ZARAGOZA_SANDBOX_SEGMENTS,
  ZARAGOZA_SANDBOX_ZONES,
} from './zaragoza-data';

export interface SandboxMapProviderOptions {
  readonly id?: string | undefined;
  readonly zones?: readonly ParkingZone[] | undefined;
  readonly segments?: readonly ParkingSegment[] | undefined;
  readonly meters?: readonly ParkingMeter[] | undefined;
}

function validateNonEmptyId(id: string | undefined, fallback: string): string {
  const resolved = id ?? fallback;
  if (resolved.trim().length === 0) {
    throw new SdkError('VALIDATION_ERROR', 'SandboxMapProvider id must be non-empty');
  }
  return resolved;
}

function parseBounds(bounds: Bounds): Bounds {
  const parsed = boundsSchema.safeParse(bounds);
  if (!parsed.success) {
    throw new SdkError('VALIDATION_ERROR', `Invalid bounds: ${parsed.error.message}`);
  }
  return parsed.data;
}

function pointInBounds(point: Coordinates, [west, south, east, north]: Bounds): boolean {
  const [lon, lat] = point;
  return lon >= west && lon <= east && lat >= south && lat <= north;
}

function collectGeometryCoordinates(geometry: GeoJsonGeometry): Coordinates[] {
  switch (geometry.type) {
    case 'Point':
      return [geometry.coordinates];
    case 'LineString':
      return geometry.coordinates;
    case 'MultiLineString':
    case 'Polygon':
      return geometry.coordinates.flat();
    case 'MultiPolygon':
      return geometry.coordinates.flat(2);
  }
}

function extentOverlapsBounds(geometry: GeoJsonGeometry, bounds: Bounds): boolean {
  const coords = collectGeometryCoordinates(geometry);
  if (coords.length === 0) {
    return false;
  }

  let minLon = Number.POSITIVE_INFINITY;
  let minLat = Number.POSITIVE_INFINITY;
  let maxLon = Number.NEGATIVE_INFINITY;
  let maxLat = Number.NEGATIVE_INFINITY;

  for (const [lon, lat] of coords) {
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
  }

  const [west, south, east, north] = bounds;
  return maxLon >= west && minLon <= east && maxLat >= south && minLat <= north;
}

function segmentIntersectsBounds(
  p1: Coordinates,
  p2: Coordinates,
  [west, south, east, north]: Bounds,
): boolean {
  const [x1, y1] = p1;
  const [x2, y2] = p2;
  const dx = x2 - x1;
  const dy = y2 - y1;

  let t0 = 0;
  let t1 = 1;

  const edges: readonly [number, number][] = [
    [-dx, x1 - west],
    [dx, east - x1],
    [-dy, y1 - south],
    [dy, north - y1],
  ];

  for (const [p, q] of edges) {
    if (p === 0) {
      if (q < 0) {
        return false;
      }
      continue;
    }
    const r = q / p;
    if (p < 0) {
      if (r > t1) {
        return false;
      }
      if (r > t0) {
        t0 = r;
      }
    } else {
      if (r < t0) {
        return false;
      }
      if (r < t1) {
        t1 = r;
      }
    }
  }

  return t0 <= t1;
}

function polylineIntersectsBounds(coords: readonly Coordinates[], bounds: Bounds): boolean {
  if (coords.length === 0) {
    return false;
  }
  if (coords.length === 1) {
    return pointInBounds(coords[0]!, bounds);
  }
  for (let i = 0; i < coords.length - 1; i += 1) {
    if (segmentIntersectsBounds(coords[i]!, coords[i + 1]!, bounds)) {
      return true;
    }
  }
  return false;
}

function pointInRing(point: Coordinates, ring: readonly Coordinates[]): boolean {
  const [px, py] = point;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const [xi, yi] = ring[i]!;
    const [xj, yj] = ring[j]!;
    const intersects =
      (yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersects) {
      inside = !inside;
    }
  }
  return inside;
}

function pointInPolygon(point: Coordinates, rings: readonly (readonly Coordinates[])[]): boolean {
  if (rings.length === 0 || !pointInRing(point, rings[0]!)) {
    return false;
  }
  for (let i = 1; i < rings.length; i += 1) {
    if (pointInRing(point, rings[i]!)) {
      return false;
    }
  }
  return true;
}

function ringIntersectsBounds(ring: readonly Coordinates[], bounds: Bounds): boolean {
  if (ring.length === 0) {
    return false;
  }
  if (ring.length === 1) {
    return pointInBounds(ring[0]!, bounds);
  }
  for (let i = 0; i < ring.length; i += 1) {
    const p1 = ring[i]!;
    const p2 = ring[(i + 1) % ring.length]!;
    if (segmentIntersectsBounds(p1, p2, bounds)) {
      return true;
    }
  }
  return false;
}

function assertClosedPolygonRings(geometry: GeoJsonGeometry): void {
  const polygons =
    geometry.type === 'Polygon'
      ? [geometry.coordinates]
      : geometry.type === 'MultiPolygon'
        ? geometry.coordinates
        : [];

  for (const rings of polygons) {
    for (const ring of rings) {
      if (ring.length < 4) {
        throw new SdkError('VALIDATION_ERROR', 'Polygon ring must contain at least 4 coordinates');
      }
      const first = ring[0]!;
      const last = ring[ring.length - 1]!;
      if (first[0] !== last[0] || first[1] !== last[1]) {
        throw new SdkError(
          'VALIDATION_ERROR',
          'Polygon ring must be closed (first coordinate must equal last coordinate)',
        );
      }
    }
  }
}

function polygonIntersectsBounds(
  rings: readonly (readonly Coordinates[])[],
  bounds: Bounds,
): boolean {
  if (rings.length === 0) {
    return false;
  }
  for (const ring of rings) {
    if (ringIntersectsBounds(ring, bounds)) {
      return true;
    }
  }
  const [west, south, east, north] = bounds;
  const corners: readonly Coordinates[] = [
    [west, south],
    [east, south],
    [east, north],
    [west, north],
  ];
  return corners.some((corner) => pointInPolygon(corner, rings));
}

function geometryIntersectsBounds(geometry: GeoJsonGeometry, bounds: Bounds): boolean {
  if (!extentOverlapsBounds(geometry, bounds)) {
    return false;
  }
  switch (geometry.type) {
    case 'Point':
      return pointInBounds(geometry.coordinates, bounds);
    case 'LineString':
      return polylineIntersectsBounds(geometry.coordinates, bounds);
    case 'MultiLineString':
      return geometry.coordinates.some((line) => polylineIntersectsBounds(line, bounds));
    case 'Polygon':
      return polygonIntersectsBounds(geometry.coordinates, bounds);
    case 'MultiPolygon':
      return geometry.coordinates.some((poly) => polygonIntersectsBounds(poly, bounds));
  }
}

/** Proveedor cartográfico local determinista con zonas ficticias de Zaragoza (EPSG:4326). */
export class SandboxMapProvider implements ParkingMapProvider {
  readonly id: string;
  private readonly zones: readonly ParkingZone[];
  private readonly segments: readonly ParkingSegment[];
  private readonly meters: readonly ParkingMeter[];

  constructor(options: SandboxMapProviderOptions = {}) {
    this.id = validateNonEmptyId(options.id, SANDBOX_MAP_PROVIDER_ID);

    const rawZones = options.zones ?? ZARAGOZA_SANDBOX_ZONES;
    const rawSegments = options.segments ?? ZARAGOZA_SANDBOX_SEGMENTS;
    const rawMeters = options.meters ?? ZARAGOZA_SANDBOX_METERS;

    try {
      this.zones = rawZones.map((zone) => {
        const parsed = parkingZoneSchema.parse(zone);
        assertClosedPolygonRings(parsed.geometry);
        return cloneValue(parsed);
      });
      this.segments = rawSegments.map((seg) => {
        const parsed = parkingSegmentSchema.parse(seg);
        assertClosedPolygonRings(parsed.geometry);
        return cloneValue(parsed);
      });
      this.meters = rawMeters.map((meter) => cloneValue(parkingMeterSchema.parse(meter)));
    } catch (error) {
      if (error instanceof SdkError) {
        throw error;
      }
      throw new SdkError('VALIDATION_ERROR', 'Invalid map catalog fixture in SandboxMapProvider', {
        cause: error,
      });
    }
  }

  async getZones(
    cityId: string,
    bounds?: Bounds | undefined,
    signal?: AbortSignal | undefined,
  ): Promise<ParkingZone[]> {
    assertNotAborted(signal);
    const parsedBounds = bounds !== undefined ? parseBounds(bounds) : undefined;

    return this.zones
      .filter((zone) => {
        if (zone.cityId !== cityId) {
          return false;
        }
        return parsedBounds === undefined || geometryIntersectsBounds(zone.geometry, parsedBounds);
      })
      .map((zone) => cloneValue(zone));
  }

  async getSegments(
    cityId: string,
    bounds: Bounds,
    signal?: AbortSignal | undefined,
  ): Promise<ParkingSegment[]> {
    assertNotAborted(signal);
    const parsedBounds = parseBounds(bounds);

    return this.segments
      .filter(
        (segment) =>
          segment.cityId === cityId && geometryIntersectsBounds(segment.geometry, parsedBounds),
      )
      .map((segment) => cloneValue(segment));
  }

  async getMeters(
    cityId: string,
    bounds: Bounds,
    signal?: AbortSignal | undefined,
  ): Promise<ParkingMeter[]> {
    assertNotAborted(signal);
    const parsedBounds = parseBounds(bounds);

    return this.meters
      .filter(
        (meter) => meter.cityId === cityId && pointInBounds(meter.coordinates, parsedBounds),
      )
      .map((meter) => cloneValue(meter));
  }
}
