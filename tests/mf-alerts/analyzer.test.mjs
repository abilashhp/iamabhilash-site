// Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  navSeries, rollingReturns, rollingStats, blendRolling, parseCsv, parseTerCsv, normFundName, matchTer, expenseDrag,
  isEquityIsin, detectHoldingsTable, detectPortfolioMonth, extractHoldings, validateHoldings, equityWeights, sectorWeights,
  combineWeights, overlap, validateAnalyzerSettings, splitFundName, nameScore, canonicalSector, matchSheet, confidentMatch, sheetTitles,
} from '../../mf-alerts/analyzer.js';

const DAY = 86400000;
const ddmmyyyy = (t) => { const d = new Date(t); return `${String(d.getUTCDate()).padStart(2, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${d.getUTCFullYear()}`; };
const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} ≈ ${b}`);
// Weekday NAVs growing at `rate` a year, newest first like mfapi.
function weekdayHistory(rate, { from = Date.UTC(2018, 0, 1), to = Date.UTC(2026, 10, 27), start = 10 } = {}) {
  const out = [];
  for (let t = from; t <= to; t += DAY) {
    const wd = new Date(t).getUTCDay();
    if (wd === 0 || wd === 6) continue;
    out.push({ date: ddmmyyyy(t), nav: String(start * Math.pow(1 + rate, (t - from) / (365.25 * DAY))) });
  }
  return out.reverse();
}

// ---------- NAV series & rolling returns ----------
test('NAV series: oldest first, one point per date, bad points dropped', () => {
  const s = navSeries([{ date: '03-01-2026', nav: '12' }, { date: '01-01-2026', nav: '10' }, { date: 'x', nav: '1' }, { date: '02-01-2026', nav: 'N.A.' }, { date: '01-01-2026', nav: '10' }]);
  assert.deepEqual(s.map((p) => p.nav), [10, 12]);
});

test('rolling CAGR: same calendar date N years back, last NAV on or before it, over exactly N years', () => {
  const s = navSeries(weekdayHistory(0.12));
  for (const years of [1, 3, 5]) {
    const r = rollingReturns(s, years);
    assert.ok(r.length > 100);
    for (const p of r) {
      const end = new Date(p.t);
      const start = Date.UTC(end.getUTCFullYear() - years, end.getUTCMonth(), Math.min(end.getUTCDate(), 28 + (end.getUTCMonth() === 1 ? 0 : 3)));
      const base = s.filter((q) => q.t <= start).pop();
      near(p.r, Math.pow(s.find((q) => q.t === p.t).nav / base.nav, 1 / years) - 1, 1e-12);
    }
  }
  // A gap longer than maxGapDays (fund paused) yields no window there.
  const gappy = s.filter((p) => p.t < Date.UTC(2019, 0, 1) || p.t > Date.UTC(2019, 2, 1));
  const r1 = rollingReturns(gappy, 1);
  assert.ok(!r1.some((p) => p.t > Date.UTC(2020, 0, 8) && p.t < Date.UTC(2020, 1, 25)));
  assert.deepEqual(rollingReturns(s.slice(0, 100), 1), []);
});

test('rolling CAGR uses the anniversary NAV itself, not the trading day before (March 2020)', () => {
  // ICICI Prudential Large Cap Direct (AMFI): 34.43 on Fri 20-Mar-2020, 30.12 on Mon 23-Mar-2020.
  const s = navSeries([
    { date: '20-03-2020', nav: '34.43' }, { date: '23-03-2020', nav: '30.12' },
    { date: '22-03-2021', nav: '50.10' }, { date: '23-03-2021', nav: '50.00' },
    { date: '01-03-2024', nav: '80' }, { date: '01-03-2025', nav: '88' }, // a Saturday: no NAV that day
    { date: '28-02-2023', nav: '60' }, { date: '29-02-2024', nav: '66' },
  ]);
  const r = new Map(rollingReturns(s, 1).map((p) => [new Date(p.t).toISOString().slice(0, 10), p.r]));
  near(r.get('2021-03-23'), 50 / 30.12 - 1, 1e-12); // was 50 / 34.43 - 1 with a 365.25-day step: ~21 points lower
  near(r.get('2024-02-29'), 66 / 60 - 1, 1e-12);    // 29 Feb starts on 28 Feb
  near(r.get('2025-03-01'), 88 / 80 - 1, 1e-12);
});

test('rolling stats: spread, share positive, share beating a benchmark on the same dates', () => {
  const fund = [{ t: 1, r: -0.05 }, { t: 2, r: 0.1 }, { t: 3, r: 0.2 }, { t: 4, r: 0.3 }];
  const bench = [{ t: 2, r: 0.12 }, { t: 3, r: 0.1 }, { t: 4, r: 0.1 }];
  const st = rollingStats(fund, { benchmark: bench });
  assert.deepEqual([st.n, st.min, st.max, st.latest], [4, -0.05, 0.3, 0.3]);
  near(st.median, 0.15);
  assert.equal(st.positive, 0.75);
  assert.equal(st.compared, 3);
  near(st.beat, 2 / 3);
  assert.equal(rollingStats(fund, { from: 3 }).n, 2);
  assert.equal(rollingStats([], {}), null);
});

test('a blend is the weighted mean on dates every fund has', () => {
  const b = blendRolling([[{ t: 1, r: 0.1 }, { t: 2, r: 0.2 }], [{ t: 2, r: 0.4 }]], [3, 1]);
  assert.equal(b.length, 1);
  near(b[0].r, 0.25);
  assert.deepEqual(blendRolling([], []), []);
});

// ---------- TER ----------
const TER_CSV = `"NSDL Scheme Code","Scheme Name","Regular Plan - Base Expense Ratio (BER) (%)","Regular Plan - Total TER (%)","Direct Plan - Base Expense Ratio (BER) (%)","Direct Plan - Total TER (%)"\r
"PPFA/O/E/FCF/13/04/0001","Parag Parikh Flexi Cap Fund",1.04,1.29,0.52,0.68\r
"ICIC/O/E/VAF/04/06/0025","ICICI Prudential Value Fund (Erstwhile Value Discovery Fund)",1.18,1.51,0.79,1.06\r
"SBIM/O/E/SCF/09/08/0033","SBI Small Cap Fund",1.28,1.58,0.62,0.81\r
"SBIM/O/E/SCF/09/08/0099","SBI Flexicap Fund",1.6,1.7,0.8,0.9\r
"HDFC/O/E/FCF/01/01/0001","HDFC Flexi Cap Fund",1.4,1.5,0.7,0.77\r
"QUAN/O/E/ELS/01/01/0001","Quantum ELSS Tax Saver Fund, ""Direct""",1,1.2,0.5,0.6\r
`;
test('CSV and TER file parsing', () => {
  assert.deepEqual(parseCsv('a,"b,c","d ""e"""\n\n1,2,3'), [['a', 'b,c', 'd "e"'], ['1', '2', '3']]);
  const rows = parseTerCsv(TER_CSV);
  assert.equal(rows.length, 6);
  assert.deepEqual(rows[0], { code: 'PPFA/O/E/FCF/13/04/0001', name: 'Parag Parikh Flexi Cap Fund', direct: 0.68, regular: 1.29 });
  assert.throws(() => parseTerCsv('"a","b"\n1,2'), /Scheme Name/);
});

test('TER is matched by fund name, ignoring plan, "(erstwhile …)", case and punctuation', () => {
  const rows = parseTerCsv(TER_CSV);
  const m = (name) => { const x = matchTer(name, rows); return x && x.row.direct; };
  assert.equal(m('Parag Parikh Flexi Cap Fund - Direct Plan - Growth'), 0.68);
  assert.equal(m('ICICI Prudential Value Fund (erstwhile Value Discovery Fund) - Direct Plan - Growth'), 1.06);
  assert.equal(m('SBI SMALL CAP FUND - Direct Plan - Growth'), 0.81);
  assert.equal(m('Parag Parikh Flexi Cap Fund-Direct Plan-Growth'), 0.68);
  // Never across fund houses, and nothing when it isn't close.
  assert.equal(m('Kotak Flexicap Fund - Direct Plan - Growth'), null);
  assert.equal(m('HDFC Mid Cap Fund - Direct Plan - Growth'), null);
  assert.equal(normFundName('IDBI FLEXI CAP FUND Growth Direct'), 'idbi flexicap');
  assert.equal(normFundName('SBI Smallcap Fund'), normFundName('SBI SMALL CAP FUND - Direct Plan - Growth')); // spellings vary
});

test('expense drag', () => {
  const d = expenseDrag({ ter: 1, years: 10, amount: 100000, grossReturn: 0.12 });
  assert.equal(d.perLakhPerYear, 1000);
  near(d.gross, 100000 * 1.12 ** 10, 1e-6);
  near(d.net, 100000 * 1.11 ** 10, 1e-6);
  assert.ok(d.drag > 0);
});

// ---------- Holdings files ----------
test('equity ISINs: Indian equity shares and foreign listings only', () => {
  for (const ok of ['INE002A01018', 'INE040A01034', 'US0231351067', 'ine009a01021']) assert.ok(isEquityIsin(ok), ok);
  for (const no of ['INE002A07AB1', 'INF204K01EF9', 'IN0020230085', 'IN002025X256', 'INE00', '', 'TREPS']) assert.ok(!isEquityIsin(no), no);
});

// Shaped like a real AMC monthly disclosure sheet.
const SHEET = [
  ['XYZ Mutual Fund'],
  ['Portfolio Statement of XYZ Flexi Cap Fund as on 31-Oct-2026'],
  [],
  ['Name of the Instrument', 'ISIN', 'Industry / Rating', 'Quantity', 'Market value (Rs. in Lakhs)', '% to Net Assets'],
  ['Equity & Equity related'],
  ['HDFC Bank Limited', 'INE040A01034', 'Banks', 1000, 1700.5, '8.25%'],
  ['Reliance Industries Limited', 'INE002A01018', 'Petroleum Products', 800, 1200, 6.1],
  ['Amazon.com Inc', 'US0231351067', 'Retailing', 10, 300, 1.5],
  ['HDFC Bank Limited', 'INE040A01034', 'Banks', 10, 20, 0.25],
  ['Sub Total', '', '', '', 3220.5, 16.1],
  ['Debt Instruments'],
  ['7.1% GOI 2034', 'IN0020240019', 'SOVEREIGN', 1, 500, 2.4],
  ['NCD XYZ Ltd', 'INE123X07012', 'CRISIL AAA', 1, 100, 0.5],
  ['TREPS', '', '', '', 50, 0.3],
  ['Grand Total', '', '', '', 9999, 100],
];
test('a holdings sheet: header found by content, equity rows kept, duplicates summed', () => {
  const t = detectHoldingsTable(SHEET);
  assert.deepEqual(t, { headerRow: 3, cols: { name: 0, isin: 1, industry: 2, pct: 5 } });
  assert.equal(detectPortfolioMonth(SHEET), '2026-10');
  const x = extractHoldings(SHEET, t);
  assert.deepEqual(x.holdings.map((h) => [h.isin, h.pct]), [['INE040A01034', 8.5], ['INE002A01018', 6.1], ['US0231351067', 1.5]]);
  assert.equal(x.holdings[0].industry, 'Banks');
  assert.equal(x.equityPct, 16.1);
  assert.equal(x.skipped, 2); // the G-sec and the NCD
  // Weights given as fractions are scaled to percentages.
  const frac = SHEET.map((r, i) => (i >= 5 && typeof r[5] === 'number' ? [...r.slice(0, 5), r[5] / 100] : i === 5 ? [...r.slice(0, 5), 0.0825] : r));
  assert.equal(extractHoldings(frac, t).holdings[1].pct, 6.1);
  assert.equal(detectHoldingsTable([['a', 'b'], ['c']]), null);
  assert.throws(() => extractHoldings(SHEET, { headerRow: 3, cols: { name: 0, isin: -1, industry: 2, pct: 5 } }), /ISIN/);
  assert.equal(detectPortfolioMonth([['as of October 31, 2026']]), '2026-10');
  assert.equal(detectPortfolioMonth([['Portfolio as on 30.09.2026']]), '2026-09');
  assert.equal(detectPortfolioMonth([['nothing here']]), '');
});

test('saved holdings are validated', () => {
  const h = (o = {}) => ({ month: '2026-10', holdings: [{ isin: 'INE040A01034', name: 'HDFC Bank', industry: 'Banks', pct: 8.5 }], ...o });
  assert.equal(validateHoldings(h()).holdings[0].isin, 'INE040A01034');
  assert.throws(() => validateHoldings(h({ month: '10-2026' })), /2026-10/);
  assert.throws(() => validateHoldings(h({ holdings: [] })), /No equity holdings/);
  assert.throws(() => validateHoldings(h({ holdings: [{ isin: 'INF204K01EF9', pct: 1 }] })), /equity ISIN/);
  assert.throws(() => validateHoldings(h({ holdings: [{ isin: 'INE040A01034', pct: 0 }] })), /between 0 and 100/);
  assert.throws(() => validateHoldings(h({ holdings: [{ isin: 'INE040A01034', pct: 60 }, { isin: 'INE002A01018', pct: 60 }] })), /over 100%/);
});

// ---------- Overlap ----------
test('overlap is Σ min of equity weights; sectors compare case-insensitively', () => {
  const a = equityWeights([{ isin: 'A', pct: 30 }, { isin: 'B', pct: 30 }, { isin: 'C', pct: 20 }]); // 80% equity -> rescaled
  near(a.get('A'), 37.5);
  const b = equityWeights([{ isin: 'A', pct: 50 }, { isin: 'D', pct: 50 }]);
  const o = overlap(a, b);
  near(o.pct, 37.5);
  assert.deepEqual(o.common.map((c) => c.key), ['A']);
  near(overlap(a, a).pct, 100);
  assert.equal(overlap(a, new Map()).pct, 0);

  const s = sectorWeights([{ industry: 'Banks', pct: 10 }, { industry: 'BANKS', pct: 10 }, { industry: 'IT - Software', pct: 20 }, { industry: '', pct: 10 }]);
  assert.deepEqual([...s.keys()], ['Banks', 'IT - Software', 'Unclassified']);
  near(s.get('Banks'), 40);

  const c = combineWeights([new Map([['A', 100]]), new Map([['B', 100]])], [3, 1]);
  assert.deepEqual([...c.entries()], [['A', 75], ['B', 25]]);
});

// ---------- Settings ----------
test('analyzer settings are validated', () => {
  const ok = validateAnalyzerSettings({ portfolioId: 'abc-123456', candidates: [{ schemeCode: 122639, schemeName: 'PPFAS' }], weights: { 122639: '25', 125497: '' }, terOverrides: { 122639: 0.7 } });
  assert.deepEqual(ok, { portfolioId: 'abc-123456', candidates: [{ schemeCode: '122639', schemeName: 'PPFAS' }], weights: { 122639: 25 }, terOverrides: { 122639: 0.7 } });
  assert.throws(() => validateAnalyzerSettings({ candidates: [{ schemeCode: 'x' }] }), /scheme code/);
  assert.throws(() => validateAnalyzerSettings({ candidates: [{ schemeCode: '1234' }, { schemeCode: '1234' }] }), /twice/);
  assert.throws(() => validateAnalyzerSettings({ candidates: Array.from({ length: 9 }, (_, i) => ({ schemeCode: String(1000 + i) })) }), /At most 8/);
  assert.throws(() => validateAnalyzerSettings({ weights: { 1234: 120 } }), /between 0 and 100/);
  assert.throws(() => validateAnalyzerSettings({ terOverrides: { 1234: 9 } }), /between 0 and 5/);
  assert.equal(validateAnalyzerSettings({ portfolioId: 'bad id' }).portfolioId, null);
});

test('short fund names', () => {
  assert.deepEqual(splitFundName('Parag Parikh Flexi Cap Fund - Direct Plan - Growth'), { main: 'Parag Parikh Flexi Cap Fund', plan: 'Direct · Growth' });
  assert.deepEqual(splitFundName('ICICI Prudential Value Fund (erstwhile Value Discovery Fund) - Direct Plan - Growth'), { main: 'ICICI Prudential Value Fund', plan: 'Direct · Growth' });
  assert.deepEqual(splitFundName('SBI SMALL CAP FUND - Direct Plan - Growth'), { main: 'SBI Small Cap Fund', plan: 'Direct · Growth' });
  assert.deepEqual(splitFundName('IDBI FLEXI CAP FUND Growth Direct'), { main: 'IDBI Flexi Cap Fund', plan: 'Direct · Growth' });
  assert.deepEqual(splitFundName('Tata Contra Fund -Direct Plan Growth'), { main: 'Tata Contra Fund', plan: 'Direct · Growth' });
});

test('name similarity and picking a sheet, including code-named sheets listed on an index sheet', () => {
  assert.equal(nameScore('Mirae Asset Large Cap Fund', 'Mirae Asset Large Cap Fund - Direct Plan - Growth'), 1);
  assert.ok(nameScore('Mirae Asset Large Cap Fund', 'Mirae Asset Large & Midcap Fund - Direct Plan - Growth') < 0.9);
  const table = (title) => [[title], ['Name of the Instrument', 'ISIN', 'Industry', '% to NAV'], ...['INE040A01034', 'INE002A01018', 'INE009A01021', 'INE467B01029', 'INE154A01025'].map((i) => ['x', i, 'Banks', 2])];
  const sheets = [
    { name: 'Index', rows: [['Code', 'Sheet', 'Scheme Name'], ['346', 'SSCF', 'SBI Smallcap Fund'], ['018', 'SLTEF', 'SBI ELSS Tax Saver Fund (Erstwhile known as SBI Long Term Equity Fund)']] },
    { name: 'SSCF', rows: table('SBI Mutual Fund') },
    { name: 'SLTEF', rows: table('SBI Mutual Fund') },
    { name: 'SLDF', rows: table('SBI Long Duration Fund (An open ended debt scheme)') },
  ];
  assert.deepEqual(sheetTitles(sheets)[1], ['SBI Mutual Fund', 'SBI Smallcap Fund']);
  const small = matchSheet(sheets, 'SBI SMALL CAP FUND - Direct Plan - Growth');
  assert.equal(sheets[small.index].name, 'SSCF');
  assert.equal(small.score, 1);
  assert.equal(sheets[matchSheet(sheets, 'SBI Long Term Equity Fund - Direct Plan - Growth').index].name, 'SLTEF'); // former name
  const extract = { holdings: Array(5).fill({}), equityPct: 10 };
  assert.ok(confidentMatch({ score: 1, margin: 0 }, extract));
  assert.ok(confidentMatch({ score: 0.92, margin: 0.3 }, extract));
  assert.ok(!confidentMatch({ score: 0.92, margin: 0.1 }, extract));
  assert.ok(!confidentMatch({ score: 0.86, margin: 0.5 }, extract));
  assert.ok(!confidentMatch({ score: 1, margin: 1 }, { holdings: [], equityPct: 0 }));
});

test('weights over 100% (another table reusing the column) are ignored', () => {
  const rows = [['Name', 'ISIN', 'Industry', '% to Net Assets'], ['A', 'INE040A01034', 'Banks', 0.5], ['B', 'INE002A01018', 'Oil', 0.4], ['Written off', 'INE975G08140', '', 372.15]];
  const x = extractHoldings(rows, detectHoldingsTable(rows));
  assert.deepEqual(x.holdings.map((h) => h.pct), [50, 40]);
});

test('industry names from different AMCs fold into AMFI\'s', () => {
  assert.equal(canonicalSector('Computer Software: Programming, Consultancy and Related Activities'), 'IT - Software');
  assert.equal(canonicalSector('IT - Software'), 'IT - Software');
  assert.equal(canonicalSector('Banks'), 'Banks');
  assert.equal(canonicalSector('Auto Components'), 'Auto Components');
  assert.equal(canonicalSector('Movies & Entertainment ##'), 'Movies & Entertainment');
  assert.equal(canonicalSector(''), 'Unclassified');
  assert.equal(canonicalSector('Diversified FMCG'), 'Diversified FMCG');
});
