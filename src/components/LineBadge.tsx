import { Bike, BusFront, TrainFront, TramFront, Zap } from 'lucide-react';
import type { CSSProperties } from 'react';
import { routeColor } from '../lib/presentation';
import type { BoardCard } from '../lib/types';

export const categories = {
  rail_station: 'CTA train', bus_stop: 'CTA bus', metra_station: 'Metra',
  shared_station: 'Divvy station', vehicles: 'Nearby e-bikes',
};
const icons = { rail_station: TramFront, bus_stop: BusFront, metra_station: TrainFront, shared_station: Bike, vehicles: Zap };

export function lineStyle(card: BoardCard, route: string, color?: string) {
  const fill = card.kind === 'bus_stop' ? '#3159af' : card.provider_id === 'divvy' ? '#45d6be' : routeColor(route, color);
  return contrastStyle(fill);
}

export function contrastStyle(fill: string) {
  const [r, g, b] = fill.slice(1).match(/../g)!.map(hex => {
    const c = parseInt(hex, 16) / 255;
    return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4;
  });
  return { '--line': fill, '--ink': .2126 * r + .7152 * g + .0722 * b > .179 ? '#000' : '#fff' } as CSSProperties;
}

export default function LineBadge({ card, route }: { card: BoardCard; route: string }) {
  const Icon = icons[card.kind];
  return <span className="line-badge" title={`${categories[card.kind]} ${route}`}>
    <Icon aria-hidden="true" strokeWidth={2.15} />
    <span className={`route-pill${route.length > 5 ? ' long-route' : ''}`}>{route}</span>
  </span>;
}
