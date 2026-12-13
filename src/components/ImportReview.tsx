import { useState } from 'react';
import type { BoardConfig, DataMode } from '../lib/types';
import { sharedMobility } from '../lib/features';

type Props = { board: BoardConfig; mode: DataMode; finish: (board?: BoardConfig) => void };

export default function ImportReview({ board, mode, finish }: Props) {
  const [rides, setRides] = useState(false);
  return <section className="import-review">
    <h2>Review this display</h2>
    <p>{mode === 'demo' ? 'Demo' : 'Live'} · {board.selections.length} stops and stations · {board.no_pin ? 'No location pin' : 'Includes a precise location pin'}</p>
    <p>Using this display replaces the board saved in this browser. Live updates send selected stops and filters to the board server. The map starts off.</p>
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
