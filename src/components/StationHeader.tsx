import { formatClock } from '../lib/format';
import type { BoardConfig } from '../lib/types';

const calendar = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', weekday: 'long', month: 'long', day: 'numeric' });

function StationClock({ now }: { now: number }) {
  const [hours, minutes] = formatClock(now, '24h').split(':').map(Number);
  return <svg className="station-clock" viewBox="-50 -50 100 100" aria-hidden="true">
    <circle r="50" fill="#fafaf6" />
    {Array.from({ length: 60 }, (_, i) => <path key={i} transform={`rotate(${i * 6})`}
      d={i % 5 ? 'M0 -47v5' : 'M0 -47v13'} stroke="#111315" strokeWidth={i % 5 ? 1.5 : 4} />)}
    <path transform={`rotate(${30 * hours + minutes / 2})`} d="M0 7V-29" stroke="#111315" strokeWidth="7" />
    <path transform={`rotate(${6 * minutes})`} d="M0 8V-43" stroke="#111315" strokeWidth="5" />
    <g className="seconds" transform={`rotate(${new Date(now).getSeconds() * 6})`} fill="#eb3526">
      <path d="M0 14V-35" stroke="#eb3526" strokeWidth="2" />
      <circle cy="-33" r="5" /><circle r="3" />
    </g>
  </svg>;
}

export default function StationHeader({ config, now }: { config: BoardConfig; now: number }) {
  const [clock, period] = formatClock(now, config.preferences.time_format).split(/\s/);
  return <header className="board-intro" aria-label="Board location and local time">
    <div className="intro-copy">
      <img src="/favicon.svg" alt="" />
      <h1 title={config.label}>{config.label || 'Chicago'}</h1>
    </div>
    <div className="board-clock">
      <div className="calendar">
        <span>Chicago</span>
        <span>{calendar.format(now)}</span>
      </div>
      <time dateTime={new Date(now).toISOString()}>{clock}{period && <small>{period}</small>}</time>
      <StationClock now={now} />
    </div>
  </header>;
}
