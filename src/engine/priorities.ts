/** What matters to this person, each from 0 (off) to 4 (top priority). */
export interface Priorities { crossings: number; lights: number; hills: number; quiet: number; retrace: number }
export type PriorityKey = keyof Priorities;

/** Crossings first, as asked; going back the same way is fine, so it only breaks ties. */
export const DEFAULTS: Priorities = { crossings: 4, lights: 4, hills: 2, quiet: 2, retrace: 1 };
export const LEVELS = ['Off', 'Low', 'Medium', 'High', 'Top'] as const;

export interface Weights {
  /** Multiplies the cost of crossing a road without / with traffic lights. */
  crossings: number; lights: number;
  /** Multiplies the cost of each metre climbed or descended. */
  hills: number;
  /** Multiplies the extra cost of traffic and of roads compared with paths. */
  quiet: number;
  /** Cost per metre of ground covered a second time. */
  retrace: number;
}

const SCALE: Record<PriorityKey, number[]> = {
  crossings: [0.04, 0.35, 0.8, 1.6, 4],
  lights: [0.04, 0.35, 0.8, 1.6, 4],
  hills: [0, 0.4, 1, 2.5, 6],
  quiet: [0.1, 0.5, 1, 2.2, 4.5],
  retrace: [0, 0.12, 1, 5, 12],
};
const pick = (k: PriorityKey, v: number) => SCALE[k][Math.min(4, Math.max(0, Math.round(v)))] ?? SCALE[k][DEFAULTS[k]];
export const weights = (p: Priorities): Weights => ({
  crossings: pick('crossings', p.crossings), lights: pick('lights', p.lights), hills: pick('hills', p.hills), quiet: pick('quiet', p.quiet), retrace: pick('retrace', p.retrace),
});
