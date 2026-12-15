'use client';
import { useEffect, useState } from 'react';
import { CUSTOMERS, EMPTY_WEIGHT, LOADS, loadOf, SHIPPING_LINES, TAGS, isTag, placeLabel, type BoardDef, type LoadKey, type TagKey } from '@/lib/config';
import { clockFor, fmtDate, fmtDateTime } from '@/lib/days';
import { newOpId } from '@/lib/sync';
import type { Container, Movement, Op } from '@/lib/types';

type Props = { c: Container; board: BoardDef; movements: Movement[]; canMove: boolean; enqueue: (op: Op) => void; onClose: () => void; onGateOut: () => void };

export default function Sheet({ c, board, movements, canMove, enqueue, onClose, onGateOut }: Props) {
  useEffect(() => {
    const h = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    addEventListener('keydown', h);
    return () => removeEventListener('keydown', h);
  }, [onClose]);

  const set = (fields: Extract<Op, { type: 'update' }>['fields']) => enqueue({ opId: newOpId(), at: new Date().toISOString(), type: 'update', container: c.id, fields });
  const k = clockFor(c);
  const barCol = k.level === 'over' ? 'var(--bad)' : k.level === 'near' ? 'var(--warn)' : 'var(--ok)';
  const place = (s: string | null) => (s ? placeLabel(board.id, s.split('/')[0], s.split('/')[1]) : '');

  return (
    <div className="scrim" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <aside className="sheet" role="dialog" aria-label={`Container ${c.id}`}>
        <button className="x" onClick={onClose} aria-label="Close">×</button>
        <div className="k">Selected container</div>
        <div className="id">{c.id}</div>
        <dl>
          <div className="full"><dt>Location</dt><dd>{placeLabel(c.board, c.zone, c.slot)}</dd></div>
          <div className="full">
            <dt>Customer</dt>
            <dd>
              {canMove ? (
                <div className="seg">
                  {CUSTOMERS.map((x) => (
                    <button key={x} aria-pressed={c.customer === x} onClick={() => set({ customer: c.customer === x ? null : x })}>{x}</button>
                  ))}
                </div>
              ) : (c.customer || 'None')}
            </dd>
          </div>
          {board.colourTags && (
            <div className="full">
              <dt>Loading</dt>
              <dd>
                {canMove ? (
                  <div className="seg">
                    {(Object.keys(TAGS) as TagKey[]).map((t) => (
                      <button key={t} aria-pressed={c.tag === t} onClick={() => set({ tag: c.tag === t ? null : t })} style={c.tag === t ? { background: TAGS[t].bg, color: TAGS[t].fg, borderColor: TAGS[t].bg } : undefined}>
                        {TAGS[t].label}
                      </button>
                    ))}
                  </div>
                ) : isTag(c.tag) ? TAGS[c.tag].label : 'No date set'}
              </dd>
            </div>
          )}
          <div>
            <dt>Shipping line</dt>
            <dd>
              {canMove ? (
                <select className="inp" style={{ width: '100%' }} value={c.line ?? ''} onChange={(e) => set({ line: e.target.value || null })}>
                  <option value="">None</option>
                  {[...new Set([...(c.line ? [c.line] : []), ...SHIPPING_LINES])].map((l) => <option key={l}>{l}</option>)}
                </select>
              ) : (c.line || 'None')}
            </dd>
          </div>
          <div>
            <dt>ETA</dt>
            <dd>
              {canMove ? (
                <input className="inp" style={{ width: '100%' }} type="date" value={c.eta ?? ''} onChange={(e) => set({ eta: e.target.value || null })} />
              ) : c.eta ? fmtDate(c.eta) : 'Not set'}
            </dd>
          </div>
          <div className="full">
            <dt>Size</dt>
            <dd>
              {canMove ? (
                <div className="seg">
                  {(['20', '40'] as const).map((z) => (
                    <button key={z} aria-pressed={c.size === z} onClick={() => set({ size: c.size === z ? null : z })}>{z}ft</button>
                  ))}
                </div>
              ) : c.size ? `${c.size}ft` : 'Not set'}
            </dd>
          </div>
          <div className="full">
            <dt>Full or empty</dt>
            <dd>
              {canMove ? (
                <div className="seg">
                  {(Object.keys(LOADS) as LoadKey[]).map((k) => (
                    <button key={k} className={`ld ld-${k}`} aria-pressed={loadOf(c) === k} onClick={() => loadOf(c) !== k && set({ load: k })}>{LOADS[k].label}</button>
                  ))}
                </div>
              ) : LOADS[loadOf(c)].label}
            </dd>
          </div>
          {(['import_weight', 'export_weight'] as const).map((k) => (
            <div key={k}>
              <dt>{k === 'import_weight' ? 'Import weight' : 'Export weight'}</dt>
              <dd>
                {canMove ? (
                  <Weight value={c[k] ?? null} empty={c.size ? EMPTY_WEIGHT[c.size] : undefined} onSave={(v) => set({ [k]: v })} />
                ) : c[k] != null ? `${c[k]}T` : 'Not set'}
              </dd>
            </div>
          ))}
        </dl>

        {board.dayCounts && (
          <div className="sec">
            {k.notArrived ? (
              <div className="row"><span>Import status</span><b>Starts {fmtDate(c.eta!)}</b></div>
            ) : k.importDays == null ? (
              <div className="sub">Set the ETA to start the free-day count.</div>
            ) : (
              <>
                <div className="row"><span>Days at import</span><b>{k.importDays} day{k.importDays === 1 ? '' : 's'}</b></div>
                <div className="sub">
                  From ETA {fmtDate(c.eta!)}{c.reused_at ? ` to reuse ${fmtDate(c.reused_at)}` : ''}
                  {k.free != null && ` · ${k.free} free days${k.left != null ? (k.left >= 0 ? `, ${k.left} left` : `, ${-k.left} over`) : ''}`}
                </div>
                {k.free != null && <div className="bar"><i style={{ width: `${Math.min(100, (k.importDays / k.free) * 100)}%`, background: c.reused_at ? 'var(--accent)' : barCol }} /></div>}
                {k.exportDays != null ? (
                  <div className="row" style={{ marginTop: 10 }}><span>Days at export</span><b>{k.exportDays} day{k.exportDays === 1 ? '' : 's'}</b></div>
                ) : (
                  <div className="sub">Export count starts when it moves to Export.</div>
                )}
              </>
            )}
          </div>
        )}

        <div className="sec">
          <div className="k">Movement history</div>
          {movements.length ? (
            <ol className="hist">
              {movements.map((m) => (
                <li key={m.id}>
                  <time>{fmtDateTime(m.at)} · {m.staff_name}</time>
                  <b>
                    {m.action === 'gate-in' ? `Gate in to ${place(m.to_place)}` : m.action === 'gate-out' ? `Gate out${m.detail ? ` · ${m.detail}` : ''}` : m.action === 'update' ? `Changed ${(m.detail ?? '').replace(/\bload:/g, 'full/empty:')}` : `Moved to ${place(m.to_place)}`}
                  </b>
                  {m.action === 'move' && m.from_place && <div className="sub">from {place(m.from_place)}</div>}
                </li>
              ))}
            </ol>
          ) : (
            <p className="sub">No moves logged yet.</p>
          )}
        </div>

        {canMove && <button className="danger" onClick={onGateOut}>Gate out</button>}
      </aside>
    </div>
  );
}

// Weight in tonnes. Saves when you leave the box; "Empty" fills in the empty weight for its size.
function Weight({ value, empty, onSave }: { value: number | null; empty?: number; onSave: (v: number | null) => void }) {
  const [text, setText] = useState(value == null ? '' : String(value));
  useEffect(() => setText(value == null ? '' : String(value)), [value]);
  const save = (t: string) => {
    const n = t.trim() === '' ? null : Number(t.replace(/[^0-9.]/g, ''));
    if (n != null && !(n >= 0 && n < 100)) return setText(value == null ? '' : String(value));
    if (n !== value) onSave(n);
  };
  return (
    <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
      <input className="inp" style={{ width: '100%', textTransform: 'none', letterSpacing: 0 }} inputMode="decimal" placeholder="Tonnes" value={text} onChange={(e) => setText(e.target.value)} onBlur={(e) => save(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()} />
      <span>T</span>
      {empty != null && <button className="tg" style={{ flex: '0 0 auto' }} onClick={() => { setText(String(empty)); save(String(empty)); }}>Empty {empty}T</button>}
    </div>
  );
}
