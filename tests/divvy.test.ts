import { describe, expect, it } from 'vitest';
import { createDemoBoard, defaultConfig, demoCatalog } from '../src/lib/demo';
import { nearbyRides } from '../src/lib/divvy';

const now = Date.parse('2026-12-12T16:00:00Z');
const [, , , , bikes, scooters] = createDemoBoard(defaultConfig, new Date(now)).cards;

describe('Divvy wayfinding', () => {
  it('deduplicates rides from overlapping searches and drops stale observations', () => {
    const rides = nearbyRides([bikes, scooters, bikes], now, true, []);
    expect([...rides.keys()]).toEqual([...bikes.vehicles, ...scooters.vehicles].map(ride => ride.id));
    expect(nearbyRides([bikes, scooters], now + 91_000, true, []).size).toBe(0);
    expect(nearbyRides([bikes, scooters], now, false, []).size).toBe(0);
  });

  it('refers to a nearby intersection or station only when the catalog supports it', () => {
    const ride = scooters.vehicles[0];
    const intersection = { ...demoCatalog.places[1], lat: ride.lat + .0005, lon: ride.lon };
    const station = { ...demoCatalog.places[0], lat: ride.lat, lon: ride.lon - .001 };
    const label = (places: typeof demoCatalog.places) => nearbyRides([scooters], now, true, places).get(ride.id)?.location_label;
    expect(label([station, intersection])).toBe('Near Grand & Franklin');
    expect(label([station])).toBe('E of Merchandise Mart station');
    expect(label([{ ...station, lat: ride.lat + .02 }])).toBeUndefined();
  });
});
