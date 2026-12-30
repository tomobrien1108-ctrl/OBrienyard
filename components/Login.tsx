'use client';
import { useEffect, useState } from 'react';

type Person = { id: string; name: string; code?: string };

// A different greeting each time the sign in screen opens, to suit the time of day (Melbourne time on the tablet).
function pick<T>(a: T[]): T {
  return a[Math.floor(Math.random() * a.length)];
}
function greeting(name?: string) {
  const h = new Date().getHours();
  const n = name ? `, ${name}` : '';
  const [long, short] = h >= 2 && h < 12 ? ['Good morning', 'Morning'] : h >= 12 && h < 17 ? ['Good afternoon', 'Afternoon'] : ['Good evening', 'Evening'];
  return pick([`${long}${n}`, `${long}${n}`, `${short}${n}`]);
}

// "Wed 23 December", the same as the Driver check-in page.
function longDate() {
  const d = new Date();
  const f = (o: Intl.DateTimeFormatOptions) => d.toLocaleDateString('en-AU', o);
  return `${f({ weekday: 'short' })} ${d.getDate()} ${f({ month: 'long' })}`;
}

export default function Login({ onIn, logo }: { onIn: (d?: { dockRole?: string; yard?: boolean }) => void; logo?: string }) {
  const [staff, setStaff] = useState<Person[] | null>(null);
  const [demo, setDemo] = useState(false);
  const [who, setWho] = useState<Person | null>(null);
  const [pin, setPin] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [offline, setOffline] = useState(false);
  const [needsSetup, setNeedsSetup] = useState(false);
  const [loadErr, setLoadErr] = useState('');
  const [hello] = useState(() => greeting());
  const [hi, setHi] = useState('');
  const [date, setDate] = useState(longDate);
  // A page left open overnight: keep the date right.
  useEffect(() => {
    const t = setInterval(() => setDate(longDate()), 60000);
    return () => clearInterval(t);
  }, []);
  // 'email' on a computer once managers have email sign ins; 'pin' on a registered yard tablet.
  const [mode, setMode] = useState<'pin' | 'email'>('pin');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  // On a yard tablet only forklift operators are listed; office staff tap "Office sign in" for email + password.
  const [forkliftOnly, setForkliftOnly] = useState(false);
  // Super users: the 6-digit code from their authenticator app (setup: the QR code to scan the first time).
  const [needCode, setNeedCode] = useState(false);
  const [setup, setSetup] = useState<{ qr: string; key: string } | null>(null);
  const [code, setCode] = useState('');
  // Texted codes: the masked mobile the code went to (demo mode also shows the code itself).
  const [sms, setSms] = useState('');
  const [demoCode, setDemoCode] = useState('');
  const [emailAny, setEmailAny] = useState(false);
  // The server offered the names screen here, so the email form can go back to it.
  const [pinBack, setPinBack] = useState(false);
  // Yard tablets: forklift operators type their user code (e.g. APE) instead of tapping their name.
  const [packer, setPacker] = useState('');

  useEffect(() => {
    fetch('/api/staff', { cache: 'no-store' })
      .then((r) => r.json())
      .then((d) => {
        if (d.error) return setLoadErr(d.error);
        setStaff(d.staff);
        setDemo(d.demo);
        setNeedsSetup(!!d.needsSetup);
        setMode(d.mode === 'email' ? 'email' : 'pin');
        setPinBack(d.mode !== 'email');
        setForkliftOnly(!!d.forkliftOnly);
        setEmailAny(!!d.emailAny);
      })
      .catch(() => setOffline(true));
    // (a server error comes back as JSON with an error message, shown above the names)
  }, []);

  async function submitEmail(resend = false) {
    if (busy) return;
    if (!email.trim() || !password) return setErr('Enter your email and password.');
    if (needCode && !resend && !/^\d{6}$/.test(code.replace(/\s/g, ''))) return setErr(sms ? 'Enter the 6-digit code from the text message.' : 'Enter the 6-digit code from your authenticator app.');
    setBusy(true);
    setErr('');
    try {
      const r = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: email.trim(), password, code: needCode && !resend ? code.replace(/\s/g, '') : undefined, resend: resend || undefined }) });
      const d = await r.json().catch(() => ({ error: `Server problem (code ${r.status}). Try again in a minute.` }));
      if (d.needCode) {
        setNeedCode(true);
        if (d.setup) setSetup(d.setup);
        setSms(d.sms || '');
        if (d.demoCode) setDemoCode(d.demoCode);
        setCode('');
        if (d.error) setErr(d.error);
      } else if (!r.ok) {
        setErr(d.error || `Could not sign in (code ${r.status})`);
        setPassword('');
      } else if (d.tablet) window.location.reload();
      else onIn(d);
    } catch {
      setErr("Couldn't reach the server. Check the signal or wifi and try again.");
    } finally {
      setBusy(false);
    }
  }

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
      } else onIn(d);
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

  // A keyboard works on the keypad too.
  useEffect(() => {
    if (!who || mode !== 'pin') return;
    const h = (e: KeyboardEvent) => {
      if (/^\d$/.test(e.key)) press(e.key);
      else if (e.key === 'Backspace') press('back');
      else if (e.key === 'Enter') press('ok');
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  });

  // Only shown when something is wrong.
  const problem = offline ? 'No signal. Check the wifi and try again.' : loadErr ? 'Server problem. Try again in a minute.' : '';

  // Yard tablets: the original sign in. Tap your name, then type the PIN on the big keypad.
  if (mode === 'pin' && !needsSetup)
    return (
      <div className="login">
        <div className="lg">
          <img src={logo || '/logo.svg'} alt="O'Brien Logistics" />
          <h1 className="greet">{who ? hi : hello}</h1>
          {offline && <p className="err">No signal. Sign in needs signal the first time each shift.</p>}
          {loadErr && <p className="err">{loadErr} Try again in a minute.</p>}
          {!who ? (
            <>
              {forkliftOnly ? (
                <form
                  className="packer"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const c = packer.trim().toUpperCase();
                    if (!c) return setErr('Type your user code.');
                    const m = (staff ?? []).filter((p) => p.code === c);
                    if (m.length === 0) return setErr(`No forklift operator has user code ${c}.`);
                    if (m.length > 1) return setErr(`Two people use ${c}. Ask a supervisor to change one of them.`);
                    setWho(m[0]); setHi(greeting(m[0].name)); setPin(''); setErr(''); setPacker('');
                  }}
                >
                  <p className="lp">Type your user code</p>
                  <input
                    aria-label="User code"
                    placeholder="e.g. APE"
                    autoFocus
                    autoCapitalize="characters"
                    autoComplete="off"
                    autoCorrect="off"
                    spellCheck={false}
                    maxLength={6}
                    value={packer}
                    onChange={(e) => { setPacker(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '')); setErr(''); }}
                  />
                  <button type="submit">Next</button>
                  <p className="err" role="alert">{err}</p>
                </form>
              ) : (
                <>
                  <p className="lp">Who are you?</p>
                  <div className="names">
                    {(staff ?? []).map((p) => (
                      <button key={p.id} onClick={() => { setWho(p); setHi(greeting(p.name)); setPin(''); setErr(''); }}>
                        {p.name}
                      </button>
                    ))}
                  </div>
                </>
              )}
              {staff && staff.length === 0 && <p className="lp">{forkliftOnly ? 'No forklift operators set up yet.' : 'No staff set up yet.'}</p>}
              {(forkliftOnly || emailAny) && (
                <button className="linkbtn" onClick={() => { setMode('email'); setErr(''); }}>
                  {forkliftOnly ? 'Office sign in' : 'Sign in with email'}
                </button>
              )}
            </>
          ) : (
            <>
              <p className="lp">Enter your PIN</p>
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

  return (
    <div className="login wl">
      <div className="lg">
        <img className="wl-logo" src="/logo-dark.svg" alt="O'Brien Logistics" />
        {!needsSetup && (
          <>
            <h1>Staff login</h1>
            <p className="wl-date">{date}</p>
          </>
        )}
        {needsSetup ? (
          <FirstPerson onIn={onIn} />
        ) : mode === 'email' ? (
          <form
            className="wl-form"
            onSubmit={(e) => {
              e.preventDefault();
              submitEmail();
            }}
          >
            {!needCode ? (
              <>
                <label className="wl-lab" htmlFor="wl-email">Email</label>
                <input className="wl-in" id="wl-email" type="email" autoComplete="username" value={email} onChange={(e) => { setEmail(e.target.value); setErr(''); }} />
                <label className="wl-lab" htmlFor="wl-password">Password</label>
                <input className="wl-in" id="wl-password" type="password" autoComplete="current-password" value={password} onChange={(e) => { setPassword(e.target.value); setErr(''); }} />
              </>
            ) : (
              <>
                {sms ? (
                  <p className="lp">We&apos;ve texted a 6-digit code to {sms}. Type it here.{demoCode && <> (Demo mode: the code is <b>{demoCode}</b>.)</>}</p>
                ) : setup ? (
                  <div className="wl-setup">
                    <p className="lp">Set up your sign-in code. Open an authenticator app on your phone (Google Authenticator, Microsoft Authenticator or similar), add an account and scan this:</p>
                    <img src={setup.qr} alt="QR code for your authenticator app" width={220} height={220} />
                    <p className="lp" style={{ fontSize: 13 }}>Can&apos;t scan? Type this key instead: <b style={{ fontFamily: 'ui-monospace,monospace', letterSpacing: '.04em' }}>{setup.key}</b></p>
                    <p className="lp">Then type the 6-digit code it shows.</p>
                  </div>
                ) : (
                  <p className="lp">Enter the 6-digit code from your authenticator app.</p>
                )}
                <input className="wl-in" aria-label="6-digit code" placeholder="6-digit code" inputMode="numeric" autoComplete="one-time-code" autoFocus maxLength={7} value={code} onChange={(e) => { setCode(e.target.value.replace(/[^\d ]/g, '')); setErr(''); }} />
              </>
            )}
            <button className="wl-btn" type="submit" disabled={busy}>{busy ? 'Signing in…' : needCode ? 'Confirm' : 'Sign in'}</button>
            {err && <p className="err" role="alert">{err}</p>}
            {needCode && (
              <button type="button" className="linkbtn" onClick={() => { setNeedCode(false); setSetup(null); setSms(''); setDemoCode(''); setCode(''); setPassword(''); setErr(''); }}>
                Start again
              </button>
            )}
            {needCode && sms && (
              <button type="button" className="linkbtn" onClick={() => { setCode(''); submitEmail(true); }} disabled={busy}>
                Text me a new code
              </button>
            )}
            {(forkliftOnly || pinBack) && !needCode && (
              <button type="button" className="linkbtn" onClick={() => { setMode('pin'); setErr(''); }}>
                {forkliftOnly ? 'Back to forklift sign in' : 'Back to names'}
              </button>
            )}
          </form>
        ) : (
          <form
            className="wl-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (!who) return setErr('Choose your name.');
              if (pin.length !== 4) return setErr('Enter your 4-number PIN.');
              submit();
            }}
          >
            <select
              className="wl-in"
              aria-label="Your name"
              value={who?.id ?? ''}
              onChange={(e) => {
                setWho((staff ?? []).find((p) => p.id === e.target.value) ?? null);
                setPin('');
                setErr('');
              }}
            >
              <option value="">Choose your name</option>
              {(staff ?? []).map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
            {who && (
              <input
                className="wl-in"
                aria-label="PIN"
                placeholder="4-number PIN"
                type="password"
                inputMode="numeric"
                autoComplete="off"
                autoFocus
                maxLength={4}
                value={pin}
                onChange={(e) => {
                  setErr('');
                  const v = e.target.value.replace(/\D/g, '').slice(0, 4);
                  setPin(v);
                  if (v.length === 4) submit(v);
                }}
              />
            )}
            <button className="wl-btn" type="submit" disabled={busy}>{busy ? 'Signing in…' : 'Sign In'}</button>
            {err && <p className="err" role="alert">{err}</p>}
          </form>
        )}
        {staff && staff.length === 0 && !needsSetup && mode === 'pin' && <p className="lp">No staff set up yet.</p>}
        {mode === 'email' && !needsSetup && !forkliftOnly && !needCode && <a className="linkbtn wl-tablet" href="/tablet">Set up as a yard tablet</a>}
        {problem && <p className="err wl-problem" role="alert">{problem}</p>}
        {demo && mode === 'pin' && <p className="wl-note">Demo mode: every PIN is 1234.</p>}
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
