import type { Stop } from './display';

const units = (stop: Stop) => Math.max(1, stop.groups.length);

/** Choose the grid that leaves each sign the most room for its figure. */
export function tileGrid(count: number, width: number, height: number) {
  let best = { columns: 1, rows: Math.max(1, count), size: 0 };
  for (let columns = 1; columns <= Math.max(1, count); columns++) {
    const rows = Math.ceil(count / columns);
    const empty = columns * rows - count;
    const size = Math.min(width / columns / 1.3, height / rows) * (1 - empty * .04);
    if (size > best.size) best = { columns, rows, size };
  }
  return best;
}

/** One sign per direction, kept with the rest of its stop where possible. */
export function tilePages(stops: Stop[], { width, height, scale, scroll }: { width: number; height: number; scale: number; scroll: boolean }): Stop[][] {
  if (scroll || !width) return [stops];
  const wide = width < 560 ? 150 : Math.max(250, width * .23) * scale;
  const tall = Math.max(width < 560 ? 150 : 176, wide * .56) * (width < 560 ? scale : 1);
  const fit = (space: number) => Math.max(1, Math.floor(width / wide)) * Math.max(1, Math.floor(space / tall));
  const pack = (capacity: number) => {
    const pages: Stop[][] = [[]];
    let free = capacity;
    for (const stop of stops) {
      if (units(stop) > free && free < capacity && units(stop) <= capacity) { pages.push([]); free = capacity; }
      let rest = stop.groups;
      do {
        if (!free) { pages.push([]); free = capacity; }
        const groups = rest.slice(0, free);
        pages[pages.length - 1].push({ ...stop, groups });
        free -= Math.max(1, groups.length);
        rest = rest.slice(groups.length);
      } while (rest.length);
    }
    return pages;
  };
  const pages = pack(fit(height));
  return pages.length > 1 ? pack(fit(height - 46)) : pages;
}
