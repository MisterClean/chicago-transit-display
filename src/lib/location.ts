import { distanceMeters } from './format';
import type { Origin, Place, Selection } from './types';

export const validOrigin = (lat: number, lon: number) => Number.isFinite(lat) && Number.isFinite(lon) && lat >= 41.6 && lat <= 42.1 && lon >= -88 && lon <= -87.45;

// A street can match hundreds of intersections. Keep stations such as
// “Damen” and “Damen Blue” ahead of those results before applying the cap.
export function findStopsByName(places: Place[], search: string, divvy: boolean) {
  const query = search.trim().toLowerCase();
  if (!query) return [];
  const exact: Place[] = [];
  const partial: Place[] = [];
  for (const place of places) {
    if (!divvy && place.kind === 'shared_station') continue;
    const name = place.name.toLowerCase();
    const withRoute = query.startsWith(name + ' ') && place.routes.some(route => name + ' ' + route.toLowerCase() === query);
    if (name === query || withRoute) exact.push(place);
    else if (name.includes(query)) partial.push(place);
  }
  return [...exact, ...partial].slice(0, 20);
}

export function nearbyLocationOptions(origin: Origin, places: Place[]) {
  const nearby = places.map(place => ({ ...place, distance: distanceMeters(origin, place) }))
    .filter(place => place.distance <= 1600)
    .sort((a, b) => a.distance - b.distance || a.id.localeCompare(b.id));
  // Leave room for all three vehicle searches, even at transfer stations.
  const limits = { bus_stop: 6, rail_station: 1, shared_station: 1, metra_station: 1 };
  const served = new Set<string>();
  let unknown = 0;
  const suggestions = nearby.filter(place => {
    if ((place.kind === 'bus_stop' || place.kind === 'shared_station') && place.distance > 800) return false;
    if (limits[place.kind] === 0) return false;
    if (place.kind === 'bus_stop') {
      const services = place.routes.map(route => route + ':' + (place.direction ?? ''));
      if (!services.length && ++unknown > 2) return false;
      if (services.length && services.every(key => served.has(key))) return false;
      services.forEach(key => served.add(key));
    }
    limits[place.kind]--;
    return true;
  });
  return { suggestions, suggestedName: nearby[0]?.distance <= 400 ? nearby[0].name.slice(0, 80) : 'My neighborhood' };
}

export function selectionsForPlaces(places: Place[]): Selection[] {
  return places.map((place, index) => ({
    id: `location:${crypto.randomUUID?.() ?? `${Date.now()}-${index}`}`,
    place_id: place.id, limit: 2,
  }));
}

export function stopName(place: Place) {
  if (place.kind !== 'bus_stop') return place.name;
  return place.name.replace(/ [A-Za-z/]+ Line Station$/, ' station').replace(/ \([A-Za-z/]+ Line\)$/, '');
}

export function directionLabel(direction?: string) {
  if (!direction) return '';
  const names: Record<string, string> = { North: 'N', South: 'S', East: 'E', West: 'W', Northeast: 'NE', Northwest: 'NW', Southeast: 'SE', Southwest: 'SW' };
  const short = names[direction.replace(/bound$/, '')];
  return short ? short + 'B' : direction;
}
