// Run: npm test
// SIP dashboard import (CAS / CSV / XIRR / exit flags), fund metrics & scorecard, STP planner.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseCasLines, parseSummaryLines, cleanSchemeName, xirr, schemeCashflows, activeSip, parseHoldingsCsvRows,
  exitFlags, validateDashboard, parseNavAll, parseNum,
} from '../../mf-alerts/portfolio-import.js';
import { fundMetrics, monthlyReturns, maxDrawdown, scoreFunds, validateScorecard, SCORE_METRICS } from '../../mf-alerts/metrics.js';
import { planStp, financialYear, validateStp } from '../../mf-alerts/stp.js';

const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} ≈ ${b}`);

// ---------- CAS ----------
// Lines as pdf.js gives them for the two documented layouts (CAMS / KFintech).
const CAS = [
  'Consolidated Account Statement',
  '01-Jan-2026 To 31-Oct-2026',
  'Email Id: someone@example.com',
  'PPFAS Mutual Fund',
  'Folio No: 12345678 / 90 PAN: ABCDE1234F KYC: OK PAN: OK',
  'SOMEONE NAME',
  'PP001ZG-Parag Parikh Flexi Cap Fund - Direct Plan Growth (Non-Demat) - ISIN: INF879O01027(Advisor: DIRECT) Registrar : CAMS',
  'Opening Unit Balance: 0.000',
  '05-Jan-2026 Systematic Investment (1/120) 10,000.00 120.000 83.3333 120.000',
  '05-Jan-2026 *** Stamp Duty *** 0.50',
  '05-Feb-2026 Systematic Investment (2/120) 10,000.00 118.000 84.7458 238.000',
  '01-Jan-2026 To 31-Oct-2026',
  '05-Oct-2026 Systematic Investment (10/120) 10,000.00 105.000 95.2381 343.000',
  '20-Oct-2026 Redemption (5,000.00) (52.000) 96.1538 291.000',
  'Closing Unit Balance: 291.000 NAV on 31-Oct-2026: INR 96.50 Total Cost Value: 25,000.00 Market Value on 31-Oct-2026: INR 28,081.50',
  'SBI Mutual Fund',
  'Folio No: 9876543',
  'L039G-SBI Small Cap Fund - Direct Plan - Growth',
  '- ISIN: INF200K01T51(Advisor: INA000012345) Registrar : CAMS',
  'Opening Unit Balance: 100.000',
  'Closing Unit Balance: 100.000 Nav as on 31-Oct-2026: INR 209.81 Valuation on 31-Oct-2026 : INR 20,981.00',
  'Total Cost Value: 15,000.00',
];
test('a detailed CAS: schemes, balances, transactions — and no personal details', () => {
  const r = parseCasLines(CAS);
  assert.deepEqual(r.period, { from: '2026-01-01', to: '2026-10-31' });
  assert.equal(r.schemes.length, 2);
  const [pp, sbi] = r.schemes;
  assert.deepEqual([pp.folio, pp.isin, pp.name], ['12345678/90', 'INF879O01027', 'Parag Parikh Flexi Cap Fund - Direct Plan Growth']);
  assert.deepEqual([pp.units, pp.nav, pp.navDate, pp.value, pp.cost], [291, 96.5, '2026-10-31', 28081.5, 25000]);
  assert.equal(pp.transactions.length, 5); // the repeated page header isn't a transaction
  assert.deepEqual(pp.transactions[1], { date: '2026-01-05', description: '*** Stamp Duty ***', amount: 0.5, units: null, nav: null, balance: null });
  assert.deepEqual(pp.transactions[4], { date: '2026-10-20', description: 'Redemption', amount: -5000, units: -52, nav: 96.1538, balance: 291 });
  // KFintech wording and a scheme name wrapped onto the ISIN line.
  assert.deepEqual([sbi.name, sbi.isin, sbi.units, sbi.nav, sbi.value, sbi.cost, sbi.open], ['SBI Small Cap Fund - Direct Plan - Growth', 'INF200K01T51', 100, 209.81, 20981, 15000, 100]);
  assert.deepEqual(r.warnings, []);
  assert.ok(!JSON.stringify(r).includes('ABCDE1234F') && !JSON.stringify(r).includes('SOMEONE') && !JSON.stringify(r).includes('example.com'));
});

test('scheme names lose codes, advisor, ISIN and registrar; misread values are flagged', () => {
  assert.equal(cleanSchemeName('B92Z-Aditya Birla Sun Life Flexi Cap Fund - Growth-Direct Plan (Non-Demat) - ISIN: INF209K01UN8(Advisor: DIRECT) Registrar : CAMS'), 'Aditya Birla Sun Life Flexi Cap Fund - Growth-Direct Plan');
  const bad = parseCasLines(['Folio No: 1', 'X-Some Fund - ISIN: INF879O01027 Registrar : CAMS', 'Closing Unit Balance: 10.000 NAV on 31-Oct-2026: INR 10.00 Market Value on 31-Oct-2026: INR 500.00']);
  assert.match(bad.warnings[0], /doesn't match the value/);
  assert.equal(parseNum('(1,234.50)'), -1234.5);
});

test('summary-style lines: units, NAV and value found by units × NAV ≈ value', () => {
  const rows = parseSummaryLines([
    '12345678/90 PP001ZG-Parag Parikh Flexi Cap Fund - Direct Plan Growth INF879O01027 25,000.00 291.000 31-Oct-2026 96.50 28,081.50 CAMS',
    'Total 25,000.00 28,081.50',
  ]);
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].isin, rows[0].units, rows[0].nav, rows[0].value, rows[0].cost], ['INF879O01027', 291, 96.5, 28081.5, 25000]);
});

test('XIRR, SIP detection and cash flows', () => {
  // 1,000 in, 1,100 back a year later = 10%.
  near(xirr([{ t: Date.UTC(2025, 0, 1), amount: -1000 }, { t: Date.UTC(2026, 0, 1), amount: 1100 }]), 0.1, 1e-4);
  assert.equal(xirr([{ t: 0, amount: 100 }]), null);
  const [pp, sbi] = parseCasLines(CAS).schemes;
  const cf = schemeCashflows(pp);
  assert.deepEqual(cf.map((c) => c.amount), [-10000, -0.5, -10000, -10000, 5000, 28081.5]);
  assert.ok(xirr(cf) > 0);
  assert.equal(schemeCashflows(sbi), null); // opening balance: not the whole history
  assert.equal(activeSip(pp, '2026-10-31'), 10000);
  assert.equal(activeSip(pp, '2027-01-31'), null);
});

test('holdings CSV: header detection and row checks', () => {
  const { rows, errors } = parseHoldingsCsvRows([
    ['Scheme Name', 'ISIN', 'Units', 'Current Value', 'Invested', 'Monthly SIP'],
    ['Parag Parikh Flexi Cap Fund - Direct Growth', 'INF879O01027', '291.000', '28,081.50', '25,000', '10000'],
    ['Some fund', '', '', '', '', ''],
    ['', '', '', '', '', ''],
  ]);
  assert.deepEqual(rows, [{ schemeCode: null, isin: 'INF879O01027', name: 'Parag Parikh Flexi Cap Fund - Direct Growth', units: 291, value: 28081.5, cost: 25000, sip: 10000 }]);
  assert.deepEqual(errors, ['Row 3: no units or value.']);
  assert.match(parseHoldingsCsvRows([['a', 'b']]).errors[0], /scheme code, ISIN or fund name/);
});

test('exit flags: your own marks plus rule-based warnings', () => {
  const kinds = (f) => exitFlags(f).map((x) => x.kind);
  assert.deepEqual(kinds({ marked: true, stale: false, beatShare: 0.3, medianVsBench: -0.02, ter: 1.4, index: false, overlap: { with: 'X', pct: 72 }, weight: 0.01 }),
    ['marked', 'lagging', 'expensive', 'overlap', 'tiny']);
  assert.deepEqual(kinds({ beatShare: 0.3, medianVsBench: 0.01, ter: 0.6, index: true, weight: 0.2 }), ['expensive']); // lagging needs both
  assert.deepEqual(kinds({ stale: true }), ['stale']);
  assert.deepEqual(kinds({ beatShare: 0.8, medianVsBench: 0.03, ter: 0.7, weight: 0.3 }), []);
});

test('AMFI NAVAll: ISIN -> scheme code, with and without Plan/Option columns', () => {
  const m = parseNavAll('Scheme Code;ISIN Div Payout/ ISIN Growth;ISIN Div Reinvestment;Scheme Name;Plan;Option;Net Asset Value;Date\n \nPPFAS Mutual Fund\n122639;INF879O01027;-;Parag Parikh Flexi Cap Fund;Direct Plan;Growth;95.8566;27-Nov-2026\n');
  assert.deepEqual(m.get('INF879O01027'), { code: '122639', name: 'Parag Parikh Flexi Cap Fund - Direct Plan - Growth' });
  const old = parseNavAll('Scheme Code;ISIN Div Payout/ ISIN Growth;ISIN Div Reinvestment;Scheme Name;Net Asset Value;Date\n125497;INF200K01T51;-;SBI Small Cap Fund - Direct Plan - Growth;209.8;27-Nov-2026');
  assert.equal(old.get('INF200K01T51').code, '125497');
});

test('saved dashboard keeps only fund-level figures', () => {
  const d = validateDashboard({ positions: [{ schemeCode: '122639', schemeName: 'PPFAS', units: 291, value: 28081.5, xirr: 0.14, pan: 'ABCDE1234F' }], exitMarks: { 122639: true, bad: true }, asOf: '2026-10-31', source: 'CAS' });
  assert.deepEqual(d.positions, [{ schemeCode: '122639', schemeName: 'PPFAS', units: 291, value: 28081.5, cost: null, sip: null, xirr: 0.14 }]);
  assert.deepEqual(d.exitMarks, { 122639: true });
  assert.equal(d.portfolioXirr, null);
  assert.equal(validateDashboard({ positions: [], portfolioXirr: 0.12 }).portfolioXirr, 0.12);
  assert.throws(() => validateDashboard({ positions: [{ schemeCode: 'x', schemeName: 'Y', units: 1 }] }), /needs an AMFI scheme code/);
  assert.throws(() => validateDashboard({ positions: [{ schemeCode: '1234', schemeName: 'Y' }] }), /needs units or a value/);
});

// ---------- Metrics ----------
const DAY = 86400000;
// Daily NAVs (weekdays) from a function of time.
function series(fn, { from = Date.UTC(2020, 0, 1), to = Date.UTC(2026, 10, 27) } = {}) {
  const out = [];
  for (let t = from; t <= to; t += DAY) { const wd = new Date(t).getUTCDay(); if (wd !== 0 && wd !== 6) out.push({ t, nav: fn(t) }); }
  return out;
}
test('metrics: CAGR, volatility, drawdown, beta/alpha, capture, consistency', () => {
  const yrs = (t) => (t - Date.UTC(2020, 0, 1)) / (365.25 * DAY);
  const bench = series((t) => 100 * Math.pow(1.10, yrs(t)) * (1 + 0.05 * Math.sin(yrs(t) * 12)));
  // A fund that's the benchmark, levered 1.2x around its trend, plus 2% a year.
  const fund = series((t) => 100 * Math.pow(1.122, yrs(t)) * (1 + 0.06 * Math.sin(yrs(t) * 12)));
  const m = fundMetrics(fund, bench, { years: 3, rf: 0.065 });
  assert.ok(m.enough && m.full);
  const sl = fund.filter((p) => p.t >= m.from);
  near(m.cagr, Math.pow(sl.at(-1).nav / sl[0].nav, 365.25 * DAY / (sl.at(-1).t - sl[0].t)) - 1, 1e-9);
  near(m.beta, 1.2, 0.15);
  assert.ok(m.alpha > 0 && m.sharpe > 0 && m.sortino > 0);
  assert.ok(m.maxDrawdown < 0 && m.maxDrawdown > -0.2);
  assert.ok(m.consistency > 0.5);
  assert.ok(m.upCapture > 1 && m.downCapture > 1);
  const self = fundMetrics(bench, bench, { years: 3 });
  near(self.beta, 1, 1e-9); near(self.alpha, 0, 1e-9);
  assert.equal(fundMetrics(fund.slice(-10), bench).enough, false);
  assert.equal(fundMetrics(fund.slice(-400), bench, { years: 3 }).full, false);
  assert.equal(monthlyReturns(series(() => 1, { from: Date.UTC(2026, 0, 1), to: Date.UTC(2026, 2, 31) })).length, 2);
  near(maxDrawdown([{ nav: 100 }, { nav: 120 }, { nav: 90 }, { nav: 130 }]), -0.25);
});

test('scorecard: per-metric 0–100 scaling, direction, weights, missing values', () => {
  const rows = [{ id: 'a', values: { sharpe: 1.2, ter: 0.5 } }, { id: 'b', values: { sharpe: 0.8, ter: 1.0 } }, { id: 'c', values: { sharpe: 1.0 } }];
  const s = scoreFunds(rows, { sharpe: 1, ter: 1 }, SCORE_METRICS.filter((m) => ['sharpe', 'ter'].includes(m.key)));
  assert.deepEqual(s.map((x) => Math.round(x.score)), [100, 0, 50]);
  assert.equal(s[2].coverage, 0.5); // no TER: scored on Sharpe alone
  const flat = scoreFunds([{ id: 'a', values: { sharpe: 1 } }, { id: 'b', values: { sharpe: 1 } }], { sharpe: 1 }, SCORE_METRICS.filter((m) => m.key === 'sharpe'));
  assert.deepEqual(flat.map((x) => x.score), [50, 50]);
  const v = validateScorecard({ candidates: [{ schemeCode: '154453', schemeName: 'Helios Flexi Cap' }], anchors: [{ schemeCode: 122639 }], weights: { sharpe: 30, bogus: 5 }, manual: { 154453: { aum: '3200', junk: 1 } }, years: 5, rf: '7' });
  assert.deepEqual(v, { candidates: [{ schemeCode: '154453', schemeName: 'Helios Flexi Cap' }], anchors: [{ schemeCode: '122639', schemeName: '' }], weights: { sharpe: 30 }, manual: { 154453: { aum: 3200 } }, years: 5, rf: 7 });
  assert.throws(() => validateScorecard({ weights: { sharpe: 300 } }), /0–100/);
});

// ---------- STP ----------
test('STP: fixed monthly transfers, last sweeps the rest; exit load inside the load period', () => {
  const p = planStp({ lumpsum: 600000, months: 6, startDate: '2026-12-01', firstAfterDays: 7, annualReturn: 7, exitLoadPct: 0.25, exitLoadDays: 30 });
  assert.equal(p.rows.length, 6);
  assert.deepEqual(p.rows.map((r) => r.date), ['2026-12-08', '2027-01-08', '2027-02-08', '2027-03-08', '2027-04-08', '2027-05-08']);
  for (const r of p.rows.slice(0, 5)) near(r.gross, 100000, 1e-6);
  assert.ok(p.rows[5].gross > 100000); // the last transfer carries the growth
  assert.ok(p.rows[0].load > 0 && p.rows.slice(1).every((r) => r.load === 0));
  near(p.rows.reduce((a, r) => a + r.units, 0), 600000, 1e-6); // every unit redeemed
  assert.ok(p.rows.every((r) => r.kind === 'STCG'));
  // STCG at 20% + 4% cess on the gains, split across the financial years.
  assert.deepEqual(p.years.map((y) => y.fy), ['2026-27', '2027-28']);
  near(p.totals.tax, p.rows.reduce((a, r) => a + Math.max(0, r.gain), 0) * 0.208, 1e-6);
  assert.ok(p.totals.taxPct > 0 && p.totals.taxPct < 1);
});

test('STP: transfers after 12 months are long-term, with the ₹1.25 lakh exemption per year', () => {
  const p = planStp({ lumpsum: 10000000, months: 18, startDate: '2026-04-01', firstAfterDays: 30, annualReturn: 7, exitLoadPct: 0 });
  const lt = p.rows.filter((r) => r.kind === 'LTCG');
  assert.ok(lt.length > 0 && lt[0].date > '2027-04-01');
  const y = p.years.find((x) => x.fy === '2027-28');
  near(y.ltcgTaxable, Math.max(0, y.ltcg - 125000), 1e-6);
  // Other long-term gains already used part of this year's exemption.
  const q = planStp({ lumpsum: 10000000, months: 18, startDate: '2026-04-01', annualReturn: 7, otherLtcg: 100000 });
  assert.equal(q.years[0].ltcgTaxable, 0); // first year has only short-term gains
  assert.equal(financialYear(Date.UTC(2027, 2, 31)), '2026-27');
  assert.equal(financialYear(Date.UTC(2027, 3, 1)), '2027-28');
  assert.throws(() => validateStp({ lumpsum: 10, startDate: '2026-01-01' }), /Lump sum/);
  assert.throws(() => validateStp({ lumpsum: 100000 }), /date/);
});
