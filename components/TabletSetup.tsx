'use client';
import { useEffect, useState } from 'react';

const EVERY_MS = 4000;

// A new yard tablet (/tablet): shows a one-time code for a Super user to type in under Settings > Yard tablets on
// their own phone or computer, then goes to the user code + PIN screen by itself. Nobody signs in here.
export default function TabletSetup() {
  const [code, setCode] = useState('');
  const [expired, setExpired] = useState(false);
  const [offline, setOffline] = useState(false);

  useEffect(() => {
    if (expired) return;
    let stopped = false;
    let shown = '';
    let timer: ReturnType<typeof setTimeout>;
    async function ask() {
      try {
        const r = await fetch('/api/device/code', { method: 'POST', cache: 'no-store', signal: AbortSignal.timeout(15000) });
        const d = await r.json();
        if (stopped) return;
        if (!r.ok) throw new Error();
        if (d.tablet) return window.location.replace('/');
        setOffline(false);
        // The server only gives a different code once the old one has run out. Stop there, so a page left open doesn't ask forever.
        if (shown && d.code !== shown) return setExpired(true);
        shown = d.code;
        setCode(d.code);
      } catch {
        if (stopped) return;
        setOffline(true);
      }
      timer = setTimeout(ask, EVERY_MS);
    }
    ask();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [expired]);

  return (
    <div className="login wl">
      <div className="lg ts">
        <img className="wl-logo" src="/logo-dark.svg" alt="O'Brien Logistics" />
        <h1>Set up this yard tablet</h1>
        {expired ? (
          <>
            <p className="lp ts-gap">That code has run out.</p>
            <button className="wl-btn" onClick={() => { setCode(''); setExpired(false); }}>Get a new code</button>
          </>
        ) : (
          <>
            <div className="ts-code" aria-live="polite">{code || '······'}</div>
            <p className="lp">A Super user types this code on their own phone or computer, in the dock app under <b>Settings</b>, <b>Yard tablets</b>.</p>
            <p className="lp">This screen then changes by itself. The code works once and lasts 15 minutes.</p>
          </>
        )}
        {offline && !expired && <p className="err" role="alert">No connection. Trying again.</p>}
        <a className="linkbtn ts-back" href="/">Back to sign in</a>
      </div>
    </div>
  );
}
