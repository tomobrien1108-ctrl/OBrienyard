// Stops a build if a change to public/dock/app.html means the server can't make its PDFs any more (lib/papers.ts).
import fs from 'node:fs';
import { GIVEN, papersCode } from '../lib/papers-code.mjs';
import { createCanvas } from '@napi-rs/canvas';

const { code, took } = papersCode(fs.readFileSync(new URL('../public/dock/app.html', import.meta.url), 'utf8'));
new Function(...GIVEN, code);
await createCanvas(10, 10).encode('jpeg', 90);
console.log(`PDFs for emailing: ${took.length} pieces taken from the dock app.`);
