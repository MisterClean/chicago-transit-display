import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { capabilitiesSchema, catalogSchema, boardSchema, configSchema } from './schema';
import { createDemoBoard, demoCatalog } from './demo';
import { loadConfig, resetConfig, serializeConfig, STORAGE_KEY } from './config';
import type { BoardConfig, BoardQuery, BoardResponse, Catalog, DataMode, Provider } from './types';

import { useMapAccess } from './mapAccess';
import { receiver, subscribe } from './delivery';
import { sharedMobility, visibleConfig } from './features';

export const MODE_KEY = 'near-next:mode';
function initialMode(useLink: boolean): DataMode {
  if (useLink && /^#v[12]=/.test(window.location.hash)) return new URLSearchParams(window.location.hash.slice(1)).get('mode') === 'demo' ? 'demo' : 'live';
  try { return localStorage.getItem(MODE_KEY) === 'demo' ? 'demo' : 'live'; } catch { return 'live'; }
}
class RetryError extends Error {
  readonly delay: number;
  constructor(response: Response) {
    super(response.status === 429 ? 'The board is busy. Retrying shortly.' : `Board service unavailable (${response.status}). Retrying automatically.`);
    const header = response.headers.get('retry-after')?.trim() ?? '';
    const ms = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
    this.delay = Number.isFinite(ms) ? Math.max(0, Math.min(ms, 86_400_000)) : 0;
  }
}
async function getJson(url: string, signal: AbortSignal, body?: unknown): Promise<unknown> {
  const response = await fetch(url, { method: body ? 'POST' : 'GET', signal, headers: body ? { 'Content-Type': 'application/json' } : {}, ...(body ? { body: JSON.stringify(body) } : {}) });
  if (!response.ok) throw new RetryError(response);
  const text = await response.text();
  if (text.length > 8_000_000) throw new Error('Board service returned too much data.');
  return JSON.parse(text);
}
export function toBoardQuery(config: BoardConfig): BoardQuery {
  return { selections: config.selections.map(selection => ({ ...selection, ...(selection.route !== undefined ? { route: selection.route.trim() || undefined } : {}), ...(selection.destination !== undefined ? { destination: selection.destination.trim() || undefined } : {}) })), vehicle_rules: config.vehicle_rules, ...(config.vehicle_rules.length ? { origin: config.origin } : {}) };
}

export function useBoard() {
  const [initial] = useState(loadConfig);
  const [pending, setPending] = useState(initial.pending);
  const [linkMode] = useState(() => initialMode(true));
  const [geocoding, setGeocoding] = useState(false);
  const [needsLocation, setNeedsLocation] = useState(!initial.config);
  const [savedConfig, setConfig] = useState<BoardConfig>(() => initial.config ?? resetConfig());
  const config = useMemo(() => visibleConfig(savedConfig), [savedConfig]);
  const [mode, setModeState] = useState<DataMode>(() => initialMode(false));
  const [board, setBoard] = useState<BoardResponse | null>(() => !needsLocation && mode === 'demo' ? createDemoBoard(config) : null);
  const [catalog, setCatalog] = useState<Catalog>(() => mode === 'demo' ? demoCatalog : { version: '', places: [], coverage_note: 'Connecting to the live place catalog.' });
  const [providers, setProviders] = useState<Provider[]>(() => board?.providers ?? []);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [storageWarning, setStorageWarning] = useState<string | null>(initial.warning ?? null);
  const [online, setOnline] = useState(navigator.onLine);
  const [refreshKey, setRefreshKey] = useState(0);
  const [visible, setVisible] = useState(document.visibilityState !== 'hidden');
  const retryAt = useRef(0);
  const catalogVersion = useRef('');
  const localized = useRef(false);
  const nextSocket = useRef(0);
  const query = useMemo(() => toBoardQuery(config), [config]);
  const queryKey = JSON.stringify(query);
  // Map requests share the same departure snapshot. Toggling the map should
  // neither clear predictions nor require sending a fixed board's coordinates.
  const positions = useMapAccess() && config.preferences.show_map && query.selections.some(item => item.place_id.startsWith('cta:'));
  const [snapshotQueryKey, setSnapshotQueryKey] = useState(queryKey);
  const refresh = useCallback(() => setRefreshKey(value => value + 1), []);
  function createBoard(next: BoardConfig) {
    setConfig(next);
    setNeedsLocation(false);
    setStorageWarning(null);
  }
  const setMode = useCallback((next: DataMode) => {
    if (next === mode) return;
    setGeocoding(false); setBoard(null); setError(null); setProviders([]); catalogVersion.current = '';
    setCatalog(next === 'demo' ? demoCatalog : { version: '', places: [], coverage_note: 'Connecting to the live place catalog.' });
    setModeState(next);
    try { localStorage.setItem(MODE_KEY, next); } catch { setStorageWarning('Browser storage is unavailable. Export settings to keep a copy.'); }
  }, [mode]);
  useEffect(() => {
    if (needsLocation || pending) return;
    const valid = configSchema.safeParse({ ...savedConfig, selections: toBoardQuery(savedConfig).selections });
    if (!valid.success) return; // Keep the last valid save while a form field is incomplete.
    try { localStorage.setItem(STORAGE_KEY, serializeConfig(valid.data)); }
    catch { setStorageWarning('Settings could not be saved in this browser. Export settings to keep a copy.'); }
  }, [savedConfig, needsLocation, pending]);
  function reviewLink(next?: BoardConfig) {
    history.replaceState(null, '', window.location.pathname + window.location.search);
    if (next) {
      setMode(linkMode);
      createBoard(next);
    }
    setPending(undefined);
  }
  useEffect(() => {
    const onOnline = () => setOnline(true);
    const onVisibility = () => setVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', onVisibility);
    const onOffline = () => setOnline(false);
    window.addEventListener('online', onOnline); window.addEventListener('offline', onOffline);
    return () => { document.removeEventListener('visibilitychange', onVisibility); window.removeEventListener('online', onOnline); window.removeEventListener('offline', onOffline); };
  }, [refresh]);
  useEffect(() => {
    if (pending) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const controller = new AbortController();
    let failures = 0;
    let loadingPolls = 0;
    let streaming = false;
    let http = receiver(false);
    const subscription = positions ? { ...query, include_positions: true } : query;
    function publish(response: BoardResponse) {
      if (disposed) return;
      setBoard(response); setSnapshotQueryKey(queryKey); setProviders(response.providers); setError(null); setLoading(false);
      failures = 0;
      if (localized.current) {
        catalogVersion.current = response.catalog_version;
        setCatalog({ localized: true, version: response.catalog_version, coverage_note: '',
          places: response.cards.flatMap(card => card.place ? [card.place] : []) });
      } else if (response.catalog_version !== catalogVersion.current) catalogVersion.current = '';
    }
    const poll = async () => {
      if (disposed) return;
      if (mode === 'demo') {
        if (needsLocation) return;
        const response = createDemoBoard(config);
        setBoard(response); setSnapshotQueryKey(queryKey); setProviders(response.providers); setCatalog(demoCatalog); setLoading(false); setError(null);
        timer = setTimeout(poll, 30000); return;
      }
      if (!online || !visible) { setLoading(false); return; }
      const wait = retryAt.current - Date.now();
      if (wait > 0) { timer = setTimeout(poll, wait); return; }
      setLoading(true);
      const request = new AbortController();
      const cancel = () => request.abort(); controller.signal.addEventListener('abort', cancel, { once: true });
      const timeout = setTimeout(cancel, 15000);
      let next = 30000;
      try {
        if (!catalogVersion.current) {
          const capabilities = capabilitiesSchema.parse(await getJson('/api/v1/capabilities', request.signal));
          if (disposed) return;
          localized.current = capabilities.delivery === 1;
          setGeocoding(capabilities.geocoding);
          setProviders(capabilities.providers);
          if (localized.current) {
            catalogVersion.current = capabilities.catalog_version;
            setCatalog({ localized: true, version: capabilities.catalog_version, coverage_note: '', places: [] });
          } else {
            // Existing deployments without local search still support the v1 catalog.
            const current = catalogSchema.parse(await getJson('/api/v1/catalog', request.signal));
            if (disposed) return;
            setCatalog(sharedMobility ? current : { ...current, places: current.places.filter(p => p.kind !== 'shared_station') });
            catalogVersion.current = current.version;
          }
        }
        // The picker needs the catalog, but only a confirmed pin should
        // start a board subscription or request vehicle positions.
        if (needsLocation) { failures = 0; setError(null); return; }
        if (localized.current && Date.now() >= nextSocket.current && typeof WebSocket !== 'undefined'
          && typeof DecompressionStream !== 'undefined' && (location.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname))) {
          try {
            subscribe(subscription, controller.signal, publish, () => {
              if (disposed) return;
              streaming = false;
              nextSocket.current = Date.now() + 60000 + Math.random() * 30000;
              http = receiver(false);
              timer = setTimeout(poll, Math.random() * 1500);
            });
            streaming = true;
            return;
          } catch { nextSocket.current = Date.now() + 60000; }
        }
        const response = localized.current
          ? http.receive(await getJson('/api/v1/board/updates', request.signal, { query: subscription, revisions: http.revisions }))
          : boardSchema.parse(await getJson('/api/v1/board/query', request.signal, subscription));
        if (disposed) return;
        publish(response);
        loadingPolls = response.cards.some(card => card.state === 'loading') ? loadingPolls + 1 : 0;
        next = Math.max(loadingPolls >= 3 ? 30000 : 5000, response.next_poll_after_s * 1000) * (1 + Math.random() * 0.1);
      } catch (err) {
        if (disposed) return;
        http = receiver(false);
        failures++;
        setError(request.signal.aborted ? 'Board service timed out. Retrying automatically.' : err instanceof Error && !(err.name === 'ZodError' || err.name === 'SyntaxError') ? err.message : 'The board service returned invalid data. Retrying automatically.');
        // Retained snapshots keep their original timestamps and expire in the UI.
        setBoard(previous => previous ? { ...previous, transit_positions: undefined, cards: previous.cards.map(card => card.state === 'ready' ? { ...card, state: 'stale' as const } : card) } : null);
        next = Math.max(err instanceof RetryError ? err.delay : 0, Math.min(120000, 10000 * 2 ** Math.min(failures - 1, 4))) * (1 + Math.random() * 0.1);
        if (err instanceof RetryError && err.delay) retryAt.current = Date.now() + next;
      } finally {
        clearTimeout(timeout); controller.signal.removeEventListener('abort', cancel);
        if (!disposed && !streaming) {
          setLoading(false);
          if (!needsLocation || failures) timer = setTimeout(poll, next);
        }
      }
    };
    void poll();
    return () => { disposed = true; controller.abort(); clearTimeout(timer); };
    // Only map visibility affects which feeds are requested.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending, needsLocation, mode, queryKey, positions, refreshKey, online, visible]);
  // Keep retry snapshots for the same request only. Never show the previous
  // neighborhood's vehicles or stop cards under a newly applied location.
  return { pending, linkMode, reviewLink, geocoding, needsLocation, createBoard, config, setConfig, board: snapshotQueryKey === queryKey ? board : null, catalog, providers: providers.filter(p => sharedMobility || ['cta_bus', 'cta_rail', 'metra'].includes(p.id)), loading, error: error || storageWarning, online, refresh, mode, setMode };
}
