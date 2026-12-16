const assert = require('node:assert/strict');
const { test } = require('node:test');

globalThis.localStorage = { getItem() { return null; }, setItem() {} };
const els = {};
globalThis.document = { querySelectorAll() { return []; }, getElementById(id) { return els[id] ??= { innerHTML: '' }; } };
globalThis.setTimeout = resolve => { queueMicrotask(resolve); return 0; };

const WETH = 10n ** 18n;
const NOW = Math.floor(Date.now() / 1000);

async function site() {
  return {
    ...await import('../../site/static/config.js'),
    ...await import('../../site/static/sync-status.js'),
  };
}

// One lane whose every on-chain read is in its healthy position, and a registry holding the one ACTIVE
// consolidated record. Each test moves exactly the fact it is about.
async function fixture({ status = 0n, lane = {}, regs, don, attributes = '0x' } = {}) {
  const s = await site();
  const L = s.LANES.find(l => l.name === 'Arbitrum');
  const d = {
    creAuthor: s.AUTO_SAFE, creForwarderActual: L.creForwarder, callAllowed: true,
    stForwarder: L.creReceiver, triggerHasRole: true,
    shouldSync: 8n * WETH, canSync: true, float: 5n * WETH / 10n, maxFees: WETH / 8n,
    lastExec: BigInt(NOW - 200_000), delay: 43_200n, ...lane,
  };
  const record = ['0x' + '0'.repeat(64), s.AUTO_SAFE, 1n, status, s.CRE_WORKFLOW_NAME, '', '',
    s.CRE_WORKFLOW_NAME, attributes, don ?? s.DON_FAMILY];
  const registry = regs === undefined ? [{ owner: s.AUTO_SAFE, workflows: [record], linked: true }] : regs;
  const path = s.automationPath(s.registrationChecks(registry), s.gateChecks(L, d, registry));
  return { ...s, L, d, registry, path };
}
const NONE = { n: 0, last: null, first: null };   // the forwarder log was read and holds no failed report
const GRACE = 4500;                                // an hourly tick plus the quarter-hour of slack
const failed = (ts, n = 1) => Array.from({ length: n }, (_, i) =>
  ({ ok: false, ts: ts - i * 3600, block: 1000 - i, logIndex: 0, tx: '0x' + String(i % 10).repeat(64) }));

test('a due lane awaits the DON only when the whole report path was read and is open', async () => {
  const { path, d, syncState } = await fixture();
  assert.equal(path.state, 'open');
  const s = syncState(d, { path, fails: { n: 0, last: null, first: null } });
  assert.deepEqual([s.level, s.label], ['warn', 'DUE']);
  assert.match(s.note, /awaiting DON/);
});

test('an open path does not forecast a report while the forwarder log is unread', async () => {
  // The state on every page load before the log lands, and for good when its endpoint is down — with
  // 24 reverted reports sitting in that log, "awaiting DON" here is the label this work set out to remove.
  const { path, d, syncState } = await fixture();
  assert.equal(path.state, 'open');
  const s = syncState(d, { path, fails: null });
  assert.deepEqual([s.level, s.label], ['warn', 'DUE']);
  assert.match(s.note, /attempts unread/);
  assert.doesNotMatch(s.note + s.title, /awaiting/);
});

test('a lane due for longer than the schedule allows is late, and "no report" needs the log to say so', async () => {
  const { path, d, syncState } = await fixture();       // due since NOW - 156,800 s
  const none = syncState(d, { path, fails: NONE, graceS: GRACE });
  assert.deepEqual([none.level, none.label], ['crit', 'UNDELIVERED']);
  assert.match(none.note, /no report/);
  const unread = syncState(d, { path, fails: null, graceS: GRACE });
  assert.deepEqual([unread.level, unread.label], ['crit', 'OVERDUE']);
  assert.match(unread.note, /attempts unread/);
  assert.doesNotMatch(unread.note + unread.title, /no report for|awaiting/);

  // inside the window it is an ordinary wait, and without a known window lateness is not asserted
  const fresh = { ...d, lastExec: BigInt(NOW - 43_200 - 600) };
  assert.match(syncState(fresh, { path, fails: NONE, graceS: GRACE }).note, /awaiting DON/);
  assert.match(syncState(d, { path, fails: NONE }).note, /awaiting DON/);

  // a pause explains the missing report; it is not reported as a late one
  const paused = await fixture({ status: 1n });
  assert.equal(paused.syncState(paused.d, { path: paused.path, fails: NONE, graceS: GRACE }).label, 'AUTOMATION PAUSED');
});

test('both tabs render one classification of a due lane', async () => {
  const dead = '0x' + 'de'.repeat(20);
  const open = await fixture(), paused = await fixture({ status: 1n });
  const blocked = await fixture({ lane: { creForwarderActual: dead } }), dark = await fixture({ regs: null });
  const fresh = { ...open.d, lastExec: BigInt(NOW - 43_200 - 600) };
  const fails = open.cycleFailures(failed(NOW - 600, 3), open.d);
  const { deliveryState } = await import('../../site/static/automation.js');
  const cases = [
    ['awaiting',        fresh,   { path: open.path, fails: NONE, graceS: GRACE },      'DUE',                'DUE'],
    ['attempts-unread', fresh,   { path: open.path, fails: null, graceS: GRACE },      'DUE',                'DUE'],
    ['path-unread',     fresh,   { path: dark.path, fails: NONE, graceS: GRACE },      'DUE',                'DUE'],
    ['undelivered',     open.d,  { path: open.path, fails: NONE, graceS: GRACE },      'UNDELIVERED',        'DUE, UNDELIVERED'],
    ['overdue',         open.d,  { path: dark.path, fails: null, graceS: GRACE },      'OVERDUE',            'DUE, OVERDUE'],
    ['failed',          open.d,  { path: paused.path, fails, graceS: GRACE },          'SYNC FAILED',        'FAILED'],
    ['paused',          open.d,  { path: paused.path, fails: NONE, graceS: GRACE },    'AUTOMATION PAUSED',  'DUE, PAUSED'],
    ['blocked',         open.d,  { path: blocked.path, fails: NONE, graceS: GRACE },   'AUTOMATION BLOCKED', 'DUE, BLOCKED'],
    ['refused',         { ...open.d, canSync: false }, { path: open.path, fails, graceS: GRACE }, 'BLOCKED', 'DUE, BLOCKED'],
  ];
  for (const [kind, d, auto, overview, delivery] of cases) {
    assert.equal(open.dueVerdict(d, auto).kind, kind);
    assert.equal(open.syncState(d, auto).label, overview, kind);
    const del = deliveryState(open.L, d, auto);
    assert.deepEqual([del.kind, del.label], [kind, delivery]);
    // only the one kind that read everything and found nothing wrong forecasts a report
    const text = [open.syncState(d, auto).note, del.note].join(' ');
    assert.equal(/awaiting/.test(text), kind === 'awaiting', kind);
  }
});

test('a workflow paused in the registry reads AUTOMATION PAUSED, due or not', async () => {
  const due = await fixture({ status: 1n });
  assert.deepEqual([due.path.state, due.path.switches], ['paused', ['workflow']]);
  const s = due.syncState(due.d, { path: due.path, fails: { n: 0 } });
  assert.deepEqual([s.level, s.label], ['warn', 'AUTOMATION PAUSED']);
  assert.match(s.note, /8 WETH due · not syncing/);
  assert.doesNotMatch(s.note + s.title, /awaiting/);

  const idle = await fixture({ status: 1n, lane: { shouldSync: 0n } });
  const quiet = idle.syncState(idle.d, { path: idle.path, fails: { n: 0 } });
  assert.deepEqual([quiet.level, quiet.label, quiet.note], ['warn', 'AUTOMATION PAUSED', 'via workflow']);
});

test('triggerSync off the allow-list is a pause, and it is known before the registry loads', async () => {
  const { path, d, syncState } = await fixture({ lane: { callAllowed: false }, regs: null });
  assert.deepEqual([path.state, path.switches, path.unread], ['paused', ['allow-list'], ['registry']]);
  assert.equal(syncState(d, { path, fails: null }).label, 'AUTOMATION PAUSED');
});

test('both switches off are both named', async () => {
  const { path, pathDetail } = await fixture({ status: 1n, lane: { callAllowed: false } });
  assert.deepEqual(path.switches, ['workflow', 'allow-list']);
  assert.match(pathDetail(path), /PAUSED in the L1 registry and triggerSync\(\) is off/);
});

test('reports that reverted for the due sync read SYNC FAILED, and say when automation was then paused', async () => {
  const open = await fixture();
  const fails = open.cycleFailures(failed(NOW - 600, 24), open.d);
  assert.equal(fails.n, 24);
  const s = open.syncState(open.d, { path: open.path, fails });
  assert.deepEqual([s.level, s.label, s.note], ['crit', 'SYNC FAILED', '24 reports reverted']);

  const paused = await fixture({ status: 1n, lane: { callAllowed: false } });
  const after = paused.syncState(paused.d, { path: paused.path, fails });
  assert.deepEqual([after.level, after.label, after.note], ['crit', 'SYNC FAILED', '24 reports reverted · paused']);
});

test('a failed report counts only for the sync that is due now', async () => {
  const { d, cycleFailures } = await fixture();
  const dueSince = Number(d.lastExec + d.delay);
  // newest first: two failures, a success, then an older failure the success already resolved
  const run = [...failed(NOW - 60, 2), { ok: true, ts: NOW - 9000, block: 900, logIndex: 0 }, ...failed(NOW - 20_000)];
  assert.equal(cycleFailures(run, d).n, 2);
  // a revert from before the lane could be due is the gates working, not a failed sync
  assert.equal(cycleFailures(failed(dueSince - 1), d).n, 0);
  assert.equal(cycleFailures(failed(dueSince), d).n, 1);
  assert.equal(cycleFailures([], d).n, 0);
  // unread is not "none failed"
  assert.equal(cycleFailures(undefined, d), null);
  // and without the moment the lane became due, a failed row cannot be placed in this cycle or before it
  assert.equal(cycleFailures(failed(NOW - 900_000), { ...d, lastExec: null }), null);
  assert.equal(cycleFailures(failed(NOW - 60), { ...d, delay: null }), null);
});

test('failed reports on a lane with nothing due do not raise SYNC FAILED', async () => {
  const { path, d, syncState, cycleFailures } = await fixture({ lane: { shouldSync: 0n, lastExec: BigInt(NOW - 60) } });
  const fails = cycleFailures(failed(NOW - 30, 3), { ...d, lastExec: BigInt(NOW - 200_000) });
  assert.equal(fails.n, 3);
  const s = syncState(d, { path, fails });
  assert.deepEqual([s.level, s.label], ['ok', 'COOLDOWN']);
});

test('an unread registry never turns into "awaiting DON" or into a pause', async () => {
  const { path, d, syncState } = await fixture({ regs: null });
  assert.equal(path.state, 'unknown');
  const s = syncState(d, { path, fails: null });
  assert.deepEqual([s.level, s.label], ['warn', 'DUE']);
  assert.match(s.note, /automation unread/);
  // and with no automation facts at all
  assert.match(syncState(d, undefined).note, /automation unread/);
});

test('an unread L2 gate conjunct is unread, not blocked and not paused', async () => {
  const { path, L, d, registry, gateChecks } = await fixture({ lane: { callAllowed: null, triggerHasRole: null } });
  const cells = gateChecks(L, d, registry);
  assert.deepEqual(cells.filter(c => c.value === 'unread').map(c => c.key), ['triggerSync allow-listed', 'SYNC_ROLE held']);
  assert.ok(cells.every(c => c.level !== 'crit' && !c.paused));
  assert.equal(path.state, 'unknown');
});

test('a broken path outranks a pause and is critical only while a sync is due', async () => {
  const dead = '0x' + 'de'.repeat(20);
  const due = await fixture({ status: 1n, lane: { creForwarderActual: dead } });
  assert.deepEqual([due.path.state, due.path.broken], ['blocked', ['CRE forwarder not accepted']]);
  const s = due.syncState(due.d, { path: due.path, fails: { n: 0 } });
  assert.deepEqual([s.level, s.label], ['crit', 'AUTOMATION BLOCKED']);
  assert.match(s.note, /8 WETH due — CRE forwarder not accepted/);

  const idle = await fixture({ lane: { creForwarderActual: dead, shouldSync: 0n } });
  const quiet = idle.syncState(idle.d, { path: idle.path, fails: { n: 0 } });
  assert.deepEqual([quiet.level, quiet.label, quiet.note], ['warn', 'IMPAIRED', 'automation: CRE forwarder not accepted']);

  const none = await fixture({ regs: [] });
  assert.deepEqual(none.path.broken, ['no workflow registered']);

  // a pause on top of a wrong DON family is a broken record that is also paused, never "just paused"
  const both = await fixture({ status: 1n, don: 'zone-b' });
  assert.deepEqual([both.path.state, both.path.broken, both.path.switches], ['blocked', ['wrong DON family'], ['workflow']]);
});

test('a broken condition is named by what is wrong, never by the condition that should hold', async () => {
  const { L, d, registry, gateChecks } = await fixture();
  const cells = gateChecks(L, d, registry);
  assert.ok(cells.every(c => c.fail && c.fail !== c.key));
  assert.ok(cells.every(c => /\bnot\b|≠|off|rejects|revoked/.test(c.fail)), 'every failure phrase reads as a failure');

  // nothing due and SYNC_ROLE revoked: the trigger's own refusal, as before this change
  const lost = await fixture({ lane: { shouldSync: 0n, canSync: false, triggerHasRole: false } });
  const s = lost.syncState(lost.d, { path: lost.path, fails: NONE });
  assert.deepEqual([s.level, s.label, s.note], ['warn', 'IMPAIRED', 'SYNC_ROLE lost']);
  assert.deepEqual(lost.path.broken, ['SYNC_ROLE revoked']);
});

test('the trigger refusing the sync and unreadable predicates keep their own labels', async () => {
  const blocked = await fixture({ status: 1n, lane: { canSync: false, float: 0n } });
  const s = blocked.syncState(blocked.d, { path: blocked.path, fails: blocked.cycleFailures(failed(NOW - 60), blocked.d) });
  assert.deepEqual([s.level, s.label], ['crit', 'BLOCKED']);
  assert.match(s.note, /float below maxFees/);

  const dark = await fixture({ lane: { shouldSync: null } });
  assert.equal(dark.syncState(dark.d, { path: dark.path, fails: null }).label, 'UNREADABLE');
});

// ── the forwarder log reader ─────────────────────────────────────────────────
const word = v => '0x' + BigInt(v).toString(16).padStart(64, '0');
function rpc(logsFor, seen = []) {
  return async (url, init) => {
    const body = JSON.parse(init.body);
    const reply = call => {
      seen.push({ url: String(url), ...call });
      const result = call.method === 'eth_blockNumber' ? '0x' + (1_234_567).toString(16)
        : call.method === 'eth_getBlockByNumber' ? { timestamp: '0x' + (7000 + Number(call.params[0])).toString(16) }
        : logsFor(call.params[0]);
      return { jsonrpc: '2.0', id: call.id, result };
    };
    return { ok: true, status: 200, json: async () => Array.isArray(body) ? body.map(reply) : reply(body) };
  };
}

test('report attempts are read from the forwarder for this receiver, in cacheable ranges, newest first', async () => {
  const { LANES, REPORT_PROCESSED_TOPIC } = await site();
  const { reportAttempts } = await import('../../site/static/automation.js');
  const L = LANES.find(l => l.name === 'Optimism');
  const receiver = '0x' + L.creReceiver.slice(2).toLowerCase().padStart(64, '0');
  const log = (block, ok, extra = {}) => ({ topics: [REPORT_PROCESSED_TOPIC, receiver, word(block), word(2)],
    data: word(ok ? 1 : 0), blockNumber: '0x' + block.toString(16), logIndex: '0x1',
    transactionHash: word(block), ...extra });
  const seen = [];
  globalThis.fetch = rpc(filter => Number(filter.toBlock) === 1_234_567
    ? [log(1_230_001, true, { blockTimestamp: '0x64' }), log(1_230_500, false)] : [], seen);

  const rows = await reportAttempts(L);

  assert.deepEqual(rows.map(a => [a.block, a.ok, a.ts]), [[1_230_500, false, 7000 + 1_230_500], [1_230_001, true, 100]]);
  const queries = seen.filter(c => c.method === 'eth_getLogs');
  assert.ok(queries.every(c => c.url === L.attempts.rpc));
  // the undated row's block is asked of the endpoint that returned the row, and only that row's
  const stamps = seen.filter(c => c.method === 'eth_getBlockByNumber');
  assert.deepEqual(stamps.map(c => [c.url, Number(c.params[0])]), [[L.attempts.rpc, 1_230_500]]);
  assert.ok(queries.every(c => c.params[0].address === L.creForwarder));
  assert.ok(queries.every(c => c.params[0].topics[0] === REPORT_PROCESSED_TOPIC && c.params[0].topics[1] === receiver));
  // every page starts on a range boundary, and together they reach back at least `tail` blocks
  assert.ok(queries.every(c => Number(c.params[0].fromBlock) % L.attempts.range === 0));
  assert.ok(Math.min(...queries.map(c => Number(c.params[0].fromBlock))) <= 1_234_567 - L.attempts.tail);
  assert.ok(queries.every(c => Number(c.params[0].toBlock) - Number(c.params[0].fromBlock) < L.attempts.range));
});

test('a log the reader cannot vouch for fails the read instead of being skipped', async () => {
  const { LANES, REPORT_PROCESSED_TOPIC } = await site();
  const { reportAttempts } = await import('../../site/static/automation.js');
  const L = LANES.find(l => l.name === 'Linea');
  const receiver = '0x' + L.creReceiver.slice(2).toLowerCase().padStart(64, '0');
  const good = { topics: [REPORT_PROCESSED_TOPIC, receiver, word(1), word(2)], data: word(0),
    blockNumber: '0x10', logIndex: '0x0', blockTimestamp: '0x64', transactionHash: word(9) };
  for (const bad of [
    { ...good, topics: [REPORT_PROCESSED_TOPIC, word(0xdead), word(1), word(2)] },   // another receiver's report
    { ...good, data: word(2) },                                                       // not a bool
    { ...good, transactionHash: '0x12' },
    { ...good, logIndex: undefined },                                                 // two such rows would merge
  ]) {
    globalThis.fetch = rpc(filter => Number(filter.toBlock) === 1_234_567 ? [good, bad] : []);
    await assert.rejects(reportAttempts(L), /unrecognised report log/);
  }
});

test('a lane whose forwarder log fails to load is left unread, not left on its last answer', async () => {
  const { LANES } = await site();
  const { automation, refreshAutomationAttempts } = await import('../../site/static/automation.js');
  automation.attempts = Object.fromEntries(LANES.map(L => [L.name, failed(NOW - 60)]));
  globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({}) });

  await refreshAutomationAttempts();

  assert.deepEqual(automation.attempts, {});
  assert.equal(automation.attemptErrors.length, LANES.length);
  assert.match(automation.attemptErrors[0], /HTTP 503/);
});

test('overlapping refreshes of the forwarder log are one run', async () => {
  const { automation, refreshAutomationAttempts } = await import('../../site/static/automation.js');
  globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({}) });
  const first = refreshAutomationAttempts(), second = refreshAutomationAttempts();
  assert.equal(first, second);
  await first;
  assert.notEqual(refreshAutomationAttempts(), first);   // and the next one after it settles is a new run
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(automation.attemptErrors.length, 4);
});

// ── the lane table ───────────────────────────────────────────────────────────
async function drawn({ status = 0n, don, lanes, attributes, fetch, regs }) {
  const f = await fixture({ status, don, attributes, regs });
  const { automation, refreshAutomationAttempts } = await import('../../site/static/automation.js');
  automation.regs = f.registry;
  automation.lanes = lanes ? lanes(f) : [{ L: f.L, d: f.d }];
  globalThis.fetch = fetch ?? (async () => ({ ok: false, status: 503, json: async () => ({}) }));
  await refreshAutomationAttempts();
  const html = els['automation-cards'].innerHTML;
  automation.regs = null; automation.lanes = null;
  return html;
}

test('the Workflow column shows a broken record as broken even when it is also paused', async () => {
  const html = await drawn({ status: 1n, don: 'zone-b' });
  assert.match(html, /MISCONFIGURED<\/div><div class="s">DON family: zone-b/);
  assert.doesNotMatch(html, /PAUSED<\/div><div class="s">the DON is not running it/);
  assert.doesNotMatch(html, /NaN/);
  // and a record that is only paused still reads PAUSED
  assert.match(await drawn({ status: 1n }), /PAUSED<\/div><div class="s">the DON is not running it/);
});

test('a paused record is reported in the header even when no lane could be read', async () => {
  const html = await drawn({ status: 1n, lanes: f => f.LANES.map(L => ({ L, error: 'HTTP 503' })) });
  assert.match(html, /workflow PAUSED — the DON is not running it/);
});

test('the failure note names the gas limit for what this page read: the record now, the repo, or nothing', async () => {
  const { LANES, REPORT_PROCESSED_TOPIC, CRE_CONFIG_JSON } = await site();
  const { creConfigSha } = await import('../../site/static/registry.js');
  const L = LANES.find(l => l.name === 'Arbitrum');
  const receiver = '0x' + L.creReceiver.slice(2).toLowerCase().padStart(64, '0');
  // one report for the due sync, recorded by the forwarder as failed
  const failing = () => rpc(filter => filter.address === L.creForwarder && Number(filter.toBlock) === 1_234_567
    ? [{ topics: [REPORT_PROCESSED_TOPIC, receiver, word(1), word(2)], data: word(0), blockNumber: '0x12d000',
        logIndex: '0x1', transactionHash: word(7), blockTimestamp: '0x' + (NOW - 3600).toString(16) }] : []);
  const attest = config => '0x' + Buffer.from(JSON.stringify({ v: 'cre-attest/3', config, source: '0'.repeat(64) })).toString('hex');
  const limit = Number(JSON.parse(CRE_CONFIG_JSON).writeGasLimit).toLocaleString('en-US');

  const attested = await drawn({ attributes: attest(creConfigSha), fetch: failing() });
  // the record's limit NOW — never "the report's": an update may have landed after the failed report
  assert.match(attested, new RegExp(`the registered workflow’s writeGasLimit is now ${limit} and covers the whole delivery`));
  assert.match(attested, /a report sent before the record’s last update ran under the limit registered then/);
  assert.doesNotMatch(attested, /the report’s writeGasLimit/);

  // the registered workflow commits to another config: the repo's number is not the failed reports' limit
  const ahead = await drawn({ attributes: attest('616ad39dc51a89da3913e43048e2e1150f99149436b13b2c87e45ba0ce5ce97d'), fetch: failing() });
  assert.match(ahead, new RegExp(`this repo’s config sets writeGasLimit ${limit}, but the registered workflow does not attest`));
  assert.doesNotMatch(ahead, /the registered workflow’s writeGasLimit is now/);
  // …and since that config is the one known to be registered, the record is behind, not unaccounted for
  assert.match(ahead, /repo is ahead/);
  assert.doesNotMatch(ahead, /does not match repo/);
  // a digest that is neither this repo's nor the registered one stays a mismatch
  assert.match(await drawn({ attributes: attest('f'.repeat(64)), fetch: failing() }), /does not match repo/);

  // the registry was not read: nothing is said about what the record attests to
  const unread = await drawn({ regs: null, fetch: failing() });
  assert.match(unread, /this page read no registered record, so the limit these reports ran under is not known/);
  assert.doesNotMatch(unread, /does not attest/);
});

test('the Dependencies check reads the lockfile digest of a cre-attest/4 record and claims nothing for a /3 one', async () => {
  const { CRE_LOCK_SHA256 } = await site();
  const { creConfigSha, parseAttributes } = await import('../../site/static/registry.js');
  const hex = o => '0x' + Buffer.from(JSON.stringify(o)).toString('hex');
  const v4 = lock => hex({ v: 'cre-attest/4', config: creConfigSha, source: '0'.repeat(64), lock });
  assert.equal(parseAttributes(v4(CRE_LOCK_SHA256)).kind, 'attest');
  assert.equal(parseAttributes(hex({ v: 'cre-attest/5' })).kind, 'attest-unknown');

  const dep = html => html.split('>Dependencies</div>')[1]?.split('params-check-label')[0] ?? '';
  assert.match(dep(await drawn({ attributes: v4(CRE_LOCK_SHA256) })), /matches repo/);
  assert.match(dep(await drawn({ attributes: v4('f'.repeat(64)) })), /differs from repo/);
  // the record registered before /4 says nothing about its dependencies — not a pass, not a fault
  const v3 = dep(await drawn({ attributes: hex({ v: 'cre-attest/3', config: creConfigSha, source: '0'.repeat(64) }) }));
  assert.match(v3, /not attested/);
  assert.match(v3, /cre-attest\/3 record names no lockfile/);
});
