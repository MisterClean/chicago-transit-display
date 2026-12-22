import { useEffect, useState } from 'react';
import { ChartGantt, ChevronDown, CircleHelp, LayoutGrid, List, Map, Maximize, Minimize, RefreshCw, Settings2 } from 'lucide-react';
import { defaultDesign, designs } from '../lib/designs';
import { displayViews, type BoardConfig } from '../lib/types';
import type { useBoard } from '../lib/useBoard';

const views = {
  board: { name: 'Board', Icon: List },
  panels: { name: 'Panels', Icon: LayoutGrid },
  timeline: { name: 'Timeline', Icon: ChartGantt },
};

type Props = ReturnType<typeof useBoard> & {
  now: number; kiosk: boolean; onDisplay: () => void; onSetup: () => void; onAbout: () => void;
};

export default function DisplayControls({ config, setConfig, board, mode, setMode, refresh, online, loading, error, now, kiosk, onDisplay, onSetup, onAbout }: Props) {
  const [idle, setIdle] = useState(false);
  useEffect(() => {
    if (!kiosk) { setIdle(false); return; }
    let timer: number;
    function show() {
      setIdle(false);
      clearTimeout(timer);
      timer = window.setTimeout(() => setIdle(true), 3500);
    }
    show();
    const actions = ['pointermove', 'pointerdown', 'keydown', 'focusin'];
    actions.forEach(event => window.addEventListener(event, show));
    return () => {
      clearTimeout(timer);
      actions.forEach(event => window.removeEventListener(event, show));
    };
  }, [kiosk]);
  const { view = 'board', show_map } = config.preferences;
  function update(preferences: Partial<BoardConfig['preferences']>) {
    setConfig(previous => ({ ...previous, preferences: { ...previous.preferences, ...preferences } }));
  }
  const age = board ? Math.max(0, Math.floor((now - Date.parse(board.server_time)) / 1000)) : 0;
  const status = !online ? 'Offline · data may be out of date' : error ? 'Connection interrupted · retrying'
    : mode === 'demo' ? 'Preview with sample data' : !board ? 'Connecting to your board'
    : board.cards.some(card => card.schedule) ? 'Connected · includes scheduled service' : 'Connected to your board';
  return <div className={`control-bar${idle ? ' idle' : ''}`}>
    <div className="board-source">
      <label className="mode-control">
        <span className={`status-dot ${mode === 'demo' || !online || error || !board ? 'amber' : 'green'}`} />
        <select aria-label="Data mode" value={mode} onChange={event => setMode(event.target.value as 'demo' | 'live')}>
          <option value="demo">Demo</option><option value="live">Live</option>
        </select>
        <ChevronDown size={14} />
      </label>
      <span className="sr-only" role="status">{status}</span>
      <button aria-label="Refresh board" title={status} className="refresh-button" onClick={refresh} disabled={!online || loading}>
        <RefreshCw className={loading ? 'spin' : ''} />
        <span>{!online ? 'Offline' : error ? 'Retrying' : !board ? 'Connecting' : `Updated ${age < 5 ? 'just now' : age < 60 ? age + 's ago' : Math.floor(age / 60) + 'm ago'}`}</span>
      </button>
      <button aria-label="Data sources and about" title="Data sources and about" onClick={onAbout}><CircleHelp /></button>
    </div>
    {designs[config.preferences.design ?? defaultDesign].views && <div className="view-picker" role="group" aria-label="Display view">
      {displayViews.map(id => {
        const { name, Icon } = views[id];
        return <button key={id} aria-pressed={id === view} aria-label={name} title={name} onClick={() => update({ view: id })}>
          <Icon /><span>{name}</span>
        </button>;
      })}
    </div>}
    <div className="display-actions">
      <button disabled={config.no_pin} onClick={() => update({ show_map: !show_map })} aria-pressed={show_map} aria-label="Map" title="Toggle neighborhood map"><Map /><span>Map</span></button>
      <button onClick={onSetup} aria-label="Customize" title="Customize"><Settings2 /><span>Customize</span></button>
      <button onClick={onDisplay} aria-label={kiosk ? 'Exit display' : 'Display mode'} title={kiosk ? 'Exit display' : 'Display mode'}>
        {kiosk ? <Minimize /> : <Maximize />}
      </button>
    </div>
  </div>;
}
