'use client';
import { useEffect, useState } from 'react';

type Person = { id: string; name: string; can_move: boolean; is_admin: boolean; email?: string | null };

// Managers add people, change PINs and permissions, and remove people who've left.
export default function StaffAdmin({ me, onClose }: { me: string; onClose: () => void }) {
  const [staff, setStaff] = useState<Person[]>([]);
  const [name, setName] = useState('');
  const [pin, setPin] = useState('');
  const [canMove, setCanMove] = useState(true);
  const [isAdmin, setIsAdmin] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [editing, setEditing] = useState<Person | null>(null);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');

  const load = () =>
    fetch('/api/staff', { cache: 'no-store' })
      .then((r) => r.json())
      .then((d) => setStaff(d.staff ?? []))
      .catch(() => setErr('No signal.'));
  useEffect(() => {
    load();
  }, []);

  function edit(p: Person | null) {
    setEditing(p);
    setName(p?.name ?? '');
    setPin('');
    setCanMove(p ? p.can_move : true);
    setIsAdmin(p ? p.is_admin : false);
    setEmail(p?.email ?? '');
    setPassword('');
    setErr('');
    setMsg('');
  }

  async function save() {
    setErr('');
    if (!name.trim()) return setErr('Enter a name.');
    if (!editing && !/^\d{4}$/.test(pin)) return setErr('Give them a 4-number PIN.');
    if (pin && !/^\d{4}$/.test(pin)) return setErr('The PIN must be 4 numbers.');
    if (password && password.length < 8) return setErr('The password needs at least 8 characters.');
    if (password && !email.trim()) return setErr('Add an email for the password.');
    const r = await fetch('/api/staff', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: name.trim(), pin: pin || null, canMove, isAdmin, email: email.trim() || null, password: password || null }) }).catch(() => null);
    const d = await r?.json().catch(() => null);
    if (!r?.ok) return setErr(d?.error || 'Could not save.');
    setMsg(`Saved ${name.trim()}.${pin ? ' Tell them their PIN.' : ''}${password ? ' Tell them their password.' : ''}`);
    edit(null);
    load();
  }

  async function remove(p: Person) {
    if (!confirm(`Remove ${p.name}? They won't be able to sign in. Their moves stay in the log.`)) return;
    const r = await fetch(`/api/staff?id=${encodeURIComponent(p.id)}`, { method: 'DELETE' }).catch(() => null);
    const d = await r?.json().catch(() => null);
    if (!r?.ok) return setErr(d?.error || 'Could not remove.');
    load();
  }

  const role = (p: Person) => (p.is_admin ? 'Manager' : p.can_move ? 'Can move' : 'View only');

  return (
    <div className="modal-wrap" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-label="Staff">
        <h2>Staff</h2>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 16 }}>
          <tbody>
            {staff.map((p) => (
              <tr key={p.id} style={{ borderBottom: '1px solid var(--line)' }}>
                <td style={{ padding: '8px 4px', fontWeight: 900 }}>{p.name}</td>
                <td style={{ padding: '8px 4px', color: 'var(--muted)' }}>{role(p)}{p.email ? ` · ${p.email}` : ''}</td>
                <td style={{ padding: '4px', textAlign: 'right', whiteSpace: 'nowrap' }}>
                  <button className="tg" onClick={() => edit(p)}>Change</button>{' '}
                  {p.name !== me && <button className="tg" onClick={() => remove(p)}>Remove</button>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        <h2 style={{ marginTop: 18, fontSize: 18 }}>{editing ? `Change ${editing.name}` : 'Add a person'}</h2>
        {!editing && (
          <>
            <label htmlFor="st-name">Name</label>
            <input id="st-name" className="inp" style={{ textTransform: 'none' }} value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" />
          </>
        )}
        <label htmlFor="st-pin">{editing ? 'New PIN (leave empty to keep it)' : 'PIN (4 numbers)'}</label>
        <input id="st-pin" className="inp" inputMode="numeric" maxLength={4} value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))} autoComplete="off" />
        <label htmlFor="st-email">Email (for signing in on a computer)</label>
        <input id="st-email" className="inp" style={{ textTransform: 'none' }} type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="off" placeholder="Leave empty for tablet only" />
        <label htmlFor="st-pw">{editing?.email ? 'New password (leave empty to keep it)' : 'Password (at least 8 characters)'}</label>
        <input id="st-pw" className="inp" style={{ textTransform: 'none' }} type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" />
        <label>What they can do</label>
        <div className="seg">
          <button aria-pressed={!canMove && !isAdmin} onClick={() => { setCanMove(false); setIsAdmin(false); }}>View only</button>
          <button aria-pressed={canMove && !isAdmin} onClick={() => { setCanMove(true); setIsAdmin(false); }}>Can move</button>
          <button aria-pressed={isAdmin} onClick={() => { setCanMove(true); setIsAdmin(true); }}>Manager</button>
        </div>
        <p className="sub">Managers can also add and remove staff, and set up yard tablets. Once a manager has an email and password, computers need them to sign in. Yard tablets keep the name and PIN.</p>
        <p className="err" role="alert">{err}</p>
        {msg && <p className="lp" style={{ fontSize: 15 }}>{msg}</p>}
        <div className="btns">
          <button onClick={editing ? () => edit(null) : onClose}>{editing ? 'Cancel' : 'Close'}</button>
          <button className="primary" onClick={save}>{editing ? 'Save' : 'Add'}</button>
        </div>
      </div>
    </div>
  );
}
