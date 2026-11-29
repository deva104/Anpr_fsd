// Checks the hard frontend rules from CLAUDE.md on the files themselves, so a later change
// cannot quietly break them: no HTML built from strings, no frameworks or CDNs, no
// animation, no shadows or gradients, no inline scripts or styles (the CSP forbids them).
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
    for (const banned of ['requestAnimationFrame', '.animate(', 'jQuery', 'React', 'Vue']) {
      assert.equal(code.includes(banned), false, `${name(file)} uses ${banned}`);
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
    assert.match(html, /<html lang="en">/, `${name(file)} needs lang`);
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
    for (const match of read(file).matchAll(/(?:src|href)="(\/[^"]+)"/g)) {
      assert.ok(known.has(match[1]), `${name(file)} links to missing ${match[1]}`);
    }
  }
  for (const file of byType('.js')) {
    for (const match of read(file).matchAll(/^\s*import\s[^'"]*['"]([^'"]+)['"]/gm)) {
      const target = `/${relative(PUBLIC, join(file, '..', match[1])).replaceAll('\\', '/')}`;
      assert.ok(known.has(target), `${name(file)} imports missing ${match[1]}`);
    }
  }
});
