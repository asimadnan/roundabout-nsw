// Compares terrain sources tile by tile across metropolitan Sydney and saves corrections for
// faulty LiDAR tiles to public/terrain-fixes.{png,json}. Resumable: downloads are kept in .cache/,
// and tiles that couldn't be checked are left out, so the app checks those live.
import { writeFile } from 'node:fs/promises';
import sharp from 'sharp';
import { DEM_ZOOM as Z, FIX, N, disagrees, fuse, tileX, tileY } from '../src/engine/dem.ts';
import { lidarTile, nswTile, srtmTile } from './terrain.ts';

const [W, S, E, NORTH] = [150.86, -34.09, 151.35, -33.66], LIMIT = Number(process.argv[2] ?? 60) * 60000, t0 = Date.now();
const mid = [151.13, -33.88], todo: [number, number][] = [];
for (let x = Math.floor(tileX(W, Z)); x <= tileX(E, Z); x++) for (let y = Math.floor(tileY(NORTH, Z)); y <= tileY(S, Z); y++) todo.push([x, y]);
const near = ([x, y]: number[]) => Math.hypot(x - tileX(mid[0], Z), y - tileY(mid[1], Z));
todo.sort((a, b) => near(a) - near(b)); // inner suburbs first
const total = todo.length, index: Record<string, number> = {}, slots: Float32Array[] = [], flagged: [number, number][] = [];
const pool = (n: number, list: [number, number][], job: (x: number, y: number) => Promise<void>) =>
  Promise.all(Array.from({ length: n }, async () => { for (let t; Date.now() - t0 < LIMIT && (t = list.shift()); ) await job(...t).catch((e) => console.log(t!.join('/'), e.message)); }));

await pool(12, todo, async (x, y) => {
  const [l, s] = await Promise.all([lidarTile(Z, x, y), srtmTile(Z, x, y)]);
  if (disagrees(l, s)) flagged.push([x, y]); else index[`${x}/${y}`] = -1;
});
flagged.sort((a, b) => near(a) - near(b));
console.log(`${total} tiles, ${flagged.length} need the NSW model`);
async function save() {
  const px = Buffer.alloc(FIX * FIX * 3 * Math.max(1, slots.length));
  slots.forEach((c, k) => c.forEach((v, i) => { const q = Math.round(v * 50) + 32768, p = (k * FIX * FIX + i) * 3; px[p] = q >> 8; px[p + 1] = q & 255; }));
  await sharp(px, { raw: { width: FIX, height: FIX * Math.max(1, slots.length), channels: 3 }, limitInputPixels: false }).png({ compressionLevel: 9 }).toFile(decodeURIComponent(new URL('../public/terrain-fixes.png', import.meta.url).pathname));
  await writeFile(new URL('../public/terrain-fixes.json', import.meta.url), JSON.stringify(index));
}
let done = 0;
await pool(3, flagged, async (x, y) => {
  const [l, s, n] = await Promise.all([lidarTile(Z, x, y), srtmTile(Z, x, y), nswTile(Z, x, y)]);
  const fixed = fuse(l, s, n), k = N / FIX, c = new Float32Array(FIX * FIX);
  for (let i = 0; i < N * N; i++) c[Math.floor(Math.floor(i / N) / k) * FIX + Math.floor((i % N) / k)] += (fixed[i] - l[i]) / (k * k);
  if (c.some((v) => Math.abs(v) > 1)) { index[`${x}/${y}`] = slots.length; slots.push(c); } else index[`${x}/${y}`] = -1;
  if (++done % 20 === 0) { console.log(`${done} checked, ${slots.length} faulty, ${Math.round((Date.now() - t0) / 1000)} s`); await save(); }
});
await save();
console.log(`finished: ${Object.keys(index).length}/${total} tiles known, ${slots.length} corrected`);
