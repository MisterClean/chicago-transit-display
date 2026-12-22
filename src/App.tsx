import { sharedMobility } from './lib/features';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { ArrowRight, Check, RefreshCw, TriangleAlert, WifiOff } from 'lucide-react';
import DepartureBoard from './components/DepartureBoard';
import { chicagoDataDisclaimer, metraDisclaimer, stationDataDate } from './lib/data-notices';
import { nearbyRides } from './lib/divvy';
import Divvy from './components/Divvy';
import RideSign from './components/RideSign';
import MobilityMap from './components/MobilityMap';
import ImportReview from './components/ImportReview';
import Onboarding from './components/Onboarding';
import SetupPanel from './components/SetupPanel';
import { applyDesign, defaultDesign, designs } from './lib/designs';
import { useBoard } from './lib/useBoard';
import StationHeader from './components/StationHeader';
import DisplayControls from './components/DisplayControls';
import './styles.css';
import './components/Frame.css';
import './designs/rollsign.css';
import './designs/concourse.css';

function useViewport() {
  const [viewport, setViewport] = useState(() => ({ width: window.innerWidth, height: window.innerHeight }));
  useEffect(() => {
    const update = () => setViewport({ width: window.innerWidth, height: window.innerHeight });
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);
  return viewport;
}

export default function App() {
  const data = useBoard();
  const { needsLocation, config: { preferences } } = data;
  useLayoutEffect(() => {
    applyDesign(preferences);
    document.title = needsLocation ? 'Set up your Chicago transit display' : 'Chicago transit display';
  }, [needsLocation, preferences.design, preferences.theme]);

  if (data.pending) return <main className="import-page">
    <ImportReview key={window.location.hash} currentLabel={needsLocation ? undefined : data.config.label} {...data.pending} finish={data.reviewLink} />
  </main>;
  if (needsLocation) return <Onboarding {...data} />;
  return <Display data={data} />;
}

function Display({ data }: { data: ReturnType<typeof useBoard> }) {
  const { config, setConfig, board, catalog, providers, loading, error, online, refresh, mode, setMode } = data;
  const [wallNow, setWallNow] = useState(Date.now);
  const anchor = useMemo(() => ({ server: board ? Date.parse(board.server_time) : Date.now(), wall: Date.now(), tick: performance.now() }), [board?.server_time]);
  const now = anchor.server + Math.max(0, wallNow - anchor.wall, performance.now() - anchor.tick);
  const [setupOpen, setSetupOpen] = useState(false);
  const [kiosk, setKiosk] = useState(false);
  const [notice, setNotice] = useState('');
  const [infoOpen, setInfoOpen] = useState(false);
  const modalTrigger = useRef<HTMLElement | null>(null);
  const openSetup = () => { modalTrigger.current = document.activeElement as HTMLElement; setSetupOpen(true); };
  const closeSetup = useCallback(() => { setSetupOpen(false); requestAnimationFrame(() => modalTrigger.current?.focus()); }, []);
  const closeAbout = useCallback(() => { setInfoOpen(false); requestAnimationFrame(() => modalTrigger.current?.focus()); }, []);
  const viewport = useViewport();
  const wakeLock = useRef<{ release: () => Promise<void> } | null>(null);
  const portrait = config.preferences.orientation === 'portrait' || (config.preferences.orientation === 'auto' && viewport.height > viewport.width);
  const cards = board?.cards ?? [];
  const metra = cards.find(card => card.provider_id === 'metra');
  const places = useMemo(() => [...new Map(cards.flatMap(card => card.place ? [[card.place.id, card.place] as const] : [])).values()], [cards]);
  const rides = nearbyRides(cards, now, online, catalog.places);
  // Keep the first dock and the two closest-vehicle lists in view as transit
  // pages change. Additional pinned stations remain in the regular rotation.
  const transit = cards.some(card => card.provider_id !== 'divvy');
  const dock = cards.find(card => card.kind === 'shared_station');
  const nearby = transit ? [...(dock ? [dock] : []), ...cards.filter(card => card.kind === 'vehicles').slice(0, 2)] : [];
  const signs = !designs[config.preferences.design ?? defaultDesign].views;
  const shelf = nearby.length > 0 && !signs && <section className="divvy-shelf" aria-label="Nearby Divvy bikes and scooters">
    <div className="divvy-group">{nearby.map(card => <Divvy key={card.id} {...{ card, rides, config, now, online }} />)}</div>
  </section>;
  useEffect(() => {
    const tick = () => setWallNow(Date.now());
    const timer = window.setInterval(tick, 1000);
    document.addEventListener('visibilitychange', tick);
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', tick); };
  }, []);
  useEffect(() => { if (!notice) return; const timer = window.setTimeout(() => setNotice(''), 6000); return () => window.clearTimeout(timer); }, [notice]);
  useEffect(() => {
    if (!kiosk) return;
    let active = true;
    const acquire = async () => {
      if (document.visibilityState !== 'visible') return;
      const nav = navigator as Navigator & { wakeLock?: { request: (type: 'screen') => Promise<{ release: () => Promise<void> }> } };
      try { const lock = await nav.wakeLock?.request('screen'); if (lock && active) wakeLock.current = lock; else if (lock) await lock.release(); } catch { /* Browser power policy may decline a wake lock. */ }
    };
    void acquire();
    const fullscreenChanged = () => { if (!document.fullscreenElement) setKiosk(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setKiosk(false); };
    document.addEventListener('visibilitychange', acquire);
    document.addEventListener('fullscreenchange', fullscreenChanged);
    document.addEventListener('keydown', escape);
    return () => {
      active = false;
      void wakeLock.current?.release(); wakeLock.current = null;
      document.removeEventListener('visibilitychange', acquire);
      document.removeEventListener('fullscreenchange', fullscreenChanged);
      document.removeEventListener('keydown', escape);
    };
  }, [kiosk]);

  async function toggleKiosk() {
    if (kiosk) { setKiosk(false); if (document.fullscreenElement) await document.exitFullscreen().catch(() => undefined); return; }
    setSetupOpen(false); setKiosk(true);
    try { if (document.documentElement.requestFullscreen) await document.documentElement.requestFullscreen(); else setNotice('Display mode is on. Your browser does not support fullscreen.'); }
    catch { setNotice('Display mode is on. Use your browser’s fullscreen control to fill the screen.'); }
  }

  return <div className={`app-shell${kiosk ? ' kiosk-mode' : ''}${portrait ? ' portrait-layout' : ''}${!config.preferences.show_map ? ' map-hidden' : ''}`} style={{ '--text-scale': config.preferences.text_scale } as CSSProperties}>
    <a inert={setupOpen || infoOpen} className="skip-link" href="#mobility-board" onClick={event => {
      event.preventDefault();
      document.getElementById('mobility-board')?.focus();
    }}>Skip to mobility board</a>
    <main inert={setupOpen || infoOpen} id="mobility-board" tabIndex={-1} className="main-content">
      <StationHeader config={config} now={now} />
      {(data.saveWarning || data.linkWarning) && <div className="connection-banner" role="status">
        <TriangleAlert size={17} /><span>{data.saveWarning || data.linkWarning}</span>
        {data.linkWarning && !data.saveWarning && <button className="text-button" onClick={data.dismissLinkWarning}>Dismiss</button>}
      </div>}
      {(!online || error) && <div className="connection-banner" role="status"><WifiOff size={17} /><span>{!online ? 'You’re offline. Saved settings are safe; old availability will expire automatically.' : error}</span><button className="text-button" onClick={refresh} disabled={!online}>Try again <RefreshCw size={14} /></button></div>}

      <div className="dashboard-layout">
        <DepartureBoard rides={rides} cards={cards.filter(card => !nearby.includes(card))} config={config} now={now} online={online} mode={mode} kiosk={kiosk}
          loading={loading} error={error} paused={setupOpen || infoOpen} onConfigure={openSetup} />

        {config.preferences.show_map && <aside className="map-section" aria-label="Map of selected stops and vehicles">
          <div className="neighborhood-map">
            <MobilityMap catalogVersion={catalog.version} origin={config.origin} places={places} positions={board?.transit_positions} rides={rides} unit={config.preferences.distance_unit}
              cards={cards} now={now} online={online} mode={mode} timeFormat={config.preferences.time_format}
              theme={config.preferences.theme} interactive selections={config.selections} />
          </div>
          {shelf}
        </aside>}
      </div>
      {!config.preferences.show_map && shelf}
      {signs && nearby.length > 0 && <section className="sign-band" aria-label="Nearby Divvy bikes and scooters">
        {nearby.map(card => <RideSign key={card.id} {...{ card, rides, config, now, online }} />)}
      </section>}
    </main>

    <footer inert={setupOpen || infoOpen}>
      <DisplayControls {...data} now={now} kiosk={kiosk} onDisplay={() => void toggleKiosk()} onSetup={openSetup}
        onAbout={() => { modalTrigger.current = document.activeElement as HTMLElement; setInfoOpen(true); }} />
      <div className="source-line">
        <a href="/privacy.html" target="_blank" rel="noreferrer">Privacy</a>
        {mode === 'demo' ? <span className="demo-note"><strong>DEMO DATA</strong> · <span>Sample arrivals & availability · not for trip planning</span></span>
          : <span>Independent display · Not made or endorsed by CTA.</span>}
        {metra && <span>{metraDisclaimer} Stations updated {mode === 'demo' ? 'with sample data' : stationDataDate(catalog.version)}{metra.schedule && ` · Schedule imported ${metra.schedule.imported_at.slice(0, 10)}`}.</span>}
      </div>
    </footer>

    {setupOpen && <SetupPanel saveWarning={data.saveWarning} geocoding={data.geocoding} config={config} setConfig={setConfig} catalog={catalog} providers={providers} mode={mode} setMode={setMode} onClose={closeSetup} onDisplay={() => void toggleKiosk()} />}
    {infoOpen && <AboutDialog catalogVersion={catalog.version} onClose={closeAbout} attributions={board?.attributions ?? []} mode={mode} />}
    {notice && <div className="toast" role="status"><Check size={18} />{notice}</div>}
  </div>;
}

function AboutDialog({ onClose, attributions, mode, catalogVersion }: { catalogVersion: string; onClose: () => void; attributions: string[]; mode: 'demo' | 'live' }) {
  const dialogRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialogRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
      if (event.key !== 'Tab') return;
      const controls = dialogRef.current?.querySelectorAll<HTMLElement>('a[href], button');
      if (!controls?.length) return;
      const first = controls[0], last = controls[controls.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('keydown', onKey); previous?.focus(); };
  }, [onClose]);
  return <div className="dialog-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <section ref={dialogRef} tabIndex={-1} className="about-dialog" role="dialog" aria-modal="true" aria-labelledby="about-title">
      <span className="dialog-eyebrow">Data sources</span><h2 id="about-title">Chicago transit display</h2>
      <p>An open-source neighborhood mobility board for Chicago. No account required. This browser saves your full board. Copy the link in your address bar to share your stops and display settings. This app is not made or endorsed by CTA.</p>
      {mode === 'demo' && <div className="notice-box"><TriangleAlert size={18} /><span>You’re viewing a demonstration. All arrivals and vehicle availability on this board are sample data.</span></div>}
      <h3>Data & mapping</h3>
      <p>Data provided by Chicago Transit Authority. CTA stop locations and route paths are included. Live arrivals and bus and train positions use CTA GTFS Realtime. The map hides positions after 90 seconds. Published GTFS schedules are used when realtime is not configured. Times and availability are estimates. Check the operator before travel.</p>
      <p>{metraDisclaimer} {mode === 'demo' ? 'Demo stations and departures are illustrative.' : `Station data updated ${stationDataDate(catalogVersion)}.`} Metra route paths show their separate update date on the map. Metra departures use published schedules when installed; realtime is not connected.</p>
      {attributions.length > 0 && <p>{attributions.join(' · ')}</p>}
      {sharedMobility && <p>Divvy availability comes from its public GBFS feed when connected. This app is not affiliated with or endorsed by Divvy, Lyft, or the City of Chicago. Provider data and map tiles retain their own licenses.</p>}
      <p className="source-links">
        <a href="https://www.transitchicago.com/developers/terms/" target="_blank" rel="noreferrer">CTA data terms</a>
        <a href="https://www.transitchicago.com/developers/branding/" target="_blank" rel="noreferrer">CTA branding guidelines</a>
        <a href="https://www.transitchicago.com/alerts/" target="_blank" rel="noreferrer">CTA service alerts</a>
        <a href="https://metra.com/sites/default/files/assets/developers/gtfs_license_agreement.pdf" target="_blank" rel="noreferrer">Metra static data license</a>
        {sharedMobility && <a href="https://divvybikes.com/data-license-agreement" target="_blank" rel="noreferrer">Divvy published data license</a>}
        <a href="https://protomaps.com/api#usage-policy" target="_blank" rel="noreferrer">Protomaps API policy</a>
        <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">OpenStreetMap contributors · ODbL</a>
      </p>
      <h3>Chicago data notice</h3><p>{chicagoDataDisclaimer}</p>
      <p className="source-links"><a href="https://www.chicago.gov/city/en/narr/foia/data_disclaimer.html" target="_blank" rel="noreferrer">City of Chicago data terms</a><a href="/data-notices.html" target="_blank" rel="noreferrer">Data notices</a></p>
      <h3>Your location & privacy</h3>
      <p>The address bar updates automatically. Stops and routes can reveal your area. Your label, typed destinations, pin and ride searches stay out of the address bar. You can copy a separate link with your pin under Customize → Share. Backups include your label and pin. <a href="/privacy.html" target="_blank" rel="noreferrer">Privacy and data choices</a></p>
      <p>GPS is requested only when you choose “Use my location.” Nearby vehicle searches send your chosen coordinates to this app’s server. Map requests send the viewed area and your IP address to the map provider. Address search sends the text you submit through this app’s server to Geocodio, when configured. The app does not keep address or vehicle location histories.</p>
      <p className="source-links"><a href="https://www.geocod.io/terms-of-use" target="_blank" rel="noreferrer">Geocodio terms</a><a href="https://www.geocod.io/data-sources" target="_blank" rel="noreferrer">Geocodio data sources</a><a href="https://www.geocod.io/gdpr" target="_blank" rel="noreferrer">Geocodio privacy</a><a href="https://protomaps.com/legal" target="_blank" rel="noreferrer">Protomaps terms</a></p>
      <button className="primary-button" onClick={onClose}>Back to the board <ArrowRight size={17} /></button>
    </section>
  </div>;
}
