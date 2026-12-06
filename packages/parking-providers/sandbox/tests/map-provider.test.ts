import { describe, expect, it } from 'vitest';
import {
  SdkError,
  parkingMeterSchema,
  parkingSegmentSchema,
  parkingZoneSchema,
  type Bounds,
} from '@aparcao/parking-sdk';
import {
  DEFAULT_ZARAGOZA_VEHICLE,
  SANDBOX_MAP_PROVIDER_ID,
  SandboxMapProvider,
  ZARAGOZA_CITY_ID,
  ZARAGOZA_SANDBOX_FREE_SPACES,
  ZARAGOZA_SANDBOX_METERS,
  ZARAGOZA_SANDBOX_SEGMENTS,
  ZARAGOZA_SANDBOX_ZONES,
  ZARAGOZA_SANDBOX_ZONE_TARIFFS,
} from '../src/index';

describe('SandboxMapProvider', () => {
  it('returns valid EPSG:4326 Zaragoza zones, segments and meters matching concepto.svg', async () => {
    const mapProvider = new SandboxMapProvider();
    expect(mapProvider.id).toBe(SANDBOX_MAP_PROVIDER_ID);

    const zones = await mapProvider.getZones(ZARAGOZA_CITY_ID);
    expect(zones).toHaveLength(ZARAGOZA_SANDBOX_ZONES.length);
    expect(zones.map((z) => z.localZoneCode)).toEqual(['ESRO', 'ESNA', 'ESUN']);

    for (const zone of zones) {
      expect(parkingZoneSchema.parse(zone)).toEqual(zone);
      expect(zone.provenance.projectionNormalizedTo).toBe('EPSG:4326');
      expect(zone.geometry.type).toBe('Polygon');
      if (zone.geometry.type === 'Polygon') {
        const ring = zone.geometry.coordinates[0]!;
        expect(ring.length).toBeGreaterThanOrEqual(4);
        expect(ring[0]).toEqual(ring[ring.length - 1]);
      }
    }

    const zaragozaBounds: Bounds = [-0.91, 41.63, -0.86, 41.67];
    const segments = await mapProvider.getSegments(ZARAGOZA_CITY_ID, zaragozaBounds);
    expect(segments).toHaveLength(3);
    for (const segment of segments) {
      expect(parkingSegmentSchema.parse(segment)).toEqual(segment);
      expect(segment.provenance.projectionNormalizedTo).toBe('EPSG:4326');
    }

    const meters = await mapProvider.getMeters(ZARAGOZA_CITY_ID, zaragozaBounds);
    expect(meters).toHaveLength(3);
    for (const meter of meters) {
      expect(parkingMeterSchema.parse(meter)).toEqual(meter);
      expect(meter.provenance.projectionNormalizedTo).toBe('EPSG:4326');
    }
  });

  it('filters by cityId and exact 2D geometry intersection with bounds', async () => {
    const mapProvider = new SandboxMapProvider();

    expect(await mapProvider.getZones('madrid')).toEqual([]);
    expect(await mapProvider.getSegments('madrid', [-1, 41, 0, 42])).toEqual([]);
    expect(await mapProvider.getMeters('madrid', [-1, 41, 0, 42])).toEqual([]);

    // Bounds intersecting ESRO polygon, segment and meter
    const partialEsroBounds: Bounds = [-0.885, 41.65, -0.88, 41.652];
    expect((await mapProvider.getZones(ZARAGOZA_CITY_ID, partialEsroBounds)).map((z) => z.localZoneCode)).toEqual([
      'ESRO',
    ]);
    expect((await mapProvider.getSegments(ZARAGOZA_CITY_ID, partialEsroBounds)).map((s) => s.localZoneCode)).toEqual([
      'ESRO',
    ]);
    expect((await mapProvider.getMeters(ZARAGOZA_CITY_ID, partialEsroBounds)).map((m) => m.meterCode)).toEqual([
      'ZGZ-EXP-101',
    ]);

    // Viewport inside ESRO segment AABB [-0.8828..-0.8794, 41.6510..41.6518] that does NOT touch the diagonal segment
    const segmentMissBounds: Bounds = [-0.8828, 41.65172, -0.8827, 41.65179];
    expect(await mapProvider.getSegments(ZARAGOZA_CITY_ID, segmentMissBounds)).toEqual([]);
    // Yet that same viewport lies strictly inside the ESRO polygon
    expect((await mapProvider.getZones(ZARAGOZA_CITY_ID, segmentMissBounds)).map((z) => z.localZoneCode)).toEqual([
      'ESRO',
    ]);

    // Viewport crossing the ESRO segment midpoint (-0.8811, 41.6514) returns ESRO segment
    const segmentHitBounds: Bounds = [-0.8815, 41.6512, -0.8805, 41.6516];
    expect((await mapProvider.getSegments(ZARAGOZA_CITY_ID, segmentHitBounds)).map((s) => s.localZoneCode)).toEqual([
      'ESRO',
    ]);

    // Disjoint bounds return empty
    const outsideBounds: Bounds = [-0.869, 41.66, -0.86, 41.67];
    expect(await mapProvider.getZones(ZARAGOZA_CITY_ID, outsideBounds)).toEqual([]);
    expect(await mapProvider.getSegments(ZARAGOZA_CITY_ID, outsideBounds)).toEqual([]);
    expect(await mapProvider.getMeters(ZARAGOZA_CITY_ID, outsideBounds)).toEqual([]);
  });

  it('rejects invalid bounds, invalid constructor fixtures and pre-aborted signals', async () => {
    const mapProvider = new SandboxMapProvider();
    const invalidBounds = [-0.85, 41.65, -0.9, 41.66] as unknown as Bounds;

    await expect(mapProvider.getZones(ZARAGOZA_CITY_ID, invalidBounds)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    await expect(mapProvider.getSegments(ZARAGOZA_CITY_ID, invalidBounds)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    await expect(mapProvider.getMeters(ZARAGOZA_CITY_ID, invalidBounds)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });

    const controller = new AbortController();
    controller.abort();
    await expect(
      mapProvider.getZones(ZARAGOZA_CITY_ID, undefined, controller.signal),
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      retryable: false,
    });
    await expect(
      mapProvider.getSegments(ZARAGOZA_CITY_ID, [-1, 41, 0, 42], controller.signal),
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      retryable: false,
    });
    await expect(
      mapProvider.getMeters(ZARAGOZA_CITY_ID, [-1, 41, 0, 42], controller.signal),
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      retryable: false,
    });

    expect(() => new SandboxMapProvider({ id: '   ' })).toThrowError(SdkError);

    expect(
      () =>
        new SandboxMapProvider({
          zones: [
            {
              ...ZARAGOZA_SANDBOX_ZONES[0]!,
              geometry: {
                type: 'Polygon',
                coordinates: [
                  [
                    [-0.8845, 41.6495],
                    [-0.878, 41.6495],
                    [-0.878, 41.6535],
                    [-0.8845, 41.6535],
                  ],
                ],
              },
            },
          ],
        }),
    ).toThrowError(SdkError);
  });

  it('defensively clones zones, segments and meters and deep-freezes canonical fixture exports', async () => {
    // Canonical exports are deep-frozen so future instances cannot be poisoned
    expect(Object.isFrozen(DEFAULT_ZARAGOZA_VEHICLE)).toBe(true);
    expect(Object.isFrozen(ZARAGOZA_SANDBOX_ZONES)).toBe(true);
    expect(Object.isFrozen(ZARAGOZA_SANDBOX_ZONES[0])).toBe(true);
    expect(Object.isFrozen(ZARAGOZA_SANDBOX_SEGMENTS)).toBe(true);
    expect(Object.isFrozen(ZARAGOZA_SANDBOX_SEGMENTS[0])).toBe(true);
    expect(Object.isFrozen(ZARAGOZA_SANDBOX_METERS)).toBe(true);
    expect(Object.isFrozen(ZARAGOZA_SANDBOX_METERS[0])).toBe(true);
    expect(Object.isFrozen(ZARAGOZA_SANDBOX_FREE_SPACES)).toBe(true);
    expect(Object.isFrozen(ZARAGOZA_SANDBOX_ZONE_TARIFFS)).toBe(true);

    const mapProvider = new SandboxMapProvider();
    const zaragozaBounds: Bounds = [-0.91, 41.63, -0.86, 41.67];

    const firstZones = await mapProvider.getZones(ZARAGOZA_CITY_ID);
    firstZones[0]!.displayName = 'MUTATED';
    if (firstZones[0]!.geometry.type === 'Polygon') {
      firstZones[0]!.geometry.coordinates[0]![0]![0] = 0;
    }

    const secondZones = await mapProvider.getZones(ZARAGOZA_CITY_ID);
    expect(secondZones[0]!.displayName).toBe('Zona azul — Centro');
    if (secondZones[0]!.geometry.type === 'Polygon') {
      expect(secondZones[0]!.geometry.coordinates[0]![0]![0]).toBe(-0.8845);
    }

    const firstSegments = await mapProvider.getSegments(ZARAGOZA_CITY_ID, zaragozaBounds);
    firstSegments[0]!.regulationType = 'MUTATED';
    if (firstSegments[0]!.geometry.type === 'LineString') {
      firstSegments[0]!.geometry.coordinates[0]![0] = 0;
    }
    const secondSegments = await mapProvider.getSegments(ZARAGOZA_CITY_ID, zaragozaBounds);
    expect(secondSegments[0]!.regulationType).toBe('AZUL');
    if (secondSegments[0]!.geometry.type === 'LineString') {
      expect(secondSegments[0]!.geometry.coordinates[0]![0]).toBe(-0.8828);
    }

    const firstMeters = await mapProvider.getMeters(ZARAGOZA_CITY_ID, zaragozaBounds);
    firstMeters[0]!.label = 'MUTATED';
    firstMeters[0]!.coordinates[0] = 0;
    const secondMeters = await mapProvider.getMeters(ZARAGOZA_CITY_ID, zaragozaBounds);
    expect(secondMeters[0]!.label).toBe('Expendedor Centro Independencia');
    expect(secondMeters[0]!.coordinates[0]).toBe(-0.8812);
  });
});
