import type { LngLat, Mode, OsmData, OsmNode, OsmWay } from './types.ts';

const ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
];
const HEDGE_MS = 9000;
const TIMEOUT_MS = 60000;
const CACHE = 'loopfinder-osm-v2';
const MAX_AGE = 14 * 864e5;
const MAX_ENTRIES = 12;

/** How far from the start a loop of this length can usefully reach. */
export function searchRadius(distance: number): number {
  return Math.round(Math.min(Math.max(distance * (distance > 12000 ? 0.34 : 0.42), 900), 10000));
}

/** Strollers use the walking map data. */
type DataMode = Exclude<Mode, 'stroller'>;

export function overpassQuery(mode: DataMode, [lon, lat]: LngLat, radius: number): string {
  const near = `(around:${radius},${lat.toFixed(5)},${lon.toFixed(5)})`;
  const roads = '^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service|road|cycleway|path|track|trunk_link|primary_link|secondary_link|tertiary_link)$';
  const notPrivateLane = '["service"!~"^(driveway|parking_aisle|drive-through)$"]';
  const foot = mode === 'walk'
    ? `way["highway"~"^(footway|pedestrian|steps)$"]${near};`
    : `way["highway"~"^(footway|pedestrian)$"]["bicycle"~"^(yes|designated|permissive)$"]${near};
       way["highway"="footway"]["footway"="crossing"]${near};`;
  return `[out:json][timeout:55];(way["highway"~"${roads}"]${notPrivateLane}${near};${foot})->.w;.w out body qt;node(w.w);out body qt;`;
}

export function parseOverpass(json: { elements: any[]; remark?: string }): OsmData {
  if (json.remark && /error|timed out/i.test(json.remark)) throw new Error(json.remark);
  const nodes = new Map<number, OsmNode>();
  const ways: OsmWay[] = [];
  for (const e of json.elements) {
    if (e.type === 'node') nodes.set(e.id, e);
    else if (e.type === 'way' && e.nodes?.length > 1) ways.push({ id: e.id, nodes: e.nodes, tags: e.tags ?? {} });
  }
  return { nodes, ways: ways.filter((w) => w.nodes.every((n) => nodes.has(n))) };
}

async function request(url: string, query: string, signal: AbortSignal): Promise<string> {
  const res = await fetch(url, { method: 'POST', body: new URLSearchParams({ data: query }), signal });
  if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`);
  const text = await res.text();
  if (!text.trimStart().startsWith('{')) throw new Error(`${new URL(url).host} sent an unexpected reply`);
  return text;
}

/** Tries each public server in turn, starting the next one early if the current one is slow. */
async function fetchHedged(query: string): Promise<string> {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), TIMEOUT_MS);
  try {
    return await new Promise<string>((resolve, reject) => {
      let next = 0, failed = 0;
      const errors: string[] = [];
      const launch = () => {
        if (next >= ENDPOINTS.length) return;
        const url = ENDPOINTS[next++];
        const hedge = setTimeout(launch, HEDGE_MS);
        request(url, query, stop.signal).then(resolve, (e) => {
          clearTimeout(hedge);
          errors.push(String(e.message ?? e));
          if (++failed === ENDPOINTS.length) reject(new Error(`OpenStreetMap servers are busy (${errors.join('; ')}). Try again in a minute.`));
          else launch();
        });
      };
      launch();
    });
  } finally {
    clearTimeout(timer);
    stop.abort();
  }
}

const metres = (a: LngLat, b: LngLat) =>
  Math.hypot((a[0] - b[0]) * 111320 * Math.cos((a[1] * Math.PI) / 180), (a[1] - b[1]) * 110574);

/** Loads path data around the start, reusing any cached download that already covers the area. */
export async function loadOsm(mode: DataMode, start: LngLat, radius: number): Promise<OsmData> {
  const store = typeof caches === 'undefined' ? null : await caches.open(CACHE).catch(() => null);
  if (store) {
    const keys = [...(await store.keys())];
    for (const key of keys) {
      const p = new URL(key.url).searchParams;
      const age = Date.now() - Number(p.get('t'));
      if (age > MAX_AGE) { await store.delete(key); continue; }
      const covers = p.get('mode') === mode && metres(start, [Number(p.get('lon')), Number(p.get('lat'))]) + radius <= Number(p.get('r'));
      if (!covers) continue;
      const hit = await store.match(key);
      if (hit) return parseOverpass(await hit.json());
    }
    for (const key of keys.slice(0, Math.max(0, keys.length - MAX_ENTRIES + 1))) await store.delete(key);
  }
  const fetched = radius + 250; // small margin so nudging the start point reuses the download
  const text = await fetchHedged(overpassQuery(mode, start, fetched));
  const data = parseOverpass(JSON.parse(text));
  if (store && data.ways.length) {
    const key = `https://cache.local/osm?mode=${mode}&lon=${start[0]}&lat=${start[1]}&r=${fetched}&t=${Date.now()}`;
    await store.put(key, new Response(text)).catch(() => {});
  }
  return data;
}
