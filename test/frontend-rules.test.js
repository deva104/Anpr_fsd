// Checks the hard frontend rules from CLAUDE.md and NEXT-PHASES.md (section A) on the files
// themselves, so a later change cannot quietly break them: no HTML built from strings, no
// frameworks or CDNs, no animation, no shadows or gradients, no inline scripts or styles
// (the CSP forbids them), and the accessibility basics every page must keep.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const PUBLIC = fileURLToPath(new URL('../public/', import.meta.url));

function filesIn(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? filesIn(path) : [path];
  });
}

const files = filesIn(PUBLIC).filter((file) => !file.endsWith('.gitkeep'));
const byType = (ext) => files.filter((file) => extname(file) === ext);
const read = (file) => readFileSync(file, 'utf8');
const name = (file) => relative(PUBLIC, file);

test('JavaScript never builds HTML from strings', () => {
  for (const file of byType('.js')) {
    const code = read(file);
    for (const banned of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function']) {
      assert.equal(code.includes(banned), false, `${name(file)} uses ${banned}`);
    }
  }
});

test('JavaScript is plain ES modules: no frameworks, no remote imports, no JS animation', () => {
  for (const file of byType('.js')) {
    const code = read(file);
    for (const match of code.matchAll(/^\s*import\s[^'"]*['"]([^'"]+)['"]/gm)) {
      assert.match(match[1], /^\.\.?\//, `${name(file)} imports "${match[1]}" (only relative imports allowed)`);
    }
    for (const banned of ['requestAnimationFrame', '.animate(']) {
      assert.equal(code.includes(banned), false, `${name(file)} uses ${banned}`);
    }
    // Whole words, so "Reactivated user" is not taken for React.
    for (const framework of [/\bjQuery\b/, /\bReact\b/, /\bVue\b/]) {
      assert.equal(framework.test(code), false, `${name(file)} uses ${framework.source}`);
    }
  }
});

test('CSS has no transitions, animations, shadows or gradients', () => {
  for (const file of byType('.css')) {
    const css = read(file).replace(/\/\*[\s\S]*?\*\//g, ''); // ignore comments
    for (const banned of ['transition', 'animation', '@keyframes', 'box-shadow', 'text-shadow', 'gradient(', 'backdrop-filter', '@import']) {
      assert.equal(css.includes(banned), false, `${name(file)} contains ${banned}`);
    }
  }
});

test('HTML pages load only local files and contain no inline script or style', () => {
  for (const file of byType('.html')) {
    const html = read(file);
    assert.match(html, /^<!doctype html>/i, `${name(file)} needs a doctype`);
    assert.match(html, /<html lang="en-IN">/, `${name(file)} needs lang="en-IN"`);
    assert.match(html, /<meta name="viewport"/, `${name(file)} needs a viewport`);
    assert.equal(/<style[\s>]/i.test(html), false, `${name(file)} has a <style> block`);
    assert.equal(/\sstyle="/i.test(html), false, `${name(file)} has a style attribute`);
    assert.equal(/\son[a-z]+="/i.test(html), false, `${name(file)} has an inline event handler`);
    for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      assert.match(match[1], /type="module"/, `${name(file)}: scripts must be modules`);
      assert.match(match[1], /src="\//, `${name(file)}: scripts must be local files`);
      assert.equal(match[2].trim(), '', `${name(file)} has an inline script`);
    }
    for (const match of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
      assert.equal(/^(https?:)?\/\//.test(match[1]), false, `${name(file)} loads ${match[1]} from another site`);
    }
  }
});

test('every module a page loads exists', () => {
  const known = new Set(files.map((file) => `/${name(file).replaceAll('\\', '/')}`));
  for (const file of byType('.html')) {
    // Links in a hidden list item are placeholders for pages a later phase adds.
    const html = read(file).replace(/<li hidden>[\s\S]*?<\/li>/g, '');
    for (const match of html.matchAll(/(?:src|href)="(\/[^"]+)"/g)) {
      // "/#shortcuts" is the Live Gate page (/ is index.html) with a fragment.
      const path = match[1].replace(/[?#].*$/, '').replace(/^\/$/, '/index.html');
      assert.ok(known.has(path), `${name(file)} links to missing ${match[1]}`);
    }
  }
  for (const file of byType('.js')) {
    for (const match of read(file).matchAll(/^\s*import\s[^'"]*['"]([^'"]+)['"]/gm)) {
      const target = `/${relative(PUBLIC, join(file, '..', match[1])).replaceAll('\\', '/')}`;
      assert.ok(known.has(target), `${name(file)} imports missing ${match[1]}`);
    }
  }
});

/* ---------- Accessibility: the page shell (NEXT-PHASES.md A.2) ---------- */

const pages = byType('.html');
const withoutComments = (html) => html.replace(/<!--[\s\S]*?-->/g, '');

test('every page has a unique title, a skip link, landmarks and exactly one h1', () => {
  const titles = new Map();
  for (const file of pages) {
    const html = withoutComments(read(file));
    const title = /<title>([^<]+)<\/title>/.exec(html)?.[1];
    assert.match(title ?? '', /^.+ · Gate Console$/, `${name(file)}: title like "Live Gate · Gate Console"`);
    assert.equal(titles.has(title), false, `${name(file)} has the same title as ${titles.get(title)}`);
    titles.set(title, name(file));

    // The skip link is the first thing in the body, so it is the first Tab stop.
    assert.match(html, /<body[^>]*>\s*<a class="skip-link" href="#main">Skip to main content<\/a>/, `${name(file)}: skip link first`);
    assert.match(html, /<main id="main"/, `${name(file)} needs <main id="main">`);
    for (const tag of ['header', 'footer']) assert.match(html, new RegExp(`<${tag}[\\s>]`), `${name(file)} needs <${tag}>`);
    assert.equal((html.match(/<h1[\s>]/g) ?? []).length, 1, `${name(file)} needs exactly one <h1>`);
    if (!file.endsWith('login.html')) assert.match(html, /<nav aria-label="Main">/, `${name(file)} needs the main <nav>`);
  }
});

test('every input, select and textarea has a label, and every button has a name', () => {
  for (const file of pages) {
    const html = withoutComments(read(file));
    const labelled = new Set([...html.matchAll(/<label[^>]*\sfor="([^"]+)"/g)].map((m) => m[1]));
    for (const match of html.matchAll(/<(input|select|textarea)\b([^>]*)>/g)) {
      const attrs = match[2];
      if (/type="hidden"/.test(attrs)) continue;
      const id = /\sid="([^"]+)"/.exec(attrs)?.[1];
      const ok = (id && labelled.has(id)) || /aria-label(ledby)?="[^"]+"/.test(attrs);
      assert.ok(ok, `${name(file)}: <${match[1]}${attrs}> needs a <label for> or an aria-label`);
    }
    for (const match of html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)) {
      const text = match[2].replace(/<[^>]+>/g, '').trim();
      assert.ok(text || /aria-label="[^"]+"/.test(match[1]), `${name(file)}: a <button${match[1]}> has no text or aria-label`);
    }
  }
});

test('no positive tabindex anywhere', () => {
  for (const file of [...pages, ...byType('.js')]) {
    const code = read(file);
    for (const pattern of [/tabindex="?[1-9]/i, /tabindex:\s*'?[1-9]/i, /tabIndex\s*=\s*[1-9]/]) {
      assert.equal(pattern.test(code), false, `${name(file)} uses a positive tabindex (it breaks the reading order)`);
    }
  }
});

test('focus is always visible: no outline removed outside a :focus-visible rule', () => {
  for (const file of byType('.css')) {
    const css = read(file).replace(/\/\*[\s\S]*?\*\//g, '');
    assert.match(css, /:focus-visible\s*\{[^}]*outline:\s*2px solid/, `${name(file)} needs the shared :focus-visible outline`);
    for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (/outline:\s*(none|0)\b/.test(body)) {
        assert.match(selector, /:focus-visible/, `${name(file)}: "${selector.trim()}" removes the outline without a :focus-visible replacement`);
      }
    }
  }
});

/* ---------- Tables, charts, targets and colours (A.4 - A.7) ---------- */

test('every table has a caption and column headers with scope="col"', () => {
  for (const file of pages) {
    for (const match of read(file).matchAll(/<table\b[\s\S]*?<\/table>/g)) {
      const table = match[0];
      assert.match(table, /<caption[\s>]/, `${name(file)}: a table has no <caption>`);
      for (const th of (table.match(/<thead>[\s\S]*?<\/thead>/)?.[0] ?? '').matchAll(/<th\b([^>]*)>/g)) {
        assert.match(th[1], /scope="col"/, `${name(file)}: a column header has no scope="col"`);
      }
    }
  }
});

test('every chart has role="img", an aria-label and a "Show as table" alternative', () => {
  for (const file of pages) {
    const html = read(file);
    for (const match of html.matchAll(/<canvas\b([^>]*)>/g)) {
      assert.match(match[1], /role="img"/, `${name(file)}: canvas needs role="img"`);
      assert.match(match[1], /aria-label="[^"]+"/, `${name(file)}: canvas needs an aria-label`);
      assert.match(html, /<details[^>]*>\s*<summary>Show as table<\/summary>/, `${name(file)}: chart needs a "Show as table" <details>`);
    }
  }
});

test('targets are at least 24 px, and the main guard actions 44 px high', () => {
  const css = read(join(PUBLIC, 'css', 'style.css'));
  assert.match(css, /--target:\s*24px/);
  assert.match(css, /--target-guard:\s*44px/);
  assert.match(css, /button\s*\{[^}]*min-height:\s*var\(--target\)/, 'buttons need min-height: var(--target)');
  assert.match(css, /button\.guard-action\s*\{[^}]*min-height:\s*var\(--target-guard\)/);
  // The Approve / Deny buttons and the simulator's Send button are guard actions.
  assert.match(read(join(PUBLIC, 'js', 'pages', 'live.js')), /approve guard-action[\s\S]*danger guard-action/);
  assert.match(read(join(PUBLIC, 'index.html')), /class="primary guard-action">Send read/);
});

test('every colour token in style.css has its measured contrast ratio written next to it', () => {
  const root = /:root\s*\{([\s\S]*?)\n\}/.exec(read(join(PUBLIC, 'css', 'style.css')))[1];
  const lines = root.split('\n').filter((line) => /--[\w-]+:\s*#[0-9a-f]{6}/i.test(line));
  assert.ok(lines.length >= 12, 'expected the colour tokens in :root');
  for (const line of lines) {
    // --bg and --panel are the backgrounds the others are measured against.
    if (/^\s*--(bg|panel):/.test(line)) continue;
    assert.match(line, /\d+\.\d\d:1|decorative/, `no contrast ratio noted: ${line.trim()}`);
  }
});

/* ---------- Keyboard shortcuts (Phase 12, WCAG 2.1.4) ---------- */

test('the shortcuts help lists every key and has a switch to turn them off', () => {
  const html = read(join(PUBLIC, 'index.html'));
  const dialog = /<dialog id="shortcuts-dialog"[\s\S]*?<\/dialog>/.exec(html)?.[0] ?? '';
  for (const key of ['J', 'K', 'A', 'D', '/', 'O', 'M', '?']) assert.ok(dialog.includes(`<kbd>${key}</kbd>`), `help lists ${key}`);
  assert.match(dialog, /role="switch"[^>]*aria-checked=/, 'an on/off switch (role="switch")');
  const code = read(join(PUBLIC, 'js', 'pages', 'live-shortcuts.js'));
  assert.match(code, /isTypingIn\(event\.target\)/, 'shortcuts are ignored while typing in a field');
  assert.match(code, /dialog\[open\]/, 'shortcuts are ignored while a dialog is open');
  assert.match(code, /setPref\('shortcuts'/, 'the on/off choice is saved');
});

/* ---------- Per-browser preferences and passwords (Phase 14) ---------- */

test('the four Live Gate preferences live in prefs.js, under their old localStorage keys', () => {
  const prefs = read(join(PUBLIC, 'js', 'prefs.js'));
  for (const key of ['gate.alarmMuted', 'gate.shortcuts', 'gate.announce', 'gate.desktopAlerts']) {
    assert.ok(prefs.includes(`'${key}'`), `prefs.js keeps ${key}`);
  }
  // Only prefs.js touches localStorage, so the Account page and Live Gate cannot disagree.
  for (const file of byType('.js').filter((f) => !f.endsWith('prefs.js'))) {
    assert.equal(read(file).includes('localStorage'), false, `${name(file)} should use prefs.js`);
  }
  const account = read(join(PUBLIC, 'account.html'));
  for (const pref of ['alarm', 'shortcuts', 'announce', 'desktopAlerts']) {
    assert.match(account, new RegExp(`type="checkbox"[^>]*name="${pref}"`), `the Account page has a ${pref} switch`);
  }
});

test('password boxes: autocomplete set, a Show button for each, and nothing pre-filled', () => {
  for (const file of pages) {
    for (const match of read(file).matchAll(/<input\b([^>]*type="password"[^>]*)>/g)) {
      const attrs = match[1];
      assert.match(attrs, /autocomplete="(current-password|new-password)"/, `${name(file)}: a password box needs autocomplete`);
      assert.equal(/\svalue="/.test(attrs), false, `${name(file)}: a password box is never pre-filled`);
      const id = /\sid="([^"]+)"/.exec(attrs)?.[1];
      if (!file.endsWith('login.html')) {
        assert.match(read(file), new RegExp(`class="show-password" aria-controls="${id}" aria-pressed="false"`), `${name(file)}: #${id} needs a Show button`);
      }
    }
  }
});

/* ---------- Plates link to their profile (Phase 13) ---------- */

test('every plate in the feed, queue, History, Vehicles and Inside now links to its profile', () => {
  for (const file of ['live.js', 'history.js', 'vehicles.js', 'live-inside.js']) {
    const code = read(join(PUBLIC, 'js', 'pages', file));
    assert.match(code, /plateLink\(/, `${file} should use plateLink()`);
  }
  // The header search on every page with a nav (login has neither).
  for (const file of pages.filter((f) => !f.endsWith('login.html'))) {
    assert.match(read(file), /<form class="global-search" role="search"/, `${name(file)} needs the header plate search`);
  }
});

/* ---------- Visitor passes and the CSV import (Phase 15) ---------- */

test('every page with the main nav links the Passes page', () => {
  for (const file of pages.filter((f) => !f.endsWith('login.html'))) {
    assert.match(read(file), /<li><a href="\/passes\.html">Passes<\/a><\/li>/, `${name(file)} needs the Passes link`);
  }
});

test('the CSV import never needs dragging: a labelled file chooser, the drop zone as an extra, and a template', () => {
  const html = read(join(PUBLIC, 'vehicles.html'));
  assert.match(html, /<label for="import-file">[^<]+<\/label>\s*<input type="file" id="import-file"/);
  assert.match(html, /class="drop-zone"/);
  assert.match(html, /href="\/templates\/vehicles\.csv" download=/);
  // The parser is plain code with no DOM, so Node unit-tests it (test/csv.test.js).
  assert.equal(/document\.|window\./.test(read(join(PUBLIC, 'js', 'csv.js'))), false);
});

/* ---------- Reports and print (Phase 16) ---------- */

test('every page with the main nav links the Reports page', () => {
  for (const file of pages.filter((f) => !f.endsWith('login.html'))) {
    assert.match(read(file), /<li><a href="\/reports\.html">Reports<\/a><\/li>/, `${name(file)} needs the Reports link`);
  }
});

test('print styles: A4 portrait, no nav or buttons, tables in full with borders, rows kept whole', () => {
  const css = read(join(PUBLIC, 'css', 'style.css'));
  const print = /@media print \{([\s\S]*)\}\s*$/.exec(css)?.[1] ?? '';
  assert.match(print, /@page \{ size: A4 portrait;/);
  assert.match(print, /\.site-header[^{]*button[^{]*\{ display: none !important; \}/);
  assert.match(print, /\.table-wrap \{ overflow: visible !important; max-height: none !important;/);
  assert.match(print, /th, td \{ border: 1px solid #000 !important;/);
  assert.match(print, /tr, \.stat, \.report-card[^{]*\{ break-inside: avoid; \}/);
  assert.match(print, /\.print-header \{ display: block;/);
  // The print header is made for every page by nav.js, filled in just before printing.
  assert.match(read(join(PUBLIC, 'js', 'nav.js')), /addEventListener\('beforeprint', fillPrintHeader\)/);
});
