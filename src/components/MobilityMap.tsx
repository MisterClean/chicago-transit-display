import { useEffect, useMemo, useRef, useState } from 'react';
import type { Map as LibreMap } from 'maplibre-gl';
import mapWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import { Bike, LocateFixed, Minus, Plus, X, Zap } from 'lucide-react';
import type { BoardCard, Origin, Place, Selection, DistanceUnit } from '../lib/types';
import { directionLabel, stopName } from '../lib/location';
import type { Ride } from '../lib/divvy';
import { cardState, departureGroups } from '../lib/presentation';
import { distanceMeters, formatDistance, formatEvent } from '../lib/format';
import { placeMapLabels } from '../lib/map-layout';
import { loadRoutes, type RouteCollection } from '../lib/routes';
import OperatorLabel from './OperatorLabel';
import { lineStyle } from './LineBadge';
import { metraDisclaimer, stationDataDate } from '../lib/data-notices';
import './MobilityMap.css';

type Props = {
  origin: Origin; places: Place[]; rides?: Map<string, Ride>; unit?: DistanceUnit; cards?: BoardCard[];
  interactive?: boolean; onOriginChange?: (origin: Origin) => void; theme?: 'dark' | 'light';
  now?: number; online?: boolean; mode?: 'demo' | 'live'; timeFormat?: '12h' | '24h';
  catalogVersion?: string;
  focusKey?: number; selections?: Selection[];
};
const layerNames = { bus: 'CTA bus', rail: 'CTA rail', metra: 'Metra' } as const;

function MapCardInfo({ card, now, online, timeFormat }: { card: BoardCard; now: number; online: boolean; timeFormat: '12h' | '24h' }) {
  const state = cardState(card, now, online);
  if (state === 'unavailable') return <span className="map-data-status">{card.state === 'not_connected' ? 'Departures not connected' : card.state === 'loading' ? 'Loading arrivals…' : 'Data unavailable'}</span>;
  if (card.kind === 'shared_station') {
    if (card.availability?.rental_state === 'unavailable') return <span className="map-data-status">Rentals closed</span>;
    return <><span className="map-bike-counts"><span><Bike size={14} aria-hidden="true" /><b>{card.availability?.classic ?? '—'}</b> pedal</span><span><Zap size={14} aria-hidden="true" /><b>{card.availability?.electric ?? '—'}</b> e-bikes</span>
      {card.availability?.scooters != null && <span><b>{card.availability.scooters}</b> scooters</span>}
      {card.availability?.docks != null && <span><b>{card.availability.docks}</b> docks free</span>}
    </span>{card.availability?.rental_state !== 'available' && <span className="map-data-status">Rental status unknown</span>}{state === 'stale' && <span className="map-data-status">{online ? 'Stale availability' : 'Offline · last known counts'}</span>}</>;
  }
  const groups = departureGroups(card.events, now);
  return <>{groups.length ? groups.map(group => <span className="map-departure" key={`${group.route}:${group.destination}`}>
    <span className="map-destination"><b>{group.route}</b> · {group.destination}</span>
    <span className="map-times">{group.events.map(event => <span key={event.id}>{formatEvent(event, now, timeFormat).replace(/^Scheduled\s*[·:]\s*/, '')}{event.time_basis === 'schedule' && !group.events.every(item => item.time_basis === 'schedule') && <small>Scheduled</small>}</span>)}</span>
    {group.events.every(event => event.time_basis === 'schedule') && <small>Scheduled</small>}
  </span>) : <span className="map-data-status">{card.schedule ? 'No scheduled departures in the next 3 hours' : 'No predictions available'}</span>}{state === 'stale' && <span className="map-data-status">{card.schedule ? online ? 'Schedule view needs refresh' : 'Offline · saved schedule' : online ? 'Stale predictions' : 'Offline · last known predictions'}</span>}</>;
}

export default function MobilityMap({ origin, places, rides, unit, cards = [], interactive = false, onOriginChange, theme = 'dark', now = Date.now(), online = true, mode = 'live', timeFormat = '12h', catalogVersion = '', focusKey = 0, selections }: Props) {
  const container = useRef<HTMLDivElement>(null);
  const map = useRef<LibreMap | null>(null);
  const onChange = useRef(onOriginChange); onChange.current = onOriginChange;
  const originRef = useRef(origin); originRef.current = origin;
  const fitRef = useRef<() => void>(() => {});
  const exploring = useRef(false);
  const [status, setStatus] = useState<'loading' | 'ready' | 'unavailable'>('loading');
  const [generation, setGeneration] = useState(0);
  const [view, setView] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const [routes, setRoutes] = useState<RouteCollection>();
  const [routesError, setRoutesError] = useState(false);
  const [layers, setLayers] = useState({ bus: true, rail: true, metra: true });
  const [selected, setSelected] = useState<string>();
  const selectedTrigger = useRef<HTMLButtonElement | null>(null);
  const detailClose = useRef<HTMLButtonElement>(null);
  const [sizes, setSizes] = useState<Record<string, number>>({});
  const labelElements = useRef(new Map<string, HTMLButtonElement>());
  const key = import.meta.env.VITE_PROTOMAPS_API_KEY as string | undefined;
  const customStyle = import.meta.env.VITE_MAP_STYLE_URL as string | undefined;
  const editing = Boolean(onOriginChange);
  const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const mergedCards = useMemo(() => {
    const grouped = new Map<string, BoardCard>();
    for (const card of cards) {
      if (!card.place) continue;
      const previous = grouped.get(card.place.id);
      grouped.set(card.place.id, previous ? { ...previous, events: [...previous.events, ...card.events] } : card);
    }
    return grouped;
  }, [cards]);
  const pinnedLines = useMemo(() => {
    const pins = new Map<string, string[]>();
    for (const place of places) {
      const matches = selections?.filter(item => item.place_id === place.id) ?? [];
      const lines = matches.flatMap(item => item.route ? [item.route] : place.routes);
      pins.set(place.id, [...new Set(lines.length ? lines : place.routes)]);
    }
    return pins;
  }, [places, selections]);
  const visibleVehicles = rides ? [...rides.values()] : [];
  const fitKey = JSON.stringify([origin, places.map(place => [place.id, place.lat, place.lon]), visibleVehicles.map(vehicle => vehicle.id)]);
  // Pin placement and vehicle polling must not reset a view the user is exploring.
  const cameraKey = editing ? focusKey : JSON.stringify([origin, places.map(place => [place.id, place.lat, place.lon])]);
  const vehiclePositionsKey = JSON.stringify(visibleVehicles.map(vehicle => [vehicle.id, vehicle.lat, vehicle.lon]));
  const closeDetail = () => { setSelected(undefined); selectedTrigger.current?.focus(); };
  useEffect(() => { if (selected) detailClose.current?.focus(); }, [selected]);

  useEffect(() => {
    let active = true;
    setRoutesError(false);
    void loadRoutes().then(data => { if (active) setRoutes(data); }).catch(() => { if (active) setRoutesError(true); });
    return () => { active = false; };
  }, [attempt]);

  useEffect(() => {
    let disposed = false;
    let resize: ResizeObserver | undefined;
    let frame = 0;
    if (!key && !customStyle) { setStatus('unavailable'); return; }
    setStatus('loading');
    const watchdog = setTimeout(() => { if (!disposed) setStatus(current => current === 'ready' ? current : 'unavailable'); }, 15000);
    void Promise.all([import('maplibre-gl'), import('maplibre-gl/dist/maplibre-gl.css')]).then(([libre]) => {
      if (disposed || !container.current) return;
      try {
        libre.setWorkerUrl(mapWorkerUrl);
        const instance = new libre.Map({ container: container.current, style: customStyle || `https://api.protomaps.com/styles/v5/${theme}/en.json?key=${encodeURIComponent(key!)}`, center: [originRef.current.lon, originRef.current.lat], zoom: 14.4, minZoom: 9, maxZoom: 18, interactive, dragRotate: false, touchPitch: false, attributionControl: false, renderWorldCopies: false });
        map.current = instance;
        instance.touchZoomRotate.disableRotation();
        instance.keyboard.disableRotation();
        // Custom styles can carry other providers' required credits in their sources.
        if (customStyle) instance.addControl(new libre.AttributionControl({ compact: false }), 'bottom-right');
        const update = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(() => { if (!disposed) setView(v => v + 1); }); };
        instance.on('move', update);
        instance.on('movestart', event => { if (event.originalEvent) exploring.current = true; });
        instance.on('resize', update);
        instance.on('load', () => { if (!disposed) { clearTimeout(watchdog); setStatus('ready'); setGeneration(value => value + 1); update(); } });
        instance.on('error', () => { if (!disposed && !instance.isStyleLoaded()) setStatus('unavailable'); });
        instance.on('idle', () => { if (!disposed && instance.isStyleLoaded() && instance.areTilesLoaded()) setStatus('ready'); });
        if (editing) instance.on('click', event => {
          if (event.lngLat.lat >= 41.6 && event.lngLat.lat <= 42.1 && event.lngLat.lng >= -88 && event.lngLat.lng <= -87.45) onChange.current?.({ lat: event.lngLat.lat, lon: event.lngLat.lng });
        });
        resize = new ResizeObserver(() => { instance.resize(); if (!editing && !exploring.current) fitRef.current(); }); resize.observe(container.current);
      } catch { if (!disposed) setStatus('unavailable'); }
    }).catch(() => { if (!disposed) setStatus('unavailable'); });
    return () => { disposed = true; clearTimeout(watchdog); cancelAnimationFrame(frame); resize?.disconnect(); map.current?.remove(); map.current = null; };
  }, [key, customStyle, theme, interactive, editing, attempt]);

  function fit(allStops = false) {
    const instance = map.current;
    if (!instance) return;
    if (editing) { instance.jumpTo({ center: [origin.lon, origin.lat] }); return; }
    const nearby = [...places, ...visibleVehicles].filter(point => allStops || distanceMeters(origin, point) <= 2000);
    if (!nearby.length) { instance.jumpTo({ center: [origin.lon, origin.lat], zoom: 14.4 }); return; }
    const points = [origin, ...nearby];
    const height = instance.getContainer().clientHeight;
    const padding = { top: Math.min(70, height * .28), bottom: Math.min(90, height * .35), left: 52, right: 74 };
    instance.fitBounds([[Math.min(...points.map(p => p.lon)), Math.min(...points.map(p => p.lat))], [Math.max(...points.map(p => p.lon)), Math.max(...points.map(p => p.lat))]], { padding, maxZoom: 16.2, duration: 0 });
  }
  fitRef.current = fit;
  useEffect(() => { exploring.current = false; fit(); }, [cameraKey, generation]);
  // New street vehicles can appear after the initial fit. Keep them on the
  // unattended display, without resetting a manually panned or zoomed map.
  useEffect(() => {
    const instance = map.current;
    if (!instance || exploring.current || editing || !generation) return;
    const { clientWidth, clientHeight } = instance.getContainer();
    if (visibleVehicles.some(ride => {
      const { x, y } = instance.project([ride.lon, ride.lat]);
      return x < 20 || x > clientWidth - 20 || y < 60 || y > clientHeight - 75;
    })) fit();
  }, [vehiclePositionsKey]);

  useEffect(() => {
    const instance = map.current;
    if (!instance || !routes || !generation || editing || !instance.getStyle()) return;
    if (!instance.getSource('transit-routes')) instance.addSource('transit-routes', { type: 'geojson', data: routes });
    const lines = [...new Set([...pinnedLines.values()].flat())];
    for (const kind of ['bus', 'rail', 'metra'] as const) {
      const id = `transit-${kind}`;
      if (!instance.getLayer(id)) {
        instance.addLayer({ id, type: 'line', source: 'transit-routes', filter: ['==', ['get', 'kind'], kind], layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': kind === 'bus' ? '#537fe6' : ['get', 'color'], 'line-width': kind === 'bus' ? 3 : 4, ...(kind === 'metra' ? { 'line-dasharray': [3, 1.5] } : {}) } });
      }
      const field = kind === 'rail' ? 'name' : 'route';
      const highlighted = kind === 'rail' ? lines.map(line => line + ' Line') : lines;
      instance.setPaintProperty(id, 'line-opacity', ['case', ['in', ['get', field], ['literal', highlighted]], .98, kind === 'bus' ? .06 : .19]);
      instance.setLayoutProperty(id, 'visibility', layers[kind] ? 'visible' : 'none');
    }
  }, [routes, generation, layers, pinnedLines]);

  useEffect(() => {
    const observer = new ResizeObserver(entries => {
      setSizes(previous => {
        const next = { ...previous }; let changed = false;
        for (const entry of entries) {
          const id = (entry.target as HTMLElement).dataset.placeId!;
          const height = Math.ceil(entry.borderBoxSize[0]?.blockSize ?? entry.target.getBoundingClientRect().height);
          if (height && next[id] !== height) { next[id] = height; changed = true; }
        }
        return changed ? next : previous;
      });
    });
    labelElements.current.forEach(element => observer.observe(element));
    return () => observer.disconnect();
  }, [generation, fitKey, selected, sizes]);

  const instance = map.current;
  const width = container.current?.clientWidth ?? 0;
  const height = container.current?.clientHeight ?? 0;
  const compact = visibleVehicles.length > 0 || places.length > 4;
  const tight = compact && (width < 515 || height < 330);
  const labels = useMemo(() => {
    if (!instance || editing) return [];
    const stops = places.map(place => {
      const point = instance.project([place.lon, place.lat]);
      const labelWidth = tight ? 57 : compact ? place.kind === 'bus_stop' ? 82 : place.kind === 'shared_station' ? 60 : 134 : width < 520 ? 158 : 190;
      return { id: place.id, x: point.x, y: point.y, width: labelWidth, height: tight ? 28 : sizes[place.id] ?? (compact ? 36 : 54) };
    });
    const markers = visibleVehicles.map(ride => {
      const point = instance.project([ride.lon, ride.lat]);
      return { id: ride.id, x: point.x, y: point.y, width: 38, height: 28 };
    });
    const obstacles = [{ ...instance.project([origin.lon, origin.lat]), radius: 15 },
      ...[96, 140, 184].map(offset => ({ x: width - 32, y: height - offset, radius: 23 }))];
    return placeMapLabels([...markers, ...stops].filter(p => p.x >= 0 && p.x <= width && p.y >= 0 && p.y <= height - 32),
      width, height - (tight ? 30 : 50), obstacles);
  }, [instance, editing, places, sizes, width, height, compact, tight, view, vehiclePositionsKey]);
  const selectedPlace = places.find(place => place.id === selected);
  const originPoint = instance?.project([origin.lon, origin.lat]);

  return <div className={`mobility-map-container map-${theme}${compact ? ' compact-map' : ''}`}>
    <div className="mobility-map-canvas" ref={container} aria-label={editing ? 'Interactive neighborhood map. Click to set your entrance; coordinate inputs are also available.' : 'Map of selected neighborhood mobility options'} />
    {status === 'ready' && <>
      {!editing && <div className="map-layer-controls" aria-label="Map route layers">{(Object.keys(layerNames) as (keyof typeof layers)[]).map(kind => <button key={kind} type="button" aria-pressed={layers[kind]} onClick={() => setLayers(value => ({ ...value, [kind]: !value[kind] }))}><i className={`layer-line layer-${kind}`} aria-hidden="true" />{layerNames[kind]}</button>)}</div>}
      <svg className="map-leaders" aria-hidden="true">{labels.map(label => <g key={label.id}><line x1={label.x} y1={label.y} x2={Math.max(label.left, Math.min(label.left + label.width, label.x))} y2={Math.max(label.top, Math.min(label.top + label.height, label.y))} /><circle cx={label.x} cy={label.y} r="4" style={{fill: rides?.has(label.id) ? (rides.get(label.id)?.type === 'scooter' ? 'var(--scooter)' : 'var(--bike)') : undefined}} /></g>)}</svg>
      {labels.map(label => {
        const ride = rides?.get(label.id);
        if (ride) {
          const description = `${ride.code} · Divvy ${ride.type === 'electric' ? 'e-bike' : ride.type} · ${formatDistance(ride.distance_m, unit)} · ${ride.location_label || 'Approximate location'}`;
          return <span key={ride.id} className={`map-vehicle ride-code${ride.type === 'scooter' ? ' is-scooter' : ''}`}
            style={{ left: label.left, top: label.top }} role="img" aria-label={description} title={description}>{ride.code}</span>;
        }
        const place = places.find(p => p.id === label.id)!;
        const card = mergedCards.get(label.id);
        const lines = pinnedLines.get(label.id) ?? [];
        const name = lines.length === 1 ? lines[0] : place.provider_id === 'divvy' ? 'Dock' : place.provider_id === 'metra' ? 'Metra' : 'CTA';
        const small = tight || label.compact;
        const displayName = compact && place.kind === 'shared_station' ? '' : compact && place.kind === 'bus_stop'
          ? directionLabel(place.direction) : [stopName(place), directionLabel(place.direction)].filter(Boolean).join(' · ');
        const markerStyle = card && lineStyle(card, name, lines.length === 1 ? card.events[0]?.color ?? place.color : '#425266');
        return <button type="button" key={label.id} className={`map-stop-label${small ? ' compact-label' : ''}`} style={{ ...markerStyle, left: label.left, top: label.top, width: label.width }} data-place-id={label.id} ref={element => { if (element && !small) labelElements.current.set(label.id, element); else labelElements.current.delete(label.id); }} aria-label={`${place.name}${place.direction ? `, ${place.direction}` : ''}. Show stop details`} aria-expanded={selected === label.id} onClick={event => { selectedTrigger.current = event.currentTarget; setSelected(selected === label.id ? undefined : label.id); }}>
          <span className="map-stop-heading">
            <span className="map-route">{name}{small && place.direction && ` ${directionLabel(place.direction)}`}</span>
            {!small && displayName && <strong>{displayName}</strong>}
          </span>
        </button>;
      })}
      {!editing && <div className="map-key"><i /> Board location <b>↑ N</b></div>}
      {originPoint && <span className="map-origin" style={{ left: originPoint.x, top: originPoint.y }} role="img" aria-label="Board location" title="Board location" />}
      <div className="map-navigation" aria-label="Map navigation"><button aria-label="Zoom in" onClick={() => { exploring.current = true; instance?.zoomIn({ duration: reducedMotion() ? 0 : 150 }); }}><Plus size={18} /></button><button aria-label="Zoom out" onClick={() => { exploring.current = true; instance?.zoomOut({ duration: reducedMotion() ? 0 : 150 }); }}><Minus size={18} /></button><button aria-label={editing ? 'Center on pin' : 'Fit all stops'} onClick={() => { exploring.current = false; fit(true); }}><LocateFixed size={18} /></button></div>
      {selectedPlace && <section className="map-selected-detail" aria-label={`${selectedPlace.name} details`} onKeyDown={event => { if (event.key === 'Escape') closeDetail(); }}><header><OperatorLabel provider={selectedPlace.provider_id} /><strong>{selectedPlace.name}{selectedPlace.direction && ` · ${selectedPlace.direction}`} · {formatDistance(distanceMeters(origin, selectedPlace), unit)}</strong><button ref={detailClose} aria-label="Close stop details" onClick={closeDetail}><X size={18} /></button></header>{mergedCards.has(selectedPlace.id) ? <MapCardInfo card={mergedCards.get(selectedPlace.id)!} now={now} online={online} timeFormat={timeFormat} /> : <span>{selectedPlace.routes.join(' · ')}</span>}{mode === 'demo' && <small>Demo data</small>}</section>}
      {!editing && <div className="map-bottom-note">{routesError ? <><span>Route lines unavailable</span><button onClick={() => setAttempt(v => v + 1)}>Retry</button></> : <span>Route paths{routes ? ` · ${new Date(routes.imported_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}` : ' loading…'} · may exclude detours</span>}</div>}
    </>}
    {status !== 'ready' && <div className="map-state" role="status"><LocateFixed size={30} /><strong>{status === 'loading' ? 'Loading map…' : 'Map unavailable'}</strong><p>{status === 'loading' ? 'Loading streets and transit routes.' : 'Stops and arrivals are still available on the board.'}</p>{status === 'unavailable' && (key || customStyle) && <button type="button" className="map-retry" onClick={() => setAttempt(value => value + 1)}>Retry map</button>}</div>}
    <div className="map-attribution">{!customStyle && <><a href="https://protomaps.com" target="_blank" rel="noreferrer">Protomaps</a><span>· ©</span><a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">OpenStreetMap</a><span>·</span><a href="/data-notices.html#map-credits" target="_blank" rel="noreferrer">Map credits</a><span>· </span></>}<span>CTA</span><span className="metra-map-notice">{metraDisclaimer}{routes && ` Routes updated ${routes.imported_at.slice(0, 10)}.`}{places.some(place => place.provider_id === 'metra') && ` Stations: ${mode === 'demo' ? 'sample data' : stationDataDate(catalogVersion)}.`}</span></div>
  </div>;
}
