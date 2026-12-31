import { describe, expect, it } from 'vitest';
import { buildGraph } from '../src/engine/graph.ts';
import { findLoops, repeats } from '../src/engine/loops.ts';
import { DEFAULTS, weights, type Priorities } from '../src/engine/priorities.ts';
import { ride, walkPath, walkSide } from '../src/engine/rules.ts';
import { boxBlur, disagrees, fuse, N } from '../src/engine/dem.ts';
import { at, flat, grid, map } from './helpers.ts';
import type { Mode, OsmData } from '../src/engine/types.ts';

type Height = (a: number, b: number) => number;
/** Most tests are about loops, so they ask not to come back the same way unless they say otherwise. */
const plan = (d: OsmData, mode: Mode, x: number, y: number, dist: number, elev: Height = flat, p: Partial<Priorities> = {}) => {
  const want = weights({ ...DEFAULTS, retrace: 3, ...p });
  return findLoops(buildGraph(d, mode, at(x, y), dist, elev, want), dist, elev, want, undefined, 60);
};
const res = { highway: 'residential', sidewalk: 'both' };

describe('walking', () => {
  it('laps a block without crossing any road', () => {
    const [best] = plan(grid(5, 250), 'walk', 380, 495, 1000);
    expect(best.roads).toBe(0);
    expect(best.retraced).toBe(0);
    expect(Math.abs(best.length - 1000)).toBeLessThan(80);
  });

  it('crosses only as often as a two-block loop needs', () => {
    // 1,500 m around two 250 m blocks: the shared street meets the outline twice.
    const [best] = plan(grid(6, 250), 'walk', 380, 495, 1500);
    expect(best.roads).toBeLessThanOrEqual(2);
    expect(best.retraced).toBeLessThan(30);
  });

  it('lists the best match for the priorities first', () => {
    const scores = plan(grid(8, 180), 'walk', 500, 535, 2200).map((o) => o.score);
    expect(scores.length).toBeGreaterThan(1);
    expect(scores).toEqual([...scores].sort((a, b) => a - b));
  });

  it('starts and finishes at the chosen point', () => {
    for (const o of plan(grid(6, 200), 'walk', 330, 395, 1600)) {
      const [a, b] = [o.coords[0], o.coords.at(-1)!];
      expect(Math.hypot(a[0] - b[0], a[1] - b[1])).toBeLessThan(1e-6);
      expect(Math.hypot((a[0] - at(330, 395)[0]) * 92000, (a[1] - at(330, 395)[1]) * 110574)).toBeLessThan(12);
    }
  });

  // A ring path that meets a road at two points, p and q.
  const park = (road: Record<string, string>, node?: Record<string, string>) => map(
    { w: [-400, 0], p: [-200, 0, node], q: [200, 0, node], e: [400, 0], a: [-200, -200], b: [200, -200], c: [200, 200], d: [-200, 200] },
    [['w p q e', road], ['p a b q c d p', { highway: 'footway' }]]);

  it('counts one crossing each way for a path that crosses a road', () => {
    const street = park({ ...res, name: 'Mid Street' });
    const [o] = plan(street, 'walk', 0, -200, 1600, flat, { crossings: 3 });
    expect(o.roads).toBe(2);
    // With crossings as the top priority it laps the near side, along the near footpath, plus a there-and-back spur.
    const [near] = plan(street, 'walk', 0, -200, 1600, flat, { crossings: 4 });
    expect(near.roads).toBe(0);
    expect(Math.max(...near.coords.map((c) => c[1]))).toBeLessThan(at(0, 0)[1]);
    expect(o.crossings.every((c) => c.kind === 'unmarked' && c.road === 'Mid Street')).toBe(true);
  });

  it('recognises traffic lights from the crossing node', () => {
    const [o] = plan(park({ highway: 'primary', sidewalk: 'separate' }, { highway: 'crossing', crossing: 'traffic_signals' }), 'walk', 0, -200, 1600);
    expect(o.signals).toBe(2);
  });

  // A dead-end street whose two kerbs are joined by a path loop at the bottom; `tail` continues past the end.
  const deadEnd = (extra: [string, Record<string, string>][]) => map(
    { top: [0, 300], end: [0, 0], x: [-300, 300], y: [300, 300], a: [-300, -300], b: [300, -300], c: [0, -300] },
    [['x top y', { ...res, name: 'Main Street' }], ['top end', { ...res, name: 'Short Street' }], ...extra]);

  it('counts stepping round the end of a dead-end street as crossing it', () => {
    const g = buildGraph(deadEnd([]), 'walk', at(8, 150), 300, flat);
    const kinds = g.shapes.filter((s) => s.crossing?.road === 'Short Street').length;
    expect(kinds).toBeGreaterThan(0);
    // From one kerb, every way to the other kerb involves a crossing.
    const seen = new Set([g.start]), queue = [g.start];
    for (let v; (v = queue.pop()) !== undefined; ) for (let i = g.outOff[v]; i < g.outOff[v + 1]; i++) {
      const a = g.outArc[i];
      if (!g.shapes[g.arcShape[a]].crossing && !seen.has(g.arcTo[a])) { seen.add(g.arcTo[a]); queue.push(g.arcTo[a]); }
    }
    expect([...seen].some((v) => g.x[v] < -10 && g.y[v] < 100 && g.y[v] > -160)).toBe(false);
  });

  it('lets a path carry on from a dead end without a crossing', () => {
    const [o] = plan(deadEnd([['end c b y', { highway: 'footway' }]]), 'walk', 8, 150, 1800);
    expect(o.roads).toBe(0);
    expect(o.retraced).toBe(0);
  });

  it('refuses to cross an arterial where there is no crossing', () => {
    const found = plan(park({ highway: 'primary', sidewalk: 'separate' }), 'walk', 0, -200, 1600);
    expect(found.every((o) => o.roads === 0 && o.retraced > 200)).toBe(true); // only the near half, out and back
  });

  it('does not count a bridge or underpass as a crossing', () => {
    const d = map({ w: [-400, 0], e: [400, 0], p: [-200, -20], q: [200, -20], r: [200, 20], s: [-200, 20], a: [-200, -200], b: [200, -200], c: [200, 200], d: [-200, 200] },
      [['w e', { highway: 'primary' }], ['p a b q', { highway: 'footway' }], ['q r', { highway: 'footway', bridge: 'yes' }], ['r c d s', { highway: 'footway' }], ['s p', { highway: 'footway', tunnel: 'yes' }]]);
    expect(plan(d, 'walk', 0, -200, 1600)[0].roads).toBe(0);
  });

  it('takes the flat loop when crossings are equal', () => {
    const d = map({ s: [0, 0], a: [-300, 100], b: [-300, -100], c: [300, 100], d: [300, -100] },
      [['s a b s', { highway: 'footway', name: 'West' }], ['s c d s', { highway: 'footway', name: 'East' }]]);
    const hill = (lon: number) => Math.max(0, (at(0, 0)[0] - lon) * 92000 * 0.1);
    const [o] = plan(d, 'walk', 0, 0, 830, hill);
    expect(o.via).toEqual(['East']);
    expect(o.ascent).toBeLessThan(2);
  });
});

describe('cycling', () => {
  it('turns left around a block without counting crossings', () => {
    const [o] = plan(grid(5, 250, { highway: 'residential' }), 'bike', 380, 500, 1000);
    expect(o.roads).toBe(0);
    // Left turns only means travelling anticlockwise.
    const area = o.coords.reduce((s, [x, y], i) => { const [u, v] = o.coords[(i + 1) % o.coords.length]; return s + x * v - u * y; }, 0);
    expect(area).toBeGreaterThan(0);
  });

  it('respects one-way streets', () => {
    const ring = (way: string) => map({ a: [0, 0], b: [400, 0], c: [400, 400], d: [0, 400] }, [[way, { highway: 'residential', oneway: 'yes' }]]);
    const area = (o: { coords: [number, number][] }) => o.coords.reduce((s, [x, y], i) => { const [u, v] = o.coords[(i + 1) % o.coords.length]; return s + x * v - u * y; }, 0);
    expect(area(plan(ring('a b c d a'), 'bike', 200, 0, 1600)[0])).toBeGreaterThan(0);
    expect(area(plan(ring('a d c b a'), 'bike', 200, 0, 1600)[0])).toBeLessThan(0);
  });
});

describe('priorities', () => {
  // One long path with nothing else around: the only 1 km trip is out and back.
  const pier = map(Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`n${i}`, [i * 100, 0]])) as Record<string, [number, number]>,
    [[Array.from({ length: 12 }, (_, i) => `n${i}`).join(' '), { highway: 'cycleway', foot: 'designated' }]]);

  it.each(['walk', 'bike'] as const)('offers an out-and-back when that is what fits (%s)', (mode) => {
    const [o] = plan(pier, mode, 0, 0, 1000, flat, { retrace: 1 });
    expect(o.shape).toBe('return');
    expect(Math.abs(o.length - 1000)).toBeLessThan(110);
    expect(Math.abs(o.retraced - 500)).toBeLessThan(60);
  });

  it('never laps a small circuit to make up distance', () => {
    const ring = map({ a: [0, 0], b: [150, 0], c: [150, 150], d: [0, 150] }, [['a b c d a', { highway: 'footway' }]]);
    for (const o of plan(ring, 'walk', 0, 0, 640, flat, { retrace: 0 })) expect(o.length).toBeLessThan(720);
  });

  // West is flat but crosses a street twice; east climbs a hill with no crossings.
  const choice = map({ s: [0, 0], sw: [0, -10], a: [-150, 120], b: [-420, 120], c: [-420, -120], d: [-150, -120], e: [150, 120], f: [420, 120], g: [420, -120], h: [150, -120], n: [-150, 400], m: [-150, -400] },
    [['s a b c d s', { highway: 'footway' }], ['s e f g h s', { highway: 'footway' }], ['n a d m', { ...res, name: 'Cut Street' }]]);
  const eastHill: Height = (lon) => Math.max(0, (lon - at(100, 0)[0]) * 92000 * 0.12);
  const first = (p: Partial<Priorities>) => plan(choice, 'walk', 0, 0, 1180, eastHill, p)[0];

  it('trades crossings against hills the way the sliders say', () => {
    const flatFirst = first({ hills: 4, crossings: 0 }), streetFirst = first({ hills: 0, crossings: 4 });
    expect(flatFirst.ascent).toBeLessThan(5);
    expect(flatFirst.roads).toBeGreaterThan(0);
    expect(streetFirst.roads).toBe(0);
    expect(streetFirst.ascent).toBeGreaterThan(20);
  });

  it('never trades away safety: unprotected arterials stay off limits', () => {
    const d = map({ w: [-400, 0], p: [-200, 0], q: [200, 0], e: [400, 0], a: [-200, -200], b: [200, -200], c: [200, 200], d: [-200, 200] },
      [['w p q e', { highway: 'primary', sidewalk: 'separate' }], ['p a b q c d p', { highway: 'footway' }]]);
    for (const o of plan(d, 'walk', 0, -200, 1600, flat, { crossings: 0, lights: 0 })) expect(o.roads).toBe(0);
  });

  it('moves away from traffic when quiet matters most', () => {
    const d = map({ s: [0, 0], a: [-200, 200], b: [200, 200], c: [-200, -200], e: [200, -200], x: [-500, 215], y: [500, 215] },
      [['s a b s', { highway: 'footway' }], ['s c e s', { highway: 'footway' }], ['x y', { highway: 'primary', sidewalk: 'separate' }]]);
    expect(plan(d, 'walk', 0, 0, 960, flat, { quiet: 4 })[0].busy).toBe(0);
  });
});

describe('stroller', () => {
  // Two ways round from s: a short one with an obstacle on it (north) and a clear one (south).
  const choice = (north: Record<string, string>, gate?: Record<string, string>) => map(
    { s: [0, 0], a: [-150, 0], b: [-150, 200], c: [0, 200, gate], d: [150, 200], e: [150, 0], f: [150, -200], g: [-150, -200] },
    [['s a', { highway: 'footway' }], ['a b c d e', north], ['e s', { highway: 'footway' }], ['e f g a', { highway: 'footway' }]]);
  const north = (o: { coords: [number, number][] }) => Math.max(...o.coords.map((c) => c[1])) > at(0, 100)[1];

  it.each([['stairs', { highway: 'steps' }], ['sand', { highway: 'path', surface: 'sand' }], ['a path marked unsuitable for wheels', { highway: 'footway', wheelchair: 'no' }]])('never uses %s', (_, tags) => {
    const d = choice(tags as Record<string, string>);
    expect(plan(d, 'walk', 0, 0, 1000).some(north)).toBe(true);
    const routes = plan(d, 'stroller', 0, 0, 1000);
    expect(routes.length).toBeGreaterThan(0);
    expect(routes.some(north)).toBe(false);
  });

  it("doesn't pass through a stile, but does pass an ordinary gate", () => {
    const through = (gate: string) => plan(choice({ highway: 'footway' }, { barrier: gate }), 'stroller', 0, 0, 1000)
      .some((o) => o.coords.some((c, i) => i > 0 && Math.sign(o.coords[i - 1][0] - at(0, 0)[0]) * Math.sign(c[0] - at(0, 0)[0]) <= 0 && c[1] > at(0, 100)[1] && Math.max(...o.coords.map((p) => p[0])) > at(140, 0)[0]) && o.shape === 'loop' && o.length < 1100 && north(o));
    expect(through('stile')).toBe(false);
    expect(through('gate')).toBe(true);
  });

  it('stays off roads that have no footpath', () => {
    expect(walkSide({ highway: 'residential', sidewalk: 'no' }, 'left')).not.toBeNull();
    expect(walkSide({ highway: 'residential', sidewalk: 'no' }, 'left', true)).toBeNull();
    expect(walkSide({ highway: 'residential', sidewalk: 'both' }, 'left', true)).not.toBeNull();
  });

  it('goes around a steep hill even with hills switched off', () => {
    const d = choice({ highway: 'footway' }), ridge: Height = (lon, lat) => (lat > at(0, 0)[1] ? Math.max(0, 25 - Math.abs(lon - at(0, 0)[0]) * 92000 * 0.2) : 0);
    expect(north(plan(d, 'stroller', 0, 0, 1000, ridge, { hills: 0 })[0])).toBe(false);
  });
});

describe('rules', () => {
  it('keeps adults on bikes off ordinary footpaths in NSW', () => {
    expect(ride({ highway: 'footway' })).toBeNull();
    expect(ride({ highway: 'footway', bicycle: 'designated' })).not.toBeNull();
    expect(ride({ highway: 'trunk' })).toBeNull();
  });
  it('honours private access and sidewalk sides', () => {
    expect(walkPath({ highway: 'footway', access: 'private' })).toBeNull();
    expect(walkSide({ highway: 'secondary', sidewalk: 'left' }, 'right')).toBeNull();
    expect(walkSide({ highway: 'secondary', sidewalk: 'left' }, 'left')?.confirmed).toBe(true);
    expect(walkSide({ highway: 'residential', sidewalk: 'separate' }, 'left')).toBeNull();
  });
});

describe('measurements', () => {
  it('tells an out-and-back from laps of the same circuit', () => {
    const back = repeats([0, 0, 500, 0, 0, 0], 1000), ring = [0, 0, 250, 0, 250, 250, 0, 250, 0, 0];
    expect(back.repeated).toBeGreaterThan(800);
    expect(back.lapped).toBeLessThan(40);
    expect(repeats(ring, 1000)).toEqual({ repeated: 0, lapped: 0 });
    expect(repeats([...ring, ...ring.slice(2)], 2000).lapped).toBeGreaterThan(1500);
  });
  it('repairs a hole in one terrain source using the other two', () => {
    const truth = Float32Array.from({ length: N * N }, (_, i) => 40 + 10 * Math.sin((i % N) / 30));
    const srtm = truth.map((v) => v + 3);
    const holed = truth.map((v, i) => (i < (N * N) / 2 ? v - 15 : v));
    expect(disagrees(truth, srtm)).toBe(false);
    expect(disagrees(holed, srtm)).toBe(true);
    const fixed = fuse(holed, srtm, truth), mid = 60 * N + 120;
    expect(Math.abs(fixed[mid] - truth[mid])).toBeLessThan(0.5);
    // Tall buildings inflate SRTM alone: the two accurate models must win.
    const city = fuse(truth, truth.map((v) => v + 25), truth);
    expect(Math.abs(city[mid] - truth[mid])).toBeLessThan(0.01);
    expect(boxBlur(new Float32Array(N * N).fill(5), N, 4)[mid]).toBeCloseTo(5);
  });
});
