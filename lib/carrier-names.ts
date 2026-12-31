// One name per carrier. The Carriers list (Carriers & customers) holds the correct names; other spellings point to one of them:
//  - the same letters (capitals, spaces, punctuation and Pty Ltd aside) always count as the same carrier
//  - anything else only once the office has said so. Those are kept in the lists as carrierAlt: { 'Hume Tranport': 'Hume Transport' }.
// Matches carrierKey, listedCarrier (carrierName here) and likeCarrier in public/dock/app.html.
type Lists = Record<string, unknown> | null | undefined;
const text = (v: unknown) => String(v ?? '').trim();
const words = (v: unknown) => text(v).toLowerCase().replace(/['’‘`]/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim().replace(/( (pty|ltd|limited))+$/, '');
export const carrierKey = (v: unknown) => words(v).replace(/ /g, '');
const listed = (l: Lists) => (Array.isArray(l?.carriers) ? l.carriers.map(text).filter(Boolean) : []);

// The correct name for a spelling, or '' when it isn't known.
export function carrierName(lists: Lists, v: unknown): string {
  const k = carrierKey(v);
  if (!k) return '';
  const L = listed(lists);
  const hit = L.find((c) => c === text(v)) ?? L.find((c) => carrierKey(c) === k);
  if (hit) return hit;
  const alt = Object.entries((lists?.carrierAlt ?? {}) as Record<string, unknown>).find(([a]) => carrierKey(a) === k);
  return alt ? (L.find((c) => c === alt[1]) ?? '') : '';
}

// How many letters are different: added, missing or changed.
function apart(a: string, b: string) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}
// Close enough to be a typing mistake. Only ever a suggestion for the office.
export function likeCarrier(a: unknown, b: unknown) {
  const x = carrierKey(a), y = carrierKey(b), n = Math.min(x.length, y.length);
  return n >= 5 && x.replace(/\D/g, '') === y.replace(/\D/g, '') && apart(x, y) <= (n >= 10 ? 2 : 1);
}

// What drivers pick from: the Carriers list, plus the carriers on these bookings that aren't on it yet.
// A name that looks like a misspelling is left out until the office has said which carrier it is.
export function carriersForDrivers(lists: Lists, appts: Record<string, unknown>[], today: string): string[] {
  const L = listed(lists);
  const found = new Map<string, Map<string, number>>();
  for (const a of appts) {
    // Requests and names typed by drivers haven't been checked by the office.
    if (a.task === 'Task' || a.carrierBy || ['Cancelled', 'No-show', 'Requested'].includes(text(a.status)) || text(a.date) < today) continue;
    const n = text(a.carrier).slice(0, 80);
    const k = carrierKey(n);
    if (!k || carrierName(lists, n)) continue;
    const m = found.get(k) ?? new Map<string, number>();
    m.set(n, (m.get(n) ?? 0) + 1);
    found.set(k, m);
  }
  // The spelling used on the most bookings wins, then the longer one (a slip usually drops a letter).
  const all = [...found.values()].map((m) => {
    const [name] = [...m].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))[0];
    return { name, n: [...m.values()].reduce((s, x) => s + x, 0) };
  }).sort((x, y) => y.n - x.n || y.name.length - x.name.length || x.name.localeCompare(y.name));
  const extra: string[] = [];
  for (const { name } of all) if (![...L, ...extra].some((c) => likeCarrier(c, name))) extra.push(name);
  return [...L, ...extra.sort((a, b) => a.localeCompare(b))];
}
