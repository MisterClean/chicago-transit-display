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
    expect(url.hash).toBe('#stop=cta-rail-40460::3&theme=dark');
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
    expect(url.hash).toBe('#train=40380:O%E2%80%99Hare%20%26%20Loop:1&bus=769::5&theme=dark&mode=demo');
    const shared = linkFromHash(url.hash)!.board;
    expect(shared.selections).toEqual([
      { id: 'stop-0', place_id: 'cta:rail_station:40380', route: 'O’Hare & Loop', limit: 1 },
      { id: 'stop-1', place_id: 'cta:bus_stop:769', limit: 5 },
    ]);
    expect(shared.preferences).toMatchObject({ ...original.preferences, show_map: false });
    expect(displayLink(shared, 'demo')).toBe(url.href);
  });

  it('opens a hand-written Belmont board and omits default display settings', () => {
    const hash = '#train=41320:Brown&train=41320:Red&bus=17379:77&bus=17380:77';
    const { board, mode } = linkFromHash(hash + '&view=board&theme=light&mode=live')!;
    expect(mode).toBe('live');
    expect(board.selections.map(s => [s.place_id, s.route, s.limit])).toEqual([
      ['cta:rail_station:41320', 'Brown', 2], ['cta:rail_station:41320', 'Red', 2],
      ['cta:bus_stop:17379', '77', 2], ['cta:bus_stop:17380', '77', 2],
    ]);
    expect(board.preferences).toEqual({ view: 'board', theme: 'light', time_format: '12h', distance_unit: 'imperial',
      show_map: false, show_alerts: true, text_scale: 1, orientation: 'auto' });
    expect(new URL(displayLink(board, mode)).hash).toBe(hash);
  });

  it('shares the Concourse theme with either appearance and keeps Station links unchanged', () => {
    const station = '#train=41320:Brown&theme=dark';
    expect(linkFromHash(station)!.board.preferences.design).toBeUndefined();
    for (const hash of ['#train=41320:Brown&design=concourse', '#train=41320:Brown&design=concourse&theme=dark']) {
      const { board, mode } = linkFromHash(hash)!;
      expect(board.preferences.design).toBe('concourse');
      expect(new URL(displayLink(board, mode)).hash).toBe(hash);
      expect(importConfig(serializeConfig(board)).preferences.design).toBe('concourse');
      const back = { ...board, preferences: { ...board.preferences, design: 'station' as const } };
      expect(new URL(displayLink(back, mode)).hash).toBe(hash.replace('&design=concourse', ''));
    }
  });

  it('round-trips mixed providers, escaped delimiters and every non-default option', () => {
    const hash = '#metra=CUS:BNSF&bus=769&divvy=dock-1::3&stop=future%3A42:A%3AB%26C%2B%25%23%3D:4'
      + '&view=timeline&theme=dark&clock=24h&units=metric&alerts=off&scale=1.2&orientation=portrait&mode=demo';
    const { board, mode } = linkFromHash(hash)!;
    expect(mode).toBe('demo');
    expect(board.selections.map(s => s.place_id)).toEqual([
      'metra:metra_station:CUS', 'cta:bus_stop:769', 'divvy:shared_station:dock-1', 'future:42',
    ]);
    expect(board.selections[3]).toMatchObject({ route: 'A:B&C+%#=', limit: 4 });
    expect(board.preferences).toEqual({ view: 'timeline', theme: 'dark', time_format: '24h', distance_unit: 'metric',
      show_map: false, show_alerts: false, text_scale: 1.2, orientation: 'portrait' });
    expect(new URL(displayLink(board, mode)).hash).toBe(hash);
    const empty = displayLink({ ...board, selections: [] });
    expect(new URL(empty).hash).toMatch(/^#stops=none&/);
    expect(linkFromHash(new URL(empty).hash)?.board.selections).toEqual([]);
  });

  it('rejects broken or private fields without replacing local settings', () => {
    const saved = config();
    localStorage.setItem(STORAGE_KEY, serializeConfig(saved));
    for (const hash of [
      '#train=', '#bus=:77', '#bus=769:65:6', '#train=41320:Red:2:1', '#bus=769:%ZZ', '#train=bad%20id',
      '#theme=dark', '#bus=769&stops=none', '#bus=769&view=map', '#bus=769&mode=demo&mode=live',
      '#bus=769&theme=dark&theme=light', '#bus=769&design=neon', '#bus=769&alerts=yes', '#bus=769&scale=2', '#bus=769&mode=test',
      '#bus=769&label=private', '#bus=769&origin=42', '#bus=769&show_map=true', '#bus=769&destination=home',
      '#' + Array(13).fill('bus=769').join('&'),
    ]) {
      history.replaceState(null, '', '/display' + hash);
      const result = loadConfig();
      expect(result.config).toEqual(saved);
      expect(result.pending).toBeUndefined();
      expect(result.warning, hash).toMatch(/Couldn’t open/);
    }
  });

  it('recognizes matching v3 bookmarks and equivalent explicit defaults without losing private fields', () => {
    const original = config();
    localStorage.setItem(STORAGE_KEY, serializeConfig(original));
    const payload = { stops: [['cta-rail-40460', 3, null]], preferences: { ...original.preferences, show_map: false } };
    const v3 = '#v3=' + Buffer.from(JSON.stringify(payload)).toString('base64url') + '&mode=live';
    for (const hash of [v3, '#theme=dark&stop=cta-rail-40460::3&view=board']) {
      history.replaceState(null, '', '/display' + hash);
      const result = loadConfig();
      expect(result.config).toEqual(original);
      expect(result.pending).toBeUndefined();
      expect(result.warning).toBeUndefined();
    }
  });

  it('cannot enable private settings by adding them to a v3 link', () => {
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
