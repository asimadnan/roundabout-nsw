import { loadElevation } from './dem.ts';
import { buildGraph } from './graph.ts';
import { findLoops } from './loops.ts';
import { loadOsm, searchRadius } from './osm.ts';
import { weights } from './priorities.ts';
import type { PlanRequest, WorkerMessage } from './types.ts';

const post = (m: WorkerMessage) => (self as unknown as Worker).postMessage(m);

self.onmessage = async ({ data }: MessageEvent<PlanRequest>) => {
  const { mode, start, distance } = data, want = weights(data.priorities), t0 = Date.now(), notes: string[] = [];
  try {
    const radius = searchRadius(distance);
    let done = 0;
    const tick = <T,>(p: Promise<T>) => p.then((v) => { post({ type: 'progress', stage: 'data', fraction: ++done / 2 }); return v; });
    post({ type: 'progress', stage: 'data', fraction: 0 });
    const [osm, terrain] = await Promise.all([tick(loadOsm(mode === 'bike' ? 'bike' : 'walk', start, radius)), tick(loadElevation(start, radius))]);
    if (terrain.missing) notes.push('Some terrain data didn’t load, so climbs may be understated.');
    post({ type: 'progress', stage: 'graph', fraction: 0 });
    const graph = buildGraph(osm, mode, start, distance, terrain.at, want);
    post({ type: 'progress', stage: 'search', fraction: 0 });
    const options = findLoops(graph, distance, terrain.at, want, (fraction) => post({ type: 'progress', stage: 'search', fraction }));
    if (!options.length) throw new Error(`No ${distance / 1000} km route is possible from there without crossing a busy road unprotected. Try another distance or move the start point.`);
    if (options.length < 3) notes.push(options.length === 1 ? 'Only one good route exists here at this distance.' : 'Only two clearly different routes exist here at this distance.');
    post({ type: 'result', options, notes, ms: Date.now() - t0 });
  } catch (e) {
    post({ type: 'error', message: e instanceof Error ? e.message : String(e) });
  }
};
