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
  const [needsSetup, setNeedsSetup] = useState(false);
  const [loadErr, setLoadErr] = useState('');

  useEffect(() => {
    fetch('/api/staff', { cache: 'no-store' })
      .then((r) => r.json())
      .then((d) => {
        if (d.error) return setLoadErr(d.error);
        setStaff(d.staff);
        setDemo(d.demo);
        setNeedsSetup(!!d.needsSetup);
      })
      .catch(() => setOffline(true));
    // (a server error comes back as JSON with an error message, shown above the names)
  }, []);

  async function submit(p = pin) {
    if (!who || p.length !== 4 || busy) return;
    setBusy(true);
    setErr('');
    let r: Response;
    try {
      r = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ staffId: who.id, pin: p }) });
    } catch {
      setErr("Couldn't reach the server. Check the signal or wifi and try again.");
      setBusy(false);
      return;
    }
    try {
      const d = await r.json().catch(() => ({ error: `Server problem (code ${r.status}). Try again in a minute.` }));
      if (!r.ok) {
        setErr(d.error || `Could not sign in (code ${r.status})`);
        setPin('');
      } else onIn();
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
        {loadErr && <p className="err">{loadErr} Try again in a minute.</p>}
        {needsSetup ? (
          <FirstPerson onIn={onIn} />
        ) : !who ? (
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

// Shown once, when nobody has been set up yet. That person becomes a manager and can add everyone else.
function FirstPerson({ onIn }: { onIn: () => void }) {
  const [name, setName] = useState('');
  const [pin, setPin] = useState('');
  const [pin2, setPin2] = useState('');
  const [err, setErr] = useState('');
  async function save() {
    if (!name.trim()) return setErr('Enter your name.');
    if (!/^\d{4}$/.test(pin)) return setErr('Choose a 4-number PIN.');
    if (pin !== pin2) return setErr("The two PINs don't match.");
    const r = await fetch('/api/staff', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, pin }) }).catch(() => null);
    const d = await r?.json().catch(() => null);
    if (!r?.ok) return setErr(d?.error || 'Could not save. Check the signal and try again.');
    onIn();
  }
  const inp = { className: 'inp', style: { width: '100%', height: 60, fontSize: 22, marginBottom: 10 } };
  return (
    <div style={{ textAlign: 'left' }}>
      <p className="lp">First time setup. You'll be the manager, and you can add everyone else from the board.</p>
      <input {...inp} placeholder="Your name" value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" />
      <input {...inp} placeholder="Choose a 4-number PIN" inputMode="numeric" type="password" maxLength={4} value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))} />
      <input {...inp} placeholder="Type the PIN again" inputMode="numeric" type="password" maxLength={4} value={pin2} onChange={(e) => setPin2(e.target.value.replace(/\D/g, ''))} />
      <p className="err" role="alert">{err}</p>
      <button className="big" style={{ width: '100%' }} onClick={save}>Set up and sign in</button>
    </div>
  );
}
