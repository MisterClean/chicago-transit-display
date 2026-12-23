import { describe, expect, it } from 'vitest';
import { availableVehicles, cardState, departureGroups, positionAt } from '../src/lib/presentation';
import { createDemoBoard, defaultConfig } from '../src/lib/demo';
import { placeMapMarkers } from '../src/lib/map-layout';
const now = Date.parse('2026-09-14T17:00:00Z');

describe('map and list data presentation', () => {
  it('sorts and keeps two times for each route and destination independently', () => {
    const events = createDemoBoard(defaultConfig, new Date(now)).cards[0].events;
    const extra = { ...events[0], id: 'later', expected_at: new Date(now + 30 * 60_000).toISOString() };
    const groups = departureGroups([extra, ...events.slice().reverse()], now);
    expect(groups.map(group => [group.route, group.destination, group.events.length])).toEqual([['Brown', 'Kimball', 2], ['Brown', 'Loop', 2]]);
    expect(groups[0].events[0].id).toBe(events[0].id);
  });
  it('keeps schedule and exception semantics and removes expired events', () => {
    const event = createDemoBoard(defaultConfig, new Date(now)).cards[2].events[0];
    expect(departureGroups([event], now)[0].events[0].time_basis).toBe('schedule');
    expect(departureGroups([event], now + 181_000)).toEqual([]);
    const delayed = { ...event, status: 'delayed' as const, scheduled_at: new Date(now - 60_000).toISOString() };
    expect(departureGroups([delayed], now)[0].events[0].status).toBe('delayed');
  });
  it('hides stale, offline and unavailable undocked vehicles', () => {
    const card = createDemoBoard(defaultConfig, new Date(now)).cards[4];
    expect(availableVehicles(card, now, true)).toHaveLength(3);
    expect(availableVehicles(card, now, false)).toEqual([]);
    expect(availableVehicles(card, now + 91_000, true)).toEqual([]);
    expect(availableVehicles({ ...card, state: 'unavailable' }, now, true)).toEqual([]);
    expect(cardState(card, now + 121_000, true)).toBe('unavailable');
  });
  it('centers isolated icons on the actual position', () => {
    const point = { id: 'bike', x: 280, y: 160, size: 32 };
    expect(placeMapMarkers([point], 520, 380)).toEqual([{ ...point, left: 264, top: 144 }]);
  });

  it('follows the timed path from the actual observation and holds at its end without refreshing it', () => {
    const report = createDemoBoard(defaultConfig, new Date(now)).transit_positions!.vehicles[0];
    const { lat, lon, freshness } = report;
    freshness.source_observed_at = new Date(now - 5000).toISOString();
    report.estimate = [[10, lat + .001, lon], [30, lat + .001, lon - .002]];
    expect(positionAt(report, now - 6000)).toBe(report);
    expect(positionAt(report, now - 5000)).toBe(report);
    expect(positionAt(report, now).lat).toBeCloseTo(lat + .0005, 7);
    expect(positionAt(report, now + 15_000).lon).toBeCloseTo(lon - .001, 7);
    expect(positionAt(report, now + 80_000)).toMatchObject({ lat: lat + .001, lon: lon - .002, estimated: true, freshness });
    expect(report).toMatchObject({ lat, lon, freshness });
    delete freshness.source_observed_at;
    expect(positionAt(report, now)).toBe(report);
  });

  it('fits coincident icons next to each other around the board entrance', () => {
    const entrance = { left: 188, right: 212, top: 138, bottom: 163 };
    const points = Array.from({ length: 8 }, (_, i) => ({ id: String(i), x: 200, y: 160, size: 30 }));
    const markers = placeMapMarkers(points, 400, 340, [entrance]);
    expect(markers).toHaveLength(8);
    for (const [i, marker] of markers.entries()) {
      expect(Math.hypot(marker.left + 15 - 200, marker.top + 15 - 160)).toBeLessThan(2 * marker.size);
      for (const other of markers.slice(i + 1)) {
        expect(Math.max(Math.abs(marker.left - other.left), Math.abs(marker.top - other.top))).toBeGreaterThanOrEqual(33);
      }
    }
  });
});

it('advances to the following prediction as soon as the first one has passed', () => {
  const events = createDemoBoard(defaultConfig, new Date(now)).cards[0].events;
  const justLeft = { ...events[0], expected_at: new Date(now - 1).toISOString() };
  expect(departureGroups([justLeft, events[1]], now, 1)[0].events).toEqual([events[1]]);
});
