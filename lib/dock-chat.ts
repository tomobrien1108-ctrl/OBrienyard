import 'server-only';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { supabaseServiceKey, supabaseUrl } from './env';

// Live chat between the forklift tablets and the supervisors. Each forklift operator has one conversation,
// which every Supervisor and Super user can see and answer.
export type ChatMsg = { id: string; seq: number; op_id: string; op_name: string; from_op: boolean; by_id: string; by_name: string; text: string; about: string | null; written_at: string; at: string };
export type ChatRead = { op_id: string; side: 'op' | 'sup'; seq: number; by_name: string | null; at: string };
export type NewMsg = Omit<ChatMsg, 'seq' | 'at'>;

const DAYS = 14; // how far back the chat box shows
const LIMIT = 500;
const COLS = 'id,seq,op_id,op_name,from_op,by_id,by_name,text,about,written_at,at';

type Store = {
  // after 0: the recent messages. Otherwise only the ones newer than that seq. opId: just that operator's conversation.
  messages(after: number, opId?: string): Promise<ChatMsg[]>;
  reads(opId?: string): Promise<ChatRead[]>;
  add(m: NewMsg): Promise<void>;
  markRead(opId: string, side: 'op' | 'sup', seq: number, by: string): Promise<void>;
};

const cutoff = () => new Date(Date.now() - DAYS * 86400e3).toISOString();

class SupabaseChat implements Store {
  constructor(private db: SupabaseClient) {}
  async messages(after: number, opId?: string) {
    let q = this.db.from('dock_chat').select(COLS).gt('seq', after).gte('at', cutoff());
    if (opId) q = q.eq('op_id', opId);
    // The first load takes the newest ones; later loads carry on from where the device is up to.
    const { data, error } = await q.order('seq', { ascending: after > 0 }).limit(LIMIT);
    if (error) throw new Error(error.message);
    return ((data ?? []) as ChatMsg[]).sort((a, b) => a.seq - b.seq);
  }
  async reads(opId?: string) {
    let q = this.db.from('dock_chat_read').select('op_id,side,seq,by_name,at').gte('at', cutoff());
    if (opId) q = q.eq('op_id', opId);
    const { data, error } = await q.limit(1000);
    if (error) throw new Error(error.message);
    return (data ?? []) as ChatRead[];
  }
  async add(m: NewMsg) {
    const { error } = await this.db.from('dock_chat').upsert(m, { onConflict: 'id', ignoreDuplicates: true });
    if (error) throw new Error(error.message);
  }
  async markRead(opId: string, side: 'op' | 'sup', seq: number, by: string) {
    const { data, error: e1 } = await this.db.from('dock_chat_read').select('seq').eq('op_id', opId).eq('side', side).maybeSingle();
    if (e1) throw new Error(e1.message);
    if (data && data.seq >= seq) return;
    const { error } = await this.db.from('dock_chat_read').upsert({ op_id: opId, side, seq, by_name: by, at: new Date().toISOString() });
    if (error) throw new Error(error.message);
  }
}

// Demo mode (no database): kept in memory until the server restarts.
class MemoryChat implements Store {
  private list: ChatMsg[] = [];
  private marks = new Map<string, ChatRead>();
  async messages(after: number, opId?: string) {
    return this.list.filter((m) => m.seq > after && (!opId || m.op_id === opId)).slice(after > 0 ? 0 : -LIMIT);
  }
  async reads(opId?: string) {
    return [...this.marks.values()].filter((r) => !opId || r.op_id === opId);
  }
  async add(m: NewMsg) {
    if (!this.list.some((x) => x.id === m.id)) this.list.push({ ...m, seq: this.list.length + 1, at: new Date().toISOString() });
  }
  async markRead(opId: string, side: 'op' | 'sup', seq: number, by: string) {
    const k = opId + '/' + side;
    if ((this.marks.get(k)?.seq ?? 0) < seq) this.marks.set(k, { op_id: opId, side, seq, by_name: by, at: new Date().toISOString() });
  }
}

const g = globalThis as unknown as { __dockChat?: Store };
export function chatStore(): Store {
  if (g.__dockChat) return g.__dockChat;
  const url = supabaseUrl();
  const key = supabaseServiceKey();
  g.__dockChat = url && key ? new SupabaseChat(createClient(url, key, { auth: { persistSession: false } })) : new MemoryChat();
  return g.__dockChat;
}
