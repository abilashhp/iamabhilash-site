// MF Overlap & Rolling-Return Analyzer — the calculations, shared by the page
// (src/pages/tools/mf-analyzer.astro, bundled by Astro) and the API's
// validation (mf-alerts/api.js). DOM-free so it's tested in Node.
//
// Data:
//   NAVs     mfapi.in (AMFI), newest first, dd-mm-yyyy dates.
//   TER      AMFI's scheme-wise TER, as mirrored daily (CSV) by
//            github.com/captn3m0/india-mutual-fund-ter-tracker. Rows are keyed by
//            fund name (no plan suffix), so they're matched to schemes by name.
//   Holdings the AMC's monthly portfolio disclosure (Excel/CSV) the user uploads.

import { parseNavDate } from './core.js';

const DAY_MS = 86400000;

// ---------- NAV series & rolling returns ----------

// mfapi `data` (newest first) -> [{ t, nav }] oldest first, bad points dropped,
// one point per date.
export function navSeries(data) {
  const byT = new Map();
  for (const p of data || []) {
    const t = parseNavDate(p && p.date), nav = Number(p && p.nav);
    if (Number.isFinite(t) && Number.isFinite(nav) && nav > 0) byT.set(t, nav);
  }
  return [...byT.entries()].sort((a, b) => a[0] - b[0]).map(([t, nav]) => ({ t, nav }));
}

// Rolling CAGR, the way AMFI-data calculators (Value Research, Morningstar,
// advisorkhoj…) compute it: one window ending on each NAV date, starting on the
// same calendar date `years` earlier (29 Feb -> 28 Feb), priced at the last NAV
// on or before that date (markets shut on weekends and holidays), and annualised
// over exactly `years` years. A start more than maxGapDays after the last NAV
// before it (a pause in the data) gives no window. Returns [{ t, r }], r as a
// fraction (0.12 = 12%).
// (Stepping back 365.25 days instead lands 6 hours before the anniversary, so it
// took the previous trading day's NAV: harmless on calm days, but up to ~25
// points off on 1-year windows around a crash.)
export function rollingReturns(series, years, { maxGapDays = 7 } = {}) {
  const out = [];
  let j = 0;
  for (let i = 0; i < series.length; i++) {
    const end = new Date(series[i].t);
    const y = end.getUTCFullYear() - years, mo = end.getUTCMonth();
    const start = Math.min(Date.UTC(y, mo, end.getUTCDate()), Date.UTC(y, mo + 1, 0)); // clamp 29 Feb
    if (start < series[0].t) continue;
    while (j + 1 < series.length && series[j + 1].t <= start) j++;
    const base = series[j];
    if (start - base.t > maxGapDays * DAY_MS) continue;
    out.push({ t: series[i].t, r: Math.pow(series[i].nav / base.nav, 1 / years) - 1 });
  }
  return out;
}

const quantile = (sorted, q) => {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q, lo = Math.floor(pos), hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
};

// Summary of a rolling series, optionally limited to [from, to] and compared
// date-by-date with a benchmark rolling series.
export function rollingStats(rolling, { from = -Infinity, to = Infinity, benchmark = null } = {}) {
  const pts = rolling.filter((p) => p.t >= from && p.t <= to);
  if (!pts.length) return null;
  const rs = pts.map((p) => p.r).sort((a, b) => a - b);
  const bench = benchmark ? new Map(benchmark.map((p) => [p.t, p.r])) : null;
  let compared = 0, beat = 0;
  if (bench) for (const p of pts) if (bench.has(p.t)) { compared++; if (p.r > bench.get(p.t)) beat++; }
  return {
    n: pts.length,
    from: pts[0].t, to: pts[pts.length - 1].t,
    min: rs[0], median: quantile(rs, 0.5), max: rs[rs.length - 1],
    mean: rs.reduce((a, b) => a + b, 0) / rs.length,
    positive: pts.filter((p) => p.r > 0).length / pts.length,
    beat: compared ? beat / compared : null, compared,
    latest: pts[pts.length - 1].r,
  };
}

// A constant-weight blend of several funds' rolling returns: the weighted mean
// on dates where every fund has a value. weights: same order as `list`.
export function blendRolling(list, weights) {
  if (!list.length) return [];
  const total = weights.reduce((a, b) => a + b, 0);
  if (!(total > 0)) return [];
  const maps = list.map((s) => new Map(s.map((p) => [p.t, p.r])));
  const out = [];
  for (const p of list[0]) {
    let r = 0, ok = true;
    for (let k = 0; k < maps.length; k++) {
      const v = maps[k].get(p.t);
      if (v === undefined) { ok = false; break; }
      r += v * weights[k] / total;
    }
    if (ok) out.push({ t: p.t, r });
  }
  return out;
}

// ---------- Expense ratio ----------

// Minimal RFC-4180 CSV reader (quoted fields, doubled quotes, CRLF).
export function parseCsv(text) {
  const rows = [];
  let row = [], field = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; }
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((x) => x !== ''));
}

// The TER tracker's CSV -> [{ code, name, direct, regular }] (percentages).
// Columns are found by header text, so a reordered file still reads.
export function parseTerCsv(text) {
  const [head, ...rows] = parseCsv(text);
  if (!head) return [];
  const col = (re) => head.findIndex((h) => re.test(h));
  const name = col(/^scheme name$/i), code = col(/scheme code/i);
  const direct = col(/^direct plan - total ter/i), regular = col(/^regular plan - total ter/i);
  if (name < 0 || direct < 0) throw new Error('TER file: expected "Scheme Name" and "Direct Plan - Total TER" columns');
  const num = (v) => (v === undefined || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null);
  return rows.map((r) => ({ code: code >= 0 ? r[code] : '', name: r[name], direct: num(r[direct]), regular: regular >= 0 ? num(r[regular]) : null }))
    .filter((r) => r.name);
}

// Fund name -> comparable words: no plan/option suffix, no "(erstwhile …)",
// no punctuation, lower case, and "fund"/"the"/"scheme" dropped.
const PLAN_WORDS = /\s*-?\s*\b(direct|regular)\b.*$|\s*-\s*\b(growth|idcw|dividend|bonus)\b.*$|\s+\bgrowth\s+direct\b.*$/i;
export function normFundName(name) {
  return String(name || '')
    .replace(/\(\s*(erstwhile|formerly)[^)]*\)/gi, ' ')
    .replace(PLAN_WORDS, ' ')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\b(small|mid|large|flexi|multi)\s+cap\b/g, '$1cap') // "Small Cap" = "Smallcap"
    .split(' ')
    .filter((w) => w && !['fund', 'the', 'scheme', 'plan', 'mf'].includes(w))
    .join(' ');
}

// Best TER row for a scheme name: the same normalised name, else the closest by
// shared words (Dice) — never across fund houses (the first word must agree).
// Returns { row, score } or null below `min`.
export function matchTer(schemeName, terRows, { min = 0.8 } = {}) {
  const key = normFundName(schemeName);
  if (!key) return null;
  const words = new Set(key.split(' '));
  let best = null;
  for (const row of terRows) {
    const k = row._norm ?? (row._norm = normFundName(row.name));
    if (k === key) return { row, score: 1 };
    const w = k.split(' ');
    if (w[0] !== key.split(' ')[0]) continue;
    const shared = w.filter((x) => words.has(x)).length;
    const score = (2 * shared) / (w.length + words.size);
    if (!best || score > best.score) best = { row, score };
  }
  return best && best.score >= min ? best : null;
}

// How alike two fund names are, 0–1 (shared words, Dice), after normFundName.
export function nameScore(a, b) {
  const x = normFundName(a), y = normFundName(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  const wa = x.split(' '), wb = new Set(y.split(' '));
  return (2 * wa.filter((w) => wb.has(w)).length) / (wa.length + wb.size);
}

// What a TER costs over time: the value of `amount` after `years` at a gross
// annual return, with and without the TER taken off each year.
export function expenseDrag({ ter, years = 10, amount = 1000000, grossReturn = 0.12 }) {
  const gross = amount * Math.pow(1 + grossReturn, years);
  const net = amount * Math.pow(1 + grossReturn - ter / 100, years);
  return { perLakhPerYear: ter * 1000, gross, net, drag: gross - net };
}

// ---------- Holdings (AMC monthly portfolio files) ----------

// Indian equity shares have ISINs INE + 4-char issuer + "01" (equity) + 2 + check;
// a foreign listing's ISIN starts with another country code. Debt, money-market,
// fund units (INF…) and government paper (IN0…, IN1…) are left out of overlap.
export function isEquityIsin(isin) {
  const s = String(isin || '').trim().toUpperCase();
  if (!/^[A-Z]{2}[A-Z0-9]{9}\d$/.test(s)) return false;
  if (!s.startsWith('IN')) return true;
  return /^INE[A-Z0-9]{4}01[A-Z0-9]{2}\d$/.test(s);
}

const HEADER_PATTERNS = {
  isin: /\bisin\b/i,
  pct: /%\s*(to|of)\s*(net\s*assets?|nav|aum|net asset value)|%\s*of\s*net|% to nav|percentage|weight|%\s*(to|of)\s*total/i,
  name: /name of (the )?(instrument|issuer|security)|company|instrument|security name|issuer|scrip|stock|name/i,
  industry: /industry|sector|rating\s*\/\s*industry|industry\s*\/\s*rating/i,
};

// Finds the header row and the four columns in a sheet (array of rows of cells).
// Returns { headerRow, cols: { name, isin, industry, pct } } with -1 for a
// column it couldn't find, or null when there's no ISIN header at all.
export function detectHoldingsTable(rows) {
  for (let r = 0; r < Math.min(rows.length, 60); r++) {
    const cells = (rows[r] || []).map((c) => String(c ?? '').replace(/\s+/g, ' ').trim());
    const isin = cells.findIndex((c) => HEADER_PATTERNS.isin.test(c));
    if (isin < 0) continue;
    const pct = cells.findIndex((c) => HEADER_PATTERNS.pct.test(c));
    const industry = cells.findIndex((c, i) => i !== isin && HEADER_PATTERNS.industry.test(c));
    const name = cells.findIndex((c, i) => i !== isin && i !== pct && i !== industry && HEADER_PATTERNS.name.test(c));
    return { headerRow: r, cols: { name, isin, industry, pct } };
  }
  return null;
}

// A portfolio month from free text: "31-Oct-26", "October_31_2026",
// "as on 31st October 2026", "31.10.2026" -> "2026-10", or ''.
export function monthFromText(text) {
  const t = ` ${String(text || '').replace(/[_]+/g, ' ')} `;
  const mon = (w) => MONTHS.indexOf(String(w).slice(0, 3).toLowerCase()) + 1;
  const yr = (y) => (String(y).length === 2 ? 2000 + Number(y) : Number(y));
  let m = /(\d{1,2})(?:st|nd|rd|th)?[\s./-]+([A-Za-z]{3,9})[\s.,/-]+(\d{4}|\d{2})(?!\d)/.exec(t);
  if (m && mon(m[2]) > 0) return `${yr(m[3])}-${String(mon(m[2])).padStart(2, '0')}`;
  m = /([A-Za-z]{3,9})[\s.-]+(\d{1,2})(?:st|nd|rd|th)?,?[\s.-]+(\d{4})/.exec(t);
  if (m && mon(m[1]) > 0) return `${m[3]}-${String(mon(m[1])).padStart(2, '0')}`;
  m = /\b(\d{1,2})[./-](\d{1,2})[./-](\d{4})\b/.exec(t);
  if (m && +m[2] >= 1 && +m[2] <= 12) return `${m[3]}-${String(+m[2]).padStart(2, '0')}`;
  return '';
}

// "As on 31-Oct-2026", "as of October 31, 2026", "31.10.2026" … in the rows
// above the header -> "2026-10" (the portfolio month), or ''.
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
export function detectPortfolioMonth(rows, upto = 15) {
  // "PORTFOLIO STATEMENT AS ON :" followed by an Excel date number (days since 1899-12-30).
  for (const row of rows.slice(0, upto)) {
    const i = row.findIndex((c) => /\bas\s+(on|of)\b/i.test(String(c ?? '')));
    const serial = i < 0 ? undefined : row.slice(i + 1).find((c) => typeof c === 'number' && c > 36000 && c < 73000);
    if (serial !== undefined) { const d = new Date(Date.UTC(1899, 11, 30) + serial * DAY_MS); return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`; }
  }
  const text = rows.slice(0, upto).flat().map((c) => String(c ?? '')).join(' ');
  let m = /(\d{1,2})[\s./-]*([A-Za-z]{3,9})[\s.,/-]*(\d{4})/.exec(text);
  if (m && MONTHS.includes(m[2].slice(0, 3).toLowerCase())) return `${m[3]}-${String(MONTHS.indexOf(m[2].slice(0, 3).toLowerCase()) + 1).padStart(2, '0')}`;
  m = /([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})/.exec(text);
  if (m && MONTHS.includes(m[1].slice(0, 3).toLowerCase())) return `${m[3]}-${String(MONTHS.indexOf(m[1].slice(0, 3).toLowerCase()) + 1).padStart(2, '0')}`;
  m = /\b(\d{1,2})[./-](\d{1,2})[./-](\d{4})\b/.exec(text);
  if (m && +m[2] >= 1 && +m[2] <= 12) return `${m[3]}-${String(+m[2]).padStart(2, '0')}`;
  return '';
}

const toPct = (v) => {
  if (typeof v === 'number') return v;
  const n = Number(String(v ?? '').replace(/[%,\s]/g, ''));
  return Number.isFinite(n) ? n : NaN;
};

// Scheme names a workbook gives each sheet: text in the rows above its holdings
// table, plus — for workbooks that name sheets by code ("GF", "SMEEF") — the
// other cells of any index-sheet row that mentions the sheet's name.
// sheets: [{ name, rows }] -> array (same order) of title strings.
export function sheetTitles(sheets) {
  const titles = sheets.map((s) => {
    const t = detectHoldingsTable(s.rows);
    return t ? s.rows.slice(0, t.headerRow).flat().map((c) => String(c ?? '').trim()).filter((c) => /[a-z]{3}/i.test(c) && c.length > 5) : [];
  });
  const byName = new Map(sheets.map((s, i) => [s.name.trim().toLowerCase(), i]));
  sheets.forEach((s) => {
    if (detectHoldingsTable(s.rows)) return;
    for (const row of s.rows) {
      const cells = row.map((c) => String(c ?? '').trim());
      for (const c of cells) {
        const i = byName.get(c.toLowerCase());
        if (i === undefined) continue;
        titles[i].push(...cells.filter((x) => x !== c && /[a-z]{3}/i.test(x) && x.length > 8));
      }
    }
  });
  return titles;
}

// Which sheet holds a scheme: the best name match between the scheme and a
// sheet's titles (descriptions in parentheses ignored). { index, score, margin }
// — margin is the lead over the next-best sheet, so a near-tie can be flagged.
export function matchSheet(sheets, schemeName) {
  const key = normFundName(schemeName);
  const words = new Set(key.split(' '));
  const titles = sheetTitles(sheets);
  // A title "X (Erstwhile known as Y)" names both X and Y; other parentheses are descriptions.
  const names = (t) => [t.replace(/\([^)]*\)/g, ' '), ...[...t.matchAll(/\((?:erstwhile|previously|formerly)(?:\s+known)?(?:\s+as)?\s*([^)]*)\)/gi)].map((m) => m[1])];
  const scores = titles.map((ts) => Math.max(0, ...ts.flatMap(names).map((t) => {
    const k = normFundName(t);
    if (!k) return 0;
    if (k === key) return 1;
    const w = k.split(' ');
    return (2 * w.filter((x) => words.has(x)).length) / (w.length + words.size);
  })));
  let index = -1;
  scores.forEach((sc, i) => { if (index < 0 || sc > scores[index]) index = i; });
  const runnerUp = Math.max(0, ...scores.filter((_, i) => i !== index));
  return { index, score: index < 0 ? 0 : scores[index], margin: index < 0 ? 0 : scores[index] - runnerUp };
}

// Safe to save without asking: an exact name match, or a strong one well ahead
// of the next-best sheet, with a plausible equity portfolio.
export function confidentMatch(m, extract) {
  return (m.score === 1 || (m.score >= 0.9 && m.margin >= 0.2)) && extract.holdings.length >= 5 && extract.equityPct > 0 && extract.equityPct <= 101;
}

// Rows under the header -> equity holdings [{ isin, name, industry, pct }]
// (pct = % of NAV). The same ISIN listed twice is summed. Files that give
// weights as fractions (0.0523) rather than percentages are scaled up.
// Also returns equityPct (sum over equity rows) and skipped (non-equity rows).
export function extractHoldings(rows, { headerRow, cols }) {
  if (cols.isin < 0 || cols.pct < 0) throw new Error('Pick the ISIN and the % of NAV columns.');
  const all = [];
  for (let r = headerRow + 1; r < rows.length; r++) {
    const row = rows[r] || [];
    const isin = String(row[cols.isin] ?? '').trim().toUpperCase();
    const pct = toPct(row[cols.pct]);
    // Over 100% isn't a weight (e.g. a written-off-securities table further down reusing the column).
    if (!/^[A-Z]{2}[A-Z0-9]{9}\d$/.test(isin) || !Number.isFinite(pct) || pct <= 0 || pct > 100) continue;
    all.push({ isin, name: cols.name >= 0 ? String(row[cols.name] ?? '').replace(/\s+/g, ' ').trim() : '', industry: cols.industry >= 0 ? String(row[cols.industry] ?? '').replace(/\s+/g, ' ').trim() : '', pct });
  }
  const total = all.reduce((a, h) => a + h.pct, 0);
  const scale = total > 0 && total <= 1.5 ? 100 : 1;
  const byIsin = new Map();
  let skipped = 0;
  for (const h of all) {
    if (!isEquityIsin(h.isin)) { skipped++; continue; }
    const cur = byIsin.get(h.isin);
    if (cur) cur.pct += h.pct * scale;
    else byIsin.set(h.isin, { ...h, pct: h.pct * scale });
  }
  const holdings = [...byIsin.values()].map((h) => ({ ...h, pct: +h.pct.toFixed(4) })).sort((a, b) => b.pct - a.pct);
  return { holdings, equityPct: +holdings.reduce((a, h) => a + h.pct, 0).toFixed(2), skipped };
}

export const HOLDINGS_LIMITS = { rows: 1200, nameLength: 120, industryLength: 80, perUser: 80 };

// What the API stores for one fund's holdings. Throws with a user-facing message.
export function validateHoldings(input) {
  if (!input || typeof input !== 'object') throw new Error('Expected holdings.');
  const month = String(input.month || '');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error('Portfolio month should look like 2026-10.');
  const list = Array.isArray(input.holdings) ? input.holdings : [];
  if (!list.length) throw new Error('No equity holdings found in the file.');
  if (list.length > HOLDINGS_LIMITS.rows) throw new Error(`At most ${HOLDINGS_LIMITS.rows} holdings per fund.`);
  const holdings = list.map((h) => {
    const isin = String(h && h.isin || '').trim().toUpperCase();
    if (!isEquityIsin(isin)) throw new Error(`"${isin.slice(0, 20)}" isn't an equity ISIN.`);
    const pct = Number(h.pct);
    if (!(pct > 0 && pct <= 100)) throw new Error(`Weight for ${isin} should be between 0 and 100.`);
    return { isin, name: String(h.name || '').slice(0, HOLDINGS_LIMITS.nameLength), industry: String(h.industry || '').slice(0, HOLDINGS_LIMITS.industryLength), pct: +pct.toFixed(4) };
  });
  const total = holdings.reduce((a, h) => a + h.pct, 0);
  if (total > 105) throw new Error(`Weights add up to ${total.toFixed(1)}% — over 100%, so the columns look wrong.`);
  return { month, source: String(input.source || '').slice(0, 120), holdings };
}

// ---------- Overlap ----------

// isin -> weight, rescaled so the equity part sums to 100: overlap compares
// equity portfolios, whatever each fund keeps in cash or debt.
export function equityWeights(holdings) {
  const total = holdings.reduce((a, h) => a + h.pct, 0);
  const m = new Map();
  if (total > 0) for (const h of holdings) m.set(h.isin, (m.get(h.isin) || 0) + h.pct / total * 100);
  return m;
}

// AMCs label industries differently (AMFI's "IT - Software" vs the NIC
// "Computer Software: Programming, Consultancy…"); common variants are folded
// into AMFI's names, footnote marks dropped. Unknown names pass through.
const SECTOR_SYNONYMS = [
  [/auto\s*(mobile\s*)?(component|ancillar)/i, 'Auto Components'],
  [/computer|software|\bit\b\s*[-–]?\s*(services|software)?|information technology/i, 'IT - Software'],
  [/\bbank/i, 'Banks'],
  [/pharma|drug|biotech/i, 'Pharmaceuticals & Biotechnology'],
  [/automobile|motor vehicle|passenger car/i, 'Automobiles'],
  [/insurance/i, 'Insurance'],
  [/petroleum|refiner/i, 'Petroleum Products'],
  [/telecom/i, 'Telecom - Services'],
  [/electric (power|utilit)|^power\b|power generation/i, 'Power'],
  [/cement/i, 'Cement & Cement Products'],
];
export function canonicalSector(name) {
  const clean = String(name || '').replace(/[#*^~$@]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return 'Unclassified';
  for (const [re, label] of SECTOR_SYNONYMS) if (re.test(clean)) return label;
  return clean;
}

// Industry -> weight (equity rescaled to 100). Industry names are matched case-
// and punctuation-insensitively; the first spelling seen is kept for display.
export function sectorWeights(holdings) {
  const total = holdings.reduce((a, h) => a + h.pct, 0);
  const m = new Map(), label = new Map();
  for (const h of holdings) {
    const raw = canonicalSector(h.industry);
    const key = raw.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() || 'unclassified';
    if (!label.has(key)) label.set(key, raw);
    m.set(key, (m.get(key) || 0) + (total > 0 ? h.pct / total * 100 : 0));
  }
  return new Map([...m.entries()].map(([k, v]) => [label.get(k), v]));
}

// Weighted sum of several funds' weight maps (weights need not sum to 1).
export function combineWeights(maps, weights) {
  const total = weights.reduce((a, b) => a + b, 0);
  const out = new Map();
  if (!(total > 0)) return out;
  maps.forEach((m, i) => { for (const [k, v] of m) out.set(k, (out.get(k) || 0) + v * weights[i] / total); });
  return out;
}

// Overlap = Σ min(wA, wB) over shared keys (0–100). Also the shared keys,
// largest combined weight first.
export function overlap(a, b) {
  let pct = 0;
  const common = [];
  for (const [k, wa] of a) {
    const wb = b.get(k);
    if (wb === undefined) continue;
    pct += Math.min(wa, wb);
    common.push({ key: k, a: wa, b: wb });
  }
  common.sort((x, y) => Math.min(y.a, y.b) - Math.min(x.a, x.b) || (y.a + y.b) - (x.a + x.b));
  return { pct, common };
}

// ---------- Saved analyzer settings ----------

export const ANALYZER_LIMITS = { candidates: 8 };

export function validateAnalyzerSettings(input) {
  if (!input || typeof input !== 'object') throw new Error('Expected settings.');
  const code = (v) => { const s = String(v ?? '').trim(); if (!/^\d{3,7}$/.test(s)) throw new Error(`"${s.slice(0, 20)}" isn't an AMFI scheme code.`); return s; };
  const candidates = (Array.isArray(input.candidates) ? input.candidates : []).map((c) => ({ schemeCode: code(c && c.schemeCode), schemeName: String(c.schemeName || '').slice(0, 160) }));
  if (candidates.length > ANALYZER_LIMITS.candidates) throw new Error(`At most ${ANALYZER_LIMITS.candidates} candidate funds.`);
  if (new Set(candidates.map((c) => c.schemeCode)).size !== candidates.length) throw new Error('A candidate is listed twice.');
  const numMap = (obj, lo, hi, what) => {
    const out = {};
    for (const [k, v] of Object.entries(obj && typeof obj === 'object' ? obj : {})) {
      if (v === null || v === '') continue;
      const n = Number(v);
      if (!(n >= lo && n <= hi)) throw new Error(`${what} for scheme ${code(k)} should be between ${lo} and ${hi}.`);
      out[code(k)] = n;
    }
    return out;
  };
  return {
    portfolioId: input.portfolioId && /^[a-z0-9-]{6,40}$/.test(input.portfolioId) ? input.portfolioId : null,
    candidates,
    weights: numMap(input.weights, 0, 100, 'Allocation'),
    terOverrides: numMap(input.terOverrides, 0, 5, 'Expense ratio'),
  };
}

// ---------- Display ----------

// "Parag Parikh Flexi Cap Fund - Direct Plan - Growth" -> { main: "Parag Parikh
// Flexi Cap Fund", plan: "Direct · Growth" }. "(erstwhile …)" is dropped from
// the main name; ALL-CAPS names are title-cased with common acronyms kept.
const PLAN_SPLIT = /\s*-\s*(?=(direct|regular|growth|idcw|dividend|bonus)\b)|\s+(?=(direct|regular)\s+plan\b)|\s+(?=growth\s+direct\b)|\s*\(erstwhile/i;
const ACRONYMS = /\b(sbi|hdfc|icici|idbi|uti|dsp|elss|etf|ppfas|lic|hsbc|idfc|jm|iti|pgim|nj|iifl|boi|axa|absl|us|nifty|bse|psu|esg|it|fof)\b/gi;
export function splitFundName(name) {
  const n = String(name || '');
  const m = PLAN_SPLIT.exec(n);
  let main = (m ? n.slice(0, m.index) : n).trim() || n;
  const rest = m ? n.slice(m.index) : '';
  if (main === main.toUpperCase()) main = main.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase()).replace(ACRONYMS, (w) => w.toUpperCase());
  const plan = [/\bdirect\b/i.test(rest) ? 'Direct' : /\bregular\b/i.test(rest) ? 'Regular' : '',
    /\bgrowth\b/i.test(rest) ? 'Growth' : /\b(idcw|dividend)\b/i.test(rest) ? 'IDCW' : '', /\bbonus\b/i.test(rest) ? 'Bonus' : ''].filter(Boolean).join(' · ');
  return { main, plan };
}
