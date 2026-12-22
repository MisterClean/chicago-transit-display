import { formatEvent } from '../lib/format';
import { freshnessState } from '../lib/presentation';
import type { TransitEvent } from '../lib/types';

export type TimesProps = {
  events: TransitEvent[]; now: number; timeFormat: '12h' | '24h';
};

export function ArrivalTime({ event, now, timeFormat, mixed }: Omit<TimesProps, 'events'> & { event: TransitEvent; mixed: boolean }) {
  const full = formatEvent(event, now, timeFormat);
  const value = full.replace(/^Scheduled · /, '');
  const parts = /^(\d+(?::\d+)?)\s*(min|AM|PM)?$/.exec(value);
  return <span aria-label={full} className={`arrival-time${event.status !== 'normal' ? ' event-exception' : ''}${value.includes(':') ? ' absolute' : ''}`}>
    {parts ? <><strong key={parts[1]}>{parts[1]}</strong>{parts[2] && <span>{parts[2]}</span>}</> : <strong className="time-word">{value}</strong>}
    {mixed && event.time_basis === 'schedule' && <small>Scheduled</small>}
    {freshnessState(event.freshness, now) === 'stale' && <small>Stale</small>}
  </span>;
}

export default function Times({ events, now, timeFormat }: TimesProps) {
  const mixed = !events.every(event => event.time_basis === 'schedule');
  const render = (event: TransitEvent) => <ArrivalTime key={event.id} event={event} now={now} timeFormat={timeFormat} mixed={mixed} />;
  return <>
    <div className="next-time">{render(events[0])}</div>
    <div className={`later-times${events.length > 2 ? ' multiple' : ''}`}>
      {events.length > 1 ? events.slice(1).map(render) : <span aria-label="No further times">—</span>}
    </div>
  </>;
}
