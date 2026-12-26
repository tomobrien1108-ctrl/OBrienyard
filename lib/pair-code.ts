import crypto from 'node:crypto';

// The short codes a new TV or yard tablet shows, for a Super user to type in under Settings.
const LETTERS = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'; // no 0 O 1 I L
export const newCode = () => Array.from({ length: 6 }, () => LETTERS[crypto.randomInt(LETTERS.length)]).join('');
export const cleanCode = (v: unknown) => String(v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
export const isCode = (v: string) => v.length === 6 && [...v].every((c) => LETTERS.includes(c));
