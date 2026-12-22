import { cardState } from '../lib/presentation';
import type { BoardCard } from '../lib/types';

export function observationAge(card: BoardCard, now: number) {
  const stamp = card.freshness?.source_observed_at ?? card.freshness?.fetched_at;
  if (!stamp) return '';
  const seconds = Math.max(0, Math.floor((now - Date.parse(stamp)) / 1000));
  if (seconds < 60) return seconds + 's ago';
  if (seconds < 3600) return Math.floor(seconds / 60) + ' min ago';
  if (seconds < 86400) return Math.floor(seconds / 3600) + ' hr ago';
  return Math.floor(seconds / 86400) + 'd ago';
}

/** The dock and its map details always show the same timestamped inventory. */
export default function DockInventory({ card, now, online }: { card: BoardCard; now: number; online: boolean }) {
  const counts = card.availability;
  if (!counts || card.state === 'removed' || card.state === 'not_connected') {
    const message = card.state === 'removed' ? 'Station removed' : card.state === 'not_connected' ? 'Provider not connected'
      : card.state === 'loading' ? 'Updating…' : 'No station counts';
    return <p className="divvy-status">{message}</p>;
  }
  const age = observationAge(card, now);
  const historical = !age || cardState(card, now, online) !== 'fresh';
  return <div className="dock-inventory">
    <div className="availability-counts">
      <span><strong>{counts.classic ?? '—'}</strong> pedal</span>
      <span><strong>{counts.electric ?? '—'}</strong> e-bikes</span>
      <span><strong>{counts.scooters ?? '—'}</strong> scooters</span>
      {card.place?.direction !== 'Virtual station' && <span><strong>{counts.docks ?? '—'}</strong> docks free</span>}
    </div>
    <small className={historical ? 'last-known' : undefined}>
      {!online && 'Offline · '}{historical ? 'Last known' : 'Reported'}{age && ' · ' + age}
    </small>
    {counts.rental_state === 'unavailable' && <small className="rental-status">{historical ? 'Closed at last report' : 'Rentals closed'}</small>}
    {counts.rental_state === 'unknown' && <small className="rental-status">Rental status unknown</small>}
  </div>;
}
