// Node versions of the browser terrain loaders, with a disk cache in .cache/.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import sharp from 'sharp';
import { N, readFloatTiff } from '../src/engine/dem.ts';

const cache = new URL('../.cache/', import.meta.url), HALF = 20037508.342789244;
await mkdir(cache, { recursive: true });
export async function cached(name: string, load: () => Promise<Buffer>): Promise<Buffer> {
  const f = new URL(name, cache);
  try { return await readFile(f); } catch { const b = await load(); await writeFile(f, b); return b; }
}
export async function grab(url: string, init?: RequestInit): Promise<Buffer> {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(50000) });
  if (!r.ok) throw new Error(`${url.slice(0, 80)} → ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}
async function decode(b: Buffer) {
  const { data, info } = await sharp(b).removeAlpha().raw().toBuffer({ resolveWithObject: true }), k = info.width / N, c = info.channels, out = new Float32Array(N * N);
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    let sum = 0;
    for (let j = 0; j < k; j++) for (let i = 0; i < k; i++) { const p = ((y * k + j) * info.width + x * k + i) * c; sum += data[p] * 256 + data[p + 1] + data[p + 2] / 256 - 32768; }
    out[y * N + x] = sum / (k * k);
  }
  return out;
}
export const lidarTile = (z: number, x: number, y: number) => cached(`m-${z}-${x}-${y}`, () => grab(`https://tiles.mapterhorn.com/${z}/${x}/${y}.webp`)).then(decode);
export const srtmTile = (z: number, x: number, y: number) => cached(`s-${z}-${x}-${y}`, () => grab(`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`)).then(decode);
export async function nswTile(z: number, x: number, y: number) {
  const w = (2 * HALF) / 2 ** z, x0 = -HALF + x * w, y1 = HALF - y * w;
  const b = await cached(`n-${z}-${x}-${y}`, () => grab(`https://maps.six.nsw.gov.au/arcgis/rest/services/public/NSW_5M_Elevation/ImageServer/exportImage?bbox=${x0},${y1 - w},${x0 + w},${y1}&bboxSR=3857&imageSR=3857&size=${N},${N}&format=tiff&pixelType=F32&interpolation=RSP_BilinearInterpolation&f=image`));
  return readFloatTiff(new Uint8Array(b).buffer).data;
}
