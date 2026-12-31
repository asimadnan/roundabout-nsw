import { DEFAULTS, LEVELS, type Priorities, type PriorityKey } from '../engine/priorities.ts';

const ROWS: [PriorityKey, string][] = [
  ['crossings', 'Avoid road crossings'],
  ['lights', 'Avoid traffic lights'],
  ['hills', 'Avoid hills'],
  ['quiet', 'Keep to quiet paths'],
  ['retrace', 'Avoid coming back the same way'],
];
const KEY = 'roundabout-priorities';

export function savedPriorities(): Priorities {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    return Object.fromEntries(ROWS.map(([k]) => [k, [0, 1, 2, 3, 4].includes(saved[k]) ? saved[k] : DEFAULTS[k]])) as unknown as Priorities;
  } catch { return DEFAULTS; }
}
export const samePriorities = (a: Priorities, b: Priorities) => ROWS.every(([k]) => a[k] === b[k]);

export function PrioritySliders({ value, onChange }: { value: Priorities; onChange: (p: Priorities) => void }) {
  const set = (p: Priorities) => {
    try { localStorage.setItem(KEY, JSON.stringify(p)); } catch { /* private browsing: just don't remember */ }
    onChange(p);
  };
  return (
    <fieldset className="sliders">
      <legend>What matters to you</legend>
      {ROWS.map(([key, label]) => (
        <label key={key}>
          <span>{label}</span><output>{LEVELS[value[key]]}</output>
          <input type="range" min={0} max={4} step={1} value={value[key]} aria-valuetext={LEVELS[value[key]]} style={{ ['--v' as string]: `${value[key] * 25}%` }}
            onChange={(e) => set({ ...value, [key]: Number(e.target.value) })} />
        </label>
      ))}
      {/* Always takes up its space, so the button below doesn't jump when a slider moves. */}
      <button type="button" className="text" style={{ visibility: samePriorities(value, DEFAULTS) ? 'hidden' : 'visible' }} onClick={() => set(DEFAULTS)}>Reset to defaults</button>
    </fieldset>
  );
}
