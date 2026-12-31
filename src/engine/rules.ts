import type { CrossingKind, Mode } from './types.ts';

type Tags = Record<string, string>;
const RANK: Record<string, number> = {
  service: 0, living_street: 1, residential: 2, road: 2, unclassified: 3, tertiary: 4, secondary: 5, primary: 6, trunk: 7,
};
export const LANE = 0, RESIDENTIAL = 2, UNCLASSIFIED = 3, TERTIARY = 4, SECONDARY = 5, PRIMARY = 6, TRUNK = 7;
const HALF_WIDTH = [2.5, 3.5, 5, 5, 6, 7.5, 9, 10];
export const halfWidth = (rank: number) => HALF_WIDTH[rank];

/** Road importance 0–7, or -1 for ways that carry no general traffic. */
export const roadRank = (t: Tags): number => RANK[(t.highway ?? '').replace(/_link$/, '')] ?? -1;

const DENY = new Set(['no', 'private', 'customers', 'permit', 'delivery', 'agricultural', 'military']);
const ALLOW = new Set(['yes', 'designated', 'permissive', 'public']);
const barred = (t: Tags, own?: string) => (own ? DENY.has(own) : DENY.has(t.access ?? ''));

/** Ways to leave out altogether: neither usable nor worth counting as a crossing. */
export function ignored(t: Tags): boolean {
  if (t.highway === 'service') return /^(driveway|parking_aisle|drive-through)$/.test(t.service ?? '') || DENY.has(t.access ?? '');
  return t.indoor === 'yes' || !!t.conveying || t.highway === 'construction' || t.highway === 'proposed';
}

export const isRoundabout = (t: Tags) => t.junction === 'roundabout' || t.junction === 'circular';

/** Whether a tagged way or node has signals / a zebra for people crossing. */
export function crossingControl(t: Tags | undefined): 'signals' | 'marked' | null {
  if (!t) return null;
  if (t.crossing === 'traffic_signals' || t['crossing:signals'] === 'yes') return 'signals';
  if (/^(marked|zebra|uncontrolled)$/.test(t.crossing ?? '') || t.crossing_ref === 'zebra' || (t['crossing:markings'] ?? 'no') !== 'no') return 'marked';
  return null;
}

/**
 * How undesirable a crossing is, in "metres I'd rather walk instead".
 * null = not acceptable (e.g. dashing over an arterial with no lights or zebra).
 */
export function crossingCost(kind: CrossingKind, rank: number): number | null {
  if (kind === 'signals') return 750;
  if (rank === LANE) return 12;
  if (kind === 'marked') return rank >= SECONDARY ? 520 : 320;
  return rank >= PRIMARY ? null : [0, 150, 280, 360, 600, 1400][rank];
}

export interface Use { factor: number; confirmed: boolean }

function sidewalk(t: Tags, side: 'left' | 'right'): 'yes' | 'no' | 'separate' | 'unknown' {
  const v = t[`sidewalk:${side}`] ?? t['sidewalk:both'];
  if (v) return v === 'separate' ? 'separate' : v === 'no' || v === 'none' ? 'no' : 'yes';
  switch (t.sidewalk) {
    case 'both': case 'yes': return 'yes';
    case 'left': case 'right': return t.sidewalk === side ? 'yes' : 'no';
    case 'no': case 'none': return 'no';
    case 'separate': return 'separate';
    default: return 'unknown';
  }
}

const ROUGH = /^(sand|mud|grass|ground|dirt|earth|rock|pebblestone|woodchips)$/;
const PAVED = /^(paved|asphalt|concrete|paving_stones|sett|bricks?|wood|metal|rubber|tartan|compacted|fine_gravel)/;
/** Gates and steps on a path that a stroller can't get through. */
const TIGHT = /^(stile|kissing_gate|turnstile|full-height_turnstile|log|step|debris)$/;
export const blocksStroller = (t: Tags | undefined) => !!t && TIGHT.test(t.barrier ?? '') && t.wheelchair !== 'yes';

/** How much worse a path's surface makes pushing a stroller, or null where it can't go. */
function pushing(t: Tags): number | null {
  if (t.highway === 'steps' || t.wheelchair === 'no' || t.stroller === 'no') return null;
  if (/mountain|demanding|alpine/.test(t.sac_scale ?? '') || /^(sand|mud|rock|pebblestone)$/.test(t.surface ?? '')) return null;
  if (/^(very_bad|horrible|very_horrible|impassable)$/.test(t.smoothness ?? '') || parseFloat(t.width ?? '9') < 0.8) return null;
  if (t.informal === 'yes' || ROUGH.test(t.surface ?? '') || t.smoothness === 'bad') return 2;
  // Bush tracks with no surface recorded are often dirt.
  return /^(path|track)$/.test(t.highway) && !PAVED.test(t.surface ?? '') ? 1.4 : 1;
}

/** Can you walk along this side of the road, and how good is it? With a stroller, only where there may be a footpath. */
export function walkSide(t: Tags, side: 'left' | 'right', stroller = false): Use | null {
  const use = footSide(t, side);
  if (!use || !stroller || roadRank(t) <= 1 || use.confirmed) return use;
  return sidewalk(t, side) === 'no' ? null : { ...use, factor: use.factor * 1.25 };
}

function footSide(t: Tags, side: 'left' | 'right'): Use | null {
  const rank = roadRank(t);
  if (rank < 0 || barred(t, t.foot) || t.foot === 'use_sidepath') return null;
  // Traffic keeps left, so the right of a divided carriageway or roundabout is the median.
  if (side === 'right' && (isRoundabout(t) || t.dual_carriageway === 'yes' || (t.oneway === 'yes' && rank >= SECONDARY))) return null;
  if (rank === LANE) return { factor: 1.35, confirmed: false };
  const s = sidewalk(t, side), link = t.highway.endsWith('_link');
  if (s === 'separate') return null; // mapped as its own path, which is used instead
  if (s === 'yes') return { factor: [0, 1.05, 1.1, 1.12, 1.15, 1.2, 1.3, 1.4][rank], confirmed: true };
  if (link) return null;
  if (s === 'no') return rank <= UNCLASSIFIED ? { factor: 1.7, confirmed: false } : null;
  const f = [0, 1.15, 1.25, 1.35, 1.4, 1.6, 2, 0][rank];
  return f ? { factor: f, confirmed: false } : null;
}

export function walkPath(t: Tags, stroller = false): Use | null {
  const use = footPath(t), push = stroller ? pushing(t) : 1;
  return use && push ? { ...use, factor: use.factor * push } : null;
}

function footPath(t: Tags): Use | null {
  if (roadRank(t) >= 0 || barred(t, t.foot)) return null;
  switch (t.highway) {
    case 'steps': return { factor: 2, confirmed: true };
    case 'cycleway': return { factor: ALLOW.has(t.foot ?? '') ? 1 : 1.3, confirmed: ALLOW.has(t.foot ?? '') };
    case 'footway': case 'pedestrian': return { factor: t.footway === 'sidewalk' ? 1.05 : 1, confirmed: true };
    case 'path': case 'track':
      return { factor: t.informal === 'yes' ? 1.4 : /mountain|demanding|alpine/.test(t.sac_scale ?? '') ? 1.8 : 1.05, confirmed: true };
    default: return null;
  }
}

/** Riding rules for NSW: adults may not ride on a footpath unless it is signed as shared. */
export function ride(t: Tags): Use | null {
  if (barred(t, t.bicycle) || t.bicycle === 'dismount' || t.bicycle === 'use_sidepath') return null;
  const rank = roadRank(t), rough = ROUGH.test(t.surface ?? '') || /^(bad|very_bad|horrible)/.test(t.smoothness ?? '') ? 1.6 : 1;
  if (rank < 0) {
    if (t.highway === 'cycleway') return { factor: rough, confirmed: true };
    if (t.highway === 'footway' && t.footway === 'crossing') return { factor: 1.3, confirmed: true };
    if (/^(footway|pedestrian|path)$/.test(t.highway) && ALLOW.has(t.bicycle ?? '')) return { factor: 1.05 * rough, confirmed: true };
    if (t.highway === 'track' || (t.highway === 'path' && !t.bicycle && t.foot !== 'designated')) return { factor: 1.4 * rough, confirmed: false };
    return null;
  }
  const lane = Object.entries(t).some(([k, v]) => /^cycleway(:|$)/.test(k) && /^(lane|track|separate|shoulder|share_busway)$/.test(v));
  const base = [1.45, 1.15, 1.25, 1.5, 2, 3.4, 6, 0][rank], withLane = [1.3, 1.1, 1.15, 1.25, 1.5, 2.1, 3.2, 5][rank];
  const factor = (lane ? withLane : base) * rough;
  return factor && !t.highway.endsWith('_link') ? { factor, confirmed: true } : null;
}

export function rideDirections(t: Tags): { forward: boolean; back: boolean } {
  const oneway = t.oneway ?? (isRoundabout(t) ? 'yes' : 'no');
  const contra = t['oneway:bicycle'] === 'no' || /^opposite/.test(t.cycleway ?? '');
  if (oneway === '-1') return { forward: contra, back: true };
  return { forward: true, back: oneway !== 'yes' || contra };
}

export const usable = (mode: Mode, t: Tags) =>
  !ignored(t) && (mode === 'bike' ? ride(t) : walkPath(t, mode === 'stroller') ?? walkSide(t, 'left', mode === 'stroller') ?? walkSide(t, 'right', mode === 'stroller')) !== null;

const LABEL: Record<string, string> = {
  service: 'laneway', residential: 'local street', living_street: 'shared street', footway: 'footpath', cycleway: 'cycleway', path: 'path',
};
export const wayName = (t: Tags) => t.name ?? t.ref ?? LABEL[t.highway] ?? (t.highway ?? 'road').replace('_', ' ');
