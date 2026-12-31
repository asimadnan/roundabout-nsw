import { useEffect, useId, useRef, useState } from 'react';
import { loadSuburbs, matchSuburbs, type Suburb } from './suburbs.ts';

export function SuburbSearch({ value, onChoose }: { value: Suburb | null; onChoose: (s: Suburb) => void }) {
  const id = useId(), input = useRef<HTMLInputElement>(null);
  const [all, setAll] = useState<Suburb[]>([]), [failed, setFailed] = useState(false);
  const [text, setText] = useState(''), [open, setOpen] = useState(false), [active, setActive] = useState(0);
  const load = () => loadSuburbs().then((s) => { setAll(s); setFailed(false); }, () => setFailed(true));
  useEffect(() => { load(); }, []);
  useEffect(() => { if (value) setText(value.name); }, [value]);
  const matches = open ? matchSuburbs(all, text) : [];
  const choose = (s: Suburb) => { setText(s.name); setOpen(false); input.current?.blur(); onChoose(s); };
  return (
    <div className="search">
      <label htmlFor={id}>Suburb</label>
      <input ref={input} id={id} value={text} placeholder="Name or postcode" autoComplete="off" spellCheck={false}
        role="combobox" aria-expanded={matches.length > 0} aria-controls={`${id}-list`} aria-autocomplete="list" aria-activedescendant={matches[active] ? `${id}-${active}` : undefined}
        onFocus={(e) => { e.target.select(); if (failed) load(); }}
        onChange={(e) => { setText(e.target.value); setOpen(true); setActive(0); }}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setActive((a) => Math.min(matches.length - 1, a + 1)); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(0, a - 1)); }
          else if (e.key === 'Enter' && matches[active]) { e.preventDefault(); choose(matches[active]); }
          else if (e.key === 'Escape') setOpen(false);
        }} />
      {open && text.trim() !== '' && (
        <ul id={`${id}-list`} role="listbox" aria-label="Suburbs">
          {matches.map((s, i) => (
            <li key={s.name + s.postcode} id={`${id}-${i}`} role="option" aria-selected={i === active} onPointerDown={(e) => { e.preventDefault(); choose(s); }} onPointerEnter={() => setActive(i)}>
              <span>{s.name}</span><span>{s.postcode}</span>
            </li>
          ))}
          {!matches.length && <li className="none">{failed ? 'Suburb list didn’t load. Check your connection.' : all.length ? 'No NSW suburb matches that.' : 'Loading suburbs…'}</li>}
        </ul>
      )}
    </div>
  );
}
