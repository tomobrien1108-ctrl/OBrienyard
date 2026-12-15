'use client';
import { useEffect } from 'react';
import { CUSTOMERS, SHIPPING_LINES, TAGS, isTag, placeLabel, type BoardDef, type TagKey } from '@/lib/config';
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
                    {m.action === 'gate-in' ? `Gate in to ${place(m.to_place)}` : m.action === 'gate-out' ? `Gate out${m.detail ? ` · ${m.detail}` : ''}` : m.action === 'update' ? `Changed ${m.detail ?? ''}` : `Moved to ${place(m.to_place)}`}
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
