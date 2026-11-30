// POST /api/csp-report  Collects Content-Security-Policy violation reports (both
// the legacy report-uri body and the Reporting API's array) and logs a one-line
// summary, viewable in the Pages project's Functions logs. Nothing is stored.
import { makeLimiter } from '../../tools-api/headers.js';

const limit = makeLimiter({ max: 30, windowMs: 60_000 });
const clip = (v, n = 300) => String(v ?? '').slice(0, n);

export async function onRequestPost({ request }) {
  if (limit(request.headers.get('cf-connecting-ip') || 'unknown')) return new Response(null, { status: 204 });
  let body;
  try { body = JSON.parse((await request.text()).slice(0, 16_000)); } catch { return new Response(null, { status: 204 }); }
  const reports = Array.isArray(body)
    ? body.filter((r) => r && r.type === 'csp-violation').map((r) => r.body || {})
    : [body && body['csp-report'] ? body['csp-report'] : {}];
  for (const r of reports.slice(0, 10)) {
    console.log('csp-violation', JSON.stringify({
      page: clip(r.documentURL || r['document-uri']),
      directive: clip(r.effectiveDirective || r['effective-directive'] || r['violated-directive'], 80),
      blocked: clip(r.blockedURL || r['blocked-uri']),
      source: clip(r.sourceFile || r['source-file']),
      line: r.lineNumber || r['line-number'] || null,
      sample: clip(r.sample || r['script-sample'], 80),
    }));
  }
  return new Response(null, { status: 204 });
}
