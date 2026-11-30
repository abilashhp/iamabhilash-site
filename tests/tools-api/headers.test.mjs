// Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkUrl, isBlockedIp, inspect, echoHeaders, makeLimiter, InspectError, MAX_REDIRECTS } from '../../tools-api/headers.js';

test('private, loopback and reserved addresses are recognised, public ones are not', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1',
    '::1', '::', 'fe80::1', 'fd00::1', 'fc12:3456::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '64:ff9b::a00:1', '[::1]', '2001:db8::1']) {
    assert.equal(isBlockedIp(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '2606:4700:4700::1111', '2001:4860:4860::8888']) assert.equal(isBlockedIp(ip), false, ip);
  assert.equal(isBlockedIp('example.com'), null);
});

test('only public http(s) URLs on default ports are accepted', () => {
  assert.equal(checkUrl('https://example.com/a?b=1').hostname, 'example.com');
  assert.equal(checkUrl('http://example.com:80/').hostname, 'example.com');
  const refused = ['ftp://example.com', 'file:///etc/passwd', 'javascript:alert(1)', 'https://user:pw@example.com', 'https://example.com:8080',
    'http://localhost', 'http://intranet', 'http://printer.local', 'http://metadata.google.internal', 'http://127.0.0.1', 'http://[::1]/',
    'http://169.254.169.254/latest/meta-data/', 'http://2130706433/', 'http://0x7f.1/', 'not a url'];
  for (const u of refused) assert.throws(() => checkUrl(u), InspectError, u);
});

const res = (status, headers = {}) => new Response(null, { status, headers });
const publicDns = async () => ['93.184.215.14'];

test('returns every response header, fetched server-side with HEAD', async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => { calls.push([url, opts.method, opts.redirect]); return res(200, { 'Strict-Transport-Security': 'max-age=1', 'content-security-policy': "default-src 'self'", 'x-frame-options': 'DENY' }); };
  const r = await inspect('https://example.com', { fetchImpl, resolve: publicDns });
  assert.equal(r.status, 200);
  assert.deepEqual(calls, [['https://example.com/', 'HEAD', 'manual']]);
  assert.deepEqual(r.headers.map(([k]) => k), ['content-security-policy', 'strict-transport-security', 'x-frame-options']);
  assert.deepEqual(r.redirects, []);
});

test('falls back to GET when a server rejects HEAD', async () => {
  const methods = [];
  const fetchImpl = async (url, opts) => { methods.push(opts.method); return opts.method === 'HEAD' ? res(405) : res(200, { server: 'x' }); };
  const r = await inspect('https://example.com', { fetchImpl, resolve: publicDns });
  assert.deepEqual(methods, ['HEAD', 'GET']);
  assert.equal(r.method, 'GET');
  assert.equal(r.status, 200);
});

test('follows redirects by hand and re-checks every hop', async () => {
  const fetchImpl = async (url) => url === 'http://example.com/' ? res(301, { location: 'https://www.example.com/' }) : res(200, { 'x-ok': '1' });
  const r = await inspect('http://example.com', { fetchImpl, resolve: publicDns });
  assert.equal(r.finalUrl, 'https://www.example.com/');
  assert.deepEqual(r.redirects, [{ url: 'http://example.com/', status: 301, location: 'https://www.example.com/' }]);

  // A redirect into the private network is refused, not followed.
  const toMetadata = async () => res(302, { location: 'http://169.254.169.254/latest/meta-data/' });
  await assert.rejects(inspect('https://example.com', { fetchImpl: toMetadata, resolve: publicDns }), /private or reserved/);

  const loop = async (url) => res(302, { location: url + 'x' });
  await assert.rejects(inspect('https://example.com/', { fetchImpl: loop, resolve: publicDns }), new RegExp(`after ${MAX_REDIRECTS} redirects`));
});

test('refuses host names that resolve to private addresses', async () => {
  let fetched = false;
  const fetchImpl = async () => { fetched = true; return res(200); };
  await assert.rejects(inspect('https://rebind.example.net', { fetchImpl, resolve: async () => ['93.184.215.14', '10.0.0.5'] }), /resolves to a private/);
  await assert.rejects(inspect('https://nowhere.example.net', { fetchImpl, resolve: async () => [] }), /doesn't resolve/);
  assert.equal(fetched, false);
});

test('network failures and timeouts are reported plainly', async () => {
  const boom = async () => { throw new TypeError('fetch failed'); };
  await assert.rejects(inspect('https://example.com', { fetchImpl: boom, resolve: publicDns }), /connection failed/);
  const slow = async () => { throw Object.assign(new Error('t'), { name: 'TimeoutError' }); };
  await assert.rejects(inspect('https://example.com', { fetchImpl: slow, resolve: publicDns }), /no response within/);
});

test('the echo leaves out headers added by Cloudflare', () => {
  const request = new Request('https://www.iamabhilash.in/api/request-headers', { headers: {
    'user-agent': 'UA', 'accept-language': 'en', 'cf-connecting-ip': '203.0.113.9', 'cf-ray': 'abc', 'x-forwarded-for': '203.0.113.9', 'x-real-ip': '1', 'cdn-loop': 'cloudflare' } });
  assert.deepEqual(echoHeaders(request), [['accept-language', 'en'], ['user-agent', 'UA']]);
});

test('the per-isolate limiter allows a burst, then asks callers to wait', () => {
  let t = 0;
  const limit = makeLimiter({ max: 3, windowMs: 60_000, now: () => t });
  assert.deepEqual([limit('a'), limit('a'), limit('a')], [0, 0, 0]);
  assert.equal(limit('a'), 60);
  assert.equal(limit('b'), 0);
  t = 60_001;
  assert.equal(limit('a'), 0);
});
