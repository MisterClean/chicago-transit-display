import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { ArrowRight, ChevronLeft, ChevronRight, MapPin, Pause, Play, RefreshCw } from 'lucide-react';
import { makeStop, paginate, panelLayout } from '../lib/display';
import type { BoardCard, BoardConfig, DataMode } from '../lib/types';
import './DepartureBoard.css';
import type { Ride } from '../lib/divvy';
import Divvy from './Divvy';
import Concourse from './Concourse';
import { defaultDesign, designs } from '../lib/designs';
import { tileGrid, tilePages } from '../lib/tiles';
import StopDisplay from './StopDisplay';
import { TimelineAxis, timelineScale } from './Timeline';

type Props = {
  rides: Map<string, Ride>; cards: BoardCard[]; config: BoardConfig; now: number; online: boolean; mode: DataMode;
  kiosk: boolean; paused: boolean; loading: boolean; error: string | null; onConfigure: () => void;
};

export default function DepartureBoard(props: Props) {
  const { cards, config, now, online, kiosk, paused, loading, error, onConfigure } = props;
  const { view: chosen = 'board', text_scale: scale, design = defaultDesign } = config.preferences;
  const signs = !designs[design].views;
  const view = signs ? 'board' : chosen;
  const section = useRef<HTMLElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0, scroll: false });
  const [page, setPage] = useState(0);
  const [rotating, setRotating] = useState(false);
  useLayoutEffect(() => {
    const element = section.current!;
    const measure = () => {
      const { width, height } = element.getBoundingClientRect();
      const scroll = getComputedStyle(element).getPropertyValue('--scroll') === 'yes';
      setSize(current => current.width === width && current.height === height && current.scroll === scroll
        ? current : { width, height, scroll });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const stops = cards.map(card => makeStop(card, config, now, online));
  const { pages, columns } = signs ? { pages: tilePages(stops, { ...size, scale }), columns: 1 } : paginate(stops, { ...size, scale, view });
  const current = Math.min(page, pages.length - 1);
  const visible = pages[current];
  const axis = view === 'timeline' ? timelineScale(visible.flatMap(stop => stop.groups.flatMap(group => group.events)), now) : undefined;
  const rows = visible.reduce((total, stop) => total + Math.max(1, stop.groups.length, stop.vehicles.length * .65), 0);
  useLayoutEffect(() => setPage(0), [config, props.mode]);
  useEffect(() => setRotating(kiosk && !window.matchMedia('(prefers-reduced-motion: reduce)').matches), [kiosk]);
  useEffect(() => {
    if (pages.length <= 1 || paused || !rotating) return;
    const timer = window.setInterval(() => setPage(previous => (previous + 1) % pages.length), 25_000);
    return () => window.clearInterval(timer);
  }, [pages.length, paused, rotating]);
  const panels = panelLayout(visible, columns);
  const grid = tileGrid(visible.reduce((sum, stop) => sum + Math.max(1, stop.groups.length), 0),
    size.width, size.scroll ? Infinity : size.height);
  const layout = {
    '--columns': columns, '--rows': Math.max(1, rows),
    '--panel-units': panels.total,
    '--panel-template': size.scroll ? 'auto' : panels.template,
    '--panel-rows': panels.fullWidth.size + (visible.length - panels.fullWidth.size) / columns,
    '--tile-columns': grid.columns, '--tile-rows': grid.rows,
    '--page-nav': pages.length > 1 ? '46px' : '0px',
  } as CSSProperties;
  // Designs can stack a row's text when it is tall for its width.
  const roomy = !size.scroll && size.height / Math.max(1, rows) > size.width * .16;
  const unavailable = !online || error;
  return <section ref={section} aria-label="Pinned stops and mobility options" className={`board-section ${signs ? 'signs' : `view-${view}`}${columns === 2 ? ' paired' : ''}${axis?.later ? ' has-later' : ''}${roomy ? ' roomy' : ''}`}
    style={layout}>
    <h2 className="sr-only">Departures</h2>
    {!cards.length ? <div className="board-loading">
      {loading ? <><RefreshCw className="spin" size={28} /><h3>Loading departures</h3></> :
        <><MapPin size={33} /><h3>{unavailable ? 'Waiting for a connection' : 'No stops selected'}</h3>
          <button className="primary-button" onClick={onConfigure}>Customize your board <ArrowRight size={17} /></button></>}
    </div> : <>
      {axis && <TimelineAxis {...axis} />}
      {!signs && view === 'board' && <div className="board-columns" aria-hidden="true">
        <span>Line</span><span>Destination</span><span className="stop-label">Stop</span><span>Next</span><span>Then</span>
      </div>}
      {signs ? <div className="sign-grid"><Concourse stops={visible} {...{ config, now, online, onConfigure }} rides={props.rides} /></div> : <div className="departures">
        {visible.map((stop, index) => stop.card.provider_id === 'divvy'
          ? <div className="divvy-group board-divvy" key={stop.card.id}><Divvy {...props} card={stop.card} /></div>
          : <StopDisplay {...props} key={`${stop.card.id}-${index}`} stop={stop} axis={axis} fullWidth={panels.fullWidth.has(stop)} />)}
      </div>}
      {pages.length > 1 && <nav className="board-pagination" aria-label="Board pages">
        <button aria-label="Previous board page" onClick={() => setPage((current + pages.length - 1) % pages.length)}><ChevronLeft /></button>
        {pages.map((_, index) => <button key={index} className="page-dot" aria-label={`Board page ${index + 1}`} aria-current={current === index ? 'page' : undefined} onClick={() => setPage(index)} />)}
        <button aria-label="Next board page" onClick={() => setPage((current + 1) % pages.length)}><ChevronRight /></button>
        <span>{current + 1} / {pages.length}</span>
        <button aria-pressed={rotating} onClick={() => setRotating(value => !value)}>{rotating ? <Pause /> : <Play />}{rotating ? 'Pause rotation' : 'Auto-rotate'}</button>
      </nav>}
    </>}
  </section>;
}
