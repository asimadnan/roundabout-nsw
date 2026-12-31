import type { OsmData, OsmNode, OsmWay } from '../src/engine/types.ts';

export const LAT = -33.9, LON = 151.2;
const kx = 111320 * Math.cos((LAT * Math.PI) / 180), ky = 110574;
export const at = (x: number, y: number): [number, number] => [LON + x / kx, LAT + y / ky];
export const flat = () => 10;

/** Small map builder: points in metres, ways as lists of point names. */
export function map(points: Record<string, [number, number, Record<string, string>?]>, ways: [string, Record<string, string>][]): OsmData {
  const nodes = new Map<number, OsmNode>(), ids = new Map<string, number>();
  Object.entries(points).forEach(([k, [x, y, tags]], i) => {
    const [lon, lat] = at(x, y);
    ids.set(k, i + 1); nodes.set(i + 1, { id: i + 1, lat, lon, tags });
  });
  return { nodes, ways: ways.map(([list, tags], i): OsmWay => ({ id: i + 1, nodes: list.split(' ').map((n) => ids.get(n)!), tags })) };
}

/** A grid of residential streets, `size` metres apart. */
export function grid(n: number, size: number, tags: Record<string, string> = { highway: 'residential', sidewalk: 'both' }): OsmData {
  const pts: Record<string, [number, number]> = {}, ways: [string, Record<string, string>][] = [];
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) pts[`p${i}_${j}`] = [i * size, j * size];
  for (let i = 0; i < n; i++) {
    ways.push([Array.from({ length: n }, (_, j) => `p${i}_${j}`).join(' '), { ...tags, name: `Avenue ${i}` }]);
    ways.push([Array.from({ length: n }, (_, j) => `p${j}_${i}`).join(' '), { ...tags, name: `Street ${i}` }]);
  }
  return map(pts, ways);
}
