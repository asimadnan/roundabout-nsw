import type { ElevationAt, LngLat } from './types.ts';

/**
 * Ground heights, built from three sources because each has faults around Sydney:
 *  - Mapterhorn: 5 m LiDAR-based and sharp, but has holes (e.g. ~15 m too low over north Newtown)
 *  - SRTM (AWS terrain tiles): complete, but 30 m and reads high over buildings and trees
 *  - NSW Spatial Services 5 m model: good, but slow and itself offset in places (e.g. east Katoomba)
 * Mapterhorn is used unless SRTM disagrees; then the NSW model casts the deciding vote. For
 * metropolitan Sydney that vote was taken ahead of time (scripts/build-terrain-fixes.ts) and the
 * corrections ship with the app; elsewhere it is taken live.
 */
export const N = 256;
export const DEM_ZOOM = 14;
const CACHE = 'loopfinder-dem-v3';
const HALF = 20037508.342789244;

export function boxBlur(src: Float32Array, n: number, r: number): Float32Array {
  const tmp = new Float32Array(src.length), out = new Float32Array(src.length);
  const pass = (a: Float32Array, b: Float32Array, step: number, line: number) => {
    for (let l = 0; l < n; l++) {
      const o = l * line;
      let sum = 0;
      for (let k = -r; k <= r; k++) sum += a[o + Math.min(n - 1, Math.max(0, k)) * step];
      for (let i = 0; i < n; i++) {
        b[o + i * step] = sum / (2 * r + 1);
        sum += a[o + Math.min(n - 1, i + r + 1) * step] - a[o + Math.max(0, i - r) * step];
      }
    }
  };
  pass(src, tmp, 1, n);
  pass(tmp, out, n, 1);
  return out;
}

const SRTM_BIAS = 3;
const ramp = (v: number, lo: number, hi: number) => Math.min(1, Math.max(0, (v - lo) / (hi - lo)));

/** True when the broad shape of the two models differs enough to need a third opinion. */
export function disagrees(lidar: Float32Array, srtm: Float32Array): boolean {
  const l = boxBlur(lidar, N, 8), s = boxBlur(srtm, N, 8);
  let bad = 0;
  for (let i = 0; i < l.length; i++) if (Math.abs(l[i] - s[i] + SRTM_BIAS) > 6) bad++;
  return bad > l.length * 0.015;
}

export function fuse(lidar: Float32Array, srtm: Float32Array, nsw: Float32Array): Float32Array {
  const l = boxBlur(lidar, N, 8), s = boxBlur(srtm, N, 8), w = boxBlur(nsw, N, 8);
  const weight = new Float32Array(l.length);
  for (let i = 0; i < l.length; i++) {
    const lidarOff = Math.abs(l[i] - s[i] + SRTM_BIAS), nswOff = Math.abs(w[i] - s[i] + SRTM_BIAS);
    // Switch only where LiDAR is out of step with both others, and NSW is the closer match.
    weight[i] = nswOff < lidarOff ? ramp(lidarOff, 3.5, 6) * ramp(Math.abs(l[i] - w[i]), 2, 4) : 0;
  }
  const soft = boxBlur(weight, N, 4);
  return lidar.map((v, i) => v + (nsw[i] - v) * soft[i]);
}

/** Corrections are stored at 64×64 per tile, in one tall image, as (metres × 50) + 32768 in two bytes. */
export const FIX = 64;
export interface Fixes { index: Record<string, number>; px: ArrayLike<number>; channels: number }

/** Adds stored corrections (smoothly enlarged) to a LiDAR tile at zoom 14 or below. */
export function applyFixes(lidar: Float32Array, { index, px, channels }: Fixes, z: number, x: number, y: number): Float32Array {
  const scale = 2 ** (DEM_ZOOM - z), out = lidar.slice();
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const gx = (x + (i + 0.5) / N) * scale, gy = (y + (j + 0.5) / N) * scale, tx = Math.floor(gx), ty = Math.floor(gy);
    const slot = index[`${tx}/${ty}`] ?? -1;
    if (slot < 0) continue;
    const at = (c: number, r: number) => {
      const p = ((slot * FIX + Math.min(FIX - 1, Math.max(0, r))) * FIX + Math.min(FIX - 1, Math.max(0, c))) * channels;
      return (px[p] * 256 + px[p + 1] - 32768) / 50;
    };
    const fx = (gx - tx) * FIX - 0.5, fy = (gy - ty) * FIX - 0.5, c = Math.floor(fx), r = Math.floor(fy), u = fx - c, v = fy - r;
    out[j * N + i] += (at(c, r) * (1 - u) + at(c + 1, r) * u) * (1 - v) + (at(c, r + 1) * (1 - u) + at(c + 1, r + 1) * u) * v;
  }
  return out;
}

/** Minimal reader for the uncompressed 32-bit float TIFFs that ArcGIS image services return. */
export function readFloatTiff(buf: ArrayBuffer): { width: number; height: number; data: Float32Array } {
  const v = new DataView(buf), le = v.getUint16(0) === 0x4949;
  const ifd = v.getUint32(4, le), tags = new Map<number, number[]>();
  for (let i = 0; i < v.getUint16(ifd, le); i++) {
    const p = ifd + 2 + i * 12, type = v.getUint16(p + 2, le), n = v.getUint32(p + 4, le);
    const size = type === 3 ? 2 : type === 4 ? 4 : 0;
    if (!size) continue;
    const at = n * size > 4 ? v.getUint32(p + 8, le) : p + 8;
    tags.set(v.getUint16(p, le), Array.from({ length: n }, (_, k) => (size === 2 ? v.getUint16(at + k * 2, le) : v.getUint32(at + k * 4, le))));
  }
  const get = (t: number, d = 0) => tags.get(t)?.[0] ?? d;
  if (get(259, 1) !== 1 || get(258) !== 32) throw new Error('unsupported TIFF');
  const width = get(256), height = get(257), data = new Float32Array(width * height);
  const tiled = tags.has(322), tw = tiled ? get(322) : width, th = tiled ? get(323) : get(278, height);
  const across = Math.ceil(width / tw);
  (tags.get(tiled ? 324 : 273) ?? []).forEach((off, t) => {
    const ox = (t % across) * tw, oy = Math.floor(t / across) * th;
    for (let y = 0; y < th && oy + y < height; y++)
      for (let x = 0; x < tw && ox + x < width; x++) data[(oy + y) * width + ox + x] = v.getFloat32(off + (y * tw + x) * 4, le);
  });
  return { width, height, data };
}

async function get(url: string, ms = 15000): Promise<Response | null> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(ms) });
    return r.ok ? r : null;
  } catch { return null; }
}

async function pixels(r: Response): Promise<ImageData> {
  const bmp = await createImageBitmap(await r.blob(), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
  const ctx = new OffscreenCanvas(bmp.width, bmp.height).getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(bmp, 0, 0);
  return ctx.getImageData(0, 0, bmp.width, bmp.height);
}

let fixes: Promise<Fixes | null> | undefined;
/** `index` maps "x/y" at zoom 14 to a slot in the image, or -1 for tiles checked and found sound. */
const loadFixes = () => (fixes ??= (async () => {
  const [index, image] = await Promise.all([get('/terrain-fixes.json'), get('/terrain-fixes.png')]);
  return index && image ? { index: await index.json(), px: (await pixels(image)).data, channels: 4 } : null;
})().catch(() => null));

/** Decodes a terrarium-encoded image tile, averaging down to N×N. */
async function terrarium(url: string): Promise<Float32Array | null> {
  const r = await get(url);
  if (!r) return null;
  const bmp = await pixels(r), px = bmp.data, k = bmp.width / N, out = new Float32Array(N * N);
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    let sum = 0;
    for (let j = 0; j < k; j++) for (let i = 0; i < k; i++) {
      const p = ((y * k + j) * bmp.width + x * k + i) * 4;
      sum += px[p] * 256 + px[p + 1] + px[p + 2] / 256 - 32768;
    }
    out[y * N + x] = sum / (k * k);
  }
  return out;
}

async function nswModel(z: number, x: number, y: number): Promise<Float32Array | null> {
  const s = (2 * HALF) / 2 ** z, w = -HALF + x * s, t = HALF - y * s;
  const q = new URLSearchParams({
    bbox: [w, t - s, w + s, t].join(','), bboxSR: '3857', imageSR: '3857', size: `${N},${N}`,
    format: 'tiff', pixelType: 'F32', interpolation: 'RSP_BilinearInterpolation', f: 'image',
  });
  const r = await get(`https://maps.six.nsw.gov.au/arcgis/rest/services/public/NSW_5M_Elevation/ImageServer/exportImage?${q}`, 8000);
  if (!r) return null;
  try {
    const { data } = readFloatTiff(await r.arrayBuffer());
    return data.length === N * N && data.every((v) => v > -100 && v < 2300) ? data : null;
  } catch { return null; }
}

async function encode(h: Float32Array): Promise<Blob> {
  const canvas = new OffscreenCanvas(N, N), ctx = canvas.getContext('2d')!, img = ctx.createImageData(N, N);
  for (let i = 0; i < h.length; i++) {
    const v = Math.round((h[i] + 32768) * 256);
    img.data.set([v >> 16, (v >> 8) & 255, v & 255, 255], i * 4);
  }
  ctx.putImageData(img, 0, 0);
  return canvas.convertToBlob({ type: 'image/png' });
}

async function build(z: number, x: number, y: number): Promise<{ heights: Float32Array; checked: boolean } | null> {
  const known = z >= 11 ? await loadFixes() : null, lidarJob = terrarium(`https://tiles.mapterhorn.com/${z}/${x}/${y}.webp`);
  if (z < DEM_ZOOM || known?.index[`${x}/${y}`] !== undefined) {
    const h = await lidarJob;
    if (h) return { heights: known ? applyFixes(h, known, z, x, y) : h, checked: true };
  }
  const [lidar, srtm] = await Promise.all([
    lidarJob,
    terrarium(`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`),
  ]);
  if (!lidar || !srtm) return lidar || srtm ? { heights: (lidar ?? srtm)!, checked: false } : null;
  if (!disagrees(lidar, srtm)) return { heights: lidar, checked: true };
  const nsw = await nswModel(z, x, y);
  return nsw ? { heights: fuse(lidar, srtm, nsw), checked: true } : { heights: lidar, checked: false };
}

const pending = new Map<string, Promise<Blob | null>>();
/** Best-available terrain tile as a terrarium PNG. Used for both the 3D view and hill scoring. */
export function demTile(z: number, x: number, y: number): Promise<Blob | null> {
  const id = `${z}/${x}/${y}`;
  let job = pending.get(id);
  if (!job) {
    job = (async () => {
      const store = typeof caches === 'undefined' ? null : await caches.open(CACHE).catch(() => null);
      // Tied to the corrections in use, so tiles refresh when that file is updated.
      const version = Object.keys((await loadFixes())?.index ?? {}).length, key = `https://cache.local/dem/${id}.png?fixes=${version}`;
      const hit = await store?.match(key);
      if (hit) return hit.blob();
      const tile = await build(z, x, y);
      if (!tile) return null;
      const png = await encode(tile.heights);
      // Unverified tiles aren't kept, so a temporary outage doesn't stick.
      if (tile.checked) await store?.put(key, new Response(png)).catch(() => {});
      return png;
    })().finally(() => setTimeout(() => pending.delete(id), 30000));
    pending.set(id, job);
  }
  return job;
}

export const tileX = (lon: number, z: number) => ((lon + 180) / 360) * 2 ** z;
export const tileY = (lat: number, z: number) => ((1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) / 2) * 2 ** z;

/** Bilinear height lookup over a block of tiles, lightly smoothed to remove kerb-scale noise. */
export function sampler(tiles: Map<string, Float32Array>, z = DEM_ZOOM): ElevationAt {
  const smooth = new Map([...tiles].map(([k, v]) => [k, boxBlur(v, N, 1)]));
  const px = (gx: number, gy: number) => smooth.get(`${Math.floor(gx / N)}/${Math.floor(gy / N)}`)?.[(gy % N) * N + (gx % N)];
  return (lon, lat) => {
    const fx = tileX(lon, z) * N - 0.5, fy = tileY(lat, z) * N - 0.5, x = Math.floor(fx), y = Math.floor(fy), u = fx - x, v = fy - y;
    const a = px(x, y) ?? 0, b = px(x + 1, y) ?? a, c = px(x, y + 1) ?? a, d = px(x + 1, y + 1) ?? a;
    return (a * (1 - u) + b * u) * (1 - v) + (c * (1 - u) + d * u) * v;
  };
}

export async function loadElevation([lon, lat]: LngLat, radius: number): Promise<{ at: ElevationAt; missing: number }> {
  const dLat = radius / 110574, dLon = radius / (111320 * Math.cos((lat * Math.PI) / 180)), z = DEM_ZOOM;
  const jobs: Promise<void>[] = [], tiles = new Map<string, Float32Array>();
  let missing = 0;
  for (let x = Math.floor(tileX(lon - dLon, z)); x <= tileX(lon + dLon, z); x++)
    for (let y = Math.floor(tileY(lat + dLat, z)); y <= tileY(lat - dLat, z); y++)
      jobs.push(demTile(z, x, y).then(async (blob) => {
        if (!blob) { missing++; return; }
        const url = URL.createObjectURL(blob);
        try { tiles.set(`${x}/${y}`, (await terrarium(url))!); } finally { URL.revokeObjectURL(url); }
      }));
  await Promise.all(jobs);
  return { at: sampler(tiles), missing };
}
