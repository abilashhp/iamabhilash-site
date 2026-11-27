// Mutual fund drawdown alerts — logic shared by the scheduled Worker
// (mf-alerts/worker.js) and the site's API (functions/api/mf/[[route]].js).
//
// Rule: a fund's drawdown is how far its latest NAV sits below its highest NAV
// of the trailing 52 weeks. Alerts fire in steps of the portfolio's threshold
// (5% by default): at -5%, again at -10%, -15%…; a fund that recovers to less
// than one step down re-arms. NAVs come from mfapi.in (AMFI data).
//
// Rebound alerts (opt-in per portfolio, `reboundAlerts`): after a drawdown
// alert, the lowest NAV since that alert is the trough, and alerts fire as the
// fund climbs +5%, +10%… above it (same step). A new lower trough starts the
// steps again; the dip is over once the fund is back at its 52-week high.
//
// Each portfolio belongs to a signed-in user (auth.js) and alerts go only to
// that owner's address, sent from Gmail (mail.js). Owners whose access is
// revoked stop getting alerts.
//
// KV layout (binding MF_KV):
//   portfolios  [{ id, owner, name, thresholdPct, reboundAlerts, funds: [{ schemeCode, schemeName, tags? }] }]
//               (tags: the owner's own labels, e.g. ["Retirement", "SIP"]; omitted when none)
//               (funds sorted by name, which starts with the AMC, so they group by AMC)
//   state       { [portfolioId]: { [schemeCode]: { alertedStepPct, drawdownPct, peakNav, peakDate, latestDate, alertedAt,
//                                                  dipFrom, troughNav, troughDate, reboundAlertedStepPct } } }
//   lastRun     summary of the most recent scheduled or manual run

import { getAccess, hasAccess } from './auth.js';

export const DEFAULT_THRESHOLD = 5;
export const LOOKBACK_DAYS = 365;
export const LIMITS = { portfolios: 30, portfoliosPerUser: 10, fundsPerPortfolio: 40, distinctSchemes: 45, tagsPerFund: 8, tagLength: 24 };
const NAV_API = 'https://api.mfapi.in/mf/';
const DAY_MS = 86400000;

// mfapi dates are dd-mm-yyyy.
export function parseNavDate(s) {
  const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(s || '');
  return m ? Date.UTC(+m[3], +m[2] - 1, +m[1]) : NaN;
}

// history: mfapi `data`, newest first. The window is the LOOKBACK_DAYS before
// the latest NAV, so a fund with a stale feed is judged on its own last year.
export function drawdownFromHistory(history, lookbackDays = LOOKBACK_DAYS) {
  const points = [];
  for (const p of history || []) {
    const t = parseNavDate(p.date), nav = Number(p.nav);
    if (Number.isFinite(t) && Number.isFinite(nav) && nav > 0) points.push({ t, date: p.date, nav });
  }
  if (!points.length) return null;
  points.sort((a, b) => b.t - a.t);
  const latest = points[0];
  const from = latest.t - lookbackDays * DAY_MS;
  let peak = latest;
  for (const p of points) {
    if (p.t < from) break;
    if (p.nav > peak.nav) peak = p;
  }
  return {
    latestNav: latest.nav, latestDate: latest.date,
    peakNav: peak.nav, peakDate: peak.date,
    drawdownPct: (peak.nav - latest.nav) / peak.nav * 100,
    windowStart: points.filter((p) => p.t >= from).at(-1).date,
    points, // newest first; used for rebound troughs, not sent to the browser
  };
}

// The lowest NAV on or after the NAV date `fromDate` (dd-mm-yyyy); the most
// recent one wins a tie. null when there are no points that recent.
export function lowestSince(points, fromDate) {
  const from = parseNavDate(fromDate);
  let low = null;
  for (const p of points || []) {
    if (p.t < from) break;
    if (!low || p.nav < low.nav) low = p;
  }
  return low && { nav: low.nav, date: low.date };
}

const navDate = (t) => {
  const d = new Date(t);
  return `${String(d.getUTCDate()).padStart(2, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${d.getUTCFullYear()}`;
};

// 0 below one threshold step; 1 at ≥1 step (e.g. -5%), 2 at ≥2 steps (-10%)…
// The epsilon keeps an exact -10.000% from flooring to step 1 through float error.
export function alertLevel(drawdownPct, thresholdPct) {
  if (!(thresholdPct > 0) || !(drawdownPct > 0)) return 0;
  return Math.floor(drawdownPct / thresholdPct + 1e-9);
}

// navInfo: { [schemeCode]: drawdownFromHistory() result | { error } }.
// prevState: this portfolio's slice of the `state` key.
// Each alert row has kind 'drop' (fell past a step below the 52-week high) or
// 'rebound' (climbed a step above the trough since the last drop alert).
// staleBefore (ms): a fund whose latest NAV is older is flagged `stale` (scheme
// merged, closed or not updating) and never alerts; its state is left as it was.
export const STALE_DAYS = 30;
export function evaluatePortfolio(portfolio, navInfo, prevState = {}, now = new Date(), { staleBefore = null } = {}) {
  const threshold = portfolio.thresholdPct || DEFAULT_THRESHOLD;
  const rows = [], alerts = [], nextState = {};
  for (const fund of portfolio.funds) {
    const code = String(fund.schemeCode);
    const base = { schemeCode: fund.schemeCode, schemeName: fund.schemeName };
    const result = navInfo[code];
    const prev = prevState[code];
    if (!result || result.error) {
      rows.push({ ...base, error: (result && result.error) || 'no NAV data' });
      if (prev) nextState[code] = prev; // unknown today: keep what we knew
      continue;
    }
    const { points, ...info } = result;
    if (staleBefore !== null && parseNavDate(info.latestDate) < staleBefore) {
      rows.push({ ...base, ...info, stale: true, stepPct: 0, alertedStepPct: prev ? prev.alertedStepPct || 0 : 0, reboundPct: null, reboundStepPct: 0, reboundAlertedStepPct: 0, troughNav: null, troughDate: null });
      if (prev) nextState[code] = prev;
      continue;
    }
    // Steps are kept as percentages so changing the threshold doesn't misread
    // what was already alerted. The deepest step alerted stays until the fund
    // recovers to under one step down; partial recoveries don't re-alert.
    const stepPct = alertLevel(info.drawdownPct, threshold) * threshold;
    const alertedStepPct = prev ? prev.alertedStepPct || 0 : 0;
    const isAlert = stepPct > alertedStepPct;

    // Rebound: measured from the lowest NAV since the latest drop alert. State
    // from before rebounds existed has no dipFrom; the day before its alert is close enough.
    let dipFrom = prev && prev.dipFrom ? prev.dipFrom
      : prev && prev.alertedStepPct && prev.alertedAt ? navDate(Date.parse(prev.alertedAt) - DAY_MS) : null;
    if (isAlert) dipFrom = info.latestDate;
    // Back at its 52-week high: today's rebound still counts, then the dip is over.
    const dipOver = info.drawdownPct < 1e-9;
    let rebound = { reboundPct: null, reboundStepPct: 0, reboundAlertedStepPct: 0, troughNav: null, troughDate: null };
    let isRebound = false;
    if (dipFrom) {
      const trough = lowestSince(points, dipFrom) || { nav: info.latestNav, date: info.latestDate };
      const reboundPct = (info.latestNav - trough.nav) / trough.nav * 100;
      const reboundStepPct = alertLevel(reboundPct, threshold) * threshold;
      // A new dip or a new lower trough starts the rebound steps again.
      const sameTrough = prev && prev.dipFrom === dipFrom && prev.troughDate === trough.date;
      const reboundAlertedStepPct = sameTrough ? prev.reboundAlertedStepPct || 0 : 0;
      isRebound = !!portfolio.reboundAlerts && reboundStepPct > reboundAlertedStepPct;
      rebound = { reboundPct, reboundStepPct, reboundAlertedStepPct, troughNav: trough.nav, troughDate: trough.date };
    }

    const row = { ...base, ...info, stepPct, alertedStepPct, ...rebound };
    rows.push(row);
    if (isAlert) alerts.push({ ...row, kind: 'drop' });
    if (isRebound) alerts.push({ ...row, kind: 'rebound' });
    nextState[code] = {
      alertedStepPct: stepPct === 0 ? 0 : Math.max(stepPct, alertedStepPct),
      drawdownPct: +info.drawdownPct.toFixed(2), peakNav: info.peakNav, peakDate: info.peakDate, latestDate: info.latestDate,
      alertedAt: isAlert ? now.toISOString() : (stepPct ? prev.alertedAt : null),
      ...(dipOver ? { dipFrom: null, troughNav: null, troughDate: null, reboundAlertedStepPct: 0 } : {
        dipFrom, troughNav: rebound.troughNav, troughDate: rebound.troughDate,
        reboundAlertedStepPct: isRebound ? rebound.reboundStepPct : rebound.reboundAlertedStepPct,
      }),
    };
  }
  return { rows, alerts, nextState };
}

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);
const fmtNav = (n) => n.toFixed(4).replace(/0{1,2}$/, '');
const TD = 'padding:8px 10px;border-bottom:1px solid #e5e7eb;';
const TH = 'padding:8px 10px;';
const navCell = (nav, date) => `<td style="${TD}text-align:right;">${escapeHtml(fmtNav(nav))}<br><span style="color:#6b7280;font-size:12px;">${escapeHtml(date)}</span></td>`;
function htmlTable(title, heads, rows) {
  return `<p style="margin:16px 0 6px;font-size:14px;font-weight:700;">${escapeHtml(title)}</p>
  <table style="border-collapse:collapse;width:100%;font-size:14px;">
    <thead><tr style="background:#f3f4f6;text-align:left;">${heads.map((h, i) => `<th style="${TH}${i ? 'text-align:right;' : ''}">${h}</th>`).join('')}</tr></thead>
    <tbody>${rows}</tbody>
  </table>`;
}

const catText = (a) => (a.category ? ` (${a.category.label})` : '');
const catHtml = (a) => (a.category ? `<br><span style="color:#6b7280;font-size:12px;">${escapeHtml(a.category.label)}</span>` : '');

// alerts: evaluatePortfolio() alert rows, kind 'drop' or 'rebound'.
export function renderAlertEmail(portfolio, alerts, siteUrl) {
  const drops = alerts.filter((a) => a.kind !== 'rebound');
  const rebounds = alerts.filter((a) => a.kind === 'rebound');
  const n = alerts.length;
  let subject;
  if (n === 1 && drops.length) subject = `${drops[0].schemeName} is ${drops[0].drawdownPct.toFixed(1)}% below its 52-week high`;
  else if (n === 1) subject = `${rebounds[0].schemeName} is up ${rebounds[0].reboundPct.toFixed(1)}% from its recent low`;
  else if (!rebounds.length) subject = `${n} funds in "${portfolio.name}" fell past an alert step (worst: -${Math.max(...drops.map((a) => a.drawdownPct)).toFixed(1)}%)`;
  else if (!drops.length) subject = `${n} funds in "${portfolio.name}" rebounded past an alert step (best: +${Math.max(...rebounds.map((a) => a.reboundPct)).toFixed(1)}%)`;
  else subject = `"${portfolio.name}": ${drops.length} fund${drops.length > 1 ? 's' : ''} fell, ${rebounds.length} rebounded past an alert step`;

  const step = portfolio.thresholdPct;
  const textParts = [`Portfolio: ${portfolio.name}`];
  const htmlParts = [];
  if (drops.length) {
    textParts.push('Fell past an alert step:\n\n' + drops.map((a) =>
      `• ${a.schemeName}${catText(a)}\n  NAV ${fmtNav(a.latestNav)} on ${a.latestDate}, 52-week high ${fmtNav(a.peakNav)} on ${a.peakDate}`
      + `\n  Down ${a.drawdownPct.toFixed(2)}% (crossed -${a.stepPct}%)`).join('\n\n'));
    htmlParts.push(htmlTable('Fell past an alert step', ['Fund', 'Latest NAV', '52-week high', 'Down'], drops.map((a) => `
    <tr>
      <td style="${TD}">${escapeHtml(a.schemeName)}${catHtml(a)}</td>${navCell(a.latestNav, a.latestDate)}${navCell(a.peakNav, a.peakDate)}
      <td style="${TD}text-align:right;color:#b91c1c;font-weight:700;">-${escapeHtml(a.drawdownPct.toFixed(2))}%</td>
    </tr>`).join('')));
  }
  if (rebounds.length) {
    textParts.push('Rebounded from the low since its last fall alert:\n\n' + rebounds.map((a) =>
      `• ${a.schemeName}${catText(a)}\n  NAV ${fmtNav(a.latestNav)} on ${a.latestDate}, low ${fmtNav(a.troughNav)} on ${a.troughDate}`
      + `\n  Up ${a.reboundPct.toFixed(2)}% (crossed +${a.reboundStepPct}%), still ${a.drawdownPct.toFixed(2)}% below its 52-week high`).join('\n\n'));
    htmlParts.push(htmlTable('Rebounded from the low since its last fall alert', ['Fund', 'Latest NAV', 'Low since alert', 'Up', 'Below 52-wk high'], rebounds.map((a) => `
    <tr>
      <td style="${TD}">${escapeHtml(a.schemeName)}${catHtml(a)}</td>${navCell(a.latestNav, a.latestDate)}${navCell(a.troughNav, a.troughDate)}
      <td style="${TD}text-align:right;color:#15803d;font-weight:700;">+${escapeHtml(a.reboundPct.toFixed(2))}%</td>
      <td style="${TD}text-align:right;">-${escapeHtml(a.drawdownPct.toFixed(2))}%</td>
    </tr>`).join('')));
  }
  const footer = `You'll hear again only if a fund falls another ${step}% step, or recovers and falls back`
    + (portfolio.reboundAlerts ? `, and as it climbs each further ${step}% off its low.` : '.');
  const text = `${textParts.join('\n\n')}\n\n${footer}\nManage alerts: ${siteUrl}/tools/mf-alerts\n`;
  const html = `<div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;color:#111827;max-width:680px;">
  <p style="margin:0 0 4px;font-size:13px;color:#6b7280;">Portfolio</p>
  <h2 style="margin:0 0 4px;font-size:18px;">${escapeHtml(portfolio.name)}</h2>
  ${htmlParts.join('\n  ')}
  <p style="font-size:13px;color:#4b5563;margin:16px 0 4px;">${escapeHtml(footer)}</p>
  <p style="font-size:13px;margin:0;"><a href="${escapeHtml(siteUrl)}/tools/mf-alerts">Manage alerts</a></p>
</div>`;
  return { subject, text, html };
}

// Normalizes and checks a portfolio from the API. Throws Error with a message
// fit to show the user. The owner is set by the API from the session, never
// taken from the request. Funds are sorted by name — names start with the AMC
// (e.g. "HDFC …", "Parag Parikh …"), so this groups them by AMC, A→Z.
export function validatePortfolio(input) {
  if (!input || typeof input !== 'object') throw new Error('Expected a portfolio object.');
  const name = String(input.name || '').trim();
  if (!name || name.length > 80) throw new Error('Give the portfolio a name (up to 80 characters).');
  const thresholdPct = input.thresholdPct === undefined || input.thresholdPct === '' ? DEFAULT_THRESHOLD : Number(input.thresholdPct);
  if (!(thresholdPct >= 1 && thresholdPct <= 50)) throw new Error('Alert step must be between 1% and 50%.');
  const funds = Array.isArray(input.funds) ? input.funds : [];
  if (!funds.length) throw new Error('Add at least one fund.');
  if (funds.length > LIMITS.fundsPerPortfolio) throw new Error(`At most ${LIMITS.fundsPerPortfolio} funds per portfolio.`);
  const seen = new Set();
  const clean = funds.map((f) => {
    const schemeCode = String(f && f.schemeCode || '').trim();
    if (!/^\d{3,7}$/.test(schemeCode)) throw new Error(`"${schemeCode}" isn't an AMFI scheme code.`);
    if (seen.has(schemeCode)) throw new Error(`Scheme ${schemeCode} is listed twice.`);
    seen.add(schemeCode);
    const schemeName = String(f.schemeName || '').trim().slice(0, 160) || `Scheme ${schemeCode}`;
    const tags = cleanTags(f.tags, schemeName);
    return tags.length ? { schemeCode, schemeName, tags } : { schemeCode, schemeName };
  });
  clean.sort(compareFunds);
  const id = input.id && /^[a-z0-9-]{6,40}$/.test(input.id) ? input.id : null;
  return { id, name, thresholdPct: +thresholdPct.toFixed(2), reboundAlerts: input.reboundAlerts === true, funds: clean };
}

// A fund's tags: trimmed, inner spaces collapsed, duplicates dropped ignoring
// case (the first spelling wins). Commas separate tags in the editor, so none inside one.
function cleanTags(input, schemeName) {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw new Error(`Tags for ${schemeName} should be a list.`);
  const out = [], seen = new Set();
  for (const raw of input) {
    const tag = String(raw ?? '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
    if (!tag) continue;
    if (tag.length > LIMITS.tagLength || tag.includes(',')) throw new Error(`Tag "${tag.slice(0, 40)}" on ${schemeName}: up to ${LIMITS.tagLength} characters, no commas.`);
    if (seen.has(tag.toLowerCase())) continue;
    seen.add(tag.toLowerCase());
    out.push(tag);
  }
  if (out.length > LIMITS.tagsPerFund) throw new Error(`At most ${LIMITS.tagsPerFund} tags per fund (${schemeName} has ${out.length}).`);
  return out;
}

export const compareFunds = (a, b) =>
  a.schemeName.localeCompare(b.schemeName, 'en', { sensitivity: 'base', numeric: true }) || a.schemeCode.localeCompare(b.schemeCode);

// mfapi.in is a free service that occasionally times out, so each fetch has a
// timeout and up to 3 attempts with a short backoff.
export async function fetchSchemeHistory(code, fetchImpl = fetch, { attempts = 3, timeoutMs = 15000, backoffMs = 1500 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, backoffMs * attempt));
    try {
      const res = await fetchImpl(NAV_API + encodeURIComponent(code), { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`NAV source returned HTTP ${res.status}`);
      const body = await res.json();
      if (!body || !Array.isArray(body.data) || !body.data.length) throw new Error('NAV source returned no data for this scheme');
      return body;
    } catch (err) { lastErr = err; }
  }
  throw lastErr;
}

// AMFI's scheme category (SEBI's classification), as mfapi returns it, e.g.
// "Equity Scheme - Value Fund", "Equity Schemes - ELSS- Tax Saver Fund",
// "Index Funds - Equity Funds", "Other Scheme - Index Funds". AMFI's spelling
// varies, so the label is normalised to one name per category. Legacy or odd
// values with no "<asset> - <category>" shape ("Income" on pre-2018 schemes,
// an AMC's old name) are "Uncategorised"; `full` keeps AMFI's text.
// kind: 'cap' (market-cap based), 'style' (investment style), 'equity' (ELSS,
// sectoral/thematic), 'index', 'other' (hybrid, debt…), 'none' (uncategorised).
// SEBI has no "growth" category, so growth vs value is only known for the
// style categories themselves.
const CATEGORY_RULES = [
  [/large\s*&\s*mid/i, 'Large & Mid Cap', 'cap'], [/large\s*cap/i, 'Large Cap', 'cap'], [/flexi\s*cap/i, 'Flexi Cap', 'cap'],
  [/multi\s*cap/i, 'Multi Cap', 'cap'], [/mid\s*cap/i, 'Mid Cap', 'cap'], [/small\s*cap/i, 'Small Cap', 'cap'],
  [/value/i, 'Value', 'style'], [/contra/i, 'Contra', 'style'], [/dividend\s*yield/i, 'Dividend Yield', 'style'], [/focused/i, 'Focused', 'style'],
  [/elss|tax\s*saver/i, 'ELSS', 'equity'], [/sectoral|thematic/i, 'Sectoral / Thematic', 'equity'],
  [/\bindex\b|\betfs?\b/i, 'Index', 'index'],
];
export function fundCategory(raw) {
  const full = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!full) return null;
  const dash = full.indexOf(' - ');
  if (dash < 0) return { label: 'Uncategorised', asset: '', kind: 'none', full };
  const asset = full.slice(0, dash).replace(/\s+Schemes?$/i, '').trim();
  for (const [re, label, kind] of CATEGORY_RULES) if (re.test(full)) return { label, asset, kind, full };
  const label = full.slice(dash + 3).replace(/\s+(Funds?|Schemes?)$/i, '').trim() || full;
  return { label, asset, kind: 'other', full };
}

// One fetch per distinct scheme across all portfolios.
export async function loadNavInfo(codes, fetchImpl = fetch, fetchOpts) {
  const navInfo = {};
  await Promise.all([...new Set(codes.map(String))].map(async (code) => {
    try {
      const body = await fetchSchemeHistory(code, fetchImpl, fetchOpts);
      const dd = drawdownFromHistory(body.data);
      if (dd) navInfo[code] = { ...dd, category: fundCategory(body.meta && body.meta.scheme_category) };
    } catch (err) { navInfo[code] = { error: err.message }; }
    if (!navInfo[code]) navInfo[code] = { error: 'no usable NAV points' };
  }));
  return navInfo;
}

export async function readJson(kv, key, fallback) {
  const v = await kv.get(key, 'json');
  return v ?? fallback;
}

// The whole check. dryRun: compute and report only — no email, no state change
// (what the site's status view uses). owner: only that user's portfolios
// (others' state is left as is). A portfolio whose email fails keeps its old
// state, so the alert is retried on the next run.
// mailer: async ({ to, subject, text, html }) => { id } | { skipped } (mail.js).
export async function runChecks(env, { dryRun = false, owner = null, mailer = null, fetchImpl = fetch, fetchOpts, now = new Date(), trigger = 'scheduled' } = {}) {
  const kv = env.MF_KV;
  const all = await readJson(kv, 'portfolios', []);
  const portfolios = owner ? all.filter((p) => p.owner === owner) : all;
  const state = await readJson(kv, 'state', {});
  const access = await getAccess(kv);
  const navInfo = await loadNavInfo(portfolios.flatMap((p) => p.funds.map((f) => f.schemeCode)), fetchImpl, fetchOpts);
  // Staleness is judged against the newest NAV in this run, not the clock: NAVs lag weekends and holidays.
  const newest = Math.max(...Object.values(navInfo).map((x) => (x.latestDate ? parseNavDate(x.latestDate) : -Infinity)));
  const staleBefore = Number.isFinite(newest) ? newest - STALE_DAYS * DAY_MS : null;
  const siteUrl = env.SITE_URL || 'https://www.iamabhilash.in';
  const results = [];
  // A full run rebuilds state (dropping deleted portfolios); a per-owner run keeps everyone else's.
  const nextState = owner ? { ...state } : {};
  for (const p of portfolios) {
    const { rows, alerts, nextState: ps } = evaluatePortfolio(p, navInfo, state[p.id] || {}, now, { staleBefore });
    const result = {
      id: p.id, name: p.name, owner: p.owner, rows,
      alerts: alerts.map((a) => ({ kind: a.kind, schemeCode: a.schemeCode, schemeName: a.schemeName, drawdownPct: a.drawdownPct, stepPct: a.stepPct, reboundPct: a.reboundPct, reboundStepPct: a.reboundStepPct })),
    };
    nextState[p.id] = ps;
    if (alerts.length && !dryRun) {
      try {
        // Access is checked at send time: a revoked owner gets nothing.
        if (!hasAccess(env, access, p.owner)) result.email = { skipped: `${p.owner} no longer has access — email not sent` };
        else if (!mailer) result.email = { skipped: 'no mailer configured — email not sent' };
        else result.email = await mailer({ to: [p.owner], ...renderAlertEmail(p, alerts, siteUrl) });
      } catch (err) {
        result.email = { error: err.message };
      }
      if (!result.email.id) nextState[p.id] = state[p.id] || {};
    }
    results.push(result);
  }
  const summary = {
    at: now.toISOString(), trigger, dryRun, owner,
    portfolios: results.length,
    alertsSent: results.filter((r) => r.email && r.email.id).reduce((n, r) => n + r.alerts.length, 0),
    errors: [
      ...Object.entries(navInfo).filter(([, v]) => v.error).map(([code, v]) => `scheme ${code}: ${v.error}`),
      ...results.filter((r) => r.email && (r.email.error || r.email.skipped)).map((r) => `${r.name}: ${r.email.error || r.email.skipped}`),
    ],
  };
  if (!dryRun) {
    await kv.put('state', JSON.stringify(nextState));
    // lastRun records the scheduled (all-portfolio) runs; per-user manual runs don't overwrite it.
    if (!owner) await kv.put('lastRun', JSON.stringify(summary));
  }
  return { summary, results };
}
