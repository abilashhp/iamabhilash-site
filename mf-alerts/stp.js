// STP (systematic transfer plan) planner: park a lump sum in an arbitrage fund
// and move a fixed amount each month into an equity fund. Each transfer is a
// redemption from the arbitrage fund, so it's a capital gain or loss.
//
// Tax defaults are India's equity-fund rules for FY 2026-27 (unchanged by Budget
// 2026): short-term (held ≤ 12 months) 20%; long-term 12.5% on gains above
// ₹1.25 lakh a financial year; 4% cess on the tax. Arbitrage funds hold ≥ 65%
// equity, so they're taxed as equity. All rates are inputs.
// Exit load reduces the sale value, so it also reduces the gain.

const DAY_MS = 86400000;

export const STP_DEFAULTS = {
  months: 6, firstAfterDays: 30, annualReturn: 7, exitLoadPct: 0.25, exitLoadDays: 30,
  stcgRate: 20, ltcgRate: 12.5, ltcgExemption: 125000, cessPct: 4, otherLtcg: 0,
};

const iso = (t) => new Date(t).toISOString().slice(0, 10);
// Indian financial year of a date: "2026-27".
export function financialYear(t) {
  const d = new Date(t), y = d.getUTCFullYear(), fy = d.getUTCMonth() >= 3 ? y : y - 1;
  return `${fy}-${String((fy + 1) % 100).padStart(2, '0')}`;
}
// Same day-of-month `k` months later (clamped to the month's last day).
function addMonths(t, k) {
  const d = new Date(t);
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + k, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  return Date.UTC(target.getUTCFullYear(), target.getUTCMonth(), Math.min(d.getUTCDate(), last));
}
// Held more than 12 months: sold after the same calendar date a year later.
const isLongTerm = (buy, sell) => sell > addMonths(buy, 12);

export function validateStp(input) {
  const p = { ...STP_DEFAULTS, ...Object.fromEntries(Object.entries(input || {}).filter(([, v]) => v !== '' && v !== null && v !== undefined)) };
  const num = (k, lo, hi, what) => { const n = Number(p[k]); if (!(n >= lo && n <= hi)) throw new Error(`${what} should be between ${lo} and ${hi}.`); return n; };
  const out = {
    lumpsum: num('lumpsum', 1000, 1e10, 'Lump sum (₹)'),
    months: Math.round(num('months', 1, 60, 'Number of transfers')),
    firstAfterDays: Math.round(num('firstAfterDays', 0, 365, 'Days before the first transfer')),
    annualReturn: num('annualReturn', -20, 30, 'Expected arbitrage return (%)'),
    exitLoadPct: num('exitLoadPct', 0, 5, 'Exit load (%)'),
    exitLoadDays: Math.round(num('exitLoadDays', 0, 3650, 'Exit-load period (days)')),
    stcgRate: num('stcgRate', 0, 50, 'Short-term tax rate (%)'),
    ltcgRate: num('ltcgRate', 0, 50, 'Long-term tax rate (%)'),
    ltcgExemption: num('ltcgExemption', 0, 1e8, 'Long-term exemption (₹)'),
    cessPct: num('cessPct', 0, 20, 'Cess (%)'),
    otherLtcg: num('otherLtcg', 0, 1e10, 'Other long-term gains this year (₹)'),
  };
  const start = Date.parse(p.startDate);
  if (!Number.isFinite(start)) throw new Error('Pick the date the lump sum goes in.');
  out.startDate = iso(start);
  return out;
}

// The transfer schedule and its tax. The arbitrage NAV is projected at
// `annualReturn` from 1.0 on the start date; each transfer redeems a fixed
// ₹ (lumpsum / months) and the last one redeems whatever is left.
export function planStp(input) {
  const p = validateStp(input);
  const start = Date.parse(p.startDate);
  const nav = (t) => Math.pow(1 + p.annualReturn / 100, (t - start) / (365 * DAY_MS));
  const amount = p.lumpsum / p.months;
  let units = p.lumpsum; // bought at NAV 1.0
  const first = start + p.firstAfterDays * DAY_MS;
  const rows = [];
  for (let k = 0; k < p.months; k++) {
    const t = addMonths(first, k);
    const n = nav(t);
    const last = k === p.months - 1;
    const u = last ? units : Math.min(units, amount / n);
    units -= u;
    const gross = u * n, cost = u; // cost = units × buy NAV 1.0
    const days = Math.round((t - start) / DAY_MS);
    const load = days < p.exitLoadDays ? gross * p.exitLoadPct / 100 : 0;
    const gain = gross - load - cost;
    rows.push({ n: k + 1, date: iso(t), fy: financialYear(t), nav: n, units: u, gross, load, cost, gain, days, kind: isLongTerm(start, t) ? 'LTCG' : 'STCG', tax: 0 });
  }

  // Tax by financial year: STCG flat; LTCG above the exemption (net of other
  // long-term gains you report that year). Losses offset gains of the same kind
  // within the year here (a simplification; real set-off rules are wider).
  const years = [];
  for (const fy of [...new Set(rows.map((r) => r.fy))]) {
    const inFy = rows.filter((r) => r.fy === fy);
    const st = inFy.filter((r) => r.kind === 'STCG').reduce((a, r) => a + r.gain, 0);
    const lt = inFy.filter((r) => r.kind === 'LTCG').reduce((a, r) => a + r.gain, 0);
    const exemptionLeft = Math.max(0, p.ltcgExemption - (fy === financialYear(first) ? p.otherLtcg : 0));
    const ltTaxable = Math.max(0, lt - exemptionLeft);
    const cess = 1 + p.cessPct / 100;
    const stTax = Math.max(0, st) * p.stcgRate / 100 * cess, ltTax = ltTaxable * p.ltcgRate / 100 * cess;
    // Spread each year's tax over its transfers by their share of the (positive) gains.
    for (const [kind, tax, total] of [['STCG', stTax, st], ['LTCG', ltTax, lt]]) {
      if (!(total > 0) || !(tax > 0)) continue;
      for (const r of inFy) if (r.kind === kind && r.gain > 0) r.tax += tax * r.gain / total;
    }
    years.push({ fy, stcg: st, ltcg: lt, ltcgTaxable: ltTaxable, tax: stTax + ltTax });
  }
  const sum = (k) => rows.reduce((a, r) => a + r[k], 0);
  const totals = { transferred: sum('gross') - sum('load'), load: sum('load'), gain: sum('gain'), tax: sum('tax'), amount };
  totals.netAfterTax = totals.transferred - totals.tax;
  totals.taxPct = totals.tax / p.lumpsum * 100;
  return { params: p, rows, years, totals };
}
