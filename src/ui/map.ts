import * as maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import type { FeatureCollection } from 'geojson';
import { demTile } from '../engine/dem.ts';
import type { LngLat, LoopOption } from '../engine/types.ts';
import { COLOURS } from './format.ts';

maplibregl.setWorkerUrl(workerUrl);
maplibregl.addProtocol('dem', async ({ url }) => {
  const [z, x, y] = url.replace('dem://', '').split('/').map(Number);
  const png = await demTile(z, x, y);
  if (!png) throw new Error(`no terrain for ${url}`);
  return { data: await png.arrayBuffer() };
});

export type Look = 'map' | 'aerial';
interface Events { onPick(p: LngLat): void; onRoute(id: string): void; onFlyEnd(): void }
const EMPTY: FeatureCollection = { type: 'FeatureCollection', features: [] };
const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Everything drawn on the 3D map. The React side only tells it what to show. */
export class RouteMap {
  readonly map: maplibregl.Map;
  private ready: Promise<void>;
  private start: maplibregl.Marker | null = null;
  private hover: maplibregl.Marker;
  private crossings: maplibregl.Marker[] = [];
  private options: LoopOption[] = [];
  private frame = 0;
  private covered: number[] = [];
  private events: Events;
  picking = false;

  constructor(el: HTMLElement, events: Events) {
    this.events = events;
    this.map = new maplibregl.Map({
      container: el, style: 'https://tiles.openfreemap.org/styles/liberty', center: [151.12, -33.86], zoom: 10.3, pitch: 45, bearing: -12,
      maxPitch: 78, minZoom: 5, attributionControl: false, maxBounds: [[138, -40], [160, -26]],
    });
    this.map.addControl(new maplibregl.AttributionControl({ compact: true, customAttribution: 'Terrain © Mapterhorn, NSW Spatial Services, NASA SRTM' }), 'bottom-right');
    this.map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'bottom-right');
    const dot = document.createElement('div');
    dot.className = 'hover-dot';
    this.hover = new maplibregl.Marker({ element: dot });
    this.ready = new Promise((ok) => this.map.once('style.load', () => { this.addLayers(); ok(); }));
    this.map.on('click', (e) => {
      const hit = this.map.getLayer('routes-hit') ? this.map.queryRenderedFeatures(e.point, { layers: ['routes-hit'] })[0] : undefined;
      if (hit) events.onRoute(String(hit.properties.id));
      else if (this.picking) events.onPick([e.lngLat.lng, e.lngLat.lat]);
    });
    this.map.on('mousemove', 'routes-hit', () => { this.map.getCanvas().style.cursor = 'pointer'; });
    this.map.on('mouseleave', 'routes-hit', () => { this.map.getCanvas().style.cursor = this.picking ? 'crosshair' : ''; });
    for (const type of ['mousedown', 'touchstart', 'wheel'] as const) this.map.on(type, () => this.stopFly());
  }

  private addLayers() {
    const m = this.map, all = m.getStyle().layers;
    // First label layer above every drawn road, so bridges never cover the routes or the aerial photo.
    const labels = all[all.findLastIndex((l) => l.type !== 'symbol' && l.type !== 'fill-extrusion') + 1]?.id;
    // Bus stops, highway shields and underground motorways only distract from walking routes.
    for (const l of all) if (/poi_transit|shield|^tunnel_(motorway|trunk|link)/.test(l.id)) m.setLayoutProperty(l.id, 'visibility', 'none');
    for (const id of ['dem', 'dem-shade']) m.addSource(id, { type: 'raster-dem', tiles: ['dem://{z}/{x}/{y}'], tileSize: 256, encoding: 'terrarium', maxzoom: 14, minzoom: 5 });
    m.addSource('aerial', { type: 'raster', tileSize: 256, maxzoom: 19, attribution: 'Imagery © NSW Spatial Services',
      tiles: ['https://maps.six.nsw.gov.au/arcgis/rest/services/public/NSW_Imagery/MapServer/tile/{z}/{y}/{x}'] });
    m.addLayer({ id: 'aerial', type: 'raster', source: 'aerial', layout: { visibility: 'none' } }, labels);
    m.addLayer({ id: 'shade', type: 'hillshade', source: 'dem-shade', paint: { 'hillshade-exaggeration': 0.35, 'hillshade-shadow-color': '#26433a' } }, labels);
    m.setTerrain({ source: 'dem', exaggeration: 2 });
    m.setSky({ 'sky-color': '#8fb9d9', 'horizon-color': '#e6eef0', 'fog-color': '#e6eef0', 'sky-horizon-blend': 0.6, 'horizon-fog-blend': 0.6, 'fog-ground-blend': 0.85 });
    m.addSource('suburb', { type: 'geojson', data: EMPTY });
    m.addLayer({ id: 'suburb-line', type: 'line', source: 'suburb', paint: { 'line-color': '#12332b', 'line-width': 2.5, 'line-dasharray': [3, 2] } }, labels);
    m.addSource('routes', { type: 'geojson', data: EMPTY });
    const chosen = ['boolean', ['get', 'chosen'], false] as any, wide = (a: number, b: number) => ['interpolate', ['linear'], ['zoom'], 12, a, 17, b] as any;
    const layout = { 'line-join': 'round', 'line-cap': 'round' } as const;
    m.addLayer({ id: 'routes-other', type: 'line', source: 'routes', filter: ['!', chosen], layout, paint: { 'line-color': ['get', 'colour'], 'line-width': wide(2.5, 6), 'line-opacity': 0.7 } }, labels);
    m.addLayer({ id: 'route-case', type: 'line', source: 'routes', filter: chosen, layout, paint: { 'line-color': '#fff', 'line-width': wide(7, 15) } }, labels);
    m.addLayer({ id: 'route', type: 'line', source: 'routes', filter: chosen, layout, paint: { 'line-color': ['get', 'colour'], 'line-width': wide(4, 9) } }, labels);
    m.addImage('arrow', arrow(), { pixelRatio: 2 });
    m.addLayer({ id: 'route-arrows', type: 'symbol', source: 'routes', filter: chosen, layout: { 'symbol-placement': 'line', 'symbol-spacing': 90, 'icon-image': 'arrow', 'icon-allow-overlap': true, 'icon-ignore-placement': true, 'icon-size': wide(0.5, 1) } });
    m.addLayer({ id: 'routes-hit', type: 'line', source: 'routes', paint: { 'line-color': '#000', 'line-opacity': 0.01, 'line-width': 22 } });
  }

  /** Space hidden behind the panel, so framing keeps routes in view. */
  setCovered(left: number, bottom: number) { this.covered = [left, bottom]; }
  private padding() {
    const [left = 0, bottom = 0] = this.covered, { clientWidth: w, clientHeight: h } = this.map.getContainer();
    return { top: Math.min(70, h * 0.1), right: Math.min(60, w * 0.08), bottom: Math.min(bottom + 40, h * 0.7), left: Math.min(left + 50, w * 0.6) };
  }
  private frameTo(b: [number, number, number, number], pitch: number, maxZoom: number) {
    this.map.fitBounds([[b[0], b[1]], [b[2], b[3]]], { padding: this.padding(), pitch, bearing: this.map.getBearing(), maxZoom, duration: calm() ? 0 : 1600 });
  }

  async showSuburb(bbox: [number, number, number, number], outline: FeatureCollection | null, move = true) {
    if (move) this.frameTo(bbox, 40, 15.5);
    await this.ready;
    (this.map.getSource('suburb') as maplibregl.GeoJSONSource).setData(outline ?? EMPTY);
  }

  setPicking(on: boolean) { this.picking = on; this.map.getCanvas().style.cursor = on ? 'crosshair' : ''; }

  setStart(p: LngLat | null) {
    if (!p) { this.start?.remove(); this.start = null; return; }
    if (!this.start) {
      const el = document.createElement('div');
      el.className = 'start-pin';
      el.title = 'Start and finish. Drag to move.';
      this.start = new maplibregl.Marker({ element: el, draggable: true, anchor: 'bottom' });
      this.start.on('dragend', () => { const { lng, lat } = this.start!.getLngLat(); this.events.onPick([lng, lat]); });
    }
    this.start.setLngLat(p).addTo(this.map);
  }

  private frameRoutes() {
    if (!this.options.length) return;
    const b: [number, number, number, number] = [180, 90, -180, -90];
    for (const o of this.options) for (const [x, y] of o.coords) { b[0] = Math.min(b[0], x); b[1] = Math.min(b[1], y); b[2] = Math.max(b[2], x); b[3] = Math.max(b[3], y); }
    this.frameTo(b, 58, 16.5);
  }

  async showRoutes(options: LoopOption[], chosen: string | null, frame: boolean) {
    this.stopFly();
    this.options = options;
    if (frame) this.frameRoutes();
    await this.ready;
    if (this.options !== options) return;
    this.map.setPaintProperty('suburb-line', 'line-opacity', options.length ? 0.35 : 1);
    (this.map.getSource('routes') as maplibregl.GeoJSONSource).setData({
      type: 'FeatureCollection',
      features: options.map((o) => ({ type: 'Feature', properties: { id: o.id, colour: COLOURS[o.id], chosen: o.id === chosen }, geometry: { type: 'LineString', coordinates: o.coords } })),
    });
    this.crossings.forEach((c) => c.remove());
    this.crossings = (options.find((o) => o.id === chosen)?.crossings ?? []).filter((c) => c.kind !== 'lane').map((c) => {
      const el = document.createElement('div');
      el.className = `crossing ${c.kind}`;
      el.title = { signals: 'Traffic lights', marked: 'Marked crossing', unmarked: 'Road crossing', lane: '' }[c.kind] + `: ${c.road}`;
      return new maplibregl.Marker({ element: el, opacityWhenCovered: '0.35' }).setLngLat(c.at).addTo(this.map);
    });
  }

  setHover(p: LngLat | null) { if (p) this.hover.setLngLat(p).addTo(this.map); else this.hover.remove(); }

  async setLook(look: Look) {
    await this.ready;
    this.map.setLayoutProperty('aerial', 'visibility', look === 'aerial' ? 'visible' : 'none');
    this.map.setLayoutProperty('shade', 'visibility', look === 'aerial' ? 'none' : 'visible');
    for (const l of this.map.getStyle().layers) if (l.type === 'fill-extrusion') this.map.setLayoutProperty(l.id, 'visibility', look === 'aerial' ? 'none' : 'visible');
    this.map.setPaintProperty('suburb-line', 'line-color', look === 'aerial' ? '#ffffff' : '#12332b');
  }
  async setRelief(exaggeration: number) { await this.ready; this.map.setTerrain({ source: 'dem', exaggeration }); }

  /** Follows the route from behind and above, about 45 seconds a lap. */
  fly(o: LoopOption) {
    this.stopFly();
    this.map.stop();
    const total = o.length, ms = Math.min(75000, Math.max(30000, total * 9)), t0 = performance.now();
    const at = (d: number): LngLat => {
      const t = ((d % total) + total) % total;
      let a = 0, b = o.dist.length - 1;
      while (b - a > 1) { const m = (a + b) >> 1; if (o.dist[m] <= t) a = m; else b = m; }
      const f = (t - o.dist[a]) / (o.dist[b] - o.dist[a] || 1), p = o.coords[a], q = o.coords[b];
      return [p[0] + (q[0] - p[0]) * f, p[1] + (q[1] - p[1]) * f];
    };
    let bearing = this.map.getBearing(), last = t0;
    const zoom0 = this.map.getZoom(), pitch0 = this.map.getPitch();
    const step = (now: number) => {
      const f = Math.min(1, (now - t0) / ms), d = f * total, p = at(d), ahead = at(d + 140), behind = at(d - 60);
      const want = (Math.atan2((ahead[0] - behind[0]) * Math.cos((p[1] * Math.PI) / 180), ahead[1] - behind[1]) * 180) / Math.PI;
      const ease = 1 - Math.exp(-(now - last) / 1400), into = Math.min(1, (now - t0) / 2500);
      last = now;
      bearing += ((((want - bearing) % 360) + 540) % 360 - 180) * ease;
      this.map.jumpTo({ center: p, bearing, pitch: pitch0 + (66 - pitch0) * into, zoom: zoom0 + (16.2 - zoom0) * into });
      this.setHover(p);
      if (f < 1) this.frame = requestAnimationFrame(step); else this.stopFly(true);
    };
    this.frame = requestAnimationFrame(step);
  }
  /** `reframe` returns to the overview; dragging the map mid-flight leaves the camera where it is. */
  stopFly(reframe = false) {
    if (!this.frame) return;
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.setHover(null);
    this.events.onFlyEnd();
    if (reframe) this.frameRoutes();
  }
  destroy() { this.stopFly(); this.map.remove(); }
}

function arrow(): ImageData {
  const c = document.createElement('canvas');
  c.width = c.height = 32;
  const x = c.getContext('2d')!;
  x.strokeStyle = '#fff'; x.lineWidth = 5; x.lineCap = x.lineJoin = 'round';
  x.beginPath(); x.moveTo(12, 8); x.lineTo(21, 16); x.lineTo(12, 24); x.stroke();
  return x.getImageData(0, 0, 32, 32);
}
