import 'server-only';

// Background jobs that every screen's refresh sets off. Each one looks up in the database whether it's due, so this
// saves asking more than once per `ms` on each server.
const last = new Map<string, number>();
export function due(job: string, ms: number) {
  if (Date.now() - (last.get(job) ?? 0) < ms) return false;
  last.set(job, Date.now());
  return true;
}
