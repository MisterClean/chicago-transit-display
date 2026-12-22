import { ArrowRight, ArrowUpRight, Clock3, MapPin, TriangleAlert } from 'lucide-react';
import type { CSSProperties } from 'react';
import { directionLabel, stopName } from '../lib/location';
import { distanceMeters, formatDistance } from '../lib/format';
import type { Stop } from '../lib/display';
import type { BoardConfig } from '../lib/types';
import LineBadge, { categories, lineStyle } from './LineBadge';
import Times from './Departures';
import Timeline, { type timelineScale } from './Timeline';

type Props = {
  stop: Stop; fullWidth: boolean; config: BoardConfig; now: number; online: boolean;
  onConfigure: () => void; axis?: ReturnType<typeof timelineScale>;
};

export function ServiceMessage({ stop, now, onConfigure }: Pick<Props, 'stop' | 'now' | 'onConfigure'>) {
  const { card, state } = stop;
  const expired = card.freshness && Date.parse(card.freshness.expires_at) <= now;
  if (state === 'unavailable') {
    const message = expired ? 'Waiting for fresh data' : card.state === 'not_connected' ? 'Provider not connected'
      : card.state === 'removed' ? 'Choose a replacement' : card.state === 'loading' ? 'Updating…'
      : card.schedule ? 'Schedule unavailable' : 'Feed unavailable';
    return <div className="service-message"><strong>{message}</strong>
      {card.message && !expired && <small>{card.message}</small>}
      {['removed', 'not_connected'].includes(card.state) && <button className="text-button" onClick={onConfigure} aria-label={`Configure ${card.title}`}><ArrowUpRight /></button>}
    </div>;
  }
  return <div className="service-message" title={card.message}><strong>{card.schedule ? 'No scheduled departures' : 'No live predictions'}</strong>
    <small>{card.message || 'Check the operator’s schedule for other service.'}</small>
  </div>;
}

export default function StopDisplay(props: Props) {
  const { stop, config, now } = props;
  const { card, selection, groups, scheduled, state, alert, missing } = stop;
  const { view = 'board', time_format } = config.preferences;
  const panels = view === 'panels';
  const multipleLines = new Set(groups.map(group => group.route)).size > 1 || missing.length > 0;
  const noEstimate = missing.length > 0 && <span className="no-estimate">{missing.map(route =>
    <span key={route} style={lineStyle(card, route)}>{route}</span>)} No estimate</span>;
  const category = categories[card.kind];
  const name = card.place ? stopName(card.place) : card.title;
  const direction = directionLabel(card.place?.direction);
  const label = direction ? `${name} · ${direction}` : name;
  const operator = card.provider_id === 'metra' ? 'Metra' : card.provider_id === 'divvy' ? 'Divvy' : 'CTA';
  const singleLine = card.place?.routes.length === 1 ? card.place.routes[0] : undefined;
  const route = multipleLines ? operator : groups[0]?.route ?? selection?.route ?? singleLine ?? operator;
  const distance = !config.no_pin && card.place && formatDistance(distanceMeters(config.origin, card.place), config.preferences.distance_unit);
  const title = (heading: boolean) => <div className="stop-copy">
    {heading ? <h3 title={card.title}>{label}</h3> : <span className="repeat-name">{label}</span>}
    {panels && noEstimate}
    <div className="stop-detail">
      {distance && <span className="distance" title="Approximate straight-line distance"><MapPin />{distance}</span>}
      {state === 'stale' && (panels || !groups.length) && <span className="stale">Stale data</span>}
    </div>
  </div>;
  const scheduleLabel = <span className="card-footer"><Clock3 />SCHEDULED{card.schedule && <span className="sr-only">Realtime not connected</span>}</span>;
  const transit = groups.length > 0;
  const empty = !transit && state !== 'unavailable' && !scheduled;
  return <article className={`mobility-card kind-${card.kind}${props.fullWidth ? ' full-panel' : ''}${empty ? ' no-predictions' : ''}${!transit ? ' service-card' : ''}`}
    style={{ ...lineStyle(card, route, multipleLines ? '#363d48' : groups[0]?.color ?? card.place?.color), flexGrow: Math.max(1, groups.length, stop.vehicles.length * .65) }}
    aria-label={`${card.title}, ${category.toLowerCase()}${direction ? ', ' + card.place?.direction : ''}`}>
    {(panels || !transit) && <div className="stop-heading">
      <LineBadge card={card} route={route} />{title(true)}
    </div>}
    {transit ? <div className="arrival-list">{groups.map((group, index) => <div key={JSON.stringify([group.route, group.destination])}
      className={`arrival-row${multipleLines ? ' multiline' : ''}`} style={lineStyle(card, group.route, group.color)}>
      {(!panels || multipleLines) && <LineBadge card={card} route={group.route} />}
      {panels && !multipleLines && <ArrowRight className="toward" strokeWidth={2.4} />}
      <div className="arrival-destination">
        <strong title={group.destination} style={{ '--chars': Math.max(1, group.destination.length) } as CSSProperties}>{group.destination}</strong>
        {(scheduled || group.events.every(event => event.time_basis === 'schedule')) && scheduleLabel}
        {state === 'stale' && !panels && <span className="stale">Stale data</span>}
      </div>
      {!panels && title(index === 0)}
      {props.axis
        ? <Timeline events={group.events} now={now} timeFormat={time_format} {...props.axis} />
        : <Times events={group.events} now={now} timeFormat={time_format} />}
    </div>)}</div> : <>{scheduled && scheduleLabel}<ServiceMessage {...props} /></>}
    {!panels && noEstimate}
    {alert && <div className="card-alert" title={alert}><TriangleAlert size={18} />{alert}</div>}
  </article>;
}
