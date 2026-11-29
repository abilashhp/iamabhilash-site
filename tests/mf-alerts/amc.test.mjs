// Run: npm test
// AMC adapters against canned pages shaped like the real ones (Nov 2026).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AMCS, adapterFor, unsupportedReason, allowedFileUrl, downloadFile } from '../../mf-alerts/amc.js';
import { monthFromText } from '../../mf-alerts/analyzer.js';

const amc = (id) => AMCS.find((a) => a.id === id);
const page = (html, init = {}) => new Response(html, { headers: { 'content-type': 'text/html' }, ...init });
function fakeFetch(routes) {
  const calls = [];
  const impl = async (url, init = {}) => {
    calls.push([init.method || 'GET', url]);
    for (const [re, handler] of routes) if (re.test(url)) return handler(url, init);
    return new Response('not found', { status: 404 });
  };
  return { impl, calls };
}

test('dates in AMC file names and titles', () => {
  assert.equal(monthFromText('PPFAS_Monthly_Portfolio_Report_October_31_2026.xls'), '2026-10');
  assert.equal(monthFromText('NIMF-MONTHLY-PORTFOLIO-31-Oct-26.xls'), '2026-10');
  assert.equal(monthFromText('dsp-monthend-portfolio-as-on-31-october-2026.zip'), '2026-10');
  assert.equal(monthFromText('monthend-portfolios_31_july_2026.zip'), '2026-07');
  assert.equal(monthFromText('Portfolio Details as on 31st October 2026 for Mirae Asset Large Cap Fund'), '2026-10');
  assert.equal(monthFromText('nothing'), '');
});

test('fund houses map to adapters; the rest get a reason', () => {
  assert.equal(adapterFor('PPFAS Mutual Fund').id, 'ppfas');
  assert.equal(adapterFor('SBI Mutual Fund').id, 'sbi');
  assert.equal(adapterFor('Nippon India Mutual Fund').id, 'nippon');
  assert.equal(adapterFor('DSP Mutual Fund').id, 'dsp');
  assert.equal(adapterFor('Mirae Asset Mutual Fund').id, 'mirae');
  assert.equal(adapterFor('HDFC Mutual Fund'), null);
  assert.match(unsupportedReason('HDFC Mutual Fund'), /blocks automated downloads/);
  assert.match(unsupportedReason('Kotak Mahindra Mutual Fund'), /isn't set up for Kotak/);
});

test('PPFAS, Nippon and DSP: newest monthly file from the downloads page', async () => {
  const { impl } = fakeFetch([
    [/ppfas\.com\/downloads/, () => page(`<a href="/downloads/portfolio-disclosure/2026/PPFAS_Monthly_Portfolio_Report_September_30_2026.xls?1">Sep</a>
      <a href="/downloads/portfolio-disclosure/2026/PPFAS_Monthly_Portfolio_Report_October_31_2026.xls?09112026">Oct</a>
      <a href="/downloads/portfolio-disclosure/2026/PPFCF_PPFAS_Monthly_Portfolio_Report_October_31_2026.xlsx">one scheme</a>`)],
    [/nipponindiaim/, () => page(`<a href="/InvestorServices/FactsheetsDocuments/NIMF-FORTNIGHTLY-PORTFOLIO-15-Nov-26.xls">f</a>
      <a href="/InvestorServices/FactsheetsDocuments/NIMF-MONTHLY-PORTFOLIO-30-Sep-26.xls">s</a><a href="/InvestorServices/FactsheetsDocuments/NIMF-MONTHLY-PORTFOLIO-31-Oct-26.xls">o</a>`)],
    [/dspim/, () => page(`<a href="https://www.dspim.com/media/pages/x/1/dsp-isin-debt-portfolio-as-on-31-oct-2026.xlsx">d</a>
      <a href="https://www.dspim.com/media/pages/x/2/dsp-monthend-portfolio-as-on-31-october-2026.zip">o</a><a href="https://www.dspim.com/media/pages/x/3/monthend-portfolios_31_july_2026.zip">j</a>`)],
  ]);
  assert.deepEqual(await amc('ppfas').latest(impl), [{ url: 'https://amc.ppfas.com/downloads/portfolio-disclosure/2026/PPFAS_Monthly_Portfolio_Report_October_31_2026.xls?09112026', month: '2026-10', kind: 'workbook' }]);
  assert.deepEqual(await amc('nippon').latest(impl), [{ url: 'https://mf.nipponindiaim.com/InvestorServices/FactsheetsDocuments/NIMF-MONTHLY-PORTFOLIO-31-Oct-26.xls', month: '2026-10', kind: 'workbook' }]);
  assert.deepEqual(await amc('dsp').latest(impl), [{ url: 'https://www.dspim.com/media/pages/x/2/dsp-monthend-portfolio-as-on-31-october-2026.zip', month: '2026-10', kind: 'zip', member: 'equity' }]);
});

test('SBI: tries the predictable file for recent month-ends, newest first', async () => {
  const { impl, calls } = fakeFetch([
    [/as-on-31st-october-2026\.xlsx$/, () => new Response(null, { headers: { 'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' } })],
    [/sbimf/, () => page('<html>not found page</html>')], // their 404s are web pages
  ]);
  const files = await amc('sbi').latest(impl, new Date(Date.UTC(2026, 11, 3)));
  assert.deepEqual(calls.map((c) => c[1].split('as-on-')[1]), ['30th-november-2026.xlsx', '31st-october-2026.xlsx']);
  assert.deepEqual(files, [{ url: 'https://www.sbimf.com/docs/default-source/scheme-portfolios/all-schemes-monthly-portfolio---as-on-31st-october-2026.xlsx', month: '2026-10', kind: 'workbook' }]);
  const none = await amc('sbi').latest(fakeFetch([]).impl, new Date(Date.UTC(2026, 2, 5)));
  assert.deepEqual(none, []);
});

test('Mirae Asset: one file per scheme from its downloads service, newest month only', async () => {
  const { impl, calls } = fakeFetch([[/GetDownloadsData/, () => new Response(JSON.stringify({ Data: [
    { Title: 'Portfolio Details as on 31st October 2026 for Mirae Asset Large Cap Fund', URL: '/docs/default-source/portfolios/lcf_oct2026.xlsx' },
    { Title: 'Portfolio Details as on 31st October 2026 for Mirae Asset ELSS Tax Saver Fund', URL: '/docs/default-source/portfolios/tsf_oct2026.xlsx' },
    { Title: 'Portfolio Details as on 30th September 2026 for Mirae Asset Large Cap Fund', URL: '/docs/default-source/portfolios/lcf_sep2026.xlsx' },
  ] }))]]);
  const files = await amc('mirae').latest(impl);
  assert.equal(calls[0][0], 'POST');
  assert.deepEqual(files.map((f) => [f.title, f.url, f.month, f.kind]), [
    ['Mirae Asset Large Cap Fund', 'https://www.miraeassetmf.co.in/docs/default-source/portfolios/lcf_oct2026.xlsx', '2026-10', 'scheme'],
    ['Mirae Asset ELSS Tax Saver Fund', 'https://www.miraeassetmf.co.in/docs/default-source/portfolios/tsf_oct2026.xlsx', '2026-10', 'scheme'],
  ]);
  await assert.rejects(amc('mirae').latest(fakeFetch([[/GetDownloadsData/, () => page('<html>')]]).impl), /something other than its file list/);
});

test('files come only from the AMC\'s own hosts, and must be files', async () => {
  const ppfas = amc('ppfas');
  assert.ok(allowedFileUrl(ppfas, 'https://amc.ppfas.com/downloads/x.xls'));
  for (const bad of ['http://amc.ppfas.com/x.xls', 'https://evil.example/x.xls', 'https://amc.ppfas.com.evil.example/x.xls', 'https://user:pw@amc.ppfas.com/x.xls', 'file:///etc/passwd', 'not a url']) {
    assert.ok(!allowedFileUrl(ppfas, bad), bad);
  }
  await assert.rejects(downloadFile(ppfas, 'https://169.254.169.254/latest', fakeFetch([]).impl), /not on the fund house/);
  const bytes = new Uint8Array([0x50, 0x4b, 3, 4]);
  const ok = fakeFetch([[/x\.xls/, () => new Response(bytes, { headers: { 'content-type': 'application/vnd.ms-excel' } })]]);
  assert.deepEqual(new Uint8Array(await downloadFile(ppfas, 'https://amc.ppfas.com/x.xls', ok.impl)), bytes);
  await assert.rejects(downloadFile(ppfas, 'https://amc.ppfas.com/x.xls', fakeFetch([[/x\.xls/, () => page('<html>login</html>')]]).impl), /web page instead/);
  await assert.rejects(downloadFile(ppfas, 'https://amc.ppfas.com/x.xls', fakeFetch([[/x\.xls/, () => new Response('x', { headers: { 'content-length': String(30 * 1024 * 1024) } })]]).impl), /too large/);
});
