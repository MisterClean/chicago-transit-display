import ImportReview from './ImportReview';
import { setMapAccess, useMapAccess } from '../lib/mapAccess';
import { sharedMobility } from '../lib/features';
import { useEffect, useMemo, useRef, useState, type CSSProperties, type Dispatch, type SetStateAction } from 'react';
import {
  ArrowDown, ArrowRight, ArrowUp, Bike, Bus, Check, Copy, Download, Link2,
  Expand, FileUp, MapPin, Monitor, Plus, Search, ShieldCheck,
  SlidersHorizontal, TrainFront, TramFront, Trash2, TriangleAlert, X, Zap,
} from 'lucide-react';
import LocationSettings from './LocationSettings';
import { useNearby } from '../lib/useNearby';
import { useLocationDraft } from '../lib/useLocationDraft';
import { metraDisclaimer, stationDataDate } from '../lib/data-notices';
import { exportConfig, importConfig, displayLink, pinnedDisplayLink, MAX_CONFIG_BYTES, MODE_KEY, STORAGE_KEY } from '../lib/config';
import { distanceMeters, formatDistance } from '../lib/format';
import { defaultDesign, designIds, designs } from '../lib/designs';
import { displayViews } from '../lib/types';
import type { BoardConfig, Catalog, Place, PlaceKind, Provider } from '../lib/types';

type Tab = 'location' | 'connections' | 'display' | 'share';
type Props = {
  geocoding: boolean;
  saveWarning?: string;
  config: BoardConfig;
  setConfig: Dispatch<SetStateAction<BoardConfig>>;
  catalog: Catalog;
  providers: Provider[];
  mode: 'demo' | 'live';
  setMode: (mode: 'demo' | 'live') => void;
  onClose: () => void;
  onDisplay: () => void;
};
const categories: { id: PlaceKind | 'all'; label: string; icon: typeof Bus; radius: number }[] = [
  { id: 'all', label: 'All', icon: SlidersHorizontal, radius: 2000 },
  { id: 'bus_stop', label: 'Bus', icon: Bus, radius: 800 },
  { id: 'rail_station', label: 'CTA train', icon: TramFront, radius: 1600 },
  { id: 'metra_station', label: 'Metra', icon: TrainFront, radius: 5000 },
  { id: 'shared_station', label: 'Divvy', icon: Bike, radius: 800 },
];
const uid = () => crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

export default function SetupPanel({ saveWarning, geocoding, config, setConfig, catalog, providers, mode, setMode, onClose, onDisplay }: Props) {
  const [tab, setTab] = useState<Tab>('connections');
  const [feedback, setFeedback] = useState('');
  const [feedbackError, setFeedbackError] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const location = useLocationDraft(config, catalog, tab === 'location');
  const applyRef = useRef<HTMLButtonElement>(null);
  const doneRef = useRef<HTMLButtonElement>(null);
  function requestClose(action = onClose) {
    if (location.dirty) {
      setTab('location');
      announce('Apply or discard your location changes before leaving.', true);
      requestAnimationFrame(() => applyRef.current?.focus());
      return;
    }
    action();
  }
  const closeAction = useRef(requestClose); closeAction.current = requestClose;
  function applyLocation() {
    if (!location.canApply) return;
    setConfig(current => location.apply(current));
    location.discard();
    announce(location.replaceStops ? 'Location applied. Nearby stops and stations are on your board.' : 'Location applied.');
    requestAnimationFrame(() => doneRef.current?.focus());
  }
  function discardLocation() {
    location.discard();
    announce('Location changes discarded. Your saved board is unchanged.');
    requestAnimationFrame(() => doneRef.current?.focus());
  }

  function announce(message: string, isError = false) { setFeedback(message); setFeedbackError(isError); }
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    const oldOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const handler = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); closeAction.current(); }
      if (event.key !== 'Tab') return;
      const focusable = panelRef.current?.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, a[href], [tabindex="0"]');
      const elements = Array.from(focusable ?? []).filter(element => element.getClientRects().length > 0);
      if (!elements.length) return;
      const first = elements[0]; const last = elements[elements.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', handler);
    return () => { document.body.style.overflow = oldOverflow; document.removeEventListener('keydown', handler); previous?.focus(); };
    // The dialog owns a single focus lifecycle; countdown renders must not steal focus.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const tabs: { id: Tab; label: string; icon: typeof MapPin }[] = [
    { id: 'location', label: 'Location', icon: MapPin },
    { id: 'connections', label: 'Connections', icon: Plus },
    { id: 'display', label: 'Display', icon: Monitor },
    { id: 'share', label: 'Share', icon: Link2 },
  ];

  return <div className="setup-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) requestClose(); }}>
    <div ref={panelRef} className="setup-panel" role="dialog" aria-modal="true" aria-labelledby="setup-title">
      <header className="setup-header"><div><span className="dialog-eyebrow">Settings</span><h2 id="setup-title">Customize display</h2><p>Copy the URL to share stops and display settings without your pin. <a href="/privacy.html" target="_blank" rel="noreferrer">Privacy</a></p></div><button ref={closeRef} className="icon-button close-setup" aria-label="Close customization" onClick={() => requestClose()}><X size={22} /></button></header>
      <div className="setup-tabs" role="tablist" aria-label="Board settings">{tabs.map((item, index) => <button role="tab" key={item.id} id={`tab-${item.id}`} aria-controls={`panel-${item.id}`} aria-selected={tab === item.id} tabIndex={tab === item.id ? 0 : -1} className={tab === item.id ? 'active' : ''} onClick={() => { setFeedback(''); setTab(item.id); }} onKeyDown={event => {
        if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const nextIndex = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
        setFeedback(''); setTab(tabs[nextIndex].id); document.getElementById(`tab-${tabs[nextIndex].id}`)?.focus();
      }}><item.icon size={16} />{item.label}</button>)}</div>
      <div className="setup-body" role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`}>
        {tab === 'location' && <LocationSettings geocoding={geocoding} mode={mode} config={config} catalog={catalog} providers={providers} draft={location} announce={announce} />}
        {tab === 'connections' && <ConnectionsSettings config={config} setConfig={setConfig} catalog={catalog} providers={providers} mode={mode} announce={announce} />}
        {tab === 'display' && <DisplaySettings config={config} setConfig={setConfig} mode={mode} setMode={setMode} />}
        {tab === 'share' && <ShareSettings config={config} setConfig={setConfig} mode={mode} announce={announce} />}
      </div>
      {feedback && <div className={`setup-feedback${feedbackError ? ' is-error' : ''}`} role="status">{feedbackError ? <TriangleAlert size={17} /> : <Check size={17} />}<span>{feedback}</span></div>}
      <footer className={`setup-footer${location.dirty ? ' has-location-draft' : ''}`}>
        {saveWarning ? <span role="alert"><TriangleAlert size={15} />{saveWarning}</span> :
        <span role="status">{location.dirty ? <MapPin size={15} /> : <ShieldCheck size={15} />}{location.dirty ? 'Location changes not applied' : tab === 'location' ? 'Location saved on this device' : 'Saved automatically on this device'}</span>}
        <div>{location.dirty ? <button className="secondary-button" onClick={discardLocation}>Discard changes</button> : <>{tab !== 'location' && <button className="secondary-button setup-display" onClick={() => requestClose(onDisplay)}><Expand size={16} />Display mode</button>}<button ref={doneRef} className={tab === 'location' ? 'secondary-button' : 'primary-button'} onClick={() => requestClose()}>Done <Check size={17} /></button></>}
          {(tab === 'location' || location.dirty) && <button ref={applyRef} className="primary-button" disabled={!location.canApply} onClick={applyLocation}><Check size={16} />Apply location</button>}
        </div>
      </footer>
    </div>
  </div>;
}

type SettingsProps = Pick<Props, 'config' | 'setConfig'>;
type Announce = (message: string, isError?: boolean) => void;


function ConnectionsSettings({ config, setConfig, catalog, providers, mode, announce }: SettingsProps & { catalog: Catalog; providers: Provider[]; mode: 'demo' | 'live'; announce: Announce }) {
  const [category, setCategory] = useState<PlaceKind | 'all'>('all');
  const [radius, setRadius] = useState(2000);
  const [search, setSearch] = useState('');
  const [connectionView, setConnectionView] = useState<'discover' | 'pinned'>('pinned');
  const total = config.selections.length + config.vehicle_rules.length;
  const limitReached = total >= 12;
  const nearby = useNearby(catalog, connectionView === 'discover');
  const [offset, setOffset] = useState(0);
  const matches = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return nearby.places
      .filter(place => (category === 'all' || place.kind === category)
        && (!needle || [place.name, ...place.routes, place.direction].join(' ').toLowerCase().includes(needle)))
      .map(place => ({ ...place, distance: config.no_pin ? 0 : distanceMeters(config.origin, place) }))
      .filter(place => place.distance <= radius)
      .sort((a, b) => config.no_pin ? a.name.localeCompare(b.name) : a.distance - b.distance);
  }, [nearby.places, config.origin, config.no_pin, category, radius, search]);
  const totalFound = matches.length;
  const start = offset >= totalFound ? 0 : offset;
  const places = matches.slice(start, start + 100);
  function togglePlace(place: Place) {
    const pinned = config.selections.some(selection => selection.place_id === place.id);
    if (!pinned && limitReached) { announce('This board supports up to 12 cards. Unpin a connection to make room.', true); return; }
    setConfig(current => ({ ...current, selections: pinned ? current.selections.filter(selection => selection.place_id !== place.id) : [...current.selections, { id: uid(), place_id: place.id, limit: 3 }] }));
    announce(pinned ? `${place.name} unpinned.` : `${place.name} added to your board.`);
  }
  function moveSelection(index: number, direction: -1 | 1) {
    setConfig(current => { const selections = [...current.selections]; const target = index + direction; if (target < 0 || target >= selections.length) return current; [selections[index], selections[target]] = [selections[target], selections[index]]; return { ...current, selections }; });
  }
  function addRule(type: 'electric' | 'scooter') {
    if (limitReached || config.vehicle_rules.length >= 3) { announce('Remove a card or vehicle search before adding another.', true); return; }
    setConfig(current => ({ ...current, vehicle_rules: [...current.vehicle_rules, { id: uid(), provider_id: 'divvy', type, radius_m: 800, limit: 3 }] }));
    announce(`Nearby ${type === 'electric' ? 'e-bike' : 'scooter'} search added. Availability depends on the connected feed.`);
  }

  const vehicleSettings = sharedMobility && !config.no_pin && <section className="vehicle-rules-section"><div className="settings-section-title"><span><Zap size={19} /><h3>Divvy bikes & scooters</h3></span><span className="small-tag">DYNAMIC SEARCH</span></div><p className="field-hint">Live searches send this pin to the board server on every subscription and refresh. Remove all searches to stop. Rides update automatically, closest first. Distances are straight-line estimates.</p>
      <div className="vehicle-rules">{config.vehicle_rules.map((rule, index) => <div className="vehicle-rule" key={rule.id}><div className="vehicle-rule-heading"><span className="place-icon"><Zap size={20} /></span><div><strong>Nearby {rule.type === 'electric' ? 'e-bikes' : 'scooters'}</strong><small>Divvy · closest available first</small></div><button className="icon-button" aria-label={`Remove nearby ${rule.type === 'electric' ? 'e-bikes' : 'scooters'} search`} onClick={() => setConfig(current => ({ ...current, vehicle_rules: current.vehicle_rules.filter(item => item.id !== rule.id) }))}><Trash2 size={16} /></button></div><div className="rule-fields"><label>Search radius<select aria-label={`Search radius for vehicle rule ${index + 1}`} value={rule.radius_m} onChange={event => setConfig(current => ({ ...current, vehicle_rules: current.vehicle_rules.map(item => item.id === rule.id ? { ...item, radius_m: Number(event.target.value) } : item) }))}>{[200, 400, 800, 1200, 1600, 2000].map(value => <option key={value} value={value}>{formatDistance(value, config.preferences.distance_unit)}</option>)}</select></label><label>Show up to<select aria-label={`Vehicle limit for rule ${index + 1}`} value={rule.limit} onChange={event => setConfig(current => ({ ...current, vehicle_rules: current.vehicle_rules.map(item => item.id === rule.id ? { ...item, limit: Number(event.target.value) } : item) }))}>{[1, 2, 3, 4, 5].map(value => <option key={value} value={value}>{value} {value === 1 ? 'vehicle' : 'vehicles'}</option>)}</select></label></div></div>)}</div>
      <div className="add-rule-buttons"><button className="secondary-button" disabled={limitReached || config.vehicle_rules.length >= 3} onClick={() => addRule('electric')}><Plus size={15} />E-bike search</button><button className="secondary-button" disabled={limitReached || config.vehicle_rules.length >= 3} onClick={() => addRule('scooter')}><Plus size={15} />Scooter search</button></div><p className="field-hint">Scooters appear only when positively identified in an enabled Divvy feed. Lime and other restricted feeds are not connected.</p>
    </section>;

  return <div className="settings-stack">
    <div className="settings-intro connections-intro"><div><h3>Mobility options</h3><p>{sharedMobility ? 'Choose stops, Divvy stations, e-bikes and scooters.' : 'Select the stops and stations to display.'}</p></div><span className="capacity-pill">{total}<span>/ 12 cards</span></span></div>
    <div className="segmented-control connections-switch"><button className={connectionView === 'discover' ? 'active' : ''} onClick={() => setConnectionView('discover')}>{config.no_pin ? 'Find stops' : 'Find nearby'}</button><button className={connectionView === 'pinned' ? 'active' : ''} onClick={() => setConnectionView('pinned')}>Pinned & order <span>{total}</span></button></div>
    {connectionView === 'discover' ? <>
      <div className="category-filters" role="group" aria-label="Connection category">{categories.filter(item => sharedMobility || item.id !== 'shared_station').map(item => <button key={item.id} aria-pressed={category === item.id} className={category === item.id ? 'active' : ''} onClick={() => { setOffset(0); setCategory(item.id); setRadius(item.radius); }}><item.icon size={16} />{item.label}</button>)}</div>
      {category === 'shared_station' && vehicleSettings}
      <div className="discovery-search"><div className="search-field"><Search size={17} /><input aria-label="Search stops and stations" placeholder="Search a stop, station, or route" value={search} onChange={event => { setOffset(0); setSearch(event.target.value); }} /></div>{!config.no_pin && <label className="radius-field">Within<select aria-label="Discovery radius" value={radius} onChange={event => { setOffset(0); setRadius(Number(event.target.value)); }}>{[800, 1600, 2000, 5000, 10000].map(value => <option key={value} value={value}>{formatDistance(value, config.preferences.distance_unit)}</option>)}<option value={80000}>Chicago region</option></select></label>}</div>
      <div className="results-heading"><span>{totalFound} {totalFound === 1 ? 'place' : 'places'} found</span><span>{config.no_pin ? 'By name' : 'Nearest first · approximate distance'}</span></div>
      <div className="place-results">{nearby.loading ? <p role="status">Finding nearby stops…</p> : nearby.failed ? <p role="alert">Nearby search unavailable. <button onClick={nearby.retry}>Retry</button></p> : places.length ? places.map(place => {
        const selected = config.selections.some(selection => selection.place_id === place.id);
        const Icon = categories.find(item => item.id === place.kind)?.icon ?? MapPin;
        const provider = providers.find(item => item.id === place.provider_id);
        return <div className={`place-result${selected ? ' is-selected' : ''}`} key={place.id}><span className={`place-icon kind-${place.kind}`}><Icon size={22} /></span><div className="place-copy"><strong>{place.name}</strong><span>{place.direction || categories.find(item => item.id === place.kind)?.label}{place.routes.length > 0 && <span className="place-routes"> · {place.routes.slice(0, 5).join(', ')}</span>}</span>{mode === 'live' && provider && provider.connection_state !== 'enabled' && <small className="provider-pending">{provider.connection_state === 'pending' ? 'Integration pending' : 'Provider not connected'}</small>}</div><span className="place-distance">{!config.no_pin && formatDistance(place.distance, config.preferences.distance_unit)}</span><button className={`pin-button${selected ? ' pinned' : ''}`} aria-label={`${selected ? 'Unpin' : 'Pin'} ${place.name}${place.direction ? ` ${place.direction}` : ''}`} aria-pressed={selected} disabled={!selected && limitReached} onClick={() => togglePlace(place)}>{selected ? <Check size={17} /> : <Plus size={17} />}</button></div>;
      }) : <div className="no-results"><Search size={27} /><strong>No stops in this search.</strong><p>Try another name or category.</p>{!config.no_pin && <button className="secondary-button" onClick={() => setRadius(Math.min(80000, radius * 2))}>Expand the search</button>}</div>}</div>
      {!nearby.loading && !nearby.failed && (start > 0 || totalFound > 100) && <div className="segmented-control">
        <button disabled={!start} onClick={() => setOffset(Math.max(0, start - 100))}>Previous</button>
        <span>{start + 1}–{start + places.length}</span>
        <button disabled={start + 100 >= totalFound} onClick={() => setOffset(start + 100)}>Next</button>
      </div>}
      <p className="catalog-note">{nearby.note || 'Stop choices come from the connected catalog.'} {metraDisclaimer} {mode === 'demo' ? 'This is a sample catalog for the demo board.' : `Station data updated ${stationDataDate(catalog.version)}.`}</p>
    </> : <div className="pinned-list">{!config.selections.length && !config.vehicle_rules.length && <div className="no-results"><MapPin size={26} /><strong>No stops selected</strong><p>Choose a nearby stop to add it to the display.</p></div>}{config.selections.map((selection, index) => {
      const place = catalog.places.find(item => item.id === selection.place_id);
      return <div className="pinned-item" key={selection.id}><div className="pinned-topline"><span className="pinned-number">{String(index + 1).padStart(2, '0')}</span><div><strong>{place?.name ?? 'Stop no longer in catalog'}</strong><small>{place?.direction || place?.kind.replaceAll('_', ' ') || selection.place_id}</small></div><div className="reorder-buttons"><button className="icon-button" aria-label={`Move ${place?.name ?? 'stop'} up`} disabled={index === 0} onClick={() => moveSelection(index, -1)}><ArrowUp size={16} /></button><button className="icon-button" aria-label={`Move ${place?.name ?? 'stop'} down`} disabled={index === config.selections.length - 1} onClick={() => moveSelection(index, 1)}><ArrowDown size={16} /></button><button className="icon-button remove-button" aria-label={`Remove ${place?.name ?? 'stop'}`} onClick={() => setConfig(current => ({ ...current, selections: current.selections.filter(item => item.id !== selection.id) }))}><Trash2 size={15} /></button></div></div>
        {place?.kind !== 'shared_station' && <div className="selection-filters"><label>Route<select aria-label={`Route for ${place?.name ?? 'stop'}`} value={selection.route ?? ''} onChange={event => setConfig(current => ({ ...current, selections: current.selections.map(item => item.id === selection.id ? { ...item, route: event.target.value || undefined } : item) }))}><option value="">All routes</option>{place?.routes.map(route => <option key={route} value={route}>{route}</option>)}</select></label><label>Destination<input aria-label={`Destination for ${place?.name ?? 'stop'}`} defaultValue={selection.destination ?? ''} placeholder="All destinations" maxLength={100}
          onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }}
          onBlur={event => {
            const destination = event.currentTarget.value.trim() || undefined;
            if (selection.destination !== destination) setConfig(current => ({ ...current, selections: current.selections.map(item => item.id === selection.id ? { ...item, destination } : item) }));
          }} /></label><label>Per direction<select aria-label={`Arrival limit for ${place?.name ?? 'stop'}`} value={selection.limit} onChange={event => setConfig(current => ({ ...current, selections: current.selections.map(item => item.id === selection.id ? { ...item, limit: Number(event.target.value) } : item) }))}>{[1, 2, 3, 4, 5].map(value => <option key={value}>{value}</option>)}</select></label></div>}
      </div>;
    })}{config.selections.length > 0 && <p className="field-hint">Arrival limits apply per route and destination. Select a stop on the map for its next two times. Leaving a destination field applies its exact text as a live filter. Avoid personal details.{sharedMobility && ' Shared vehicle searches follow your pinned stops.'}</p>}</div>}

    {connectionView === 'pinned' && vehicleSettings}

    <section className="provider-section"><h3>Provider connections</h3><div className="provider-list">{providers.map(provider => <div key={provider.id}><span><strong>{provider.name}</strong>{provider.message && <small>{provider.message}</small>}{provider.schedule && <small>Schedule: {provider.schedule.coverage_start} through {provider.schedule.coverage_end} · imported {provider.schedule.imported_at.slice(0, 10)}</small>}</span><span className={`provider-state ${mode === 'demo' ? 'demo' : provider.connection_state}`}><i className="status-dot" />{mode === 'demo' ? 'Demo data' : provider.connection_state === 'enabled' ? provider.active_source === 'schedule' ? 'Scheduled' : 'Enabled' : provider.connection_state === 'pending' ? 'Pending' : 'Not connected'}</span></div>)}</div><p className="field-hint">Provider credentials are configured on the server by the board operator. No rider account is needed.</p></section>
  </div>;
}

function DisplaySettings({ config, setConfig, mode, setMode }: SettingsProps & Pick<Props, 'mode' | 'setMode'>) {
  const mapAllowed = useMapAccess();
  function preference<K extends keyof BoardConfig['preferences']>(key: K, value: BoardConfig['preferences'][K]) { setConfig(current => ({ ...current, preferences: { ...current.preferences, [key]: value } })); }
  return <div className="settings-stack">
    <div className="settings-intro"><h3>Display preferences</h3><p>Adjust theme, text size, and screen layout.</p></div>
    <label className="stacked-label">Display label<input id="display-label" value={config.label} maxLength={80} onChange={event => setConfig(current => ({ ...current, label: event.target.value }))} placeholder="Your neighborhood" /><span className="field-hint">A local label, like “River North” or “The lobby”. Omitted from display links.</span></label>
    <div className="setting-row"><div><strong>Board data</strong><span>Choose sample data or real schedules and connected providers.</span></div><div className="segmented-control"><button className={mode === 'demo' ? 'active' : ''} aria-pressed={mode === 'demo'} onClick={() => setMode('demo')}>Demo</button><button className={mode === 'live' ? 'active' : ''} aria-pressed={mode === 'live'} onClick={() => setMode('live')}>Live</button></div></div>
    {designs[config.preferences.design ?? defaultDesign].views && <div className="setting-row"><div><strong>View</strong><span>Choose how to compare departures.</span></div><div className="segmented-control">{displayViews.map(view => {
      const selected = (config.preferences.view ?? 'board') === view;
      return <button key={view} className={selected ? 'active' : ''} aria-pressed={selected} onClick={() => preference('view', view)}>{view[0].toUpperCase() + view.slice(1)}</button>;
    })}</div></div>}
    <div className="design-setting" role="group" aria-labelledby="design-title"><strong id="design-title">Theme</strong>
      <div className="design-choices">{designIds.map(id => {
        const { name, summary } = designs[id];
        return <button key={id} className="design-choice" aria-label={name} aria-describedby={`design-${id}`}
          aria-pressed={(config.preferences.design ?? defaultDesign) === id} onClick={() => preference('design', id)}>
          <span className={`design-preview preview-${id}`} aria-hidden="true">
            {[['#62361b', '#fff', 'Kimball', 3], ['#00a1de', '#000', 'O’Hare', 5], ['#c60c30', '#fff', 'Howard', 8]].map(([line, ink, place, time]) =>
              <span key={line} style={{ '--line': line, '--ink': ink } as CSSProperties}><i /><b>{place}</b><em>{time}</em></span>)}
          </span>
          <strong>{name}</strong><small id={`design-${id}`}>{summary}</small>
        </button>;
      })}</div>
    </div>
    <div className="setting-row"><div><strong>Appearance</strong><span>Make it comfortable for your space.</span></div><div className="segmented-control"><button className={config.preferences.theme === 'dark' ? 'active' : ''} aria-pressed={config.preferences.theme === 'dark'} onClick={() => preference('theme', 'dark')}>Dark</button><button className={config.preferences.theme === 'light' ? 'active' : ''} aria-pressed={config.preferences.theme === 'light'} onClick={() => preference('theme', 'light')}>Light</button></div></div>
    <div className="setting-row"><div><strong>Distance units</strong><span>Feet and miles or meters and kilometers.</span></div>
      <div className="segmented-control">{(['imperial', 'metric'] as const).map(unit => {
        const selected = (config.preferences.distance_unit ?? 'imperial') === unit;
        return <button key={unit} className={selected ? 'active' : ''} aria-pressed={selected} onClick={() => preference('distance_unit', unit)}>{unit === 'imperial' ? 'Imperial' : 'Metric'}</button>;
      })}</div>
    </div>
    <div className="setting-row"><div><strong>Clock format</strong><span>Always Chicago local time.</span></div><div className="segmented-control"><button className={config.preferences.time_format === '12h' ? 'active' : ''} aria-pressed={config.preferences.time_format === '12h'} onClick={() => preference('time_format', '12h')}>12 hour</button><button className={config.preferences.time_format === '24h' ? 'active' : ''} aria-pressed={config.preferences.time_format === '24h'} onClick={() => preference('time_format', '24h')}>24 hour</button></div></div>
    <div className="setting-row"><div><strong>Text size</strong><span>Give arrivals a little more room.</span></div><label className="scale-control"><span className="sr-only">Text size</span><input type="range" min="0.9" max="1.3" step="0.1" value={config.preferences.text_scale} onChange={event => preference('text_scale', Number(event.target.value))} /><output>{Math.round(config.preferences.text_scale * 100)}%</output></label></div>
    <div className="setting-row"><div><strong>Neighborhood map</strong><span>{config.no_pin ? 'Choose a pin in Location first.' : 'Show stops and routes alongside departures.'}</span></div><button disabled={config.no_pin} role="switch"  aria-checked={config.preferences.show_map} aria-label="Show neighborhood map" className={`switch${config.preferences.show_map ? ' on' : ''}`} onClick={() => preference('show_map', !config.preferences.show_map)}><span /></button></div>
    {mapAllowed && <button className="secondary-button" onClick={() => setMapAccess(false)}>Stop map requests and forget permission</button>}
    <div className="setting-row"><div><strong>Service notices</strong><span>Show alerts when a feed supplies them.</span></div><button role="switch" aria-checked={config.preferences.show_alerts} aria-label="Show service notices" className={`switch${config.preferences.show_alerts ? ' on' : ''}`} onClick={() => preference('show_alerts', !config.preferences.show_alerts)}><span /></button></div>
    <div className="orientation-setting"><label htmlFor="orientation">Screen orientation</label><select id="orientation" value={config.preferences.orientation} onChange={event => preference('orientation', event.target.value as BoardConfig['preferences']['orientation'])}><option value="auto">Automatic · follow the screen</option><option value="landscape">Landscape</option><option value="portrait">Portrait</option></select><div className={`orientation-preview ${config.preferences.orientation}`} aria-hidden="true"><span className="preview-screen"><span /><span /><span /><span /></span><div><strong>{config.preferences.orientation === 'auto' ? 'Fits right in.' : config.preferences.orientation === 'portrait' ? 'A taller point of view.' : 'A little room to spread out.'}</strong><small>Extra departures appear on additional pages. Display mode rotates pages every 25 seconds unless reduced motion is on.</small></div></div></div>
    <div className="notice-box"><Monitor size={19} /><span>Display mode opens fullscreen and requests a screen wake lock. For an unattended screen, also configure your device’s kiosk and power settings.</span></div>
  </div>;
}

function ShareSettings({ config, setConfig, mode, announce }: SettingsProps & Pick<Props, 'mode'> & { announce: Announce }) {
  const [includePin, setIncludePin] = useState(false);
  const [pending, setPending] = useState<BoardConfig>();
  const [importText, setImportText] = useState('');
  const [manualLink, setManualLink] = useState('');
  const [resetArmed, setResetArmed] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  async function copyLink() {
    let url: string;
    try { url = includePin ? pinnedDisplayLink(config, mode) : displayLink(config, mode); }
    catch { announce('Couldn’t create a link. Check your settings and try again.', true); return; }
    try {
      await navigator.clipboard.writeText(url);
      setManualLink('');
      announce(includePin ? 'Link copied with your precise pin.' : 'Display link copied.');
    } catch {
      setManualLink(url);
      announce('The clipboard is unavailable. Select and copy the display link.', true);
    }
  }
  function applyImport(text: string) {
    try { setPending(importConfig(text)); }
    catch (error) { announce(error instanceof Error ? error.message : 'That settings file could not be read.', true); }
  }
  function clearBoard() {
    try {
      localStorage.removeItem(STORAGE_KEY);
      localStorage.removeItem(MODE_KEY);
      setMapAccess(false);
      window.location.replace('/');
    } catch { announce('Could not clear settings. Clear site data in your browser.', true); }
  }
  if (pending) return <ImportReview embedded currentLabel={config.label} board={pending} mode={mode} finish={next => {
    setPending(undefined);
    if (next) {
      setConfig(next); setImportText(''); setManualLink(''); setIncludePin(false);
      announce('Settings imported.');
    }
  }} />;
  return <div className="settings-stack">
    <section className="share-settings">
      <h3>Share this display</h3>
      <p>The address bar updates as you edit. Anyone with the link can see your stops, routes, display settings and data mode. Stops can reveal your area.</p>
      <p>Your label, typed destinations, pin and nearby ride searches stay out of the address bar.</p>
      {!config.no_pin && <label className="privacy-choice">
        <input type="checkbox" checked={includePin} onChange={event => { announce(''); setManualLink(''); setIncludePin(event.target.checked); }} />
        Include my precise pin and nearby ride settings in this copy
      </label>}
      <button className="secondary-button" onClick={() => void copyLink()}><Copy size={16} />{includePin ? 'Copy link with pin' : 'Copy display link'}</button>
      {manualLink && <label className="stacked-label">Display link<textarea readOnly value={manualLink} rows={3} onFocus={event => event.target.select()} /></label>}
    </section>
    <details className="board-backup">
      <summary>Back up or restore settings</summary>
      <p>JSON backups include your label, filters and any pin. Restoring a backup replaces this board after review.</p>
      <div className="backup-actions">
        <button className="secondary-button" onClick={() => {
          try { exportConfig(config); announce('Settings exported. Keep your backup somewhere safe.'); }
          catch { announce('Settings could not be exported in this browser.', true); }
        }}><Download size={16} />Export settings</button>
        <input type="file" ref={fileInput} hidden accept=".json,application/json" aria-label="Import settings file" onChange={async event => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (!file) return;
          if (file.size > MAX_CONFIG_BYTES) { announce('Settings files must be 16 KiB or smaller.', true); return; }
          try { applyImport(await file.text()); }
          catch { announce('Couldn’t read that file. Choose another backup.', true); }
        }} />
        <button className="secondary-button" onClick={() => fileInput.current?.click()}><FileUp size={16} />Choose settings file</button>
      </div>
      <label className="stacked-label">Or paste settings JSON<textarea aria-label="Settings JSON" value={importText} onChange={event => setImportText(event.target.value)} rows={4} maxLength={MAX_CONFIG_BYTES} /></label>
      <button className="secondary-button" disabled={!importText.trim()} onClick={() => applyImport(importText)}>Import settings <ArrowRight size={16} /></button>
    </details>
    <div className="reset-section"><div><strong>Start a fresh board</strong><p>Erase the saved board, mode and map permission in this browser.</p></div>{resetArmed ? <div className="reset-actions"><button className="text-button" onClick={() => setResetArmed(false)}>Cancel</button><button className="danger-button" onClick={clearBoard}>Confirm reset</button></div> : <button className="text-button danger-text" onClick={() => setResetArmed(true)}>Reset this device</button>}</div>
  </div>;
}
