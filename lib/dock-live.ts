import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';

// The live bookings, bays and lists, kept in the server's memory so they aren't fetched from Supabase again on every look.
// Every open screen asks every few seconds, and fetching it all each time was using tens of GB a day.
// Every read still asks Supabase what has changed first, then fetches only those, so nobody sees an old booking.
//   - changed or added: rows with a newer updated_at (every save sets it)
//   - deleted or archived: the number of rows no longer matches, so the list of ids is checked
//   - every few minutes the whole list of ids and times is checked anyway

export type LiveRow = { col: string; id: string; data: unknown; updated_at: string };
type Held = LiveRow & { seen: number }; // seen: when this server found the change, or 0 if it was there when it started
type Stamp = Pick<LiveRow, 'col' | 'id' | 'updated_at'>;

const PAGE = 1000; // the most Supabase sends at once
const OVERLAP_MS = 15e3; // look back a little, for a save that was still going in during the last look
const CHECK_MS = 5 * 60e3;
const TIMEOUT_MS = 20e3; // a stuck read must not hold up every screen after it
const keyOf = (r: { col: string; id: string }) => r.col + '/' + r.id;

export class LiveDocs {
  private rows: Map<string, Held> | null = null;
  private lookedAt = 0;
  private checkedAt = 0;
  private running: Promise<void> | null = null;
  private queued: Promise<void> | null = null;
  constructor(
    private db: SupabaseClient,
    private cols: readonly string[],
  ) {}

  // Up to date as of now, in id order. Copies, so a caller can change what it gets.
  async read(want: (r: LiveRow) => boolean = () => true): Promise<LiveRow[]> {
    await this.fresh();
    return this.pick(want);
  }
  // What changed since a time, plus every id.
  async since(t: string) {
    await this.fresh();
    const from = Date.parse(t);
    return {
      changed: this.pick((r) => Math.max(Date.parse(r.updated_at), (r as Held).seen) > from),
      ids: [...this.rows!.values()].map(({ col, id }) => ({ col, id })),
    };
  }
  private pick(want: (r: LiveRow) => boolean) {
    return [...this.rows!.values()]
      .filter(want)
      .sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : 1))
      .map(({ col, id, data, updated_at }) => ({ col, id, data: structuredClone(data), updated_at }));
  }

  // One look at a time. A look that had already started may have missed a save made since, so anyone asking
  // meanwhile shares the next one.
  private fresh(): Promise<void> {
    if (this.queued) return this.queued;
    if (!this.running) return this.start();
    return (this.queued = this.running
      .catch(() => {})
      .then(() => {
        this.queued = null;
        return this.start();
      }));
  }
  private start() {
    const p: Promise<void> = this.look().finally(() => {
      if (this.running === p) this.running = null;
    });
    return (this.running = p);
  }

  private async look() {
    const now = Date.now();
    if (!this.rows) {
      const all = await this.pages<LiveRow>('col,id,data,updated_at');
      this.rows = new Map(all.map((r) => [keyOf(r), { ...r, seen: 0 }]));
      this.lookedAt = this.checkedAt = now;
      return;
    }
    const [recent, total] = await Promise.all([
      this.db.from('dock_docs').select('col,id,updated_at').in('col', this.cols).gt('updated_at', new Date(this.lookedAt - OVERLAP_MS).toISOString()).limit(PAGE).abortSignal(AbortSignal.timeout(TIMEOUT_MS)),
      this.db.from('dock_docs').select('id', { count: 'exact', head: true }).in('col', this.cols).abortSignal(AbortSignal.timeout(TIMEOUT_MS)),
    ]);
    if (recent.error) throw new Error(recent.error.message);
    if (total.error) throw new Error(total.error.message || 'The bookings could not be counted');
    const news = (recent.data ?? []) as Stamp[];
    await this.fetchChanged(news);
    if (news.length >= PAGE || total.count !== this.rows.size || now - this.checkedAt > CHECK_MS) {
      const index = await this.pages<Stamp>('col,id,updated_at');
      await this.fetchChanged(index);
      const keep = new Set(index.map(keyOf));
      for (const k of this.rows.keys()) if (!keep.has(k)) this.rows.delete(k);
      this.checkedAt = now;
    }
    this.lookedAt = now;
  }

  private async fetchChanged(stamps: Stamp[]) {
    const rows = this.rows!;
    const ids = stamps.filter((s) => rows.get(keyOf(s))?.updated_at !== s.updated_at).map((s) => s.id);
    for (let i = 0; i < ids.length; i += 50) {
      const { data, error } = await this.db.from('dock_docs').select('col,id,data,updated_at').in('col', this.cols).in('id', ids.slice(i, i + 50)).abortSignal(AbortSignal.timeout(TIMEOUT_MS));
      if (error) throw new Error(error.message);
      for (const r of (data ?? []) as LiveRow[]) rows.set(keyOf(r), { ...r, seen: Date.now() });
    }
  }

  // Every row, a page at a time. Each page carries on after the last id, so a delete part way through can't make it skip one.
  private async pages<T extends { id: string }>(select: string): Promise<T[]> {
    const read = async (col: string) => {
      const out: T[] = [];
      for (;;) {
        let q = this.db.from('dock_docs').select(select).eq('col', col);
        if (out.length) q = q.gt('id', out[out.length - 1].id);
        const { data, error } = await q.order('id').limit(PAGE).abortSignal(AbortSignal.timeout(TIMEOUT_MS));
        if (error) throw new Error(error.message);
        out.push(...((data ?? []) as unknown as T[]));
        if (!data || data.length < PAGE) return out;
      }
    };
    return (await Promise.all(this.cols.map(read))).flat();
  }
}
