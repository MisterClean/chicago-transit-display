import { describe, expect, it } from 'vitest';
import { compass, distanceMeters, formatDistance } from '../src/lib/geo';

describe('approximate straight-line distances', () => {
  const origin = { lat: 41.89, lon: -87.63 };

  it('returns zero for the same location and is symmetric', () => {
    const destination = { lat: 41.9, lon: -87.64 };
    expect(distanceMeters(origin, origin)).toBe(0);
    expect(distanceMeters(origin, destination)).toBeCloseTo(distanceMeters(destination, origin), 6);
  });

  it('reports local compass bearings without inventing a direction at the pin', () => {
    expect(compass(origin, origin)).toBeUndefined();
    expect(compass(origin, { ...origin, lon: -87.64 })).toEqual({ heading: 'W', degrees: 270 });
    expect(compass(origin, { lat: 41.90, lon: -87.62 })?.heading).toBe('NE');
  });

  it('returns geographically correct Chicago distances in meters', () => {
    expect(distanceMeters(origin, { ...origin, lat: 41.9 })).toBeCloseTo(1_111.95, 0);
    expect(distanceMeters(origin, { ...origin, lon: -87.62 })).toBeGreaterThan(820);
    expect(distanceMeters(origin, { ...origin, lon: -87.62 })).toBeLessThan(830);
  });

  it('formats small and large distances without claiming walking time', () => {
    expect(formatDistance(150)).toBe('490 ft');
    expect(formatDistance(800)).toBe('0.5 mi');
    expect(formatDistance(1609.344)).toBe('1 mi');
    expect(formatDistance(NaN)).toBe('—');
    expect(formatDistance(150, 'metric')).toMatch(/150\s?m/);
    expect(formatDistance(1_200, 'metric')).toMatch(/1\.2\s?km/);
    expect(formatDistance(150)).not.toMatch(/walk|min/i);
  });
});
