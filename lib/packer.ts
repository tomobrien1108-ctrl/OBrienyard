// Packer ID: the short code forklift operators sign in with on the yard tablets (the same code as in dotwms).
// Default: first initial, then the first two letters of the last name (Andrew Pertzel → APE).
// A Super user can set a different one under Users and sign in (Chris Taylor → CT).
export function defaultPackerId(name: string): string {
  const words = name.toUpperCase().replace(/[^A-Z\s]/g, '').split(/\s+/).filter(Boolean);
  if (words.length === 0) return '';
  if (words.length === 1) return words[0].slice(0, 3);
  return words[0][0] + words[words.length - 1].slice(0, 2);
}

export function packerIdOf(s: { name: string; packer_id?: string | null }): string {
  return (s.packer_id || defaultPackerId(s.name)).toUpperCase();
}

export const cleanPackerId = (v: unknown) => String(v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
