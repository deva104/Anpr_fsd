// Unknown addresses: a browser gets the 404 page in the normal page shell; an API call, a
// camera or a script gets JSON, as everywhere else.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer } from './helpers.js';

test('an unknown page is a 404 page for browsers and JSON for everything else', async (t) => {
  const s = await startTestServer(t);

  const page = await fetch(`${s.base}/no-such-page`, { headers: { Accept: 'text/html,application/xhtml+xml' } });
  assert.equal(page.status, 404);
  assert.match(page.headers.get('content-type'), /^text\/html/);
  const html = await page.text();
  assert.match(html, /<title>Page not found · Gate Console<\/title>/);
  assert.match(html, /<a class="skip-link" href="#main">/);
  assert.ok(page.headers.get('content-security-policy'), 'the 404 page keeps the security headers');

  const asJson = await fetch(`${s.base}/no-such-page`, { headers: { Accept: 'application/json' } });
  assert.deepEqual([asJson.status, await asJson.json()], [404, { error: 'not found' }]);

  const post = await fetch(`${s.base}/no-such-page`, { method: 'POST', headers: { Accept: 'text/html' } });
  assert.deepEqual([post.status, await post.json()], [404, { error: 'not found' }]);

  const api = await fetch(`${s.base}/api/no-such-route`, { headers: { Accept: 'text/html' } });
  assert.deepEqual([api.status, await api.json()], [404, { error: 'not found' }]);

  // Real pages and files are untouched.
  assert.equal((await fetch(`${s.base}/login.html`)).status, 200);
});
