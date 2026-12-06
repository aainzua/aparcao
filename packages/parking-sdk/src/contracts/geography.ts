import { z } from 'zod';
import {
  boundsSchema,
  coordinatesSchema,
  isoDateTimeSchema,
  parkingRightSchema,
} from './primitives';

export const geoJsonGeometrySchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('Point'),
    coordinates: coordinatesSchema,
  }),
  z.object({
    type: z.literal('LineString'),
    coordinates: z.array(coordinatesSchema).min(2),
  }),
  z.object({
    type: z.literal('MultiLineString'),
    coordinates: z.array(z.array(coordinatesSchema).min(2)).min(1),
  }),
  z.object({
    type: z.literal('Polygon'),
    coordinates: z.array(z.array(coordinatesSchema).min(4)).min(1),
  }),
  z.object({
    type: z.literal('MultiPolygon'),
    coordinates: z.array(z.array(z.array(coordinatesSchema).min(4)).min(1)).min(1),
  }),
]);
export type GeoJsonGeometry = z.infer<typeof geoJsonGeometrySchema>;

export const sourceProvenanceSchema = z.object({
  source: z.string().min(1),
  sourceId: z.string().min(1),
  updatedAt: isoDateTimeSchema,
  validUntil: isoDateTimeSchema.optional(),
  projectionNormalizedTo: z.literal('EPSG:4326'),
});
export type SourceProvenance = z.infer<typeof sourceProvenanceSchema>;

export const citySchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  timezone: z.string().min(1),
  country: z.string().regex(/^[A-Z]{2}$/),
  bounds: boundsSchema.optional(),
  enabled: z.boolean(),
  catalogVersion: z.string().min(1).optional(),
  updatedAt: isoDateTimeSchema,
});
export type City = z.infer<typeof citySchema>;

export const parkingZoneSchema = z.object({
  id: z.string().min(1),
  cityId: z.string().min(1),
  localZoneCode: z.string().min(1),
  displayName: z.string().min(1),
  regulationType: z.string().min(1),
  rights: z.array(parkingRightSchema).min(1),
  geometry: geoJsonGeometrySchema,
  center: coordinatesSchema.optional(),
  provenance: sourceProvenanceSchema,
});
export type ParkingZone = z.infer<typeof parkingZoneSchema>;

export const parkingSegmentSchema = z.object({
  id: z.string().min(1),
  cityId: z.string().min(1),
  zoneId: z.string().min(1).optional(),
  localZoneCode: z.string().min(1).optional(),
  regulationType: z.string().min(1),
  layout: z.string().min(1).optional(),
  capacity: z.number().int().nonnegative().optional(),
  geometry: geoJsonGeometrySchema,
  provenance: sourceProvenanceSchema,
});
export type ParkingSegment = z.infer<typeof parkingSegmentSchema>;

export const parkingMeterSchema = z.object({
  id: z.string().min(1),
  cityId: z.string().min(1),
  meterCode: z.string().min(1),
  zoneId: z.string().min(1).optional(),
  coordinates: coordinatesSchema,
  label: z.string().min(1).optional(),
  provenance: sourceProvenanceSchema,
});
export type ParkingMeter = z.infer<typeof parkingMeterSchema>;

export const freeSpaceSchema = z.object({
  spaceId: z.string().min(1),
  zoneCode: z.string().min(1).optional(),
  coordinates: coordinatesSchema,
  availableMinutes: z.number().int().positive().optional(),
  updatedAt: isoDateTimeSchema.optional(),
});
export type FreeSpace = z.infer<typeof freeSpaceSchema>;

export const freeSpacesRequestSchema = z.object({
  coordinates: coordinatesSchema,
  radiusMinutes: z.number().int().positive().optional(),
  maxResults: z.number().int().positive().optional(),
});
export type FreeSpacesRequest = z.infer<typeof freeSpacesRequestSchema>;
