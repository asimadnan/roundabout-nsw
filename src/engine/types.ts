import type { Priorities } from './priorities.ts';

export type Mode = 'walk' | 'stroller' | 'bike';
export type LngLat = [number, number];

export interface OsmNode { id: number; lat: number; lon: number; tags?: Record<string, string> }
export interface OsmWay { id: number; nodes: number[]; tags: Record<string, string> }
export interface OsmData { nodes: Map<number, OsmNode>; ways: OsmWay[] }

/** Returns ground height in metres. */
export type ElevationAt = (lon: number, lat: number) => number;

export type CrossingKind = 'signals' | 'marked' | 'unmarked' | 'lane';
export interface Crossing { at: LngLat; kind: CrossingKind; road: string; dist: number }

export interface LoopOption {
  id: string;
  coords: LngLat[];
  /** Cumulative distance (m) and smoothed height (m) for each entry in `coords`. */
  dist: number[];
  elev: number[];
  length: number;
  ascent: number;
  maxGrade: number;
  /** Traffic lights + marked + unmarked road crossings, in route order. */
  crossings: Crossing[];
  signals: number;
  roads: number;
  /** Laneways and car-park entries: reported, not counted as roads. */
  lanes: number;
  /** Ground covered a second time (counted once), and what that makes the route. */
  retraced: number;
  shape: 'loop' | 'part' | 'return';
  /** Metres on or right beside a busy road. */
  busy: number;
  /** Metres on dedicated paths, and metres where OSM doesn't confirm a footpath. */
  onPath: number;
  unconfirmed: number;
  steps: number;
  via: string[];
  score: number;
  tags: string[];
}

export interface PlanRequest { mode: Mode; start: LngLat; distance: number; priorities: Priorities }
export type WorkerMessage =
  | { type: 'progress'; stage: 'data' | 'graph' | 'search'; fraction: number; note?: string }
  | { type: 'result'; options: LoopOption[]; notes: string[]; ms: number }
  | { type: 'error'; message: string };
