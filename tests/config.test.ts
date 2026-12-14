import { beforeEach, describe, expect, it } from 'vitest';
import { linkFromHash, displayLink, importConfig, loadConfig, pinnedDisplayLink, resetConfig, serializeConfig, STORAGE_KEY } from '../src/lib/config';
import { config } from './fixtures';

describe('portable board configuration', () => {
  beforeEach(() => {
    localStorage.clear();
    history.replaceState(null, '', '/');
  });

  it('requires a location for missing or corrupt storage, including a mode-only visit', () => {
    localStorage.setItem('near-next:mode', 'demo');
    expect(loadConfig().config).toBeNull();
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...config(), origin: null }));
    expect(loadConfig().config).toBeNull();
  });

  it('keeps the local board and its theme when a shared link is malformed', () => {
    localStorage.setItem(STORAGE_KEY, serializeConfig(config()));
    history.replaceState(null, '', '/display#v1=malformed');
    expect(loadConfig().config).toEqual(config());
  });

  it('round-trips selections, location and preferences through an export', () => {
    const original = config();
    expect(importConfig(serializeConfig(original))).toEqual(original);
  });

  it('shares an independent board in the fragment without the private display label', () => {
    const original = config();
    const url = new URL(displayLink(original));
    expect(url.pathname).toBe('/display');
    expect(url.search).toBe('');
    expect(url.hash).toMatch(/^#v3=/);
    const text = atob(url.hash.slice(4).split('&')[0].replace(/-/g, '+').replace(/_/g, '/'));
    expect(text).not.toContain('origin');
    expect(text).not.toContain(original.selections[0].id);
    expect(text).not.toContain('destination');
    const shared = linkFromHash(url.hash)?.board;
    expect(shared).not.toBeNull();
    expect(shared?.label).not.toBe(original.label);
    expect(shared?.selections.map(s => s.place_id)).toEqual(original.selections.map(s => s.place_id));
    expect(shared?.no_pin).toBe(true);
    expect(shared?.vehicle_rules).toEqual([]);
    const precise = linkFromHash(new URL(pinnedDisplayLink(original, 'live')).hash)?.board;
    expect(precise?.origin).toEqual(original.origin);
    expect(precise?.vehicle_rules.length).toBe(original.vehicle_rules.length);
    history.replaceState(null, '', url);
    expect(loadConfig()).toMatchObject({ config: shared, mode: 'live' });
    expect(loadConfig().pending).toBeUndefined();
    expect(original.label).toBe('Private household label');
  });

  it('shares ordered stops with Unicode routes and limits but never local fields', () => {
    const original = config();
    original.selections = [
      { id: 'home', place_id: 'cta:rail_station:40380', route: 'O’Hare & Loop', destination: 'Private filter', limit: 1 },
      { id: 'work', place_id: 'cta:bus_stop:769', limit: 5 },
    ];
    original.preferences.show_map = true;
    const url = new URL(displayLink(original, 'demo'));
    const data = JSON.parse(Buffer.from(url.hash.slice(4).split('&')[0], 'base64url').toString());
    const { show_map, ...preferences } = original.preferences;
    expect(data).toEqual({ stops: [['cta:rail_station:40380', 1, 'O’Hare & Loop'], ['cta:bus_stop:769', 5, null]], preferences });
    const shared = linkFromHash(url.hash)!.board;
    expect(shared.selections).toEqual([
      { id: 'stop-0', place_id: 'cta:rail_station:40380', route: 'O’Hare & Loop', limit: 1 },
      { id: 'stop-1', place_id: 'cta:bus_stop:769', limit: 5 },
    ]);
    expect(shared.preferences).toEqual({ ...preferences, show_map: false });
    expect(displayLink(shared, 'demo')).toBe(url.href);
  });

  it('cannot enable private settings by adding them to an automatic link', () => {
    const original = config();
    const encode = (stops: unknown) => '#v3=' + Buffer.from(JSON.stringify({ ...original, stops,
      preferences: { ...original.preferences, show_map: true },
    })).toString('base64url') + '&mode=live';
    const shared = linkFromHash(encode([]))!.board;
    expect(shared.no_pin).toBe(true);
    expect(shared.label).not.toBe(original.label);
    expect(shared.origin).not.toEqual(original.origin);
    expect(shared.vehicle_rules).toEqual([]);
    expect(shared.preferences.show_map).toBe(false);
    for (const stops of [[['stop', 0, null]], [['bad id', 1, null]], [['stop', 1, 'a', 'b']], Array(13).fill(['stop', 1, null])]) {
      expect(() => linkFromHash(encode(stops))).toThrow();
    }
    const valid = encode([]);
    for (const hash of [valid.replace('&mode=live', ''), valid + '&mode=demo', '#v3=' + 'x'.repeat(22000) + '&mode=demo']) {
      expect(() => linkFromHash(hash)).toThrow();
    }
  });

  it('does not forward unknown fields or credentials into exports or links', () => {
    const injected = { ...config(), address: 'Private full street address', provider_key: 'not-a-real-provider-key' };
    const sanitized = importConfig(JSON.stringify(injected));
    const exported = serializeConfig(sanitized);
    expect(exported).not.toContain('Private full street address');
    expect(exported).not.toContain('not-a-real-provider-key');
    expect(Object.keys(sanitized)).not.toContain('provider_key');
    expect(linkFromHash(new URL(displayLink(sanitized)).hash)?.board).not.toHaveProperty('address');
  });

  it('rejects corrupt and unsupported configuration data', () => {
    for (const value of ['', '{broken', 'null', '[]', '{"version":2}', JSON.stringify({ ...config(), version: 2 })]) {
      expect(() => importConfig(value)).toThrow();
    }
    expect(() => importConfig(' '.repeat(16_385))).toThrow();
    expect(() => linkFromHash('#v1=not-valid-base64-json')).toThrow();
    expect(linkFromHash('')).toBeNull();
  });

  it.each([
    { lat: 40, lon: -87.63 },
    { lat: 41.89, lon: -89 },
    { lat: null, lon: -87.63 },
    { lat: '41.89', lon: -87.63 },
  ])('rejects invalid or outside Chicago origins: %j', (origin) => {
    expect(() => importConfig(JSON.stringify({ ...config(), origin }))).toThrow();
  });

  it.each([0, 6, 1.5, '3'])('rejects invalid arrival limits: %s', (limit) => {
    const original = config();
    expect(() => importConfig(JSON.stringify({ ...original, selections: [{ ...original.selections[0], limit }] }))).toThrow();
  });

  it('enforces card, vehicle-rule and radius bounds', () => {
    const original = config();
    expect(() => importConfig(JSON.stringify({ ...original, selections: Array.from({ length: 12 }, (_, i) => ({ ...original.selections[0], id: `card-${i}` })) }))).toThrow();
    expect(() => importConfig(JSON.stringify({ ...original, vehicle_rules: Array.from({ length: 4 }, (_, i) => ({ ...original.vehicle_rules[0], id: `rule-${i}` })) }))).toThrow();
    expect(() => importConfig(JSON.stringify({ ...original, vehicle_rules: [{ ...original.vehicle_rules[0], radius_m: 2_001 }] }))).toThrow();
    expect(() => importConfig(JSON.stringify({ ...original, vehicle_rules: [{ ...original.vehicle_rules[0], provider_id: 'unknown-provider' }] }))).toThrow();
  });

  it('rejects selectors the API cannot accept', () => {
    const original = config();
    for (const selection of [
      { ...original.selections[0], id: 'x'.repeat(129) },
      { ...original.selections[0], route: ' ' },
      { ...original.selections[0], destination: 'Kimball\nStation' },
      { ...original.selections[0], destination: 'x'.repeat(121) },
    ]) {
      expect(() => importConfig(JSON.stringify({ ...original, selections: [selection] }))).toThrow();
    }
  });

  it('does not mutate the defaults when a reset configuration is edited', () => {
    const first = resetConfig();
    const expected = JSON.stringify(first);
    first.label = 'Changed';
    first.origin.lat = 41.7;
    first.selections.splice(0);
    expect(JSON.stringify(resetConfig())).toBe(expected);
  });
});

it('shares each display view and still accepts boards saved before the view selector', () => {
  const original = config();
  expect(importConfig(JSON.stringify(original))).toEqual(original);
  for (const view of ['board', 'panels', 'timeline'] as const) {
    const url = new URL(displayLink({ ...original, preferences: { ...original.preferences, view } }));
    expect(linkFromHash(url.hash)?.board.preferences.view).toBe(view);
  }
});
