#!/usr/bin/env node
// Add a staff member or change their PIN.
//   node scripts/set-pin.mjs "Tom" 4821            -> can move containers
//   node scripts/set-pin.mjs "Office" 1357 --view  -> view only
// Needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in the environment.
import bcrypt from 'bcryptjs';
import { createClient } from '@supabase/supabase-js';

const [name, pin, flag] = process.argv.slice(2);
if (!name || !/^\d{4}$/.test(pin ?? '')) {
  console.error('Usage: node scripts/set-pin.mjs "<name>" <4-digit PIN> [--view]');
  process.exit(1);
}
const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) throw new Error('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY first');
const db = createClient(url, key, { auth: { persistSession: false } });
const pin_hash = await bcrypt.hash(pin, 10);
const { error } = await db
  .from('staff')
  .upsert({ name: name.trim(), pin_hash, can_move: flag !== '--view', active: true, failed_attempts: 0, locked_until: null }, { onConflict: 'name' });
if (error) throw error;
console.log(`Saved ${name.trim()} (${flag === '--view' ? 'view only' : 'can move containers'})`);
