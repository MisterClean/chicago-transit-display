import { availableVehicles, cardState, departureGroups } from './presentation';
import type { BoardCard, BoardConfig, DisplayView } from './types';

export type Stop = ReturnType<typeof makeStop>;

export function makeStop(card: BoardCard, config: BoardConfig, now: number, online: boolean) {
  const selection = config.selections.find(item => item.id === card.id);
  const state = cardState(card, now, online);
  const groups = state === 'unavailable' ? [] : departureGroups(card.events, now, selection?.limit);
  // Keep each direction in the same place when the next train changes.
  groups.sort((a, b) => a.route.localeCompare(b.route, 'en', { numeric: true }) || a.destination.localeCompare(b.destination));
  const vehicles = availableVehicles(card, now, online);
  const scheduled = !!card.schedule || (groups.length > 0 && groups.every(group => group.events.every(e => e.time_basis === 'schedule')));
  const alert = config.preferences.show_alerts ? card.alerts[0] : undefined;
  const missing = card.kind === 'rail_station' && groups.length && !selection?.route && !selection?.destination
    ? card.place?.routes.filter(route => !groups.some(group => group.route === route)) ?? [] : [];
  return { card, groups, vehicles, scheduled, state, selection, alert, missing };
}

type Space = { width: number; height: number; scale: number; view: DisplayView; scroll: boolean };

// A large rail station spans both columns, with room for two directions
// per row. Adjacent smaller stops share a row and keep the user's pin order.
export function widePanel(stop: Stop) {
  return stop.groups.length >= 3 || stop.card.provider_id === 'divvy';
}

function panelRows(stops: Stop[], columns: number) {
  const rows: Stop[][] = [];
  for (const stop of stops) {
    const last = rows.at(-1);
    if (columns === 2 && last?.length === 1 && !widePanel(last[0]) && !widePanel(stop)) last.push(stop);
    else rows.push([stop]);
  }
  return rows;
}

function panelHeight(stop: Stop, columns: number) {
  const count = widePanel(stop) ? Math.ceil(stop.groups.length / columns) : stop.groups.length;
  const line = stop.groups.some(group => group.events.length > 2) ? 4.2 : 3.15;
  return 2.35 + Math.max(3.4, count * line, stop.vehicles.length * 1.9) + (stop.alert ? 1.5 : 0);
}

export function panelLayout(stops: Stop[], columns: number) {
  const rows = panelRows(stops, columns);
  const units = rows.map(row => Math.max(...row.map(stop => panelHeight(stop, columns))));
  return {
    total: Math.max(1, units.reduce((sum, value) => sum + value, 0)),
    template: units.map(size => `minmax(0, ${size}fr)`).join(' '),
    fullWidth: new Set(rows.filter(row => row.length === 1).map(row => row[0])),
  };
}

// Keep stops together whenever they fit. A hub with more directions than a
// screen can hold continues on the next page, repeating its name and status.
export function paginate(stops: Stop[], { width, height, scale, view, scroll }: Space) {
  const panels = view === 'panels';
  const columns = panels && width >= 570 * scale && (stops.length > 1 || stops[0]?.groups.length >= 3) ? 2 : 1;
  const usable = height - (panels ? 0 : Math.max(38, Math.min(width * .036, height * .08)));
  const gap = Math.max(10, width * .011);
  const panelSize = Math.max(17, Math.min(32, width / columns * .038)) * scale;
  const busy = stops.some(stop => stop.groups.length > 2) || stops.some(stop => stop.card.kind === 'bus_stop') && stops.length > 4;
  function rowHeight(stop: Stop) {
    const many = stop.groups.some(group => group.events.length > 2);
    if (view === 'timeline' && width <= 550) return Math.max(100, width * .25) * scale;
    const min = busy && width > 550 ? (view === 'timeline' ? 62 : width > 900 ? 49 : 53) : width < 560 ? 68 : 84;
    const line = Math.max(min, width * (width <= 900 ? busy ? .075 : .102 : busy ? .037 : .055));
    const factor = stop.scheduled && width <= 900 ? 1.54 : many ? 1.45 : 1;
    return line * scale * factor;
  }
  function weight(stop: Stop) {
    if (stop.card.kind === 'shared_station') return 145 * scale;
    if (stop.card.kind === 'vehicles') return (72 + Math.max(1, stop.vehicles.length) * 42) * scale;
    if (!stop.groups.length && (stop.state === 'unavailable' || stop.scheduled)) return Math.max(rowHeight(stop), 114 * scale);
    const extra = (stop.alert ? 40 : 0) + (stop.missing.length ? 24 : 0);
    return extra + Math.max(stop.groups.length, 1) * rowHeight(stop);
  }
  function heightOf(items: Stop[]) {
    if (!panels) return items.reduce((sum, item) => sum + weight(item), 0);
    return panelRows(items, columns).reduce((sum, row) =>
      sum + gap + Math.max(...row.map(stop => stop.card.provider_id === 'divvy' ? weight(stop) : panelHeight(stop, columns) * panelSize)), 0);
  }
  function pack(budget: number) {
    const pages: Stop[][] = [[]];
    for (const stop of stops) {
      let rest = stop.groups;
      do {
        let count = rest.length;
        let part = { ...stop, groups: rest };
        while (count > 1 && heightOf([part]) > budget) {
          count--;
          part = { ...stop, groups: rest.slice(0, count) };
        }
        const page = pages[pages.length - 1];
        if (page.length && heightOf([...page, part]) > budget) pages.push([part]);
        else page.push(part);
        rest = rest.slice(count);
      } while (rest.length);
    }
    return pages;
  }
  const pages = scroll ? [stops] : pack(usable);
  return { pages: pages.length > 1 ? pack(usable - 46) : pages, columns };
}
