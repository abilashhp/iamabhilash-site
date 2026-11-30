// Run: npm test
// Drives mf-alerts/api.js the way the browser does: sign-in links arrive by
// (fake) email, and the session cookie is carried between requests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handle } from '../../mf-alerts/api.js';
import { fakeKv, fakeMailer } from './fakes.mjs';

const MASTER = 'abilashhp@gmail.com';
const SITE = 'https://www.iamabhilash.in';

// NAV source stand-in: scheme 122639 sits 7% below its high.
const navFetch = async (url) => {
  const code = url.split('/').pop();
  const data = code === '122639' ? [{ date: '30-10-2026', nav: '93' }, { date: '01-06-2026', nav: '100' }] : [{ date: '30-10-2026', nav: '50' }];
  return new Response(JSON.stringify({ data }));
};

function harness() {
  const env = { MF_KV: fakeKv(), MASTER_EMAIL: MASTER, SITE_URL: SITE };
  const { mailer, sent } = fakeMailer();
  async function call(method, path, body, { cookie, origin, ip } = {}) {
    const headers = { 'content-type': 'application/json' };
    if (cookie) headers.cookie = cookie;
    if (origin) headers.origin = origin;
    if (ip) headers['cf-connecting-ip'] = ip;
    const request = new Request(`${SITE}/api/mf/${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const res = await handle({ request, env, params: { route: path.split('?')[0].split('/') } }, { mailer, fetchImpl: navFetch });
    const setCookie = res.headers.get('set-cookie');
    return { status: res.status, body: await res.json(), cookie: setCookie && setCookie.split(';')[0] };
  }
  // The token from the newest sign-in link emailed to `to`.
  const lastToken = (to) => {
    const m = [...sent].reverse().find((x) => x.to[0] === to && /sign-in link/.test(x.subject));
    return m && /#signin=([A-Za-z0-9_-]{43})/.exec(m.text)[1];
  };
  async function signIn(email) {
    const r = await call('POST', 'auth/link', { email });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const v = await call('POST', 'auth/verify', { token: lastToken(email) });
    assert.equal(v.status, 200, JSON.stringify(v.body));
    return v.cookie;
  }
  return { env, sent, call, lastToken, signIn };
}
const PORTFOLIO = { name: 'Mine', funds: [{ schemeCode: '122639', schemeName: 'PPFAS Flexi Direct', units: 10 }] };

test('the master signs in with an emailed one-time link and is the admin', async () => {
  const h = harness();
  assert.equal((await h.call('GET', 'me')).body.email, null);
  assert.equal((await h.call('POST', 'auth/link', { email: ` ${MASTER.toUpperCase()} ` })).status, 200);
  assert.deepEqual(h.sent[0].to, [MASTER]);
  assert.equal(h.sent[0].subject, 'Your MF Alerts sign-in link');
  // The token rides in the fragment, which browsers never send to a server.
  assert.match(h.sent[0].text, new RegExp(`${SITE}/tools/mf-alerts/#signin=[A-Za-z0-9_-]{43}`));
  const wrong = await h.call('POST', 'auth/verify', { token: 'A'.repeat(43) });
  assert.equal(wrong.status, 401);
  assert.match(wrong.body.error, /expired or was already used/);
  const ok = await h.call('POST', 'auth/verify', { token: h.lastToken(MASTER) });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { email: MASTER, admin: true });
  assert.match(ok.cookie, /^mf_session=[A-Za-z0-9_-]{40,}$/);
  assert.deepEqual((await h.call('GET', 'me', undefined, { cookie: ok.cookie })).body, { email: MASTER, admin: true });
  // A link works once.
  assert.equal((await h.call('POST', 'auth/verify', { token: h.lastToken(MASTER) })).status, 401);
});

test('someone without access can request it; the master approves; then they can sign in', async () => {
  const h = harness();
  const friend = 'friend@example.com';
  const denied = await h.call('POST', 'auth/code', { email: friend });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.noAccess, true);
  assert.equal(h.sent.length, 0); // no code goes to people without access

  assert.equal((await h.call('POST', 'access/request', { email: friend, note: 'college friend' })).body.status, 'requested');
  assert.equal((await h.call('POST', 'access/request', { email: friend })).body.status, 'pending');
  const notice = h.sent.find((m) => m.to[0] === MASTER);
  assert.match(notice.subject, /friend@example\.com requested access/);
  assert.match(notice.text, /college friend/);

  const master = await h.signIn(MASTER);
  const list = await h.call('GET', 'access', undefined, { cookie: master });
  assert.deepEqual(list.body.requests.map((r) => [r.email, r.note]), [[friend, 'college friend']]);
  const g = await h.call('POST', 'access/grant', { email: friend }, { cookie: master });
  assert.equal(g.body.invited, true);
  assert.match(h.sent.find((m) => m.to[0] === friend).subject, /You now have access/);
  const after = (await h.call('GET', 'access', undefined, { cookie: master })).body;
  assert.deepEqual(after.requests, []);
  assert.deepEqual(after.users.map((u) => [u.email, u.grantedBy]), [[friend, MASTER]]);

  const friendCookie = await h.signIn(friend);
  assert.deepEqual((await h.call('GET', 'me', undefined, { cookie: friendCookie })).body, { email: friend, admin: false });
  assert.equal((await h.call('GET', 'access', undefined, { cookie: friendCookie })).status, 403);
});

test("each person sees and changes only their own portfolios; the owner can't be spoofed", async () => {
  const h = harness();
  const master = await h.signIn(MASTER);
  await h.call('POST', 'access/grant', { email: 'mom@example.com' }, { cookie: master });
  const mom = await h.signIn('mom@example.com');

  const mine = (await h.call('POST', 'portfolios', PORTFOLIO, { cookie: master })).body.portfolio;
  const hers = (await h.call('POST', 'portfolios', { ...PORTFOLIO, name: 'Mom', owner: MASTER }, { cookie: mom })).body.portfolio;
  assert.equal(mine.owner, MASTER);
  assert.equal(hers.owner, 'mom@example.com');
  assert.deepEqual((await h.call('GET', 'portfolios', undefined, { cookie: mom })).body.portfolios.map((p) => p.name), ['Mom']);
  assert.deepEqual((await h.call('GET', 'portfolios', undefined, { cookie: master })).body.portfolios.map((p) => p.name), ['Mine']);
  // Mom can't edit or delete the master's portfolio, even knowing its id.
  assert.equal((await h.call('POST', 'portfolios', { ...PORTFOLIO, id: mine.id, name: 'Hacked' }, { cookie: mom })).status, 404);
  assert.equal((await h.call('DELETE', `portfolios/${mine.id}`, undefined, { cookie: mom })).status, 404);
  assert.equal((await h.call('POST', `test-email/${mine.id}`, undefined, { cookie: mom })).status, 404);
  assert.equal((await h.call('DELETE', `portfolios/${hers.id}`, undefined, { cookie: mom })).status, 200);
});

test('revoking access ends sessions and sign-in immediately; the master cannot be revoked', async () => {
  const h = harness();
  const master = await h.signIn(MASTER);
  await h.call('POST', 'access/grant', { email: 'x@example.com' }, { cookie: master });
  const x = await h.signIn('x@example.com');
  assert.equal((await h.call('GET', 'portfolios', undefined, { cookie: x })).status, 200);
  await h.call('POST', 'access/revoke', { email: 'x@example.com' }, { cookie: master });
  const after = await h.call('GET', 'portfolios', undefined, { cookie: x });
  assert.equal(after.status, 401);
  assert.equal(after.body.signedOut, true);
  assert.equal((await h.call('POST', 'auth/code', { email: 'x@example.com' })).status, 403);
  assert.match((await h.call('POST', 'access/revoke', { email: MASTER }, { cookie: master })).body.error, /can't be revoked/);
});

test('sign-in links: 60s between requests, malformed tokens refused, sign-out ends the session', async () => {
  const h = harness();
  assert.equal((await h.call('POST', 'auth/link', { email: MASTER })).status, 200);
  const again = await h.call('POST', 'auth/link', { email: MASTER });
  assert.equal(again.status, 429);
  assert.match(again.body.error, /wait \d+s/);
  for (const token of ['', '123456', 'short', 'A'.repeat(42), 'A'.repeat(44), '../../etc/passwd'.padEnd(43, 'x')]) {
    assert.equal((await h.call('POST', 'auth/verify', { token })).status, 401, token);
  }

  h.env.MF_KV.store.delete(`rl:code:${MASTER}`); // skip the 60s wait
  const cookie = await h.signIn(MASTER);
  const out = await h.call('POST', 'auth/logout', undefined, { cookie });
  assert.match(out.cookie, /^mf_session=$/);
  assert.equal((await h.call('GET', 'portfolios', undefined, { cookie })).status, 401);
});

test('saving a portfolio emails funds already past a step right away, once', async () => {
  const h = harness();
  const master = await h.signIn(MASTER);
  const before = h.sent.length;
  const saved = (await h.call('POST', 'portfolios', { name: 'Mine', funds: [{ schemeCode: '122639', schemeName: 'PPFAS Flexi Direct' }, { schemeCode: '100001', schemeName: 'Flat Fund' }] }, { cookie: master })).body.portfolio;
  const alerts = h.sent.slice(before).filter((m) => /52-week high/.test(m.subject));
  assert.deepEqual(alerts.map((m) => [m.to[0], m.subject]), [[MASTER, 'PPFAS Flexi Direct is 7.0% below its 52-week high']]);
  // Saving again (e.g. renaming) doesn't repeat the -5% email.
  await h.call('POST', 'portfolios', { ...saved, name: 'Renamed' }, { cookie: master });
  assert.equal(h.sent.slice(before).filter((m) => /52-week high/.test(m.subject)).length, 1);
});

test('test email goes to the signed-in owner, at most once per 10 minutes', async () => {
  const h = harness();
  const master = await h.signIn(MASTER);
  const p = (await h.call('POST', 'portfolios', PORTFOLIO, { cookie: master })).body.portfolio;
  const first = await h.call('POST', `test-email/${p.id}`, undefined, { cookie: master });
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.to, [MASTER]);
  assert.match(h.sent.at(-1).subject, /^Test: MF Alerts for "Mine"$/);
  assert.equal((await h.call('POST', `test-email/${p.id}`, undefined, { cookie: master })).status, 429);
});

test('cross-site requests, signed-out access, bad input and missing config are refused', async () => {
  const h = harness();
  const master = await h.signIn(MASTER);
  assert.equal((await h.call('POST', 'portfolios', PORTFOLIO, { cookie: master, origin: 'https://evil.example' })).status, 403);
  assert.equal((await h.call('POST', 'portfolios', PORTFOLIO, { cookie: master, origin: SITE })).status, 200);
  assert.equal((await h.call('GET', 'portfolios')).status, 401);
  assert.equal((await h.call('GET', 'portfolios', undefined, { cookie: 'mf_session=forgedforgedforgedforgedforged' })).status, 401);
  assert.equal((await h.call('POST', 'auth/code', { email: 'not-an-email' })).status, 400);
  assert.equal((await h.call('GET', 'nope', undefined, { cookie: master })).status, 404);
  const noKv = await handle({ request: new Request(`${SITE}/api/mf/me`), env: {}, params: { route: ['me'] } }, { mailer: async () => ({}) });
  assert.equal(noKv.status, 503);
  const noMaster = await handle({ request: new Request(`${SITE}/api/mf/me`), env: { MF_KV: fakeKv() }, params: { route: ['me'] } }, { mailer: async () => ({}) });
  assert.equal(noMaster.status, 503);
});

test('a code that cannot be emailed says so instead of pretending', async () => {
  const env = { MF_KV: fakeKv(), MASTER_EMAIL: MASTER };
  const request = new Request(`${SITE}/api/mf/auth/code`, { method: 'POST', body: JSON.stringify({ email: MASTER }) });
  const res = await handle({ request, env, params: { route: ['auth', 'code'] } }, { mailer: async () => { throw new Error('mail server rejected login (check GMAIL_USER / GMAIL_APP_PASSWORD): 535'); } });
  assert.equal(res.status, 502);
  const { error } = await res.json();
  assert.match(error, /Couldn't send the sign-in link right now/);
  assert.doesNotMatch(error, /GMAIL|535|rejected/); // the SMTP reply stays in the logs
});

// ---------- Analyzer ----------
test('analyzer settings and holdings are per user, validated, and indexed', async () => {
  const h = harness();
  const me = await h.signIn(MASTER);
  const empty = await h.call('GET', 'analyzer', undefined, { cookie: me });
  assert.deepEqual(empty.body, { candidates: [], weights: {}, terOverrides: {}, portfolioId: null, holdings: {} });
  const saved = await h.call('POST', 'analyzer', { candidates: [{ schemeCode: '122639', schemeName: 'PPFAS' }], weights: { 122639: 40 } }, { cookie: me });
  assert.equal(saved.status, 200);
  assert.equal((await h.call('POST', 'analyzer', { candidates: [{ schemeCode: 'x' }] }, { cookie: me })).status, 400);

  const up = await h.call('POST', 'holdings/122639', { month: '2026-10', source: 'ppfas.xlsx', holdings: [{ isin: 'INE040A01034', name: 'HDFC Bank', industry: 'Banks', pct: 8 }] }, { cookie: me });
  assert.equal(up.status, 200);
  assert.deepEqual({ ...up.body.index, uploadedAt: 'x' }, { month: '2026-10', count: 1, equityPct: 8, uploadedAt: 'x' });
  const settings = (await h.call('GET', 'analyzer', undefined, { cookie: me })).body;
  assert.equal(settings.candidates[0].schemeCode, '122639');
  assert.equal(settings.holdings['122639'].count, 1); // saving settings never drops the holdings index
  const got = await h.call('GET', 'holdings?codes=122639,125497,bad', undefined, { cookie: me });
  assert.deepEqual(Object.keys(got.body), ['122639']);
  assert.equal(got.body['122639'].holdings[0].isin, 'INE040A01034');
  assert.equal((await h.call('POST', 'holdings/122639', { month: '2026-10', holdings: [] }, { cookie: me })).status, 400);

  // Another user sees none of it.
  await h.call('POST', 'access/grant', { email: 'friend@example.com' }, { cookie: me });
  const friend = await h.signIn('friend@example.com');
  assert.deepEqual((await h.call('GET', 'analyzer', undefined, { cookie: friend })).body.holdings, {});
  assert.deepEqual((await h.call('GET', 'holdings?codes=122639', undefined, { cookie: friend })).body, {});

  assert.equal((await h.call('DELETE', 'holdings/122639', undefined, { cookie: me })).status, 200);
  assert.deepEqual((await h.call('GET', 'analyzer', undefined, { cookie: me })).body.holdings, {});
  assert.equal((await h.call('DELETE', 'holdings/122639', undefined, { cookie: me })).status, 404);
  assert.equal((await h.call('GET', 'analyzer')).status, 401);
});

test('NAV history is proxied for signed-in users only, trimmed to what the page needs', async () => {
  const h = harness();
  assert.equal((await h.call('GET', 'nav/122639')).status, 401);
  const me = await h.signIn(MASTER);
  const r = await h.call('GET', 'nav/122639', undefined, { cookie: me });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.data, [{ date: '30-10-2026', nav: '93' }, { date: '01-06-2026', nav: '100' }]);
  assert.equal((await h.call('GET', 'nav/abc', undefined, { cookie: me })).status, 404);
});

test('AMC routes: signed in only; unsupported houses explained; foreign file URLs refused', async () => {
  const h = harness();
  assert.equal((await h.call('GET', 'amc/latest?house=PPFAS%20Mutual%20Fund')).status, 401);
  const me = await h.signIn(MASTER);
  const hdfc = await h.call('GET', 'amc/latest?house=HDFC%20Mutual%20Fund', undefined, { cookie: me });
  assert.match(hdfc.body.unsupported, /blocks automated downloads/);
  assert.equal((await h.call('GET', 'amc/file?amc=ppfas&url=' + encodeURIComponent('https://evil.example/x.xls'), undefined, { cookie: me })).status, 400);
  assert.equal((await h.call('GET', 'amc/file?amc=nope&url=x', undefined, { cookie: me })).status, 400);
});

test('dashboard and scorecard documents are per user and validated', async () => {
  const h = harness();
  const me = await h.signIn(MASTER);
  assert.deepEqual((await h.call('GET', 'dashboard', undefined, { cookie: me })).body, { positions: [], exitMarks: {}, asOf: null, source: '', portfolioXirr: null });
  const saved = await h.call('POST', 'dashboard', { positions: [{ schemeCode: '122639', schemeName: 'PPFAS', units: 10 }], source: 'CSV' }, { cookie: me });
  assert.equal(saved.status, 200);
  assert.equal((await h.call('GET', 'dashboard', undefined, { cookie: me })).body.positions[0].units, 10);
  assert.equal((await h.call('POST', 'dashboard', { positions: [{ schemeCode: 'x' }] }, { cookie: me })).status, 400);
  assert.equal((await h.call('GET', 'scorecard', undefined, { cookie: me })).body.years, 3);
  assert.equal((await h.call('POST', 'scorecard', { anchors: [{ schemeCode: '122639' }], years: 1 }, { cookie: me })).body.years, 1);
  assert.equal((await h.call('GET', 'dashboard')).status, 401);
});

test('sign-in emails are capped per client IP and site-wide', async () => {
  const h = harness();
  const cookie = await h.signIn(MASTER);
  for (let i = 0; i < 4; i++) assert.equal((await h.call('POST', 'access/grant', { email: `u${i}@example.com` }, { cookie })).status, 200);
  // Per IP: probing unknown addresses counts too, so it also slows access-list enumeration.
  for (let i = 0; i < 20; i++) assert.equal((await h.call('POST', 'auth/code', { email: `nobody${i}@example.com` }, { ip: '203.0.113.9' })).status, 403);
  assert.equal((await h.call('POST', 'auth/code', { email: 'u0@example.com' }, { ip: '203.0.113.9' })).status, 429);
  assert.equal((await h.call('POST', 'auth/code', { email: 'u0@example.com' }, { ip: '198.51.100.1' })).status, 200);
  // Site-wide: only codes actually sent count, so strangers can't use up the budget.
  const kv = h.env.MF_KV;
  kv.store.set('rl:code-site', JSON.stringify({ count: 30, first: Date.now(), last: 0 }));
  const capped = await h.call('POST', 'auth/code', { email: 'u1@example.com' }, { ip: '198.51.100.2' });
  assert.equal(capped.status, 429);
  assert.match(capped.body.error, /wait \d+s/);
});

test('a sign-in link expires on time and only its hash is stored', async () => {
  const h = harness();
  assert.equal((await h.call('POST', 'auth/link', { email: MASTER })).status, 200);
  const token = h.lastToken(MASTER);
  const keys = [...h.env.MF_KV.store.keys()].filter((k) => k.startsWith('login:'));
  assert.equal(keys.length, 1);
  assert.ok(!keys[0].includes(token) && !h.env.MF_KV.store.get(keys[0]).includes(token));
  const rec = JSON.parse(h.env.MF_KV.store.get(keys[0]));
  assert.equal(rec.email, MASTER);
  assert.ok(rec.expiresAt > Date.now() && rec.expiresAt <= Date.now() + 900_000);
  // Past the deadline the link is refused even if KV still holds the key, and it's spent.
  h.env.MF_KV.store.set(keys[0], JSON.stringify({ ...rec, expiresAt: Date.now() - 1 }));
  const late = await h.call('POST', 'auth/verify', { token });
  assert.equal(late.status, 401);
  assert.match(late.body.error, /expired/);
  assert.equal(h.env.MF_KV.store.get(keys[0]), undefined);
});

test('only the master sees the details of the last scheduled run', async () => {
  const h = harness();
  const master = await h.signIn(MASTER);
  assert.equal((await h.call('POST', 'access/grant', { email: 'friend@example.com' }, { cookie: master })).status, 200);
  const friend = await h.signIn('friend@example.com');
  const lastRun = { at: '2026-11-30T03:30:00.000Z', trigger: 'scheduled', portfolios: 3, alertsSent: 2, errors: ['Theirs: other@example.com no longer has access — email not sent'] };
  h.env.MF_KV.store.set('lastRun', JSON.stringify(lastRun));
  assert.deepEqual((await h.call('GET', 'status', undefined, { cookie: friend })).body.lastRun, { at: lastRun.at, trigger: lastRun.trigger });
  assert.deepEqual((await h.call('GET', 'status', undefined, { cookie: master })).body.lastRun, lastRun);
});

test('unexpected errors are logged, not echoed', async () => {
  const h = harness();
  const cookie = await h.signIn(MASTER);
  const logged = [];
  const orig = console.error;
  console.error = (...a) => logged.push(a);
  try {
    // A JSON null body makes the handler dereference null: a TypeError, i.e. a bug, not bad input.
    const r = await h.call('POST', 'amfi/match', null, { cookie });
    assert.equal(r.status, 500);
    assert.match(r.body.error, /Something went wrong/);
    assert.doesNotMatch(r.body.error, /null|property/);
    assert.equal(logged.length, 1);
  } finally { console.error = orig; }
  // Validation messages still reach the user.
  assert.equal((await h.call('POST', 'auth/code', { email: 'not-an-email' })).body.error, 'Enter a valid email address.');
});
