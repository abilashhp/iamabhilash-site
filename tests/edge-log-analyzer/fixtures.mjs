// Synthetic Ghost log lines built on the tool's own field map, plus a seeded
// random "realistic" dataset used for drill-down parity tests.

// Where the fixtures put a GFA token. The tool finds the column by content, so
// any otherwise-unused column works; these deliberately aren't the same index.
export const GFA_R_COL = 71, GFA_S_COL = 60;

export function makeTools(T) {
  const { RF, FF, SF } = T;
  function r(o = {}) {
    const f = new Array(91).fill('-');
    f[RF.edgeIp] = o.edge ?? '23.1.1.1'; f[RF.type] = 'r'; f[RF.ts] = String(o.ts ?? 1700000000);
    f[RF.turnaround] = String(o.lat ?? 10); f[RF.bytes] = String(o.bytes ?? 100); f[RF.clientIp] = o.ip ?? '1.2.3.4';
    f[RF.method] = o.method ?? 'GET'; f[RF.arl] = o.uri ?? '/x'; f[RF.status] = String(o.status ?? 200);
    f[RF.error] = o.err ?? '-'; f[RF.objStatus] = o.os ?? 'd'; f[RF.contentType] = o.ct ?? 'text/html';
    f[RF.host] = o.host ?? 'example.com'; f[RF.ua] = o.ua ?? 'curl/8.0'; f[RF.trueClientIp] = o.tcip ?? '-'; f[RF.waf] = o.waf ?? '-';
    if (o.gfa !== undefined) f[GFA_R_COL] = o.gfa;
    if (o.cookie !== undefined) f[18] = o.cookie;
    return f.join(' ');
  }
  function fl(o = {}) {
    const f = new Array(63).fill('-');
    f[FF.edgeIp] = o.edge ?? '23.1.1.1'; f[FF.type] = 'f'; f[FF.ts] = String(o.ts ?? 1700000000);
    f[FF.turnaround] = String(o.lat ?? 5); f[FF.forwardIp] = o.fwd ?? '9.9.9.9'; f[FF.clientIp] = o.ip ?? '1.2.3.4';
    f[FF.method] = 'GET'; f[FF.arl] = o.uri ?? '/x'; f[FF.status] = String(o.status ?? 200);
    f[FF.objStatus] = o.os ?? '-'; f[FF.forwardHost] = o.fhost ?? 'origin.example.com'; f[FF.error] = o.err ?? '-';
    return f.join(' ');
  }
  // S record: the client-facing request in the compact layout. `path` is
  // relative to the host, as in real S lines.
  function sl(o = {}) {
    const f = new Array(78).fill('-');
    f[SF.edgeIp] = o.edge ?? '23.1.1.1'; f[SF.type] = 'S'; f[SF.ts] = String(o.ts ?? 1700000000);
    f[SF.turnaround] = String(o.lat ?? 10); f[SF.bytes] = String(o.bytes ?? 100); f[SF.clientIp] = o.ip ?? '1.2.3.4';
    f[SF.method] = o.method ?? 'GET'; f[SF.cpcode] = o.cp ?? '1156'; f[SF.serial] = o.serial ?? '2077514';
    f[SF.host] = o.host ?? 'example.com'; f[SF.status] = String(o.status ?? 200); f[SF.objStatus] = o.os ?? 'd';
    f[SF.contentType] = o.ct ?? 'text/html'; f[SF.typecode] = o.typecode ?? 'D'; f[SF.path] = o.path ?? 'x';
    f[SF.error] = o.err ?? '-'; f[SF.ua] = o.ua ?? 'curl/8.0'; f[SF.waf] = o.waf ?? '-';
    if (o.gfa !== undefined) f[GFA_S_COL] = o.gfa;
    return f.join(' ');
  }
  return { r, fl, sl };
}

function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}

// withS: about a third of the client requests are written as S records.
export function realisticDataset(T, { n = 3000, seed = 42, withS = false } = {}) {
  const { r, fl, sl } = makeTools(T);
  const rand = rng(seed);
  const pick = (a) => a[Math.floor(rand() * a.length)];
  const uris = [
    '/', '/index.html', '/account/registration', '/api/subscriptions', '/api/notifications', '/api/v1/item/123/detail',
    '/api/v1/item/98765/detail?x=1', '/s/a1b2c3d4e5f6a7b8c9/view', '/s/0f9e8d7c6b5a4f3e2d/view', '/s/123456789012/view',
    "/search?q=o'reilly", '/products?select=color&from=home', '/.env', '/static/app.js', '/img/logo.png',
    '/a.b/c(d)/[e]', '/weird/{id}/literal', '/api/v2/orders/42.',
  ];
  const statuses = ['200', '200', '200', '200', '304', '301', '403', '404', '429', '500', '502', '503', '0', '000', '-'];
  const errs = ['-', '-', '-', '-', 'ERR_READ_TIMEOUT|before_resp_hdrs', 'ERR_CONNECT_FAIL', 'ERR_ACCESS_DENIED|fwd_acl', "ERR_X|it's"];
  const oss = ['d', 'm', 'i', 'o', 'do', 'sA', 'n', 'g', 'p', '-', 'oW', 'dz', ...(withS ? ['ptxkR'] : [])];
  const cts = ['text/html', 'text/html;charset=utf-8', 'application/json', 'application/json,text/plain', 'image/png', '-', ';weird'];
  const wafs = ['-', '-', '-', 'cop2_18820|3000508|LFI-ANOMALY', 'cop2_1|950001|SQL_Injection', 'x|y|XSS-ANOMALY', 'solo', 'a|b|c|'];
  const hosts = ['www.example.com', 'api.example.com', "o'host.example.com"];
  const ips = Array.from({ length: 40 }, (_, i) => `198.51.${i % 7}.${i}`);
  const edges = ['23.216.159.134', '23.216.159.133', '23.46.229.134'];
  const fwds = ['23.48.5.16', '172.234.92.188', '172.235.202.189'];
  const lines = [];
  let t = 1700000000;
  for (let i = 0; i < n; i++) {
    t += rand() < 0.02 ? 300 * rand() : rand() * 2;
    const ts = t.toFixed(3);
    const uri = pick(uris), ip = pick(ips), edge = pick(edges);
    const common = { ts, lat: Math.floor(rand() * 900), ip, status: pick(statuses), err: pick(errs), os: pick(oss), ct: pick(cts), host: pick(hosts), ua: pick(['curl/8.0', 'Mozilla/5.0%20(X11)', '%3Cimg%20src%3Dx%3E']), edge, waf: pick(wafs) };
    if (withS && rand() < 0.35) lines.push(sl({ ...common, path: uri.slice(1) || 'index.html', cp: pick(['1156', '1156.', '42']), waf: pick(['-', '-', 'waqa_1||60425675', 'cop2_1|950001|SQL_Injection']) }));
    else lines.push(r({ ...common, uri: withS && rand() < 0.5 ? `/D/1156/2077514/000/${common.host}${uri}` : uri, tcip: rand() < 0.2 ? '203.0.113.9' : ip }));
    if (rand() < 0.5) lines.push(fl({ ts, lat: Math.floor(rand() * 800), ip, uri, status: pick(statuses), fwd: pick(fwds), edge, err: pick(errs), fhost: pick(['origin.example.com', 'parent.akamai.net']) }));
  }
  return lines;
}

// GFA-bearing traffic with made-up namespaces and providers. Covers what makes
// entry splitting hard: empty fields, a provider that only ever follows another
// entry (so only a dictionary knows it), entries of varying length, a value
// that is empty only in some lines, URL-encoded separators, and a decoy "=/"
// value in another column, and the odd malformed part.
export const GFA_TEST_DICT = {
  name: 'test dictionary',
  providers: {
    'nsa/aa': {
      title: 'Alpha check',
      fields: [
        { name: 'SID', label: 'Session', trace: true },
        { name: 'CODE', label: 'Code', values: { 0: 'ok', 1: 'retry', 2: 'dropped' }, bad: ['2'] },
        { name: 'STATE', label: 'State', values: { Bad: 'tampered', Gone: 'missing' }, bad: ['Bad', 'Gone'] },
        { name: 'SCORE', label: 'Score', values: { '0.1': 'low', '0.9': 'high' } },
      ],
    },
    'nsa/bb': { title: 'Beta flags', fields: [{ name: 'MASK', bitmask: { 1: 'one', 2: 'two', 128: 'big' }, bad: 'nonzero' }] },
    'nsa/core': { title: 'Core marker', fields: [{ name: 'SID', trace: true }, { name: 'WHY' }] },
    'nsb/cc': { title: 'Gamma', fields: [{ name: 'SID', trace: true }, { name: 'HIT' }] },
  },
  groups: {
    'Alpha and beta': ['nsa/aa', 'nsa/bb', 'nsa/nope'],
    'Gamma only': ['nsb/cc'],
    'Nothing known': ['nsz/zz'],
  },
  insights: [
    { provider: 'nsa/aa', when: { CODE: ['1', '2'], SCORE: '0.9' }, severity: 'critical', text: 'retried or dropped, yet scored high' },
    { provider: 'nsa/aa', when: { STATE: 'Gone', 2: 'Gone' }, severity: 'info', text: 'state gone (field named twice)' },
    { provider: 'nsb/cc', when: {}, severity: 'info', text: 'gamma present' },
    { provider: 'nsa/zz', when: {}, text: 'never seen' },
    { provider: 'nsa/aa', when: { NOPE: '1' }, text: 'unknown field' },
  ],
};

export function realisticGfaDataset(T, { n = 1500, seed = 7, withS = false } = {}) {
  const { r, sl } = makeTools(T);
  const rand = rng(seed);
  const pick = (a) => a[Math.floor(rand() * a.length)];
  const sids = Array.from({ length: 25 }, (_, i) => (0xA1B2C3D4 + i * 7919).toString(16).toUpperCase().padStart(32, '0'));
  const lines = [];
  let t = 1700000000;
  for (let i = 0; i < n; i++) {
    t += rand() * 3;
    const sid = pick(sids);
    const aa = () => `//aa/${sid}/${pick(['0', '0', '1', '2', ''])}/${pick(['', '', 'Bad', 'Gone'])}/${pick(['0.1', '0.9', '0.5', '-1'])}${rand() < 0.2 ? '/' : ''}`;
    const nsa = pick([
      () => aa(),
      () => aa() + `//bb/${pick(['0', '1', '3', '128', '130'])}`,
      () => `//bb/${pick(['0', '2'])}`,
      () => `//core//aa/${sid}/1//0.9`,
      () => `//core/${pick([sid, ''])}/${pick(['x', 'y%3Bz', ''])}`,
      () => `//core/`,
      () => `/core//bb/1`,
    ])();
    const parts = [`nsa=${nsa}`];
    if (rand() < 0.4) parts.push(`nsb=//cc/${sid}/${pick(['1', '0', ''])}`);
    if (rand() < 0.3) parts.push(`nsc=//@h/${pick(['ab12', 'cd34', 'ef56'])}`);
    if (rand() < 0.03) parts.push('nsa=x//bb/1'); // malformed: the value must open with "/
    const gfa = rand() < 0.15 ? '-' : parts.join(';') + (rand() < 0.5 ? ';' : '');
    const common = { ts: t.toFixed(3), lat: Math.floor(rand() * 500), ip: `198.51.100.${i % 30}`, status: pick(['200', '200', '403', '429', '503']), gfa };
    if (withS && rand() < 0.35) lines.push(sl({ ...common, path: 'login' }));
    else lines.push(r({ ...common, uri: '/login', cookie: rand() < 0.05 ? 'pref=/decoy' : '-' }));
  }
  return lines;
}

// ---------- Cloudlet-style GFA ----------
// Synthetic stand-in for cloudlet entries (no real wording): numeric provider
// IDs that also occur as field values, entries that close with a "#cost"
// segment, several entries in one value, and one provider ("90") whose
// entries have no closing segment at all.
const role = (r, extra = {}) => ({ role: r, ...extra });
export const CLOUDLET_TEST_DICT = {
  name: 'cloudlet test dictionary',
  namespaces: { cl: { entryEnd: '#' } },
  cloudlets: { group: 'Test cloudlets' },
  groups: { 'Test cloudlets': ['cl/0', 'cl/1', 'cl/3', 'cl/90'], 'Other': ['nsx/aa'] },
  providers: {
    'cl/0': { title: 'Zero', fields: [
      role('off', { name: 'OFF', label: 'Off', values: { '': 'on', m: 'off by config', q: 'off by query' } }), { name: 'DO', label: 'Do' },
      role('run', { name: 'RAN', label: 'Ran' }), role('rule', { name: 'RULE', label: 'Rule', trace: true }),
      role('policyError', { name: 'ERR', label: 'Err', bad: 'nonzero' }), role('cost', { name: 'COST', label: 'Cost' })] },
    'cl/1': { title: 'One', fields: [
      role('off', { name: 'OFF', label: 'Off' }), { name: 'DO' }, role('run', { name: 'RAN' }), role('rule', { name: 'RULE' }),
      role('outcome', { name: 'LABEL', label: 'Label' }), role('outcome', { name: 'GO', label: 'Go', values: { 0: 'stay', 1: 'held' } }),
      role('outcome', { name: 'WHY', label: 'Why' }), { name: 'PROB' }, role('policyError', { name: 'ERR' }), role('cost', { name: 'COST' })] },
    'cl/3': { title: 'Three', fields: [
      role('off', { name: 'OFF' }), { name: 'DO' }, role('run', { name: 'RAN' }), role('outcome', { name: 'ORIGIN', label: 'Origin' }),
      role('rule', { name: 'RULE' }), role('policyError', { name: 'ERR' }), { name: 'ORD' }, role('cost', { name: 'COST' })] },
    'cl/90': { title: 'Ninety', fields: [role('off', { name: 'OFF' }), { name: 'DO' }, { name: 'KMI' }, { name: 'KERR' }, { name: 'HOST' }, { name: 'NC' }, { name: 'FWD' }, role('outcome', { name: 'FAIL', label: 'Fail', bad: ['1'] })] },
  },
  insights: [
    { provider: 'cl/1', when: { GO: '1' }, severity: 'warn', text: 'held back' },
    { provider: 'cl/0', when: { RAN: '1', ERR: ['E1', 'E2'] }, severity: 'critical', text: 'ran with a policy error' },
  ],
};

export function cloudletDataset(T, { n = 1200, seed = 3 } = {}) {
  const { r } = makeTools(T);
  const rand = rng(seed);
  const pick = (a) => a[Math.floor(rand() * a.length)];
  const rules = ['1c3f7bfda1e86466', 'bc31c0619df0a48', '6ba35485ff970cef', '1'];
  const runOrOff = () => {
    const off = pick(['', '', '', 'm', 'q']);
    const ran = off ? '0' : pick(['1', '1', '0']);
    return { off, ran, rule: ran === '1' ? pick(rules) : '' };
  };
  const cost = () => `#${pick(['0', '12', '109091', '41712', '7'])}${rand() < 0.1 ? ',3' : ''}`;
  const e0 = () => { const x = runOrOff(); return `//0/${x.off}/1/${x.ran}/${x.rule}/${pick(['-', '-', '-', 'E1', 'E2'])}/${cost()}`; };
  const e1 = () => { const x = runOrOff(); return `//1/${x.off}/1/${x.ran}/${x.rule}/${pick(['lbl_a', 'lbl%2Fb'])}/${pick(['0', '1'])}/${pick(['', 'c', 'n', 'p'])}/${pick(['-1', '0', '50.5', '100'])}/-/${cost()}`; };
  const e3 = () => { const x = runOrOff(); return `//3/${x.off}/1/${x.ran}/${x.ran === '1' ? pick(['Origin1', '']) : ''}/${x.rule}/-/${pick(['0', '1', '3'])}/${cost()}`; };
  const e90 = () => `//90/${pick(['', 'vp'])}/1/${pick(['0', '1'])}/${pick(['', '0:failed'])}/door.example.com/0/1/${pick(['0', '1'])}/`;
  const lines = [];
  let t = 1700000000;
  for (let i = 0; i < n; i++) {
    t += rand() * 2;
    const parts = [];
    const v = pick([() => e0(), () => e1(), () => e3(), () => e1() + e0(), () => e3() + e1(), () => e90(), null, null]);
    if (v) parts.push(`cl=${v()}`);
    if (rand() < 0.15) parts.push(`cl=${e0()}`); // a second "cl" part on the same line
    if (rand() < 0.3) parts.push(`nsx=//aa/${pick(['1', '0', '3'])}/x`);
    const gfa = parts.length ? parts.join(';') : '-';
    lines.push(r({ ts: t.toFixed(3), ip: `203.0.113.${i % 40}`, status: pick(['200', '200', '302', '403', '404', '503']), gfa, uri: '/p' }));
  }
  return lines;
}
