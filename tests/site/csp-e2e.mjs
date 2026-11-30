// Real-browser check that the Content-Security-Policy blocks nothing the site
// needs: loads every page from a server that applies dist/_headers, exercises
// each tool, and fails on any CSP violation or uncaught script error.
// Headless Chrome over the DevTools protocol, no dependencies.
//
// Run: npm run build && npx wrangler pages dev dist --port 8788   (in another terminal)
//      node tests/site/csp-e2e.mjs [http://localhost:8788]
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BASE = (process.argv[2] || 'http://localhost:8788').replace(/\/$/, '');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// [path, wait after load (ms), page actions (JS run in the page), wait after actions]
const PAGES = [
  ['/', 1000],
  // Negative control: an injected, unhashed inline script must be blocked, or the check proves nothing.
  ['/', 800, `const s = document.createElement('script'); s.textContent = 'window.__ran = 1'; document.body.append(s);`, 500, { expectBlocked: true }],
  ['/tools/', 500],
  ['/nope', 500],
  ['/tools/bot-signal-inspector/', 6000],
  ['/tools/timezone-converter/', 800, `document.getElementById('btn-convert').click();
    document.querySelector('[data-tab="live"]').click(); document.querySelector('[data-tab="epoch"]').click();
    document.getElementById('btn-epoch').click();`, 1500],
  ['/tools/dns-lookup/', 800, `document.getElementById('hosts-input').value = 'example.com'; document.getElementById('btn-dig').click();`, 6000],
  ['/tools/http-headers/', 2500, `document.querySelector('[data-tab="url"]').click();
    document.getElementById('url-input').value = 'https://example.com'; document.getElementById('btn-inspect').click();`, 6000],
  ['/tools/edge-log-analyzer/', 2500, `document.getElementById('infraGeoBtn')?.click();`, 4000],
  ['/tools/mf-alerts/', 1500],
  ['/tools/mf-dashboard/', 1500],
  ['/tools/mf-analyzer/', 1500],
  ['/tools/mf-scorecard/', 1500],
  ['/tools/mf-stp/', 1500],
  ['/invite/', 1500],
  ['/invite-card/', 1500, `document.getElementById('dlBtn').click();`, 8000],
  ['/invite-card-kn/', 1500, `document.getElementById('dlBtn')?.click();`, 8000],
];

const head = await fetch(BASE + '/');
if (!(head.headers.get('content-security-policy') || '').includes("script-src 'self' 'sha256-")) {
  console.error(`FAIL  ${BASE}/ does not send the built CSP (serve dist/ with wrangler pages dev so _headers applies)`);
  process.exit(1);
}

const prof = mkdtempSync(join(tmpdir(), 'csp-e2e-'));
const port = 9400 + Math.floor(Math.random() * 400);
const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${prof}`, 'about:blank'], { stdio: 'ignore' });
let failures = 0;
try {
  let ver;
  for (let i = 0; i < 100 && !ver; i++) { try { ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); } catch { await sleep(100); } }
  const ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((r) => { ws.onopen = r; });
  let id = 0; const pending = new Map(), listeners = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } else listeners.forEach((f) => f(m));
  };
  const send = (method, params = {}, sessionId) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });

  for (const [path, wait, actions, after = 0, { expectBlocked = false } = {}] of PAGES) {
    const { result: { targetId } } = await send('Target.createTarget', { url: 'about:blank' });
    const { result: { sessionId } } = await send('Target.attachToTarget', { targetId, flatten: true });
    const errors = [];
    const onEvent = (m) => {
      if (m.sessionId !== sessionId) return;
      if (m.method === 'Runtime.exceptionThrown') errors.push(`script error: ${m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text}`.split('\n')[0]);
      if (m.method === 'Page.javascriptDialogOpening') send('Page.handleJavaScriptDialog', { accept: true }, sessionId);
    };
    listeners.push(onEvent);
    await send('Page.enable', {}, sessionId);
    await send('Runtime.enable', {}, sessionId);
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `window.__csp = []; addEventListener('securitypolicyviolation', (e) =>
      window.__csp.push(e.effectiveDirective + ' blocked ' + (e.blockedURI || 'inline') + ' at ' + (e.sourceFile || '?') + ':' + e.lineNumber), true);` }, sessionId);
    await send('Page.navigate', { url: BASE + path }, sessionId);
    await sleep(wait);
    if (actions) {
      const r = await send('Runtime.evaluate', { expression: `(() => { ${actions} })()`, awaitPromise: true }, sessionId);
      if (r.result.exceptionDetails) errors.push(`actions failed: ${r.result.exceptionDetails.exception?.description?.split('\n')[0]}`);
      await sleep(after);
    }
    const v = (await send('Runtime.evaluate', { expression: 'window.__csp', returnByValue: true }, sessionId)).result.result.value || [];
    let problems = [...v.map((x) => `CSP ${x}`), ...errors];
    if (expectBlocked) {
      const ran = (await send('Runtime.evaluate', { expression: 'window.__ran === 1', returnByValue: true }, sessionId)).result.result.value;
      problems = v.length === 1 && !ran ? [] : [`expected the injected script to be blocked (violations: ${v.length}, ran: ${ran})`];
    }
    const label = expectBlocked ? `${path} (injected inline script is blocked)` : path;
    console.log(`${problems.length ? 'FAIL' : 'PASS'}  ${label}${problems.length ? '\n      ' + problems.join('\n      ') : ''}`);
    failures += problems.length ? 1 : 0;
    listeners.splice(listeners.indexOf(onEvent), 1);
    await send('Target.closeTarget', { targetId });
  }
  ws.close();
} finally {
  const exited = new Promise((r) => chrome.once('exit', r));
  chrome.kill();
  await Promise.race([exited, sleep(3000)]);
  rmSync(prof, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
console.log(failures ? `${failures} page(s) failed` : `all ${PAGES.length} pages passed`);
process.exit(failures ? 1 : 0);
