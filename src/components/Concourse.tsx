import type { CSSProperties } from 'react';
import { Clock3, TriangleAlert } from 'lucide-react';
import { formatEvent } from '../lib/format';
import { leavePlan, walkMinutes } from '../lib/leave';
import { directionLabel, stopName } from '../lib/location';
import type { Stop } from '../lib/display';
import type { BoardConfig, TransitEvent } from '../lib/types';
import type { Ride } from '../lib/divvy';
import Divvy from './Divvy';
import LineBadge, { lineStyle } from './LineBadge';
import { ServiceMessage } from './StopDisplay';

type Props = { stops: Stop[]; config: BoardConfig; now: number; online: boolean; rides: Map<string, Ride>; onConfigure: () => void };
type Group = Stop['groups'][number];

const plain = (event: TransitEvent, now: number, format: '12h' | '24h') => formatEvent(event, now, format).replace(/^Scheduled · /, '');

function Sign({ stop, group, first, config, now, online }: Omit<Props, 'stops' | 'rides' | 'onConfigure'> & { stop: Stop; group: Group; first: boolean }) {
  const { card, state, alert, missing } = stop;
  const { time_format: format } = config.preferences;
  const walk = config.no_pin ? 0 : card.place && walkMinutes(config.origin, card.place);
  const plan = leavePlan(group.events, now, walk, online && state === 'fresh');
  const { target, slack, go } = plan;
  const text = (event: TransitEvent) => plain(event, now, format);
  const [, figure, unit] = /^(\d+(?::\d+)?)\s*(min|AM|PM)?$/.exec(target ? text(target.event) : '') ?? [];
  const scheduled = target?.event.time_basis === 'schedule';

  const advice = state === 'stale' ? 'Stale data'
    : plan.missed ? 'Too close to catch'
    : go ? walk ? 'Leave now' : 'Arriving'
    : slack && walk && slack <= 60 ? `Leave in ${slack} min` : '';
  // Say why a sooner train is not the large figure.
  const sooner = plan.tooSoon.at(-1);
  const place = card.place ? stopName(card.place) : card.title;
  const direction = directionLabel(card.place?.direction);
  const line = lineStyle(card, group.route, group.color);

  return <article className={`sign${go ? ' is-go' : ''}${plan.missed || state === 'stale' ? ' is-quiet' : ''}`} style={line}
    aria-label={`${group.route} to ${group.destination} from ${card.title}`}>
    <div className="sign-line"><LineBadge card={card} route={group.route} />
      {first && missing.length > 0 && <span className="sign-basis">No estimate for {missing.join(', ')}</span>}
      {scheduled && <span className="sign-basis"><Clock3 />Scheduled</span>}
    </div>
    <h3 style={{ '--chars': Math.max(1, group.destination.length) } as CSSProperties} title={group.destination}>{group.destination}</h3>
    <p className="sign-place"><span>{place}{direction && ` · ${direction}`}</span>{!config.no_pin && walk && <span>{walk} min walk</span>}</p>
    <div className="sign-time">
      {figure ? <p className={`sign-figure${figure.includes(':') ? ' is-clock' : ''}`}><strong key={figure}>{figure}</strong>{unit && <span>{unit}</span>}</p>
        : <p className="sign-word">{text(target?.event ?? group.events[0])}</p>}
      <div className="sign-notes">
        {advice && <strong className="sign-advice">{advice}</strong>}
        {plan.exceptions.length > 0 && target && <span className="sign-exception">1 trip {text(plan.exceptions[0]).toLowerCase()}</span>}
        {sooner && !alert && <span>{text(sooner.event).replace(/ [AP]M$/, '')} too soon</span>}
        {plan.later.length > 0 && <span>then {plan.later.map(({ event }, i) => {
          const value = text(event);
          return i < plan.later.length - 1 ? value.replace(/ (min|AM|PM)$/, '') : value;
        }).join(', ')}</span>}
        {alert && <span className="sign-alert" title={alert}><TriangleAlert />{alert}</span>}
      </div>
    </div>
  </article>;
}

/** Every direction is one sign in a modular grid. The minutes are the image,
 *  and a yellow sign means it is time to leave for that departure. */
export default function Concourse({ stops, ...props }: Props) {
  return <>{stops.map(stop => {
    const { card } = stop;
    if (card.provider_id === 'divvy') return <div className="sign sign-divvy divvy-group" key={card.id}><Divvy {...props} card={card} /></div>;
    if (stop.groups.length) return stop.groups.map((group, index) =>
      <Sign {...props} key={JSON.stringify([card.id, group.route, group.destination])} stop={stop} group={group} first={!index} />);
    const route = stop.selection?.route ?? (card.place?.routes.length === 1 ? card.place.routes[0] : card.provider_id === 'metra' ? 'Metra' : 'CTA');
    return <article className="sign is-dark" key={card.id} style={lineStyle(card, route, card.place?.color)} aria-label={card.title}>
      <div className="sign-line"><LineBadge card={card} route={route} /></div>
      <h3 style={{ '--chars': card.title.length || 1 } as CSSProperties}>{card.place ? stopName(card.place) : card.title}</h3>
      {card.place?.direction && <p className="sign-place"><span>{card.place.direction}</span></p>}
      <ServiceMessage stop={stop} now={props.now} onConfigure={props.onConfigure} />
    </article>;
  })}</>;
}
