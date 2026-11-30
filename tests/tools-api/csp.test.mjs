// Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { scanHtml, applyHashes, PLACEHOLDER } from '../../scripts/csp-hashes.mjs';

const sha = (s) => `'sha256-${createHash('sha256').update(s, 'utf8').digest('base64')}'`;

test('hashes inline scripts exactly as written, skipping external and JSON-LD ones', () => {
  const inline = '\n    console.log("hi");\n';
  const mod = 'import "./x.js";';
  const html = `<html><head>
    <script type="application/ld+json">{"@type":"Person"}</script>
    <script src="/_astro/a.js"></script>
    <script type="module" src="/_astro/b.js"></script>
  </head><body><script>${inline}</script><script type="module">${mod}</script><script></script></body></html>`;
  const { hashes, problems } = scanHtml(html, 'x.html');
  assert.deepEqual([...hashes].sort(), [sha(inline), sha(mod)].sort());
  assert.deepEqual(problems, []);
});

test('flags inline event handlers and javascript: URLs, which hashes cannot allow', () => {
  const { problems } = scanHtml(`<button onclick="go()">x</button><a href="javascript:void(0)">y</a><img src=x onerror=alert(1)>`, 'p.html');
  assert.equal(problems.length, 3);
  assert.match(problems[0], /p\.html: inline event handler onclick=/);
  // Handler-looking text inside scripts or styles is not markup.
  assert.deepEqual(scanHtml(`<script>el.innerHTML = '<b onclick="x">'</script><style>.a{content:"onload="}</style>`).problems, []);
});

test('fills the placeholder in _headers and refuses a template without one', () => {
  const tpl = `/*\n  Content-Security-Policy: script-src 'self' ${PLACEHOLDER} https://cdn.example/x.js\n`;
  const out = applyHashes(tpl, new Set(["'sha256-b'", "'sha256-a'"]));
  assert.equal(out, `/*\n  Content-Security-Policy: script-src 'self' 'sha256-a' 'sha256-b' https://cdn.example/x.js\n`);
  assert.throws(() => applyHashes('/*\n  X: y\n', new Set()), /not found/);
});
