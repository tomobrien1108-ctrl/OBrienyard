'use client';
import { useEffect, useMemo, useRef, useState } from 'react';
import { DndContext, DragOverlay, pointerWithin, rectIntersection, type CollisionDetection, MouseSensor, TouchSensor, useDraggable, useDroppable, useSensor, useSensors, type DragEndEvent, type DragStartEvent } from '@dnd-kit/core';
import { BOARDS, DESTINATIONS, LOADS, loadOf, type LoadKey, TAGS, isTag, TRAY, TRUCKS, findZone, placeLabel, type BoardDef, type TagKey, type ZoneDef } from '@/lib/config';
import { AT_RISK_DAYS, clockFor, fmtDateTime, tileDays, todayISO } from '@/lib/days';
import { newOpId, type Me } from '@/lib/sync';
import { stepFor, stillAsLeft, type UndoStep } from '@/lib/undo-steps';
import type { Container, Movement, Op } from '@/lib/types';
import type { SyncStatus } from './App';
import Sheet from './Sheet';
import GateIn from './GateIn';
import SheetSync from './SheetSync';
import UndoUploads from './UndoUploads';
import StaffAdmin from './StaffAdmin';

export type Toast = { key: string; text: string; bad?: boolean; ms?: number; action?: { label: string; run: () => void } };

type Props = {
  me: Me;
  demo: boolean;
  containers: Container[];
  movements: Movement[];
  pendingIds: Set<string>;
  queued: number;
  status: SyncStatus;
  lastSync: string;
  enqueue: (op: Op) => void;
  sun: boolean;
  toggleSun: () => void;
  signOut: () => void;
  toasts: Toast[];
  toast: (t: Omit<Toast, 'key'>) => void;
  dismiss: (key: string) => void;
  logo: string;
};

function usePref<T>(key: string, initial: T) {
  const [v, setV] = useState<T>(initial);
  useEffect(() => {
    try {
      const s = localStorage.getItem(key);
      if (s) setV(JSON.parse(s));
    } catch {}
  }, [key]);
  const set = (n: T) => {
    setV(n);
    try {
      localStorage.setItem(key, JSON.stringify(n));
    } catch {}
  };
  return [v, set] as const;
}

// Drop where the finger is; if the finger is between boxes, use whatever the dragged tile overlaps most.
const collision: CollisionDetection = (args) => {
  const hits = pointerWithin(args);
  return hits.length ? hits : rectIntersection(args);
};

const dropId = (board: string, zone: string, slot: string) => `drop|${board}|${zone}|${slot}`;

export default function Board(p: Props) {
  const [boardId, setBoardId] = useState('import-export');
  const [sel, setSel] = useState<string | null>(null);
  const [gateIn, setGateIn] = useState(false);
  const [confirmOut, setConfirmOut] = useState<string | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [hit, setHit] = useState<string | null>(null);
  const [hiddenCols, setHiddenCols] = usePref<Record<string, string[]>>('yard-hidden-cols', {});
  const [hiddenCust, setHiddenCust] = usePref<string[]>('yard-hidden-cust', []);
  // Import until it's reused (from the containers sheet, or moved to Export); then Export.
  const [hiddenSides, setHiddenSides] = usePref<string[]>('yard-hidden-sides', []);
  const [hiddenLoads, setHiddenLoads] = usePref<string[]>('yard-hidden-loads', []);
  // Stripe colours switched off on this tablet ('sides' = Import/Export, 'loads' = Full/Empty). Containers still show.
  const [stripesOff, setStripesOff] = usePref<string[]>('yard-stripes-off', []);
  const [coloursOff, setColoursOff] = usePref<string[]>('yard-colours-off', []);
  // Which Key & filters sections are dropped down (closed by default to keep the panel short).
  const [openGroups, setOpenGroups] = usePref<string[]>('yard-open-groups', []);
  const [lq, setLq] = useState('');
  const [viewOpen, setViewOpen] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [bunkerOpen, setBunkerOpen] = useState(false);
  const [undoOpen, setUndoOpen] = useState(false);
  const [truck, setTruck] = useState('');
  const [dest, setDest] = useState('');
  const [outWeight, setOutWeight] = useState('');
  const [outKind, setOutKind] = useState<'dehire' | 'export' | null>(null);
  // Drivers and destinations from recent gate-outs, newest first, as quick picks after the usual ones.
  const recentPicks = useMemo(() => {
    const drivers: string[] = [...TRUCKS];
    const dests: string[] = [...DESTINATIONS];
    for (const m of [...p.movements].sort((a, b) => b.at.localeCompare(a.at))) {
      if (m.action !== 'gate-out' || !m.detail) continue;
      for (const part of m.detail.split(' · ')) {
        const d = part.match(/^(?:Driver|Truck): (.+)$/)?.[1];
        const t = part.match(/^To: (.+)$/)?.[1];
        if (d && !drivers.includes(d) && drivers.length < TRUCKS.length + 6) drivers.push(d);
        if (t && !dests.includes(t) && dests.length < DESTINATIONS.length + 6) dests.push(t);
      }
    }
    return { drivers, dests };
  }, [p.movements]);
  // Colour scheme for this tablet: dark, or a light board under a dark top bar. Sunlight still overrides both.
  const [look, setLook] = useState<'dark' | 'split'>('dark');
  useEffect(() => setLook(document.documentElement.dataset.look === 'split' ? 'split' : 'dark'), []);
  const chooseLook = (k: 'dark' | 'split') => {
    setLook(k);
    if (k === 'split') document.documentElement.dataset.look = 'split';
    else delete document.documentElement.dataset.look;
    try {
      localStorage.setItem('yard-look', k);
    } catch {}
  };
  const [staffOpen, setStaffOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [logAll, setLogAll] = useState(false);
  const lastDrag = useRef(0);
  const today = todayISO();

  useEffect(() => {
    const route = () => {
      const h = location.hash.slice(1);
      setBoardId(BOARDS.some((b) => b.id === h) ? h : 'import-export');
    };
    route();
    addEventListener('hashchange', route);
    return () => removeEventListener('hashchange', route);
  }, []);

  const B: BoardDef = BOARDS.find((b) => b.id === boardId)!;
  const onBoard = useMemo(() => p.containers.filter((c) => c.board === boardId), [p.containers, boardId]);
  const shown = onBoard.filter((c) => !hiddenCust.includes(c.customer || 'None') && (!B.colourTags || !hiddenSides.includes(sideOf(c))) && !hiddenLoads.includes(loadOf(c)));
  const H = hiddenCols[boardId] || [];
  const zones = B.zones.filter((z) => !H.includes(z.id));
  const inSlot = (zone: string, slot: string) => shown.filter((c) => c.zone === zone && c.slot === slot).sort((a, b) => a.updated_at.localeCompare(b.updated_at));
  const tray = shown.filter((c) => c.zone === TRAY.zone || !findZone(boardId, c.zone)?.slots.some((s) => s.id === c.slot));
  const byId = useMemo(() => new Map(p.containers.map((c) => [c.id, c])), [p.containers]);

  // ---- Undo (Excel-style): every change made here can be stepped back, newest first. ----
  const [undoSteps, setUndoSteps] = useState<UndoStep[]>([]);
  const stepsRef = useRef<UndoStep[]>([]);
  const setSteps = (s: UndoStep[]) => {
    stepsRef.current = s.slice(-50);
    setUndoSteps(stepsRef.current);
  };
  // Send a change and remember how to undo it. Returns the undo step, if it has one.
  function send(op: Op): UndoStep | null {
    const step = stepFor(op, byId.get(op.container));
    p.enqueue(op);
    if (step) setSteps([...stepsRef.current, step]);
    return step;
  }
  function undo(only?: string) {
    const steps = stepsRef.current;
    const step = steps.at(-1);
    if (!step) return;
    if (only && step.id !== only) {
      p.toast({ text: 'Something else has changed since. Use Undo at the top to step back.', bad: true });
      return;
    }
    setSteps(steps.slice(0, -1));
    if (!stillAsLeft(step, byId.get(step.container))) {
      p.toast({ text: `Can't undo the ${step.label}: it has changed since.`, bad: true });
      return;
    }
    for (const op of step.make()) p.enqueue(op);
    p.toast({ text: `Undone: ${step.label}` });
  }
  const undoRef = useRef(undo);
  undoRef.current = undo;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.key.toLowerCase() !== 'z') return;
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) return;
      e.preventDefault();
      undoRef.current();
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, []);

  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    // Hold for a moment before dragging, so a quick swipe still scrolls the page.
    useSensor(TouchSensor, { activationConstraint: { delay: 140, tolerance: 12 } })
  );

  function move(c: Container, zone: string, slot: string) {
    const z = findZone(c.board, zone);
    if (z?.capacity != null) {
      const n = p.containers.filter((x) => x.board === c.board && x.zone === zone && x.slot === slot && x.id !== c.id).length;
      if (n >= z.capacity) {
        p.toast({ text: `${placeLabel(c.board, zone, slot)} already has a container in it.`, bad: true });
        return;
      }
    }
    const step = send({ opId: newOpId(), at: new Date().toISOString(), type: 'move', container: c.id, board: c.board, zone, slot });
    if (navigator.vibrate) navigator.vibrate(30);
    setHit(c.id);
    setTimeout(() => setHit((h) => (h === c.id ? null : h)), 1200);
    p.toast({
      text: `${c.id} moved to ${placeLabel(c.board, zone, slot)}`,
      action: step ? { label: 'Undo', run: () => undo(step.id) } : undefined,
    });
  }

  function onDragStart(e: DragStartEvent) {
    setDragId(String(e.active.id));
    if (navigator.vibrate) navigator.vibrate(15);
  }
  function onDragEnd(e: DragEndEvent) {
    setDragId(null);
    lastDrag.current = Date.now();
    const c = byId.get(String(e.active.id));
    const over = e.over?.id ? String(e.over.id) : null;
    if (!c || !over) return;
    if (over === 'gateout') return setConfirmOut(c.id);
    if (over === 'tray') return c.zone === TRAY.zone ? undefined : move(c, TRAY.zone, TRAY.slot);
    const [, board, zone, slot] = over.split('|');
    if (board !== c.board || (zone === c.zone && slot === c.slot)) return;
    move(c, zone, slot);
  }

  function open(id: string) {
    if (Date.now() - lastDrag.current < 300) return;
    setSel(id);
  }

  function doGateOut(id: string) {
    const step = send({ opId: newOpId(), at: new Date().toISOString(), type: 'gate-out', container: id, truck: truck.trim() || null, dest: dest.trim() || null, out: outKind, export_weight: outWeight.trim() && Number(outWeight) >= 0 && Number(outWeight) < 100 ? Number(outWeight) : null });
    setConfirmOut(null);
    setTruck('');
    setDest('');
    setOutKind(null);
    setOutWeight('');
    setSel(null);
    p.toast({ text: `${id} gated out`, action: step ? { label: 'Undo', run: () => undo(step.id) } : undefined });
  }

  // ---- Stats ----
  const zc = (z: string) => onBoard.filter((c) => c.zone === z).length;
  let tiles: [string, string | number, string][];
  if (boardId === 'import-export') {
    // At risk: 3 or fewer free days left. Near end: 4 to 7 left. Over: past free days.
    let near = 0,
      risk = 0,
      over = 0;
    for (const c of onBoard) {
      if (c.zone === 'on-vessel') continue;
      const k = clockFor(c, today);
      if (k.level === 'over') over++;
      else if (k.level === 'near') {
        if (k.left != null && k.left <= AT_RISK_DAYS) risk++;
        else near++;
      }
    }
    const docks = findZone(boardId, 'dock')!.slots;
    const used = docks.filter((s) => onBoard.some((c) => c.zone === 'dock' && c.slot === s.id)).length;
    tiles = [
      ['Containers in yard', zc('import') + zc('asphalt') + zc('dock') + zc('export') + zc(TRAY.zone), 'var(--accent)'],
      ['On vessel', zc('on-vessel'), 'var(--accent)'],
      ['Imports at MIT', zc('mit'), 'var(--accent)'],
      ['Exports', zc('export'), 'var(--accent)'],
      ['At customer', zc('at-customer'), 'var(--accent)'],
      ['Docks in use', `${used}/${docks.length}`, 'var(--accent)'],
      ['Free days near end', near, near ? 'var(--warn)' : 'var(--ok)'],
      ['At risk containers', risk, risk ? 'var(--bad)' : 'var(--ok)'],
      ['Over free days', over, over ? 'var(--bad)' : 'var(--ok)'],
    ];
  } else tiles = B.zones.map((z) => [z.name, zc(z.id), 'var(--accent)']);

  const custList = [...new Set(onBoard.map((c) => c.customer || 'None'))].sort((a, b) => (a === 'None' ? 1 : b === 'None' ? -1 : a.localeCompare(b)));
  const toggle = (arr: string[], v: string) => (arr.includes(v) ? arr.filter((x) => x !== v) : [...arr, v]);

  // ---- Log ----
  const q = lq.replace(/\s/g, '').toUpperCase();
  const custOf = (id: string) => byId.get(id)?.customer || '';
  const logRows = p.movements.filter((m) => m.board === boardId && (!q || m.container_id.includes(q) || custOf(m.container_id).toUpperCase().includes(q) || m.staff_name.toUpperCase().includes(q)));
  const place = (m: Movement, s: string | null) => (s ? placeLabel(m.board, s.split('/')[0], s.split('/')[1]) : '');
  const logText = (m: Movement) =>
    m.action === 'gate-in' ? ['Gate in', place(m, m.to_place)] : m.action === 'gate-out' ? ['Gate out', `from ${place(m, m.from_place)}${m.detail ? ` · ${m.detail}` : ''}`] : m.action === 'update' ? ['Details changed', (m.detail || '').replace(/\bload:/g, 'full/empty:')] : [m.from_place ? `Moved from ${place(m, m.from_place)}` : 'Moved', place(m, m.to_place)];

  const drag = dragId ? byId.get(dragId) : null;
  const selected = sel ? byId.get(sel) : null;
  const syncText = p.status === 'offline' ? (p.queued ? `No signal · ${p.queued} waiting` : 'No signal') : p.queued ? `Sending ${p.queued}…` : p.status === 'error' ? 'Server problem, retrying' : 'All saved';

  const tile = (c: Container) => (
    <Tile key={c.id} c={c} colours={B.colourTags} off={coloursOff} stripesOff={stripesOff} days={B.dayCounts} today={today} canMove={p.me.canMove} pending={p.pendingIds.has(c.id)} hit={hit === c.id} onOpen={open} />
  );

  return (
    <DndContext sensors={sensors} collisionDetection={collision} onDragStart={onDragStart} onDragEnd={onDragEnd} onDragCancel={() => setDragId(null)} autoScroll={{ threshold: { x: 0, y: 0.1 }, acceleration: 5 }}>
      <header className="hdr">
        <div className="brand">
          <img src={p.logo} alt="O'Brien Logistics" />
          <span>YARD</span>
        </div>
        <nav className="tabs" aria-label="Boards">
          {BOARDS.map((b) => (
            <button key={b.id} className="tab" aria-current={b.id === boardId ? 'page' : undefined} onClick={() => (location.hash = b.id)}>
              {b.name}
            </button>
          ))}
        </nav>
        <div className="sp" />
        <div className={`sync ${p.status === 'offline' || p.status === 'error' ? 'off' : p.queued ? 'wait' : ''}`} role="status" title={`Last updated ${fmtDateTime(p.lastSync)}`}>
          <i />
          <span className={syncText === 'All saved' ? 'hl' : undefined}>{syncText}</span>
        </div>
        {p.me.canMove && (
          <button className="hbtn undo" onClick={() => undo()} disabled={!undoSteps.length} title={undoSteps.length ? `Undo the ${undoSteps.at(-1)!.label} (Ctrl+Z)` : 'Nothing to undo'}>
            ↶ <span className="hl">Undo</span>
          </button>
        )}
        <a className="hbtn" href="/dock" title="Dock bookings, dock timeline, driver check-in and forklift jobs">
          Dock
        </a>
        {p.me.portal !== false && (
          <a className="hbtn" href="/portal" title="Driver portal: truck bookings, dispatch timeline and the drivers' phone app">
            Drivers
          </a>
        )}
        <button className={`hbtn ${p.sun ? 'on' : ''}`} onClick={p.toggleSun} aria-pressed={p.sun} title="Sunlight mode">
          ☀ <span className="hl">Sunlight</span>
        </button>
        <span className="who">{p.me.name}{p.me.canMove ? '' : ' (view only)'}</span>
        <button className={`hbtn gear ${settingsOpen ? 'on' : ''}`} onClick={() => setSettingsOpen(true)} aria-haspopup="dialog" aria-label="Settings" title="Settings" style={{ fontSize: 22 }}>⚙</button>
      </header>
      {p.demo && <div className="demo-banner">Demo mode: sample data, not connected to the database. Changes reset when the server restarts.</div>}

      <div className="wrap">
        <div className="stats" aria-label="Today's numbers">
          {tiles.map(([l, n, col]) => (
            <div className="st" key={l}>
              <div className="sl">{l}</div>
              <div className="sn" style={{ color: col }}>{n}</div>
            </div>
          ))}
        </div>

        <div className={`view ${viewOpen ? 'open' : ''}`} id="view-panel" aria-label="Key and filters">
          {B.colourTags && (
          <Group label="Import / Export" open={openGroups.includes('sides')} flagged={hiddenSides.length > 0 || stripesOff.includes('sides')} onToggle={() => setOpenGroups(toggle(openGroups, 'sides'))}>
            {(['import', 'export'] as const).map((side) => (
              <button key={side} className={`tg side-${side}`} aria-pressed={!hiddenSides.includes(side)} onClick={() => setHiddenSides(toggle(hiddenSides, side))}>
                {side === 'import' ? 'Import' : 'Export'} · {onBoard.filter((c) => sideOf(c) === side).length}
              </button>
            ))}
            <button className="tg" onClick={() => setStripesOff(toggle(stripesOff, 'sides'))}>{stripesOff.includes('sides') ? 'Colours on' : 'Colours off'}</button>
          </Group>
          )}
          <Group label="Full / Empty" open={openGroups.includes('loads')} flagged={hiddenLoads.length > 0 || stripesOff.includes('loads')} onToggle={() => setOpenGroups(toggle(openGroups, 'loads'))}>
            {(Object.keys(LOADS) as LoadKey[]).map((k) => (
              <button key={k} className={`tg ld-${k}`} aria-pressed={!hiddenLoads.includes(k)} onClick={() => setHiddenLoads(toggle(hiddenLoads, k))}>
                {LOADS[k].label} · {onBoard.filter((c) => loadOf(c) === k).length}
              </button>
            ))}
            <button className="tg" onClick={() => setStripesOff(toggle(stripesOff, 'loads'))}>{stripesOff.includes('loads') ? 'Colours on' : 'Colours off'}</button>
          </Group>
          <Group label="Customers" open={openGroups.includes('cust')} flagged={hiddenCust.length > 0} onToggle={() => setOpenGroups(toggle(openGroups, 'cust'))}>
            {custList.map((k) => (
              <button key={k} className="tg" aria-pressed={!hiddenCust.includes(k)} onClick={() => setHiddenCust(toggle(hiddenCust, k))}>
                {k} · {onBoard.filter((c) => (c.customer || 'None') === k).length}
              </button>
            ))}
          </Group>
          {B.colourTags && (
            <Group label="Loading" open={openGroups.includes('loading')} flagged={coloursOff.length > 0} onToggle={() => setOpenGroups(toggle(openGroups, 'loading'))}>
              {(Object.keys(TAGS) as TagKey[]).map((k) => {
                const isOff = coloursOff.includes(k);
                return (
                  <button key={k} className="tg" aria-pressed={!isOff} onClick={() => setColoursOff(toggle(coloursOff, k))} style={isOff ? undefined : { background: TAGS[k].bg, color: TAGS[k].fg, borderColor: TAGS[k].bg }}>
                    {TAGS[k].label} · {onBoard.filter((c) => c.tag === k).length}
                  </button>
                );
              })}
              <button className="tg" onClick={() => setColoursOff(coloursOff.length >= Object.keys(TAGS).length ? [] : Object.keys(TAGS))}>
                {coloursOff.length >= Object.keys(TAGS).length ? 'Colours on' : 'Colours off'}
              </button>
            </Group>
          )}
          <Group label="Columns" open={openGroups.includes('cols')} flagged={H.length > 0} onToggle={() => setOpenGroups(toggle(openGroups, 'cols'))}>
            {B.zones.map((z) => (
              <button key={z.id} className="tg" aria-pressed={!H.includes(z.id)} onClick={() => setHiddenCols({ ...hiddenCols, [boardId]: toggle(H, z.id) })}>
                {z.name}
              </button>
            ))}
            {H.length > 0 && <button className="tg" onClick={() => setHiddenCols({ ...hiddenCols, [boardId]: [] })}>Show all</button>}
          </Group>
        </div>

        <div className="actions">
          {p.me.canMove && (
            <button className="big" onClick={() => setGateIn(true)}>
              + Gate in
            </button>
          )}
          <TrayDrop canMove={p.me.canMove}>
            <span className="vl">To place{tray.length ? ` (${tray.length})` : ''}:</span>
            {tray.length ? tray.map(tile) : <span className="vl">{p.me.canMove ? 'Nothing waiting. New gate-ins land here, drag them to their spot.' : 'Nothing waiting.'}</span>}
          </TrayDrop>
          {p.me.canMove && <GateOutDrop />}
          <button className={`viewbtn ${viewOpen ? 'on' : ''}`} aria-expanded={viewOpen} aria-controls="view-panel" onClick={() => setViewOpen(!viewOpen)}>
            Key &amp; filters {hiddenCust.length + H.length + coloursOff.length + hiddenSides.length + hiddenLoads.length ? '•' : ''}
          </button>
        </div>

        <main className="board" style={{ gridTemplateColumns: `repeat(${Math.max(zones.length, 1)}, minmax(0, 1fr))` }}>
          {zones.length === 0 && <p className="note">All columns are hidden. Tap “Key & filters” to show them.</p>}
          {zones.map((z) => {
            const n = shown.filter((c) => c.zone === z.id).length;
            const sub = z.list ? `${n} container${n === 1 ? '' : 's'}` : `${z.slots.filter((s) => inSlot(z.id, s.id).length).length}/${z.slots.length} in use`;
            return (
              <section className="col" key={z.id}>
                <div className="head">
                  <h2>{z.name}</h2>
                  <div>{sub}</div>
                </div>
                {z.slots.map((s) => {
                  const cs = inSlot(z.id, s.id);
                  // The yard spots are shared: a dock taken on the other board is taken here too.
                  const other = z.capacity != null ? p.containers.filter((c) => c.board !== boardId && c.zone === z.id && c.slot === s.id) : [];
                  return (
                    <Slot key={s.id} id={dropId(boardId, z.id, s.id)} zone={z} full={z.capacity != null && p.containers.filter((c) => c.zone === z.id && c.slot === s.id && c.id !== dragId).length >= z.capacity} dragging={!!dragId} isEmpty={!cs.length && !other.length}>
                      {(z.slots.length > 1 || !z.list) && <div className="lbl">{s.label}</div>}
                      {cs.length ? cs.map(tile) : other.length ? <div className="empty">In use · {other.map((c) => c.id).join(', ')} ({BOARDS.find((b) => b.id === other[0].board)?.name.split(' ')[0]})</div> : <div className="empty">Empty</div>}
                    </Slot>
                  );
                })}
              </section>
            );
          })}
        </main>
        {B.note && <p className="note">{B.note}</p>}

        <section className="log">
          <div className="loghead">
            <h2>Movement log</h2>
            <input className="inp" value={lq} onChange={(e) => setLq(e.target.value)} placeholder="Filter by container, customer or name" aria-label="Filter the movement log" />
          </div>
          {logRows.length ? (
            <>
              <table>
                <thead>
                  <tr><th>When</th><th>Container</th><th>Movement</th><th>Where</th><th>Customer</th><th>Who</th></tr>
                </thead>
                <tbody>
                  {(logAll ? logRows : logRows.slice(0, 25)).map((m) => {
                    const [what, where] = logText(m);
                    return (
                      <tr key={m.id}>
                        <td className="w">{fmtDateTime(m.at)}</td>
                        <td>{byId.has(m.container_id) ? <button className="lk" onClick={() => setSel(m.container_id)}>{m.container_id}</button> : m.container_id}</td>
                        <td>{what}</td>
                        <td>{where}</td>
                        <td>{custOf(m.container_id)}</td>
                        <td>{m.staff_name}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {logRows.length > 25 && <button className="more" onClick={() => setLogAll(!logAll)}>{logAll ? 'Show fewer' : `Show all ${logRows.length} movements`}</button>}
            </>
          ) : (
            <p className="note">{p.movements.length ? 'No movements match.' : 'No movements yet. Every move is logged here automatically.'}</p>
          )}
        </section>
      </div>

      <DragOverlay dropAnimation={null}>{drag ? <TileView c={drag} colours={B.colourTags} off={coloursOff} stripesOff={stripesOff} days={B.dayCounts} today={today} className="overlay" /> : null}</DragOverlay>

      {selected && (
        <Sheet c={selected} board={B} movements={p.movements.filter((m) => m.container_id === selected.id)} canMove={p.me.canMove} enqueue={send} onClose={() => setSel(null)} onGateOut={() => setConfirmOut(selected.id)} />
      )}
      {gateIn && (
        <GateIn
          board={B}
          existing={new Set(p.containers.map((c) => c.id))}
          onCancel={() => setGateIn(false)}
          onSave={(op) => {
            const step = send(op);
            setGateIn(false);
            p.toast({ text: `${op.container} gated in to ${placeLabel(op.board, op.zone, op.slot)}${op.zone === TRAY.zone ? '. Drag it to its spot.' : ''}`, action: step ? { label: 'Undo', run: () => undo(step.id) } : undefined });
          }}
        />
      )}
      {settingsOpen && (
        <div className="modal-wrap" onClick={(e) => e.target === e.currentTarget && setSettingsOpen(false)}>
          <div className="modal" role="dialog" aria-label="Settings">
            <h2>Settings</h2>
            <label>Colours</label>
            <div className="seg" style={{ marginBottom: 14 }}>
              {([['dark', 'Dark'], ['split', 'Light board']] as const).map(([k, label]) => (
                <button key={k} aria-pressed={look === k} onClick={() => chooseLook(k)}>{label}</button>
              ))}
            </div>
            {p.me.canMove && (
              <>
                <label>Upload a sheet</label>
                <div className="seg" style={{ marginBottom: 14 }}>
                  <button onClick={() => { setSettingsOpen(false); setSheetOpen(true); }}>Containers sheet</button>
                  <button onClick={() => { setSettingsOpen(false); setBunkerOpen(true); }}>Bunker sheet</button>
                  {p.me.isAdmin && <button onClick={() => { setSettingsOpen(false); setUndoOpen(true); }}>Undo upload</button>}
                </div>
              </>
            )}
            <label>Account</label>
            <div className="seg" style={{ marginBottom: 14 }}>
              {p.me.isAdmin && <button onClick={() => { setSettingsOpen(false); setStaffOpen(true); }}>Staff</button>}
              <button onClick={p.signOut}>Sign out</button>
            </div>
            {p.me.isAdmin && <TabletSetting />}
            <div className="btns">
              <button onClick={() => setSettingsOpen(false)}>Close</button>
            </div>
          </div>
        </div>
      )}
      {staffOpen && <StaffAdmin me={p.me.name} onClose={() => setStaffOpen(false)} />}
      {sheetOpen && <SheetSync onClose={() => setSheetOpen(false)} onDone={() => p.toast({ text: 'Board updated from the containers sheet' })} />}
      {bunkerOpen && <SheetSync kind="bunker" onClose={() => setBunkerOpen(false)} onDone={() => p.toast({ text: 'Board updated from the Bunker sheet' })} />}
      {undoOpen && <UndoUploads onClose={() => setUndoOpen(false)} onDone={() => p.toast({ text: 'Upload undone' })} />}
      {confirmOut && (
        <div className="modal-wrap" onClick={(e) => e.target === e.currentTarget && setConfirmOut(null)}>
          <div className="modal" role="alertdialog" aria-label="Confirm gate out">
            <h2>Gate out {confirmOut}?</h2>
            <p className="lp">It comes off the board. Its history stays in the movement log.</p>
            <label>Going out as</label>
            <div className="seg" style={{ marginBottom: 8 }}>
              {([['dehire', 'Dehire'], ['export', 'Export']] as const).map(([k, l]) => (
                <button key={k} style={{ flex: 1, fontSize: 18 }} aria-pressed={outKind === k} onClick={() => setOutKind(outKind === k ? null : k)}>{l}</button>
              ))}
            </div>
            <label htmlFor="out-weight">Weight from the reach (tonnes)</label>
            <input id="out-weight" className="inp" style={{ width: '100%', fontSize: 22, marginBottom: 4 }} inputMode="decimal" placeholder="e.g. 3.8" value={outWeight} onChange={(e) => setOutWeight(e.target.value.replace(/[^0-9.]/g, ''))} />
            <label htmlFor="truck">Driver</label>
            <div className="seg" style={{ flexWrap: 'wrap', marginBottom: 8 }}>
              {recentPicks.drivers.map((t) => (
                <button key={t} className={truck === t ? 'on' : ''} aria-pressed={truck === t} onClick={() => setTruck(truck === t ? '' : t)}>{t}</button>
              ))}
            </div>
            <input id="truck" className="inp" style={{ width: '100%', textTransform: 'none', letterSpacing: 0 }} maxLength={40} placeholder="Or type another driver (optional)" value={truck} onChange={(e) => setTruck(e.target.value)} />
            <label htmlFor="dest">Where it's going</label>
            <div className="seg" style={{ flexWrap: 'wrap', marginBottom: 8 }}>
              {recentPicks.dests.map((t) => (
                <button key={t} className={dest === t ? 'on' : ''} aria-pressed={dest === t} onClick={() => setDest(dest === t ? '' : t)}>{t}</button>
              ))}
            </div>
            <input id="dest" className="inp" style={{ width: '100%', textTransform: 'none', letterSpacing: 0 }} maxLength={40} placeholder="Or type another place (optional)" value={dest} onChange={(e) => setDest(e.target.value)} />
            <div className="btns">
              <button onClick={() => setConfirmOut(null)}>Cancel</button>
              <button className="bad" onClick={() => doGateOut(confirmOut)}>Gate out</button>
            </div>
          </div>
        </div>
      )}

      <div className="toasts" aria-live="polite">
        {p.toasts.map((t) => (
          <div key={t.key} className={`toast ${t.bad ? 'bad' : ''}`}>
            <span>{t.text}</span>
            {t.action && (
              <button onClick={() => { t.action!.run(); p.dismiss(t.key); }}>{t.action.label}</button>
            )}
            <button className="plain" onClick={() => p.dismiss(t.key)} aria-label="Dismiss">✕</button>
          </div>
        ))}
      </div>
    </DndContext>
  );
}

// Managers can make this device a yard tablet (name + PIN sign in) or stop it being one.
function TabletSetting() {
  const [tablet, setTablet] = useState<boolean | null>(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    fetch('/api/device', { cache: 'no-store' }).then((r) => r.json()).then((d) => setTablet(!!d.tablet)).catch(() => {});
  }, []);
  async function set(on: boolean) {
    setErr('');
    const r = await fetch('/api/device', { method: on ? 'POST' : 'DELETE' }).catch(() => null);
    const d = await r?.json().catch(() => null);
    if (!r?.ok) return setErr(d?.error || 'Could not change it. Check the signal.');
    if (d.signedOut) return window.location.reload();
    setTablet(!!d.tablet);
  }
  if (tablet == null) return null;
  return (
    <>
      <label>This device</label>
      <p className="sub" style={{ marginTop: 0 }}>{tablet ? 'Yard tablet: staff sign in with their name and PIN.' : 'Not a yard tablet: sign in needs an email and password (once a manager has one). Tapping Yard tablet signs you out here.'}</p>
      <div className="seg" style={{ marginBottom: 14 }}>
        <button aria-pressed={tablet} onClick={() => !tablet && set(true)}>Yard tablet</button>
        <button aria-pressed={!tablet} onClick={() => tablet && set(false)}>Computer</button>
      </div>
      {err && <p className="err">{err}</p>}
    </>
  );
}

// A Key & filters section that drops down. The dot shows something in it is switched off.
function Group({ label, open, flagged, onToggle, children }: { label: string; open: boolean; flagged: boolean; onToggle: () => void; children: React.ReactNode }) {
  return (
    <div className={`vrow grp ${open ? 'open' : ''}`}>
      <button className="vhead" aria-expanded={open} onClick={onToggle}>
        <span className="vl">
          {label}
          {flagged ? ' •' : ''}
        </span>
        <span className="chev" aria-hidden>▾</span>
      </button>
      {open && <div className="vbody">{children}</div>}
    </div>
  );
}

function Slot({ id, zone, full, dragging, isEmpty, children }: { id: string; zone: ZoneDef; full: boolean; dragging: boolean; isEmpty: boolean; children: React.ReactNode }) {
  const { setNodeRef, isOver } = useDroppable({ id });
  const cls = ['box', zone.list ? 'list' : '', zone.slim ? 'slim' : '', isEmpty ? 'is-empty' : '', isOver ? (full ? 'full' : 'over') : '', dragging && full && isOver ? 'full' : ''].join(' ');
  return (
    <div ref={setNodeRef} className={cls}>
      {children}
    </div>
  );
}

function TrayDrop({ canMove, children }: { canMove: boolean; children: React.ReactNode }) {
  const { setNodeRef, isOver } = useDroppable({ id: 'tray', disabled: !canMove });
  return (
    <div ref={setNodeRef} className={`tray ${isOver ? 'over' : ''}`}>
      {children}
    </div>
  );
}

function GateOutDrop() {
  const { setNodeRef, isOver } = useDroppable({ id: 'gateout' });
  return (
    <div ref={setNodeRef} className={`gateout ${isOver ? 'over' : ''}`}>
      Drag here to gate out
    </div>
  );
}

type TileProps = { c: Container; colours: boolean; off: string[]; stripesOff: string[]; days: boolean; today: string };

function TileView({ c, colours, off, stripesOff, days, today, className = '', ref, ...rest }: TileProps & { className?: string; ref?: React.Ref<HTMLDivElement> } & React.HTMLAttributes<HTMLDivElement>) {
  const t = colours && isTag(c.tag) && !off.includes(c.tag) ? TAGS[c.tag] : null;
  return (
    <div ref={ref} className={`c ${days && !stripesOff.includes('sides') ? `side-${sideOf(c)}` : ''} ${stripesOff.includes('loads') ? '' : `load-${loadOf(c)}`} ${className}`} style={{ background: t?.bg ?? 'var(--plain-bg)', color: t?.fg ?? 'var(--plain-fg)' }} {...rest}>
      <b>{c.id}</b>
      <span className="cr">
        <span>{c.customer || ''}</span>
        <span>{days ? tileDays(c, today) : ''}</span>
      </span>
      <small>{c.line || ''}{c.size ? <span className="sz">{c.size}ft</span> : null}</small>
    </div>
  );
}

function Tile({ canMove, pending, hit, onOpen, ...v }: TileProps & { canMove: boolean; pending: boolean; hit: boolean; onOpen: (id: string) => void }) {
  const { setNodeRef, listeners, attributes, isDragging } = useDraggable({ id: v.c.id, disabled: !canMove });
  return (
    <TileView
      {...v}
      ref={setNodeRef}
      {...listeners}
      {...attributes}
      role="button"
      aria-label={`${v.c.id}${v.c.customer ? ', ' + v.c.customer : ''}. Tap for details${canMove ? ', hold and drag to move' : ''}.`}
      className={[isDragging ? 'dragging' : '', pending ? 'pending' : '', hit ? 'hit' : ''].join(' ')}
      onClick={() => onOpen(v.c.id)}
      onKeyDown={(e) => e.key === 'Enter' && onOpen(v.c.id)}
      onContextMenu={(e) => e.preventDefault()}
    />
  );
}

function sideOf(c: Container): 'import' | 'export' {
  return c.reused_at ? 'export' : 'import';
}
