import { useMemo, useRef, useState } from 'react';
import type { LoopOption } from '../engine/types.ts';
import { COLOURS } from './format.ts';

const W = 340, H = 116, L = 34, R = 6, T = 14, B = 20;

/** Height along the route, with road crossings marked. Hovering shows the matching spot on the map. */
export function Profile({ option, onHover }: { option: LoopOption; onHover: (i: number | null) => void }) {
  const svg = useRef<SVGSVGElement>(null);
  const [index, setIndex] = useState<number | null>(null);
  const { x, y, line, ticks, kms, base } = useMemo(() => {
    const lo = Math.min(...option.elev), hi = Math.max(...option.elev);
    // Never zoom in past a 30 m range, so a flat route looks flat.
    const span = Math.max(30, hi - lo), step = span > 160 ? 50 : span > 60 ? 20 : 10;
    const base = Math.floor(lo / step) * step, top = Math.max(base + 30, Math.ceil(hi / step) * step);
    const x = (d: number) => L + (d / option.length) * (W - L - R), y = (e: number) => H - B - ((e - base) / (top - base)) * (H - T - B);
    const line = option.elev.map((e, i) => `${i ? 'L' : 'M'}${x(option.dist[i]).toFixed(1)} ${y(e).toFixed(1)}`).join('');
    const rows = Math.round((top - base) / step), ticks = Array.from({ length: rows + 1 }, (_, i) => base + i * step).filter((_, i) => rows < 5 || i % 2 === 0);
    const every = [0.5, 1, 2, 5, 10].find((k) => option.length / 1000 / k <= 5) ?? 10;
    const kms = Array.from({ length: Math.floor(option.length / 1000 / every + 0.02) + 1 }, (_, i) => i * every);
    return { x, y, line, ticks, kms, base };
  }, [option]);
  const pick = (clientX: number) => {
    const r = svg.current!.getBoundingClientRect(), d = (((clientX - r.left) / r.width) * W - L) / (W - L - R) * option.length;
    move(option.dist.findIndex((v) => v >= d) === -1 ? option.dist.length - 1 : Math.max(0, option.dist.findIndex((v) => v >= d)));
  };
  const move = (i: number | null) => { setIndex(i); onHover(i); };
  const roads = option.crossings.filter((c) => c.kind !== 'lane');
  return (
    <figure className="profile">
      <figcaption>Height above sea level <span>{index === null ? 'metres' : `${Math.round(option.elev[index])} m at ${(option.dist[index] / 1000).toFixed(1)} km`}</span></figcaption>
      <svg ref={svg} viewBox={`0 0 ${W} ${H}`} role="img" tabIndex={0}
        aria-label={`Height ranges from ${Math.round(Math.min(...option.elev))} to ${Math.round(Math.max(...option.elev))} metres, climbing ${Math.round(option.ascent)} metres in total.`}
        onPointerMove={(e) => pick(e.clientX)} onPointerDown={(e) => pick(e.clientX)} onPointerLeave={() => move(null)} onBlur={() => move(null)}
        onKeyDown={(e) => {
          const s = e.key === 'ArrowRight' ? 5 : e.key === 'ArrowLeft' ? -5 : 0;
          if (s) { e.preventDefault(); move(Math.min(option.dist.length - 1, Math.max(0, (index ?? 0) + s))); }
        }}>
        {ticks.map((t) => <g key={t}><line x1={L} x2={W - R} y1={y(t)} y2={y(t)} className="grid" /><text x={L - 6} y={y(t) + 3.5} textAnchor="end">{t}</text></g>)}
        {kms.map((k) => <text key={k} x={x(k * 1000)} y={H - 5} textAnchor={k ? 'middle' : 'start'}>{k ? k : '0 km'}</text>)}
        <path d={`${line}L${x(option.length)} ${y(base)}L${L} ${y(base)}Z`} fill={COLOURS[option.id]} opacity={0.12} />
        <path d={line} fill="none" stroke={COLOURS[option.id]} strokeWidth={2} strokeLinejoin="round" />
        {roads.map((c, i) => <line key={i} x1={x(c.dist)} x2={x(c.dist)} y1={y(base) - 6} y2={y(base)} className={`tick ${c.kind}`} />)}
        {index !== null && <g><line x1={x(option.dist[index])} x2={x(option.dist[index])} y1={T} y2={H - B} className="cursor" />
          <circle cx={x(option.dist[index])} cy={y(option.elev[index])} r={4.500} fill={COLOURS[option.id]} stroke="#fff" strokeWidth={2} /></g>}
      </svg>
    </figure>
  );
}
