'use client';
import { useCallback, useEffect, useMemo, useState } from 'react';

type Ev = {
  id: number; at: string; kind: string; level: 'info' | 'watch' | 'alert'; flag: string | null;
  staff_name: string | null; detail: string | null; ip: string | null; country: string | null;
  agent: string | null; tablet: boolean | null; reviewed_at: string | null; reviewed_by: string | null;
};
type View = 'open' | 'flagged' | 'all';

const KIND: Record<string, string> = {
  'login-ok': 'Signed in',
  'login-failed': 'Wrong PIN or password',
  'driver-login-failed': 'Driver: wrong PIN',
  'login-locked': 'Locked out',
  'device-refused': 'PIN sign-in on a non-tablet',
  'access-refused': 'Refused',
  delete: 'Deleted',
  edit: 'Booking changed',
  'gate-out': 'Gated out',
  'staff-changed': 'Staff changed',
  'staff-removed': 'Staff removed',
  'tablet-registered': 'Yard tablet set up',
  'tablet-removed': 'Yard tablet removed',
  'tv-added': 'Bookings TV connected',
  'tv-removed': 'Bookings TV disconnected',
};

const when = (iso: string) =>
  new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Melbourne', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }).format(new Date(iso));

// A short name for the device from its browser string.
function device(ua: string | null, tablet: boolean | null) {
  if (tablet) return 'Yard tablet';
  if (!ua) return null;
  const os = /iPad/.test(ua) ? 'iPad' : /iPhone/.test(ua) ? 'iPhone' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : '';
  const br = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : /curl|python|node|axios|go-http/i.test(ua) ? 'script (not a browser)' : '';
  return [br, os].filter(Boolean).join(' on ') || 'Unknown device';
}

export default function SecurityLog() {
  const [view, setView] = useState<View>('open');
  const [days, setDays] = useState(7);
  const [who, setWho] = useState('');
  const [events, setEvents] = useState<Ev[] | null>(null);
  const [open, setOpen] = useState(0);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    try {
      if (localStorage.getItem('yard-theme') === 'sun') document.documentElement.dataset.theme = 'sun';
    } catch {}
  }, []);

  const load = useCallback(async () => {
    try {
      const q = new URLSearchParams({ view, days: String(days) });
      if (who) q.set('who', who);
      const r = await fetch(`/api/security?${q}`, { cache: 'no-store' });
      const d = await r.json().catch(() => ({}));
      if (r.status === 401) { location.href = '/dock'; return; }
      if (!r.ok) throw new Error(d.error || `Could not load (${r.status})`);
      setEvents(d.events);
      setOpen(d.open);
      setErr('');
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not load');
    }
  }, [view, days, who]);

  useEffect(() => {
    load();
    const t = setInterval(load, 30000);
    return () => clearInterval(t);
  }, [load]);

  const review = async (body: { ids?: number[]; all?: boolean }) => {
    setBusy(true);
    try {
      const r = await fetch('/api/security', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Could not save');
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not save');
    } finally {
      setBusy(false);
    }
  };

  const names = useMemo(() => [...new Set((events ?? []).map((e) => e.staff_name).filter(Boolean) as string[])].sort(), [events]);

  return (
    <>
      <header className="hdr sec-page">
        <a className="brand" href="/dock"><img src="/logo.svg" alt="O'Brien" /><span>SECURITY</span></a>
        <div className="sp" />
        <a className="tab" href="/dock" style={{ display: 'inline-flex', alignItems: 'center', textDecoration: 'none' }}>Back to Dock bookings</a>
      </header>
      <main className="sec">
        <h1>Security log{open > 0 && <span className="count" aria-label={`${open} to check`}>{open}</span>}</h1>
        <p className="lead">Sign-ins, refused actions, deletes and staff changes from the Dock bookings app, the yard board and the Driver portal. Anything that looks wrong is flagged here.</p>

        <div className="filters">
          <div className="seg" role="group" aria-label="Show">
            {(['open', 'flagged', 'all'] as View[]).map((v) => (
              <button key={v} type="button" aria-pressed={view === v} onClick={() => setView(v)}>
                {v === 'open' ? 'To check' : v === 'flagged' ? 'All alerts' : 'All activity'}
              </button>
            ))}
          </div>
          <select aria-label="Period" value={days} onChange={(e) => setDays(Number(e.target.value))}>
            <option value={1}>Last 24 hours</option>
            <option value={7}>Last 7 days</option>
            <option value={30}>Last 30 days</option>
            <option value={90}>Last 90 days</option>
          </select>
          <select aria-label="Person" value={who} onChange={(e) => setWho(e.target.value)}>
            <option value="">Everyone</option>
            {[...new Set([...names, ...(who ? [who] : [])])].map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
          <div className="sp" />
          {open > 0 && <button className="b" type="button" disabled={busy} onClick={() => review({ all: true })}>Mark all {open} as checked</button>}
        </div>

        {err && <div className="err" role="alert">{err}</div>}
        {events === null && !err && <div className="empty">Loading…</div>}
        {events && events.length === 0 && <div className="empty">{view === 'open' ? 'Nothing to check. No suspicious activity flagged.' : 'Nothing in this period.'}</div>}
        {events && events.length > 0 && (
          <ul>
            {events.map((e) => (
              <li key={e.id} className={`${e.level}${e.reviewed_at ? ' done' : ''}`}>
                <i />
                <div>
                  <div className="what">{e.flag || `${KIND[e.kind] ?? e.kind}${e.staff_name ? `: ${e.staff_name}` : ''}`}</div>
                  <div className="meta">
                    <span className="tag">{KIND[e.kind] ?? e.kind}</span>
                    {e.staff_name && <span>Who: <b>{e.staff_name}</b></span>}
                    {e.detail && e.detail !== e.flag && <span>{e.detail}</span>}
                    {device(e.agent, e.tablet) && <span>Device: {device(e.agent, e.tablet)}</span>}
                    {e.ip && <span>IP: {e.ip}{e.country ? ` (${e.country})` : ''}</span>}
                    {e.reviewed_at && <span>Checked by {e.reviewed_by}, {when(e.reviewed_at)}</span>}
                  </div>
                </div>
                <div className="side">
                  <span>{when(e.at)}</span>
                  {e.level !== 'info' && !e.reviewed_at && <button className="b" type="button" disabled={busy} onClick={() => review({ ids: [e.id] })}>Checked</button>}
                </div>
              </li>
            ))}
          </ul>
        )}

        <div className="help">
          <b>What gets flagged</b>
          <ul>
            <li>3 wrong PINs or passwords for one person in 15 minutes, 5 from one place, or wrong tries on 3 different names from one place (someone guessing).</li>
            <li>Anyone locked out, or a PIN sign-in tried on a computer or phone that isn't a yard tablet.</li>
            <li>The server refusing something, such as a Forklift sign-in trying to reach other bays, the yard board or the Driver portal. 5 refusals in 10 minutes is an alert.</li>
            <li>Sign-ins between 10pm and 5am (yard time), from outside Australia, or a Super user on a new computer.</li>
            <li>10 deletes, 60 booking changes or 15 gate outs by one person in 10 minutes.</li>
            <li>Super users added or removed, passwords or emails changed, staff removed, and yard tablets set up or removed.</li>
          </ul>
          Everything is kept for 90 days.
        </div>
      </main>
    </>
  );
}
