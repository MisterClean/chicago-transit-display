import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setMapAccess } from '../src/lib/mapAccess';
import MobilityMap from '../src/components/MobilityMap';
import type { Place } from '../src/lib/types';

const { maps, MockMap } = vi.hoisted(() => {
  class MockMap {
    sources = new Map<string, { setTiles: ReturnType<typeof vi.fn> }>();
    layers = new Map<string, Record<string, unknown>>();
    events = new Map<string, () => void>();
    touchZoomRotate = { disableRotation: vi.fn() };
    keyboard = { disableRotation: vi.fn() };
    addSource = vi.fn((id: string, _options: unknown) => this.sources.set(id, { setTiles: vi.fn() }));
    removeSource = vi.fn((id: string) => this.sources.delete(id));
    getSource = (id: string) => this.sources.get(id);
    getLayer = (id: string) => this.layers.get(id);
    addLayer = vi.fn((layer: { id: string }) => this.layers.set(layer.id, layer));
    removeLayer = vi.fn((id: string) => this.layers.delete(id));
    setFilter = vi.fn();
    setLayoutProperty = vi.fn();
    on = (event: string, callback: () => void) => this.events.set(event, callback);
    getStyle = () => ({});
    getContainer = () => ({ clientWidth: 640, clientHeight: 480 });
    project = () => ({ x: 200, y: 200 });
    jumpTo = vi.fn();
    fitBounds = vi.fn();
    addControl = vi.fn();
    remove = vi.fn();
    constructor() { maps.push(this); }
  }
  const maps: MockMap[] = [];
  return { maps, MockMap };
});
vi.mock('maplibre-gl', () => ({ Map: MockMap, AttributionControl: class {}, setWorkerUrl: vi.fn() }));

let root: Root;
let container: HTMLDivElement;
const origin = { lat: 41.89, lon: -87.63 };
const manifest = (version = 'a', maxzoom = 12) => ({ version: version.repeat(64), imported_at: '2026-12-12T20:41:35-06:00', minzoom: 8, maxzoom });
const respond = (value: unknown) => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
const place = (id: string, provider_id: string, routes: string[]): Place => ({ ...origin, id, provider_id, routes, source_id: id, name: id, kind: provider_id === 'cta_rail' ? 'rail_station' : provider_id === 'metra' ? 'metra_station' : 'bus_stop' });

beforeEach(() => {
  vi.useFakeTimers();
  setMapAccess(true);
  maps.length = 0;
  vi.stubEnv('VITE_MAP_STYLE_URL', 'https://example.com/style.json');
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  setMapAccess(false);
  container.remove();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function load(places: Place[] = [], selections?: { id: string; place_id: string; route?: string; limit: number }[]) {
  await act(async () => root.render(<MobilityMap origin={origin} places={places} selections={selections} />));
  await act(async () => { await vi.dynamicImportSettled(); });
  await act(async () => maps[0].events.get('load')?.());
  return maps[0];
}

it('draws provider-specific pinned routes above all contextual networks with a generic suburban bus toggle', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => respond(manifest())));
  const map = await load([
    place('bus', 'cta_bus', ['9', '22']), place('rail', 'cta_rail', ['Brown', 'Purple']),
    place('metra', 'metra', ['9', 'UP-N']), place('other', 'divvy', ['9']),
  ], [
    { id: 'bus-pin', place_id: 'bus', route: '9', limit: 3 },
    { id: 'rail-pin', place_id: 'rail', route: 'Brown', limit: 3 },
    { id: 'metra-pin', place_id: 'metra', route: 'UP-N', limit: 3 },
  ]);
  expect([...map.layers.keys()]).toEqual([
    'transit-bus', 'transit-rail', 'transit-metra', 'transit-pace',
    'transit-bus-selected', 'transit-rail-selected', 'transit-metra-selected', 'transit-pace-selected',
  ]);
  for (const [kind, routes] of [['bus', ['9']], ['rail', ['Brown']], ['metra', ['UP-N']], ['pace', []]]) {
    expect(map.setFilter).toHaveBeenCalledWith(`transit-${kind}-selected`, ['all', ['==', ['get', 'kind'], kind], ['in', ['get', 'route'], ['literal', routes]]]);
  }
  for (const layer of map.layers.values()) expect(layer.layout).toEqual({ 'line-join': 'round', 'line-cap': 'round' });
  expect(map.layers.get('transit-pace')?.paint).toMatchObject({ 'line-color': '#2a9d8f', 'line-width': 3 });
  const toggle = [...container.querySelectorAll('button')].find(button => button.textContent === 'Suburban bus')!;
  expect(toggle).toBeDefined();
  await act(async () => toggle.click());
  expect(map.setLayoutProperty).toHaveBeenCalledWith('transit-pace', 'visibility', 'none');
  expect(map.setLayoutProperty).toHaveBeenCalledWith('transit-pace-selected', 'visibility', 'none');
  expect(container.textContent).not.toContain('Pace');
  expect(container.textContent).toContain('Route paths · Dec 12');
  expect(container.textContent).toContain('Routes updated 2026-12-12');
});

it('keeps last good routes after failed revalidation, then updates tile URLs without resetting the map', async () => {
  const fetchMock = vi.fn().mockResolvedValueOnce(respond(manifest())).mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(respond(manifest('b'))).mockResolvedValueOnce(respond(manifest('c', 15)));
  vi.stubGlobal('fetch', fetchMock);
  const map = await load();
  const source = map.sources.get('transit-routes')!;
  await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000); });
  expect(container.textContent).toContain('saved paths');
  expect(map.sources.get('transit-routes')).toBe(source);
  expect(source.setTiles).not.toHaveBeenCalled();
  await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000); });
  expect(source.setTiles).toHaveBeenCalledExactlyOnceWith([`${location.origin}/api/v1/tiles/${'b'.repeat(64)}/{z}/{x}/{y}`]);
  expect(container.textContent).not.toContain('saved paths');
  expect(map.removeSource).not.toHaveBeenCalled();
  await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000); });
  expect(map.removeSource).toHaveBeenCalledWith('transit-routes');
  expect(map.addSource).toHaveBeenLastCalledWith('transit-routes', expect.objectContaining({ minzoom: 8, maxzoom: 15, tiles: [`${location.origin}/api/v1/tiles/${'c'.repeat(64)}/{z}/{x}/{y}`] }));
  expect(maps).toHaveLength(1);
  expect(fetchMock).toHaveBeenCalledWith('/api/v1/routes', expect.objectContaining({ cache: 'no-cache', signal: expect.any(AbortSignal) }));
});

it('keeps the keyless pin picker open with labeled routes through failed and changed tile refreshes', async () => {
  vi.stubEnv('VITE_MAP_STYLE_URL', '');
  vi.stubEnv('VITE_PROTOMAPS_API_KEY', '');
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(respond(manifest()))
    .mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(respond(manifest('b', 16))));
  await act(async () => root.render(<MobilityMap origin={origin} places={[]} interactive centerPin onOriginChange={vi.fn()} />));
  await act(async () => { await vi.dynamicImportSettled(); });
  const map = maps[0];
  await act(async () => map.events.get('load')?.());
  expect(map.events.has('moveend')).toBe(true);
  for (const kind of ['bus', 'rail', 'metra', 'pace']) {
    expect(map.layers.get(`transit-${kind}-label`)).toMatchObject({ type: 'symbol', source: 'transit-routes', 'source-layer': 'routes' });
  }
  await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000); });
  expect(map.remove).not.toHaveBeenCalled();
  expect(map.removeSource).not.toHaveBeenCalled();
  await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000); });
  expect(map.removeLayer).toHaveBeenCalledWith('transit-pace-label');
  expect(map.layers.has('transit-pace-label')).toBe(true);
  expect(map.addSource).toHaveBeenLastCalledWith('transit-routes', expect.objectContaining({ maxzoom: 16 }));
  expect(maps).toHaveLength(1);
});

it('revalidates on returning to a visible kiosk after a hidden interval', async () => {
  const fetchMock = vi.fn(async () => respond(manifest()));
  vi.stubGlobal('fetch', fetchMock);
  await load();
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
  await act(async () => { await vi.advanceTimersByTimeAsync(6 * 60_000); });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  expect(fetchMock).toHaveBeenCalledTimes(2);
});
