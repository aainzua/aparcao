export type MapLonLat = readonly [number, number];

export interface MapViewportInsets {
  readonly insetLeftPct: number;
  readonly insetRightPct: number;
  readonly insetTopPct: number;
  readonly insetBottomPct: number;
}

export interface MapViewport {
  readonly minLon: number;
  readonly maxLon: number;
  readonly minLat: number;
  readonly maxLat: number;
  readonly insetLeftPct: number;
  readonly insetRightPct: number;
  readonly insetTopPct: number;
  readonly insetBottomPct: number;
}

export interface ProjectedPoint {
  readonly xPct: number;
  readonly yPct: number;
}

export interface ProjectedBox {
  readonly leftPct: number;
  readonly topPct: number;
  readonly widthPct: number;
  readonly heightPct: number;
  readonly centerXPct: number;
  readonly centerYPct: number;
}

const DEFAULT_INSETS: MapViewportInsets = {
  insetLeftPct: 8,
  insetRightPct: 8,
  insetTopPct: 30,
  insetBottomPct: 16,
};

function clampPct(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.min(100, value));
}

/**
 * Calcula una ventana cartográfica normalizada en porcentajes para un conjunto de coordenadas WGS84.
 */
export function computeMapViewport(
  points: readonly MapLonLat[],
  insets?: Partial<MapViewportInsets>,
): MapViewport {
  const resolvedInsets: MapViewportInsets = {
    insetLeftPct: insets?.insetLeftPct ?? DEFAULT_INSETS.insetLeftPct,
    insetRightPct: insets?.insetRightPct ?? DEFAULT_INSETS.insetRightPct,
    insetTopPct: insets?.insetTopPct ?? DEFAULT_INSETS.insetTopPct,
    insetBottomPct: insets?.insetBottomPct ?? DEFAULT_INSETS.insetBottomPct,
  };

  if (points.length === 0) {
    return {
      minLon: -0.905,
      maxLon: -0.868,
      minLat: 41.638,
      maxLat: 41.658,
      ...resolvedInsets,
    };
  }

  let minLon = Number.POSITIVE_INFINITY;
  let maxLon = Number.NEGATIVE_INFINITY;
  let minLat = Number.POSITIVE_INFINITY;
  let maxLat = Number.NEGATIVE_INFINITY;

  for (const [lon, lat] of points) {
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
  }

  const lonSpan = maxLon - minLon;
  const latSpan = maxLat - minLat;
  const minSpan = 0.004;

  if (lonSpan < minSpan) {
    const pad = (minSpan - lonSpan) / 2;
    minLon -= pad;
    maxLon += pad;
  }
  if (latSpan < minSpan) {
    const pad = (minSpan - latSpan) / 2;
    minLat -= pad;
    maxLat += pad;
  }

  return {
    minLon,
    maxLon,
    minLat,
    maxLat,
    ...resolvedInsets,
  };
}

/**
 * Proyecta una coordenada `[lon, lat]` WGS84 a porcentajes `[0..100]` con el Norte arriba.
 */
export function projectLonLat(
  point: MapLonLat,
  viewport: MapViewport,
): ProjectedPoint {
  const [lon, lat] = point;
  const lonSpan = Math.max(1e-9, viewport.maxLon - viewport.minLon);
  const latSpan = Math.max(1e-9, viewport.maxLat - viewport.minLat);

  const usableWidth = Math.max(
    1,
    100 - viewport.insetLeftPct - viewport.insetRightPct,
  );
  const usableHeight = Math.max(
    1,
    100 - viewport.insetTopPct - viewport.insetBottomPct,
  );

  const rawX =
    viewport.insetLeftPct + ((lon - viewport.minLon) / lonSpan) * usableWidth;
  // Latitud mayor (más al Norte) corresponde a menor coordenada Y en pantalla.
  const rawY =
    viewport.insetTopPct +
    (1 - (lat - viewport.minLat) / latSpan) * usableHeight;

  return {
    xPct: clampPct(rawX),
    yPct: clampPct(rawY),
  };
}

/**
 * Proyecta el contorno de un polígono a una caja en porcentaje con tamaño táctil mínimo garantizado.
 */
export function projectPolygonBounds(
  ring: readonly MapLonLat[],
  viewport: MapViewport,
): ProjectedBox {
  if (ring.length === 0) {
    const center = projectLonLat(
      [
        (viewport.minLon + viewport.maxLon) / 2,
        (viewport.minLat + viewport.maxLat) / 2,
      ],
      viewport,
    );
    return {
      leftPct: clampPct(center.xPct - 10),
      topPct: clampPct(center.yPct - 10),
      widthPct: 20,
      heightPct: 20,
      centerXPct: center.xPct,
      centerYPct: center.yPct,
    };
  }

  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (const point of ring) {
    const projected = projectLonLat(point, viewport);
    if (projected.xPct < minX) minX = projected.xPct;
    if (projected.xPct > maxX) maxX = projected.xPct;
    if (projected.yPct < minY) minY = projected.yPct;
    if (projected.yPct > maxY) maxY = projected.yPct;
  }

  const rawWidth = maxX - minX;
  const rawHeight = maxY - minY;
  const minTouchPct = 14;
  const widthPct = Math.max(minTouchPct, rawWidth);
  const heightPct = Math.max(minTouchPct, rawHeight);
  const centerXPct = (minX + maxX) / 2;
  const centerYPct = (minY + maxY) / 2;
  const leftPct = clampPct(Math.min(100 - widthPct, centerXPct - widthPct / 2));
  const topPct = clampPct(Math.min(100 - heightPct, centerYPct - heightPct / 2));

  return {
    leftPct,
    topPct,
    widthPct: Math.min(100, widthPct),
    heightPct: Math.min(100, heightPct),
    centerXPct: leftPct + Math.min(100, widthPct) / 2,
    centerYPct: topPct + Math.min(100, heightPct) / 2,
  };
}
