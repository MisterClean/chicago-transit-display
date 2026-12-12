import { compass, distanceMeters } from './geo';
import { availableVehicles } from './presentation';
import type { BoardCard, Place, Vehicle } from './types';

export type Ride = Vehicle & { code: string };

// The feed has no street address. Only name an intersection if a nearby
// catalog entry gives us one. Never send a vehicle coordinate to a geocoder.
function nearbyLandmark(vehicle: Vehicle, places: Place[]) {
  let nearest = 120;
  let name: string | undefined;
  let station: Place | undefined;
  let stationDistance = 200;
  for (const place of places) {
    if (Math.abs(place.lat - vehicle.lat) > .0019 || Math.abs(place.lon - vehicle.lon) > .0025) continue;
    const distance = distanceMeters(vehicle, place);
    if (place.kind === 'rail_station' && distance < stationDistance) {
      station = place;
      stationDistance = distance;
    }
    if (place.name.includes(' & ') && distance < nearest) {
      nearest = distance;
      name = place.name.replace(/ \(.+\)$/, '');
    }
  }
  if (name) return 'Near ' + name;
  if (!station) return undefined;
  const direction = compass(station, vehicle);
  const prefix = stationDistance > 50 && direction ? direction.heading + ' of ' : 'Near ';
  return prefix + station.name + ' station';
}

export function nearbyRides(cards: BoardCard[], now: number, online: boolean, places: Place[]) {
  const rides = new Map<string, Ride>();
  const counts = { electric: 0, scooter: 0, classic: 0 };
  for (const card of cards) {
    for (const vehicle of availableVehicles(card, now, online)) {
      if (rides.has(vehicle.id)) continue;
      const prefix = vehicle.type === 'scooter' ? 'S' : vehicle.type === 'electric' ? 'B' : 'P';
      rides.set(vehicle.id, {
        ...vehicle, code: prefix + ++counts[vehicle.type],
        location_label: vehicle.location_label || nearbyLandmark(vehicle, places),
      });
    }
  }
  return rides;
}
