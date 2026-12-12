import { ArrowUp, Bike, CircleParking, Scooter } from 'lucide-react';
import { compass, distanceMeters, formatDistance } from '../lib/geo';
import { availableVehicles, cardState } from '../lib/presentation';
import type { Ride } from '../lib/divvy';
import type { BoardCard, BoardConfig, Origin } from '../lib/types';
import './Divvy.css';

type Props = {
  config: BoardConfig; now: number; online: boolean; card: BoardCard;
  rides: Map<string, Ride>;
};

function Bearing({ from, to }: { from: Origin; to: Origin }) {
  const direction = compass(from, to);
  return direction && <span className="bearing"><ArrowUp aria-hidden="true" style={{ transform: `rotate(${direction.degrees}deg)` }} />{direction.heading}</span>;
}

function availabilityMessage({ card, config, now, online }: Props, count: number) {
  const state = cardState(card, now, online);
  if (state === 'unavailable') {
    if (card.state === 'removed') return 'Station removed';
    if (card.state === 'not_connected') return 'Provider not connected';
    if (card.state === 'loading') return 'Updating…';
    if (card.freshness && Date.parse(card.freshness.expires_at) <= now) return 'Waiting for fresh data';
    return 'Feed unavailable';
  }
  if (card.kind === 'shared_station') {
    if (!card.availability) return 'No station counts';
    return card.availability.rental_state === 'unavailable' ? 'Rentals closed' : '';
  }
  if (!online) return 'Availability hidden while offline';
  if (state === 'stale' || (card.vehicles.length && !count)) return 'Waiting for fresh availability';
  if (count) return '';
  const rule = config.vehicle_rules.find(item => item.id === card.id);
  return rule ? 'None reported within ' + formatDistance(rule.radius_m, config.preferences.distance_unit) : 'None reported nearby';
}

export default function Divvy(props: Props) {
  const { config, card, now, online, rides } = props;
  const { origin, preferences: { distance_unit: unit } } = config;
  const state = cardState(card, now, online);
  const station = card.kind === 'shared_station';
  const rule = config.vehicle_rules.find(item => item.id === card.id);
  const scooter = rule?.type === 'scooter';
  const Icon = station ? CircleParking : scooter ? Scooter : Bike;
  const kind = station ? 'station' : scooter ? 'scooter' : 'electric';
  const vehicles = availableVehicles(card, now, online).flatMap(item => rides.get(item.id) ?? []);
  const landmark = vehicles[0]?.location_label;
  const counts = card.availability;
  const status = availabilityMessage(props, vehicles.length);
  return <article className={`mobility-card divvy-card divvy-${kind}`} aria-label={`${card.title}, ${station ? 'divvy station' : scooter ? 'nearby scooters' : 'nearby e-bikes'}`}>
    <div className="divvy-heading"><Icon aria-hidden="true" strokeWidth={2.25} />
      {station ? <span>Divvy station</span> : <h3>{scooter ? 'Scooters' : 'E-bikes'}<span className="ride-source">Undocked Divvy</span></h3>}
    </div>
    {station && <div className="dock-info">
      <h3>{card.title}</h3>
      {card.place && <div className="dock-distance">{formatDistance(distanceMeters(origin, card.place), unit)} <Bearing from={origin} to={card.place} /></div>}
    </div>}
    {status ? <p className="divvy-status">{status}</p> : station && counts ? <>
      <div className="availability-counts">
        <span><strong>{counts.classic ?? '—'}</strong> pedal</span>
        <span><strong>{counts.electric ?? '—'}</strong> e-bikes</span>
        {counts.scooters != null && <span><strong>{counts.scooters}</strong> scooters</span>}
        {counts.docks != null && <span className="open-docks"><b>{counts.docks}</b> docks free</span>}
      </div>
      {counts.rental_state !== 'available' && <small>Rental status unknown</small>}
      {state === 'stale' && <small>{online ? 'Stale counts' : 'Offline · last known counts'}</small>}
    </> : <div className="rides">
      {vehicles.map(ride => <div className="vehicle-row" key={ride.id} title={ride.location_label}>
        <span className="ride-code">{ride.code}</span>
        <span className="ride-distance">{formatDistance(ride.distance_m, unit)}</span>
        <Bearing from={origin} to={ride} />
        {ride.location_label && <span className="ride-street">{ride.location_label}</span>}
      </div>)}
    </div>}
    {!station && !status && landmark && <span className="ride-caption"><b>{vehicles[0].code}</b> · {landmark}</span>}
  </article>;
}
