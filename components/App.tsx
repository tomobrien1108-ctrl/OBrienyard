'use client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Login from './Login';
import Board, { type Toast } from './Board';
import type { Op } from '@/lib/types';
import { applyPending, clearCache, ERROR_TEXT, fetchBoard, loadCache, loadQueue, saveCache, saveQueue, sendOps, type Cached } from '@/lib/sync';

const POLL_MS = 5000;

export type SyncStatus = 'ok' | 'sending' | 'offline' | 'error';

export default function App() {
  const [ready, setReady] = useState(false);
  const [server, setServer] = useState<Cached | null>(null);
  const [queue, setQueue] = useState<Op[]>([]);
  const [signedOut, setSignedOut] = useState(false);
  const [status, setStatus] = useState<SyncStatus>('ok');
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [sun, setSun] = useState(false);
  const [checked, setChecked] = useState(false);
  const [errMsg, setErrMsg] = useState('');
  const [leaving, setLeaving] = useState(false);
  const queueRef = useRef<Op[]>([]);
  const busy = useRef(false);

  const toast = useCallback((t: Omit<Toast, 'key'>) => {
    const key = Math.random().toString(36).slice(2);
    setToasts((ts) => [...ts.slice(-2), { ...t, key }]);
    setTimeout(() => setToasts((ts) => ts.filter((x) => x.key !== key)), t.ms ?? 6000);
  }, []);
  const dismiss = useCallback((key: string) => setToasts((ts) => ts.filter((x) => x.key !== key)), []);

  const setQ = (q: Op[]) => {
    queueRef.current = q;
    saveQueue(q);
    setQueue(q);
  };

  const sync = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    try {
      const sending = queueRef.current;
      let failed: { op: Op; error: string }[] = [];
      if (sending.length) {
        setStatus('sending');
        const r = await sendOps(sending);
        if (r.kind === 'offline' || r.kind === 'error') {
          setStatus(r.kind === 'offline' ? 'offline' : 'error');
          return;
        }
        if (r.kind === 'signed-out') {
          setSignedOut(true);
          return;
        }
        const res = new Map(r.results.map((x) => [x.opId, x]));
        failed = sending.filter((o) => res.get(o.opId) && !res.get(o.opId)!.ok).map((o) => ({ op: o, error: res.get(o.opId)!.error || 'error' }));
        const done = new Set(r.results.map((x) => x.opId));
        // Fetch fresh state before dropping the sent changes, so the board doesn't flicker back.
        const b = await fetchBoard();
        if (b.kind === 'ok') {
          setServer(b.data);
          saveCache(b.data);
        }
        setQ(queueRef.current.filter((o) => !done.has(o.opId)));
      } else {
        const b = await fetchBoard();
        if (b.kind === 'leaving') {
          // No yard board for this person: on the way to the dock app, so show nothing.
          setLeaving(true);
          return;
        }
        if (b.kind === 'signed-out') {
          setSignedOut(true);
          return;
        }
        if (b.kind !== 'ok') {
          setStatus(b.kind === 'offline' ? 'offline' : 'error');
          if (b.kind === 'error') setErrMsg(b.message ?? '');
          return;
        }
        setErrMsg('');
        setServer(b.data);
        saveCache(b.data);
      }
      setSignedOut(false);
      setStatus('ok');
      for (const f of failed) {
        const what = f.op.type === 'move' ? 'Move' : f.op.type === 'gate-in' ? 'Gate in' : f.op.type === 'gate-out' ? 'Gate out' : 'Change';
        toast({ text: `${what} of ${f.op.container} wasn't saved: ${ERROR_TEXT[f.error] ?? f.error}. The board shows where it really is.`, bad: true, ms: 12000 });
      }
    } finally {
      busy.current = false;
      setChecked(true);
    }
  }, [toast]);

  useEffect(() => {
    setSun(document.documentElement.dataset.theme === 'sun');
    const c = loadCache();
    if (c) setServer(c);
    queueRef.current = loadQueue();
    setQueue(queueRef.current);
    setReady(true);
    if ('serviceWorker' in navigator && process.env.NODE_ENV === 'production') navigator.serviceWorker.register('/sw.js').catch(() => {});
    sync();
    const t = setInterval(() => document.visibilityState === 'visible' && sync(), POLL_MS);
    const wake = () => sync();
    window.addEventListener('online', wake);
    document.addEventListener('visibilitychange', wake);
    return () => {
      clearInterval(t);
      window.removeEventListener('online', wake);
      document.removeEventListener('visibilitychange', wake);
    };
  }, [sync]);

  const enqueue = useCallback(
    (op: Op) => {
      setQ([...queueRef.current, op]);
      setTimeout(sync, 0);
    },
    [sync]
  );

  const toggleSun = () => {
    const next = !sun;
    setSun(next);
    if (next) document.documentElement.dataset.theme = 'sun';
    else delete document.documentElement.dataset.theme;
    try {
      localStorage.setItem('yard-theme', next ? 'sun' : 'dark');
    } catch {}
  };

  async function signOut() {
    if (queueRef.current.length && !confirm(`${queueRef.current.length} change(s) haven't been sent yet. They will send after the next person signs in. Sign out anyway?`)) return;
    await fetch('/api/logout', { method: 'POST' }).catch(() => {});
    clearCache();
    setServer(null);
    setSignedOut(true);
  }

  const containers = useMemo(() => (server ? applyPending(server.containers, queue, server.me.name) : []), [server, queue]);
  const pendingIds = useMemo(() => new Set(queue.map((o) => o.container.replace(/\s/g, '').toUpperCase())), [queue]);
  const logo = sun ? '/logo-dark.svg' : '/logo.svg';

  // Show nothing until the server says who is signed in, so a saved board never flashes up for
  // someone signed out or without yard access. With no signal, the saved board still shows.
  if (!ready || !checked || leaving) return null;
  if (!signedOut && !server && status === 'error')
    return (
      <div className="login"><div className="lg"><img src={logo} alt="O'Brien Logistics" /><p className="err">{errMsg || 'The server had a problem.'}</p><button className="big" onClick={() => sync()}>Try again</button><br /><button className="linkbtn" onClick={signOut}>Sign out</button></div></div>
    );
  if (signedOut || !server)
    return signedOut || status !== 'offline' ? (
      <Login
        logo={logo}
        onIn={(d?: { dockRole?: string }) => {
          // Sent here from the Dock bookings or Driver portal page to sign in: go back to it.
          const next = new URLSearchParams(location.search).get('next');
          if (next && /^\/(dock|portal)(#[a-z]*)?$/.test(next)) {
            location.href = next;
            return;
          }
          // Dock bookings is the main app: everyone lands there. Forklift view users go to their screen.
          // The yard board is still at / through the "Yard board" link for people allowed to use it.
          location.href = d?.dockRole === 'forklift' ? '/dock#forklift' : '/dock';
        }}
      />
    ) : (
      <div className="login"><div className="lg"><img src={logo} alt="O'Brien Logistics" /><p className="lp">No signal and nothing saved on this device yet. Connect once to load the board.</p></div></div>
    );

  return (
    <Board
      me={server.me}
      demo={server.demo}
      containers={containers}
      movements={server.movements}
      pendingIds={pendingIds}
      queued={queue.length}
      status={status}
      lastSync={server.fetchedAt}
      enqueue={enqueue}
      sun={sun}
      toggleSun={toggleSun}
      signOut={signOut}
      toasts={toasts}
      toast={toast}
      dismiss={dismiss}
      logo={logo}
    />
  );
}
