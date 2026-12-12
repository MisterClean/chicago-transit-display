import { useEffect, useMemo, useRef, useState } from 'react';
import type { Map as LibreMap } from 'maplibre-gl';
import mapWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import { Bike, LocateFixed, Minus, Plus, X, Zap } from 'lucide-react';
import type { BoardCard, Origin, Place, Selection, DistanceUnit, PositionSnapshot } from '../lib/types';
import { directionLabel, stopName } from '../lib/location';
import type { Ride } from '../lib/divvy';
import { cardState, departureGroups, freshnessState, routeColor } from '../lib/presentation';
import { distanceMeters, formatDistance, formatEvent } from '../lib/format';
import { compassHeading } from '../lib/geo';
import { placeMapLabels } from '../lib/map-layout';
import { loadRoutes, type RouteCollection } from '../lib/routes';
import OperatorLabel from './OperatorLabel';
import { contrastStyle, lineStyle } from './LineBadge';
import { RideSymbol, StopSymbol, TransitSymbol } from './MapSymbols';
import { metraDisclaimer, stationDataDate } from '../lib/data-notices';
import './MobilityMap.css';

type Props = {
  origin: Origin; places: Place[]; rides?: Map<string, Ride>; unit?: DistanceUnit; cards?: BoardCard[];
  interactive?: boolean; onOriginChange?: (origin: Origin) => void; theme?: 'dark' | 'light';
  now?: number; online?: boolean; mode?: 'demo' | 'live'; timeFormat?: '12h' | '24h';
  catalogVersion?: string;
  positions?: PositionSnapshot; focusKey?: number; selections?: Selection[];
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

export default function MobilityMap({ origin, places, rides, positions, unit, cards = [], interactive = false, onOriginChange, theme = 'dark', now = Date.now(), online = true, mode = 'live', timeFormat = '12h', catalogVersion = '', focusKey = 0, selections }: Props) {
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
  const fresh = online && positions && freshnessState(positions.freshness, now) === 'fresh';
  const transit = useMemo(() => {
    if (!fresh) return [];
    const routes = new Set([...pinnedLines.values()].flat());
    return positions.vehicles.filter(vehicle => routes.has(vehicle.route) && freshnessState(vehicle.freshness, now) === 'fresh')
      .sort((a, b) => distanceMeters(origin, a) - distanceMeters(origin, b));
  }, [fresh, positions, pinnedLines, origin, now]);
  const transitById = new Map(transit.map(vehicle => ['vehicle:' + vehicle.id, vehicle]));
  const transitKey = JSON.stringify(transit.map(vehicle => [vehicle.id, vehicle.lat, vehicle.lon, vehicle.route]));
  const age = positions && Math.max(0, Math.round((now - Date.parse(positions.freshness.source_observed_at ?? positions.freshness.fetched_at)) / 1000));
  const hasTransit = transit.length > 0;
  const transitFrame = useRef<Origin[]>([]);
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
    // Keep roughly a kilometre of neighborhood in view around a busy hub.
    // Round the outer bounds to city blocks and reuse them across resizes
    // so that a change in the Divvy shelf doesn't reframe the nearest train.
    if (hasTransit && (!transitFrame.current.length || allStops)) {
      const nearest = (['cta_bus', 'cta_rail'] as const).flatMap(provider =>
        transit.find(v => v.provider_id === provider && distanceMeters(origin, v) <= 1600) ?? []);
      const latitudes = nearest.map(v => v.lat);
      const longitudes = nearest.map(v => v.lon);
      transitFrame.current = [
        { lat: Math.floor(Math.min(origin.lat - .0045, ...latitudes) * 1000) / 1000,
          lon: Math.floor(Math.min(origin.lon - .006, ...longitudes) * 1000) / 1000 },
        { lat: Math.ceil(Math.max(origin.lat + .0045, ...latitudes) * 1000) / 1000,
          lon: Math.ceil(Math.max(origin.lon + .006, ...longitudes) * 1000) / 1000 },
      ];
    }
    const points = [origin, ...nearby, ...transitFrame.current];
    const height = instance.getContainer().clientHeight;
    const padding = { top: Math.min(70, height * .28), bottom: Math.min(90, height * .35), left: 52, right: 74 };
    instance.fitBounds([[Math.min(...points.map(p => p.lon)), Math.min(...points.map(p => p.lat))], [Math.max(...points.map(p => p.lon)), Math.max(...points.map(p => p.lat))]], { padding, maxZoom: 16.2, duration: 0 });
  }
  fitRef.current = fit;
  useEffect(() => { exploring.current = false; transitFrame.current = []; fit(); }, [cameraKey, generation]);
  useEffect(() => {
    if (hasTransit && !transitFrame.current.length && !exploring.current) fit();
  }, [hasTransit]);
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

  const instance = map.current;
  const width = container.current?.clientWidth ?? 0;
  const height = container.current?.clientHeight ?? 0;
  const iconOnly = width < 515 || height < 330;
  const tight = iconOnly || (places.length >= 8 && height < 390);
  const compact = tight || visibleVehicles.length > 0 || hasTransit || places.length > 4;
  const markerScale = Math.max(1, Math.min(width / 760, height / 480, 2));
  const labels = useMemo(() => {
    if (!instance || editing) return [];
    const stops = places.map(place => {
      const { x, y } = instance.project([place.lon, place.lat]);
      const bus = place.kind === 'bus_stop';
      const dock = place.kind === 'shared_station';
      const lineCount = pinnedLines.get(place.id)?.length ?? 0;
      const multiRail = place.kind === 'rail_station' && lineCount > 1;
      const fullWidth = bus ? (lineCount > 1 ? 105 : 87) : dock ? 74 : multiRail ? 117 : 141;
      const smallWidth = bus ? (lineCount > 1 ? 79 : 69) : dock ? 58 : multiRail ? 89 : 75;
      return { id: place.id, x, y, centered: true, width: tight ? smallWidth : compact ? fullWidth : 185,
        height: tight ? 29 : compact ? 36 : 46 };
    });
    const markers = visibleVehicles.map(ride => {
      const { x, y } = instance.project([ride.lon, ride.lat]);
      return { id: ride.id, x, y, width: tight ? 46 : 55, height: tight ? 27 : 31, centered: true };
    });
    const moving = transit.filter(v => layers[v.provider_id === 'cta_rail' ? 'rail' : 'bus']).map(vehicle => {
      const { x, y } = instance.project([vehicle.lon, vehicle.lat]);
      return { id: 'vehicle:' + vehicle.id, provider: vehicle.provider_id, x, y, width: iconOnly ? 32 : 45 + vehicle.route.length * 8, height: tight ? 32 : 37,
        centered: true, optional: true };
    }).filter(p => p.x >= 0 && p.x <= width && p.y >= 48 && p.y <= height - 79 &&
      (p.x < width - 56 || p.y < height - 198));
    // Reserve a spot for the closest bus and train before extra vehicles on
    // busy corridors. This also keeps a cluster of buses from hiding rail.
    const nearest = (['cta_bus', 'cta_rail'] as const).flatMap(provider => moving.find(p => p.provider === provider) ?? []);
    const limit = Math.min(16, Math.max(4, Math.floor(width * height / 31000)));
    const others = moving.filter(p => !nearest.includes(p)).slice(0, limit - nearest.length);
    // Leave a full row for feed age and the route notice above map credits.
    const bottom = height - 75;
    const obstacles = [{ ...instance.project([origin.lon, origin.lat]), radius: 14 },
      ...[86, 130, 174].map(offset => ({ x: width - 32, y: height - offset, radius: 24 }))];
    const points = [...nearest, ...stops, ...markers, ...others]
      .filter(p => p.x >= 0 && p.x <= width && p.y >= 0 && p.y <= height - 32)
      .map(p => ({ ...p, width: p.width * markerScale, height: p.height * markerScale }));
    return placeMapLabels(points, width, bottom, obstacles, markerScale);
    // Position keys include just the inputs to layout, so the one-second clock
    // doesn't run the collision search or move the map.
  }, [instance, editing, places, origin, pinnedLines, width, height, compact, tight, iconOnly, markerScale, view, vehiclePositionsKey, transitKey, layers]);
  const selectedPlace = places.find(place => place.id === selected);
  const selectedVehicle = selected && labels.some(label => label.id === selected) && transitById.get(selected);
  const selectedRide = selected && rides?.get(selected);
  const selectedPoint = selectedVehicle || selectedRide;
  const selectedName = selectedVehicle ? (selectedVehicle.provider_id === 'cta_bus' ? 'Bus ' + selectedVehicle.route : selectedVehicle.route + ' Line train')
    : selectedRide ? `${selectedRide.code} · Divvy ${selectedRide.type === 'scooter' ? 'scooter' : 'e-bike'}` : '';
  useEffect(() => {
    if (selected && !selectedPlace && !selectedPoint) setSelected(undefined);
  }, [selected, selectedPlace, selectedPoint]);
  const select = (button: HTMLButtonElement, id: string) => {
    selectedTrigger.current = button;
    setSelected(selected === id ? undefined : id);
  };
  const originPoint = instance?.project([origin.lon, origin.lat]);

  return <div className={`mobility-map-container map-${theme}${compact ? ' compact-map' : ''}`}>
    <div className="mobility-map-canvas" ref={container} aria-label={editing ? 'Interactive neighborhood map. Click to set your entrance; coordinate inputs are also available.' : 'Map of selected neighborhood mobility options'} />
    {status === 'ready' && <>
      {!editing && <div className="map-layer-controls" aria-label="Map route layers">{(Object.keys(layerNames) as (keyof typeof layers)[]).map(kind => <button key={kind} type="button" aria-pressed={layers[kind]} onClick={() => setLayers(value => ({ ...value, [kind]: !value[kind] }))}><i className={`layer-line layer-${kind}`} aria-hidden="true" />{layerNames[kind]}</button>)}</div>}
      <svg className="map-leaders" aria-hidden="true">{labels.map(label => {
        const x = Math.max(label.left, Math.min(label.left + label.width, label.x));
        const y = Math.max(label.top, Math.min(label.top + label.height, label.y));
        if (x === label.x && y === label.y) return null;
        const vehicle = transitById.get(label.id);
        const ride = rides?.get(label.id);
        const stop = mergedCards.get(label.id);
        const fill = vehicle ? routeColor(vehicle.route, '#3159af') : ride ? (ride.type === 'scooter' ? 'var(--scooter)' : 'var(--bike)')
          : stop?.kind === 'bus_stop' ? '#537fe6' : stop?.kind === 'shared_station' ? 'var(--bike)' : undefined;
        return <g key={label.id}><line x1={label.x} y1={label.y} x2={x} y2={y} />
          <circle cx={label.x} cy={label.y} r={vehicle ? 5 : 4} style={{ fill }} /></g>;
      })}</svg>
      {labels.map(label => {
        const ride = rides?.get(label.id);
        const vehicle = transitById.get(label.id);
        const style = { left: label.left, top: label.top, width: label.width / markerScale, height: label.height / markerScale,
          transform: markerScale === 1 ? undefined : `scale(${markerScale})`, transformOrigin: 'top left' };
        const actions = {
          'aria-expanded': selected === label.id,
          onClick: (event: React.MouseEvent<HTMLButtonElement>) => select(event.currentTarget, label.id),
        };
        if (ride) {
          const scooter = ride.type === 'scooter';
          const description = `${ride.code} · Divvy ${scooter ? 'scooter' : 'e-bike'} · ${formatDistance(ride.distance_m, unit)} · ${ride.location_label || 'Approximate location'}`;
          return <button type="button" key={label.id} className={`map-vehicle map-marker ${scooter ? 'is-scooter' : 'is-bike'}`}
            {...actions} style={style} aria-label={description} title={description}>
            <RideSymbol scooter={scooter} />{!label.compact && ride.code}
          </button>;
        }
        if (vehicle) {
          const rail = vehicle.provider_id === 'cta_rail';
          const description = `${mode === 'demo' ? 'Demo' : 'Live'} ${rail ? vehicle.route + ' Line train' : 'bus ' + vehicle.route} · ${formatDistance(distanceMeters(origin, vehicle), unit)}`;
          return <button type="button" key={label.id} className={`map-marker map-transit ${rail ? 'is-train' : 'is-bus'}`}
            {...actions} style={{ ...style, ...contrastStyle(routeColor(vehicle.route, '#3159af')) }}
            aria-label={description} title={description}>
            <TransitSymbol rail={rail} />{!iconOnly && !label.compact && <span>{vehicle.route}</span>}
          </button>;
        }
        const place = places.find(p => p.id === label.id)!;
        const card = mergedCards.get(label.id);
        const lines = pinnedLines.get(label.id) ?? [];
        const bus = place.kind === 'bus_stop', dock = place.kind === 'shared_station';
        const multiRail = place.kind === 'rail_station' && lines.length > 1;
        const route = lines.length === 1 ? lines[0] : dock ? 'Dock' : bus ? lines.slice(0, 2).join('/') : place.provider_id === 'metra' ? 'Metra' : 'CTA';
        const displayName = compact ? (dock ? '' : bus ? directionLabel(place.direction) : place.name)
          : [stopName(place), directionLabel(place.direction)].filter(Boolean).join(' · ');
        const markerStyle = card && lineStyle(card, route, lines.length === 1 ? card.events[0]?.color ?? place.color : '#425266');
        return <button type="button" key={label.id} className={`map-stop-label map-marker stop-${place.kind}${tight || label.compact ? ' compact-label' : ''}`}
          {...actions} style={{ ...markerStyle, ...style }} data-place-id={label.id}
          aria-label={`${place.name}${place.direction ? `, ${place.direction}` : ''}. Show stop details`} title={place.name}>
          <span className="map-symbol"><StopSymbol kind={place.kind} /></span>
          {!label.compact && (multiRail ?
            <span className="station-lines"><b>{place.name}</b>
              <span aria-hidden="true">{lines.map(line => <i key={line} style={{ background: routeColor(line) }} />)}</span>
            </span> :
            <span className="map-stop-text"><b>{route}</b>
              {displayName && (!tight || bus) && <span>{displayName}</span>}</span>)}
        </button>;
      })}
      {!editing && <div className="map-key"><i /> Board location <b>↑ N</b></div>}
      {originPoint && <span className="map-origin" style={{ left: originPoint.x, top: originPoint.y }} role="img" aria-label="Board location" title="Board location" />}
      <div className="map-navigation" aria-label="Map navigation"><button aria-label="Zoom in" onClick={() => { exploring.current = true; instance?.zoomIn({ duration: reducedMotion() ? 0 : 150 }); }}><Plus size={18} /></button><button aria-label="Zoom out" onClick={() => { exploring.current = true; instance?.zoomOut({ duration: reducedMotion() ? 0 : 150 }); }}><Minus size={18} /></button><button aria-label={editing ? 'Center on pin' : 'Fit all stops'} onClick={() => { exploring.current = false; fit(true); }}><LocateFixed size={18} /></button></div>
      {selectedPoint && <section className="map-selected-detail" aria-label={selectedName + ' details'}
        onKeyDown={event => { if (event.key === 'Escape') closeDetail(); }}>
        <header><strong>{selectedName}</strong><button ref={detailClose} aria-label="Close vehicle details" onClick={closeDetail}><X size={18} /></button></header>
        <span>{formatDistance(distanceMeters(origin, selectedPoint), unit)} from board
          {selectedVehicle && selectedVehicle.bearing != null && ` · Heading ${compassHeading(selectedVehicle.bearing)}`}
          {selectedRide && selectedRide.location_label && ` · ${selectedRide.location_label}`}</span>
        <small>{mode === 'demo' ? 'Demo data' : `Position reported ${Math.max(0, Math.round((now - Date.parse(selectedPoint.freshness.source_observed_at ?? selectedPoint.freshness.fetched_at)) / 1000))}s ago`}</small>
      </section>}
      {selectedPlace && <section className="map-selected-detail" aria-label={`${selectedPlace.name} details`} onKeyDown={event => { if (event.key === 'Escape') closeDetail(); }}><header><OperatorLabel provider={selectedPlace.provider_id} /><strong>{selectedPlace.name}{selectedPlace.direction && ` · ${selectedPlace.direction}`} · {formatDistance(distanceMeters(origin, selectedPlace), unit)}</strong><button ref={detailClose} aria-label="Close stop details" onClick={closeDetail}><X size={18} /></button></header>{mergedCards.has(selectedPlace.id) ? <MapCardInfo card={mergedCards.get(selectedPlace.id)!} now={now} online={online} timeFormat={timeFormat} /> : <span>{selectedPlace.routes.join(' · ')}</span>}{mode === 'demo' && <small>Demo data</small>}</section>}
      {!editing && fresh && (layers.bus || layers.rail) && <div className="position-key">
        {layers.bus && <TransitSymbol rail={false} />}{layers.rail && <TransitSymbol rail />}
        {mode === 'demo' ? 'Demo vehicles' : `CTA positions · ${age}s ago`}
      </div>}
      {!editing && <div className="map-bottom-note">{routesError ? <><span>Route lines unavailable</span><button onClick={() => setAttempt(v => v + 1)}>Retry</button></> : <span>Route paths{routes ? ` · ${new Date(routes.imported_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}` : ' loading…'} · may exclude detours</span>}</div>}
    </>}
    {status !== 'ready' && <div className="map-state" role="status"><LocateFixed size={30} /><strong>{status === 'loading' ? 'Loading map…' : 'Map unavailable'}</strong><p>{status === 'loading' ? 'Loading streets and transit routes.' : 'Stops and arrivals are still available on the board.'}</p>{status === 'unavailable' && (key || customStyle) && <button type="button" className="map-retry" onClick={() => setAttempt(value => value + 1)}>Retry map</button>}</div>}
    <div className="map-attribution">{!customStyle && <><a href="https://protomaps.com" target="_blank" rel="noreferrer">Protomaps</a><span>· ©</span><a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">OpenStreetMap</a><span>·</span><a href="/data-notices.html#map-credits" target="_blank" rel="noreferrer">Map credits</a><span>· </span></>}<span>CTA</span><span className="metra-map-notice">{metraDisclaimer}{routes && ` Routes updated ${routes.imported_at.slice(0, 10)}.`}{places.some(place => place.provider_id === 'metra') && ` Stations: ${mode === 'demo' ? 'sample data' : stationDataDate(catalogVersion)}.`}</span></div>
  </div>;
}
