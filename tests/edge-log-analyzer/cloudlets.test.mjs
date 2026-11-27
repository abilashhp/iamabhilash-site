// Run: npm test
// Cloudlet-style GFA: entryEnd namespaces and the Cloudlets section's analysis.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadTool } from './load.mjs';
import { makeTools, CLOUDLET_TEST_DICT, cloudletDataset } from './fixtures.mjs';

const T = loadTool();
const { r } = makeTools(T);
const countLines = (query, lines) => Number(T.runQueryPipeline(`${query} | wc -l`, lines)[0]);
const keys = (...k) => new Set(k);
const ENDS = { cl: '#' };
const split = (token, k = keys('cl/0', 'cl/1', 'cl/3')) => T.gfaEntries(token, k, ENDS).map((e) => [e.key, e.fields]);

// ---------- Splitting ----------
test('entryEnd entries split by structure, not by which provider names are known', () => {
  const token = 'cl=//0//1/1/abc/-/#109091';
  assert.deepEqual(split(token), [['cl/0', ['', '1', '1', 'abc', '-', '#109091']]]);
  // Why the option exists: the generic splitter reads the "1" after the empty
  // field as a new entry of provider "1".
  assert.equal(T.gfaEntries(token, keys('cl/0', 'cl/1')).length, 2);
  // No dictionary knowledge needed at all.
  assert.deepEqual(split(token, keys()), [['cl/0', ['', '1', '1', 'abc', '-', '#109091']]]);
});

test('several entries in one value, in separate parts, and an entry with no end segment', () => {
  assert.deepEqual(split('cl=//1//1/1/r/l/1/n/-1/-/l/c/#41712//0//1/0//-/#5,3;cl=//3/m/1/0////-/0/#7;nsx=//aa/1'), [
    ['cl/1', ['', '1', '1', 'r', 'l', '1', 'n', '-1', '-', 'l', 'c', '#41712']],
    ['cl/0', ['', '1', '0', '', '-', '#5,3']],
    ['cl/3', ['m', '1', '0', '', '', '', '-', '0', '#7']],
  ]);
  assert.deepEqual(split('cl=//90//1/0//door/0/1/0/'), [['cl/90', ['', '1', '0', '', 'door', '0', '1', '0', '']]]);
  assert.deepEqual(split('cl=/0/1/x'), []); // an entry opens with "//"
  assert.deepEqual(T.gfaEntryEnds(CLOUDLET_TEST_DICT), { cl: '#' });
  assert.deepEqual(T.gfaEntryEnds(null), {});
});

// ---------- Dictionary validation ----------
test('namespaces, field roles and the cloudlets group are validated', () => {
  const base = { providers: {} };
  assert.throws(() => T.validateGfaDictionary({ ...base, namespaces: [] }), /"namespaces"/);
  assert.throws(() => T.validateGfaDictionary({ ...base, namespaces: { cl: {} } }), /entryEnd/);
  assert.throws(() => T.validateGfaDictionary({ ...base, namespaces: { cl: { entryEnd: '#/' } } }), /entryEnd/);
  assert.throws(() => T.validateGfaDictionary({ ...base, namespaces: { '1x': { entryEnd: '#' } } }), /namespace "1x"/);
  assert.throws(() => T.validateGfaDictionary({ providers: { 'cl/0': { fields: [{ role: 'bogus' }] } } }), /role "bogus"/);
  assert.throws(() => T.validateGfaDictionary({ ...base, cloudlets: { group: 'X' } }), /isn't in "groups"/);
  assert.throws(() => T.validateGfaDictionary({ ...base, cloudlets: 'X' }), /"cloudlets"/);
  assert.equal(T.validateGfaDictionary(CLOUDLET_TEST_DICT), CLOUDLET_TEST_DICT);
});

// ---------- Drill-down parity ----------
function cloudletParity(data, dict) {
  const p = T.parseLogText(data.join('\n'));
  const col = p.report.gfaColumn;
  const c = T.analyzeCloudlets(p.rLines, dict);
  const check = (drill, n, label) => { assert.equal(countLines(T.buildGfaDrillQuery(drill, col), p.lines), n, label); return 1; };
  let checked = check(c.viewDrill, c.withCloudlet, 'requests with a cloudlet entry');
  for (const x of c.rows) {
    checked += check(x.drill, x.n, `${x.key} requests`);
    for (const part of ['ran', 'off', 'errors']) if (x[part] && x[part].n) checked += check(x[part].drill, x[part].n, `${x.key} ${part}`);
    for (const v of [...(x.rules || []), ...(x.off ? x.off.reasons : []), ...(x.errors ? x.errors.values : [])]) checked += check(v.drill, v.count, `${x.key} = ${v.v}`);
    for (const fld of x.outcomes) for (const v of fld.values) checked += check(v.drill, v.count, `${x.key} ${fld.label} = ${v.v}`);
  }
  for (const ins of c.insights) checked += check(ins.drill, ins.count, `insight ${ins.text}`);
  return { c, checked, p };
}

test('every number in the Cloudlets section is reproduced by its awk drill-down', () => {
  const { c, checked } = cloudletParity(cloudletDataset(T), T.validateGfaDictionary(CLOUDLET_TEST_DICT));
  assert.deepEqual(c.rows.map((x) => x.key).sort(), ['cl/0', 'cl/1', 'cl/3', 'cl/90']);
  assert.ok(c.insights.some((x) => x.text === 'held back') && c.insights.some((x) => x.text === 'ran with a policy error'));
  assert.ok(c.insights.some((x) => x.text.startsWith('cl/0 · Err = "E1"')));
  assert.ok(!c.insights.some((x) => x.drill.some((d) => d.ns === 'nsx')));
  assert.ok(checked > 40, `checked ${checked}`);
});

test('the GFA section keeps drill parity on cloudlet-style data, with and without the group view', () => {
  const dict = T.validateGfaDictionary(CLOUDLET_TEST_DICT);
  const p = T.parseLogText(cloudletDataset(T, { seed: 8 }).join('\n'));
  for (const view of [null, { keys: dict.groups['Test cloudlets'] }]) {
    const g = T.analyzeGfa(p.rLines, dict, view);
    for (const prov of g.providers) {
      assert.equal(countLines(T.buildGfaDrillQuery(prov.drill, p.report.gfaColumn), p.lines), prov.n, prov.key);
      for (const fld of prov.fields) for (const x of fld.values) {
        assert.equal(countLines(T.buildGfaDrillQuery(x.drill, p.report.gfaColumn), p.lines), x.count, `${prov.key} #${fld.k + 1} = ${x.v}`);
      }
    }
    // Provider "1" must not be found inside other cloudlets' fields.
    const one = g.providers.find((x) => x.key === 'cl/1');
    assert.ok(one.lengths.every(([len]) => len === 10), JSON.stringify(one.lengths));
  }
  // Trace honours the entry ends too.
  const g = T.analyzeGfa(p.rLines, dict, { keys: ['cl/1'] });
  const n = T.gfaTrace(p.rLines, 'lbl_a', g.viewDrill, new Set(g.providerKeys), g.ends).length;
  assert.ok(n > 0);
  assert.equal(countLines(T.buildGfaDrillQuery([{ trace: 'lbl_a' }, ...g.viewDrill], p.report.gfaColumn), p.lines), n);
});

// ---------- Numbers ----------
test('per-cloudlet figures: matched, not run, policy errors, cost percentiles and per-rule status', () => {
  const lines = [
    r({ gfa: 'cl=//0//1/1/ruleA/-/#10', status: 200 }),
    r({ gfa: 'cl=//0//1/1/ruleA/-/#20', status: 503 }),
    r({ gfa: 'cl=//0//1/1/ruleB/E1/#30,4', status: 404 }),
    r({ gfa: 'cl=//0/m/1/0//-/#40', status: 200 }),
    r({ gfa: 'cl=//0//1/0//-/#50', status: 200 }),
    r({ gfa: 'nsx=//aa/1', status: 200 }),
    r({ status: 200 }),
  ];
  const p = T.parseLogText(lines.join('\n'));
  const c = T.analyzeCloudlets(p.rLines, T.validateGfaDictionary(CLOUDLET_TEST_DICT));
  assert.equal(c.total, 7);
  assert.equal(c.withCloudlet, 5);
  const z = c.rows.find((x) => x.key === 'cl/0');
  assert.equal(z.title, 'Zero');
  assert.equal(z.n, 5);
  assert.equal(z.ran.n, 3);
  assert.equal(z.off.n, 1);
  assert.deepEqual(z.off.reasons.map((x) => [x.v, x.meaning]), [['m', 'off by config']]);
  assert.equal(z.errors.n, 1);
  assert.deepEqual(z.cost && [z.cost.p50, z.cost.p95], [30, 50]);
  assert.deepEqual(z.rules.map((x) => [x.v, x.count, x.r4, x.r5]), [['ruleA', 2, 0, 50], ['ruleB', 1, 100, 0]]);
  // Fields without a role give "—" in the table rather than a made-up zero.
  assert.equal(c.rows.length, 1);
  // No dictionary, or one without a cloudlets group: nothing to show.
  assert.equal(T.analyzeCloudlets(p.rLines, null), null);
  assert.equal(T.analyzeCloudlets(p.rLines, { providers: {} }), null);
});
