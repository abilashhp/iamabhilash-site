// HTTP API behind /tools/mf-alerts, served by functions/api/mf/[[route]].js.
// Kept free of runtime-only imports (the mailer is passed in) so it can be
// tested in Node.
//
// Public:   POST auth/link {email}           email a one-time sign-in link (granted emails only;
//                                            auth/code is the old name, still accepted)
//           POST auth/verify {token}         sign in with the link's token; sets the session cookie
//           POST access/request {email, note}
//           GET  me                          { email, admin } or { email: null }
// Signed in: POST auth/logout
//           GET/POST portfolios, DELETE portfolios/:id   (own portfolios only)
//           GET status, POST run, POST test-email/:id     (own portfolios only)
//           GET/POST analyzer                    the analyzer's saved settings (+ holdings index)
//           GET holdings?codes=1,2  POST/DELETE holdings/:code   uploaded fund holdings
//           GET nav/:code                        a scheme's NAV history (mfapi's full-history
//                                                endpoint sends no CORS header), edge-cached
//           GET amc/latest?house=…               latest portfolio file(s) for a fund house
//           GET amc/file?amc=id&url=…            one of those files (AMC's own hosts only)
//           GET amfi/isin?isins=a,b              ISIN -> AMFI scheme code (from AMFI's NAVAll.txt)
//           POST amfi/match {rows}               statement rows without ISINs -> scheme codes, by NAV on the row's date
//           GET/POST dashboard, GET/POST scorecard   the SIP dashboard's positions; scorecard settings
// Master:   GET access, POST access/grant | access/revoke | access/dismiss {email}
import { LIMITS, fetchSchemeHistory, readJson, runChecks, validatePortfolio } from './core.js';
import { HOLDINGS_LIMITS, validateAnalyzerSettings, validateHoldings } from './analyzer.js';
import { AMCS, adapterFor, downloadFile, unsupportedReason } from './amc.js';
import { parseNavAll, validateDashboard, matchStatementRows } from './portfolio-import.js';
import { validateScorecard } from './metrics.js';
import {
  dismissRequest, endSession, getAccess, grantAccess, isAdmin, requestAccess, requestLink, revokeAccess,
  sessionCookie, sessionUser, verifyLink,
} from './auth.js';

const TEST_EMAIL_COOLDOWN_S = 600;
const NAV_CACHE_S = 6 * 3600; // NAVs change once a day
const AMC_LIST_CACHE_S = 6 * 3600, AMC_FILE_CACHE_S = 12 * 3600;

// Cloudflare's edge cache (not KV: no write limits); absent in tests.
async function edgeCached(key, ttl, waitUntil, make) {
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const req = new Request(`https://edge-cache.internal/${key}`);
  const hit = cache && await cache.match(req);
  if (hit) return hit;
  const res = await make();
  if (cache && res.ok) {
    const put = cache.put(req, new Response(res.clone().body, { headers: { ...Object.fromEntries(res.headers), 'cache-control': `public, max-age=${ttl}` } }));
    if (waitUntil) waitUntil(put); else await put;
  }
  return res;
}

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers } });
}
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
async function body(request) {
  try { return await request.json(); } catch { throw new HttpError(400, 'Body must be JSON.'); }
}

// waitUntil (from the Pages context) lets work finish after the response; without
// it (tests) that work is awaited. fetchImpl is for tests.
export async function handle({ request, env, params, waitUntil }, { mailer, fetchImpl = fetch }) {
  const background = (promise) => (waitUntil ? waitUntil(promise) : promise);
  if (!env.MF_KV) return json({ error: 'MF alerts are not configured on this deployment (MF_KV binding missing).' }, 503);
  if (!env.MASTER_EMAIL) return json({ error: 'MF alerts are not configured on this deployment (MASTER_EMAIL missing).' }, 503);
  const [resource, sub] = params.route || [];
  const method = request.method;
  // Browsers always send Origin on these requests; a different one means another
  // site is trying to act with the visitor's cookie.
  const origin = request.headers.get('origin');
  if (method !== 'GET' && origin && origin !== new URL(request.url).origin) return json({ error: 'Cross-site request refused.' }, 403);
  try {
    // ---------- public ----------
    if (resource === 'auth' && (sub === 'link' || sub === 'code') && method === 'POST') {
      const r = await requestLink(env, (await body(request)).email, mailer, request.headers.get('cf-connecting-ip') || '');
      if (r.status === 'no-access') return json({ error: 'This email doesn\'t have access yet. You can request it below.', noAccess: true }, 403);
      if (r.status === 'wait') return json({ error: `Please wait ${r.seconds}s before asking for another link.` }, 429);
      if (r.status === 'mail-failed') {
        // The SMTP reply can name the sending account; keep it in the logs, not the response.
        console.error('sign-in link email failed:', r.error);
        return json({ error: 'Couldn\'t send the sign-in link right now — try again in a few minutes.' }, 502);
      }
      return json({ sent: true });
    }
    if (resource === 'auth' && sub === 'verify' && method === 'POST') {
      const b = await body(request);
      let session;
      try { session = await verifyLink(env, b.token); } catch (err) { throw new HttpError(401, err.message); }
      return json({ email: session.email, admin: isAdmin(env, session.email) }, 200, { 'set-cookie': sessionCookie(session.token) });
    }
    if (resource === 'access' && sub === 'request' && method === 'POST') {
      const b = await body(request);
      return json(await requestAccess(env, b.email, b.note, mailer));
    }
    const user = await sessionUser(env, request);
    if (resource === 'me' && method === 'GET') return json({ email: user, admin: isAdmin(env, user) });
    if (resource === 'auth' && sub === 'logout' && method === 'POST') {
      await endSession(env, request);
      return json({ signedOut: true }, 200, { 'set-cookie': sessionCookie('', 0) });
    }

    // ---------- signed in ----------
    if (!user) return json({ error: 'Please sign in.', signedOut: true }, 401);

    if (resource === 'portfolios' && method === 'GET' && !sub) {
      return json({ portfolios: (await readJson(env.MF_KV, 'portfolios', [])).filter((p) => p.owner === user) });
    }
    if (resource === 'portfolios' && method === 'POST' && !sub) {
      const p = validatePortfolio(await body(request));
      const list = await readJson(env.MF_KV, 'portfolios', []);
      const i = p.id ? list.findIndex((x) => x.id === p.id && x.owner === user) : -1;
      if (p.id && i < 0) return json({ error: 'That portfolio no longer exists.' }, 404);
      p.owner = user;
      if (i < 0) {
        if (list.filter((x) => x.owner === user).length >= LIMITS.portfoliosPerUser) return json({ error: `At most ${LIMITS.portfoliosPerUser} portfolios per person.` }, 400);
        if (list.length >= LIMITS.portfolios) return json({ error: 'The site has reached its portfolio limit.' }, 400);
        p.id = crypto.randomUUID();
        list.push(p);
      } else list[i] = p;
      // One NAV fetch per distinct scheme per run; Workers cap subrequests.
      const schemes = new Set(list.flatMap((x) => x.funds.map((f) => f.schemeCode)));
      if (schemes.size > LIMITS.distinctSchemes) return json({ error: `The site can track up to ${LIMITS.distinctSchemes} distinct schemes across everyone's portfolios (this would make ${schemes.size}).` }, 400);
      await env.MF_KV.put('portfolios', JSON.stringify(list));
      // Funds already past a step are emailed right away rather than at the next
      // daily check; steps already emailed aren't repeated.
      await background(runChecks(env, { owner: user, mailer, fetchImpl, trigger: 'saved' }).catch(() => {}));
      return json({ portfolio: p });
    }
    if (resource === 'portfolios' && method === 'DELETE' && sub) {
      const list = await readJson(env.MF_KV, 'portfolios', []);
      const next = list.filter((x) => !(x.id === sub && x.owner === user));
      if (next.length === list.length) return json({ error: 'No such portfolio.' }, 404);
      await env.MF_KV.put('portfolios', JSON.stringify(next));
      const state = await readJson(env.MF_KV, 'state', {});
      if (state[sub]) { delete state[sub]; await env.MF_KV.put('state', JSON.stringify(state)); }
      return json({ deleted: sub });
    }
    if (resource === 'status' && method === 'GET') {
      const { results } = await runChecks(env, { dryRun: true, owner: user, fetchImpl, trigger: 'status' });
      // lastRun covers everyone's portfolios (its errors name owners and recipients), so
      // other users only see when the scheduled check ran.
      const lastRun = await readJson(env.MF_KV, 'lastRun', null);
      return json({ results, lastRun: lastRun && !isAdmin(env, user) ? { at: lastRun.at, trigger: lastRun.trigger } : lastRun });
    }
    if (resource === 'run' && method === 'POST') {
      return json(await runChecks(env, { owner: user, mailer, fetchImpl, trigger: 'manual' }));
    }
    if (resource === 'nav' && method === 'GET' && sub && /^\d{3,7}$/.test(sub)) {
      // Cloudflare's edge cache (not KV: no write limits); absent in tests.
      const cache = typeof caches !== 'undefined' ? caches.default : null;
      const cacheKey = new Request(`https://nav-cache.internal/v2/${sub}`);
      const hit = cache && await cache.match(cacheKey);
      if (hit) return new Response(hit.body, { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
      let body;
      try { body = await fetchSchemeHistory(sub, fetchImpl); } catch (err) { return json({ error: `NAV source: ${err.message}` }, 502); }
      const slim = JSON.stringify({ meta: { scheme_name: body.meta && body.meta.scheme_name, scheme_category: body.meta && body.meta.scheme_category, fund_house: body.meta && body.meta.fund_house }, data: body.data.map((p) => ({ date: p.date, nav: p.nav })) });
      if (cache) {
        const put = cache.put(cacheKey, new Response(slim, { headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${NAV_CACHE_S}` } }));
        if (waitUntil) waitUntil(put); else await put;
      }
      return new Response(slim, { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
    }
    if (resource === 'amc' && method === 'GET') {
      const q = new URL(request.url).searchParams;
      const noStore = (res) => new Response(res.body, { status: res.status, headers: { 'content-type': res.headers.get('content-type'), 'cache-control': 'no-store' } });
      if (sub === 'latest') {
        const amc = adapterFor(q.get('house'));
        if (!amc) return json({ unsupported: unsupportedReason(q.get('house')) });
        const res = await edgeCached(`amc-latest/${amc.id}`, AMC_LIST_CACHE_S, waitUntil, async () => {
          try {
            const files = await amc.latest(fetchImpl);
            return json({ amc: amc.id, name: amc.name, files }, files.length ? 200 : 502);
          } catch (err) { return json({ error: `${amc.name}: ${err.message}` }, 502); }
        });
        return noStore(res);
      }
      if (sub === 'file') {
        const amc = AMCS.find((a) => a.id === q.get('amc'));
        if (!amc) return json({ error: 'Unknown fund house.' }, 400);
        const url = q.get('url') || '';
        const res = await edgeCached(`amc-file/${amc.id}/${encodeURIComponent(url)}`, AMC_FILE_CACHE_S, waitUntil, async () => {
          try { return new Response(await downloadFile(amc, url, fetchImpl), { headers: { 'content-type': 'application/octet-stream' } }); }
          catch (err) { return json({ error: err.message }, err.status || 502); }
        });
        return noStore(res);
      }
    }
    if (resource === 'amfi' && sub === 'isin' && method === 'GET') {
      const isins = [...new Set((new URL(request.url).searchParams.get('isins') || '').toUpperCase().split(',').filter((x) => /^INF[0-9A-Z]{8}\d$/.test(x)))].slice(0, 200);
      const res = await edgeCached('amfi-navall', 12 * 3600, waitUntil, async () => {
        try {
          const r = await fetchImpl('https://portal.amfiindia.com/spages/NAVAll.txt', { signal: AbortSignal.timeout(30000) });
          return r.ok ? new Response(await r.text(), { headers: { 'content-type': 'text/plain' } }) : json({ error: `AMFI answered HTTP ${r.status}` }, 502);
        } catch (err) { return json({ error: `AMFI: ${err.message}` }, 502); }
      });
      if (!res.ok) return json({ error: (await res.json()).error }, 502);
      const map = parseNavAll(await res.text());
      return json(Object.fromEntries(isins.filter((i) => map.has(i)).map((i) => [i, map.get(i)])));
    }
    if (resource === 'amfi' && sub === 'match' && method === 'POST') {
      const b = await body(request);
      const rows = (Array.isArray(b.rows) ? b.rows : []).slice(0, 150).map((r) => ({
        name: String(r && r.name || '').slice(0, 200), nav: Number(r.nav) > 0 ? Number(r.nav) : null,
        navDate: /^\d{4}-\d{2}-\d{2}$/.test(String(r.navDate || '')) ? r.navDate : null, units: Number(r.units) || null, value: Number(r.value) || null,
      }));
      const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      const amfiText = async (key, url) => {
        const res = await edgeCached(key, 12 * 3600, waitUntil, async () => {
          try {
            const r = await fetchImpl(url, { signal: AbortSignal.timeout(45000) });
            return r.ok ? new Response(await r.text(), { headers: { 'content-type': 'text/plain' } }) : json({ error: `AMFI answered HTTP ${r.status}` }, 502);
          } catch (err) { return json({ error: `AMFI: ${err.message}` }, 502); }
        });
        if (!res.ok) throw new Error((await res.json()).error);
        return res.text();
      };
      let navOnCalls = 0;
      const matches = await matchStatementRows(rows, {
        navAll: () => amfiText('amfi-navall', 'https://portal.amfiindia.com/spages/NAVAll.txt'),
        history: (d) => { const [y, m, day] = d.split('-'); return amfiText(`amfi-nav/${d}`, `https://portal.amfiindia.com/DownloadNAVHistoryReport_Po.aspx?frmdt=${day}-${MON[Number(m) - 1]}-${y}`); },
        // One scheme's NAV on a date, from its mfapi history (capped: a few per statement).
        navOn: async (code, d) => {
          if (++navOnCalls > 40) return null;
          const h = await fetchSchemeHistory(code, fetchImpl, { attempts: 2 });
          const [y, m, day] = d.split('-');
          const p = h.data.find((x) => x.date === `${day}-${m}-${y}`);
          return p ? Number(p.nav) : null;
        },
      });
      return json({ matches });
    }
    // Per-user documents for the dashboard and the scorecard.
    for (const [name, validate, empty] of [['dashboard', validateDashboard, { positions: [], exitMarks: {}, asOf: null, source: '', portfolioXirr: null }], ['scorecard', validateScorecard, null]]) {
      if (resource !== name || sub) continue;
      const key = `${name}:${user}`;
      if (method === 'GET') return json(await readJson(env.MF_KV, key, empty || validate({})));
      if (method === 'POST') {
        const doc = validate(await body(request));
        await env.MF_KV.put(key, JSON.stringify(doc));
        return json(doc);
      }
    }
    // ---------- analyzer (per user: settings, and one key per uploaded fund) ----------
    if (resource === 'analyzer' || resource === 'holdings') {
      const settingsKey = `analyzer:${user}`;
      const settings = await readJson(env.MF_KV, settingsKey, { candidates: [], weights: {}, terOverrides: {}, portfolioId: null, holdings: {} });
      settings.holdings = settings.holdings || {};
      if (resource === 'analyzer' && method === 'GET' && !sub) return json(settings);
      if (resource === 'analyzer' && method === 'POST' && !sub) {
        const next = { ...validateAnalyzerSettings(await body(request)), holdings: settings.holdings };
        await env.MF_KV.put(settingsKey, JSON.stringify(next));
        return json(next);
      }
      if (resource === 'holdings' && method === 'GET' && !sub) {
        const codes = [...new Set((new URL(request.url).searchParams.get('codes') || '').split(',').filter((c) => /^\d{3,7}$/.test(c)))].slice(0, 60);
        const out = {};
        await Promise.all(codes.filter((c) => settings.holdings[c]).map(async (c) => { out[c] = await readJson(env.MF_KV, `holdings:${user}:${c}`, null); }));
        return json(out);
      }
      if (resource === 'holdings' && sub && /^\d{3,7}$/.test(sub)) {
        const key = `holdings:${user}:${sub}`;
        if (method === 'POST') {
          const h = validateHoldings(await body(request));
          if (!settings.holdings[sub] && Object.keys(settings.holdings).length >= HOLDINGS_LIMITS.perUser) {
            return json({ error: `At most ${HOLDINGS_LIMITS.perUser} funds' holdings can be saved.` }, 400);
          }
          const doc = { ...h, uploadedAt: new Date().toISOString() };
          await env.MF_KV.put(key, JSON.stringify(doc));
          settings.holdings[sub] = { month: h.month, count: h.holdings.length, equityPct: +h.holdings.reduce((a, x) => a + x.pct, 0).toFixed(2), uploadedAt: doc.uploadedAt };
          await env.MF_KV.put(settingsKey, JSON.stringify(settings));
          return json({ saved: sub, index: settings.holdings[sub] });
        }
        if (method === 'DELETE') {
          if (!settings.holdings[sub]) return json({ error: 'No holdings saved for that fund.' }, 404);
          await env.MF_KV.delete(key);
          delete settings.holdings[sub];
          await env.MF_KV.put(settingsKey, JSON.stringify(settings));
          return json({ deleted: sub });
        }
      }
      return json({ error: 'Not found.' }, 404);
    }
    if (resource === 'test-email' && method === 'POST' && sub) {
      const p = (await readJson(env.MF_KV, 'portfolios', [])).find((x) => x.id === sub && x.owner === user);
      if (!p) return json({ error: 'No such portfolio.' }, 404);
      const key = `testEmail:${p.id}`;
      if (await env.MF_KV.get(key)) return json({ error: 'A test email was sent in the last 10 minutes — check your inbox (and spam).' }, 429);
      const text = `This is a test from MF Alerts for "${p.name}". Real alerts arrive when a fund falls ${p.thresholdPct}% below its 52-week high, and again at each further ${p.thresholdPct}% step${p.reboundAlerts ? `; after a fall alert, also as it climbs each ${p.thresholdPct}% off its low` : ''}.`;
      const r = await mailer({ to: [user], subject: `Test: MF Alerts for "${p.name}"`, text, html: `<p>${text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)}</p>` })
        .catch((err) => { console.error('test email failed:', err.message); return { error: 'Couldn\'t send the test email right now — try again in a few minutes.' }; });
      if (r.skipped || r.error) return json({ error: r.skipped || r.error }, r.skipped ? 503 : 502);
      await env.MF_KV.put(key, '1', { expirationTtl: TEST_EMAIL_COOLDOWN_S });
      return json({ ...r, to: [user] });
    }

    // ---------- master ----------
    if (resource === 'access') {
      if (!isAdmin(env, user)) return json({ error: 'Only the master account can manage access.' }, 403);
      if (method === 'GET' && !sub) {
        const a = await getAccess(env.MF_KV);
        return json({
          users: Object.entries(a.users).map(([email, u]) => ({ email, ...u })).sort((x, y) => x.email.localeCompare(y.email)),
          requests: Object.entries(a.requests).map(([email, r]) => ({ email, ...r })).sort((x, y) => x.at.localeCompare(y.at)),
        });
      }
      const b = method === 'POST' ? await body(request) : {};
      if (method === 'POST' && sub === 'grant') return json(await grantAccess(env, b.email, user, mailer));
      if (method === 'POST' && sub === 'revoke') return json(await revokeAccess(env, b.email));
      if (method === 'POST' && sub === 'dismiss') { await dismissRequest(env, b.email); return json({ dismissed: true }); }
    }
    return json({ error: 'Not found.' }, 404);
  } catch (err) {
    // Validation errors are plain Errors with messages written for the user; anything
    // else (TypeError, a KV failure…) is a bug or an outage, so log it and stay generic.
    if (err instanceof HttpError || err.constructor === Error) return json({ error: err.message }, err.status || 400);
    console.error('mf api error:', err);
    return json({ error: 'Something went wrong on our side — try again.' }, 500);
  }
}
