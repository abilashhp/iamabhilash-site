// SIP portfolio dashboard: reading a CAS (Consolidated Account Statement from
// CAMS / KFintech) or a CSV into fund positions, XIRR, and the exit-flag rules.
//
// The CAS PDF is opened in the browser (pdf.js, with the user's password) and
// turned into text lines; parseCasLines() works on those lines, following the
// published CAMS/KFintech layouts (patterns modelled on the MIT-licensed
// casparser project). Only fund-level figures leave this module — never the
// investor's name, PAN, address or email that a CAS also contains.

const NUM = String.raw`\(?-?[\d,]+(?:\.\d+)?\)?`;
const DATE = String.raw`\d{1,2}-[A-Za-z]{3}-\d{4}`;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

export function parseCasDate(s) {
  const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(String(s || '').trim());
  if (!m) return null;
  const mo = MONTHS.indexOf(m[2].toLowerCase());
  return mo < 0 ? null : Date.UTC(+m[3], mo, +m[1]);
}
export function parseNum(s) {
  if (s === null || s === undefined) return null;
  const t = String(s).trim();
  if (!t) return null;
  const neg = /^\(.*\)$/.test(t) || t.startsWith('-');
  const n = Number(t.replace(/[(),\s-]/g, ''));
  return Number.isFinite(n) ? (neg ? -n : n) : null;
}
const iso = (t) => (t === null || t === undefined ? null : new Date(t).toISOString().slice(0, 10));

const FOLIO_RE = /Folio\s+No\s*[.:]?\s*:?\s*(\d[\d\s]*(?:\/\s*\d+)?)/i;
const ISIN_RE = /\b(INF[0-9A-Z]{8}\d)\b/;
const CLOSE_RE = /Closing\s+Unit\s+Balance\s*:?\s*([\d,]+\.\d+)/i;
const NAV_RE = new RegExp(String.raw`NAV\s+(?:as\s+)?on\s+(${DATE})\s*:\s*INR\s*([\d,]+\.\d+)`, 'i');
const VALUE_RE = new RegExp(String.raw`(?:Valuation|Market\s+Value)(?:\s+on\s+(${DATE}))?\s*:\s*INR\s*([\d,]+\.\d+)`, 'i');
const COST_RE = /Total\s+Cost\s+Value\s*:?\s*([\d,]+\.\d+)/i;
const PERIOD_RE = new RegExp(String.raw`(${DATE})\s+To\s+(${DATE})`, 'i');
const TXN_RE = new RegExp(String.raw`^(${DATE})\s+(.*)$`);
const TRAILING_NUMS = new RegExp(String.raw`((?:\s+${NUM})+)\s*$`);

// The scheme name from a scheme header ("B92Z-Aditya Birla … - Growth-Direct
// Plan (Non-Demat) - ISIN: INF209K01UN8(Advisor: DIRECT) Registrar : CAMS").
export function cleanSchemeName(text) {
  return String(text || '')
    .replace(/\(\s*Advisor\s*:[^)]*\)/gi, ' ')
    .replace(/[-\s]*ISIN\s*:?\s*INF[0-9A-Z]*/gi, ' ')
    .split(/Registrar\s*:|Nominee\s+\d|\bARN-?\d+|\bINA\d+|\b(?:CAMS|KFINTECH|KARVY)\b/i)[0]
    .replace(/^\s*[A-Z0-9]{1,10}\s*-\s*(?=[A-Za-z])/, '') // registrar's scheme code "B92Z-"
    .replace(/\(\s*(?:Non-?Demat|Demat)\s*\)/gi, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[\s-]+$/, '')
    .trim();
}

// CAS text lines -> { period, schemes: [{ folio, isin, name, open, units, nav,
// navDate, value, valueDate, cost, transactions: [{ date, description, amount,
// units, nav, balance }] }], warnings }.
export function parseCasLines(lines) {
  const schemes = [], warnings = [];
  let period = null, folio = null, cur = null, header = [];
  const finish = () => {
    if (cur && cur.units === null && cur.value === null && !cur.transactions.length) warnings.push(`No balance found for ${cur.name || cur.isin}.`);
    cur = null;
  };
  for (const raw of lines) {
    const line = String(raw || '').replace(/\s+/g, ' ').trim();
    if (!line) continue;
    if (!period) { const p = PERIOD_RE.exec(line); if (p) { period = { from: iso(parseCasDate(p[1])), to: iso(parseCasDate(p[2])) }; continue; } }
    if (PERIOD_RE.test(line) && /^\S+\s+To\s+\S+$/i.test(line.replace(PERIOD_RE, 'X To Y').trim())) continue; // page header
    const f = FOLIO_RE.exec(line);
    if (f) { finish(); folio = f[1].replace(/\s+/g, ''); header = []; continue; }
    const isin = ISIN_RE.exec(line);
    if (isin && /ISIN/i.test(line) && !TXN_RE.test(line)) {
      finish();
      // The name can wrap onto the ISIN line. It starts at the registrar's scheme
      // code ("PP001ZG-…"), which keeps the holder's name (printed after the
      // folio) out of it; without a code, only the ISIN line's own text is used.
      const parts = [...header.slice(-2), line.slice(0, line.search(/[-\s]*ISIN/i))];
      const codeAt = parts.map((x) => /^[A-Z0-9]{2,10}\s*-\s*[A-Za-z]/.test(x)).lastIndexOf(true);
      const nameText = (codeAt >= 0 ? parts.slice(codeAt) : parts.slice(-1)).join(' ');
      cur = { folio, isin: isin[1], name: cleanSchemeName(nameText), open: null, units: null, nav: null, navDate: null, value: null, valueDate: null, cost: null, transactions: [] };
      schemes.push(cur);
      header = [];
      continue;
    }
    if (cur) {
      const open = /Opening\s+Unit\s+Balance\s*:?\s*([\d,]+\.\d+)/i.exec(line);
      if (open) cur.open = parseNum(open[1]);
      const close = CLOSE_RE.exec(line), nav = NAV_RE.exec(line), val = VALUE_RE.exec(line), cost = COST_RE.exec(line);
      if (close) cur.units = parseNum(close[1]);
      if (nav) { cur.navDate = iso(parseCasDate(nav[1])); cur.nav = parseNum(nav[2]); }
      if (val) { cur.value = parseNum(val[2]); cur.valueDate = val[1] ? iso(parseCasDate(val[1])) : cur.navDate; }
      if (cost) cur.cost = parseNum(cost[1]);
      if (open || close || nav || val || cost) continue;
      const t = TXN_RE.exec(line);
      if (t) {
        const tail = TRAILING_NUMS.exec(t[2]);
        const nums = tail ? tail[1].trim().split(/\s+/).map(parseNum) : [];
        const description = (tail ? t[2].slice(0, tail.index) : t[2]).trim();
        // Full rows: amount, units, NAV, balance. Tax rows (stamp duty, STT): amount only.
        const [amount, units, navx, balance] = nums.length >= 4 ? nums.slice(-4) : [nums[0] ?? null, null, null, null];
        cur.transactions.push({ date: iso(parseCasDate(t[1])), description, amount, units, nav: navx, balance });
        continue;
      }
    }
    header.push(line);
    if (header.length > 4) header.shift();
  }
  finish();
  // Units × NAV should be the value; flag rows where the layout was misread.
  for (const s of schemes) {
    if (s.units !== null && s.nav !== null && s.value !== null && s.value > 0 && Math.abs(s.units * s.nav - s.value) / s.value > 0.02) {
      warnings.push(`${s.name}: units × NAV (${(s.units * s.nav).toFixed(2)}) doesn't match the value (${s.value}) — check this fund.`);
    }
  }
  return { period, schemes, warnings };
}

// Summary-CAS style rows: a line with an ISIN and numbers where some three of
// them satisfy units × NAV ≈ value. Used when the detailed layout finds nothing.
export function parseSummaryLines(lines) {
  const out = [];
  for (const raw of lines) {
    const line = String(raw || '').replace(/\s+/g, ' ').trim();
    const isin = ISIN_RE.exec(line);
    if (!isin) continue;
    const nums = (line.slice(isin.index + 12).match(/-?[\d,]+\.\d+/g) || []).map(parseNum).filter((n) => n > 0);
    let best = null;
    for (let i = 0; i < nums.length; i++) for (let j = 0; j < nums.length; j++) for (let k = 0; k < nums.length; k++) {
      if (i === j || j === k || i === k) continue;
      const err = Math.abs(nums[i] * nums[j] - nums[k]) / nums[k];
      if (err < 0.005 && (!best || err < best.err)) best = { err, units: nums[i], nav: nums[j], value: nums[k], rest: nums.filter((_, x) => x !== i && x !== j && x !== k) };
    }
    if (!best) continue;
    // Prefer the reading where units have 3-4 decimals and NAV is the smaller "price".
    const name = cleanSchemeName(line.slice(0, isin.index).replace(/^\S*\d{5,}\S*\s+/, ''));
    out.push({ folio: null, isin: isin[1], name, units: best.units, nav: best.nav, value: best.value, cost: best.rest.length ? best.rest[0] : null, transactions: [] });
  }
  return out;
}

// ---------- XIRR ----------
// cashflows: [{ t (ms), amount }] — outflows negative. Newton's method with a
// bisection fallback. Returns the annual rate, or null.
export function xirr(cashflows) {
  const cf = cashflows.filter((c) => Number.isFinite(c.amount) && c.amount !== 0);
  if (cf.length < 2 || !cf.some((c) => c.amount < 0) || !cf.some((c) => c.amount > 0)) return null;
  const t0 = Math.min(...cf.map((c) => c.t));
  const yrs = cf.map((c) => (c.t - t0) / (365 * 86400000));
  const f = (r) => cf.reduce((a, c, i) => a + c.amount / Math.pow(1 + r, yrs[i]), 0);
  const df = (r) => cf.reduce((a, c, i) => a - yrs[i] * c.amount / Math.pow(1 + r, yrs[i] + 1), 0);
  let r = 0.1;
  for (let i = 0; i < 50; i++) {
    const v = f(r), d = df(r);
    if (!Number.isFinite(v) || !Number.isFinite(d) || d === 0) break;
    const next = r - v / d;
    if (Math.abs(next - r) < 1e-9) return next > -0.9999 ? next : null;
    r = next;
    if (r <= -0.9999) break;
  }
  let lo = -0.9999, hi = 10;
  if (f(lo) * f(hi) > 0) return null;
  for (let i = 0; i < 200; i++) { const mid = (lo + hi) / 2; if (f(lo) * f(mid) <= 0) hi = mid; else lo = mid; }
  return (lo + hi) / 2;
}

// A scheme's money flows for XIRR: purchases out, redemptions in, value today.
// Only meaningful when the statement starts from a zero balance.
export function schemeCashflows(s) {
  if (s.open && s.open > 0.001) return null;
  const cf = [];
  for (const t of s.transactions) {
    if (t.amount === null || !t.date) continue;
    const when = Date.parse(t.date);
    if (t.units > 0) cf.push({ t: when, amount: -Math.abs(t.amount) });
    else if (t.units < 0) cf.push({ t: when, amount: Math.abs(t.amount) });
    else if (/stamp|stt|tds/i.test(t.description)) cf.push({ t: when, amount: -Math.abs(t.amount) });
  }
  if (s.value && (s.valueDate || s.navDate)) cf.push({ t: Date.parse(s.valueDate || s.navDate), amount: s.value });
  return cf;
}

// The current monthly SIP: the latest "Systematic"/"SIP" purchase, if it's
// within 45 days of the statement's end.
export function activeSip(s, endDate) {
  const sips = s.transactions.filter((t) => t.units > 0 && /systematic|\bsip\b/i.test(t.description) && t.amount > 0);
  if (!sips.length) return null;
  const last = sips[sips.length - 1];
  const end = Date.parse(endDate || last.date);
  return end - Date.parse(last.date) <= 45 * 86400000 ? last.amount : null;
}

// ---------- CSV ----------
// Header-detected: an identifier (scheme code, ISIN or name) plus units and/or
// value; cost and monthly SIP optional. Returns { rows, errors }.
export function parseHoldingsCsvRows(table) {
  const head = (table[0] || []).map((h) => String(h || '').trim().toLowerCase());
  const col = (re) => head.findIndex((h) => re.test(h));
  const c = {
    code: col(/scheme\s*code|amfi|^code$/), isin: col(/isin/), name: col(/scheme|fund|name/),
    units: col(/units|balance/), value: col(/current|market|value|valuation/), cost: col(/invested|cost|purchase/), sip: col(/sip|monthly/),
  };
  if (c.code < 0 && c.isin < 0 && c.name < 0) return { rows: [], errors: ['Need a column for the scheme code, ISIN or fund name.'] };
  if (c.units < 0 && c.value < 0) return { rows: [], errors: ['Need a units or a current value column.'] };
  const rows = [], errors = [];
  table.slice(1).forEach((r, i) => {
    const get = (k) => (c[k] >= 0 ? String(r[c[k]] ?? '').trim() : '');
    if (!r.some((x) => String(x ?? '').trim())) return;
    const row = {
      schemeCode: /^\d{3,7}$/.test(get('code')) ? get('code') : null,
      isin: /^IN[A-Z0-9]{10}$/i.test(get('isin')) ? get('isin').toUpperCase() : null,
      name: get('name'), units: parseNum(get('units')), value: parseNum(get('value')), cost: parseNum(get('cost')), sip: parseNum(get('sip')),
    };
    if (!row.schemeCode && !row.isin && !row.name) errors.push(`Row ${i + 2}: no scheme code, ISIN or name.`);
    else if (!(row.units > 0) && !(row.value > 0)) errors.push(`Row ${i + 2}: no units or value.`);
    else rows.push(row);
  });
  return { rows, errors };
}

// ---------- Exit flags ----------
// fund: { schemeCode, name, marked, stale, beatShare, medianVsBench, ter, index,
//         overlap: { with, pct } | null, weight }
export const EXIT_RULES = { lagBeatShare: 0.4, terEquity: 1.0, terIndex: 0.5, overlapPct: 60, tinyWeight: 0.02 };
export function exitFlags(fund, rules = EXIT_RULES) {
  const flags = [];
  if (fund.marked) flags.push({ kind: 'marked', severity: 'exit', text: 'You marked this fund to exit.' });
  if (fund.stale) flags.push({ kind: 'stale', severity: 'exit', text: 'NAV has stopped updating — the scheme may be merged or closed.' });
  if (fund.beatShare !== null && fund.beatShare !== undefined && fund.beatShare < rules.lagBeatShare && fund.medianVsBench < 0) {
    flags.push({ kind: 'lagging', severity: 'review', text: `Beat Nifty 50 in only ${Math.round(fund.beatShare * 100)}% of 3-year windows, median ${(fund.medianVsBench * 100).toFixed(1)} pts behind.` });
  }
  const terLimit = fund.index ? rules.terIndex : rules.terEquity;
  if (fund.ter !== null && fund.ter !== undefined && fund.ter > terLimit) flags.push({ kind: 'expensive', severity: 'review', text: `Expense ratio ${fund.ter.toFixed(2)}% is above ${terLimit}% for a direct ${fund.index ? 'index' : 'active'} fund.` });
  if (fund.overlap && fund.overlap.pct >= rules.overlapPct) flags.push({ kind: 'overlap', severity: 'review', text: `${Math.round(fund.overlap.pct)}% of its stocks overlap with ${fund.overlap.with}.` });
  if (fund.weight !== null && fund.weight !== undefined && fund.weight < rules.tinyWeight) flags.push({ kind: 'tiny', severity: 'info', text: `Only ${(fund.weight * 100).toFixed(1)}% of the portfolio — consider consolidating.` });
  return flags;
}

// ---------- Saved dashboard ----------
export const DASHBOARD_LIMITS = { positions: 100 };
export function validateDashboard(input) {
  if (!input || typeof input !== 'object') throw new Error('Expected a portfolio.');
  const list = Array.isArray(input.positions) ? input.positions : [];
  if (list.length > DASHBOARD_LIMITS.positions) throw new Error(`At most ${DASHBOARD_LIMITS.positions} funds.`);
  const num = (v, what, name) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0 || n > 1e12) throw new Error(`${what} for ${name} isn't a valid amount.`);
    return n;
  };
  const positions = list.map((p) => {
    const schemeCode = String(p && p.schemeCode || '').trim();
    if (!/^\d{3,7}$/.test(schemeCode)) throw new Error(`"${String(p && p.schemeName || schemeCode).slice(0, 60)}" needs an AMFI scheme code.`);
    const schemeName = String(p.schemeName || '').slice(0, 160);
    const out = { schemeCode, schemeName, units: num(p.units, 'Units', schemeName), value: num(p.value, 'Value', schemeName), cost: num(p.cost, 'Cost', schemeName), sip: num(p.sip, 'SIP', schemeName) };
    // Units the invested amount covers, when only part of a holding has one (e.g. demat lots).
    const cu = num(p.costUnits, 'Units with a known cost', schemeName);
    if (cu !== null && out.cost !== null) out.costUnits = cu;
    if (!(out.units > 0) && !(out.value > 0)) throw new Error(`${schemeName}: needs units or a value.`);
    if (p.xirr !== null && p.xirr !== undefined && p.xirr !== '') { const x = Number(p.xirr); if (Number.isFinite(x) && Math.abs(x) < 100) out.xirr = x; }
    return out;
  });
  const marks = {};
  for (const [k, v] of Object.entries(input.exitMarks && typeof input.exitMarks === 'object' ? input.exitMarks : {})) if (v === true && /^\d{3,7}$/.test(k)) marks[k] = true;
  return {
    positions,
    exitMarks: marks,
    asOf: /^\d{4}-\d{2}-\d{2}$/.test(String(input.asOf || '')) ? input.asOf : null,
    portfolioXirr: Number.isFinite(Number(input.portfolioXirr)) && input.portfolioXirr !== null && input.portfolioXirr !== '' && Math.abs(Number(input.portfolioXirr)) < 100 ? Number(input.portfolioXirr) : null,
    source: String(input.source || '').slice(0, 80),
  };
}

// ---------- ISIN -> AMFI scheme code ----------
// AMFI's NAVAll.txt: "Scheme Code;ISIN Div Payout/ ISIN Growth;ISIN Div
// Reinvestment;Scheme Name;Plan;Option;Net Asset Value;Date" plus section
// headings. Older files have no Plan/Option columns. -> Map isin -> { code, name }.
export function parseNavAll(text) {
  const map = new Map();
  const lines = String(text || '').split(/\r?\n/);
  const head = (lines[0] || '').split(';').map((h) => h.trim().toLowerCase());
  const planCol = head.indexOf('plan'), optCol = head.indexOf('option');
  for (const line of lines.slice(1)) {
    const f = line.split(';');
    if (f.length < 5 || !/^\d{3,7}$/.test(f[0].trim())) continue;
    const name = [f[3], planCol > 0 ? f[planCol] : '', optCol > 0 ? f[optCol] : ''].map((x) => (x || '').trim()).filter(Boolean).join(' - ');
    for (const isin of [f[1], f[2]]) {
      const i = (isin || '').trim().toUpperCase();
      if (/^INF[0-9A-Z]{8}\d$/.test(i)) map.set(i, { code: f[0].trim(), name });
    }
  }
  return map;
}

// ---------- MFCentral "Consolidated Account Summary" (CAMS + KFintech) ----------
// A table without ISINs: Folio No. / Client Id | Scheme Details | Invested
// Value | Balance Units | NAV Date | NAV | Market Value | Gain/Loss, in two
// sections — SoA (folio numbers) and Demat (client ids; invested shows 0.00,
// exchange-traded ETFs may show no NAV). Names and gain cells wrap onto extra
// lines, so it's read by position: every text item joins the row whose
// folio/client-id cell is nearest vertically.
// pages: [[{ str, x, y }]] in PDF coordinates (y grows upward).
const SOA_FOLIO = /^\d{5,}(?:\s*\/\s*\d+)?$/;
const DEMAT_ID = /^(?:IN\d{6}-\d{8}|\d{8}-\d{8})$/;
const AMOUNT = /^-?[\d,]+\.\d+$/;
const ROW_DATE = /^(?:\d{1,2}-[A-Za-z]{3}-\d{4}|\d{4}-\d{2}-\d{2})$/;
const HEADER_WORDS = /^(folio no\.?|client id|scheme details|invested value|\(inr\)|balance|units|nav date|nav|market value|gain\/loss|\(absolute\)|total|soa holdings|demat holdings)$/i;
export function isMfcSummary(text) {
  return /Consolidated Account Summary/i.test(text) && /Scheme Details/i.test(text) && /Market Value/i.test(text);
}
const isoDate = (s) => {
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const t = parseCasDate(s);
  return t === null ? null : iso(t);
};
export function parseMfcSummary(pages) {
  const all = pages.flat().map((i) => i.str).join(' ');
  const asOfM = /As\s+on\s+Date\s*:\s*(\d{1,2}-[A-Za-z]{3}-\d{4})/i.exec(all);
  const rows = [];
  for (const items of pages) {
    const clean = items.map((i) => ({ ...i, str: String(i.str || '').trim() })).filter((i) => i.str);
    let anchors = clean.filter((i) => SOA_FOLIO.test(i.str) || DEMAT_ID.test(i.str));
    if (!anchors.length) continue;
    // The folio column is the table's left edge: drop stray digit runs further right.
    const left = Math.min(...anchors.map((a) => a.x));
    anchors = anchors.filter((a) => a.x - left < 40).sort((a, b) => b.y - a.y);
    const gaps = anchors.slice(1).map((a, i) => anchors[i].y - a.y).filter((g) => g > 5).sort((a, b) => a - b);
    const reach = (gaps.length ? gaps[Math.floor(gaps.length / 2)] : 40) * 0.55;
    const cells = anchors.map(() => []);
    for (const it of clean) {
      if (anchors.includes(it) || HEADER_WORDS.test(it.str)) continue;
      let best = -1, dist = Infinity;
      anchors.forEach((a, k) => { const d = Math.abs(a.y - it.y); if (d < dist) { dist = d; best = k; } });
      if (best >= 0 && dist <= reach && it.x > anchors[best].x) cells[best].push(it);
    }
    anchors.forEach((a, k) => {
      const its = cells[k];
      const nums = its.filter((i) => AMOUNT.test(i.str)).sort((p, q) => p.x - q.x).map((i) => parseNum(i.str));
      const date = its.find((i) => ROW_DATE.test(i.str));
      const name = its.filter((i) => !AMOUNT.test(i.str) && !ROW_DATE.test(i.str) && !/^\(?[+-]?[\d.,]+%\)?$/.test(i.str))
        .sort((p, q) => (Math.abs(p.y - q.y) > 2 ? q.y - p.y : p.x - q.x)).map((i) => i.str).join(' ').replace(/\s+/g, ' ').trim();
      if (nums.length < 4 || !name) return;
      const [invested, units, nav, value] = nums;
      rows.push({
        section: DEMAT_ID.test(a.str) ? 'demat' : 'soa', name,
        invested: DEMAT_ID.test(a.str) && !invested ? null : invested,
        units, nav: nav > 0 ? nav : null, navDate: date ? isoDate(date.str) : null, value,
      });
    });
  }
  return { asOf: asOfM ? iso(parseCasDate(asOfM[1])) : null, rows };
}

// ---------- AMFI NAV tables and matching a row to a scheme ----------
// NAVAll.txt ("Scheme Code;ISIN…;ISIN…;Scheme Name;Plan;Option;NAV;Date") or the
// history report ("Scheme Code;NAV Name;Plan;Option;ISIN…;ISIN…;NAV;Date"),
// told apart by the header. -> [{ code, name, nav, date }]
export function parseAmfiNavTable(text) {
  const lines = String(text || '').split(/\r?\n/);
  const head = (lines[0] || '').split(';').map((h) => h.trim().toLowerCase());
  const at = (re) => head.findIndex((h) => re.test(h));
  const c = { code: at(/scheme code/), name: at(/scheme name|nav name/), plan: at(/^plan$/), option: at(/^option$/), nav: at(/net asset value/), date: at(/^date$/) };
  if (c.code < 0 || c.name < 0 || c.nav < 0) return [];
  const out = [];
  for (const line of lines.slice(1)) {
    const f = line.split(';');
    if (!/^\d{3,7}$/.test((f[c.code] || '').trim())) continue;
    const nav = Number(f[c.nav]);
    if (!(nav > 0)) continue;
    // The history report's names already carry plan and option; NAVAll's don't.
    let name = (f[c.name] || '').trim();
    const has = (x) => name.toLowerCase().replace(/[^a-z]/g, '').includes(x.toLowerCase().replace(/[^a-z]/g, ''));
    for (const extra of [c.plan >= 0 ? f[c.plan] : '', c.option >= 0 ? f[c.option] : '']) if (extra && extra.trim() && !has(extra.trim())) name += ` - ${extra.trim()}`;
    out.push({ code: f[c.code].trim(), name, nav, date: c.date >= 0 ? isoDate((f[c.date] || '').trim()) : null });
  }
  return out;
}

// Depository/broker abbreviations -> words, AMC boilerplate dropped, so
// "NIPPON INDIA MUTUAL FUND MULT CAP FD DIRECT GROWTH PL GROWTH" compares with
// "Nippon India Multi Cap Fund - Direct Plan Growth Plan - Growth Option".
const ABBREV = { fd: 'fund', mult: 'multi', dir: 'direct', dr: 'direct', drpl: 'direct plan', pl: 'plan', grwth: 'growth', grw: 'growth', gr: 'growth', op: 'option', opt: 'option', corp: 'corporate', bd: 'bond', commod: 'commodities', smallcap: 'small cap', midcap: 'mid cap', largecap: 'large cap', flexicap: 'flexi cap', multicap: 'multi cap', s: 's', p: 'p' };
const STOP = new Set(['mutual', 'fund', 'mf', 'the', 'plan', 'option', 'scheme', 'and', 'ltd', 'limited', 'private', 'asset', 'management', 'company', 'india']);
export function nameTokens(name) {
  return String(name || '').toLowerCase().replace(/\(.*?\)/g, ' ').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim().split(' ')
    .flatMap((w) => (ABBREV[w] || w).split(' ')).filter((w) => w && !STOP.has(w));
}
// Words every scheme name shares; left out when only the name can decide.
const GENERIC = new Set(['direct', 'regular', 'growth', 'idcw', 'cap', 'plan', 'option', 'dividend', 'bonus', 'payout', 'reinvestment', 'open', 'ended', 'index', 'etf']);
function tokenDice(a, b, distinctiveOnly = false) {
  const keep = (w) => !distinctiveOnly || !GENERIC.has(w);
  const A = new Set(nameTokens(a).filter(keep)), B = new Set(nameTokens(b).filter(keep));
  if (!A.size || !B.size) return 0;
  let n = 0;
  for (const w of A) if (B.has(w)) n++;
  return (2 * n) / (A.size + B.size);
}
// Variant preference within one fund: Growth over IDCW/Bonus/Dividend, Direct over Regular.
function variantBonus(rowName, cand) {
  const r = rowName.toLowerCase(), n = cand.toLowerCase();
  let b = 0;
  if (!/idcw|dividend|payout|bonus/.test(r) && /idcw|dividend|payout|bonus/.test(n)) b -= 0.5;
  if (/\b(dir|direct|dr|drpl)\b/.test(r) && /regular/.test(n)) b -= 0.5;
  if (!/\b(dir|direct|dr|drpl)\b|direct/.test(r) && /direct/.test(n) && /regular/.test(r)) b -= 0.5;
  return b;
}
// row: { name, nav, value, units }; table: that day's NAVs.
// By NAV: schemes whose NAV equals the row's (to its printed precision); the
// name only picks among them. Without a NAV (exchange-traded units): the best
// name match among schemes priced within 5% of value ÷ units, if clearly a match.
export function matchScheme(row, table) {
  if (row.nav) {
    const decimals = (String(row.nav).split('.')[1] || '').length;
    const tol = Math.max(0.00005, 0.5 * Math.pow(10, -Math.max(decimals, 2)));
    const cands = table.filter((t) => Math.abs(t.nav - row.nav) <= tol);
    if (cands.length) {
      const ranked = cands.map((t) => ({ t, s: tokenDice(row.name, t.name) + variantBonus(row.name, t.name) })).sort((a, b) => b.s - a.s);
      if (ranked[0].s > 0.2) return { code: ranked[0].t.code, name: ranked[0].t.name, method: 'nav', alternatives: ranked.slice(1, 4).map((x) => x.t.name) };
    }
    return null; // a NAV that matches nothing here: not one of these schemes, whatever the name says
  }
  const price = row.units > 0 && row.value > 0 ? row.value / row.units : null;
  const pool = price ? table.filter((t) => Math.abs(t.nav - price) / price <= 0.05) : table;
  const ranked = pool.map((t) => ({ t, s: tokenDice(row.name, t.name, true) + variantBonus(row.name, t.name) })).sort((a, b) => b.s - a.s);
  if (ranked.length && ranked[0].s >= 0.6 && (ranked.length < 2 || ranked[0].s - ranked[1].s >= 0.05)) {
    return { code: ranked[0].t.code, name: ranked[0].t.name, method: 'name', alternatives: ranked.slice(1, 4).map((x) => x.t.name) };
  }
  return null;
}

// Matching a whole statement. AMFI's NAVAll.txt is complete but only for the
// latest NAV date; the history report gives older dates but covers only about
// half the schemes. So: latest-date rows use NAVAll; older rows try the history
// report, then confirm the closest names in NAVAll against each candidate's own
// NAV on that date (navOn). Rows without a NAV match by name and price in NAVAll.
// load: { navAll(): text, history(isoDate): text, navOn(code, isoDate): number|null }
export async function matchStatementRows(rows, load) {
  const latestTable = parseAmfiNavTable(await load.navAll());
  const latest = latestTable.reduce((a, t) => (t.date && t.date > a ? t.date : a), '');
  const histories = new Map();
  const historyFor = async (d) => {
    if (!histories.has(d)) histories.set(d, load.history(d).then(parseAmfiNavTable).catch(() => []));
    return histories.get(d);
  };
  return Promise.all(rows.map(async (r) => {
    if (!r.nav || !r.navDate || r.navDate === latest) return matchScheme(r, latestTable);
    const viaHistory = matchScheme(r, await historyFor(r.navDate));
    if (viaHistory) return viaHistory;
    const decimals = (String(r.nav).split('.')[1] || '').length;
    const tol = Math.max(0.00005, 0.5 * Math.pow(10, -Math.max(decimals, 2)));
    const shortlist = latestTable.map((t) => ({ t, s: tokenDice(r.name, t.name) + variantBonus(r.name, t.name) }))
      .filter((x) => x.s >= 0.4).sort((a, b) => b.s - a.s).slice(0, 4);
    for (const { t } of shortlist) {
      const nav = await load.navOn(t.code, r.navDate).catch(() => null);
      if (nav !== null && Math.abs(nav - r.nav) <= tol) return { code: t.code, name: t.name, method: 'nav', alternatives: [] };
    }
    return null;
  }));
}
