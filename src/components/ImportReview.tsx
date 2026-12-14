import { useState } from 'react';
import type { BoardConfig, DataMode } from '../lib/types';
import { sharedMobility } from '../lib/features';

type Props = { currentLabel?: string; embedded?: boolean; board: BoardConfig; mode: DataMode; finish: (board?: BoardConfig) => void };

export default function ImportReview({ currentLabel, embedded, board, mode, finish }: Props) {
  const [rides, setRides] = useState(false);
  const Heading = embedded ? 'h3' : 'h1';
  return <section className="import-review">
    <Heading>Review this display</Heading>
    <p>{mode === 'demo' ? 'Demo' : 'Live'} · {board.selections.length} {board.selections.length === 1 ? 'stop' : 'stops'} · {board.no_pin ? 'No location pin' : 'Includes a precise location pin'}</p>
    {currentLabel !== undefined && <p>
      Using this display replaces <strong>{currentLabel || 'Chicago'}</strong> and its settings in this browser.{' '}
      {!embedded && board.no_pin && 'Your saved pin, label, typed destinations and nearby ride searches won’t carry over. '}
      Cancel to keep your board.
    </p>}
    <p>The map starts off. Live updates send selected stops and filters to the board server.</p>
    {sharedMobility && board.vehicle_rules.length > 0 && <label className="privacy-choice">
      <input type="checkbox" checked={rides} onChange={event => setRides(event.target.checked)} />
      Include nearby rides and send this pin to the server with live updates.
    </label>}
    <a href="/privacy.html" target="_blank" rel="noreferrer">Privacy</a>
    <button className="primary-button" onClick={() => finish({
      ...board, vehicle_rules: rides ? board.vehicle_rules : [],
      preferences: { ...board.preferences, show_map: false },
    })}>Use this display</button>
    <button className="secondary-button" onClick={() => finish()}>Cancel</button>
  </section>;
}
