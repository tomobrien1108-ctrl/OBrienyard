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
} finally {
  await client.end();
}
