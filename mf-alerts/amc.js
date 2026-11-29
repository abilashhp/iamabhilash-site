// Fetching AMC monthly portfolio disclosures for the analyzer's "Fetch from AMC
// websites" button. Each fund house publishes its own files in its own way, so
// each supported AMC has a small adapter that finds the latest month's file(s).
// Files are fetched server-side (AMC sites don't allow cross-origin reads) only
// from that AMC's own host, and parsed in the browser like a manual upload.
//
// Only AMCs that publish openly are supported. Sites that block automated
// requests are left to manual upload rather than worked around.

import { monthFromText } from './analyzer.js';

const UA = 'Mozilla/5.0 (compatible; mf-analyzer/1.0; personal portfolio tool)';
const MONTH_NAMES = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
export const MAX_FILE_BYTES = 25 * 1024 * 1024;

async function getText(fetchImpl, url, init = {}) {
  const res = await fetchImpl(url, { ...init, headers: { 'user-agent': UA, ...(init.headers || {}) }, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`${new URL(url).hostname} answered HTTP ${res.status}`);
  return res.text();
}
// Every href in an HTML page, resolved against the page URL.
function hrefs(html, base) {
  const out = [];
  for (const m of html.matchAll(/href\s*=\s*["']([^"']+)["']/gi)) {
    try { out.push(new URL(m[1].replace(/&amp;/g, '&'), base).href); } catch { /* not a URL */ }
  }
  return out;
}
// The newest month among candidates [{ url, month, … }].
const newest = (files) => {
  const ok = files.filter((f) => f.month);
  if (!ok.length) return [];
  const m = ok.reduce((a, f) => (f.month > a ? f.month : a), '');
  return ok.filter((f) => f.month === m);
};
// The last few month-ends before `now`, newest first: [{ y, m (1-12), d }].
function recentMonthEnds(now, count = 3) {
  const out = [];
  for (let k = 1; k <= count; k++) {
    const first = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - k + 1, 1));
    const last = new Date(first.getTime() - 86400000);
    out.push({ y: last.getUTCFullYear(), m: last.getUTCMonth() + 1, d: last.getUTCDate() });
  }
  return out;
}
const ordinal = (d) => `${d}${d % 10 === 1 && d !== 11 ? 'st' : d % 10 === 2 && d !== 12 ? 'nd' : d % 10 === 3 && d !== 13 ? 'rd' : 'th'}`;

// kind: 'workbook' (one file, a sheet per scheme), 'zip' (an archive of
// workbooks; `member` picks the entries) or 'scheme' (one file per scheme,
// with the scheme's name in `title`).
export const AMCS = [
  {
    id: 'ppfas', name: 'PPFAS', house: /^ppfas\b/i, hosts: ['amc.ppfas.com'],
    async latest(fetchImpl) {
      const page = 'https://amc.ppfas.com/downloads/portfolio-disclosure/';
      const files = hrefs(await getText(fetchImpl, page), page)
        .filter((u) => /\/PPFAS_Monthly_Portfolio_Report_[A-Za-z]+_\d{1,2}_\d{4}\.xlsx?(\?|$)/i.test(u))
        .map((url) => ({ url, month: monthFromText(decodeURIComponent(url.split('/').pop().split('?')[0])), kind: 'workbook' }));
      return newest(files).slice(0, 1);
    },
  },
  {
    // The downloads page is built by JavaScript, but the all-schemes file sits at a predictable path.
    id: 'sbi', name: 'SBI', house: /^sbi mutual fund/i, hosts: ['www.sbimf.com'],
    async latest(fetchImpl, now = new Date()) {
      for (const { y, m, d } of recentMonthEnds(now)) {
        const url = `https://www.sbimf.com/docs/default-source/scheme-portfolios/all-schemes-monthly-portfolio---as-on-${ordinal(d)}-${MONTH_NAMES[m - 1]}-${y}.xlsx`;
        const res = await fetchImpl(url, { method: 'HEAD', headers: { 'user-agent': UA }, signal: AbortSignal.timeout(20000) }).catch(() => null);
        if (res && res.ok && !/text\/html/i.test(res.headers.get('content-type') || '')) return [{ url, month: `${y}-${String(m).padStart(2, '0')}`, kind: 'workbook' }];
      }
      return [];
    },
  },
  {
    id: 'nippon', name: 'Nippon India', house: /^nippon india/i, hosts: ['mf.nipponindiaim.com'],
    async latest(fetchImpl) {
      const page = 'https://mf.nipponindiaim.com/investor-service/downloads/factsheet-portfolio-and-other-disclosures';
      const files = hrefs(await getText(fetchImpl, page), page)
        .filter((u) => /\/NIMF-MONTHLY-PORTFOLIO-\d{1,2}-[A-Za-z]{3}-\d{2,4}\.xlsx?(\?|$)/i.test(u))
        .map((url) => ({ url, month: monthFromText(url.split('/').pop().split('?')[0]), kind: 'workbook' }));
      return newest(files).slice(0, 1);
    },
  },
  {
    id: 'dsp', name: 'DSP', house: /^dsp\b/i, hosts: ['www.dspim.com'],
    async latest(fetchImpl) {
      const page = 'https://www.dspim.com/mandatory-disclosures/portfolio-disclosures';
      const files = hrefs(await getText(fetchImpl, page), page)
        .filter((u) => /month-?end-portfolios?[-_]/i.test(u) && /\.zip(\?|$)/i.test(u))
        .map((url) => ({ url, month: monthFromText(url.split('/').pop().split('?')[0]), kind: 'zip', member: 'equity' }));
      return newest(files).slice(0, 1);
    },
  },
  {
    id: 'mirae', name: 'Mirae Asset', house: /^mirae asset/i, hosts: ['www.miraeassetmf.co.in'],
    async latest(fetchImpl) {
      const text = await getText(fetchImpl, 'https://www.miraeassetmf.co.in/AjaxService/GetDownloadsData', {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8', 'x-requested-with': 'XMLHttpRequest' },
        body: JSON.stringify({ request: { modulename: 'portfolio_tab1', pgno: 1, pgsize: 250 } }),
      });
      let data;
      try { data = JSON.parse(text).Data; } catch { throw new Error('Mirae Asset returned something other than its file list'); }
      const files = (Array.isArray(data) ? data : []).filter((x) => x && x.URL && x.Title).map((x) => ({
        url: new URL(x.URL, 'https://www.miraeassetmf.co.in/').href,
        month: monthFromText(x.Title),
        title: String(x.Title).replace(/^.*?\bfor\s+/i, ''),
        kind: 'scheme',
      }));
      return newest(files);
    },
  },
];

// Fund houses we know can't be fetched, and why — shown to the user.
const UNSUPPORTED = [
  [/^hdfc mutual fund/i, "HDFC's website blocks automated downloads — upload the file yourself."],
];

export function adapterFor(house) {
  const h = String(house || '').trim();
  return AMCS.find((a) => a.house.test(h)) || null;
}
export function unsupportedReason(house) {
  const h = String(house || '').trim();
  const known = UNSUPPORTED.find(([re]) => re.test(h));
  return known ? known[1] : `Fetching isn't set up for ${h || 'this fund house'} yet — upload the file yourself.`;
}

// Only https URLs on the AMC's own hosts can be downloaded through us.
export function allowedFileUrl(amc, url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  return u.protocol === 'https:' && amc.hosts.includes(u.hostname) && !u.username && !u.password;
}

export async function downloadFile(amc, url, fetchImpl = fetch) {
  if (!allowedFileUrl(amc, url)) throw Object.assign(new Error('That file is not on the fund house\'s website.'), { status: 400 });
  const res = await fetchImpl(url, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw Object.assign(new Error(`${amc.name} answered HTTP ${res.status}`), { status: 502 });
  if (/text\/html/i.test(res.headers.get('content-type') || '')) throw Object.assign(new Error(`${amc.name} sent a web page instead of the file`), { status: 502 });
  const len = Number(res.headers.get('content-length') || 0);
  if (len > MAX_FILE_BYTES) throw Object.assign(new Error('File is too large.'), { status: 502 });
  const buf = await res.arrayBuffer();
  if (buf.byteLength > MAX_FILE_BYTES) throw Object.assign(new Error('File is too large.'), { status: 502 });
  return buf;
}
