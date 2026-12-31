import type { LoopOption, Mode } from '../engine/types.ts';
export const MODES: Record<Mode, { label: string; trip: string }> = {
  walk: { label: 'Walking', trip: 'walk' }, stroller: { label: 'Stroller', trip: 'stroller walk' }, bike: { label: 'Cycling', trip: 'ride' },
};
export const km = (m: number) => (m / 1000).toFixed(m < 9950 ? 1 : 0);
export const minutes = (o: LoopOption, mode: Mode) => {
  // Naismith-style: steady pace, plus time for climbing and waiting at lights.
  const min = mode === 'bike' ? o.length / 270 + o.ascent / 20 + o.signals * 0.6 : o.length / (mode === 'stroller' ? 70 : 80) + o.ascent / 10 + o.signals * 0.7;
  const m = Math.max(5, Math.round(min / 5) * 5);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60 ? `${m % 60} min` : ''}`.trim();
};
export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export const COLOURS: Record<string, string> = { A: '#d9401c', B: '#1b4fb8', C: '#12a08a' };

export function gpx(o: LoopOption, name: string): string {
  const esc = (s: string) => s.replace(/[<>&"]/g, (c) => `&#${c.charCodeAt(0)};`);
  const pts = o.coords.map(([x, y], i) => `<trkpt lat="${y.toFixed(6)}" lon="${x.toFixed(6)}"><ele>${o.elev[i].toFixed(1)}</ele></trkpt>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="Roundabout" xmlns="http://www.topografix.com/GPX/1/1"><trk><name>${esc(name)}</name><trkseg>\n${pts}\n</trkseg></trk></gpx>\n`;
}
