import { Bike, Bus, Scooter, TramFront } from 'lucide-react';
import type { PlaceKind } from '../lib/types';

// Fixed signs stay square. Bus wheels and train tracks make the silhouettes
// of live vehicles distinct, including at icon-only sizes.
export function StopSymbol({ kind }: { kind: PlaceKind }) {
  return <svg className="stop-symbol" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeLinecap="round" strokeLinejoin="round" strokeWidth="2">
    {kind === 'bus_stop' ? <>
      <rect x="4" y="2" width="16" height="13" rx="2.5" fill="currentColor" stroke="none" />
      <path d="M12 15v7M9 22h6" />
      <g stroke="var(--sign-face, var(--line))" strokeWidth="1.6"><rect x="7.5" y="5" width="9" height="6" rx="1.4" />
        <path d="M8.5 11v1.2M15.5 11v1.2M8 8.5h8" /></g>
    </> : kind === 'shared_station' ? <>
      <path d="M3 21h18M4 21v-3m16 0v3" />
      <Bike x="1" y="-2" width="22" height="22" strokeWidth="2.25" />
    </> : <>
      <path d="M2 7 12 2l10 5M4 7v12m16-12v12" />
      <rect x="8" y="8" width="8" height="10" rx="2" />
      <path d="M8 13h8m-6 5-3 4m7-4 3 4" />
    </>}
  </svg>;
}

export function RideSymbol({ scooter }: { scooter: boolean }) {
  const Icon = scooter ? Scooter : Bike;
  return <Icon aria-hidden="true" size={21} strokeWidth={2.35} />;
}

export function TransitSymbol({ rail }: { rail: boolean }) {
  const Icon = rail ? TramFront : Bus;
  return <Icon aria-hidden="true" size={20} strokeWidth={2.25} />;
}
