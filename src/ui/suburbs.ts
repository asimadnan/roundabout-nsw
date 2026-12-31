import type { FeatureCollection } from 'geojson';

export interface Suburb { name: string; postcode: string; bbox: [number, number, number, number] }
let list: Promise<Suburb[]> | undefined;
export const loadSuburbs = () => (list ??= fetch('/suburbs.json').then((r) => {
  if (!r.ok) throw new Error('suburb list unavailable');
  return r.json();
}).then((rows: [string, string, number, number, number, number][]) =>
  rows.map(([name, postcode, w, s, e, n]) => ({ name, postcode, bbox: [w, s, e, n] as Suburb['bbox'] }))).catch((e) => { list = undefined; throw e; }));

// Used only to order equal matches: people are far more likely to mean the Sydney one.
const fromCity = ({ bbox: [w, s, e, n] }: Suburb) => Math.hypot((w + e) / 2 - 151.1, (s + n) / 2 + 33.87);

export function matchSuburbs(all: Suburb[], text: string, max = 7): Suburb[] {
  const q = text.trim().toLowerCase().replace(/['’]/g, '');
  if (!q) return [];
  const scored: [number, Suburb][] = [];
  for (const s of all) {
    const name = s.name.toLowerCase().replace(/['’]/g, '');
    const rank = name === q ? 0 : name.startsWith(q) ? 1 : s.postcode.startsWith(q) ? 1 : name.includes(` ${q}`) ? 2 : q.length > 2 && name.includes(q) ? 3 : -1;
    if (rank >= 0) scored.push([rank + Math.min(fromCity(s), 9) / 10, s]);
  }
  return scored.sort((a, b) => a[0] - b[0] || a[1].name.localeCompare(b[1].name)).slice(0, max).map(([, s]) => s);
}

/** Official boundary from NSW Spatial Services. Decorative, so failure just means no outline. */
export async function suburbBoundary(s: Suburb): Promise<FeatureCollection | null> {
  const q = new URLSearchParams({
    where: `suburbname='${s.name.toUpperCase().replace(/'/g, "''")}'${/^\d+$/.test(s.postcode) ? ` AND postcode=${s.postcode}` : ''}`,
    outFields: 'suburbname', outSR: '4326', f: 'geojson', geometryPrecision: '6',
  });
  try {
    const r = await fetch(`https://portal.spatial.nsw.gov.au/server/rest/services/NSW_Administrative_Boundaries_Theme/FeatureServer/2/query?${q}`, { signal: AbortSignal.timeout(12000) });
    const j = await r.json();
    return j.features?.length ? j : null;
  } catch { return null; }
}
