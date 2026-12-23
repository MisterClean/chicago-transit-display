import type { CSSProperties } from 'react';
import { Bike, Scooter } from 'lucide-react';
import type { Ride } from '../lib/divvy';
import { compass } from '../lib/geo';
import { gridMinutes } from '../lib/leave';
import { availableVehicles, cardState } from '../lib/presentation';
import type { BoardCard, BoardConfig } from '../lib/types';
import { availabilityMessage } from './Divvy';
import { observationAge } from './DockInventory';

type Props = { card: BoardCard; config: BoardConfig; now: number; online: boolean; rides: Map<string, Ride> };
type Face = { figure?: string; unit?: string; word?: string; name: string; place?: string; /** Each line is a list, broken only between items. */ notes: string[][]; quiet?: boolean };

const count = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`;

function dockFace({ card, config, now, online }: Props): Face {
  const walk = !config.no_pin && card.place ? `${gridMinutes(config.origin, card.place)} min walk` : undefined;
  const face = { name: card.title, place: walk, notes: [] };
  const counts = card.availability;
  if (!counts || card.state === 'removed' || card.state === 'not_connected') {
    return { ...face, quiet: true, word: card.state === 'removed' ? 'Station removed' : card.state === 'not_connected' ? 'Not connected'
      : card.state === 'loading' ? 'Updating…' : 'No counts' };
  }
  const { classic, electric, scooters, docks, rental_state } = counts;
  const age = observationAge(card, now);
  const historical = !age || cardState(card, now, online) !== 'fresh';
  // An unknown count is never treated as zero, so name the kind we do know.
  const known = classic !== null && electric !== null ? classic + electric : electric ?? classic;
  const unit = classic === null && electric !== null ? 'e-bike' : electric === null && classic !== null ? 'pedal bike' : 'bike';
  const closed = rental_state === 'unavailable';
  const caution = historical ? (age ? age.replace(/ ago$/, ' old') : 'age unknown') : rental_state === 'unknown' ? 'status unknown' : '';
  return {
    ...face, place: [walk, caution].filter(Boolean).join(' · '), quiet: historical || closed || !known,
    ...(closed ? { word: 'Rentals closed' } : { figure: known === null ? '—' : String(known), unit: known === 1 ? unit : unit + 's' }),
    notes: [
      [...(classic !== null && electric !== null ? [`${electric} electric`, `${classic} pedal`] : []), ...(scooters ? [count(scooters, 'scooter')] : [])],
      docks !== null && card.place?.direction !== 'Virtual station' ? [`${count(docks, 'dock')} free`] : [],
    ].filter(line => line.length),
  };
}

function rideFace(props: Props, scooter: boolean): Face {
  const { card, config, now, online, rides } = props;
  const found = availableVehicles(card, now, online).flatMap(item => rides.get(item.id) ?? [])
    .map(ride => ({ ride, walk: gridMinutes(config.origin, ride), heading: compass(config.origin, ride)?.heading ?? '' }))
    .sort((a, b) => a.walk - b.walk);
  const kind = scooter ? 'Scooter' : 'E-bike';
  const [nearest, ...others] = found;
  if (!nearest) {
    const message = availabilityMessage(props, 0);
    const none = message.startsWith('None');
    return { word: none ? 'None' : message, name: `${kind}s`, place: none ? message.replace(/^None reported /, '') : undefined, notes: [], quiet: true };
  }
  return {
    figure: String(nearest.walk), unit: 'min walk', name: nearest.ride.location_label ?? `Nearest ${kind.toLowerCase()}`, place: `${nearest.heading} of here`,
    notes: others.length ? [others.map(({ walk, heading }, i) => `${i ? '' : 'also '}${walk} min ${heading}`)] : [],
  };
}

/** Bikes don't depart, so these signs never turn yellow. A dock shows how many
 *  bikes are ready. A loose e-bike or scooter shows how far it is on foot. */
export default function RideSign(props: Props) {
  const { card, config } = props;
  const station = card.kind === 'shared_station';
  const scooter = config.vehicle_rules.find(item => item.id === card.id)?.type === 'scooter';
  const { figure, unit, word, name, place, notes, quiet } = station ? dockFace(props) : rideFace(props, scooter);
  const Icon = scooter ? Scooter : Bike;
  // These match the pins on the map.
  const [line, ink] = station ? ['#00675f', '#fff'] : scooter ? ['#ffac68', '#331803'] : ['#53dcc6', '#0b2327'];
  return <article className={`sign sign-ride${quiet ? ' is-quiet' : ''}`} style={{ '--line': line, '--ink': ink } as CSSProperties}
    aria-label={`${card.title}, ${station ? 'divvy station' : scooter ? 'nearby scooters' : 'nearby e-bikes'}`}>
    <div className="ride">
      <div className="ride-line"><span className="line-badge"><Icon aria-hidden="true" strokeWidth={2.2} /><span>{station ? 'Divvy dock' : scooter ? 'Scooter' : 'E-bike'}</span></span></div>
      <div className="ride-name">
        <h3 title={name} style={{ '--chars': name.length || 1 } as CSSProperties}>{name}</h3>
        {place && <p className="sign-place">{place}</p>}
      </div>
      {figure ? <p className="sign-figure"><strong key={figure}>{figure}</strong><span>{unit}</span></p> : <p className="sign-word">{word}</p>}
      <div className="sign-notes">{notes.map(line => <span key={line[0]}>{line.map((item, i) => <span key={item}>{item}{i < line.length - 1 && <i>, </i>}</span>)}</span>)}</div>
    </div>
  </article>;
}
