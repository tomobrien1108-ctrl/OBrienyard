'use client';
import { useState } from 'react';
import { CUSTOMERS, SHIPPING_LINES, LOADS, TAGS, TRAY, type BoardDef, type LoadKey, type TagKey } from '@/lib/config';
import { checkDigitOk, cleanNumber } from '@/lib/container-number';
import { newOpId } from '@/lib/sync';
import type { Op } from '@/lib/types';

type GateInOp = Extract<Op, { type: 'gate-in' }>;

export default function GateIn({ board, existing, onCancel, onSave }: { board: BoardDef; existing: Set<string>; onCancel: () => void; onSave: (op: GateInOp) => void }) {
  const [num, setNum] = useState('');
  const [customer, setCustomer] = useState<string | null>(null);
  const [line, setLine] = useState('');
  const [tag, setTag] = useState<TagKey | null>(null);
  const [size, setSize] = useState<'20' | '40' | null>(null);
  const [load, setLoad] = useState<LoadKey | null>(null);
  const [weight, setWeight] = useState('');
  const w = weight.trim() === '' ? null : Number(weight);
  const badWeight = w != null && !(w >= 0 && w < 100);
  const [eta, setEta] = useState('');
  const [place, setPlace] = useState(`${TRAY.zone}|${TRAY.slot}`);
  const [err, setErr] = useState('');

  const n = cleanNumber(num);
  const check = checkDigitOk(n);

  function save() {
    if (!/^[A-Z]{4}\d{7}$/.test(n)) return setErr('Enter 4 letters and 7 numbers, like OOCU6323280.');
    if (existing.has(n)) return setErr(`${n} is already on the board.`);
    const [zone, slot] = place.split('|');
    onSave({ opId: newOpId(), at: new Date().toISOString(), type: 'gate-in', container: n, board: board.id, zone, slot, customer, line: line || null, tag, eta: eta || null, size, import_weight: badWeight ? null : w, load });
  }

  return (
    <div className="modal-wrap" onClick={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="modal" role="dialog" aria-label="Gate in a container">
        <h2>Gate in · {board.name}</h2>
        <label htmlFor="gi-num">Container number</label>
        <input id="gi-num" className="inp" value={num} onChange={(e) => { setNum(e.target.value); setErr(''); }} placeholder="OOCU6323280" autoComplete="off" autoCapitalize="characters" spellCheck={false} maxLength={14} autoFocus />
        {check === false && <div className="warn">Check digit doesn't match. Double-check the number on the door.</div>}

        <label>Customer</label>
        <div className="seg">
          {CUSTOMERS.map((x) => <button key={x} aria-pressed={customer === x} onClick={() => setCustomer(customer === x ? null : x)}>{x}</button>)}
        </div>

        <label htmlFor="gi-line">Shipping line</label>
        <select id="gi-line" className="inp" style={{ fontSize: 18 }} value={line} onChange={(e) => setLine(e.target.value)}>
          <option value="">Not set</option>
          {SHIPPING_LINES.map((l) => <option key={l}>{l}</option>)}
        </select>

        <label>Size</label>
        <div className="seg">
          {(['20', '40'] as const).map((z) => (
            <button key={z} aria-pressed={size === z} onClick={() => setSize(size === z ? null : z)}>{z}ft</button>
          ))}
        </div>

        <label>Full or empty</label>
        <div className="seg">
          {(Object.keys(LOADS) as LoadKey[]).map((k) => (
            <button key={k} className={`ld ld-${k}`} aria-pressed={load === k} onClick={() => setLoad(load === k ? null : k)}>{LOADS[k].label}</button>
          ))}
        </div>

        <label htmlFor="gi-weight">Weight from the reach (tonnes)</label>
        <input id="gi-weight" className="inp" style={{ fontSize: 22 }} inputMode="decimal" placeholder="e.g. 24.5" value={weight} onChange={(e) => setWeight(e.target.value.replace(/[^0-9.]/g, ''))} />
        {badWeight && <p className="lp" style={{ color: 'var(--bad)' }}>That weight doesn't look right.</p>}

        {board.colourTags && (
          <>
            <label>Loading</label>
            <div className="seg">
              {(Object.keys(TAGS) as TagKey[]).map((t) => (
                <button key={t} aria-pressed={tag === t} onClick={() => setTag(tag === t ? null : t)} style={tag === t ? { background: TAGS[t].bg, color: TAGS[t].fg, borderColor: TAGS[t].bg } : undefined}>{TAGS[t].label}</button>
              ))}
            </div>
            <label htmlFor="gi-eta">ETA (starts the free-day count)</label>
            <input id="gi-eta" className="inp" style={{ fontSize: 18 }} type="date" value={eta} onChange={(e) => setEta(e.target.value)} />
          </>
        )}

        <label htmlFor="gi-place">Put it in</label>
        <select id="gi-place" className="inp" style={{ fontSize: 18 }} value={place} onChange={(e) => setPlace(e.target.value)}>
          <option value={`${TRAY.zone}|${TRAY.slot}`}>To place (drag it to its spot after)</option>
          {board.zones.map((z) => (
            <optgroup key={z.id} label={z.name}>
              {z.slots.map((s) => <option key={s.id} value={`${z.id}|${s.id}`}>{z.list && z.slots.length === 1 ? z.name : `${z.name} · ${s.label}`}</option>)}
            </optgroup>
          ))}
        </select>

        <p className="err" role="alert">{err}</p>
        <div className="btns">
          <button onClick={onCancel}>Cancel</button>
          <button className="primary" onClick={save}>Gate in</button>
        </div>
      </div>
    </div>
  );
}
