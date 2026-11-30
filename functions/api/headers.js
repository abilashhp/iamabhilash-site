// GET /api/headers?url=…  Response headers of a URL, fetched server-side for
// /tools/http-headers (the logic and its SSRF guards live in tools-api/headers.js).
import { inspect, InspectError, makeLimiter } from '../../tools-api/headers.js';

const limit = makeLimiter({ max: 20, windowMs: 60_000 });
const CACHE_S = 60;

const json = (body, status = 200, extra = {}) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...extra },
});

export async function onRequestGet({ request, waitUntil }) {
  const wait = limit(request.headers.get('cf-connecting-ip') || 'unknown');
  if (wait) return json({ error: `Too many lookups — try again in ${wait}s.` }, 429, { 'retry-after': String(wait) });
  const target = new URL(request.url).searchParams.get('url') || '';

  // Repeat lookups of the same URL within a minute come from Cloudflare's edge cache.
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const key = new Request(`https://headers-cache.internal/v1?u=${encodeURIComponent(target.trim())}`);
  const hit = cache && await cache.match(key);
  if (hit) return json(await hit.json(), 200, { 'x-cache': 'HIT' });

  try {
    const result = await inspect(target);
    if (cache) waitUntil(cache.put(key, new Response(JSON.stringify(result), { headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${CACHE_S}` } })));
    return json(result);
  } catch (err) {
    if (err instanceof InspectError) return json({ error: err.message }, err.status);
    console.error('header inspection failed:', err);
    return json({ error: 'Something went wrong on our side — try again.' }, 500);
  }
}
