import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDemoBoard, demoCatalog, defaultConfig } from '../src/lib/demo';
import { toBoardQuery, useBoard } from '../src/lib/useBoard';
import { setMapAccess } from '../src/lib/mapAccess';
import { config } from './fixtures';
import { displayLink, MODE_KEY, STORAGE_KEY } from '../src/lib/config';

type HookState = ReturnType<typeof useBoard>;
let root: Root;
let container: HTMLDivElement;
let current: HookState;

function Harness() {
  current = useBoard();
  return null;
}

const respond = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
const capabilities = () => ({ schema_version: 1, catalog_version: demoCatalog.version, providers: [], geocoding: false, limits: { max_cards: 12, max_radius_m: 2000 } });

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  localStorage.setItem('near-next:board:v1', JSON.stringify(defaultConfig));
  history.replaceState(null, '', '/');
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  setMapAccess(false);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('board requests and recovery', () => {
  it('sends only selections and rules; fixed-stop queries omit location', () => {
    const original = config();
    const fixed = toBoardQuery({ ...original, vehicle_rules: [] });
    expect(fixed).toEqual({ selections: original.selections, vehicle_rules: [] });
    expect(JSON.stringify(fixed)).not.toContain(original.label);
    expect(fixed).not.toHaveProperty('preferences');
    expect(fixed).not.toHaveProperty('origin');
    expect(toBoardQuery(original).origin).toEqual(original.origin);
  });

  it('holds a legacy link for review before making requests or overwriting a saved board', async () => {
    const previous = localStorage.getItem('near-next:board:v1');
    localStorage.setItem('near-next:mode', 'demo');
    const text = btoa(JSON.stringify(config())).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    history.replaceState(null, '', '/display#v1=' + text + '&mode=live');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await act(async () => root.render(<Harness />));
    expect(current.pending?.board.origin).toEqual(config().origin);
    expect(current.pending?.mode).toBe('live');
    expect(localStorage.getItem('near-next:board:v1')).toBe(previous);
    expect(fetchMock).not.toHaveBeenCalled();
    await act(async () => current.reviewLink());
    expect(current.mode).toBe('demo');
    expect(current.config).toEqual(defaultConfig);
    expect(location.href).toBe(displayLink(defaultConfig, 'demo'));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('opens a fresh demo link with no live requests, even when storage is blocked', async () => {
    const link = displayLink(config(), 'demo');
    history.replaceState(null, '', link);
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied'); });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await act(async () => root.render(<Harness />));
    expect(current.pending).toBeUndefined();
    expect(current.config.no_pin).toBe(true);
    expect(current.mode).toBe('demo');
    expect(current.saveWarning).toMatch(/Couldn’t save/);
    expect(current.error).toBeNull();
    await act(async () => current.setConfig(defaultConfig));
    expect(location.href).toBe(displayLink(defaultConfig, 'demo'));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('can still save the complete board when the address bar is unavailable', async () => {
    localStorage.setItem(MODE_KEY, 'demo');
    vi.spyOn(history, 'replaceState').mockImplementation(() => { throw new Error('denied'); });
    await act(async () => root.render(<Harness />));
    await act(async () => current.setConfig(config()));
    expect(current.saveWarning).toMatch(/address bar/);
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!)).toEqual(config());
  });

  it('keeps the last valid URL and local board while editing incomplete settings', async () => {
    localStorage.setItem(MODE_KEY, 'demo');
    await act(async () => root.render(<Harness />));
    const before = location.href;
    const saved = localStorage.getItem(STORAGE_KEY);
    await act(async () => current.setConfig({ ...config(), label: 'x'.repeat(81) }));
    expect(location.href).toBe(before);
    expect(localStorage.getItem(STORAGE_KEY)).toBe(saved);
    await act(async () => current.setConfig(config()));
    expect(location.href).toBe(displayLink(config(), 'demo'));
  });

  it('loads the picker catalog without saving or subscribing to the example location', async () => {
    localStorage.removeItem('near-next:board:v1');
    const fetchMock = vi.fn(async (url: string) => respond(url.endsWith('catalog') ? demoCatalog
      : url.endsWith('capabilities') ? capabilities() : createDemoBoard(defaultConfig)));
    vi.stubGlobal('fetch', fetchMock);
    await act(async () => root.render(<Harness />));
    await act(async () => { await vi.advanceTimersByTimeAsync(90_000); });
    expect(current.needsLocation).toBe(true);
    expect(current.catalog).toEqual(demoCatalog);
    expect(current.board).toBeNull();
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/api/v1/capabilities', '/api/v1/catalog']);
    expect(localStorage.getItem('near-next:board:v1')).toBeNull();
    await act(async () => current.createBoard(config()));
    expect(current.needsLocation).toBe(false);
    expect(fetchMock.mock.calls.at(-1)?.[0]).toEqual('/api/v1/board/query');
    expect(JSON.parse(localStorage.getItem('near-next:board:v1')!)).toEqual(config());
  });

  it('runs an explicit demo without calling live APIs', async () => {
    localStorage.setItem('near-next:mode', 'demo');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await act(async () => root.render(<Harness />));
    expect(current.mode).toBe('demo');
    expect(current.board?.cards.length).toBeGreaterThan(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps the current board when the already-active mode button is pressed', async () => {
    localStorage.setItem('near-next:mode', 'demo');
    vi.stubGlobal('fetch', vi.fn());
    await act(async () => root.render(<Harness />));
    const snapshot = current.board;
    await act(async () => current.setMode('demo'));
    expect(current.board).toEqual(snapshot);
    expect(current.providers.length).toBeGreaterThan(0);
  });

  it('clears demo cards immediately on live-mode switch and times out stalled network calls', async () => {
    localStorage.setItem('near-next:mode', 'demo');
    vi.stubGlobal('fetch', vi.fn((_url: string, options: RequestInit) => new Promise((_resolve, reject) => {
      options.signal?.addEventListener('abort', () => reject(new DOMException('This operation was aborted', 'AbortError')), { once: true });
    })));
    await act(async () => root.render(<Harness />));
    expect(current.board?.cards.length).toBeGreaterThan(0);
    await act(async () => current.setMode('live'));
    expect(current.mode).toBe('live');
    expect(current.board).toBeNull();
    expect(current.providers).toEqual([]);
    expect(current.loading).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(current.loading).toBe(false);
    expect(current.error).toMatch(/timed out/i);
    expect(current.board).toBeNull();
  });

  it('never substitutes demo cards for a persisted live board during a provider outage', async () => {
    localStorage.setItem('near-next:mode', 'live');
    vi.stubGlobal('fetch', vi.fn(async () => respond({ error: 'Fixture unavailable' }, 503)));
    await act(async () => root.render(<Harness />));
    expect(current.mode).toBe('live');
    expect(current.error).toMatch(/503/);
    expect(current.board).toBeNull();
    expect(current.catalog.places).toEqual([]);
  });

  it('starts a new display in live mode and shows a connection error instead of demo arrivals', async () => {
    localStorage.removeItem('near-next:board:v1');
    const fetchMock = vi.fn(async () => respond({ error: 'Fixture unavailable' }, 503));
    vi.stubGlobal('fetch', fetchMock);
    await act(async () => root.render(<Harness />));
    expect(current.mode).toBe('live');
    expect(fetchMock).toHaveBeenCalled();
    expect(current.error).toMatch(/503/);
    expect(current.board).toBeNull();
  });

  it('requests positions only for visible CTA maps without sending a fixed board origin', async () => {
    const requests: unknown[] = [];
    localStorage.setItem('near-next:board:v1', JSON.stringify({ ...defaultConfig, vehicle_rules: [] }));
    vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit) => {
      if (url.endsWith('/capabilities')) return respond(capabilities());
      if (url.endsWith('/catalog')) return respond(demoCatalog);
      requests.push(JSON.parse(options.body as string));
      return respond(createDemoBoard(defaultConfig));
    }));
    await act(async () => root.render(<Harness />));
    expect(requests[0]).not.toHaveProperty('include_positions');
    await act(async () => setMapAccess(true));
    expect(requests[1]).toHaveProperty('include_positions', true);
    expect(requests[1]).not.toHaveProperty('origin');
    await act(async () => current.setConfig(previous => ({ ...previous, preferences: { ...previous.preferences, show_map: false } })));
    expect(requests).toHaveLength(3);
    expect(requests[2]).not.toHaveProperty('include_positions');
  });

  it('keeps successful snapshots stale after failure and does not refetch for presentation changes', async () => {
    localStorage.setItem('near-next:mode', 'live');
    let failBoard = false;
    const snapshot = createDemoBoard(defaultConfig);
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('/capabilities')) return respond(capabilities());
      if (url.endsWith('/catalog')) return respond(demoCatalog);
      return failBoard ? respond({ error: 'Fixture unavailable' }, 503) : respond(snapshot);
    });
    vi.stubGlobal('fetch', fetchMock);
    await act(async () => root.render(<Harness />));
    expect(current.board?.server_time).toBe(snapshot.server_time);
    const requests = fetchMock.mock.calls.length;
    await act(async () => current.setConfig(previous => ({ ...previous, label: 'Changed locally', preferences: { ...previous.preferences, theme: 'dark' } })));
    expect(fetchMock).toHaveBeenCalledTimes(requests);
    failBoard = true;
    await act(async () => current.refresh());
    expect(current.error).toMatch(/503/);
    expect(current.board?.server_time).toBe(snapshot.server_time);
    expect(current.board?.cards.every(card => card.state === 'stale')).toBe(true);
    expect(current.board?.transit_positions).toBeUndefined();
    expect(current.board?.cards[0].freshness?.expires_at).toBe(snapshot.cards[0].freshness?.expires_at);
  });

  it('hides old-location telemetry immediately and ignores a superseded location response', async () => {
    const pending: ((response: Response) => void)[] = [];
    const requests: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit) => {
      if (url.endsWith('/capabilities')) return respond(capabilities());
      if (url.endsWith('/catalog')) return respond(demoCatalog);
      requests.push(JSON.parse(options.body as string));
      if (requests.length === 1) return respond(createDemoBoard(defaultConfig));
      return new Promise<Response>(resolve => pending.push(resolve));
    }));
    await act(async () => root.render(<Harness />));
    expect(current.board).not.toBeNull();
    await act(async () => current.setConfig(previous => ({ ...previous, origin: { lat: 41.94, lon: -87.67 } })));
    expect(current.board).toBeNull();
    expect(current.loading).toBe(true);
    await act(async () => current.setConfig(previous => ({ ...previous, origin: { lat: 41.95, lon: -87.68 } })));
    await act(async () => pending[0](respond(createDemoBoard(defaultConfig))));
    expect(current.board).toBeNull();
    await act(async () => pending[1](respond({ ...createDemoBoard(defaultConfig), cards: [] })));
    expect(current.board?.cards).toEqual([]);
    expect(requests[2]).toMatchObject({ origin: { lat: 41.95, lon: -87.68 } });
  });
});

it('pauses hidden displays and revalidates once when visible', async () => {
  let visibility = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility as DocumentVisibilityState);
  const fetchMock = vi.fn(async (url: string) => respond(url.endsWith('catalog') ? demoCatalog : url.endsWith('capabilities') ? capabilities() : createDemoBoard(defaultConfig)));
  vi.stubGlobal('fetch', fetchMock);
  await act(async () => root.render(<Harness />));
  expect(fetchMock).toHaveBeenCalledTimes(3);
  visibility = 'hidden';
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  await act(async () => { await vi.advanceTimersByTimeAsync(180_000); });
  expect(fetchMock).toHaveBeenCalledTimes(3);
  visibility = 'visible';
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  expect(fetchMock).toHaveBeenCalledTimes(4);
});

it('keeps a server retry deadline through manual refresh', async () => {
  vi.spyOn(Math, 'random').mockReturnValue(0);
  let attempts = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('catalog')) return respond(demoCatalog);
    if (url.endsWith('capabilities')) return respond(capabilities());
    attempts++;
    return attempts === 1 ? new Response(null, {status: 429, headers: {'Retry-After': '90'}}) : respond(createDemoBoard(defaultConfig));
  }));
  await act(async () => root.render(<Harness />));
  await act(async () => current.refresh());
  await act(async () => { await vi.advanceTimersByTimeAsync(89_999); });
  expect(attempts).toBe(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(attempts).toBe(2);
  expect(current.board).not.toBeNull();
});

it('uses the compact HTTP fallback without fetching the regional catalog', async () => {
  vi.stubGlobal('WebSocket', undefined);
  const snapshot = createDemoBoard(defaultConfig);
  const requests: { query: unknown; revisions: string[] }[] = [];
  const revisions = Array(snapshot.cards.length + 2).fill('a'.repeat(32));
  const fetchMock = vi.fn(async (url: string, options: RequestInit) => {
    if (url.endsWith('capabilities')) return respond({ ...capabilities(), delivery: 1 });
    expect(url).toBe('/api/v1/board/updates');
    requests.push(JSON.parse(options.body as string));
    const frame = { seq: 0, revisions, server_time: snapshot.server_time, next_poll_after_s: 30 };
    return respond(requests.length === 1 ? { ...frame, metadata: snapshot, positions: snapshot.transit_positions ?? null, cards: snapshot.cards }
      : { ...frame, cards: snapshot.cards.map(() => null) });
  });
  vi.stubGlobal('fetch', fetchMock);
  await act(async () => root.render(<Harness />));
  expect(current.board?.cards).toEqual(snapshot.cards);
  expect(current.catalog.localized).toBe(true);
  expect(requests[0].revisions).toEqual([]);
  await act(async () => { await vi.advanceTimersByTimeAsync(34_000); });
  expect(requests[1].revisions).toEqual(revisions);
  expect(fetchMock).toHaveBeenCalledTimes(3);
  expect(current.board?.cards).toEqual(snapshot.cards);
});
