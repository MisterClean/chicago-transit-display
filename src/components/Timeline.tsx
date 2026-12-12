import { type CSSProperties } from 'react';
import { ArrivalTime, type TimesProps } from './Departures';
import type { TransitEvent } from '../lib/types';
import './Timeline.css';

function minutes(event: TransitEvent, now: number) {
  if (event.time_basis === 'unknown') return null;
  const iso = event.time_basis === 'schedule' ? event.scheduled_at : event.expected_at;
  return iso && event.status === 'normal' ? Math.max(0, (Date.parse(iso) - now) / 60_000) : null;
}

export function timelineScale(events: TransitEvent[], now: number) {
  const times = events.map(event => minutes(event, now)).filter(time => time !== null);
  // Keep the near-term scale steady as predictions change. Widen the window
  // for timetables with no service inside the next half hour.
  const span = times.some(time => time <= 30) ? 30 : Math.max(30, Math.ceil(Math.max(...times) / 30) * 30);
  return { span, later: times.some(time => time > span) };
}

export function TimelineAxis({ span, later }: ReturnType<typeof timelineScale>) {
  return <div className="timeline-axis board-columns" aria-hidden="true">
    <span>Line</span><span>Destination</span>
    <div className="ticks">{Array.from({ length: 7 }, (_, i) =>
      <span key={i}>{i === 0 ? 'Now' : `+${i * span / 6}${i === 6 ? ' min' : ''}`}</span>
    )}</div>
    {later && <span>Later</span>}
  </div>;
}

export default function Timeline({ events, now, timeFormat, span, later }: TimesProps & ReturnType<typeof timelineScale>) {
  const marks = events.map(event => ({ event, time: minutes(event, now) }));
  const timed = marks.filter((mark): mark is { event: TransitEvent; time: number } => mark.time !== null);
  const current = timed.filter(({ time }) => time <= span);
  const future = timed.filter(({ time }) => time > span);
  const mixed = !events.every(event => event.time_basis === 'schedule');
  const render = (event: TransitEvent) => <ArrivalTime key={event.id} event={event} now={now} timeFormat={timeFormat} mixed={mixed} />;
  // Exceptions have no usable position. Keep them in the same reading order
  // as the board instead of placing a canceled vehicle on a running line.
  if (marks.length !== timed.length) return <div className="track-exceptions">{events.map(render)}</div>;
  const crowded = current.some((mark, i) => i > 0 && (mark.time - current[i - 1].time) / span <
    (mark.event.time_basis === 'schedule' ? .22 : .13));
  return <>
    <div className={`track${crowded ? ' crowded' : ''}`}>
      <div className="track-rail" />
      {current.map(({ event, time }) => <div className="track-point" key={event.id}
        style={{ '--point': `${time * 100 / span}%` } as CSSProperties}>
        {!crowded && render(event)}
      </div>)}
      {crowded && <div className="track-cluster">{current.map(mark => render(mark.event))}</div>}
    </div>
    {later && <div className="beyond">{future.map(mark => render(mark.event))}</div>}
  </>;
}
