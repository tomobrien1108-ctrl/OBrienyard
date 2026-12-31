#!/usr/bin/env node
// Runs supabase/schema.sql against the database before each build, so tables and the
// apply_op function are always up to date. Safe to run again and again.
// Skips quietly when no database connection string is set (demo mode).
import fs from 'node:fs';
import pg from 'pg';

const raw = process.env.POSTGRES_URL_NON_POOLING || process.env.POSTGRES_URL || process.env.DATABASE_URL;
if (!raw) {
  console.log('migrate: no database connection string, skipping (demo mode)');
  process.exit(0);
}
// Supabase uses its own certificate chain; connect over TLS without pinning it.
const url = new URL(raw);
url.searchParams.delete('sslmode');
url.searchParams.delete('supa');
const local = ['localhost', '127.0.0.1'].includes(url.hostname);
const client = new pg.Client({ connectionString: url.toString(), ssl: local ? false : { rejectUnauthorized: false } });
await client.connect();
try {
  await client.query(fs.readFileSync(new URL('../supabase/schema.sql', import.meta.url), 'utf8'));
  console.log('migrate: database is up to date');
  await fillDockLog();
  await scheduleMailCheck();
} finally {
  await client.end();
}

// Production only: bring what the bookings' own histories already say into the change log (dock_log). The first time that's
// every booking, live and archived, plus user, tablet and delete events from the security log. After that only what changed
// since the last run, which picks up saves made between this build and the new version going live.
// The keys match lib/dock-log.ts, so nothing is listed twice. Any failure is logged and the build carries on.
async function fillDockLog() {
  if (process.env.VERCEL_ENV !== 'production') return;
  try {
    const now = new Date();
    const last = (await client.query("select value #>> '{}' as t from settings where key = 'dock-log-filled'")).rows[0]?.t ?? null;
    const since = last ? new Date(Date.parse(last) - 3600e3) : new Date(0);
    await client.query('begin');
    await client.query("set local statement_timeout = '5min'");
    const lines = await client.query(
      `with docs as (
         select id, data from dock_docs where col = 'appts' and updated_at >= $1
         union all select id, data->'booking' from dock_docs where col = 'deleted' and updated_at >= $1
         union all select id, data from dock_archive where archived_at >= $1
       ), booking as (
         select id, coalesce(data->>'no', '') as no,
           left(coalesce(case when data->>'task' = 'Task' then nullif(data->>'title', '') else nullif(data->>'supplier', '') end, nullif(data->>'carrier', ''), data->>'title', ''), 80) as title,
           case when jsonb_typeof(data->'history') = 'array' then data->'history' else '[]'::jsonb end as history
         from docs
       ), line as materialized (
         select b.id, b.no, b.title, h->>'t' as t, h->>'what' as what, left(coalesce(h->>'by', ''), 80) as who
         from booking b, jsonb_array_elements(b.history) h
         where jsonb_typeof(h) = 'object' and h->>'t' ~ '^[0-9]{12,13}$' and coalesce(h->>'what', '') <> ''
       )
       insert into dock_log (key, at, kind, doc, no, title, who, what, search)
       select 'h/' || id || '/' || t || '/' || left(md5(what), 8), to_timestamp(t::bigint / 1000.0), 'booking', id, no, title, who, left(what, 1000),
         left('#' || no || ' ' || title || ' ' || who || ' ' || what, 4000)
       from line where $2 or what !~ '^#[0-9]+: '
       on conflict (key) do nothing`,
      [since, !last],
    );
    const events = await client.query(
      `insert into dock_log (key, at, kind, who, what, search)
       select 's/' || floor(extract(epoch from at) * 1000)::bigint || '/' || kind, at, case when kind <> 'delete' then 'admin' when detail like 'Deleted operator%' then 'operator' else 'booking' end,
         coalesce(staff_name, ''), detail, coalesce(staff_name, '') || ' ' || detail
       from security_events
       where at >= $1 and detail is not null
         and (kind in ('staff-changed', 'staff-removed', 'tablet-registered', 'tablet-removed', 'tv-added', 'tv-removed') or ($2 and kind = 'delete' and detail like 'Deleted %'))
       on conflict (key) do nothing`,
      [since, !last],
    );
    await client.query("insert into settings (key, value) values ('dock-log-filled', to_jsonb($1::text)) on conflict (key) do update set value = excluded.value, updated_at = now()", [now.toISOString()]);
    await client.query('commit');
    console.log(`migrate: change log has ${lines.rowCount + events.rowCount} more entries from booking histories and the security log`);
  } catch (e) {
    await client.query('rollback').catch(() => {});
    console.log('migrate: could not fill the change log:', e instanceof Error ? e.message : e);
  }
}

// Production only: a Supabase timer (pg_cron + pg_net) calls /api/dock/mail/cron every 5 minutes, so warehouse
// emails are booked even when nobody has the dock app open. The secret it sends lives in the settings table.
// Any failure here is logged and the build carries on (the app still checks while it's open).
async function scheduleMailCheck() {
  if (process.env.VERCEL_ENV !== 'production' || !process.env.VERCEL_PROJECT_PRODUCTION_URL) return;
  try {
    const host = await finalHost(process.env.VERCEL_PROJECT_PRODUCTION_URL);
    const { randomBytes } = await import('node:crypto');
    await client.query("insert into settings (key, value) values ('cron_secret', to_jsonb($1::text)) on conflict (key) do nothing", [randomBytes(24).toString('hex')]);
    const secret = (await client.query("select value #>> '{}' as s from settings where key = 'cron_secret'")).rows[0].s;
    await client.query('create extension if not exists pg_cron with schema pg_catalog');
    await client.query('create extension if not exists pg_net with schema extensions');
    const call = `select net.http_get(url := ${lit(`https://${host}/api/dock/mail/cron`)}, headers := jsonb_build_object('Authorization', ${lit('Bearer ' + secret)}), timeout_milliseconds := 60000)`;
    await client.query("select cron.schedule('dock-mail-check', '*/5 * * * *', $1)", [call]);
    console.log(`migrate: inbox check every 5 minutes -> https://${host}/api/dock/mail/cron`);
  } catch (e) {
    console.log('migrate: could not set up the 5-minute inbox check:', e instanceof Error ? e.message : e);
  }
}
// Vercel gives the shortest address, which may only redirect to another one (example.com -> www.example.com).
// The timer must call the final address: a redirect to another host drops the Authorization header.
async function finalHost(host) {
  try {
    const r = await fetch(`https://${host}/manifest.webmanifest`, { signal: AbortSignal.timeout(10e3) });
    return new URL(r.url).host;
  } catch (e) {
    console.log(`migrate: could not check ${host} for a redirect, using it as is:`, e instanceof Error ? e.message : e);
    return host;
  }
}
function lit(s) {
  return "'" + String(s).replace(/'/g, "''") + "'";
}
