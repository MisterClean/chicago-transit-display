import type { BoardConfig } from './types';

/** Each design supports both appearances (`preferences.theme`). Designs with
 *  `views` restyle the shared Board, Panels and Timeline from a stylesheet. The
 *  others replace the departures with their own component in DepartureBoard. */
export const designs = {
  station: {
    name: 'Station', summary: 'Platform signs with line badges and a station clock.', views: true,
    chrome: { light: '#f4f6f7', dark: '#101215' },
  },
  rollsign: {
    name: 'Rollsign', summary: 'Each row is the destination sign on the front of your train.', views: true,
    chrome: { light: '#e6e9ea', dark: '#0a0b0c' },
  },
  concourse: {
    name: 'Concourse', summary: 'A wall of signs. One turns yellow when it’s time to leave.', views: false,
    chrome: { light: '#e9e9e7', dark: '#000000' },
  },
} as const;

export type Design = keyof typeof designs;
export const designIds = Object.keys(designs) as [Design, ...Design[]];
export const defaultDesign: Design = 'station';

export function applyDesign({ design = defaultDesign, theme }: BoardConfig['preferences']) {
  const root = document.documentElement;
  root.dataset.design = design;
  root.dataset.theme = theme;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', designs[design].chrome[theme]);
}
