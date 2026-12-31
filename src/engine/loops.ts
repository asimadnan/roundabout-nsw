import { CELL, cellId, walkAlong, type Graph } from './graph.ts';
import { DEFAULTS, weights, type Weights } from './priorities.ts';
import type { Crossing, ElevationAt, LngLat, LoopOption } from './types.ts';

/**
 * Finds round trips of a target length with the lowest total "nuisance", weighted by the person's
 * priorities. A trip may be a loop, an out-and-back, or a mix, but never laps of the same circuit.
 *
 * For an outbound path P to some point A, two shortest-path searches (from A, and back from the
 * start) price every possible turning point B at once: P + A→B + B→start. That is repeated for
 * many A's spread around the start, then good loops are improved by keeping part of each one
 * and re-solving the remainder.
 */
const LAPPED = 8;       // cost per metre of going round again: same ground, same direction, or a third time
const OFF_TARGET = 3;   // cost per metre away from the requested distance
const NEAR_START = 60;  // the first few metres out of the door may be reused

interface Tree { cost: Float64Array; len: Float32Array; via: Int32Array }
interface Loop { arcs: number[]; length: number; score: number; repeated: number; cells: Set<number> }
const isLoop = (l: Loop) => l.repeated < l.length * 0.25;

class Heap {
  private keys = new Float64Array(1024);
  private ids = new Int32Array(1024);
  size = 0;
  push(key: number, id: number) {
    if (this.size === this.keys.length) {
      const k = new Float64Array(this.size * 2), v = new Int32Array(this.size * 2);
      k.set(this.keys); v.set(this.ids); this.keys = k; this.ids = v;
    }
    let i = this.size++;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.keys[p] <= key) break;
      this.keys[i] = this.keys[p]; this.ids[i] = this.ids[p]; i = p;
    }
    this.keys[i] = key; this.ids[i] = id;
  }
  top = 0;
  pop(): number {
    const id = this.ids[0];
    this.top = this.keys[0];
    const n = --this.size, key = this.keys[n], v = this.ids[n];
    let i = 0;
    for (;;) {
      let c = 2 * i + 1;
      if (c >= n) break;
      if (c + 1 < n && this.keys[c + 1] < this.keys[c]) c++;
      if (this.keys[c] >= key) break;
      this.keys[i] = this.keys[c]; this.ids[i] = this.ids[c]; i = c;
    }
    this.keys[i] = key; this.ids[i] = v;
    return id;
  }
}

export class LoopFinder {
  private heap = new Heap();
  /** Extra cost per shape for reusing ground, on the way out and on the way back. */
  private extraOut: Float32Array;
  private extraBack: Float32Array;
  private touched: number[] = [];
  private cellShapes = new Map<number, number[]>();
  private g: Graph;
  private target: number;
  private retrace: number;

  constructor(g: Graph, target: number, retrace: number) {
    this.retrace = retrace;
    this.g = g;
    this.target = target;
    this.extraOut = new Float32Array(g.shapes.length);
    this.extraBack = new Float32Array(g.shapes.length);
    g.shapes.forEach((s, i) => { for (const c of s.cells) { const l = this.cellShapes.get(c); if (l) l.push(i); else this.cellShapes.set(c, [i]); } });
  }

  /**
   * Cheapest paths from `root` (or to it, when `reverse`), ignoring places from which `toward`
   * can't be reached within the remaining distance.
   */
  private search(root: number, reverse: boolean, toward: number, used: number, goal = -1): Tree {
    const { g, heap } = this, extra = reverse ? this.extraBack : this.extraOut, limit = this.target * 1.12 - used, tx = g.x[toward], ty = g.y[toward];
    const cost = new Float64Array(g.size).fill(Infinity), len = new Float32Array(g.size), via = new Int32Array(g.size).fill(-1);
    const off = reverse ? g.inOff : g.outOff, list = reverse ? g.inArc : g.outArc, next = reverse ? g.arcFrom : g.arcTo;
    cost[root] = 0; heap.size = 0; heap.push(0, root);
    while (heap.size) {
      const v = heap.pop();
      if (heap.top > cost[v]) continue;
      if (v === goal) break;
      for (let i = off[v]; i < off[v + 1]; i++) {
        const a = list[i], w = next[a], l = len[v] + g.arcLen[a];
        if (l + Math.hypot(g.x[w] - tx, g.y[w] - ty) > limit) continue;
        const c = cost[v] + g.arcCost[a] + extra[g.arcShape[a]];
        if (c < cost[w]) { cost[w] = c; len[w] = l; via[w] = a; heap.push(c, w); }
      }
    }
    return { cost, len, via };
  }

  private path(t: Tree, v: number, reverse: boolean): number[] {
    const out: number[] = [];
    while (t.via[v] >= 0) { out.push(t.via[v]); v = reverse ? this.g.arcTo[t.via[v]] : this.g.arcFrom[t.via[v]]; }
    return reverse ? out : out.reverse();
  }

  /**
   * Prices ground already used by the fixed parts of a trip. Coming home along the way out (or
   * heading out along the way home) costs `retrace`; anything that would mean covering ground in
   * the same direction again, or a third time, costs the full `LAPPED`.
   */
  private avoid(head: number[], tail: number[]) {
    const { g } = this, sx = g.x[g.start], sy = g.y[g.start], again = Math.max(LAPPED, this.retrace);
    for (const s of this.touched) this.extraOut[s] = this.extraBack[s] = 0;
    this.touched = [];
    const cover = (arcs: number[]) => {
      const cells = new Set<number>(), hits = new Map<number, number>();
      for (const a of arcs) walkAlong(g.shapes[g.arcShape[a]].pts, 10, (x, y) => {
        if (Math.hypot(x - sx, y - sy) < NEAR_START) return;
        for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) cells.add(cellId(x + i * CELL * 0.8, y + j * CELL * 0.8));
      });
      for (const c of cells) for (const s of this.cellShapes.get(c) ?? []) hits.set(s, (hits.get(s) ?? 0) + 1);
      return hits;
    };
    const before = cover(head), after = cover(tail);
    for (const s of new Set([...before.keys(), ...after.keys()])) {
      // Brushing past at a corner is fine; running alongside is not.
      const { cells, length } = g.shapes[s], metres = Math.max(0, length - 12) / cells.length;
      const h = (before.get(s) ?? 0) * metres, t = (after.get(s) ?? 0) * metres, twice = Math.min(h, t) * again;
      this.extraOut[s] = Math.max(twice, h * again, t * this.retrace);
      this.extraBack[s] = Math.max(twice, t * again, h * this.retrace);
      this.touched.push(s);
    }
  }

  private evaluate(arcs: number[]): Loop {
    const { g } = this;
    let cost = 0, length = 0;
    const cells = new Set<number>();
    for (const a of arcs) { cost += g.arcCost[a]; length += g.arcLen[a]; for (const c of g.shapes[g.arcShape[a]].cells) cells.add(c); }
    const line = outline(g, arcs), { repeated, lapped } = repeats(line, length);
    // 1 for a circle, near 0 for a loop folded up and down neighbouring streets. A long rectangle is ~0.5.
    const round = (4 * Math.PI * enclosed(line)) / (length * length);
    cost += Math.min(0.2, this.retrace * 0.032) * length * Math.max(0, 1 - round / 0.4);
    const off = Math.abs(length - this.target);
    return { arcs, length, repeated, cells, score: cost + repeated * this.retrace + lapped * LAPPED + off * OFF_TARGET + Math.max(0, off - this.target * 0.06) * 12 };
  }

  private lengthOf(arcs: number[]): number {
    let d = 0;
    for (const a of arcs) d += this.g.arcLen[a];
    return d;
  }

  /** Best loops that begin with `head` and end with `tail`, with everything between re-solved. */
  private complete(head: number[], tail: number[], keep: number): Loop[] {
    const { g, target } = this, used = this.lengthOf(head) + this.lengthOf(tail);
    const from = head.length ? g.arcTo[head[head.length - 1]] : g.start, to = tail.length ? g.arcFrom[tail[0]] : g.start;
    this.avoid(head, tail);
    const out = this.search(from, false, to, used), back = this.search(to, true, from, used);
    const best = new Map<number, { v: number; c: number }>(); // one turning point per ~100 m square
    for (let v = 0; v < g.size; v++) {
      const c0 = out.cost[v] + back.cost[v];
      if (c0 === Infinity) continue;
      const off = Math.abs(used + out.len[v] + back.len[v] - target);
      if (off > target * 0.12) continue;
      const c = c0 + off * OFF_TARGET + Math.max(0, off - target * 0.06) * 12, key = cellId(g.x[v] / 5, g.y[v] / 5), b = best.get(key);
      if (!b || c < b.c) best.set(key, { v, c });
    }
    const picks = [...best.values()].sort((a, b) => a.c - b.c).slice(0, Math.max(12, keep));
    const loops = picks.map(({ v }) => this.evaluate([...head, ...this.path(out, v, false), ...this.path(back, v, true), ...tail])).sort((a, b) => a.score - b.score);
    // The two halves are priced independently and may share ground: re-solve the way home around the way out.
    for (const { v } of [picks[0], picks[8]].filter(Boolean)) {
      const outward = [...head, ...this.path(out, v, false)];
      this.avoid(outward, tail);
      const home = this.search(to, true, v, this.lengthOf(outward) + this.lengthOf(tail), v);
      if (home.cost[v] < Infinity) loops.push(this.evaluate([...outward, ...this.path(home, v, true), ...tail]));
    }
    return loops.sort((a, b) => a.score - b.score).slice(0, keep);
  }

  /** `rounds` caps the improvement phase; `budgetMs` is a safety limit for very large areas. */
  find(progress: (f: number) => void, rounds = 700, budgetMs = 12000): Loop[] {
    const { g, target } = this, t0 = Date.now(), late = (share: number) => Date.now() - t0 > budgetMs * share;
    this.avoid([], []);
    const tree = this.search(g.start, false, g.start, 0);
    // Outbound points: the cheapest place in each direction and distance band.
    const anchors = new Map<string, { v: number; c: number }>(), bands = [0.12, 0.2, 0.3, 0.42];
    for (let v = 0; v < g.size; v++) {
      const f = tree.len[v] / target;
      if (tree.cost[v] === Infinity || f < bands[0] || f >= 0.5) continue;
      const dir = Math.floor(((Math.atan2(g.x[v] - g.x[g.start], g.y[v] - g.y[g.start]) / (2 * Math.PI) + 1) % 1) * 14);
      const key = `${dir}/${bands.findLastIndex((b) => f >= b)}`, c = tree.cost[v] / tree.len[v], b = anchors.get(key);
      if (!b || c < b.c) anchors.set(key, { v, c });
    }
    const order = [...anchors.values()].sort((a, b) => a.c - b.c);
    let pool: Loop[] = this.complete([], [], 24); // these are the best pure out-and-backs
    for (let i = 0; i < order.length && !late(0.5); i++) {
      pool.push(...this.complete(this.path(tree, order[i].v, false), [], 6));
      if (i % 4 === 0) progress((0.3 * i) / order.length);
    }
    // Improve: cut a random stretch out of a good loop and find the best replacement. Several
    // clearly different loops are worked on in turn so the final options stay varied.
    let seed = 7;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    for (let i = 0; i < rounds && !late(1); i++) {
      if (i % 12 === 0) {
        const lead = distinct(pool, 5, 0.5), ring = pool.filter(isLoop).sort((a, b) => a.score - b.score)[0];
        if (ring && !lead.includes(ring)) lead.push(ring); // keep a true loop in play to offer as a choice
        pool = [...lead, ...distinct(pool, 20, 0.85).filter((l) => !lead.includes(l))];
        this.leaders = lead.length;
        progress(0.3 + (0.7 * i) / rounds);
      }
      if (!pool.length) break;
      const loop = pool[i % 3 === 2 ? Math.floor(random() * Math.min(pool.length, 20)) : i % this.leaders];
      const size = (0.25 + 0.6 * random()) * loop.length, begin = random() * (loop.length - size);
      let d = 0, a = 0;
      while (a < loop.arcs.length && d < begin) d += g.arcLen[loop.arcs[a++]];
      let b = a;
      while (b < loop.arcs.length && d < begin + size) d += g.arcLen[loop.arcs[b++]];
      pool.push(...this.complete(loop.arcs.slice(0, a), loop.arcs.slice(b), 2));
    }
    return pool.sort((a, b) => a.score - b.score);
  }
  private leaders = 1;
}

/** Share of the smaller loop's ground that both loops use. */
function shared(a: Loop, b: Loop): number {
  const [s, l] = a.cells.size < b.cells.size ? [a.cells, b.cells] : [b.cells, a.cells];
  let n = 0;
  for (const c of s) if (l.has(c)) n++;
  return n / Math.max(1, s.size);
}

function distinct(loops: Loop[], max: number, limit: number): Loop[] {
  const out: Loop[] = [];
  for (const l of [...loops].sort((a, b) => a.score - b.score)) {
    if (out.length === max) break;
    if (out.every((o) => shared(o, l) < limit)) out.push(l);
  }
  return out;
}

function outline(g: Graph, arcs: number[]): number[] {
  const xy: number[] = [];
  const add = (x: number, y: number) => {
    const n = xy.length;
    if (!n || Math.hypot(xy[n - 2] - x, xy[n - 1] - y) > 0.05) xy.push(x, y);
  };
  for (const a of arcs) {
    const p = g.shapes[g.arcShape[a]].pts, n = p.length / 2;
    for (let i = 0; i < n; i++) { const k = g.arcFlip[a] ? n - 1 - i : i; add(p[2 * k], p[2 * k + 1]); }
  }
  return xy;
}

function enclosed(xy: number[]): number {
  let a = 0;
  for (let i = 0, n = xy.length; i < n; i += 2) { const j = (i + 2) % n; a += xy[i] * xy[j + 1] - xy[j] * xy[i + 1]; }
  return Math.abs(a) / 2;
}

/**
 * Ground a round trip covers more than once, in metres walked. `repeated` is every metre within
 * ~15 m of another part of the trip; `lapped` is the part that isn't simply the way back: passed
 * again in the same direction, or for a third time.
 */
export function repeats(xy: number[], total: number): { repeated: number; lapped: number } {
  const step = 10, px: number[] = [], py: number[] = [], grid = new Map<number, number[]>();
  if (xy.length < 4) return { repeated: 0, lapped: 0 };
  walkAlong(xy, step, (x, y) => {
    const id = cellId(x, y), l = grid.get(id);
    if (l) l.push(px.length); else grid.set(id, [px.length]);
    px.push(x); py.push(y);
  });
  const n = px.length, gap = Math.min(9, Math.floor(total / step / 4));
  const apart = (i: number, j: number) => { const d = Math.abs(i - j); return Math.min(d, n - d); };
  const heading = (i: number) => Math.atan2(px[(i + 1) % n] - px[(i + n - 1) % n], py[(i + 1) % n] - py[(i + n - 1) % n]);
  let repeated = 0, lapped = 0;
  for (let i = 0; i < n; i++) {
    let first = -1, lap = false;
    for (let a = -1; a <= 1 && !lap; a++) for (let b = -1; b <= 1 && !lap; b++)
      for (const j of grid.get(cellId(px[i] + a * CELL, py[i] + b * CELL)) ?? []) {
        if (i === j || Math.hypot(px[i] - px[j], py[i] - py[j]) >= 15) continue;
        // Neighbouring points are just the same stretch, unless the route has doubled back.
        const turn = Math.cos(heading(i) - heading(j));
        if (apart(i, j) <= gap && turn > -0.8) continue;
        if (first < 0) first = j;
        if (apart(first, j) > gap || turn > 0.8) { lap = true; break; }
      }
    if (first >= 0) repeated++;
    if (lap) lapped++;
  }
  return { repeated: Math.min(total, repeated * step), lapped: lapped * step };
}

/** Heights along the loop, smoothed, plus total climb ignoring wobbles under a metre. */
function profile(g: Graph, arcs: number[], elevation: ElevationAt) {
  const xs: number[] = [], ys: number[] = [], raw: number[] = [], dist: number[] = [];
  const h = (x: number, y: number) => elevation(...g.toLngLat(x, y));
  const add = (x: number, y: number, z: number) => {
    const n = xs.length, d = n ? Math.hypot(xs[n - 1] - x, ys[n - 1] - y) : 0;
    if (n && d < 0.05) return;
    xs.push(x); ys.push(y); raw.push(z); dist.push(n ? dist[n - 1] + d : 0);
  };
  for (const a of arcs) {
    const s = g.shapes[g.arcShape[a]], n = s.pts.length / 2, xy: number[] = [];
    for (let i = 0; i < n; i++) { const k = g.arcFlip[a] ? n - 1 - i : i; xy.push(s.pts[2 * k], s.pts[2 * k + 1]); }
    const z0 = h(xy[0], xy[1]), z1 = h(xy[2 * n - 2], xy[2 * n - 1]);
    add(xy[0], xy[1], z0);
    let run = 0;
    for (let i = 1; i < n; i++) {
      const ax = xy[2 * i - 2], ay = xy[2 * i - 1], dx = xy[2 * i] - ax, dy = xy[2 * i + 1] - ay, d = Math.hypot(dx, dy), k = Math.max(1, Math.ceil(d / 10));
      for (let j = 1; j <= k; j++) {
        const x = ax + (dx * j) / k, y = ay + (dy * j) / k;
        add(x, y, s.level ? z0 + ((z1 - z0) * (run + (d * j) / k)) / s.length : h(x, y));
      }
      run += d;
    }
  }
  const elev = raw.map((_, i) => {
    let sum = 0, weight = 0;
    for (let j = i; j >= 0 && dist[i] - dist[j] < 40; j--) { const w = 40 - (dist[i] - dist[j]); sum += raw[j] * w; weight += w; }
    for (let j = i + 1; j < raw.length && dist[j] - dist[i] < 40; j++) { const w = 40 - (dist[j] - dist[i]); sum += raw[j] * w; weight += w; }
    return sum / weight;
  });
  let ascent = 0, low = elev[0] ?? 0, high = low, up = true;
  for (const e of elev) {
    if (up) { if (e > high) high = e; else if (high - e > 1) { ascent += high - low; low = e; up = false; } }
    else if (e < low) low = e; else if (e - low > 1) { high = e; up = true; }
  }
  if (up) ascent += high - low;
  let maxGrade = 0;
  for (let i = 0, j = 0; i < elev.length; i++) {
    while (j < elev.length - 1 && dist[j] - dist[i] < 50) j++;
    if (dist[j] - dist[i] >= 50) maxGrade = Math.max(maxGrade, Math.abs(elev[j] - elev[i]) / (dist[j] - dist[i]));
  }
  return { coords: xs.map((x, i): LngLat => g.toLngLat(x, ys[i])), dist, elev, ascent, maxGrade };
}

function describe(g: Graph, loop: Loop, elevation: ElevationAt): LoopOption {
  const crossings: Crossing[] = [], names = new Map<string, number>();
  let d = 0, onPath = 0, unconfirmed = 0, steps = 0, busy = 0;
  for (const a of loop.arcs) {
    const s = g.shapes[g.arcShape[a]];
    if (s.crossing) {
      const last = crossings.at(-1), { kind, road } = s.crossing;
      // Two halves of a divided road, or one intersection crossed in two stages, is one stop.
      const same = last && d - last.dist < 35 && (last.road === road || (last.kind === 'signals' && kind === 'signals'));
      if (same) last.dist = d;
      else crossings.push({ at: g.toLngLat((s.pts[0] + s.pts[2]) / 2, (s.pts[1] + s.pts[3]) / 2), kind, road, dist: d });
    } else {
      if (s.path) onPath += s.length;
      busy += s.length * s.busy;
      if (!s.confirmed) unconfirmed += s.length;
      if (s.steps) steps += s.length;
      if (!/^(footpath|laneway|path|cycleway|pedestrian|local street|steps|track)$/.test(s.name)) names.set(s.name, (names.get(s.name) ?? 0) + s.length);
    }
    d += s.length;
  }
  const p = profile(g, loop.arcs, elevation), count = (k: string) => crossings.filter((c) => c.kind === k).length;
  return {
    ...p, id: '', length: p.dist.at(-1) ?? 0, crossings, signals: count('signals'), roads: crossings.length - count('lane'), lanes: count('lane'),
    retraced: loop.repeated / 2, shape: isLoop(loop) ? 'loop' : loop.repeated > loop.length * 0.8 ? 'return' : 'part', busy, onPath, unconfirmed, steps, via: [...names].filter(([n]) => n).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([n]) => n), score: loop.score, tags: [],
  };
}

export function findLoops(g: Graph, target: number, elevation: ElevationAt, want: Weights = weights(DEFAULTS), progress: (f: number) => void = () => {}, rounds?: number): LoopOption[] {
  const pool = new LoopFinder(g, target, want.retrace).find(progress, rounds);
  let picks = distinct(pool, 3, 0.5);
  if (picks.length < 3) picks = distinct(pool, 3, 0.7);
  if (picks.length && !picks.some(isLoop)) {
    const ring = pool.find((l) => isLoop(l) && picks.slice(0, 2).every((o) => shared(o, l) < 0.8));
    if (ring) picks = [...picks.slice(0, 2), ring];
  }
  // Best match for the chosen priorities first.
  const options = picks.sort((a, b) => a.score - b.score).map((l, i) => ({ ...describe(g, l, elevation), id: 'ABC'[i] }));
  if (options.length > 1) {
    const award = (tag: string, value: (o: LoopOption) => number) => {
      const best = Math.min(...options.map(value)), winners = options.filter((o) => value(o) === best);
      if (winners.length === 1) winners[0].tags.push(tag);
    };
    award('Fewest crossings', (o) => o.roads);
    award('Flattest', (o) => Math.round(o.ascent));
    award('Quietest', (o) => Math.round((o.busy / o.length) * 20));
  }
  return options;
}
