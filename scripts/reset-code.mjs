#!/usr/bin/env node
// Clear a Super user's sign-in code app (for example a lost phone). They scan a new QR code at their next sign in.
//   node scripts/reset-code.mjs "Tom O'Brien"
// Needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in the environment.
import { createClient } from '@supabase/supabase-js';

const [name] = process.argv.slice(2);
if (!name) {
  console.error('Usage: node scripts/reset-code.mjs "<name>"');
  process.exit(1);
}
const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) throw new Error('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY first');
const db = createClient(url, key, { auth: { persistSession: false } });
const { data, error } = await db.from('staff').update({ totp_secret: null, totp_pending: null, totp_fails: 0 }).eq('name', name.trim()).select('id');
if (error) throw error;
console.log(data?.length ? `Reset the sign-in code app for ${name.trim()}.` : `No one called ${name.trim()}.`);
