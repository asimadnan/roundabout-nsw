// Runs the real engine on live data without a browser:
//   node scripts/try-area.ts walk 151.1800 -33.8960 5000
import { readFile, writeFile } from 'node:fs/promises';
import sharp from 'sharp';
import { DEM_ZOOM, applyFixes, disagrees, fuse, sampler, tileX, tileY } from '../src/engine/dem.ts';
import { buildGraph } from '../src/engine/graph.ts';
import { findLoops } from '../src/engine/loops.ts';
import { overpassQuery, parseOverpass, searchRadius } from '../src/engine/osm.ts';
import { DEFAULTS, weights } from '../src/engine/priorities.ts';
import { cached, grab, lidarTile, nswTile, srtmTile } from './terrain.ts';
import type { Mode } from '../src/engine/types.ts';

const [mode, lon, lat, dist] = [process.argv[2] as Mode, Number(process.argv[3]), Number(process.argv[4]), Number(process.argv[5])];
const cache = new URL('../.cache/', import.meta.url), pub = new URL('../public/', import.meta.url);
const index: Record<string, number> = JSON.parse(await readFile(new URL('terrain-fixes.json', pub), 'utf8').catch(() => '{}'));
const fixes = Object.keys(index).length ? { index, channels: 3, px: await sharp(await readFile(new URL('terrain-fixes.png', pub)), { limitInputPixels: false }).removeAlpha().raw().toBuffer() } : null;
async function tile(z: number, x: number, y: number) {
  const l = await lidarTile(z, x, y), slot = index[`${x}/${y}`];
  if (fixes && slot !== undefined) return { h: applyFixes(l, fixes, z, x, y), src: slot < 0 ? 'lidar' : 'fixed' };
  const s = await srtmTile(z, x, y);
  if (!disagrees(l, s)) return { h: l, src: 'lidar' };
  try { return { h: fuse(l, s, await nswTile(z, x, y)), src: 'live-fused' }; } catch { return { h: l, src: 'unchecked' }; }
}
// Optional 5th argument overrides priorities, e.g. crossings=4,hills=0
const chosen = { ...DEFAULTS, ...Object.fromEntries((process.argv[6] ?? '').split(',').filter(Boolean).map((p) => [p.split('=')[0], Number(p.split('=')[1])])) }, want = weights(chosen);
const t0 = Date.now(), r = searchRadius(dist);
const osmJob = cached(`osm-${mode === 'bike' ? 'bike' : 'walk'}-${lon}-${lat}-${r}`, () => grab('https://overpass-api.de/api/interpreter', {
  method: 'POST', body: new URLSearchParams({ data: overpassQuery(mode === 'bike' ? 'bike' : 'walk', [lon, lat], r) }), headers: { 'User-Agent': 'loop-finder-dev' } }));
const tiles = new Map<string, Float32Array>(), srcs: string[] = [], jobs: Promise<void>[] = [];
const dLat = r / 110574, dLon = r / 92000;
for (let x = Math.floor(tileX(lon - dLon, DEM_ZOOM)); x <= tileX(lon + dLon, DEM_ZOOM); x++)
  for (let y = Math.floor(tileY(lat + dLat, DEM_ZOOM)); y <= tileY(lat - dLat, DEM_ZOOM); y++)
    jobs.push(tile(DEM_ZOOM, x, y).then((t) => { tiles.set(`${x}/${y}`, t.h); srcs.push(t.src); }));
const [osm] = await Promise.all([osmJob, ...jobs]), t1 = Date.now();
const data = parseOverpass(JSON.parse(osm.toString())), elev = sampler(tiles), t2 = Date.now();
const g = buildGraph(data, mode, [lon, lat], dist, elev, want), t3 = Date.now();
const options = findLoops(g, dist, elev, want), t4 = Date.now();
const tally = srcs.reduce<Record<string, number>>((m, s) => ({ ...m, [s]: (m[s] ?? 0) + 1 }), {});
console.log(`[${process.argv[6] ?? 'default'}] ${mode} ${dist / 1000} km @ ${lat},${lon} | osm ${(osm.length / 1e6).toFixed(1)} MB, ${data.ways.length} ways | graph ${g.size} v ${g.arcFrom.length} arcs | terrain ${JSON.stringify(tally)} | fetch ${t1 - t0} parse ${t2 - t1} graph ${t3 - t2} search ${t4 - t3} ms`);
for (const o of options) console.log(`  ${o.id} ${(o.length / 1000).toFixed(2)} km | roads ${o.roads} (lights ${o.signals}) lanes ${o.lanes} | up ${o.ascent.toFixed(0)} m max ${(o.maxGrade * 100).toFixed(0)}% | ${o.shape} (${o.retraced.toFixed(0)} m twice) | busy ${((100 * o.busy) / o.length).toFixed(0)}% | path ${((100 * o.onPath) / o.length).toFixed(0)}% unconf ${((100 * o.unconfirmed) / o.length).toFixed(0)}% steps ${o.steps.toFixed(0)} | ${Math.round(o.score)} | ${o.via.join(', ')} | ${o.tags.join(', ')}`);
await writeFile(new URL(`out-${mode}-${lon}-${dist}.json`, cache), JSON.stringify(options));
