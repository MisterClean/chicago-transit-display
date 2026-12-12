import type { DistanceUnit, Origin } from './types';

export function distanceMeters(a: Origin, b: Origin): number {
  const radians = (n: number) => n * Math.PI / 180;
  const lat = radians(b.lat - a.lat);
  const lon = radians(b.lon - a.lon);
  const h = Math.sin(lat / 2) ** 2 + Math.cos(radians(a.lat)) * Math.cos(radians(b.lat)) * Math.sin(lon / 2) ** 2;
  return 6371008.8 * 2 * Math.asin(Math.sqrt(Math.min(1, h)));
}

export function formatDistance(meters: number, unit: DistanceUnit = 'imperial'): string {
  if (!Number.isFinite(meters) || meters < 0) return '—';
  if (unit === 'imperial') {
    const feet = meters / .3048;
    if (feet < 10) return `${Math.round(feet)} ft`;
    if (feet < 1000) return `${Math.round(feet / 10) * 10} ft`;
    const miles = feet / 5280;
    return `${Number(miles.toFixed(miles < 2 ? 2 : 1))} mi`;
  }
  if (meters < 10) return `${Math.round(meters)} m`;
  return meters < 1000 ? `${Math.round(meters / 10) * 10} m` : `${(meters / 1000).toFixed(1)} km`;
}

export function compassHeading(degrees: number) {
  return ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(degrees / 45) % 8];
}

// Local north-up bearing. At Chicago distances the tangent plane is accurate
// well within an eight-point compass sector.
export function compass(from: Origin, to: Origin) {
  const dx = (to.lon - from.lon) * Math.cos(from.lat * Math.PI / 180);
  const dy = to.lat - from.lat;
  if (!dx && !dy) return undefined;
  const sector = (Math.round(Math.atan2(dx, dy) * 4 / Math.PI) + 8) % 8;
  return { heading: compassHeading(sector * 45), degrees: sector * 45 };
}
