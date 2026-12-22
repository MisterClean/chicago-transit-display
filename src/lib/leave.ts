import { distanceMeters } from './geo';
import { freshnessState } from './presentation';
import type { Origin, TransitEvent } from './types';

const metersPerMinute = 80;
const farthestWalk = 25;
/** Minutes of slack in which the board says to go. */
const goWindow = 1;

export function gridMinutes(from: Origin, to: Origin) {
  const corner = { lat: to.lat, lon: from.lon };
  return Math.max(1, Math.ceil((distanceMeters(from, corner) + distanceMeters(corner, to)) / metersPerMinute));
}

/** Chicago's streets run on a compass grid, so measure along both axes
 *  rather than through the block. Too far to walk returns undefined. */
export function walkMinutes(from: Origin, to: Origin) {
  const minutes = gridMinutes(from, to);
  return minutes <= farthestWalk ? minutes : undefined;
}

export function minutesAway(event: TransitEvent, now: number) {
  const iso = event.time_basis === 'schedule' ? event.scheduled_at : event.time_basis === 'prediction' ? event.expected_at : null;
  if (!iso || event.status !== 'normal') return undefined;
  const remaining = Date.parse(iso) - now;
  return remaining >= 0 ? Math.max(1, Math.ceil(remaining / 60_000)) : undefined;
}

/** Pick the departure worth showing largest and say when to start walking.
 *  `walk` is 0 for someone already at the stop and undefined when unknown. */
export function leavePlan(events: TransitEvent[], now: number, walk: number | undefined, trusted = true) {
  const timed = events.flatMap(event => {
    const minutes = minutesAway(event, now);
    return minutes === undefined ? [] : [{ event, minutes }];
  });
  const exceptions = events.filter(event => event.status !== 'normal');
  const reachable = timed.findIndex(({ minutes }) => minutes >= (walk ?? 0));
  const index = Math.max(0, reachable);
  const target = timed.at(index);
  const slack = target && reachable >= 0 && walk !== undefined ? target.minutes - walk : undefined;
  const fresh = trusted && !!target && freshnessState(target.event.freshness, now) === 'fresh';
  return {
    target, exceptions,
    tooSoon: timed.slice(0, index), later: timed.slice(index + 1),
    missed: !!target && reachable < 0,
    slack: fresh ? slack : undefined,
    go: fresh && slack !== undefined && slack <= goWindow,
  };
}
