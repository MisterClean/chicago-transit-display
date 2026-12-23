import { describe, expect, it } from 'vitest';
import { receiver } from '../src/lib/delivery';
import { fresh, event, now } from './fixtures';

const base = {
  seq: 0, next_poll_after_s: 30, server_time: now.toISOString(),
  metadata: {
    providers: [], attributions: [], catalog_version: 'v1',
    cards: [{ id: 'a', kind: 'rail_station', title: 'Belmont', subtitle: '', provider_id: 'cta_rail' }],
  },
  positions: { freshness: fresh(), vehicles: [] },
  cards: [{ events: [event()], state: 'ready', freshness: fresh(), alerts: ['Delay'], vehicles: [] }],
};
const patch = { seq: 1, next_poll_after_s: 30, server_time: now.toISOString(), cards: [null] };

describe('board delivery', () => {
  it('keeps the current forecast across card updates and drops it with the next raw report', () => {
    const client = receiver(true);
    const freshness = fresh({ source_observed_at: now.toISOString() });
    const vehicle = { id: 'bus', route: '77', provider_id: 'cta_bus', lat: 41.94, lon: -87.65, freshness };
    const estimate = [[30, 41.94, -87.652]];
    client.receive({ ...base, positions: { freshness, vehicles: [{ ...vehicle, estimate }] } });
    expect(client.receive(patch).transit_positions?.vehicles[0].estimate).toEqual(estimate);
    const next = client.receive({ ...patch, seq: 2, positions: { freshness, vehicles: [{ ...vehicle, lon: -87.651 }] } });
    expect(next.transit_positions?.vehicles[0].estimate).toBeUndefined();
    expect(next.transit_positions?.vehicles[0].lon).toBe(-87.651);
  });

  it('keeps unchanged data, applies a rename and explicitly clears expired positions', () => {
    const client = receiver(true);
    const first = client.receive(base);
    const next = client.receive({ ...patch, positions: null, metadata: {
      ...base.metadata, cards: [{ ...base.metadata.cards[0], title: 'Belmont station' }],
    } });
    expect(first.transit_positions).toBeDefined();
    expect(next.transit_positions).toBeUndefined();
    expect(next.cards[0].title).toBe('Belmont station');
    expect(next.cards[0].events).toEqual(first.cards[0].events);
    const empty = client.receive({ ...patch, seq: 2, cards: [{ state: 'empty', events: [], alerts: [], vehicles: [] }] });
    expect(empty.cards[0].freshness).toBeUndefined();
    expect(empty.cards[0].alerts).toEqual([]);
    expect(empty.cards[0].events).toEqual([]);
  });

  it('requires a new snapshot after reconnect and rejects gaps and invalid sections', () => {
    expect(() => receiver(true).receive({ ...patch, seq: 0 })).toThrow();
    const client = receiver(true);
    client.receive(base);
    expect(() => client.receive({ ...patch, seq: 2 })).toThrow();
    expect(() => client.receive({ ...patch, cards: [] })).toThrow();
    expect(() => client.receive({ ...patch, cards: [{ events: 'invalid' }] })).toThrow();
    expect(client.receive(patch).transit_positions).toBeDefined();
    expect(() => client.receive(patch)).toThrow();
  });

  it('exchanges bounded HTTP revisions only for the current board', () => {
    const client = receiver(false);
    const revisions = ['a'.repeat(32), 'b'.repeat(32), 'c'.repeat(32)];
    expect(() => client.receive({ ...base, revisions: ['oops'] })).toThrow();
    client.receive({ ...base, revisions });
    expect(client.revisions).toEqual(revisions);
    expect(client.receive({ ...patch, seq: 0, revisions }).cards[0].title).toBe('Belmont');
    expect(receiver(false).revisions).toEqual([]);
  });
});
