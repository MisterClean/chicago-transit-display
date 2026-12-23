import { describe, expect, it } from 'vitest';
import { boardSchema, configSchema } from '../src/lib/schema';
import { config, event, fresh, now } from './fixtures';

function board() {
  return {
    schema_version: 1,
    server_time: now.toISOString(),
    next_poll_after_s: 30,
    catalog_version: 'fixture-1',
    cards: [{
      id: 'station-card', kind: 'shared_station', title: 'Fixture station',
      subtitle: 'Divvy', provider_id: 'divvy', state: 'ready', events: [], vehicles: [], alerts: [],
      freshness: fresh(),
      availability: { classic: 0, electric: null, scooters: null, docks: 4, rental_state: 'available' },
    }],
    providers: [],
    attributions: [],
  };
}

describe('runtime API validation', () => {
  it('preserves a known zero separately from unavailable type counts', () => {
    const parsed = boardSchema.parse(board());
    expect(parsed.cards[0].availability?.classic).toBe(0);
    expect(parsed.cards[0].availability?.electric).toBeNull();
  });

  it('ignores malformed forecasts while keeping the reported vehicle and board', () => {
    const vehicle = { id: 'bus', route: '77', provider_id: 'cta_bus', lat: 41.94, lon: -87.65, freshness: fresh() };
    const parse = (estimate: unknown) => boardSchema.parse({
      ...board(), transit_positions: { freshness: fresh(), vehicles: [{ ...vehicle, estimate }] },
    }).transit_positions!.vehicles[0];
    const point = [25, 41.94, -87.651];
    expect(parse([point, [75, 41.94, -87.653]]).estimate).toHaveLength(2);
    for (const path of [null, [], [point, point], [[10, 0, 0]], [[0, 41.94, -87.65]], [[76, 41.94, -87.66]],
      [point, [10, 41.94, -87.65]], Array.from({ length: 13 }, (_, i) => [i + 1, 41.94, -87.65])]) {
      expect(parse(path)).toEqual(vehicle);
    }
  });

  it('rejects malformed responses before they can reach the board', () => {
    const valid = board();
    const invalid = [
      { ...valid, schema_version: 2 },
      { ...valid, server_time: 'not-a-time' },
      { ...valid, next_poll_after_s: -1 },
      { ...valid, cards: [{ ...valid.cards[0], events: [event({ freshness: fresh({ expires_at: 'invalid' }) })] }] },
      { ...valid, cards: [{ ...valid.cards[0], availability: { ...valid.cards[0].availability, classic: -1 } }] },
      { ...valid, cards: [{ ...valid.cards[0], state: 'invented-state' }] },
    ];
    for (const value of invalid) expect(boardSchema.safeParse(value).success).toBe(false);
  });

  it('rejects duplicate card IDs across selections and dynamic rules', () => {
    const value = config();
    value.vehicle_rules[0].id = value.selections[0].id;
    expect(configSchema.safeParse(value).success).toBe(false);
  });
});
