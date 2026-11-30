// Server side of /tools/http-headers, served by functions/api/headers.js and
// functions/api/request-headers.js. Browsers can't read most response headers
// from another origin (CORS only exposes a safelisted few), so a security-header
// grade computed in the page is wrong for almost every site; fetching here fixes that.
//
// Kept free of runtime-only APIs so it can be tested in Node: fetch and DNS
// resolution are injectable.
//
// Guards (this endpoint fetches URLs that strangers type):
// - http/https on the default ports only, no credentials in the URL;
// - refuses internal names and private/reserved addresses, both as literals and
//   as what the hostname resolves to (checked over DNS-over-HTTPS);
// - redirects are followed by hand (max 5) and every hop is re-checked;
// - HEAD first (GET only if the server rejects HEAD), and the body is never read.

export const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 8000;
const USER_AGENT = 'iamabhilash.in-header-inspector/1.0 (+https://www.iamabhilash.in/tools/http-headers/)';

export class InspectError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

// ---------- address checks ----------

function v4ToInt(ip) {
  const p = ip.split('.');
  if (p.length !== 4 || p.some((x) => !/^\d{1,3}$/.test(x) || Number(x) > 255)) return null;
  return p.reduce((n, x) => n * 256 + Number(x), 0);
}
const V4_BLOCKED = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
].map(([base, bits]) => [v4ToInt(base), bits]);
function v4Blocked(n) {
  return V4_BLOCKED.some(([base, bits]) => Math.floor(n / 2 ** (32 - bits)) === Math.floor(base / 2 ** (32 - bits)));
}

// Expands an IPv6 literal to 8 hextets, or null. Handles "::" and a trailing dotted IPv4.
function v6Hextets(ip) {
  let s = ip.toLowerCase();
  const m = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (m) {
    const n = v4ToInt(m[2]); if (n === null) return null;
    s = `${m[1]}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const parts = [...head, ...Array(fill).fill('0'), ...tail];
  if (parts.length !== 8 || parts.some((x) => !/^[0-9a-f]{1,4}$/.test(x))) return null;
  return parts.map((x) => parseInt(x, 16));
}
function v6Blocked(h) {
  if (h.every((x) => x === 0)) return true;                                   // ::
  if (h.slice(0, 7).every((x) => x === 0) && h[7] === 1) return true;         // ::1
  if (h.slice(0, 5).every((x) => x === 0) && (h[5] === 0xffff || h[5] === 0)) // ::ffff:a.b.c.d, ::a.b.c.d
    return v4Blocked(h[6] * 65536 + h[7]);
  if (h[0] === 0x64 && h[1] === 0xff9b) return v4Blocked(h[6] * 65536 + h[7]); // NAT64
  if ((h[0] & 0xfe00) === 0xfc00) return true;                                // fc00::/7 unique local
  if ((h[0] & 0xffc0) === 0xfe80) return true;                                // fe80::/10 link local
  if ((h[0] & 0xff00) === 0xff00) return true;                                // multicast
  if (h[0] === 0x2001 && h[1] === 0x0db8) return true;                        // documentation
  return false;
}

// true when an IP literal (v4 or v6, brackets allowed) is private/reserved; null if not an IP.
export function isBlockedIp(ip) {
  const s = String(ip).replace(/^\[|\]$/g, '');
  const n = v4ToInt(s);
  if (n !== null) return v4Blocked(n);
  const h = s.includes(':') ? v6Hextets(s) : null;
  return h ? v6Blocked(h) : null;
}

const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.intranet', '.lan', '.home.arpa', '.corp', '.private', '.test', '.invalid', '.example'];

// Throws InspectError unless the URL is something we're willing to fetch. Returns the URL object.
export function checkUrl(raw) {
  let url;
  try { url = new URL(String(raw || '').trim()); } catch { throw new InspectError('Enter a full URL, e.g. https://example.com'); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new InspectError('Only http:// and https:// URLs can be inspected.');
  if (url.username || url.password) throw new InspectError("URLs with a username or password can't be inspected.");
  if (url.port && url.port !== '80' && url.port !== '443') throw new InspectError('Only the default ports (80 and 443) can be inspected.');
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  const ipCheck = isBlockedIp(host);
  if (ipCheck === true) throw new InspectError('That address is private or reserved, so it is not inspected.', 403);
  if (ipCheck === null) {
    if (host === 'localhost' || !host.includes('.') || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) {
      throw new InspectError('That host name is internal or reserved, so it is not inspected.', 403);
    }
  }
  return url;
}

// Resolves A and AAAA over DNS-over-HTTPS; returns the addresses (possibly empty).
export async function dohResolve(host, fetchImpl = fetch) {
  const ask = async (type) => {
    const r = await fetchImpl(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`, {
      headers: { accept: 'application/dns-json' }, signal: AbortSignal.timeout(4000),
    });
    if (!r.ok) throw new Error(`DNS lookup failed (HTTP ${r.status})`);
    const d = await r.json();
    return (d.Answer || []).filter((a) => a.type === (type === 'A' ? 1 : 28)).map((a) => a.data);
  };
  const [a, aaaa] = await Promise.all([ask('A'), ask('AAAA')]);
  return [...a, ...aaaa];
}

async function checkResolves(url, resolve) {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isBlockedIp(host) !== null) return; // literal already checked
  let addrs;
  try { addrs = await resolve(host); } catch { throw new InspectError(`Couldn't resolve ${host}.`, 502); }
  if (!addrs.length) throw new InspectError(`${host} doesn't resolve to an address.`, 502);
  if (addrs.some((a) => isBlockedIp(a))) throw new InspectError(`${host} resolves to a private or reserved address, so it is not inspected.`, 403);
}

// ---------- the inspection ----------

async function request(url, method, fetchImpl) {
  const res = await fetchImpl(url.href, {
    method, redirect: 'manual',
    headers: { 'user-agent': USER_AGENT, accept: '*/*' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (res.body) res.body.cancel().catch(() => {}); // headers only
  return res;
}

// → { url, finalUrl, status, statusText, ms, method, headers: [[name, value]], redirects: [{ url, status, location }] }
export async function inspect(rawUrl, { fetchImpl = fetch, resolve = (h) => dohResolve(h, fetchImpl), now = () => Date.now() } = {}) {
  let url = checkUrl(rawUrl);
  const start = now();
  const redirects = [];
  for (let hop = 0; ; hop++) {
    await checkResolves(url, resolve);
    let res, method = 'HEAD';
    try {
      res = await request(url, method, fetchImpl);
      // Some servers reject or mishandle HEAD; retry those with GET (body still unread).
      if ([403, 405, 501].includes(res.status)) { method = 'GET'; res = await request(url, method, fetchImpl); }
    } catch (err) {
      const why = err && err.name === 'TimeoutError' ? `no response within ${TIMEOUT_MS / 1000}s` : 'the connection failed';
      throw new InspectError(`Couldn't fetch ${url.host}: ${why}.`, 502);
    }
    const location = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && location) {
      if (hop >= MAX_REDIRECTS) throw new InspectError(`Stopped after ${MAX_REDIRECTS} redirects.`, 502);
      let next;
      try { next = new URL(location, url); } catch { throw new InspectError(`${url.host} redirected to an invalid URL.`, 502); }
      redirects.push({ url: url.href, status: res.status, location: next.href });
      url = checkUrl(next.href);
      continue;
    }
    const headers = [];
    res.headers.forEach((value, name) => headers.push([name.toLowerCase(), value]));
    headers.sort((a, b) => a[0].localeCompare(b[0]));
    return { url: checkUrl(rawUrl).href, finalUrl: url.href, status: res.status, statusText: res.statusText || '', ms: now() - start, method, headers, redirects };
  }
}

// ---------- request echo ----------

// Headers the browser sent, minus what Cloudflare adds in front of us.
const ADDED_BY_EDGE = /^(cf-|x-forwarded-|x-real-ip$|true-client-ip$|cdn-loop$|x-request-id$)/;
export function echoHeaders(request) {
  const out = [];
  request.headers.forEach((value, name) => { if (!ADDED_BY_EDGE.test(name.toLowerCase())) out.push([name.toLowerCase(), value]); });
  return out.sort((a, b) => a[0].localeCompare(b[0]));
}

// ---------- abuse limits ----------

// Per-isolate sliding window. Best effort (each Cloudflare isolate keeps its own
// map) but it costs no KV writes; a WAF rate-limit rule can back it up.
export function makeLimiter({ max = 20, windowMs = 60_000, now = () => Date.now() } = {}) {
  const hits = new Map();
  return (key) => {
    const t = now();
    const recent = (hits.get(key) || []).filter((x) => t - x < windowMs);
    if (recent.length >= max) { hits.set(key, recent); return Math.ceil((recent[0] + windowMs - t) / 1000); }
    recent.push(t); hits.set(key, recent);
    if (hits.size > 5000) hits.clear(); // bound memory
    return 0;
  };
}
