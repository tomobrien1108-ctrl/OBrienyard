import 'server-only';
import crypto from 'node:crypto';

// Works with settings added by hand or by Vercel's Supabase integration.
export const supabaseUrl = () => process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '';
export const supabaseServiceKey = () => process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY || '';
export const hasDatabase = () => !!(supabaseUrl() && supabaseServiceKey());

// Signs the sign-in cookie. SESSION_SECRET if set, otherwise derived from the (secret) service key.
export function sessionSecret(): string | null {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  const k = supabaseServiceKey();
  if (k) return crypto.createHmac('sha256', k).update('obrienyard-session-v1').digest('hex');
  return null;
}
