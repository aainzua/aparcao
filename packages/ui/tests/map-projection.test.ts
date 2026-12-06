import { describe, expect, it } from 'vitest';
import {
  computeMapViewport,
  projectLonLat,
  projectPolygonBounds,
  type MapLonLat,
} from '../src/map-projection';

describe('@aparcao/ui map projection', () => {
  const esroRing: readonly MapLonLat[] = [
    [-0.8845, 41.6495],
    [-0.878, 41.6495],
    [-0.878, 41.6535],
    [-0.8845, 41.6535],
    [-0.8845, 41.6495],
  ];
  const esnaRing: readonly MapLonLat[] = [
    [-0.8775, 41.652],
    [-0.87, 41.652],
    [-0.87, 41.6565],
    [-0.8775, 41.6565],
    [-0.8775, 41.652],
  ];
  const esunRing: readonly MapLonLat[] = [
    [-0.901, 41.64],
    [-0.894, 41.64],
    [-0.894, 41.645],
    [-0.901, 41.645],
    [-0.901, 41.64],
  ];

  it('computes viewport and projects northern latitudes higher on screen (smaller yPct)', () => {
    const viewport = computeMapViewport([...esroRing, ...esnaRing, ...esunRing]);
    const northPoint = projectLonLat([-0.8738, 41.6542], viewport); // ESNA (Ebro)
    const southPoint = projectLonLat([-0.8975, 41.6425], viewport); // ESUN (Universidad)

    expect(northPoint.yPct).toBeLessThan(southPoint.yPct);
    expect(northPoint.xPct).toBeGreaterThan(southPoint.xPct);
    expect(northPoint.xPct).toBeGreaterThanOrEqual(viewport.insetLeftPct);
    expect(northPoint.xPct).toBeLessThanOrEqual(100 - viewport.insetRightPct);
    expect(northPoint.yPct).toBeGreaterThanOrEqual(viewport.insetTopPct);
    expect(northPoint.yPct).toBeLessThanOrEqual(100 - viewport.insetBottomPct);
  });

  it('handles empty or degenerate coordinates safely', () => {
    const emptyViewport = computeMapViewport([]);
    expect(emptyViewport.maxLon).toBeGreaterThan(emptyViewport.minLon);
    expect(emptyViewport.maxLat).toBeGreaterThan(emptyViewport.minLat);

    const singleViewport = computeMapViewport([[-0.8809, 41.6516]]);
    const pt = projectLonLat([-0.8809, 41.6516], singleViewport);
    expect(pt.xPct).toBeGreaterThan(0);
    expect(pt.xPct).toBeLessThan(100);
    expect(pt.yPct).toBeGreaterThan(0);
    expect(pt.yPct).toBeLessThan(100);
  });

  it('projects polygon bounding boxes with guaranteed minimum touch target', () => {
    const viewport = computeMapViewport([...esroRing, ...esnaRing, ...esunRing]);
    const esroBox = projectPolygonBounds(esroRing, viewport);
    const esnaBox = projectPolygonBounds(esnaRing, viewport);

    expect(esroBox.widthPct).toBeGreaterThanOrEqual(14);
    expect(esroBox.heightPct).toBeGreaterThanOrEqual(14);
    expect(esnaBox.centerXPct).toBeGreaterThan(esroBox.centerXPct);
  });
});
