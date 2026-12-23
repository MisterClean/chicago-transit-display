import { describe, expect, it } from 'vitest';
import { createDemoBoard, defaultConfig } from '../src/lib/demo';
import { makeStop } from '../src/lib/display';
import { leavePlan, walkMinutes } from '../src/lib/leave';
import { tileGrid, tilePages } from '../src/lib/tiles';
import type { TransitEvent } from '../src/lib/types';

const now = Date.parse('2026-09-14T17:00:00Z');
const [card] = createDemoBoard(defaultConfig, new Date(now)).cards;
const trains = (...minutes: number[]): TransitEvent[] => minutes.map((m, i) =>
  ({ ...card.events[0], id: 'train-' + i, expected_at: new Date(now + m * 60_000).toISOString() }));

describe('when to leave', () => {
  it('features the first train reachable on foot and names the ones that are not', () => {
    const plan = leavePlan(trains(3, 11, 19), now, 7);
    expect(plan.target?.minutes).toBe(11);
    expect(plan.tooSoon.map(item => item.minutes)).toEqual([3]);
    expect(plan.later.map(item => item.minutes)).toEqual([19]);
    expect(plan).toMatchObject({ slack: 4, go: false, missed: false });
  });

  it.each([[7, true], [8, true], [9, false]])('with a 7 minute walk, a train in %i min says go: %s', (minutes, go) => {
    expect(leavePlan(trains(minutes), now, 7).go).toBe(go);
  });

  it('never says go for stale, unreachable or distant departures', () => {
    expect(leavePlan(trains(7), now, 7, false)).toMatchObject({ go: false, slack: undefined });
    const old = trains(7).map(event => ({ ...event, freshness: { ...event.freshness, stale_at: new Date(now - 1).toISOString() } }));
    expect(leavePlan(old, now, 7).go).toBe(false);
    expect(leavePlan(trains(3), now, 7)).toMatchObject({ go: false, missed: true });
    expect(leavePlan(trains(1), now, undefined).go).toBe(false);
  });

  it('skips canceled trips and keeps them visible as exceptions', () => {
    const [first, second] = trains(8, 20);
    const plan = leavePlan([{ ...first, status: 'canceled' }, second], now, 7);
    expect(plan.target?.minutes).toBe(20);
    expect(plan.exceptions).toHaveLength(1);
  });

  it('measures the walk along the street grid and gives up beyond 25 minutes', () => {
    const origin = { lat: 41.89, lon: -87.63 };
    expect(walkMinutes(origin, origin)).toBe(1);
    // About 400 m on each axis: 566 m through the block, 800 m on foot.
    expect(walkMinutes(origin, { lat: 41.8936, lon: -87.63483 })).toBeGreaterThanOrEqual(10);
    expect(walkMinutes(origin, { lat: 41.95, lon: -87.63 })).toBeUndefined();
  });
});

describe('sign grid', () => {
  it('fits the screen shape', () => {
    expect(tileGrid(6, 1800, 870)).toMatchObject({ columns: 3, rows: 2 });
    expect(tileGrid(6, 1000, 1700)).toMatchObject({ columns: 2, rows: 3 });
    expect(tileGrid(1, 1200, 500)).toMatchObject({ columns: 1, rows: 1 });
  });

  it('shows every direction of a large hub exactly once', () => {
    const events = Array.from({ length: 18 }, (_, i) => ({ ...card.events[0], id: 'e' + i, destination: 'Platform ' + i }));
    const stop = makeStop({ ...card, events }, defaultConfig, now, true);
    const pages = tilePages([stop], { width: 1180, height: 490, scale: 1.3, scroll: false });
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.flatMap(page => page.flatMap(part => part.groups))).toEqual(stop.groups);
  });
});
