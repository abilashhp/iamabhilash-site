// Fund metrics from NAV history, and a weighted scorecard. Pure, so it's tested
// in Node and bundled into the scorecard and dashboard pages.
//
// Conventions (stated on the page too):
//  - Period = the last P years up to the fund's latest NAV.
//  - Volatility, beta, capture ratios use month-end returns (NAV on the last
//    trading day of each month); drawdown uses daily NAVs.
//  - Sharpe = (CAGR − risk-free) / annualised volatility;
//    Sortino uses downside deviation (months below the monthly risk-free rate).
//  - Alpha = Jensen's alpha, annualised: CAGR − [rf + β (benchmark CAGR − rf)].

import { rollingReturns } from './analyzer.js';

const DAY_MS = 86400000, YEAR_MS = 365.25 * DAY_MS;

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
function stdev(xs) {
  if (xs.length < 2) return null;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, x) => a + (x - m) ** 2, 0) / (xs.length - 1));
}

// The series' points within the last `years` before its latest NAV.
// full: whether the history actually reaches back that far (within a week).
export function periodSlice(series, years) {
  if (!series.length) return { points: [], full: false };
  const end = series[series.length - 1].t, start = end - years * YEAR_MS;
  const points = series.filter((p) => p.t >= start - 7 * DAY_MS);
  return { points, full: series[0].t <= start + 7 * DAY_MS, start, end };
}

// Month-end NAVs: the last point of each calendar month (UTC), as { key, t, nav }.
export function monthEnds(points) {
  const out = new Map();
  for (const p of points) {
    const d = new Date(p.t);
    out.set(`${d.getUTCFullYear()}-${d.getUTCMonth()}`, p);
  }
  return [...out.entries()].map(([key, p]) => ({ key, t: p.t, nav: p.nav }));
}
export function monthlyReturns(points) {
  const me = monthEnds(points), out = [];
  for (let i = 1; i < me.length; i++) out.push({ key: me[i].key, r: me[i].nav / me[i - 1].nav - 1 });
  return out;
}

export function maxDrawdown(points) {
  let peak = -Infinity, mdd = 0;
  for (const p of points) {
    if (p.nav > peak) peak = p.nav;
    mdd = Math.min(mdd, p.nav / peak - 1);
  }
  return mdd; // e.g. -0.31
}

export function cagr(points) {
  if (points.length < 2) return null;
  const a = points[0], b = points[points.length - 1];
  const yrs = (b.t - a.t) / YEAR_MS;
  return yrs > 0 ? Math.pow(b.nav / a.nav, 1 / yrs) - 1 : null;
}

// All metrics for one fund over `years`, against a benchmark series.
// rf: annual risk-free rate as a fraction (0.065 = 6.5%).
export function fundMetrics(series, benchSeries, { years = 3, rf = 0.065 } = {}) {
  const { points, full } = periodSlice(series, years);
  if (points.length < 30) return { full: false, enough: false };
  const from = points[0].t, to = points[points.length - 1].t;
  const bench = (benchSeries || []).filter((p) => p.t >= from && p.t <= to);
  const fr = monthlyReturns(points), br = new Map(monthlyReturns(bench).map((x) => [x.key, x.r]));
  const paired = fr.filter((x) => br.has(x.key)).map((x) => ({ f: x.r, b: br.get(x.key) }));

  const c = cagr(points), bc = bench.length > 1 ? cagr(bench) : null;
  const sd = stdev(fr.map((x) => x.r));
  const vol = sd === null ? null : sd * Math.sqrt(12);
  const rfm = Math.pow(1 + rf, 1 / 12) - 1;
  const downs = fr.map((x) => Math.min(0, x.r - rfm));
  const dd = downs.length > 1 ? Math.sqrt(downs.reduce((a, x) => a + x * x, 0) / downs.length) * Math.sqrt(12) : null;

  let beta = null, alpha = null, upCapture = null, downCapture = null;
  if (paired.length >= 12) {
    const mf = mean(paired.map((p) => p.f)), mb = mean(paired.map((p) => p.b));
    const cov = paired.reduce((a, p) => a + (p.f - mf) * (p.b - mb), 0) / (paired.length - 1);
    const varb = paired.reduce((a, p) => a + (p.b - mb) ** 2, 0) / (paired.length - 1);
    beta = varb > 0 ? cov / varb : null;
    if (beta !== null && c !== null && bc !== null) alpha = c - (rf + beta * (bc - rf));
    const up = paired.filter((p) => p.b > 0), down = paired.filter((p) => p.b < 0);
    if (up.length) upCapture = mean(up.map((p) => p.f)) / mean(up.map((p) => p.b));
    if (down.length) downCapture = mean(down.map((p) => p.f)) / mean(down.map((p) => p.b));
  }

  // Share of 1-year windows (ending inside the period) that beat the benchmark.
  let consistency = null;
  const fRoll = rollingReturns(series, 1).filter((p) => p.t >= from), bRoll = new Map(rollingReturns(benchSeries || [], 1).map((p) => [p.t, p.r]));
  const cmp = fRoll.filter((p) => bRoll.has(p.t));
  if (cmp.length >= 20) consistency = cmp.filter((p) => p.r > bRoll.get(p.t)).length / cmp.length;

  return {
    enough: true, full, from, to,
    cagr: c, benchCagr: bc,
    volatility: vol,
    sharpe: vol ? (c - rf) / vol : null,
    sortino: dd ? (c - rf) / dd : null,
    maxDrawdown: maxDrawdown(points),
    beta, alpha, upCapture, downCapture, consistency,
    months: fr.length,
  };
}

// ---------- Scorecard ----------

// better: 'high' or 'low'. Weights are relative; 0 leaves a metric out.
export const SCORE_METRICS = [
  { key: 'cagr', label: 'Return (CAGR)', better: 'high', weight: 10, fmt: 'pct' },
  { key: 'sharpe', label: 'Sharpe', better: 'high', weight: 20, fmt: 'num' },
  { key: 'sortino', label: 'Sortino', better: 'high', weight: 10, fmt: 'num' },
  { key: 'alpha', label: 'Alpha', better: 'high', weight: 15, fmt: 'pct' },
  { key: 'volatility', label: 'Volatility', better: 'low', weight: 5, fmt: 'pct' },
  { key: 'maxDrawdown', label: 'Max drawdown', better: 'high', weight: 10, fmt: 'pct' }, // -0.2 beats -0.3
  { key: 'downCapture', label: 'Down capture', better: 'low', weight: 10, fmt: 'ratio' },
  { key: 'consistency', label: 'Beat Nifty 50 (1-yr windows)', better: 'high', weight: 10, fmt: 'pct0' },
  { key: 'ter', label: 'Expense ratio (TER)', better: 'low', weight: 10, fmt: 'terpct' },
  { key: 'aum', label: 'AUM (₹ cr)', better: 'high', weight: 0, fmt: 'cr' },
];

// rows: [{ id, values: { key: number|null } }]; weights: { key: n }.
// Each metric is scaled 0–100 across the rows (best = 100); a row's score is
// the weighted mean over the metrics it has. Returns per-row { score,
// parts: { key: 0–100 }, used: weight covered }.
export function scoreFunds(rows, weights, metrics = SCORE_METRICS) {
  const parts = rows.map(() => ({}));
  for (const m of metrics) {
    const w = weights[m.key] ?? m.weight;
    if (!(w > 0)) continue;
    const vals = rows.map((r) => r.values[m.key]).filter((v) => typeof v === 'number' && Number.isFinite(v));
    if (!vals.length) continue;
    const lo = Math.min(...vals), hi = Math.max(...vals);
    rows.forEach((r, i) => {
      const v = r.values[m.key];
      if (typeof v !== 'number' || !Number.isFinite(v)) return;
      let s = hi === lo ? 50 : (v - lo) / (hi - lo) * 100;
      if (m.better === 'low') s = hi === lo ? 50 : 100 - s;
      parts[i][m.key] = s;
    });
  }
  const totalW = metrics.reduce((a, m) => a + Math.max(0, weights[m.key] ?? m.weight), 0);
  return rows.map((r, i) => {
    let sum = 0, used = 0;
    for (const m of metrics) {
      const w = weights[m.key] ?? m.weight;
      if (w > 0 && parts[i][m.key] !== undefined) { sum += parts[i][m.key] * w; used += w; }
    }
    return { id: r.id, score: used ? sum / used : null, parts: parts[i], coverage: totalW ? used / totalW : 0 };
  });
}

// ---------- Saved scorecard ----------
export function validateScorecard(input) {
  if (!input || typeof input !== 'object') throw new Error('Expected scorecard settings.');
  const code = (v) => { const s = String(v ?? '').trim(); if (!/^\d{3,7}$/.test(s)) throw new Error(`"${s.slice(0, 20)}" isn't an AMFI scheme code.`); return s; };
  const funds = (list, max, what) => {
    const out = (Array.isArray(list) ? list : []).map((f) => ({ schemeCode: code(f && f.schemeCode), schemeName: String(f.schemeName || '').slice(0, 160) }));
    if (out.length > max) throw new Error(`At most ${max} ${what}.`);
    if (new Set(out.map((f) => f.schemeCode)).size !== out.length) throw new Error(`A fund is listed twice in ${what}.`);
    return out;
  };
  const keys = new Set(SCORE_METRICS.map((m) => m.key));
  const weights = {};
  for (const [k, v] of Object.entries(input.weights && typeof input.weights === 'object' ? input.weights : {})) {
    if (!keys.has(k)) continue;
    const n = Number(v);
    if (!(n >= 0 && n <= 100)) throw new Error(`Weight for ${k} should be 0–100.`);
    weights[k] = n;
  }
  const manual = {};
  for (const [c, vals] of Object.entries(input.manual && typeof input.manual === 'object' ? input.manual : {})) {
    const row = {};
    for (const [k, v] of Object.entries(vals && typeof vals === 'object' ? vals : {})) {
      if (!keys.has(k) || v === null || v === '') continue;
      const n = Number(v);
      if (!Number.isFinite(n) || Math.abs(n) > 1e9) throw new Error(`Value for ${k} isn't a number.`);
      row[k] = n;
    }
    if (Object.keys(row).length) manual[code(c)] = row;
  }
  const years = [1, 3, 5].includes(Number(input.years)) ? Number(input.years) : 3;
  const rf = input.rf === undefined || input.rf === '' ? 6.5 : Number(input.rf);
  if (!(rf >= 0 && rf <= 20)) throw new Error('Risk-free rate should be 0–20%.');
  return { candidates: funds(input.candidates, 10, 'candidates'), anchors: funds(input.anchors, 10, 'anchors'), weights, manual, years, rf };
}
