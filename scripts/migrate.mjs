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
  await scheduleMailCheck();
} finally {
  await client.end();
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
