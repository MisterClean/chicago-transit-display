import type { z } from 'zod';
import { defaultDesign } from './designs';
import { displayLinkSchema } from './schema';
import type { DataMode } from './types';

type PublicBoard = z.infer<typeof displayLinkSchema>;
const stopPrefixes = new Map([
  ['train', 'cta:rail_station:'],
  ['bus', 'cta:bus_stop:'],
  ['metra', 'metra:metra_station:'],
  ['divvy', 'divvy:shared_station:'],
  ['stop', ''], // Preserve unrecognized place IDs from imported boards.
]);

// These defaults are part of the link format, independent of local settings.
const defaultLimit = 2;
const defaults = {
  view: 'board', design: defaultDesign as string, theme: 'light', clock: '12h', units: 'imperial', alerts: 'on',
  scale: '1', orientation: 'auto', mode: 'live',
};

function formatStop([place, limit, route]: PublicBoard['stops'][number]): string {
  for (const [key, prefix] of stopPrefixes) {
    if (!place.startsWith(prefix) || place.length === prefix.length) continue;
    const parts = [encodeURIComponent(place.slice(prefix.length))];
    if (route || limit !== defaultLimit) parts.push(encodeURIComponent(route ?? ''));
    if (limit !== defaultLimit) parts.push(String(limit));
    return key + '=' + parts.join(':');
  }
  throw new Error('Missing stop ID.');
}

export function formatBoardFragment({ stops, preferences }: PublicBoard, mode: DataMode): string {
  const fields = stops.length ? stops.map(formatStop) : ['stops=none'];
  const options = {
    view: preferences.view ?? defaults.view, design: preferences.design ?? defaults.design, theme: preferences.theme, clock: preferences.time_format,
    units: preferences.distance_unit ?? defaults.units, alerts: preferences.show_alerts ? 'on' : 'off',
    scale: String(preferences.text_scale), orientation: preferences.orientation, mode,
  };
  for (const key of Object.keys(defaults) as (keyof typeof defaults)[]) {
    if (options[key] !== defaults[key]) fields.push(key + '=' + options[key]);
  }
  return '#' + fields.join('&');
}

// Split before decoding so a route containing a literal colon or ampersand
// cannot add another field. Repeated stops stay in the order the user typed.
export function parseBoardFragment(hash: string): { data: PublicBoard; mode: DataMode } {
  if (!hash.startsWith('#')) throw new Error('Missing display fragment.');
  const stops: PublicBoard['stops'] = [];
  const options = { ...defaults };
  const seen = new Set<string>();
  for (const field of hash.slice(1).split('&')) {
    const [key, value, extra] = field.split('=');
    if (!value || extra !== undefined) throw new Error('Invalid display link field.');
    const prefix = stopPrefixes.get(key);
    if (prefix !== undefined) {
      const [id, route, limit, overflow] = value.split(':');
      if (!id || overflow !== undefined || (limit !== undefined && !/^[1-5]$/.test(limit))) {
        throw new Error('Invalid stop or arrival limit.');
      }
      stops.push([prefix + decodeURIComponent(id), Number(limit ?? defaultLimit), route ? decodeURIComponent(route) : null]);
    } else {
      if (seen.has(key)) throw new Error('Duplicate display option.');
      seen.add(key);
      if (key === 'stops' && value === 'none') continue;
      if (!Object.hasOwn(defaults, key)) throw new Error('Unknown display option.');
      options[key as keyof typeof options] = decodeURIComponent(value);
    }
  }
  if (seen.has('stops') !== (stops.length === 0)) throw new Error('Specify stops or stops=none.');
  const { view, design, theme, clock, units, alerts, scale, orientation, mode } = options;
  if ((mode !== 'live' && mode !== 'demo') || (alerts !== 'on' && alerts !== 'off') || !/^\d+(\.\d+)?$/.test(scale)) {
    throw new Error('Invalid display option.');
  }
  const data = displayLinkSchema.parse({
    stops, preferences: {
      view, design: design === defaults.design ? undefined : design, theme, time_format: clock, distance_unit: units, show_alerts: alerts === 'on',
      text_scale: Number(scale), orientation,
    },
  });
  return { data, mode };
}
