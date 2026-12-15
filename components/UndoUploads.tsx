'use client';
import { useEffect, useState } from 'react';
import { fmtDateTime } from '@/lib/days';

type Batch = { key: string; who: string; at: string; added: number; moved: number; updated: number };
type Result = { removed: number; movedBack: number; coloursBack: number; skipped: string[]; kept: number };

export default function UndoUploads({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [batches, setBatches] = useState<Batch[] | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState('');
  const [sure, setSure] = useState('');
  const [done, setDone] = useState<Result | null>(null);

  const load = () =>
    fetch('/api/undo-upload', { cache: 'no-store' })
      .then((r) => r.json())
      .then((d) => (d.error ? setErr(d.error) : setBatches(d.batches)))
      .catch(() => setErr("Couldn't reach the server."));
  useEffect(() => { load(); }, []);

  async function undo(key: string) {
    setBusy(key);
    setErr('');
    try {
      const r = await fetch('/api/undo-upload', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key }) });
      const d = await r.json().catch(() => ({ error: `Server problem (code ${r.status})` }));
      if (!r.ok) return setErr(d.error);
      setDone(d);
      setSure('');
      onDone();
      load();
    } catch {
      setErr("Couldn't reach the server.");
    } finally {
      setBusy('');
    }
  }

  return (
    <div className="modal-wrap" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-label="Undo a sheet upload">
        <h2>Undo a sheet upload</h2>
        <p className="lp" style={{ fontSize: 15, margin: '4px 0 8px' }}>Newest first. Undo the newest one first. Containers the upload added are taken off, and containers it moved go back where they were.</p>
        {done && (
          <ul className="lp" style={{ textAlign: 'left', fontSize: 16 }}>
            <li>{done.removed} taken off the board</li>
            <li>{done.movedBack} moved back</li>
            {done.coloursBack > 0 && <li>{done.coloursBack} loading colours put back</li>}
            {done.kept > 0 && <li>{done.kept} ETA/line changes kept (the old values weren&apos;t saved)</li>}
            {done.skipped.length > 0 && <li>Left alone: {done.skipped.slice(0, 8).join(', ')}{done.skipped.length > 8 ? '…' : ''}</li>}
          </ul>
        )}
        {batches === null && !err && <p className="lp">Loading…</p>}
        {batches && batches.length === 0 && <p className="lp">No uploads from the last day to undo.</p>}
        {batches?.map((b) => (
          <div key={b.key} style={{ borderTop: '2px solid var(--line)', padding: '10px 0', display: 'flex', gap: 12, alignItems: 'center', justifyContent: 'space-between' }}>
            <div style={{ fontSize: 15 }}>
              <b>{/Bunker/.test(b.who) ? 'Bunker sheet' : 'Containers sheet'}</b> · {fmtDateTime(b.at)}
              <div className="lp" style={{ fontSize: 14 }}>{b.added} added, {b.moved} moved, {b.updated} changed · {b.who.replace(/ \(.*\)$/, '')}</div>
            </div>
            {sure === b.key ? (
              <button className="primary" disabled={!!busy} onClick={() => undo(b.key)}>{busy === b.key ? 'Undoing…' : 'Yes, undo it'}</button>
            ) : (
              <button disabled={!!busy} onClick={() => setSure(b.key)}>Undo</button>
            )}
          </div>
        ))}
        <p className="err" role="alert">{err}</p>
        <div className="btns">
          <button onClick={onClose}>Done</button>
        </div>
      </div>
    </div>
  );
}
