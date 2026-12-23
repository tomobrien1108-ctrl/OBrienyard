import 'server-only';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import bcrypt from 'bcryptjs';
import { findZone, isValidPlace } from './config';
import type { StaffLogin, BoardState, Container, Movement, Op, OpResult, Staff } from './types';
import { demoContainers, demoStaff } from './demo-data';
import { supabaseServiceKey, supabaseUrl } from './env';

// Staff rows go out with has_password (can they sign in with email + password?) and never the hash itself.
function noHash(r: Record<string, unknown>): Staff {
  const { password_hash, totp_secret, ...rest } = r;
  return { ...(rest as Staff), has_password: !!(rest.email && password_hash), has_totp: !!totp_secret };
}

const MAX_FAILS = 5;
const LOCK_MINUTES = 5;
const LOG_LIMIT = 500;

export interface Store {
  demo: boolean;
  listStaff(): Promise<Staff[]>;
  // One active person, for checking what they can do right now (null if removed).
  getStaff(id: string): Promise<Staff | null>;
  // Add someone, or change their PIN/permissions if the name already exists.
  saveStaff(name: string, pin: string | null, canMove: boolean, isAdmin: boolean, login?: StaffLogin): Promise<void>;
  // Change someone's name. Everything else about their sign-in stays the same.
  renameStaff(id: string, name: string): Promise<void>;
  removeStaff(id: string): Promise<void>;
  checkPin(staffId: string, pin: string): Promise<{ ok: true; staff: Staff } | { ok: false; error: 'locked' | 'wrong' }>;
  checkPassword(email: string, password: string): Promise<{ ok: true; staff: Staff } | { ok: false; error: 'locked' | 'wrong' }>;
  // Once a manager has an email sign in, computers must use it; only registered tablets get the name + PIN screen.
  hasEmailLogins(): Promise<boolean>;
  // Sign-in codes for Super users (authenticator app). secret: set up; pending: shown as a QR code, waiting for the first code.
  getTotp(id: string): Promise<{ secret: string | null; pending: string | null }>;
  setTotp(id: string, t: { secret?: string | null; pending?: string | null }): Promise<void>;
  // Wrong sign-in codes have their own count (a right password doesn't reset it): 5 wrong locks sign in for 5 minutes.
  noteFail(id: string): Promise<'locked' | 'wrong'>;
  codeOk(id: string): Promise<void>;
  // The sign-in code last texted to someone (hashed), when it runs out and when it was sent.
  getSmsCode(id: string): Promise<{ hash: string | null; expires: number; sent: number }>;
  setSmsCode(id: string, c: { hash: string; expires: number; sent: number } | null): Promise<void>;
  getState(): Promise<BoardState>;
  apply(op: Op, staffName: string): Promise<OpResult>;
  // Containers gated out on the board (id + ETA of that trip), so the sheet doesn't add them back.
  gatedOut(): Promise<{ id: string; eta: string | null }[]>;
  getSetting<T>(key: string): Promise<T | null>;
  setSetting(key: string, value: unknown): Promise<void>;
  // For undoing a sheet upload.
  uploadMovements(since: string): Promise<Movement[]>;
  movementsFor(ids: string[]): Promise<Movement[]>;
  getContainer(id: string): Promise<(Container & { active: boolean }) | null>;
  deleteContainer(id: string): Promise<void>;
}

const UPLOAD_NAME = '%sheet upload)';

function normalise(op: Op): Op {
  return { ...op, container: op.container.replace(/\s/g, '').toUpperCase() };
}

function validate(op: Op): string | null {
  if (!/^[0-9a-f-]{36}$/i.test(op.opId)) return 'bad-op';
  if (!/^[A-Z]{4}\d{6,7}$/.test(op.container)) return 'bad-container-number';
  if (op.type === 'gate-out' && op.truck != null && (typeof op.truck !== 'string' || op.truck.length > 40)) return 'bad-truck';
  if (op.type === 'gate-out' && op.dest != null && (typeof op.dest !== 'string' || op.dest.length > 40)) return 'bad-dest';
  if (op.type === 'gate-out' && op.out != null && op.out !== 'dehire' && op.out !== 'export') return 'bad-out';
  const badLoad = (l: unknown) => l != null && l !== 'full' && l !== 'empty';
  if (op.type === 'gate-in' && badLoad(op.load)) return 'bad-load';
  if (op.type === 'update' && 'load' in op.fields && badLoad(op.fields.load)) return 'bad-load';
  if (op.type === 'gate-in' && op.size != null && op.size !== '20' && op.size !== '40') return 'bad-size';
  const badW = (w: unknown) => w != null && (typeof w !== 'number' || !(w >= 0 && w < 100));
  if (op.type === 'gate-in' && badW(op.import_weight)) return 'bad-weight';
  if (op.type === 'gate-out' && badW(op.export_weight)) return 'bad-weight';
  if (op.type === 'update') {
    const f = op.fields;
    if ('reused_at' in f && f.reused_at != null && !/^\d{4}-\d{2}-\d{2}$/.test(String(f.reused_at))) return 'bad-date';
    if ('size' in f && f.size != null && f.size !== '20' && f.size !== '40') return 'bad-size';
    for (const k of ['import_weight', 'export_weight'] as const)
      if (k in f && f[k] != null && (typeof f[k] !== 'number' || !(f[k]! >= 0 && f[k]! < 100))) return 'bad-weight';
  }
  if ((op.type === 'move' || op.type === 'gate-in') && !isValidPlace(op.board, op.zone, op.slot)) return 'bad-place';
  return null;
}

function capacityFor(op: Op): number | null {
  if (op.type !== 'move' && op.type !== 'gate-in') return null;
  return findZone(op.board, op.zone)?.capacity ?? null;
}

// ---------- Supabase (live) ----------
class SupabaseStore implements Store {
  demo = false;
  constructor(private db: SupabaseClient) {}

  async listStaff() {
    const { data, error } = await this.db.from('staff').select('id,name,packer_id,can_move,is_admin,email,dock_role,yard_access,portal_access,password_hash,totp_secret,mobile').eq('active', true).order('name');
    if (error) throw error;
    return (data ?? []).map(noHash);
  }

  async getStaff(id: string) {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
    const { data, error } = await this.db.from('staff').select('id,name,packer_id,can_move,is_admin,email,dock_role,yard_access,portal_access,password_hash,totp_secret,mobile').eq('id', id).eq('active', true).maybeSingle();
    if (error) throw error;
    return data ? noHash(data) : null;
  }

  async saveStaff(name: string, pin: string | null, canMove: boolean, isAdmin: boolean, login?: StaffLogin) {
    const row: Record<string, unknown> = { name, can_move: canMove, is_admin: isAdmin, active: true };
    if (pin) Object.assign(row, { pin_hash: await bcrypt.hash(pin, 10), failed_attempts: 0, locked_until: null });
    const { data: existing } = await this.db.from('staff').select('id').eq('name', name).maybeSingle();
    if (!existing && !pin) throw new Error('A new person needs a PIN');
    if (login && 'email' in login) {
      if (login.email) {
        const { data: taken } = await this.db.from('staff').select('id').ilike('email', login.email).eq('active', true).maybeSingle();
        if (taken && taken.id !== existing?.id) throw new Error('Someone else already uses that email.');
      }
      row.email = login.email || null;
      if (!login.email) row.password_hash = null;
    }
    if (login?.password) row.password_hash = await bcrypt.hash(login.password, 10);
    if (login && 'packerId' in login) row.packer_id = login.packerId || null;
    if (login && 'mobile' in login) row.mobile = login.mobile || null;
    if (login?.dockRole) row.dock_role = login.dockRole;
    if (login?.yardAccess !== undefined) row.yard_access = login.yardAccess;
    if (login?.portalAccess !== undefined) row.portal_access = login.portalAccess;
    const { error } = existing ? await this.db.from('staff').update(row).eq('id', existing.id) : await this.db.from('staff').insert(row);
    if (error) throw error;
  }

  async renameStaff(id: string, name: string) {
    // Names are unique, removed people included. If someone removed still holds this name, free it up first.
    const { data: old, error: e1 } = await this.db.from('staff').select('id').eq('name', name).eq('active', false).neq('id', id).maybeSingle();
    if (e1) throw e1;
    if (old) {
      const { error: e2 } = await this.db.from('staff').update({ name: `${name} (removed ${String(old.id).slice(0, 8)})` }).eq('id', old.id).eq('active', false);
      if (e2) throw e2;
    }
    const { error } = await this.db.from('staff').update({ name }).eq('id', id);
    if (error) throw error;
  }

  async removeStaff(id: string) {
    const { error } = await this.db.from('staff').update({ active: false }).eq('id', id);
    if (error) throw error;
  }

  async hasEmailLogins() {
    const { count, error } = await this.db.from('staff').select('id', { count: 'exact', head: true }).eq('active', true).eq('is_admin', true).not('email', 'is', null).not('password_hash', 'is', null);
    if (error) throw error;
    return (count ?? 0) > 0;
  }

  async getTotp(id: string) {
    const { data, error } = await this.db.from('staff').select('totp_secret,totp_pending').eq('id', id).maybeSingle();
    if (error) throw error;
    return { secret: data?.totp_secret ?? null, pending: data?.totp_pending ?? null };
  }

  async setTotp(id: string, t: { secret?: string | null; pending?: string | null }) {
    const row: Record<string, unknown> = {};
    if (t.secret !== undefined) row.totp_secret = t.secret;
    if (t.pending !== undefined) row.totp_pending = t.pending;
    const { error } = await this.db.from('staff').update(row).eq('id', id);
    if (error) throw error;
  }

  async noteFail(id: string) {
    const { data: s, error } = await this.db.from('staff').select('totp_fails').eq('id', id).maybeSingle();
    if (error) throw error;
    const fails = (s?.totp_fails ?? 0) + 1;
    const row: Record<string, unknown> = { totp_fails: fails >= MAX_FAILS ? 0 : fails };
    if (fails >= MAX_FAILS) row.locked_until = new Date(Date.now() + LOCK_MINUTES * 60e3).toISOString();
    await this.db.from('staff').update(row).eq('id', id);
    return fails >= MAX_FAILS ? ('locked' as const) : ('wrong' as const);
  }

  async codeOk(id: string) {
    await this.db.from('staff').update({ totp_fails: 0 }).eq('id', id);
  }

  async getSmsCode(id: string) {
    const { data, error } = await this.db.from('staff').select('sms_code_hash,sms_code_expires,sms_code_sent').eq('id', id).maybeSingle();
    if (error) throw error;
    return { hash: data?.sms_code_hash ?? null, expires: data?.sms_code_expires ? Date.parse(data.sms_code_expires) : 0, sent: data?.sms_code_sent ? Date.parse(data.sms_code_sent) : 0 };
  }

  async setSmsCode(id: string, c: { hash: string; expires: number; sent: number } | null) {
    const row = c ? { sms_code_hash: c.hash, sms_code_expires: new Date(c.expires).toISOString(), sms_code_sent: new Date(c.sent).toISOString() } : { sms_code_hash: null, sms_code_expires: null };
    const { error } = await this.db.from('staff').update(row).eq('id', id);
    if (error) throw error;
  }

  async checkPassword(email: string, password: string) {
    const { data: s, error } = await this.db.from('staff').select('*').ilike('email', email).eq('active', true).maybeSingle();
    if (error) throw error;
    if (!s?.password_hash) return { ok: false as const, error: 'wrong' as const };
    if (s.locked_until && new Date(s.locked_until) > new Date()) return { ok: false as const, error: 'locked' as const };
    const good = await bcrypt.compare(password, s.password_hash).catch(() => false);
    if (!good) {
      const fails = s.failed_attempts + 1;
      await this.db
        .from('staff')
        .update({ failed_attempts: fails >= MAX_FAILS ? 0 : fails, locked_until: fails >= MAX_FAILS ? new Date(Date.now() + LOCK_MINUTES * 60e3).toISOString() : null })
        .eq('id', s.id);
      return { ok: false as const, error: fails >= MAX_FAILS ? ('locked' as const) : ('wrong' as const) };
    }
    if (s.failed_attempts || s.locked_until) await this.db.from('staff').update({ failed_attempts: 0, locked_until: null }).eq('id', s.id);
    return { ok: true as const, staff: { id: s.id, name: s.name, mobile: s.mobile ?? null, can_move: s.can_move !== false, is_admin: !!s.is_admin, dock_role: s.dock_role ?? null, yard_access: s.yard_access ?? null, portal_access: s.portal_access ?? null } };
  }

  async checkPin(staffId: string, pin: string) {
    const { data: s, error } = await this.db.from('staff').select('*').eq('id', staffId).eq('active', true).maybeSingle();
    if (error) throw error;
    if (!s) return { ok: false as const, error: 'wrong' as const };
    if (s.locked_until && new Date(s.locked_until) > new Date()) return { ok: false as const, error: 'locked' as const };
    // A PIN typed straight into the database (not hashed) still works once, then gets hashed.
    const hashed = typeof s.pin_hash === 'string' && /^\$2[aby]\$\d\d\$/.test(s.pin_hash);
    const good = hashed ? await bcrypt.compare(pin, s.pin_hash).catch(() => false) : String(s.pin_hash ?? '').trim() === pin;
    if (good && !hashed) await this.db.from('staff').update({ pin_hash: await bcrypt.hash(pin, 10) }).eq('id', staffId);
    if (!good) {
      const fails = s.failed_attempts + 1;
      await this.db
        .from('staff')
        .update({ failed_attempts: fails >= MAX_FAILS ? 0 : fails, locked_until: fails >= MAX_FAILS ? new Date(Date.now() + LOCK_MINUTES * 60e3).toISOString() : null })
        .eq('id', staffId);
      return { ok: false as const, error: fails >= MAX_FAILS ? ('locked' as const) : ('wrong' as const) };
    }
    if (s.failed_attempts || s.locked_until) await this.db.from('staff').update({ failed_attempts: 0, locked_until: null }).eq('id', staffId);
    return { ok: true as const, staff: { id: s.id, name: s.name, can_move: s.can_move !== false, is_admin: !!s.is_admin, dock_role: s.dock_role ?? null, yard_access: s.yard_access ?? null, portal_access: s.portal_access ?? null } };
  }

  async getState(): Promise<BoardState> {
    const [c, m] = await Promise.all([
      this.db.from('containers').select('id,board,zone,slot,customer,line,tag,eta,reused_at,notes,size,import_weight,export_weight,load,updated_at,updated_by').eq('active', true).limit(5000),
      this.db.from('movements').select('id,container_id,board,action,from_place,to_place,detail,staff_name,at').order('at', { ascending: false }).limit(LOG_LIMIT),
    ]);
    if (c.error) throw c.error;
    if (m.error) throw m.error;
    return { containers: c.data as Container[], movements: m.data as Movement[], demo: false };
  }

  async getSetting<T>(key: string): Promise<T | null> {
    const { data, error } = await this.db.from('settings').select('value').eq('key', key).maybeSingle();
    if (error) throw error;
    return (data?.value as T) ?? null;
  }

  async setSetting(key: string, value: unknown) {
    const { error } = await this.db.from('settings').upsert({ key, value, updated_at: new Date().toISOString() });
    if (error) throw error;
  }

  async uploadMovements(since: string) {
    const { data, error } = await this.db.from('movements').select('id,container_id,board,action,from_place,to_place,detail,staff_name,at').ilike('staff_name', UPLOAD_NAME).gte('at', since).order('id', { ascending: false }).limit(5000);
    if (error) throw error;
    return data as Movement[];
  }

  async movementsFor(ids: string[]) {
    const out: Movement[] = [];
    for (let i = 0; i < ids.length; i += 200) {
      const { data, error } = await this.db.from('movements').select('id,container_id,board,action,from_place,to_place,detail,staff_name,at').in('container_id', ids.slice(i, i + 200)).order('id', { ascending: true }).limit(20000);
      if (error) throw error;
      out.push(...(data as Movement[]));
    }
    return out;
  }

  async getContainer(id: string) {
    const { data, error } = await this.db.from('containers').select('*').eq('id', id).maybeSingle();
    if (error) throw error;
    return (data as (Container & { active: boolean }) | null) ?? null;
  }

  async deleteContainer(id: string) {
    const a = await this.db.from('movements').delete().eq('container_id', id);
    if (a.error) throw a.error;
    const b = await this.db.from('containers').delete().eq('id', id);
    if (b.error) throw b.error;
  }

  async gatedOut() {
    const { data, error } = await this.db.from('containers').select('id,eta').eq('active', false).limit(20000);
    if (error) throw error;
    return data as { id: string; eta: string | null }[];
  }

  async apply(raw: Op, staffName: string): Promise<OpResult> {
    const op = normalise(raw);
    const bad = validate(op);
    if (bad) return { opId: op.opId, ok: false, error: bad };
    const { data, error } = await this.db.rpc('apply_op', { p_op: op, p_staff: staffName, p_capacity: capacityFor(op) });
    if (error) throw error;
    const r = data as { ok: boolean; error?: string };
    return { opId: op.opId, ok: r.ok, error: r.error };
  }
}

// ---------- Memory (demo: sample data, resets on restart) ----------
class MemoryStore implements Store {
  demo = true;
  async uploadMovements(since: string) {
    return this.movements.filter((m) => /sheet upload\)$/i.test(m.staff_name) && m.at >= since).sort((a, b) => b.id - a.id);
  }
  async movementsFor(ids: string[]) {
    const s = new Set(ids);
    return this.movements.filter((m) => s.has(m.container_id)).sort((a, b) => a.id - b.id);
  }
  async getContainer(id: string) {
    return this.containers.get(id) ?? null;
  }
  async deleteContainer(id: string) {
    this.containers.delete(id);
    this.movements = this.movements.filter((m) => m.container_id !== id);
  }
  containers = new Map<string, Container & { active: boolean }>();
  movements: Movement[] = [];
  seen = new Set<string>();
  fails = new Map<string, { n: number; until: number }>();
  nextId = 1;

  constructor() {
    for (const c of demoContainers()) this.containers.set(c.id, { ...c, active: true });
    // A few sample log lines so the log isn't empty.
    const now = Date.now();
    [...this.containers.values()].slice(0, 12).forEach((c, i) => {
      this.movements.unshift({ id: this.nextId++, container_id: c.id, board: c.board, action: 'move', from_place: null, to_place: `${c.zone}/${c.slot}`, detail: 'Sample entry', staff_name: 'Demo', at: new Date(now - (12 - i) * 47 * 60e3).toISOString() });
    });
  }

  async listStaff() {
    return demoStaff.filter((s) => s.active !== false).map(({ id, name, packer_id, can_move, is_admin, email, password, mobile, dock_role, yard_access, portal_access }) => ({ id, name, packer_id: packer_id ?? null, mobile: mobile ?? null, can_move, is_admin, email: email ?? null, has_password: !!(email && password), has_totp: !!this.totp.get(id)?.secret, dock_role: dock_role ?? null, yard_access: yard_access ?? null, portal_access: portal_access ?? null }));
  }

  async getStaff(id: string) {
    return (await this.listStaff()).find((s) => s.id === id) ?? null;
  }

  async saveStaff(name: string, pin: string | null, canMove: boolean, isAdmin: boolean, login?: StaffLogin) {
    if (login?.email && demoStaff.some((x) => x.name !== name && x.active !== false && x.email?.toLowerCase() === login.email!.toLowerCase())) throw new Error('Someone else already uses that email.');
    let s = demoStaff.find((x) => x.name === name);
    if (s) Object.assign(s, { can_move: canMove, is_admin: isAdmin, active: true }, pin ? { pin } : {});
    else if (pin) demoStaff.push((s = { id: 'demo-' + Math.random().toString(36).slice(2), name, pin, can_move: canMove, is_admin: isAdmin }));
    else throw new Error('A new person needs a PIN');
    if (login && 'email' in login) {
      s.email = login.email || null;
      if (!login.email) s.password = null;
    }
    if (login?.password) s.password = login.password;
    if (login && 'packerId' in login) s.packer_id = login.packerId || null;
    if (login && 'mobile' in login) s.mobile = login.mobile || null;
    if (login?.dockRole) s.dock_role = login.dockRole;
    if (login?.yardAccess !== undefined) s.yard_access = login.yardAccess;
    if (login?.portalAccess !== undefined) s.portal_access = login.portalAccess;
  }

  private totp = new Map<string, { secret: string | null; pending: string | null }>();
  async getTotp(id: string) {
    return this.totp.get(id) ?? { secret: null, pending: null };
  }
  async setTotp(id: string, t: { secret?: string | null; pending?: string | null }) {
    const cur = await this.getTotp(id);
    this.totp.set(id, { secret: t.secret !== undefined ? t.secret : cur.secret, pending: t.pending !== undefined ? t.pending : cur.pending });
  }
  private codeFails = new Map<string, number>();
  async noteFail(id: string) {
    const n = (this.codeFails.get(id) ?? 0) + 1;
    if (n < MAX_FAILS) {
      this.codeFails.set(id, n);
      return 'wrong' as const;
    }
    this.codeFails.delete(id);
    this.fails.set(id, { n: 0, until: Date.now() + LOCK_MINUTES * 60e3 });
    return 'locked' as const;
  }
  async codeOk(id: string) {
    this.codeFails.delete(id);
  }
  private sms = new Map<string, { hash: string | null; expires: number; sent: number }>();
  async getSmsCode(id: string) {
    return this.sms.get(id) ?? { hash: null, expires: 0, sent: 0 };
  }
  async setSmsCode(id: string, c: { hash: string; expires: number; sent: number } | null) {
    if (c) this.sms.set(id, c);
    else this.sms.set(id, { hash: null, expires: 0, sent: this.sms.get(id)?.sent ?? 0 });
  }

  async hasEmailLogins() {
    return demoStaff.some((s) => s.active !== false && s.is_admin && s.email && s.password);
  }

  async checkPassword(email: string, password: string) {
    const s = demoStaff.find((x) => x.active !== false && x.email?.toLowerCase() === email.toLowerCase());
    if (!s?.password) return { ok: false as const, error: 'wrong' as const };
    const f = this.fails.get(s.id) ?? { n: 0, until: 0 };
    if (f.until > Date.now()) return { ok: false as const, error: 'locked' as const };
    if (password !== s.password) {
      f.n++;
      if (f.n >= MAX_FAILS) {
        f.n = 0;
        f.until = Date.now() + LOCK_MINUTES * 60e3;
      }
      this.fails.set(s.id, f);
      return { ok: false as const, error: f.until > Date.now() ? ('locked' as const) : ('wrong' as const) };
    }
    this.fails.delete(s.id);
    return { ok: true as const, staff: { id: s.id, name: s.name, mobile: s.mobile ?? null, can_move: s.can_move, is_admin: s.is_admin, dock_role: s.dock_role ?? null, yard_access: s.yard_access ?? null, portal_access: s.portal_access ?? null } };
  }

  async renameStaff(id: string, name: string) {
    const old = demoStaff.find((x) => x.name === name && x.id !== id && x.active === false);
    if (old) old.name = `${name} (removed ${old.id})`;
    const s = demoStaff.find((x) => x.id === id);
    if (s) s.name = name;
  }

  async removeStaff(id: string) {
    const s = demoStaff.find((x) => x.id === id);
    if (s) s.active = false;
  }

  async checkPin(staffId: string, pin: string) {
    const s = demoStaff.find((x) => x.id === staffId && x.active !== false);
    const f = this.fails.get(staffId) ?? { n: 0, until: 0 };
    if (f.until > Date.now()) return { ok: false as const, error: 'locked' as const };
    if (!s || pin !== s.pin) {
      f.n++;
      if (f.n >= MAX_FAILS) {
        f.n = 0;
        f.until = Date.now() + LOCK_MINUTES * 60e3;
      }
      this.fails.set(staffId, f);
      return { ok: false as const, error: f.until > Date.now() ? ('locked' as const) : ('wrong' as const) };
    }
    this.fails.delete(staffId);
    return { ok: true as const, staff: { id: s.id, name: s.name, can_move: s.can_move, is_admin: s.is_admin, dock_role: s.dock_role ?? null, yard_access: s.yard_access ?? null, portal_access: s.portal_access ?? null } };
  }

  async getState(): Promise<BoardState> {
    return {
      containers: [...this.containers.values()].filter((c) => c.active).map(({ active, ...c }) => c),
      movements: [...this.movements].sort((a, b) => b.at.localeCompare(a.at)).slice(0, LOG_LIMIT),
      demo: true,
    };
  }

  settings = new Map<string, unknown>();
  async getSetting<T>(key: string) {
    return (this.settings.get(key) as T) ?? null;
  }
  async setSetting(key: string, value: unknown) {
    this.settings.set(key, value);
  }

  async gatedOut() {
    return [...this.containers.values()].filter((c) => !c.active).map((c) => ({ id: c.id, eta: c.eta }));
  }

  async apply(raw: Op, staff: string): Promise<OpResult> {
    const op = normalise(raw);
    const bad = validate(op);
    if (bad) return { opId: op.opId, ok: false, error: bad };
    if (this.seen.has(op.opId)) return { opId: op.opId, ok: true };
    const c = this.containers.get(op.container);
    const fail = (error: string) => ({ opId: op.opId, ok: false, error });
    const log = (m: Omit<Movement, 'id' | 'staff_name' | 'at' | 'container_id'>) => {
      this.seen.add(op.opId);
      this.movements.push({ id: this.nextId++, container_id: op.container, staff_name: staff, at: op.at, ...m });
    };
    const now = new Date().toISOString();
    if (op.type === 'move' || op.type === 'gate-in') {
      const cap = capacityFor(op);
      if (cap != null) {
        const n = [...this.containers.values()].filter((x) => x.active && x.zone === op.zone && x.slot === op.slot && x.id !== op.container).length;
        if (n >= cap) return fail('slot-full');
      }
    }
    if (op.type === 'gate-in') {
      if (c?.active) return fail('already-in-yard');
      this.containers.set(op.container, {
        id: op.container, board: op.board, zone: op.zone, slot: op.slot, customer: op.customer || null, line: op.line || null,
        tag: op.tag || null, eta: op.eta || null, reused_at: op.zone === 'export' ? op.at.slice(0, 10) : null, notes: null, size: op.size || null, import_weight: op.import_weight ?? null, export_weight: null, load: op.load || null,
        updated_at: now, updated_by: staff, active: true,
      });
      log({ board: op.board, action: 'gate-in', from_place: null, to_place: `${op.zone}/${op.slot}`, detail: null });
    } else if (op.type === 'move') {
      if (!c?.active) return fail('not-found');
      const from = `${c.zone}/${c.slot}`;
      if (from === `${op.zone}/${op.slot}` && c.board === op.board) return { opId: op.opId, ok: true };
      Object.assign(c, { board: op.board, zone: op.zone, slot: op.slot, updated_at: now, updated_by: staff });
      if (op.zone === 'export' && !c.reused_at) c.reused_at = op.at.slice(0, 10);
      log({ board: op.board, action: 'move', from_place: from, to_place: `${op.zone}/${op.slot}`, detail: null });
    } else if (op.type === 'gate-out') {
      if (!c?.active) return fail('not-found');
      c.active = false;
      if (op.export_weight != null) c.export_weight = op.export_weight;
      log({ board: c.board, action: 'gate-out', from_place: `${c.zone}/${c.slot}`, to_place: null, detail: [op.out === 'dehire' ? 'Dehire' : op.out === 'export' ? 'Export' : null, op.export_weight != null && `Weight: ${op.export_weight}T`, op.truck?.trim() && `Driver: ${op.truck.trim()}`, op.dest?.trim() && `To: ${op.dest.trim()}`].filter(Boolean).join(' · ') || null });
    } else if (op.type === 'update') {
      if (!c?.active) return fail('not-found');
      const f = op.fields;
      for (const k of ['customer', 'line', 'tag', 'eta', 'reused_at', 'notes', 'size', 'load'] as const) if (k in f) (c as Record<string, unknown>)[k] = f[k] || null;
      for (const k of ['import_weight', 'export_weight'] as const) if (k in f) (c as Record<string, unknown>)[k] = f[k] ?? null;
      c.updated_at = now;
      c.updated_by = staff;
      log({ board: c.board, action: 'update', from_place: null, to_place: null, detail: Object.entries(f).map(([k, v]) => `${k}: ${v || '(none)'}`).join(', ') });
    }
    return { opId: op.opId, ok: true };
  }
}

const g = globalThis as unknown as { __yardStore?: Store };
export function getStore(): Store {
  if (g.__yardStore) return g.__yardStore;
  const url = supabaseUrl();
  const key = supabaseServiceKey();
  g.__yardStore = url && key ? new SupabaseStore(createClient(url, key, { auth: { persistSession: false } })) : new MemoryStore();
  return g.__yardStore;
}
