'use client';
import { useEffect, useState } from 'react';

type Person = { id: string; name: string };

export default function Login({ onIn, logo }: { onIn: () => void; logo: string }) {
  const [staff, setStaff] = useState<Person[] | null>(null);
  const [demo, setDemo] = useState(false);
  const [who, setWho] = useState<Person | null>(null);
  const [pin, setPin] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [offline, setOffline] = useState(false);

  useEffect(() => {
    fetch('/api/staff', { cache: 'no-store' })
      .then((r) => r.json())
      .then((d) => {
        setStaff(d.staff);
        setDemo(d.demo);
      })
      .catch(() => setOffline(true));
  }, []);

  async function submit(p = pin) {
    if (!who || p.length !== 4 || busy) return;
    setBusy(true);
    setErr('');
    try {
      const r = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ staffId: who.id, pin: p }) });
      const d = await r.json();
      if (!r.ok) {
        setErr(d.error || 'Could not sign in');
        setPin('');
      } else onIn();
    } catch {
      setErr('No signal. Sign in needs signal, try again in a moment.');
    } finally {
      setBusy(false);
    }
  }

  function press(k: string) {
    setErr('');
    if (k === 'back') return setPin((p) => p.slice(0, -1));
    if (k === 'ok') return submit();
    if (pin.length >= 4) return;
    const next = pin + k;
    setPin(next);
    if (next.length === 4) submit(next);
  }

  useEffect(() => {
    if (!who) return;
    const h = (e: KeyboardEvent) => {
      if (/^\d$/.test(e.key)) press(e.key);
      else if (e.key === 'Backspace') press('back');
      else if (e.key === 'Enter') press('ok');
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  });

  return (
    <div className="login">
      <div className="lg">
        <img src={logo} alt="O'Brien Logistics" />
        <h1>Sign in to the yard board</h1>
        {offline && <p className="err">No signal. Sign in needs signal the first time each shift.</p>}
        {!who ? (
          <>
            <p className="lp">Who are you?</p>
            <div className="names">
              {(staff ?? []).map((p) => (
                <button key={p.id} onClick={() => { setWho(p); setPin(''); setErr(''); }}>
                  {p.name}
                </button>
              ))}
            </div>
            {staff && staff.length === 0 && <p className="lp">No staff set up yet.</p>}
          </>
        ) : (
          <>
            <p className="lp">Hi {who.name}, enter your PIN</p>
            <div className="dots" aria-label={`${pin.length} of 4 digits entered`}>
              {[0, 1, 2, 3].map((i) => <i key={i} className={i < pin.length ? 'on' : ''} />)}
            </div>
            <p className="err" role="alert">{err}</p>
            <div className="pad">
              {['1', '2', '3', '4', '5', '6', '7', '8', '9', 'back', '0', 'ok'].map((k) => (
                <button key={k} className={k === 'ok' ? 'ok' : ''} onClick={() => press(k)} disabled={busy} aria-label={k === 'back' ? 'Delete' : k === 'ok' ? 'Sign in' : k}>
                  {k === 'back' ? '⌫' : k === 'ok' ? 'Sign in' : k}
                </button>
              ))}
            </div>
            <button className="linkbtn" onClick={() => { setWho(null); setPin(''); setErr(''); }}>
              Not {who.name}?
            </button>
          </>
        )}
        {demo && <p className="lp" style={{ fontSize: 14, marginTop: 18 }}>Demo mode: every PIN is 1234.</p>}
      </div>
    </div>
  );
}
