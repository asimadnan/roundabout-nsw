import { DEFAULTS, weights, type Weights } from './priorities.ts';
import type { CrossingKind, ElevationAt, LngLat, Mode, OsmData } from './types.ts';
import {
  LANE, TERTIARY, UNCLASSIFIED, blocksStroller, crossingControl, crossingCost as baseCost, halfWidth, ignored, isRoundabout, ride, rideDirections,
  roadRank, usable, walkPath, walkSide, wayName,
} from './rules.ts';

/**
 * Turns OpenStreetMap ways into a routing graph that knows when you cross a road.
 *
 * Walking: every road junction becomes one vertex per street corner. Each side of a road joins
 * corner to corner for free, and moving between neighbouring corners means crossing the road
 * between them. Footpaths attach to the corner they arrive at. A lap of a block costs nothing.
 *
 * Cycling: every junction gets an arrival and departure vertex per road, joined by turns.
 * Left turns are free; crossing traffic to turn right, or crossing a road of equal or greater
 * importance, counts as a crossing.
 */
export interface Shape {
  /** Local metres east/north of the start: x0,y0,x1,y1,… */
  pts: Float32Array;
  length: number;
  /** Bridges and tunnels: height is interpolated between the ends. */
  level: boolean;
  path: boolean;
  confirmed: boolean;
  steps: boolean;
  /** Share of the shape on or right beside a busy road. */
  busy: number;
  noise: number;
  name: string;
  crossing?: { kind: CrossingKind; road: string };
  /** 20 m grid squares this shape passes through, for spotting repeated ground. */
  cells: Int32Array;
}

export interface Graph {
  size: number;
  x: Float32Array;
  y: Float32Array;
  start: number;
  arcFrom: Int32Array; arcTo: Int32Array; arcLen: Float32Array; arcCost: Float32Array; arcShape: Int32Array;
  /** 1 when the arc runs against its shape's point order. */
  arcFlip: Uint8Array;
  outOff: Int32Array; outArc: Int32Array; inOff: Int32Array; inArc: Int32Array;
  shapes: Shape[];
  toLngLat: (x: number, y: number) => LngLat;
}

export const CELL = 20;
export const cellId = (x: number, y: number) => (Math.floor(x / CELL) + 16384) * 32768 + Math.floor(y / CELL) + 16384;
const TAU = Math.PI * 2;
const mod = (a: number) => ((a % TAU) + TAU) % TAU;
/** Added cost per metre of being right beside a busy road. */
const NOISE: Record<string, number> = { tertiary: 0.15, secondary: 0.35, primary: 0.55, trunk: 0.7, motorway: 0.7 };
/** Metres of detour that each metre of climb or descent is worth. A loop has equal amounts of both. */
const CLIMB = { walk: 7, stroller: 9, bike: 9 };
/** Pushing a stroller: slopes above this grade cost extra, per metre of height beyond it. */
const STEEP = 0.06, STEEP_COST = 50;

interface Edge { a: number; b: number; ids: number[]; xy: number[]; tags: Record<string, string>; rank: number; length: number }
interface Arm { edge: number; end: 0 | 1; bearing: number; rank: number }

export function buildGraph(data: OsmData, mode: Mode, start: LngLat, distance: number, elevation: ElevationAt, want: Weights = weights(DEFAULTS)): Graph {
  // Refusing unsafe crossings doesn't depend on priorities: a null stays null.
  const crossingCost = (kind: CrossingKind, rank: number) => {
    const c = baseCost(kind, rank);
    return c === null ? null : c * (kind === 'signals' ? want.lights : want.crossings);
  };
  const quieter = (factor: number, noise: number) => 1 + (factor - 1 + noise) * want.quiet;
  const kx = 111320 * Math.cos((start[1] * Math.PI) / 180), ky = 110574;
  const pos = new Map<number, [number, number]>();
  for (const n of data.nodes.values()) pos.set(n.id, [(n.lon - start[0]) * kx, (n.lat - start[1]) * ky]);
  const toLngLat = (x: number, y: number): LngLat => [start[0] + x / kx, start[1] + y / ky];
  let ways = data.ways.filter((w) => !ignored(w.tags) && (roadRank(w.tags) >= 0 || usable(mode, w.tags))).map((w) => ({ ...w }));
  if (mode === 'stroller') {
    // Cut paths at stiles and narrow gates: each side gets its own end point, so nothing passes through.
    let end = -1e6;
    ways = ways.flatMap((w) => {
      if (roadRank(w.tags) >= 0 || !w.nodes.some((n) => blocksStroller(data.nodes.get(n)?.tags))) return [w];
      const parts: number[][] = [[]];
      for (const n of w.nodes) {
        if (!blocksStroller(data.nodes.get(n)?.tags)) { parts[parts.length - 1].push(n); continue; }
        pos.set(end, pos.get(n)!); parts[parts.length - 1].push(end--);
        pos.set(end, pos.get(n)!); parts.push([end--]);
      }
      return parts.filter((p) => p.length > 1).map((nodes) => ({ ...w, nodes }));
    });
  }

  // ---- Where the traffic is: grid squares within ~20 m of a busy surface road, by how unpleasant it is.
  const traffic = new Map<number, number>();
  for (const w of data.ways) {
    const noise = NOISE[(w.tags.highway ?? '').replace(/_link$/, '')];
    if (!noise || (w.tags.tunnel && w.tags.tunnel !== 'no')) continue;
    walkAlong(w.nodes.flatMap((n) => pos.get(n)!), 10, (x, y) => {
      for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
        const id = cellId(x + i * 16, y + j * 16);
        if ((traffic.get(id) ?? 0) < noise) traffic.set(id, noise);
      }
    });
  }

  const startNode = snapStart(ways, pos, mode, distance);

  // Places to turn around: at least one every `stretch` metres, even along a dead-straight promenade.
  const stretch = Math.min(150, Math.max(40, distance / 25));
  let made = -2; // -1 is the start
  for (const w of ways) {
    if (!usable(mode, w.tags)) continue;
    const nodes = [w.nodes[0]];
    for (let i = 1; i < w.nodes.length; i++) {
      const [ax, ay] = pos.get(w.nodes[i - 1])!, [bx, by] = pos.get(w.nodes[i])!, k = Math.floor(Math.hypot(bx - ax, by - ay) / (stretch * 1.5));
      for (let j = 1; j <= k; j++) { pos.set(made, [ax + ((bx - ax) * j) / (k + 1), ay + ((by - ay) * j) / (k + 1)]); nodes.push(made--); }
      nodes.push(w.nodes[i]);
    }
    w.nodes = nodes;
  }

  // ---- Split ways wherever they meet.
  const uses = new Map<number, number>([[startNode, 2]]);
  for (const w of ways) w.nodes.forEach((n, i) => uses.set(n, (uses.get(n) ?? 0) + (i === 0 || i === w.nodes.length - 1 ? 2 : 1)));
  const edges: Edge[] = [], arms = new Map<number, Arm[]>();
  for (const w of ways) {
    let from = 0, run = 0;
    for (let i = 1; i < w.nodes.length; i++) {
      const [px, py] = pos.get(w.nodes[i - 1])!, [qx, qy] = pos.get(w.nodes[i])!;
      run += Math.hypot(qx - px, qy - py);
      if (uses.get(w.nodes[i])! < 2 && run < stretch) continue;
      run = 0;
      const ids = w.nodes.slice(from, i + 1), xy = ids.flatMap((n) => pos.get(n)!);
      from = i;
      const length = lengthOf(xy);
      if (length < 0.05) continue;
      const e: Edge = { a: ids[0], b: ids[ids.length - 1], ids, xy, tags: w.tags, rank: roadRank(w.tags), length };
      for (const end of [0, 1] as const) {
        const n = end ? e.b : e.a;
        if (!arms.has(n)) arms.set(n, []);
        arms.get(n)!.push({ edge: edges.length, end, bearing: bearing(xy, end), rank: e.rank });
      }
      edges.push(e);
    }
  }
  for (const list of arms.values()) list.sort((p, q) => p.bearing - q.bearing);

  // ---- Output buffers.
  const vx: number[] = [], vy: number[] = [], shapes: Shape[] = [];
  const from: number[] = [], to: number[] = [], len: number[] = [], cost: number[] = [], shapeOf: number[] = [], flip: number[] = [];
  const vertex = (x: number, y: number) => (vx.push(x), vy.push(y), vx.length - 1);
  const arc = (a: number, b: number, c: number, s: number, f: 0 | 1) => {
    from.push(a); to.push(b); len.push(shapes[s].length); cost.push(c); shapeOf.push(s); flip.push(f);
  };
  const height = (x: number, y: number) => elevation(...toLngLat(x, y));
  /** Total up-and-down along a shape. */
  const climb = (xy: ArrayLike<number>, level: boolean): number => {
    const n = xy.length;
    let last = height(xy[0], xy[1]), total = 0;
    if (level) return Math.abs(height(xy[n - 2], xy[n - 1]) - last);
    walkAlong(xy, 20, (x, y) => { const h = height(x, y); total += Math.abs(h - last); last = h; });
    return total;
  };
  /** What the hills on a stretch of footpath cost. Steep bits stay unwelcome with a stroller even if hills are off. */
  const hilliness = (xy: number[], level: boolean): number => {
    const base = want.hills * CLIMB[mode] * climb(xy, level);
    if (mode !== 'stroller' || level) return base;
    let last = height(xy[0], xy[1]), px = xy[0], py = xy[1], excess = 0;
    walkAlong(xy, 20, (x, y) => { const h = height(x, y); excess += Math.max(0, Math.abs(h - last) - STEEP * Math.hypot(x - px, y - py)); last = h; px = x; py = y; });
    return base + Math.max(1, want.hills) * STEEP_COST * excess;
  };
  const addShape = (xy: number[], e: Edge, confirmed: boolean): number => {
    const cells = new Set<number>();
    cells.add(cellId(xy[0], xy[1]));
    walkAlong(xy, 8, (x, y) => cells.add(cellId(x, y)));
    const t = e.tags;
    let noise = 0, busy = 0;
    for (const c of cells) { const n = traffic.get(c) ?? 0; noise += n; if (n) busy++; }
    if (e.rank >= TERTIARY) busy = cells.size;
    // Short links that merely touch a busy road at one end aren't "beside" it.
    if (e.rank < TERTIARY && busy < cells.size * 0.5) { busy = 0; noise = 0; }
    shapes.push({
      pts: Float32Array.from(xy), length: Math.max(lengthOf(xy), 0.1), level: (!!t.bridge && t.bridge !== 'no') || (!!t.tunnel && t.tunnel !== 'no'),
      busy: busy / cells.size, noise: noise / cells.size, path: e.rank < 0, confirmed, steps: t.highway === 'steps', name: wayName(t), cells: Int32Array.from(cells),
    });
    return shapes.length - 1;
  };
  const addCrossing = (ax: number, ay: number, bx: number, by: number, kind: CrossingKind, road: string): number => {
    shapes.push({
      pts: Float32Array.of(ax, ay, bx, by), length: Math.max(Math.hypot(ax - bx, ay - by), 0.1), level: true, path: false, confirmed: true,
      steps: false, busy: 0, noise: 0, name: '', crossing: { kind, road }, cells: new Int32Array(0),
    });
    return shapes.length - 1;
  };

  /** Lights at the node itself, on a crossing path through it, or on a stop line just before the junction. */
  const control = (node: number, list: Arm[], roads: Arm[]): 'signals' | 'marked' | null => {
    const own = data.nodes.get(node)?.tags;
    if (own?.highway === 'traffic_signals') return 'signals';
    const found = [crossingControl(own), ...list.filter((a) => a.rank < 0).map((a) => crossingControl(edges[a.edge].tags))];
    if (found.includes('signals')) return 'signals';
    if (roads.length > 2) for (const a of roads) {
      const { ids, xy } = edges[a.edge];
      let d = 0;
      for (let i = 1; i < ids.length && d < 30; i++) {
        const k = a.end ? ids.length - 1 - i : i, p = a.end ? k + 1 : k - 1;
        d += Math.hypot(xy[2 * k] - xy[2 * p], xy[2 * k + 1] - xy[2 * p + 1]);
        if (d < 30 && data.nodes.get(ids[k])?.tags?.highway === 'traffic_signals') return 'signals';
      }
    }
    return found.includes('marked') ? 'marked' : null;
  };

  let startVertex = -1;
  if (mode !== 'bike') {
    const first = new Map<number, number>(), sectorOf = new Map<string, number>();
    // Where a path meets the end of a road, arriving and leaving are separate vertices (see below).
    const pathIn = new Map<string, number>(), pathOut = new Map<string, number>();
    for (const [node, list] of arms) {
      const roads = list.filter((a) => a.rank >= 0), k = roads.length, [x, y] = pos.get(node)!;
      const base = vx.length;
      first.set(node, base);
      if (k === 0) vertex(x, y);
      else if (k === 1) {
        // The end of a road: right kerb, then left kerb (looking away from the end). Stepping round
        // the tip to the other side is still crossing the road, but a path that carries on from the
        // end can be reached from either kerb. One-way links stop that path being used to dodge the crossing.
        const [r] = roads, w = halfWidth(r.rank), road = wayName(edges[r.edge].tags);
        for (const side of [1, -1]) vertex(x + Math.cos(r.bearing) * w * side, y - Math.sin(r.bearing) * w * side);
        const kind: CrossingKind = r.rank === LANE ? 'lane' : control(node, list, roads) ?? 'unmarked', c = crossingCost(kind, r.rank);
        if (c !== null) { const s = addCrossing(vx[base], vy[base], vx[base + 1], vy[base + 1], kind, road); arc(base, base + 1, c, s, 0); arc(base + 1, base, c, s, 1); }
        const paths = list.filter((a) => a.rank < 0);
        const free = (p: number, q: number) => { const s = addCrossing(vx[p], vy[p], vx[q], vy[q], 'lane', ''); delete shapes[s].crossing; arc(p, q, 0, s, 0); };
        for (const a of paths) { pathIn.set(`${a.edge}/${a.end}`, vertex(x, y)); pathOut.set(`${a.edge}/${a.end}`, vertex(x, y)); }
        for (const a of paths) {
          const i = pathIn.get(`${a.edge}/${a.end}`)!, o = pathOut.get(`${a.edge}/${a.end}`)!;
          for (const kerb of [base, base + 1]) { free(i, kerb); free(kerb, o); }
          for (const b of paths) if (b !== a) free(i, pathOut.get(`${b.edge}/${b.end}`)!);
        }
      } else for (let i = 0; i < k; i++) {
        const gap = mod(roads[(i + 1) % k].bearing - roads[i].bearing) || TAU, w = (halfWidth(roads[i].rank) + halfWidth(roads[(i + 1) % k].rank)) / 2;
        const d = Math.min(w / Math.max(Math.sin(gap / 2), 0.3), 2.5 * w), dir = roads[i].bearing + gap / 2;
        vertex(x + Math.sin(dir) * d, y + Math.cos(dir) * d);
      }
      roads.forEach((a, i) => sectorOf.set(`${a.edge}/${a.end}`, i));
      for (const a of list) if (a.rank < 0) {
        let i = roads.findLastIndex((r) => r.bearing <= a.bearing);
        if (i < 0) i = k - 1;
        sectorOf.set(`${a.edge}/${a.end}`, k < 2 ? 0 : i);
      }
      if (k < 2) continue;
      const ctl = control(node, list, roads);
      const cross = (i: number, r: Arm) => {
        const p = base + ((i - 1 + k) % k), q = base + i;
        const kind: CrossingKind = r.rank === LANE && ctl !== 'signals' ? 'lane' : ctl ?? 'unmarked';
        const c = crossingCost(kind, r.rank);
        if (c === null) return;
        const s = addCrossing(vx[p], vy[p], vx[q], vy[q], kind, wayName(edges[r.edge].tags));
        arc(p, q, c, s, 0); arc(q, p, c, s, 1);
      };
      if (k === 2) cross(1, roads[0].rank > roads[1].rank ? roads[0] : roads[1]);
      else roads.forEach((r, i) => cross(i, r));
    }
    edges.forEach((e, id) => {
      const ka = arms.get(e.a)!.filter((a) => a.rank >= 0).length, kb = arms.get(e.b)!.filter((a) => a.rank >= 0).length;
      const fa = first.get(e.a)!, fb = first.get(e.b)!, sa = sectorOf.get(`${id}/0`)!, sb = sectorOf.get(`${id}/1`)!;
      const link = (p: number, q: number, xy: number[], use: { factor: number; confirmed: boolean }, p2 = p, q2 = q) => {
        const pts = [...xy];
        pts[0] = vx[p]; pts[1] = vy[p]; pts[pts.length - 2] = vx[q]; pts[pts.length - 1] = vy[q];
        const s = addShape(pts, e, use.confirmed), c = shapes[s].length * quieter(use.factor, shapes[s].noise) + hilliness(xy, shapes[s].level);
        arc(p, q, c, s, 0); arc(q2, p2, c, s, 1); // p2, q2: return-direction vertices, where they differ
      };
      if (e.rank < 0) {
        const use = walkPath(e.tags, mode === 'stroller'), a = `${id}/0`, b = `${id}/1`;
        if (use) link(pathOut.get(a) ?? fa + sa, pathIn.get(b) ?? fb + sb, e.xy, use, pathIn.get(a), pathOut.get(b));
        return;
      }
      const w = halfWidth(e.rank);
      const right = walkSide(e.tags, 'right', mode === 'stroller'), left = walkSide(e.tags, 'left', mode === 'stroller');
      if (right) link(fa + sa, fb + (kb < 2 ? 1 : (sb - 1 + kb) % kb), offset(e.xy, w), right);
      if (left) link(fa + (ka < 2 ? 1 : (sa - 1 + ka) % ka), fb + sb, offset(e.xy, -w), left);
    });
    // Begin on the side of the road the person actually clicked.
    const roads = arms.get(startNode)!.filter((a) => a.rank >= 0), [sx, sy] = pos.get(startNode)!;
    const facing = mod(Math.atan2(-sx, -sy)), base = first.get(startNode)!;
    const reachable = new Set<number>();
    from.forEach((v, i) => { if (!shapes[shapeOf[i]].crossing) reachable.add(v); });
    const corners = roads.length === 1 ? 2 : Math.max(1, roads.length);
    let pick = roads.length === 0 ? 0 : roads.length === 1 ? (mod(facing - roads[0].bearing) < Math.PI ? 0 : 1) : roads.findLastIndex((r) => r.bearing <= facing);
    if (pick < 0) pick = corners - 1;
    for (let i = 0; i < corners && !reachable.has(base + pick); i++) pick = (pick + 1) % corners;
    startVertex = base + pick;
  } else {
    const inn = new Map<string, number>(), out = new Map<string, number>();
    const dirs = edges.map((e) => {
      const use = ride(e.tags);
      return use ? { ...rideDirections(e.tags), use } : null;
    });
    for (const [node, list] of arms) {
      const [x, y] = pos.get(node)!, roads = list.filter((a) => a.rank >= 0), key = (a: Arm) => `${a.edge}/${a.end}`;
      const usableArms = list.filter((a) => dirs[a.edge]);
      if (!usableArms.length) continue;
      if (!roads.length) {
        const v = vertex(x, y);
        for (const a of usableArms) { inn.set(key(a), v); out.set(key(a), v); }
        if (node === startNode) startVertex = v;
        continue;
      }
      const ctl = control(node, list, roads);
      for (const a of usableArms) {
        const d = dirs[a.edge]!;
        if (a.end ? d.forward : d.back) inn.set(key(a), vertex(x, y));
        if (a.end ? d.back : d.forward) out.set(key(a), vertex(x, y));
      }
      if (node === startNode) {
        startVertex = vertex(x, y);
        const s = addCrossing(x, y, x, y, 'lane', '');
        delete shapes[s].crossing;
        for (const a of usableArms) {
          if (out.has(key(a))) arc(startVertex, out.get(key(a))!, 0, s, 0);
          if (inn.has(key(a))) arc(inn.get(key(a))!, startVertex, 0, s, 0);
        }
      }
      let free = -1;
      for (const a of usableArms) for (const b of usableArms) {
        const p = inn.get(key(a)), q = out.get(key(b));
        if (p === undefined || q === undefined) continue;
        if (a === b) {
          // Turning around, for out-and-back rides: free on a path, a crossing on a quiet road, not done on a busy one.
          if (a.rank > UNCLASSIFIED) continue;
          const s = addCrossing(x, y, x, y, a.rank === LANE ? 'lane' : 'unmarked', wayName(edges[a.edge].tags));
          if (a.rank < 0) delete shapes[s].crossing;
          arc(p, q, a.rank < 0 ? 25 : 25 + (crossingCost('unmarked', a.rank) ?? 0), s, 0);
          continue;
        }
        const hit = rideConflict(a, b, roads, edges, ctl);
        if (!hit) {
          if (free < 0) { free = addCrossing(x, y, x, y, 'lane', ''); delete shapes[free].crossing; }
          arc(p, q, 0, free, 0);
          continue;
        }
        const c = crossingCost(hit.kind, hit.rank);
        if (c !== null) arc(p, q, c, addCrossing(x, y, x, y, hit.kind, wayName(edges[hit.edge].tags)), 0);
      }
    }
    edges.forEach((e, id) => {
      const d = dirs[id];
      if (!d) return;
      const s = addShape(e.xy, e, d.use.confirmed), c = shapes[s].length * quieter(d.use.factor, e.rank < TERTIARY ? shapes[s].noise : 0 /* riding factors already cover busy roads */) + want.hills * CLIMB.bike * climb(e.xy, shapes[s].level);
      const o0 = out.get(`${id}/0`), i1 = inn.get(`${id}/1`), o1 = out.get(`${id}/1`), i0 = inn.get(`${id}/0`);
      if (d.forward && o0 !== undefined && i1 !== undefined) arc(o0, i1, c, s, 0);
      if (d.back && o1 !== undefined && i0 !== undefined) arc(o1, i0, c, s, 1);
    });
  }

  const size = vx.length, m = from.length;
  const arcFrom = Int32Array.from(from), arcTo = Int32Array.from(to);
  const index = (ends: Int32Array) => {
    const off = new Int32Array(size + 1), list = new Int32Array(m);
    for (const v of ends) off[v + 1]++;
    for (let i = 0; i < size; i++) off[i + 1] += off[i];
    const at = off.slice();
    ends.forEach((v, i) => { list[at[v]++] = i; });
    return [off, list] as const;
  };
  const [outOff, outArc] = index(arcFrom), [inOff, inArc] = index(arcTo);
  return {
    size, x: Float32Array.from(vx), y: Float32Array.from(vy), start: startVertex, arcFrom, arcTo, arcLen: Float32Array.from(len),
    arcCost: Float32Array.from(cost), arcShape: Int32Array.from(shapeOf), arcFlip: Uint8Array.from(flip), outOff, outArc, inOff, inArc, shapes, toLngLat,
  };
}

/** Works out what a rider has to cross when going from road/path `a` to `b` at a junction. */
function rideConflict(a: Arm, b: Arm, roads: Arm[], edges: Edge[], ctl: 'signals' | 'marked' | null): { kind: CrossingKind; rank: number; edge: number } | null {
  const top = (list: Arm[]) => list.reduce((m, r) => (r.rank > m.rank ? r : m));
  const as = (r: Arm, kind: CrossingKind) => ({ kind: r.rank === LANE && kind !== 'signals' ? ('lane' as const) : kind, rank: r.rank, edge: r.edge });
  const others = roads.filter((r) => r !== a && r !== b), sweep = mod(b.bearing - a.bearing);
  const left = others.filter((r) => mod(r.bearing - a.bearing) < sweep), right = others.filter((r) => mod(r.bearing - a.bearing) >= sweep);
  const riding = a.rank >= 0 && b.rank >= 0;
  if (riding && !others.length) return null;
  if (!riding && a.rank < 0 && b.rank < 0) return left.length && right.length ? as(top(others), ctl ?? 'unmarked') : null;
  if (ctl === 'signals' && roads.length > 2) return as(top(roads), 'signals');
  if (riding) {
    const ra = isRoundabout(edges[a.edge].tags), rb = isRoundabout(edges[b.edge].tags);
    if (ra) return null;
    if (rb) return as(b, 'unmarked');
  }
  if (!left.length) return null;
  const straight = Math.abs(sweep - Math.PI) < 0.9;
  if (riding && straight) {
    if (!right.length) return null;
    const m = top(others);
    return m.rank >= Math.min(a.rank, b.rank) ? as(m, 'unmarked') : null;
  }
  return as(top(left), riding ? 'unmarked' : ctl ?? 'unmarked');
}

/** Adds a node on the nearest well-connected path and returns its id. */
function snapStart(ways: { id: number; nodes: number[]; tags: Record<string, string> }[], pos: Map<number, [number, number]>, mode: Mode, distance: number): number {
  const parent = new Map<number, number>();
  const find = (n: number): number => {
    let r = n;
    while (parent.get(r)! !== r) r = parent.get(r)!;
    while (n !== r) { const next = parent.get(n)!; parent.set(n, r); n = next; }
    return r;
  };
  const eligible = ways.filter((w) => usable(mode, w.tags));
  for (const w of eligible) for (const n of w.nodes) if (!parent.has(n)) parent.set(n, n);
  for (const w of eligible) for (let i = 1; i < w.nodes.length; i++) parent.set(find(w.nodes[i]), find(w.nodes[0]));
  const total = new Map<number, number>();
  for (const w of eligible) {
    const r = find(w.nodes[0]);
    total.set(r, (total.get(r) ?? 0) + lengthOf(w.nodes.flatMap((n) => pos.get(n)!)));
  }
  let best = { d: 400, way: null as (typeof ways)[number] | null, i: 0, x: 0, y: 0 };
  for (const w of eligible) {
    if (total.get(find(w.nodes[0]))! < distance * 0.9 || w.tags.footway === 'crossing') continue;
    for (let i = 1; i < w.nodes.length; i++) {
      const [ax, ay] = pos.get(w.nodes[i - 1])!, [bx, by] = pos.get(w.nodes[i])!, dx = bx - ax, dy = by - ay;
      const t = Math.min(1, Math.max(0, -(ax * dx + ay * dy) / (dx * dx + dy * dy || 1))), x = ax + t * dx, y = ay + t * dy, d = Math.hypot(x, y);
      if (d < best.d) best = { d, way: w, i, x, y };
    }
  }
  if (!best.way) throw new Error(`No connected ${mode === 'bike' ? 'cycling' : mode === 'stroller' ? 'stroller-friendly' : 'walking'} paths within 400 m of that point. Try a start point closer to a street or park.`);
  for (const n of [best.way.nodes[best.i - 1], best.way.nodes[best.i]]) {
    const [x, y] = pos.get(n)!;
    if (Math.hypot(x - best.x, y - best.y) < 1) return n;
  }
  pos.set(-1, [best.x, best.y]);
  best.way.nodes = [...best.way.nodes.slice(0, best.i), -1, ...best.way.nodes.slice(best.i)];
  return -1;
}

function lengthOf(xy: ArrayLike<number>): number {
  let d = 0;
  for (let i = 2; i < xy.length; i += 2) d += Math.hypot(xy[i] - xy[i - 2], xy[i + 1] - xy[i - 1]);
  return d;
}

/** Visits points every `step` metres along a line, always including the last one. */
export function walkAlong(xy: ArrayLike<number>, step: number, visit: (x: number, y: number) => void) {
  let left = step;
  for (let i = 2; i < xy.length; i += 2) {
    const ax = xy[i - 2], ay = xy[i - 1], dx = xy[i] - ax, dy = xy[i + 1] - ay, d = Math.hypot(dx, dy);
    let at = left;
    for (; at < d; at += step) visit(ax + (dx * at) / d, ay + (dy * at) / d);
    left = at - d;
  }
  visit(xy[xy.length - 2], xy[xy.length - 1]);
}

/** Direction (clockwise from north) a line leaves one of its ends, measured ~8 m out. */
function bearing(xy: number[], end: 0 | 1): number {
  const n = xy.length / 2, at = (i: number) => (end ? n - 1 - i : i), x0 = xy[2 * at(0)], y0 = xy[2 * at(0) + 1];
  let i = 1;
  while (i < n - 1 && Math.hypot(xy[2 * at(i)] - x0, xy[2 * at(i) + 1] - y0) < 8) i++;
  return mod(Math.atan2(xy[2 * at(i)] - x0, xy[2 * at(i) + 1] - y0));
}

/** Shifts a line sideways; positive is to the right of travel. */
function offset(xy: number[], w: number): number[] {
  const n = xy.length / 2, out: number[] = [];
  for (let i = 0; i < n; i++) {
    const p = Math.max(0, i - 1), q = Math.min(n - 1, i + 1);
    const dx = xy[2 * q] - xy[2 * p], dy = xy[2 * q + 1] - xy[2 * p + 1], d = Math.hypot(dx, dy) || 1;
    out.push(xy[2 * i] + (dy / d) * w, xy[2 * i + 1] - (dx / d) * w);
  }
  return out;
}
