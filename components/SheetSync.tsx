'use client';
import { useEffect, useState } from 'react';
import { fmtDateTime } from '@/lib/days';

type Status = { lastTry?: string; lastOk?: string; ok?: boolean; error?: string; summary?: { added: number; moved: number; updated: number; completeStillOnBoard: number } };
type Link = { linked: boolean; url: string | null; status: Status | null; canEdit: boolean };

type Summary = { added: number; moved: number; updated: number; skippedOld: number; completeStillOnBoard: string[]; failed?: number };

export default function SheetSync({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<Summary | null>(null);
  const [result, setResult] = useState<Summary | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [link, setLink] = useState<Link | null>(null);
  const [linkInput, setLinkInput] = useState('');
  const [linkBusy, setLinkBusy] = useState(false);
  const [linkErr, setLinkErr] = useState('');

  useEffect(() => {
    fetch('/api/sheet-link', { cache: 'no-store' })
      .then((r) => r.json())
      .then((d) => { if (!d.error) { setLink(d); setLinkInput(d.url ?? ''); } })
      .catch(() => {});
  }, []);

  async function linkPost(body: object) {
    setLinkBusy(true);
    setLinkErr('');
    try {
      const r = await fetch('/api/sheet-link', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const d = await r.json().catch(() => ({ error: `Server problem (code ${r.status})` }));
      if (!r.ok) return setLinkErr(d.error);
      setLink((l) => ({ ...(l as Link), linked: d.linked, status: d.status ?? l?.status ?? null }));
      if (d.status?.ok) onDone();
    } catch {
      setLinkErr("Couldn't reach the server.");
    } finally {
      setLinkBusy(false);
    }
  }

  async function send(f: File, dryRun: boolean) {
    setBusy(true);
    setErr('');
    try {
      const fd = new FormData();
      fd.append('file', f);
      const r = await fetch(`/api/sheet-sync${dryRun ? '?preview=1' : ''}`, { method: 'POST', body: fd });
      const d = await r.json();
      if (!r.ok) return setErr(d.error || 'Something went wrong.');
      if (dryRun) setPreview(d);
      else {
        setResult(d);
        onDone();
      }
    } catch {
      setErr('No signal. Updating from the sheet needs signal.');
    } finally {
      setBusy(false);
    }
  }

  const lines = (s: Summary) => (
    <ul className="lp" style={{ textAlign: 'left', fontSize: 16 }}>
      <li>{s.added} new container{s.added === 1 ? '' : 's'} added</li>
      <li>{s.moved} moved along (vessel → MIT → To place)</li>
      <li>{s.updated} with ETA, line or customer changed</li>
      {s.completeStillOnBoard.length > 0 && <li>{s.completeStillOnBoard.length} marked COMPLETE in the sheet but still on the board: {s.completeStillOnBoard.slice(0, 8).join(', ')}{s.completeStillOnBoard.length > 8 ? '…' : ''}. Gate them out if they've gone.</li>}
      {s.failed ? <li>{s.failed} couldn&apos;t be applied</li> : null}
    </ul>
  );

  return (
    <div className="modal-wrap" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-label="Update from the containers sheet">
        <h2>Containers sheet</h2>
        {link && (
          <div style={{ borderBottom: '2px solid var(--line)', paddingBottom: 12, marginBottom: 12 }}>
            <label>Automatic from OneDrive</label>
            {link.linked ? (
              <p className="lp" style={{ fontSize: 15, margin: '4px 0' }}>
                The board reads the sheet every 10 minutes while it's open.
                {link.status?.lastOk && <> Last read {fmtDateTime(link.status.lastOk)}{link.status.summary ? `: ${link.status.summary.added} added, ${link.status.summary.moved} moved along, ${link.status.summary.updated} updated.` : '.'}</>}
              </p>
            ) : (
              <p className="lp" style={{ fontSize: 15, margin: '4px 0' }}>Not set up yet.{link.canEdit ? ' Paste the OneDrive share link below.' : ' A manager can set it up.'}</p>
            )}
            {link.status && link.status.ok === false && <p className="err">Last try {link.status.lastTry ? fmtDateTime(link.status.lastTry) : ''}: {link.status.error}</p>}
            {link.canEdit && (
              <input className="inp" style={{ width: '100%', textTransform: 'none', fontSize: 15, fontWeight: 400, letterSpacing: 0 }} placeholder="https://…sharepoint.com/…" value={linkInput} onChange={(e) => setLinkInput(e.target.value)} />
            )}
            <p className="err" role="alert">{linkErr}</p>
            <div className="seg">
              {link.canEdit && <button disabled={linkBusy || !linkInput.trim()} onClick={() => linkPost({ url: linkInput.trim() })}>Save link and read now</button>}
              {link.linked && <button disabled={linkBusy} onClick={() => linkPost({ check: true })}>Read now</button>}
              {link.canEdit && link.linked && <button disabled={linkBusy} onClick={() => { setLinkInput(''); linkPost({ url: null }); }}>Stop</button>}
            </div>
            {linkBusy && <p className="lp" style={{ fontSize: 15 }}>Reading the sheet…</p>}
          </div>
        )}
        <label>Or upload the file</label>
        {!result && (
          <>
            <p className="lp" style={{ fontSize: 15, margin: '4px 0 8px' }}>Choose the latest CONTAINERS 2026 workbook. Containers staff have already put in the yard stay where they are.</p>
            <input
              type="file"
              accept=".xlsx,.xlsm,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              className="inp"
              style={{ height: 'auto', padding: 12, fontSize: 16, textTransform: 'none' }}
              onChange={(e) => {
                const f = e.target.files?.[0] ?? null;
                setFile(f);
                setPreview(null);
                if (f) send(f, true);
              }}
            />
            {busy && <p className="lp">Reading…</p>}
            {preview && lines(preview)}
          </>
        )}
        {result && (
          <>
            <p className="lp">Board updated.</p>
            {lines(result)}
          </>
        )}
        <p className="err" role="alert">{err}</p>
        <div className="btns">
          <button onClick={onClose}>{result ? 'Done' : 'Cancel'}</button>
          {!result && (
            <button className="primary" disabled={!file || !preview || busy || preview.added + preview.moved + preview.updated === 0} onClick={() => file && send(file, false)}>
              Update board
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
