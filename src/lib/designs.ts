import type { BoardConfig } from './types';

/** A design sets the board's typography, layout and color roles. Each one supports both
 *  appearances (`preferences.theme`). To add one, list it here and scope its
 *  stylesheet to `:root[data-design='…']`, as src/designs/rollsign.css does. */
export const designs = {
  station: {
    name: 'Station', summary: 'Platform signs with line badges and a station clock.',
    chrome: { light: '#f4f6f7', dark: '#101215' },
  },
  rollsign: {
    name: 'Rollsign', summary: 'Each row is the destination sign on the front of your train.',
    chrome: { light: '#e6e9ea', dark: '#0a0b0c' },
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
