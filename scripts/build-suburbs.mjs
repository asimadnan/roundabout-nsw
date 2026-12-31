// Builds public/suburbs.json (name, postcode, bounding box) from the NSW Spatial Services
// suburb boundaries, so searching is instant and needs no geocoding service.
import { writeFile } from 'node:fs/promises';

const BASE = 'https://portal.spatial.nsw.gov.au/server/rest/services/NSW_Administrative_Boundaries_Theme/FeatureServer/2';
const PAGE = 1000;
const count = (await (await fetch(`${BASE}/query?where=1%3D1&returnCountOnly=true&f=json`)).json()).count;
const pages = await Promise.all(
  Array.from({ length: Math.ceil(count / PAGE) }, async (_, i) => {
    const q = new URLSearchParams({
      where: '1=1', outFields: 'rid,suburbname,postcode,enddate', outSR: '4326', f: 'json',
      maxAllowableOffset: '0.001', geometryPrecision: '4', orderByFields: 'rid',
      resultOffset: String(i * PAGE), resultRecordCount: String(PAGE),
    });
    const j = await (await fetch(`${BASE}/query?${q}`)).json();
    if (j.error) throw new Error(JSON.stringify(j.error));
    return j.features;
  }),
);
const small = new Set(['of', 'the', 'and', 'on', 'in']);
const title = (s) => s.toLowerCase().split(' ')
  .map((w, i) => (i && small.has(w) ? w : w.replace(/(^|[-'’(])([a-z])/g, (_, p, c) => p + c.toUpperCase()).replace(/^Mc([a-z])/, (_, c) => 'Mc' + c.toUpperCase())
    .replace(/’S$|'S$/, "'s")))
  .join(' ');
const out = [];
for (const f of pages.flat()) {
  const a = f.attributes, rings = f.geometry?.rings;
  if (!a.suburbname || !rings?.length) continue;
  let w = 180, s = 90, e = -180, n = -90;
  for (const r of rings) for (const [x, y] of r) { w = Math.min(w, x); e = Math.max(e, x); s = Math.min(s, y); n = Math.max(n, y); }
  out.push([title(a.suburbname), a.postcode ? String(a.postcode) : '', w, s, e, n]);
}
out.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
await writeFile(new URL('../public/suburbs.json', import.meta.url), JSON.stringify(out));
console.log(`${count} features, ${out.length} suburbs written`);
