import { describe, expect, it } from 'vitest';
import { createDemoBoard, defaultConfig } from '../src/lib/demo';
import { makeStop, paginate } from '../src/lib/display';
import { displayViews } from '../src/lib/types';

const now = Date.parse('2026-09-14T17:00:00Z');
const [card] = createDemoBoard(defaultConfig, new Date(now)).cards;
const hub = {
  ...card,
  events: Array.from({ length: 18 }, (_, index) => ({
    ...card.events[0], id: 'train-' + index, destination: 'Platform ' + index,
  })),
};

describe('unattended displays', () => {
  it.each(displayViews)('includes every direction exactly once across %s pages', view => {
    const stop = makeStop(hub, defaultConfig, now, true);
    const { pages } = paginate([stop], { view, width: 1180, height: 490, scale: 1.3, scroll: false });
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.flatMap(page => page.flatMap(part => part.groups))).toEqual(stop.groups);
    expect(pages.every(page => page[0].card.title === hub.title)).toBe(true);
  });

  it('keeps directions in place as subsequent predictions arrive', () => {
    const [first, second] = hub.events;
    const stop = makeStop({ ...card, events: [first, second] }, defaultConfig, now, true);
    const changed = makeStop({ ...card, events: [second, first] }, defaultConfig, now, true);
    expect(stop.groups).toEqual(changed.groups);
  });
});
