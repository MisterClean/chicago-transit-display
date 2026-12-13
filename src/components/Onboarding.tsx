import { useState } from 'react';
import { ArrowRight, Bike, Bus, MapPin, TrainFront, TramFront } from 'lucide-react';
import { sharedMobility } from '../lib/features';
import { selectionsForPlaces } from '../lib/location';
import type { useBoard } from '../lib/useBoard';
import { useLocationDraft } from '../lib/useLocationDraft';
import { CoordinateFields, LocateButton } from './LocationSettings';
import MobilityMap from './MobilityMap';
import './Onboarding.css';

type Props = Pick<ReturnType<typeof useBoard>, 'config' | 'catalog' | 'providers' | 'mode' | 'setMode' | 'createBoard' | 'online' | 'refresh' | 'error' | 'loading'>;

export default function Onboarding({ config, catalog, providers, mode, setMode, createBoard, online, refresh, error, loading }: Props) {
  const draft = useLocationDraft(config, catalog);
  const [notice, setNotice] = useState('');
  const { nearby, suggestions, suggestedName, origin, valid } = draft;
  // A temporarily unavailable provider may recover. Only omit Divvy when
  // this build or the server has explicitly left it disconnected.
  const divvy = sharedMobility && !providers.some(provider => provider.id === 'divvy'
    && (provider.connection_state === 'disabled' || provider.connection_state === 'pending'));
  const stops = suggestions.filter(place => divvy || place.kind !== 'shared_station');
  const services = [
    { name: 'CTA bus', icon: Bus, available: stops.some(place => place.kind === 'bus_stop') },
    { name: '‘L’ train', icon: TramFront, available: stops.some(place => place.kind === 'rail_station') },
    { name: 'Metra', icon: TrainFront, available: stops.some(place => place.kind === 'metra_station') },
    { name: 'Divvy', icon: Bike, available: divvy },
  ].filter(item => item.available);
  const offline = mode === 'live' && !online;
  const failed = offline || nearby.failed || (!catalog.version && Boolean(error) && !loading);
  const checking = !catalog.version || nearby.loading;
  const ready = valid && !failed && !checking && stops.length > 0;

  function confirm() {
    if (!ready) return;
    createBoard({
      ...config, origin, label: suggestedName,
      selections: selectionsForPlaces(stops),
      vehicle_rules: divvy ? config.vehicle_rules : [],
    });
    requestAnimationFrame(() => document.getElementById('mobility-board')?.focus());
  }

  return <main className="onboarding">
    <header className="welcome">
      <div className="welcome-brand"><img src="/favicon.svg" alt="" width="36" height="36" />Chicago transit display</div>
      <h1>Where’s your display?</h1>
      <p>Drag the map or click to move the pin. We’ll show {divvy ? 'departures and rides' : 'departures'} nearby.</p>
    </header>

    <div className="welcome-map">
      <MobilityMap origin={origin} places={[]} interactive centerPin catalogVersion={catalog.version}
        mode={mode} focusKey={draft.focusKey} theme={config.preferences.theme}
        onOriginChange={point => { setNotice(''); draft.setOrigin(point); }} />
      <LocateButton draft={draft} config={config} announce={setNotice} />
    </div>

    <section className="welcome-selection" aria-label="Display location">
      <div className="welcome-pin" aria-live="polite" aria-atomic="true">
        <MapPin aria-hidden="true" size={24} />
        <div>
          <h2>{ready ? suggestedName : 'Chicago, IL'}</h2>
          <span>{valid ? `${origin.lat.toFixed(5)}, ${origin.lon.toFixed(5)}` : 'Check the coordinates below'}</span>
        </div>
      </div>
      <CoordinateFields draft={draft} />
      {notice && <p role="status">{notice}</p>}
      <div className="welcome-nearby" role="status">
        {!valid ? null : failed ? <>
          <p>{offline ? 'You’re offline.' : 'Couldn’t load nearby stops.'} {online && <button className="text-button" onClick={nearby.failed ? nearby.retry : refresh}>Try again</button>}</p>
          <button className="text-button" onClick={() => { draft.discard(); setMode('demo'); }}>Try the River North demo</button>
        </> : checking ? <p>Finding nearby stops…</p> : !stops.length ?
          <p>{mode === 'demo' ? 'Sample stops are in River North.' : 'No stops near this pin.'} Move the pin closer to a stop or station.</p> :
          <ul aria-label="Included feeds">{services.map(({ name, icon: Icon }) =>
            <li key={name}><Icon aria-hidden="true" size={18} />{name}</li>)}</ul>}
        {mode === 'demo' && <p>Demo data · <button className="text-button" onClick={() => setMode('live')}>Use live data</button></p>}
      </div>
      <button className="create-display" disabled={!ready} onClick={confirm}>Create display <ArrowRight size={20} /></button>
      <p className="welcome-note">You can change your pin and feeds in Customize.</p>
    </section>
  </main>;
}
