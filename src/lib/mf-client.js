// Browser helpers shared by the MF tool pages (analyzer, dashboard, scorecard,
// STP): the signed-in API, NAV/TER/holdings loading, fund search, formatting,
// and fetching AMC portfolio files. Pure calculations live in mf-alerts/*.js.
import { navSeries, parseTerCsv, matchTer, splitFundName, detectHoldingsTable, extractHoldings, matchSheet, confidentMatch, nameScore } from '../../mf-alerts/analyzer.js';
import { fundCategory } from '../../mf-alerts/core.js';

export const $ = (id) => document.getElementById(id);
export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const pct = (r, d = 1) => (r === null || r === undefined || !Number.isFinite(r) ? '—' : `${(r * 100).toFixed(d)}%`);
export const inr = (n) => (n === null || n === undefined || !Number.isFinite(n) ? '—' : '₹' + Math.round(n).toLocaleString('en-IN'));
export const dmy = (t) => { const d = new Date(t); return `${String(d.getUTCDate()).padStart(2, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${d.getUTCFullYear()}`; };
export const shortName = (name) => splitFundName(name).main;
export const setMsg = (el, text, kind = '') => { el.textContent = text || ''; el.className = 'msg' + (kind ? ' ' + kind : ''); };
export const BENCH = { schemeCode: '120716', schemeName: 'UTI Nifty 50 Index Fund - Direct Plan - Growth', label: 'Nifty 50' };

export async function api(path, opts = {}) {
    const res = await fetch('/api/mf/' + path, { ...opts, headers: { 'content-type': 'application/json', ...(opts.headers || {}) } });
    let body = {};
    try { body = await res.json(); } catch { /* not JSON */ }
    if (!res.ok) throw Object.assign(new Error(body.error || `HTTP ${res.status}`), { status: res.status });
    return body;
}
// Shows the page's #app when signed in, else #gate. Returns the user or null.
export async function requireSignIn() {
    try {
        const me = await api('me');
        if (me.email) { $('app').hidden = false; return me; }
    } catch { /* fall through */ }
    $('gate').hidden = false;
    return null;
}

// ---------- NAVs (through our API: mfapi's history endpoint has no CORS) ----------
const navCache = new Map();
export function fetchNav(code) {
    code = String(code);
    if (!navCache.has(code)) navCache.set(code, (async () => {
        let last;
        for (let i = 0; i < 3; i++) {
            try {
                const res = await fetch('/api/mf/nav/' + encodeURIComponent(code), { signal: AbortSignal.timeout(45000) });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                const body = await res.json();
                return { series: navSeries(body.data), category: fundCategory(body.meta && body.meta.scheme_category), name: body.meta && body.meta.scheme_name, house: body.meta && body.meta.fund_house };
            } catch (err) { last = err; await new Promise((r) => setTimeout(r, 800 * (i + 1))); }
        }
        return { series: [], error: last ? last.message : 'failed' };
    })());
    return navCache.get(code);
}
export async function fetchNavs(codes, onProgress = () => {}) {
    const todo = [...new Set(codes.map(String))];
    const out = new Map();
    let done = 0;
    const next = async () => { while (todo.length) { const c = todo.shift(); out.set(c, await fetchNav(c)); onProgress(++done, done + todo.length); } };
    await Promise.all(Array.from({ length: 5 }, next));
    return out;
}
// Latest NAV older than 30 days behind the newest one seen: merged or closed.
export function staleCodes(navs) {
    const newest = Math.max(0, ...[...navs.values()].map((x) => (x.series.length ? x.series[x.series.length - 1].t : 0)));
    return new Set([...navs.entries()].filter(([, x]) => !x.series.length || newest - x.series[x.series.length - 1].t > 30 * 86400000).map(([c]) => c));
}

// ---------- TER (AMFI, mirrored daily) ----------
let terPromise = null;
export function loadTer() {
    terPromise ||= fetch('https://raw.githubusercontent.com/captn3m0/india-mutual-fund-ter-tracker/main/data.csv', { signal: AbortSignal.timeout(20000) })
        .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.text(); })
        .then(parseTerCsv)
        .catch((err) => { terPromise = null; throw err; });
    return terPromise;
}
export function terOf(rows, schemeName) {
    const m = rows && matchTer(schemeName, rows);
    return m && m.row.direct !== null ? m.row.direct : null;
}

// ---------- fund search (mfapi.in: slow sometimes, so progress + 10s timeout) ----------
export function attachFundSearch(input, list, onPick) {
    let timer = null, seq = 0;
    const show = (html) => { list.innerHTML = html; list.hidden = false; };
    async function search(q) {
        if (/^\d{3,7}$/.test(q)) {
            const body = await (await fetch('https://api.mfapi.in/mf/' + q + '/latest', { signal: AbortSignal.timeout(10000) })).json();
            return body && body.meta && body.meta.scheme_name ? [{ schemeCode: body.meta.scheme_code, schemeName: body.meta.scheme_name }] : [];
        }
        return (await (await fetch('https://api.mfapi.in/mf/search?q=' + encodeURIComponent(q), { signal: AbortSignal.timeout(10000) })).json()).slice(0, 25);
    }
    input.addEventListener('input', () => {
        clearTimeout(timer);
        const q = input.value.trim();
        if (q.length < 3) { list.hidden = true; return; }
        timer = setTimeout(async () => {
            const s = ++seq;
            show('<li class="small">Searching…</li>');
            try {
                const res = await search(q);
                if (s !== seq) return;
                show(res.map((x) => `<li data-code="${esc(x.schemeCode)}" data-name="${esc(x.schemeName)}">${esc(x.schemeName)} <span class="small">${esc(x.schemeCode)}</span></li>`).join('')
                    || '<li class="small">No matches — try fewer words or the AMFI scheme code.</li>');
            } catch (err) {
                if (s === seq) show(`<li class="small">${esc(err.name === 'TimeoutError' ? 'mfapi.in didn\'t answer in 10s — edit the text to try again.' : `Search failed (${err.message}).`)}</li>`);
            }
        }, 300);
    });
    list.addEventListener('click', (e) => {
        const li = e.target.closest('[data-code]');
        if (!li) return;
        list.hidden = true; input.value = '';
        onPick({ schemeCode: String(li.dataset.code), schemeName: li.dataset.name });
    });
}
// Best mfapi match for a fund name (Direct Growth preferred), for CSV rows without a code.
export async function resolveByName(name) {
    const res = await (await fetch('https://api.mfapi.in/mf/search?q=' + encodeURIComponent(splitFundName(name).main), { signal: AbortSignal.timeout(15000) })).json();
    const scored = res.map((x) => ({ ...x, sc: nameScore(x.schemeName, name) + (/direct/i.test(x.schemeName) && !/regular/i.test(name) ? 0.01 : 0) + (/growth/i.test(x.schemeName) && !/idcw|dividend/i.test(name) ? 0.01 : 0) }));
    scored.sort((a, b) => b.sc - a.sc);
    return scored[0] && scored[0].sc >= 0.9 ? { schemeCode: String(scored[0].schemeCode), schemeName: scored[0].schemeName } : null;
}

// ---------- holdings: workbooks and AMC fetch ----------
export async function workbookSheets(buf) {
    const XLSX = await import('xlsx');
    const wb = XLSX.read(buf, { type: 'array' });
    return wb.SheetNames.map((n) => ({ name: n, rows: XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, raw: true, defval: '' }) }));
}
export async function zipSheets(buf, member) {
    const { unzipSync } = await import('fflate');
    const files = unzipSync(new Uint8Array(buf), { filter: (f) => /\.xlsx?$/i.test(f.name) && (!member || f.name.toLowerCase().includes(member)) });
    const out = [];
    for (const [file, bytes] of Object.entries(files)) for (const sh of await workbookSheets(bytes)) out.push({ ...sh, file });
    return out;
}
async function amcFile(amc, url) {
    const res = await fetch(`/api/mf/amc/file?amc=${encodeURIComponent(amc)}&url=${encodeURIComponent(url)}`, { signal: AbortSignal.timeout(120000) });
    if (!res.ok) { let m = `HTTP ${res.status}`; try { m = (await res.json()).error || m; } catch { /* binary */ } throw new Error(m); }
    return res.arrayBuffer();
}
const fileName = (url) => decodeURIComponent(url.split('/').pop().split('?')[0]);

// Fills holdings from AMC websites for `funds` ([{ schemeCode, schemeName, house }]).
// index: the user's saved holdings index { code: { month } } (updated in place).
// Returns { results: Map code -> { state, note }, reviews: Map code -> prepared, saved: Map code -> doc }.
// state: saved | current | review | manual | error.
export async function fetchAmcHoldings(funds, index, onStatus = () => {}) {
    const results = new Map(), reviews = new Map(), saved = new Map();
    const groups = new Map();
    for (const f of funds) { const h = f.house || ''; if (!groups.has(h)) groups.set(h, []); groups.get(h).push(f); }
    const save = async (f, sheets, m, month, source) => {
        const code = String(f.schemeCode), sheet = sheets[m.index];
        const table = sheet && detectHoldingsTable(sheet.rows);
        const x = table ? extractHoldings(sheet.rows, table) : { holdings: [], equityPct: 0 };
        if (!table || !confidentMatch(m, x)) {
            reviews.set(code, { sheets, source, sheet: Math.max(0, m.index), month });
            results.set(code, { state: 'review', note: `${source}: not sure which sheet is this fund${sheet ? ` (best guess: ${sheet.name})` : ''}` });
            return;
        }
        const doc = { month, source: `${source} · ${sheet.name}`, holdings: x.holdings };
        const r = await api('holdings/' + code, { method: 'POST', body: JSON.stringify(doc) });
        index[code] = r.index; saved.set(code, doc);
        results.set(code, { state: 'saved', note: `${month} · ${x.holdings.length} stocks · sheet ${sheet.name}` });
    };
    let n = 0;
    for (const [house, list] of groups) {
        onStatus(`Fetching from AMC websites… ${house || 'unknown fund house'} (${++n} of ${groups.size})`);
        try {
            if (!house) throw new Error('fund house unknown (NAV data not loaded)');
            const info = await api('amc/latest?house=' + encodeURIComponent(house));
            if (info.unsupported) { list.forEach((f) => results.set(String(f.schemeCode), { state: 'manual', note: info.unsupported })); continue; }
            const month = info.files[0].month;
            const todo = list.filter((f) => {
                const have = index[String(f.schemeCode)];
                if (have && have.month >= month) { results.set(String(f.schemeCode), { state: 'current', note: `already have ${have.month}, the latest ${info.name} has published` }); return false; }
                return true;
            });
            if (!todo.length) continue;
            if (info.files[0].kind === 'scheme') {
                for (const f of todo) {
                    const best = info.files.map((file) => ({ file, sc: nameScore(file.title, f.schemeName) })).sort((a, b) => b.sc - a.sc)[0];
                    if (!best || best.sc < 0.9) { results.set(String(f.schemeCode), { state: 'manual', note: `no ${month} file found for this scheme on ${info.name}'s site` }); continue; }
                    const sheets = await workbookSheets(await amcFile(info.amc, best.file.url));
                    const withTable = sheets.map((sh, i) => (detectHoldingsTable(sh.rows) ? i : -1)).filter((i) => i >= 0);
                    // Picked by its exact title: a file with one holdings sheet is this fund.
                    await save(f, sheets, withTable.length === 1 ? { index: withTable[0], score: best.sc, margin: 1 } : matchSheet(sheets, f.schemeName), month, fileName(best.file.url));
                }
            } else {
                const file = info.files[0];
                const buf = await amcFile(info.amc, file.url);
                const sheets = file.kind === 'zip' ? await zipSheets(buf, file.member) : await workbookSheets(buf);
                for (const f of todo) await save(f, sheets, matchSheet(sheets, f.schemeName), month, fileName(file.url));
            }
        } catch (err) {
            list.filter((f) => !results.has(String(f.schemeCode))).forEach((f) => results.set(String(f.schemeCode), { state: 'error', note: `couldn't fetch: ${err.message}` }));
        }
    }
    return { results, reviews, saved };
}
