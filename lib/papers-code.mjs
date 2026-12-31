import { parse } from 'acorn';

// The dock app (public/dock/app.html) draws its PDFs itself, in the browser. To email the same ones from the server, this
// takes those drawing functions, and only what they use, out of the page. So there's one copy of every form's wording and layout.
// scripts/check-papers.mjs runs it on every build: a change to the page that breaks it stops the build.

// What the server uses. Rename one of these in the page and the build says so.
export const ROOTS = ['tcdPages', 'tcdName', 'sheetPage', 'abPage', 'nesParts', 'paperParts', 'paperName', 'packPdf', 'pdfFromJpegs', 'carrierPdf', 'carrierName', 'bookingPages', 'bookingName', 'ildJ', 'nesBlank', 'nesWrong', 'nesDocs', 'nesForms'];
// Done differently on the server (lib/papers.ts), so not taken from the page.
export const GIVEN = ['S', 'me', 'route', 'srvRole', 'canvasJpeg', 'pdfLib', 'document', 'window', 'Image', 'fetch', 'Date'];
const BUILT_IN = ['Array', 'Blob', 'JSON', 'Map', 'Math', 'Number', 'Object', 'Promise', 'RegExp', 'Set', 'String', 'TextEncoder', 'Uint8Array', 'Uint8ClampedArray', 'Error', 'isNaN', 'parseInt', 'parseFloat', 'undefined', 'NaN', 'Infinity', 'Boolean', 'encodeURIComponent'];

const isNode = (n) => !!n && typeof n === 'object' && typeof n.type === 'string';
const names = (p, out) => {
  if (!p) return;
  if (p.type === 'Identifier') out.add(p.name);
  else if (p.type === 'ObjectPattern') p.properties.forEach((x) => names(x.type === 'RestElement' ? x.argument : x.value, out));
  else if (p.type === 'ArrayPattern') p.elements.forEach((x) => names(x, out));
  else if (p.type === 'AssignmentPattern') names(p.left, out);
  else if (p.type === 'RestElement') names(p.argument, out);
};
const kids = (n) => Object.keys(n).flatMap((k) => (Array.isArray(n[k]) ? n[k] : [n[k]])).filter(isNode);

// The names a piece of code uses from outside itself.
function uses(node) {
  const free = new Set();
  const visit = (n, scope) => {
    const fn = /Function/.test(n.type);
    if (fn || n.type === 'BlockStatement' || /^For/.test(n.type) || n.type === 'CatchClause') {
      const own = new Set();
      if (fn) n.params.forEach((p) => names(p, own));
      if (n.type === 'CatchClause') names(n.param, own);
      const decls = (m, top) => {
        if (m.type === 'VariableDeclaration') m.declarations.forEach((d) => names(d.id, own));
        if (m.type === 'FunctionDeclaration') own.add(m.id.name);
        if (top) kids(m).forEach((k) => (k.type === 'VariableDeclaration' || k.type === 'FunctionDeclaration') && decls(k, false));
      };
      decls(n, true);
      if (n.type === 'FunctionDeclaration') own.delete(n.id.name);
      scope = [...scope, own];
    }
    if (n.type === 'Identifier') {
      if (!scope.some((s) => s.has(n.name))) free.add(n.name);
      return;
    }
    if (n.type === 'MemberExpression') {
      visit(n.object, scope);
      if (n.computed) visit(n.property, scope);
      return;
    }
    if (n.type === 'Property') {
      if (n.computed) visit(n.key, scope);
      visit(n.value, scope);
      return;
    }
    kids(n).forEach((k) => visit(k, scope));
  };
  visit(node, []);
  return free;
}

export function papersCode(html) {
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).sort((a, b) => b.length - a.length)[0] ?? '';
  let body = parse(script, { ecmaVersion: 'latest', allowAwaitOutsideFunction: true }).body;
  if (body.length === 1 && body[0].type === 'BlockStatement') body = body[0].body; // the page's code is all in one block
  // Lines that add to something declared above them, e.g. CHK.nes=[...].
  const extra = new Map();
  const root = (n) => (n.type === 'MemberExpression' ? root(n.object) : n.type === 'CallExpression' ? root(n.callee) : n.type === 'Identifier' ? n.name : '');
  for (const n of body) {
    const e = n.type === 'ExpressionStatement' ? n.expression : null;
    const name = e?.type === 'AssignmentExpression' ? root(e.left) : e?.type === 'CallExpression' ? root(e.callee) : '';
    if (name) extra.set(name, [...(extra.get(name) ?? []), n]);
  }
  const at = new Map();
  for (const n of body) {
    if (n.type === 'FunctionDeclaration') at.set(n.id.name, n);
    if (n.type === 'VariableDeclaration') {
      for (const d of n.declarations) {
        const own = new Set();
        names(d.id, own);
        own.forEach((x) => at.set(x, { ...d, kind: n.kind }));
      }
    }
  }
  const missing = ROOTS.filter((r) => !at.has(r));
  if (missing.length) throw new Error(`public/dock/app.html no longer has ${missing.join(', ')}, which the server needs to email PDFs (lib/papers-code.mjs).`);
  const take = new Map();
  const lines = [];
  const add = (name, from) => {
    if (take.has(name) || GIVEN.includes(name)) return;
    const n = at.get(name);
    if (!n) {
      if (!BUILT_IN.includes(name)) throw new Error(`"${from}" in public/dock/app.html uses "${name}", which the server doesn't have for emailing PDFs (lib/papers-code.mjs).`);
      return;
    }
    take.set(name, n);
    if (n.type === 'FunctionDeclaration' || n.init) uses(n.type === 'FunctionDeclaration' ? n : n.init).forEach((x) => x !== name && add(x, name));
    for (const e of extra.get(name) ?? []) {
      lines.push(e);
      uses(e).forEach((x) => x !== name && add(x, name));
    }
  };
  ROOTS.forEach((r) => add(r, ''));
  // In the page's own order, as some lines use the ones above them.
  const code = [...new Set([...take.values(), ...lines])].sort((a, b) => a.start - b.start).map((n) => (n.type === 'VariableDeclarator' ? n.kind + ' ' : '') + script.slice(n.start, n.end) + ';');
  return { code: `${code.join('\n')}\nreturn { ${ROOTS.join(', ')} };`, took: [...take.keys()] };
}
