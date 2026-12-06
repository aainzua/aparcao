import type {
  Coordinates,
  FreeSpace,
  ParkingMeter,
  ParkingSegment,
  ParkingZone,
} from '@aparcao/parking-sdk';
import {
  colors,
  computeMapViewport,
  projectLonLat,
  projectPolygonBounds,
  radii,
  spacing,
  type MapLonLat,
} from '@aparcao/ui';
import { useMemo } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import {
  ZARAGOZA_CATALOG_ATTRIBUTION,
  getZoneDisplayParts,
} from '../parking-model';

export type DemoMapCanvasProps = {
  zones: readonly ParkingZone[];
  segments: readonly ParkingSegment[];
  meters: readonly ParkingMeter[];
  gpsCoordinates: Coordinates;
  gpsLabel: string;
  selectedZoneCode: string | null;
  showFreeSpacesCapability: boolean;
  freeSpacesEnabled: boolean;
  freeSpacesLoading: boolean;
  freeSpaces: readonly FreeSpace[];
  selectedSpaceId: string | null;
  onSelectZone: (zoneCode: string) => void;
  onSelectFreeSpace: (space: FreeSpace) => void;
  onToggleFreeSpaces: () => void;
  onPressGps: () => void;
};

function collectAllZonePoints(zones: readonly ParkingZone[]): MapLonLat[] {
  const points: MapLonLat[] = [];
  for (const zone of zones) {
    if (zone.geometry.type === 'Polygon') {
      const outer = zone.geometry.coordinates[0];
      if (outer !== undefined) {
        points.push(...outer);
      }
    } else if (zone.geometry.type === 'MultiPolygon') {
      for (const poly of zone.geometry.coordinates) {
        const outer = poly[0];
        if (outer !== undefined) {
          points.push(...outer);
        }
      }
    } else if (zone.geometry.type === 'Point') {
      points.push(zone.geometry.coordinates);
    }
    if (zone.center !== undefined) {
      points.push(zone.center);
    }
  }
  return points;
}

function getZoneOuterRing(zone: ParkingZone): readonly MapLonLat[] {
  if (zone.geometry.type === 'Polygon') {
    return zone.geometry.coordinates[0] ?? [];
  }
  if (zone.geometry.type === 'MultiPolygon') {
    return zone.geometry.coordinates[0]?.[0] ?? [];
  }
  if (zone.geometry.type === 'Point') {
    return [zone.geometry.coordinates];
  }
  return [];
}

function isOrangeRegulation(regulationType: string): boolean {
  return regulationType.toUpperCase().includes('NARANJA');
}

const STREET_DIAGONALS_A = [-12, 8, 28, 48, 68, 88];
const STREET_DIAGONALS_B = [18, 44, 70, 96];

/** Mapa interactivo de Zaragoza fiel a concepto.svg con zonas reguladas, GPS y capa de plazas libres. */
export function DemoMapCanvas({
  zones,
  segments,
  meters,
  gpsCoordinates,
  gpsLabel,
  selectedZoneCode,
  showFreeSpacesCapability,
  freeSpacesEnabled,
  freeSpacesLoading,
  freeSpaces,
  selectedSpaceId,
  onSelectZone,
  onSelectFreeSpace,
  onToggleFreeSpaces,
  onPressGps,
}: DemoMapCanvasProps) {
  const viewport = useMemo(() => {
    const zonePoints = collectAllZonePoints(zones);
    return computeMapViewport([...zonePoints, gpsCoordinates], {
      insetLeftPct: 6,
      insetRightPct: 6,
      insetTopPct: 22,
      insetBottomPct: 6,
    });
  }, [zones, gpsCoordinates]);

  const gpsProjected = useMemo(
    () => projectLonLat(gpsCoordinates, viewport),
    [gpsCoordinates, viewport],
  );

  const zoneLayouts = useMemo(
    () =>
      zones.map((zone) => {
        const ring = getZoneOuterRing(zone);
        const box = projectPolygonBounds(ring, viewport);
        const selected = zone.localZoneCode === selectedZoneCode;
        const orange = isOrangeRegulation(zone.regulationType);
        const parts = getZoneDisplayParts(zone);
        const zoneSpaces =
          showFreeSpacesCapability && freeSpacesEnabled
            ? freeSpaces.filter(
                (space) => space.zoneCode === zone.localZoneCode,
              )
            : [];
        const hasFreeSpace = zoneSpaces.length > 0;
        const hasSelectedFreeSpace =
          selectedSpaceId !== null &&
          zoneSpaces.some((space) => space.spaceId === selectedSpaceId);

        return {
          zone,
          box,
          selected,
          orange,
          parts,
          freeSpaceCount: zoneSpaces.length,
          hasFreeSpace,
          hasSelectedFreeSpace,
        };
      }),
    [
      zones,
      viewport,
      selectedZoneCode,
      showFreeSpacesCapability,
      freeSpacesEnabled,
      freeSpaces,
      selectedSpaceId,
    ],
  );

  const selectedFreeSpace = useMemo(
    () =>
      selectedSpaceId !== null
        ? freeSpaces.find((space) => space.spaceId === selectedSpaceId) ?? null
        : null,
    [freeSpaces, selectedSpaceId],
  );

  return (
    <View style={styles.canvas} accessible={false}>
      {/* Escenario cartográfico sin solapamiento con cabecera ni pie de controles */}
      <View style={styles.mapStage} accessible={false}>
        {/* Trama de calles base inspirada en concepto.svg */}
        <View style={styles.streetLayer} pointerEvents="none">
          {STREET_DIAGONALS_A.map((leftPct) => (
            <View
              key={`st-a-${leftPct}`}
              style={[styles.streetLineA, { left: `${leftPct}%` }]}
            />
          ))}
          {STREET_DIAGONALS_B.map((topPct) => (
            <View
              key={`st-b-${topPct}`}
              style={[styles.streetLineB, { top: `${topPct}%` }]}
            />
          ))}

          {/* Río Ebro */}
          <View style={styles.riverBand} />
          <Text style={styles.riverLabel}>Ebro</Text>
        </View>

        {/* Capa 2: Polígonos interactivos de zonas reguladas */}
        {zoneLayouts.map((layout) => {
          const accessibilityLabel = layout.hasFreeSpace
            ? `Seleccionar ${layout.zone.displayName}, código ${layout.zone.localZoneCode}, ${
                layout.freeSpaceCount === 1
                  ? '1 plaza libre disponible'
                  : `${layout.freeSpaceCount} plazas libres disponibles`
              }`
            : `Seleccionar ${layout.zone.displayName}, código ${layout.zone.localZoneCode}`;

          return (
            <Pressable
              key={layout.zone.id}
              onPress={() => onSelectZone(layout.zone.localZoneCode)}
              style={({ pressed }) => [
                styles.zonePolygon,
                {
                  left: `${layout.box.leftPct}%`,
                  top: `${layout.box.topPct}%`,
                  width: `${layout.box.widthPct}%`,
                  height: `${layout.box.heightPct}%`,
                  backgroundColor: layout.orange
                    ? layout.selected
                      ? colors.orangeZoneFillSelected
                      : colors.orangeZoneFill
                    : layout.selected
                      ? colors.blueZoneFillSelected
                      : colors.blueZoneFill,
                  borderColor: layout.orange ? colors.orangeZone : colors.blueZone,
                  borderWidth: layout.selected ? 2.5 : 1.5,
                },
                pressed && styles.pressed,
              ]}
              accessibilityRole="button"
              accessibilityLabel={accessibilityLabel}
              accessibilityState={{ selected: layout.selected }}
            />
          );
        })}

        {/* Capa 3: Segmentos de vía, parquímetros, plazas libres y GPS sobre el relleno translúcido */}
        <View style={styles.overlayLayer} pointerEvents="none">
          {segments.map((segment) => {
            const coords =
              segment.geometry.type === 'LineString'
                ? segment.geometry.coordinates
                : [];
            const start = coords[0];
            const end = coords[coords.length - 1];
            if (start === undefined || end === undefined) {
              return null;
            }
            const midLon = (start[0] + end[0]) / 2;
            const midLat = (start[1] + end[1]) / 2;
            const pt = projectLonLat([midLon, midLat], viewport);
            const orange = isOrangeRegulation(segment.regulationType);

            return (
              <View
                key={segment.id}
                style={[
                  styles.segmentTick,
                  {
                    left: `${pt.xPct}%`,
                    top: `${pt.yPct}%`,
                    backgroundColor: orange ? colors.orangeZone : colors.primary,
                  },
                ]}
              />
            );
          })}

          {meters.map((meter) => {
            const pt = projectLonLat(meter.coordinates, viewport);
            return (
              <View
                key={meter.id}
                style={[
                  styles.meterDot,
                  {
                    left: `${pt.xPct}%`,
                    top: `${pt.yPct}%`,
                  },
                ]}
              />
            );
          })}

          {/* Indicadores visuales no interactivos de plazas libres (FREE_SPACES) */}
          {showFreeSpacesCapability && freeSpacesEnabled
            ? freeSpaces.map((space) => {
                const pt = projectLonLat(space.coordinates, viewport);
                const active = space.spaceId === selectedSpaceId;
                return (
                  <View
                    key={space.spaceId}
                    style={[
                      styles.freeSpaceDot,
                      active && styles.freeSpaceDotActive,
                      {
                        left: `${pt.xPct}%`,
                        top: `${pt.yPct}%`,
                      },
                    ]}
                  />
                );
              })
            : null}

          {/* Marcador GPS del usuario */}
          <View
            style={[
              styles.gpsMarkerContainer,
              {
                left: `${gpsProjected.xPct}%`,
                top: `${gpsProjected.yPct}%`,
              },
            ]}
          >
            <View style={styles.gpsHalo} />
            <View style={styles.gpsCore} />
          </View>
        </View>

        {/* Capa 4: Etiquetas de zona ancladas estrictamente encima del borde superior de cada polígono */}
        <View style={styles.zoneLabelLayer} pointerEvents="box-none">
          {zoneLayouts.map((layout) => (
            <Pressable
              key={`label-${layout.zone.id}`}
              onPress={() => onSelectZone(layout.zone.localZoneCode)}
              style={({ pressed }) => [
                styles.zoneLabelButton,
                {
                  left: `${layout.box.leftPct}%`,
                  width: `${layout.box.widthPct}%`,
                  bottom: `${100 - layout.box.topPct}%`,
                },
                pressed && styles.pressed,
              ]}
              accessible={false}
              importantForAccessibility="no-hide-descendants"
              accessibilityElementsHidden
            >
              <View
                style={[
                  styles.zoneChip,
                  layout.orange ? styles.zoneChipOrange : styles.zoneChipBlue,
                ]}
              >
                <Text
                  style={[
                    styles.zoneCodeLabel,
                    layout.orange ? styles.zoneCodeOrange : styles.zoneCodeBlue,
                  ]}
                >
                  {layout.zone.localZoneCode}
                </Text>
                {layout.hasFreeSpace ? (
                  <View
                    style={[
                      styles.zoneFreeSpaceDot,
                      layout.hasSelectedFreeSpace &&
                        styles.zoneFreeSpaceDotActive,
                    ]}
                  />
                ) : null}
              </View>
              <Text style={styles.zoneNeighborhoodLabel} numberOfLines={1}>
                {layout.parts.subtitle}
              </Text>
            </Pressable>
          ))}
        </View>
      </View>

      {/* Pie del mapa en flujo normal para evitar solapamientos al hacer wrap */}
      <View style={styles.footerArea} pointerEvents="box-none">
        {showFreeSpacesCapability &&
        freeSpacesEnabled &&
        freeSpaces.length > 0 ? (
          <View style={styles.freeSpaceChipRow}>
            {freeSpaces.map((space) => {
              const active = space.spaceId === selectedSpaceId;
              return (
                <Pressable
                  key={space.spaceId}
                  onPress={() => onSelectFreeSpace(space)}
                  style={({ pressed }) => [
                    styles.freeSpaceChip,
                    active && styles.freeSpaceChipActive,
                    pressed && styles.pressed,
                  ]}
                  accessibilityRole="button"
                  accessibilityLabel={`Plaza libre ${space.spaceId}, zona ${space.zoneCode ?? 'sin código'}, disponible unos ${space.availableMinutes ?? 10} minutos`}
                  accessibilityState={{ selected: active }}
                >
                  <Text
                    style={[
                      styles.freeSpaceChipText,
                      active && styles.freeSpaceChipTextActive,
                    ]}
                  >
                    P · {space.spaceId} (~{space.availableMinutes ?? 10} min)
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}

        {showFreeSpacesCapability &&
        freeSpacesEnabled &&
        selectedFreeSpace !== null ? (
          <View style={styles.freeSpaceCallout}>
            <Text style={styles.freeSpaceCalloutTitle}>
              Plaza libre {selectedFreeSpace.spaceId}
            </Text>
            <Text style={styles.freeSpaceCalloutDetail}>
              {selectedFreeSpace.zoneCode ?? 'Zona'} · estimación ~
              {selectedFreeSpace.availableMinutes ?? 10} min
            </Text>
          </View>
        ) : null}

        <View style={styles.bottomControlsRow} pointerEvents="box-none">
          <View style={styles.attributionPill} accessibilityRole="text">
            <Text style={styles.attributionText}>
              {ZARAGOZA_CATALOG_ATTRIBUTION}
            </Text>
          </View>

          <View style={styles.rightControls}>
            {showFreeSpacesCapability ? (
              <Pressable
                onPress={onToggleFreeSpaces}
                style={({ pressed }) => [
                  styles.controlPill,
                  freeSpacesEnabled && styles.controlPillActive,
                  pressed && styles.pressed,
                ]}
                accessibilityRole="switch"
                accessibilityLabel="Mostrar capa de plazas libres"
                accessibilityState={{ checked: freeSpacesEnabled }}
                hitSlop={4}
              >
                <Text
                  style={[
                    styles.controlPillText,
                    freeSpacesEnabled && styles.controlPillTextActive,
                  ]}
                >
                  {freeSpacesLoading ? 'Plazas…' : 'Plazas libres'}
                </Text>
              </Pressable>
            ) : null}

            <Pressable
              onPress={onPressGps}
              style={({ pressed }) => [
                styles.gpsButton,
                pressed && styles.pressed,
              ]}
              accessibilityRole="button"
              accessibilityLabel={`Centrar GPS o simular ubicación. Ubicación actual: ${gpsLabel}`}
              hitSlop={4}
            >
              <Text style={styles.gpsButtonText}>GPS</Text>
            </Pressable>
          </View>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  canvas: {
    flex: 1,
    backgroundColor: colors.mapBackdrop,
  },
  mapStage: {
    flex: 1,
    minHeight: 260,
    overflow: 'hidden',
    position: 'relative',
  },
  footerArea: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    gap: spacing.xs + 2,
    zIndex: 2,
  },
  streetLayer: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  streetLineA: {
    position: 'absolute',
    top: -40,
    bottom: -40,
    width: 10,
    backgroundColor: colors.surface,
    opacity: 0.78,
    transform: [{ rotate: '-20deg' }],
  },
  streetLineB: {
    position: 'absolute',
    left: -40,
    right: -40,
    height: 9,
    backgroundColor: colors.surface,
    opacity: 0.78,
    transform: [{ rotate: '-10deg' }],
  },
  riverBand: {
    position: 'absolute',
    left: -30,
    right: -30,
    top: '34%',
    height: 24,
    backgroundColor: colors.river,
    opacity: 0.9,
    transform: [{ rotate: '6deg' }],
  },
  riverLabel: {
    position: 'absolute',
    left: '10%',
    top: '36%',
    fontSize: 11,
    fontWeight: '600',
    color: colors.textMuted,
  },
  overlayLayer: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  zoneLabelLayer: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  zonePolygon: {
    position: 'absolute',
    minHeight: 44,
    minWidth: 44,
    borderRadius: radii.md,
  },
  zoneLabelButton: {
    position: 'absolute',
    minHeight: 44,
    minWidth: 44,
    alignItems: 'center',
    justifyContent: 'flex-end',
    paddingBottom: 3,
    gap: 2,
  },
  zoneChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: radii.sm,
  },
  zoneChipBlue: {
    backgroundColor: colors.surface,
  },
  zoneChipOrange: {
    backgroundColor: colors.surface,
  },
  zoneFreeSpaceDot: {
    width: 7,
    height: 7,
    borderRadius: radii.pill,
    backgroundColor: colors.success,
  },
  zoneFreeSpaceDotActive: {
    backgroundColor: colors.primary,
  },
  zoneCodeLabel: {
    fontSize: 11,
    fontWeight: '700',
  },
  zoneCodeBlue: {
    color: colors.primaryText,
  },
  zoneCodeOrange: {
    color: colors.orangeZoneText,
  },
  zoneNeighborhoodLabel: {
    fontSize: 11,
    fontWeight: '600',
    color: colors.textPrimary,
    backgroundColor: 'rgba(255, 255, 255, 0.72)',
    paddingHorizontal: 4,
    borderRadius: 4,
  },
  segmentTick: {
    position: 'absolute',
    width: 18,
    height: 4,
    borderRadius: radii.pill,
    marginLeft: -9,
    marginTop: -2,
    opacity: 0.75,
  },
  meterDot: {
    position: 'absolute',
    width: 8,
    height: 8,
    borderRadius: radii.pill,
    marginLeft: -4,
    marginTop: -4,
    backgroundColor: colors.textPrimary,
    borderWidth: 1.5,
    borderColor: colors.surface,
  },
  gpsMarkerContainer: {
    position: 'absolute',
    width: 30,
    height: 30,
    marginLeft: -15,
    marginTop: -15,
    alignItems: 'center',
    justifyContent: 'center',
  },
  gpsHalo: {
    position: 'absolute',
    width: 28,
    height: 28,
    borderRadius: radii.pill,
    backgroundColor: colors.primary,
    opacity: 0.22,
  },
  gpsCore: {
    width: 14,
    height: 14,
    borderRadius: radii.pill,
    backgroundColor: colors.primary,
    borderWidth: 2.5,
    borderColor: colors.surface,
  },
  freeSpaceDot: {
    position: 'absolute',
    width: 12,
    height: 12,
    marginLeft: -6,
    marginTop: -6,
    borderRadius: radii.pill,
    backgroundColor: colors.success,
    borderWidth: 2,
    borderColor: colors.surface,
    opacity: 0.9,
  },
  freeSpaceDotActive: {
    backgroundColor: colors.primary,
    transform: [{ scale: 1.25 }],
    opacity: 1,
  },
  freeSpaceChipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.xs + 2,
  },
  freeSpaceChip: {
    minHeight: 44,
    minWidth: 44,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: spacing.md,
    paddingVertical: 8,
    borderRadius: radii.pill,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.success,
  },
  freeSpaceChipActive: {
    backgroundColor: colors.primary,
    borderColor: colors.primary,
  },
  freeSpaceChipText: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.successText,
  },
  freeSpaceChipTextActive: {
    color: colors.surface,
  },
  freeSpaceCallout: {
    alignSelf: 'flex-start',
    backgroundColor: colors.surface,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.success,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
    shadowColor: colors.textPrimary,
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.1,
    shadowRadius: 6,
    elevation: 3,
  },
  freeSpaceCalloutTitle: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.successText,
  },
  freeSpaceCalloutDetail: {
    fontSize: 11,
    color: colors.textSecondary,
  },
  bottomControlsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'flex-end',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  attributionPill: {
    flex: 1,
    minWidth: 140,
    backgroundColor: 'rgba(255, 255, 255, 0.88)',
    borderRadius: radii.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: 4,
    borderWidth: 1,
    borderColor: colors.border,
  },
  attributionText: {
    fontSize: 10,
    color: colors.textSecondary,
  },
  rightControls: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: spacing.xs + 2,
  },
  controlPill: {
    minHeight: 44,
    minWidth: 44,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: spacing.md,
    paddingVertical: 8,
    borderRadius: radii.pill,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    shadowColor: colors.textPrimary,
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.1,
    shadowRadius: 4,
    elevation: 2,
  },
  controlPillActive: {
    backgroundColor: colors.successSoft,
    borderColor: colors.success,
  },
  controlPillText: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.textSecondary,
  },
  controlPillTextActive: {
    color: colors.successText,
  },
  gpsButton: {
    minHeight: 44,
    minWidth: 44,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: spacing.md,
    paddingVertical: 8,
    borderRadius: radii.pill,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    shadowColor: colors.textPrimary,
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.1,
    shadowRadius: 4,
    elevation: 2,
  },
  gpsButtonText: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  pressed: {
    opacity: 0.8,
  },
});
