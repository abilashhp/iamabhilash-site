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
