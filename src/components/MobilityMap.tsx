import { mapHost, setMapAccess, useMapAccess } from '../lib/mapAccess';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Map as LibreMap, VectorTileSource } from 'maplibre-gl';
import mapWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import { LocateFixed, Map as MapIcon, MapPin, Minus, Plus, X } from 'lucide-react';
import type { BoardCard, Freshness, Origin, Place, Selection, DistanceUnit, PositionSnapshot } from '../lib/types';
import DockInventory from './DockInventory';
import type { Ride } from '../lib/divvy';
import { cardState, departureGroups, freshnessState, positionAt, routeColor, type MapPosition } from '../lib/presentation';
import { distanceMeters, formatDistance, formatEvent } from '../lib/format';
import { compass, compassHeading } from '../lib/geo';
import { validOrigin } from '../lib/location';
import { placeMapMarkers } from '../lib/map-layout';
import { loadRoutes, type RouteCollection } from '../lib/routes';
import OperatorLabel from './OperatorLabel';
import { contrastStyle, lineStyle } from './LineBadge';
import { RideSymbol, StopSymbol, TransitSymbol } from './MapSymbols';
import { metraDisclaimer, stationDataDate } from '../lib/data-notices';
import './MobilityMap.css';

type Props = {
  origin: Origin; places: Place[]; rides?: Map<string, Ride>; unit?: DistanceUnit; cards?: BoardCard[];
  interactive?: boolean; centerPin?: boolean; onOriginChange?: (origin: Origin) => void; theme?: 'dark' | 'light';
  now?: number; online?: boolean; mode?: 'demo' | 'live'; timeFormat?: '12h' | '24h';
  catalogVersion?: string;
  positions?: PositionSnapshot; focusKey?: number; selections?: Selection[];
};
const layerNames = { bus: 'CTA bus', rail: 'CTA rail', metra: 'Metra', pace: 'Suburban bus' } as const;
const routeKinds = Object.keys(layerNames) as (keyof typeof layerNames)[];
const routesRefreshMs = 5 * 60_000;
const localMapOpacity = { bus: .18, rail: .72, metra: .72, pace: .4 };
const contextOpacity = { bus: .13, rail: .45, metra: .38, pace: .32 };

function reportAge(freshness: Freshness, now: number) {
  return Math.max(0, Math.round((now - Date.parse(freshness.source_observed_at ?? freshness.fetched_at)) / 1000));
}

function MapCardInfo({ card, now, online, timeFormat }: { card: BoardCard; now: number; online: boolean; timeFormat: '12h' | '24h' }) {
  if (card.kind === 'shared_station') return <DockInventory card={card} now={now} online={online} />;
  const state = cardState(card, now, online);
  if (state === 'unavailable') return <span className="map-data-status">{card.state === 'not_connected' ? 'Departures not connected' : card.state === 'loading' ? 'Loading arrivals…' : 'Data unavailable'}</span>;
  const groups = departureGroups(card.events, now);
  return <>{groups.length ? groups.map(group => <span className="map-departure" key={`${group.route}:${group.destination}`}>
    <span className="map-destination"><b>{group.route}</b> · {group.destination}</span>
    <span className="map-times">{group.events.map(event => <span key={event.id}>{formatEvent(event, now, timeFormat).replace(/^Scheduled\s*[·:]\s*/, '')}{event.time_basis === 'schedule' && !group.events.every(item => item.time_basis === 'schedule') && <small>Scheduled</small>}</span>)}</span>
    {group.events.every(event => event.time_basis === 'schedule') && <small>Scheduled</small>}
  </span>) : <span className="map-data-status">{card.schedule ? 'No scheduled departures in the next 3 hours' : 'No predictions available'}</span>}{state === 'stale' && <span className="map-data-status">{card.schedule ? online ? 'Schedule view needs refresh' : 'Offline · saved schedule' : online ? 'Stale predictions' : 'Offline · last known predictions'}</span>}</>;
}

export default function MobilityMap(props: Props) {
  const allowed = useMapAccess();
  const [remember, setRemember] = useState(false);
  if (!mapHost) return <div className="mobility-map-container map-consent"><div>Map unavailable. Check the map host settings.</div></div>;
  if (allowed) return <LoadedMap {...props} />;
  return <div className="mobility-map-container map-consent"><div>
    <strong><MapIcon size={22} aria-hidden="true" />Neighborhood map</strong>
    <p>Loading shares your IP and the area in view with {mapHost}{mapHost === location.host ? '' : ' and this server'}.{import.meta.env.VITE_MAP_STYLE_URL && ' The style may load tiles and fonts from other hosts.'}</p>
    <label className="privacy-choice"><input type="checkbox" checked={remember} onChange={event => setRemember(event.target.checked)} />Remember on this device</label>
    <button className="primary-button" onClick={() => setMapAccess(true, remember)}>Load map</button>
  </div></div>;
}

function LoadedMap({ origin, places, rides, positions, unit, cards = [], interactive = false, centerPin = false, onOriginChange, theme = 'light', now = Date.now(), online = true, mode = 'live', timeFormat = '12h', catalogVersion = '', focusKey = 0, selections }: Props) {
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
  const installedRoutes = useRef<RouteCollection | undefined>(undefined);
  const [layers, setLayers] = useState({ bus: true, rail: true, metra: true, pace: true });
  const [selected, setSelected] = useState<string>();
  const selectedTrigger = useRef<HTMLButtonElement | null>(null);
  const detailClose = useRef<HTMLButtonElement>(null);
  const key = import.meta.env.VITE_PROTOMAPS_API_KEY as string | undefined;
  const customStyle = import.meta.env.VITE_MAP_STYLE_URL as string | undefined;
  const editing = Boolean(onOriginChange);
  const localMap = !key && !customStyle;
  const [outside, setOutside] = useState(false);
  const waitingForRoutes = localMap && !routes;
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
  const pinnedRoutes = useMemo(() => {
    const grouped: Record<keyof typeof layerNames, string[]> = { bus: [], rail: [], metra: [], pace: [] };
    for (const place of places) {
      const kind = place.provider_id === 'cta_bus' ? 'bus' : place.provider_id === 'cta_rail' ? 'rail' : place.provider_id === 'metra' ? 'metra' : undefined;
      if (kind) grouped[kind].push(...(pinnedLines.get(place.id) ?? []));
    }
    return grouped;
  }, [places, pinnedLines]);
  const visibleVehicles = rides ? [...rides.values()] : [];
  const fresh = online && positions && freshnessState(positions.freshness, now) === 'fresh';
  const reports = useMemo(() => {
    if (!fresh) return [];
    const routes = new Set([...pinnedLines.values()].flat());
    return positions.vehicles.filter(vehicle => routes.has(vehicle.route) && freshnessState(vehicle.freshness, now) === 'fresh')
      .sort((a, b) => distanceMeters(origin, a) - distanceMeters(origin, b));
  }, [fresh, positions, pinnedLines, origin, now]);
  const showEstimates = mode === 'live' && reports.some(vehicle => vehicle.estimate) && !reducedMotion();
  const transit: MapPosition[] = showEstimates ? reports.map(vehicle => positionAt(vehicle, now)) : reports;
  const transitById = new Map(transit.map(vehicle => ['vehicle:' + vehicle.id, vehicle]));
  const transitKey = JSON.stringify(transit.map(vehicle => [vehicle.id, vehicle.lat, vehicle.lon, vehicle.route]));
  const age = positions && reportAge(positions.freshness, now);
  const hasTransit = transit.length > 0;
  const transitFrame = useRef<Origin[]>([]);
  // Pin placement and vehicle polling must not reset a view the user is exploring.
  const cameraKey = editing ? focusKey : JSON.stringify([origin, places.map(place => [place.id, place.lat, place.lon])]);
  const vehiclePositionsKey = JSON.stringify(visibleVehicles.map(vehicle => [vehicle.id, vehicle.lat, vehicle.lon]));
  const closeDetail = () => { setSelected(undefined); selectedTrigger.current?.focus(); };
  useEffect(() => { if (selected) detailClose.current?.focus(); }, [selected]);

  useEffect(() => {
    if (editing && !localMap) return;
    let active = true;
    let pending = false;
    let lastRequest = 0;
    const controller = new AbortController();
    setRoutesError(false);
    const refresh = async () => {
      if (pending) return;
      pending = true;
      lastRequest = Date.now();
      try {
        const data = await loadRoutes(controller.signal);
        if (active) {
          setRoutes(previous => previous?.version === data.version && previous.imported_at === data.imported_at
            && previous.minzoom === data.minzoom && previous.maxzoom === data.maxzoom ? previous : data);
          setRoutesError(false);
        }
      } catch { if (active) setRoutesError(true); }
      finally { pending = false; }
    };
    const visible = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastRequest >= routesRefreshMs) void refresh();
    };
    void refresh();
    const timer = setInterval(() => { if (document.visibilityState === 'visible') void refresh(); }, routesRefreshMs);
    document.addEventListener('visibilitychange', visible);
    return () => { active = false; controller.abort(); clearInterval(timer); document.removeEventListener('visibilitychange', visible); };
  }, [attempt, editing, localMap]);

  useEffect(() => {
    let disposed = false;
    let resize: ResizeObserver | undefined;
    let frame = 0;
    if (waitingForRoutes) { setStatus(routesError ? 'unavailable' : 'loading'); return; }
    setStatus('loading');
    const watchdog = setTimeout(() => { if (!disposed) setStatus(current => current === 'ready' ? current : 'unavailable'); }, 15000);
    void Promise.all([import('maplibre-gl'), import('maplibre-gl/dist/maplibre-gl.css')]).then(([libre]) => {
      if (disposed || !container.current) return;
      try {
        libre.setWorkerUrl(mapWorkerUrl);
        const instance = new libre.Map({
          container: container.current,
          style: localMap
            ? { version: 8, sources: {}, layers: [{ id: 'background', type: 'background', paint: { 'background-color': theme === 'light' ? '#f5f6f2' : '#20252c' } }] }
            : customStyle || `https://api.protomaps.com/styles/v5/${theme}/en.json?key=${encodeURIComponent(key!)}`,
          center: [originRef.current.lon, originRef.current.lat], zoom: centerPin ? 13.2 : 14.4,
          minZoom: 9, maxZoom: 18, interactive, dragPan: centerPin ? { maxSpeed: 0 } : true,
          dragRotate: false, touchPitch: false, attributionControl: false, renderWorldCopies: false,
        });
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
        if (centerPin) {
          // Keep the pin fixed while panning. Resolve stops only once the
          // camera settles, including keyboard, touch and wheel gestures.
          instance.on('moveend', () => {
            const point = instance.getCenter();
            const lat = Number(point.lat.toFixed(6)), lon = Number(point.lng.toFixed(6));
            const previous = originRef.current;
            if (!validOrigin(lat, lon)) {
              instance.jumpTo({ center: [previous.lon, previous.lat] });
              setOutside(true);
              return;
            }
            setOutside(false);
            if (lat !== previous.lat || lon !== previous.lon) onChange.current?.({ lat, lon });
          });
        }
        if (editing) instance.on('click', ({ lngLat }) => {
          if (centerPin) instance.jumpTo({ center: lngLat });
          else if (validOrigin(lngLat.lat, lngLat.lng)) onChange.current?.({ lat: lngLat.lat, lon: lngLat.lng });
        });
        resize = new ResizeObserver(() => { instance.resize(); if (!editing && !exploring.current) fitRef.current(); }); resize.observe(container.current);
      } catch { if (!disposed) setStatus('unavailable'); }
    }).catch(() => { if (!disposed) setStatus('unavailable'); });
    return () => { disposed = true; clearTimeout(watchdog); cancelAnimationFrame(frame); resize?.disconnect(); map.current?.remove(); map.current = null; };
  }, [key, customStyle, theme, interactive, editing, centerPin, attempt, waitingForRoutes, waitingForRoutes && routesError]);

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
        reports.find(v => v.provider_id === provider && distanceMeters(origin, v) <= 1600) ?? []);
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
    if (!instance || !routes || !generation || (editing && !localMap) || !instance.getStyle()) return;
    let source = instance.getSource('transit-routes') as VectorTileSource | undefined;
    const previous = installedRoutes.current;
    if (source && previous && (previous.minzoom !== routes.minzoom || previous.maxzoom !== routes.maxzoom)) {
      for (const kind of routeKinds) for (const suffix of ['', '-selected', '-label']) {
        const id = `transit-${kind}${suffix}`;
        if (instance.getLayer(id)) instance.removeLayer(id);
      }
      instance.removeSource('transit-routes');
      source = undefined;
    }
    const tiles = [location.origin + '/api/v1/tiles/' + routes.version + '/{z}/{x}/{y}'];
    if (!source) instance.addSource('transit-routes', {
      type: 'vector', minzoom: routes.minzoom, maxzoom: routes.maxzoom, tiles,
    });
    else if (previous?.version !== routes.version) source.setTiles(tiles);
    installedRoutes.current = routes;
    // Every selected route is drawn above all contextual networks, including
    // networks belonging to another operator with the same route number.
    for (const selected of [false, true]) for (const kind of routeKinds) {
      const id = `transit-${kind}${selected ? '-selected' : ''}`;
      if (!instance.getLayer(id)) {
        instance.addLayer({
          id, type: 'line', source: 'transit-routes', 'source-layer': 'routes',
          layout: { 'line-join': 'round', 'line-cap': 'round' },
          paint: {
            'line-color': kind === 'bus' ? '#537fe6' : kind === 'pace' ? '#2a9d8f' : ['get', 'color'],
            // Grow with the baked track spacing around the Loop.
            'line-width': kind === 'bus' || kind === 'pace' ? 3
              : ['interpolate', ['linear'], ['zoom'], 12, selected ? 2.5 : 1.3, 14, selected ? 2.7 : 1.7, 15, 3, 16, 4, 18, 5],
            'line-opacity': selected ? .98 : (localMap ? localMapOpacity : contextOpacity)[kind],
            ...(kind === 'metra' ? { 'line-dasharray': [3, 1.5] } : {}),
          },
        });
      }
      instance.setFilter(id, selected
        ? ['all', ['==', ['get', 'kind'], kind], ['in', ['get', 'route'], ['literal', pinnedRoutes[kind]]]]
        : ['==', ['get', 'kind'], kind]);
      instance.setLayoutProperty(id, 'visibility', layers[kind] ? 'visible' : 'none');
    }
    if (localMap) for (const kind of routeKinds) {
      // On installations without a street map, use the server's route
      // tiles and label the paths so the pin can still be placed by map.
      const label = `transit-${kind}-label`;
      if (!instance.getLayer(label)) {
        instance.addLayer({
          id: label, type: 'symbol', source: 'transit-routes', 'source-layer': 'routes',
          filter: ['==', ['get', 'kind'], kind],
          layout: {
            'symbol-placement': 'line', 'symbol-spacing': 310, 'text-size': 13,
            'text-font': ['DM Sans'], 'text-padding': 8,
            'text-field': kind === 'bus' || kind === 'pace' ? ['concat', ['get', 'route'], ' · ', ['get', 'name']] : ['get', 'name'],
          },
          paint: {
            'text-color': theme === 'light' ? '#25344a' : '#f5f6f2',
            'text-halo-color': theme === 'light' ? '#f5f6f2' : '#20252c', 'text-halo-width': 2,
          },
        });
      }
      instance.setLayoutProperty(label, 'visibility', layers[kind] ? 'visible' : 'none');
    }
  }, [routes, generation, layers, pinnedRoutes, editing, localMap, theme]);

  const instance = map.current;
  const width = container.current?.clientWidth ?? 0;
  const height = container.current?.clientHeight ?? 0;
  const markers = useMemo(() => {
    if (!instance || editing) return [];
    const scale = Math.max(.8, Math.min(width / 670, height / 420, 2));
    const project = (id: string, point: Origin, size: number) => {
      const { x, y } = instance.project([point.lon, point.lat]);
      return { id, x, y, size: Math.round(size * scale) };
    };
    const stops = places.map(place => project(place.id, place, place.kind === 'bus_stop' ? 30 : 36));
    const street = visibleVehicles.map(ride => project(ride.id, ride, 32));
    const moving = transit.filter(v => layers[v.provider_id === 'cta_rail' ? 'rail' : 'bus']).map(v =>
      ({ ...project('vehicle:' + v.id, v, 36), provider: v.provider_id })
    ).filter(p => p.x >= 0 && p.x <= width && p.y >= 48 && p.y <= height - 79 &&
      (p.x < width - 56 || p.y < height - 198));
    const nearest = (['cta_rail', 'cta_bus'] as const).flatMap(provider => moving.find(p => p.provider === provider) ?? []);
    const limit = Math.min(16, Math.max(4, Math.floor(width * height / 31000)));
    const others = moving.filter(p => !nearest.includes(p)).slice(0, limit - nearest.length);
    const { x, y } = instance.project([origin.lon, origin.lat]);
    // Keep the board entrance and navigation buttons unobstructed. Put the
    // dock and undocked rides first so they stay closest to the reported pin.
    const stations = stops.filter((_, i) => places[i].kind !== 'bus_stop');
    const buses = stops.filter((_, i) => places[i].kind === 'bus_stop');
    return placeMapMarkers([...stations, ...street, ...buses, ...nearest, ...others], width, height, [
      { left: x - 12, top: y - 22, right: x + 12, bottom: y + 3 },
      { left: width - 54, top: height - 196, right: width, bottom: height },
    ]);
    // Observation times change every second. Only coordinates, layers and
    // camera changes affect placement.
  }, [instance, editing, places, origin, width, height, view, vehiclePositionsKey, transitKey, layers]);
  const hasEstimates = markers.some(marker => transitById.get(marker.id)?.estimated);
  const selectedPlace = places.find(place => place.id === selected);
  const selectedVehicle = selected && markers.some(marker => marker.id === selected) && transitById.get(selected);
  const selectedRide = selected && rides?.get(selected);
  const selectedPoint = selectedVehicle || selectedRide;
  const direction = selectedPoint && compass(origin, selectedPoint);
  const selectedName = selectedVehicle ? (selectedVehicle.provider_id === 'cta_bus' ? 'Bus ' + selectedVehicle.route : selectedVehicle.route + ' Line train')
    : selectedRide ? `Divvy ${selectedRide.type === 'scooter' ? 'scooter' : 'e-bike'}` : '';
  useEffect(() => {
    if (selected && !selectedPlace && !selectedPoint) setSelected(undefined);
  }, [selected, selectedPlace, selectedPoint]);
  const select = (button: HTMLButtonElement, id: string) => {
    selectedTrigger.current = button;
    setSelected(selected === id ? undefined : id);
  };
  const originPoint = instance?.project([origin.lon, origin.lat]);

  return <div className={`mobility-map-container map-${theme}`}>
    <div className="mobility-map-canvas" ref={container} role="region" aria-label={centerPin ? 'Drag the map or click to set your display location' : editing ? 'Interactive neighborhood map. Click to set your entrance; coordinate inputs are also available.' : 'Map of selected neighborhood mobility options'} />
    {status === 'ready' && <>
      {!editing && <div className="map-layer-controls" aria-label="Map route layers">{(Object.keys(layerNames) as (keyof typeof layers)[]).map(kind => <button key={kind} type="button" aria-pressed={layers[kind]} onClick={() => setLayers(value => ({ ...value, [kind]: !value[kind] }))}><i className={`layer-line layer-${kind}`} aria-hidden="true" />{layerNames[kind]}</button>)}</div>}
      {markers.map(({ id, left, top, size }) => {
        const ride = rides?.get(id);
        const vehicle = transitById.get(id);
        const style = { left, top, width: size, height: size };
        const actions = {
          'aria-expanded': selected === id,
          onClick: (event: React.MouseEvent<HTMLButtonElement>) => select(event.currentTarget, id),
        };
        if (ride) {
          const scooter = ride.type === 'scooter';
          const heading = compass(origin, ride)?.heading;
          const description = `Divvy ${scooter ? 'scooter' : 'e-bike'} · ${formatDistance(ride.distance_m, unit)}${heading ? ' ' + heading : ''}`;
          return <button type="button" key={id} className={`map-vehicle map-marker ${scooter ? 'is-scooter' : 'is-bike'}`}
            {...actions} style={style} aria-label={description} title={description}>
            <RideSymbol scooter={scooter} />
          </button>;
        }
        if (vehicle) {
          const rail = vehicle.provider_id === 'cta_rail';
          const source = mode === 'demo' ? 'Demo' : vehicle.estimated ? 'Estimated' : 'Live';
          const name = rail ? vehicle.route + ' Line train' : 'bus ' + vehicle.route;
          const report = vehicle.estimated ? ` · Last report ${reportAge(vehicle.freshness, now)}s ago` : '';
          const description = `${source} ${name} · ${formatDistance(distanceMeters(origin, vehicle), unit)}${report}`;
          return <button type="button" key={id} className={`map-marker map-transit ${rail ? 'is-train' : 'is-bus'}${vehicle.estimated ? ' is-estimated' : ''}`}
            {...actions} style={{ ...style, ...contrastStyle(routeColor(vehicle.route, '#3159af')) }}
            aria-label={description} title={description}>
            <TransitSymbol rail={rail} />
          </button>;
        }
        const place = places.find(p => p.id === id)!;
        const card = mergedCards.get(id);
        const lines = pinnedLines.get(id) ?? [];
        const rail = place.kind === 'rail_station';
        const route = lines.length === 1 ? lines[0] : '';
        const markerStyle = card && lineStyle(card, route, route ? place.color : '#25334a');
        const title = [place.name, place.direction, lines.join(' / ')].filter(Boolean).join(' · ');
        return <button type="button" key={id} className={`map-stop-label map-marker stop-${place.kind}`}
          {...actions} style={{ ...markerStyle, ...style }} data-place-id={id}
          aria-label={`${place.name}${place.direction ? ', ' + place.direction : ''}. Show stop details`} title={title}>
          <StopSymbol kind={place.kind} />
          {rail && lines.length > 1 && <span aria-hidden="true" className="station-lines">
            {lines.map(line => <i key={line} style={{ background: routeColor(line) }} />)}
          </span>}
        </button>;
      })}
      {!editing && <div className="map-key"><MapPin aria-hidden="true" size={17} /> Board location <b>↑ N</b></div>}
      {outside && <span role="status" className="map-boundary">Choose a location in the Chicago area.</span>}
      {originPoint && <span className="map-origin" style={centerPin ? { left: '50%', top: '50%' } : { left: originPoint.x, top: originPoint.y }} role="img" aria-label="Board location" title="Board location"><MapPin aria-hidden="true" size={26} /></span>}
      <div className="map-navigation" aria-label="Map navigation"><button aria-label="Zoom in" onClick={() => { exploring.current = true; instance?.zoomIn({ duration: reducedMotion() ? 0 : 150 }); }}><Plus size={18} /></button><button aria-label="Zoom out" onClick={() => { exploring.current = true; instance?.zoomOut({ duration: reducedMotion() ? 0 : 150 }); }}><Minus size={18} /></button>{!centerPin && <button aria-label={editing ? 'Center on pin' : 'Fit all stops'} onClick={() => { exploring.current = false; fit(true); }}><LocateFixed size={18} /></button>}</div>
      {selectedPoint && <section className="map-selected-detail" aria-label={selectedName + ' details'}
        onKeyDown={event => { if (event.key === 'Escape') closeDetail(); }}>
        <header><strong>{selectedName}</strong><button ref={detailClose} aria-label="Close vehicle details" onClick={closeDetail}><X size={18} /></button></header>
        <span>{formatDistance(distanceMeters(origin, selectedPoint), unit)}{direction && ` ${direction.heading}`} from board
          {selectedVehicle && !selectedVehicle.estimated && selectedVehicle.bearing != null && ` · Heading ${compassHeading(selectedVehicle.bearing)}`}
        </span>
        <small>{mode === 'demo' ? 'Demo data'
          : selectedVehicle && selectedVehicle.estimated ? `Estimated position · Last CTA report ${reportAge(selectedPoint.freshness, now)}s ago`
          : `Position reported ${reportAge(selectedPoint.freshness, now)}s ago`}</small>
      </section>}
      {selectedPlace && <section className="map-selected-detail" aria-label={`${selectedPlace.name} details`} onKeyDown={event => { if (event.key === 'Escape') closeDetail(); }}><header><OperatorLabel provider={selectedPlace.provider_id} /><strong>{selectedPlace.name}{selectedPlace.direction && ` · ${selectedPlace.direction}`} · {formatDistance(distanceMeters(origin, selectedPlace), unit)}</strong><button ref={detailClose} aria-label="Close stop details" onClick={closeDetail}><X size={18} /></button></header>{mergedCards.has(selectedPlace.id) ? <MapCardInfo card={mergedCards.get(selectedPlace.id)!} now={now} online={online} timeFormat={timeFormat} /> : <span>{selectedPlace.routes.join(' · ')}</span>}{mode === 'demo' && <small>Demo data</small>}</section>}
      {!editing && fresh && (layers.bus || layers.rail) && <div className="position-key">
        {hasEstimates ? <><i className="estimate-key" aria-hidden="true" /> Estimated · CTA feed {age}s ago</> : <>
          {layers.bus && <TransitSymbol rail={false} />}{layers.rail && <TransitSymbol rail />}
          {mode === 'demo' ? 'Demo vehicles' : `CTA positions · ${age}s ago`}
        </>}
      </div>}
      {!editing && <div className="map-bottom-note">{routesError ? <><span>{routes ? 'Route update unavailable · saved paths' : 'Route lines unavailable'}</span><button onClick={() => setAttempt(v => v + 1)}>Retry</button></> : <span>Route paths{routes ? ` · ${new Date(routes.imported_at).toLocaleDateString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric' })}` : ' loading…'} · may exclude detours</span>}</div>}
    </>}
    {status !== 'ready' && <div className="map-state" role="status"><LocateFixed size={30} /><strong>{status === 'loading' ? 'Loading map…' : 'Map unavailable'}</strong><p>{status === 'loading' ? 'Loading the neighborhood map.' : editing ? 'Use your location or enter coordinates to place your pin.' : 'Stops and arrivals are still available on the board.'}</p>{status === 'unavailable' && <button type="button" className="map-retry" onClick={() => setAttempt(value => value + 1)}>Retry map</button>}</div>}
    <div className="map-attribution">{!customStyle && key && <><a href="https://protomaps.com" target="_blank" rel="noreferrer">Protomaps</a><span>· ©</span><a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">OpenStreetMap</a><span>·</span><a href="/data-notices.html#map-credits" target="_blank" rel="noreferrer">Map credits</a><span>· </span></>}<span>{localMap ? 'CTA ·' : 'CTA'}</span><span className="metra-map-notice">{metraDisclaimer}{routes && ` Routes updated ${routes.imported_at.slice(0, 10)}.`}{places.some(place => place.provider_id === 'metra') && ` Stations: ${mode === 'demo' ? 'sample data' : stationDataDate(catalogVersion)}.`}</span></div>
  </div>;
}
