import { useCallback, useEffect, useRef, useState } from 'react';
import type { LngLat, LoopOption, Mode, PlanRequest, WorkerMessage } from '../engine/types.ts';
import { COLOURS, MODES, gpx, km, minutes, plural } from './format.ts';
import type { Priorities } from '../engine/priorities.ts';
import { PrioritySliders, samePriorities, savedPriorities } from './PrioritySliders.tsx';
import { RouteMap, type Look } from './map.ts';
import { Profile } from './Profile.tsx';
import { suburbBoundary, type Suburb } from './suburbs.ts';
import { SuburbSearch } from './SuburbSearch.tsx';

const SHAPE = { loop: 'Loop', part: 'Loop with a shared stretch', return: 'Out and back' };
const DISTANCES: Record<Mode, number[]> = { walk: [2, 3, 5, 8, 10], stroller: [2, 3, 5, 8, 10], bike: [5, 10, 15, 20, 30] };
const LIMIT: Record<Mode, [number, number]> = { walk: [1, 15], stroller: [1, 15], bike: [2, 40] };
type Status = { kind: 'idle' } | { kind: 'busy'; label: string; fraction: number } | { kind: 'error'; message: string } | { kind: 'done'; notes: string[] };
const STAGE = { data: ['Downloading paths and terrain', 0, 0.45], graph: ['Working out where roads get crossed', 0.45, 0.05], search: ['Comparing routes', 0.5, 0.5] } as const;

export function App() {
  const el = useRef<HTMLDivElement>(null), panel = useRef<HTMLElement>(null), map = useRef<RouteMap | null>(null), worker = useRef<Worker | null>(null);
  const [suburb, setSuburb] = useState<Suburb | null>(null), [start, setStart] = useState<LngLat | null>(null);
  const [mode, setMode] = useState<Mode>('walk'), [distance, setDistance] = useState(5), [custom, setCustom] = useState('');
  const [status, setStatus] = useState<Status>({ kind: 'idle' }), [options, setOptions] = useState<LoopOption[]>([]), [chosen, setChosen] = useState<string | null>(null);
  const [look, setLook] = useState<Look>('map'), [relief, setRelief] = useState(2), [flying, setFlying] = useState(false), [located, setLocated] = useState('');
  const [priorities, setPriorities] = useState<Priorities>(savedPriorities), [used, setUsed] = useState<Priorities>(priorities), [tuning, setTuning] = useState(false);
  const [resultMode, setResultMode] = useState<Mode>('walk');

  const clear = useCallback(() => {
    worker.current?.terminate(); worker.current = null;
    setOptions([]); setChosen(null); setStatus({ kind: 'idle' });
  }, []);
  const place = useCallback((p: LngLat) => { clear(); setStart(p); }, [clear]);

  useEffect(() => {
    const m = new RouteMap(el.current!, { onPick: place, onRoute: setChosen, onFlyEnd: () => setFlying(false) });
    map.current = m;
    if (import.meta.env.DEV) (window as any).routeMap = m;
    const fit = () => {
      const r = panel.current!.getBoundingClientRect(), wide = innerWidth > 760;
      m.setCovered(wide ? r.right : 0, wide ? 0 : innerHeight - r.top);
    };
    const seen = new ResizeObserver(fit);
    seen.observe(panel.current!);
    return () => { seen.disconnect(); m.destroy(); worker.current?.terminate(); };
  }, [place]);
  useEffect(() => { map.current?.setStart(start); }, [start]);
  useEffect(() => { map.current?.setPicking(!!suburb && !options.length); }, [suburb, options]);
  const shown = useRef<LoopOption[]>([]);
  useEffect(() => { map.current?.showRoutes(options, chosen, options !== shown.current); shown.current = options; }, [options, chosen]);
  useEffect(() => { map.current?.setLook(look); }, [look]);
  useEffect(() => { map.current?.setRelief(relief); }, [relief]);

  const latest = useRef<Suburb | null>(null);
  const chooseSuburb = (s: Suburb) => {
    clear(); setSuburb(s); setStart(null); setLocated(''); latest.current = s;
    map.current?.showSuburb(s.bbox, null);
    suburbBoundary(s).then((g) => { if (latest.current === s) map.current?.showSuburb(s.bbox, g, false); });
  };
  const locate = () => {
    setLocated('Finding you…');
    navigator.geolocation.getCurrentPosition(({ coords: { longitude, latitude } }) => {
      if (longitude < 140.9 || longitude > 153.7 || latitude < -37.6 || latitude > -28.1) return setLocated('You’re outside NSW, so pick a point on the map instead.');
      setLocated(''); place([longitude, latitude]);
      map.current?.map.easeTo({ center: [longitude, latitude], zoom: 15.5 });
    }, () => setLocated('Location isn’t available. Click the map instead.'), { timeout: 10000 });
  };
  const switchMode = (m: Mode) => {
    if (m === mode) return;
    clear(); setMode(m);
    // Walking and stroller share distances, so keep the choice between those two.
    if ((m === 'bike') !== (mode === 'bike')) { setCustom(''); setDistance(m === 'bike' ? 10 : 5); }
  };
  const [min, max] = LIMIT[mode], customKm = Number(custom), badCustom = custom !== '' && !(customKm >= min && customKm <= max);

  const plan = () => {
    if (!start || badCustom) return;
    // Re-planning from the results keeps the current routes on screen until the new ones are ready.
    worker.current?.terminate();
    if (!options.length) clear();
    const w = new Worker(new URL('../engine/worker.ts', import.meta.url), { type: 'module' });
    worker.current = w;
    setStatus({ kind: 'busy', label: STAGE.data[0], fraction: 0 });
    w.onmessage = ({ data }: MessageEvent<WorkerMessage>) => {
      if (worker.current !== w) return;
      if (data.type === 'progress') { const [label, from, size] = STAGE[data.stage]; return setStatus({ kind: 'busy', label, fraction: from + size * data.fraction }); }
      w.terminate(); worker.current = null;
      if (data.type === 'error') return setStatus({ kind: 'error', message: data.message });
      // Put the pin where the route really starts, and say so if that's a noticeable move.
      const from = data.options[0].coords[0], moved = Math.hypot((from[0] - start[0]) * 111320 * Math.cos((start[1] * Math.PI) / 180), (from[1] - start[1]) * 110574);
      const notes = moved > 40 ? [`Your start was moved ${Math.round(moved / 10) * 10} m to the nearest usable path.`, ...data.notes] : data.notes;
      setStart(from); setUsed(priorities); setTuning(false); setResultMode(mode); setOptions(data.options); setChosen(data.options[0].id); setStatus({ kind: 'done', notes });
    };
    w.onerror = () => { if (worker.current === w) { worker.current = null; setStatus({ kind: 'error', message: 'The route finder stopped unexpectedly. Try again.' }); } };
    w.postMessage({ mode, start, distance: (custom ? customKm : distance) * 1000, priorities } satisfies PlanRequest);
  };
  const save = (o: LoopOption) => {
    const name = `${suburb?.name ?? 'NSW'} ${km(o.length)} km ${MODES[resultMode].trip} ${o.id}`, a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([gpx(o, name)], { type: 'application/gpx+xml' }));
    a.download = `${name.replace(/\s+/g, '-').toLowerCase()}.gpx`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  const busy = status.kind === 'busy', step = !suburb ? 'suburb' : !start ? 'start' : 'ready';

  return (
    <>
      <div ref={el} className="map" aria-label="3D map" />
      <aside ref={panel} className="panel">
        <header><img src="/icon.svg" alt="" width={34} height={34} /><h1>Roundabout</h1><p>Walks and rides that dodge roads and hills</p></header>
        {options.length > 0 ? <div className="summary">
          <p><b>{suburb?.name}</b><br />{MODES[resultMode].label}, about {(custom ? customKm : distance)} km</p>
          <button type="button" onClick={clear}>Change</button>
        </div> : <div className="form">
          <SuburbSearch value={suburb} onChoose={chooseSuburb} />
          {suburb && <div className={`start ${start ? 'set' : ''}`}>
            <p>{start ? 'Start is set. Drag the pin to move it.' : `Click the map where you’ll start in ${suburb.name}.`}</p>
            <button type="button" className="text" onClick={locate}>Use my location</button>
            {located && <p role="status">{located}</p>}
          </div>}
          <fieldset className="modes"><legend>Type of path</legend>
            {(['walk', 'stroller', 'bike'] as const).map((m) => <label key={m}><input type="radio" name="mode" checked={mode === m} onChange={() => switchMode(m)} /><span>{MODES[m].label}</span></label>)}
          </fieldset>
          <fieldset className="distances"><legend>Distance</legend>
            {DISTANCES[mode].map((d) => <label key={d}><input type="radio" name="distance" checked={!custom && distance === d} onChange={() => { setCustom(''); setDistance(d); }} /><span>{d} km</span></label>)}
            <label className="custom"><input type="number" inputMode="decimal" min={min} max={max} step={0.5} value={custom} placeholder="Other" aria-label="Other distance in kilometres" aria-invalid={badCustom}
              onChange={(e) => setCustom(e.target.value)} /></label>
          </fieldset>
          {badCustom && <p className="hint">Enter {min} to {max} km for {mode === 'bike' ? 'cycling' : 'walking'}.</p>}
          <PrioritySliders value={priorities} onChange={setPriorities} />
          <button type="button" className="go" disabled={step !== 'ready' || busy || badCustom} onClick={plan}>
            {step === 'suburb' ? 'Choose a suburb first' : step === 'start' ? 'Pick a start point' : 'Find routes'}</button>
        </div>}
        {options.length > 0 && <details className="tune" open={tuning} onToggle={(e) => setTuning(e.currentTarget.open)}>
          <summary>Adjust what matters</summary>
          <PrioritySliders value={priorities} onChange={setPriorities} />
          {!busy && <button type="button" className="go" disabled={samePriorities(priorities, used)} onClick={plan}>{samePriorities(priorities, used) ? 'Move a slider to update' : 'Update routes'}</button>}
        </details>}
        {status.kind === 'busy' && <div className="progress" role="status"><p>{status.label}…</p><div><i style={{ width: `${Math.max(4, status.fraction * 100)}%` }} /></div></div>}
        {status.kind === 'error' && <div className="error" role="alert"><p>{status.message}</p></div>}
        {options.length > 0 && <section className={`results ${busy ? 'stale' : ''}`} aria-label="Route options">
          {status.kind === 'done' && status.notes.map((n) => <p key={n} className="note">{n}</p>)}
          {options.map((o) => {
            const open = o.id === chosen;
            return <article key={o.id} className={open ? 'open' : ''} style={{ ['--c' as string]: COLOURS[o.id] }}>
              <button type="button" className="head" aria-expanded={open} onClick={() => setChosen(o.id)}>
                <b>{o.id}</b>
                <span className="big">{plural(o.roads, 'road crossing')}</span>
                <span className="sub">{SHAPE[o.shape]} · {km(o.length)} km</span>
                <span className="sub">{Math.round(o.ascent)} m climb · {minutes(o, resultMode)}</span>
                {o.tags.length > 0 && <span className="tags">{o.tags.map((t) => <em key={t}>{t}</em>)}</span>}
              </button>
              {open && <div className="detail">
                <Profile option={o} onHover={(i) => map.current?.setHover(i === null ? null : o.coords[i])} />
                <dl>
                  <div><dt>Traffic lights</dt><dd>{o.signals}</dd></div>
                  <div><dt>On paths, off the road</dt><dd>{Math.round((o.onPath / o.length) * 100)}%</dd></div>
                  <div><dt>Steepest stretch</dt><dd>{Math.round(o.maxGrade * 100)}%</dd></div>
                  <div><dt>Comes back the same way for</dt><dd>{o.retraced < 30 ? 'None of it' : o.retraced < 1000 ? `${Math.round(o.retraced / 10) * 10} m` : `${(o.retraced / 1000).toFixed(1)} km`}</dd></div>
                  <div><dt>On or beside a busy road</dt><dd>{Math.round((o.busy / o.length) * 100)}%</dd></div>
                  {o.lanes > 0 && <div><dt>Laneways and car park entries</dt><dd>{o.lanes}</dd></div>}
                  {(o.steps > 5 || resultMode === 'stroller') && <div><dt>Stairs</dt><dd>{o.steps > 5 ? `${Math.round(o.steps)} m` : 'None mapped'}</dd></div>}
                  {resultMode !== 'bike' && o.unconfirmed / o.length > 0.03 && <div><dt>Footpath not confirmed in map data</dt><dd>{Math.round((o.unconfirmed / o.length) * 100)}%</dd></div>}
                </dl>
                {o.via.length > 0 && <p className="via">Via {o.via.join(', ')}</p>}
                <div className="actions">
                  <button type="button" onClick={() => { if (flying) map.current?.stopFly(true); else { setFlying(true); map.current?.fly(o); } }}>{flying ? 'Stop' : 'Fly the route'}</button>
                  <button type="button" onClick={() => save(o)}>Save GPX</button>
                </div>
              </div>}
            </article>;
          })}
          <p className="hint">{resultMode === 'bike' ? 'Keeps to roads and shared paths, as adults can’t ride on footpaths in NSW. ' : resultMode === 'stroller' ? 'Leaves out stairs, stiles and rough ground that are on the map. ' : ''}Based on OpenStreetMap, so check conditions as you go.</p>
        </section>}
      </aside>
      <div className="view" role="group" aria-label="Map view">
        <div>{(['map', 'aerial'] as const).map((l) => <button key={l} type="button" aria-pressed={look === l} onClick={() => setLook(l)}>{l === 'map' ? 'Map' : 'Aerial'}</button>)}</div>
        <div><span>Hill height</span>{[1, 2, 3].map((n) => <button key={n} type="button" aria-pressed={relief === n} aria-label={`${n} times actual height`} onClick={() => setRelief(n)}>{n}×</button>)}</div>
      </div>
    </>
  );
}
