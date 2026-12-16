import { AUTO_OWNER, AUTO_SAFE, COMMON_DEPLOYED, CRE_CONFIG_JSON, CRE_CONFIG_SHA256, CRE_DEPLOYED_CONFIG_SHA256, CRE_DEPLOYED_SOURCE_SHA256, CRE_LOCK_SHA256, CRE_WORKFLOW_NAME, DON_FAMILY, LANES, REPORT_PROCESSED_TOPIC, RPC_DEFAULTS, SYNC_TOPIC, TRIGGER_SYNC_SEL } from './config.js';
import { laneData, setAutomationFacts } from './core.js';
import { creConfigSha, findConsolidated, paramsAgreement, parseAttributes, registryData, regsUsable, WF } from './registry.js';
import { decBool, decU, pad, RPC_CONFIRMATIONS, rpcBatch, rpcBatchChunks, rpcBlockNumber, rpcBlockTimestamps, rpcFetch, rpcHistoryLogs } from './rpc.js';
import { automationPath, cycleFailures, dueFor, dueVerdict, gateChecks, pathDetail, registrationChecks } from './sync-status.js';
import { SHA256_OK } from './sha256.js';
import { syncAmount } from './sync-volume.js';
import { ago, chip, eqa, esc, fmtEth, holder, laneWho, legendHtml, netLogo, plural, setTabStatus, short, viewRefresh, who, worst } from './ui.js';

// ── CRE control plane events (CREReceiver lifecycle) ─────────────────────────
// Matched on topics[0], NOT on Blockscout's `decoded` field: the Linea explorer returns
// `decoded: null` for these events. Every argument this tab shows is indexed, so topics suffice.
const EXEC_TOPIC = '0xbe82131bb3404498c769b0511da41a4ad409fa7152562c2b6669241cbe3bb884';
const EVT = {
  [EXEC_TOPIC]:                                                           { label: 'Report executed', kind: 'exec' },
  '0x3321cda85c145617e47418aa14255e9dcbec53a753778e57591703b89a3cad31':   { label: 'Expected author', kind: 'gate' },
  '0xfbea789d6a139c51ef0f88cde81c3881e90e894fde6c8665726e118af8b13c35':   { label: 'Forwarder', kind: 'gate' },
  '0xb35b8e3487df8622d32523c450283db1844a7a279925f30df21d27bc116189d7':   { label: 'Allowed call', kind: 'gate' },
  '0x94b2de810873337ed265c5f8cf98c9cffefa06b8607f9a2f1fbaebdfbcfbef1c':   { label: 'ETH withdrawn', kind: 'flow' },
  '0x8be0079c531659141344cd1fd0a4f28419497f9722a3daafe3b4186f6b6457e0':   { label: 'Owner', kind: 'gate' },
};

// `CallExecuted` names the call but carries none of its payload: the WETH a sync moved is emitted one
// hop away, by CustomSender's own `Sync(address,uint64,bytes32,uint256)` in the SAME transaction. Read
// it from that log rather than re-deriving it from a pool balance — what moved is a fact OF the
// transaction, while a balance read afterwards is a different claim about a different moment.
// SYNC_TOPIC and syncAmount() below are the ones the Overview tile already reads: one decoder for the
// one event, so a per-sync row and the cumulative total can never disagree about what a Sync says.

// Blockscout v2 returns the emitting address as an object here and as a bare string elsewhere.
const logAddr = i => (typeof i?.address === 'string' ? i.address : i?.address?.hash ?? i?.address_hash ?? '');

// Anchored on the CustomSender that emitted it: another contract's Sync in the same transaction is a
// different lane's fact. Returns null when the logs were read and hold no such event.
const syncWeiOf = (logs, L) => {
  const log = (logs ?? []).find(i => (i.topics?.[0] ?? '').toLowerCase() === SYNC_TOPIC
    && logAddr(i).toLowerCase() === L.sender.toLowerCase());
  const amount = log ? syncAmount(log) : null;
  return amount == null ? null : amount.toString();
};

// Three outcomes, three DIFFERENT claims, none allowed to read as another:
//   e.wei = "<decimal>"  → the Sync log was read; this is the amount it names
//   e.wei = null         → the tx's logs were read and hold no Sync from this lane's CustomSender —
//                          an anomaly (the call executed but moved nothing), never shown as `0`
//   e.amtUnread = true   → the source did not answer; unknown, and it says so rather than blank
async function attachSyncAmounts(L, rows) {
  // Amounts are immutable once mined, so a previously read one is re-shown rather than re-fetched;
  // only a successful read (a string) is reused — a null is retried in case the source was lagging.
  const known = new Map((automation.logs[L.name] ?? [])
    .filter(e => typeof e.wei === 'string').map(e => [e.tx, e.wei]));
  // Selector, not target: an exec against the RETIRED trigger moved WETH just the same, and the amount
  // is anchored on the CustomSender that emitted it, not on which trigger was called.
  const syncs = rows.filter(e => e.topic === EXEC_TOPIC && '0x' + (e.topics[2] ?? '').slice(2, 10) === TRIGGER_SYNC_SEL);
  syncs.forEach(e => { if (known.has(e.tx)) e.wei = known.get(e.tx); });
  const todo = syncs.filter(e => e.wei === undefined && e.tx);
  if (!todo.length) return;
  // Receipts contain the complete transaction logs without separate explorer requests.
  let receipts = [];
  try {
    const receiptRpc = L.rpc === RPC_DEFAULTS[L.name] ? (L.receiptsRpc ?? L.rpc) : L.rpc;
    receipts = await rpcBatchChunks(receiptRpc,
      todo.map(e => ({ method: 'eth_getTransactionReceipt', params: [e.tx] })));
  } catch { todo.forEach(e => { e.amtUnread = true; }); return; }
  todo.forEach((e, i) => {
    const r = receipts[i];
    if (!r || !Array.isArray(r.logs)) { e.amtUnread = true; return; }
    e.wei = syncWeiOf(r.logs, L);
  });
}

// Explorer and cached rows end up in links and labels, so only well-formed hex passes.
const HASH = /^0x[0-9a-f]{64}$/i;
const wellFormed = e => HASH.test(e.tx ?? '') && e.topics.every(t => t == null || HASH.test(t)) &&
  /^0x[0-9a-f]*$/i.test(e.data ?? '');
const newestLaneEventFirst = (a, b) => (b.ts ?? 0) - (a.ts ?? 0) ||
  (b.block ?? 0) - (a.block ?? 0) || (b.logIndex ?? 0) - (a.logIndex ?? 0);

async function blockscoutAutomationLogs(L) {
  const res = await rpcFetch(`${L.bs}/api/v2/addresses/${L.creReceiver}/logs`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()).items ?? [];
}

export async function automationLogs(L) {
  // Arbitrum and Linea read the bounded full record from RPC. Base overlays a recent RPC tail on its
  // explorer history because that explorer can return a successful but stale page.
  const customRpc = L.rpc !== RPC_DEFAULTS[L.name];
  let items, retained = [];
  if (L.automationRpc) {
    const rpcLane = { ...L, logsRpc: customRpc ? L.rpc : L.automationRpc,
      logsBlockRange: L.automationBlockRange };
    const head = await rpcBlockNumber(rpcLane);
    // Range-aligned start: a window that slid with the head gave every page new bounds on every refresh,
    // so no cached page was ever read again and each one was stored under a new key.
    const fromBlock = Math.max(0, Math.floor((head - L.automationTailBlocks + 1) / L.automationBlockRange) * L.automationBlockRange);
    const [history, tail] = await Promise.all([
      blockscoutAutomationLogs(L),
      rpcHistoryLogs(rpcLane, L.creReceiver, [], fromBlock, head),
    ]);
    items = [...history.filter(row => row.block_number < fromBlock), ...tail];
    retained = (automation.logs[L.name] ?? []).filter(row => row.block < fromBlock)
      .map(row => row.wei === null ? { ...row, wei: undefined } : row);
  } else if (L.logsRpc) {
    const rpcLane = customRpc ? { ...L, logsRpc: L.rpc } : L;
    items = await rpcHistoryLogs(rpcLane, L.creReceiver, [], L.automationFromBlock, await rpcBlockNumber(rpcLane));
  } else {
    items = await blockscoutAutomationLogs(L);
  }
  const rows = [...new Map(items
    .filter(i => EVT[(i.topics?.[0] ?? '').toLowerCase()])
    .map(i => {
      const rpcTimestamp = i.blockTimestamp == null ? 0 : Number(BigInt(i.blockTimestamp));
      return {
        topic: i.topics[0].toLowerCase(), topics: i.topics.map(t => t && t.toLowerCase()),
        data: i.data, block: i.blockNumber == null ? i.block_number : Number(BigInt(i.blockNumber)),
        tx: i.transactionHash ?? i.transaction_hash,
        logIndex: i.logIndex == null ? i.index : Number(BigInt(i.logIndex)),
        ts: rpcTimestamp > 0 ? rpcTimestamp
          : i.block_timestamp ? Math.floor(Date.parse(i.block_timestamp) / 1000) : null,
      };
    })
    .filter(wellFormed)
    .map(row => [`${row.tx}:${row.logIndex ?? row.topics.join(':') + ':' + row.data}`, row])).values()];
  rows.push(...retained.filter(old => !rows.some(row => row.tx === old.tx &&
    (old.logIndex != null ? row.logIndex === old.logIndex
      : row.data === old.data && row.topics.join(':') === old.topics.join(':')))));
  // Some sources omit the timestamp; backfill it from the lane's own RPC by block.
  const missing = [...new Set(rows.filter(r => r.ts == null && r.block != null).map(r => r.block))];
  if (missing.length) {
    const calls = missing.map(n =>
      ({ method: 'eth_getBlockByNumber', params: ['0x' + n.toString(16), false] }));
    const blocks = await rpcBatch(L.rpc, calls);
    const stamps = new Map(missing.map((n, i) => [n, blocks[i]?.timestamp ? Number(BigInt(blocks[i].timestamp)) : null]));
    rows.forEach(r => { if (r.ts == null) r.ts = stamps.get(r.block) ?? null; });
  }
  await attachSyncAmounts(L, rows);
  return rows.sort(newestLaneEventFirst);
}

// ── Report attempts (the forwarder's own log) ────────────────────────────────
// CREReceiver emits CallExecuted only when a report's call went through, so its history can show that a
// sync happened and never that one was tried and reverted. The forwarder records both: one
// ReportProcessed per routed report, filtered here to this lane's receiver, `result` = did the receiver
// call succeed. Returns rows newest first, or throws — a log this page could not read or could not
// parse is "unread", and no row is ever dropped quietly: a skipped row is a failure that never shows.
const RECEIVER_TOPIC = L => '0x' + pad(L.creReceiver);
function parseAttempt(log, L) {
  const topics = (log.topics ?? []).map(t => String(t).toLowerCase());
  const tx = log.transactionHash, data = String(log.data ?? '');
  // The endpoint was ASKED for this topic and receiver; whether it complied is checked, not assumed.
  // The log index is required too: rows are told apart by it, and two reports in one transaction that
  // both defaulted to 0 would merge into one — a dropped row by another route.
  if (topics[0] !== REPORT_PROCESSED_TOPIC || topics[1] !== RECEIVER_TOPIC(L) || !HASH.test(tx ?? '') ||
      !/^0x0{63}[01]$/.test(data) || log.blockNumber == null || log.logIndex == null)
    throw new Error('unrecognised report log');
  const ts = log.blockTimestamp == null ? null : Number(BigInt(log.blockTimestamp));
  return { ok: data.endsWith('1'), tx: tx.toLowerCase(), block: Number(BigInt(log.blockNumber)),
    logIndex: Number(BigInt(log.logIndex)), ts: ts > 0 ? ts : null };
}
// A block's timestamp does not change once the block is behind the reorg window, so it is asked for once.
const attemptStamps = new Map();
export async function reportAttempts(L, signal) {
  const { rpc, range, tail } = L.attempts;
  const rpcLane = { ...L, logsRpc: L.rpc !== RPC_DEFAULTS[L.name] ? L.rpc : rpc, logsBlockRange: range, signal };
  const head = await rpcBlockNumber(rpcLane);
  // Range-aligned start, so every page but the newest has fixed bounds and is served from the log cache:
  // one live request a refresh instead of re-reading the whole tail.
  const fromBlock = Math.max(0, Math.floor((head - tail) / range) * range);
  const logs = await rpcHistoryLogs(rpcLane, L.creForwarder, [REPORT_PROCESSED_TOPIC, RECEIVER_TOPIC(L)], fromBlock, head);
  const rows = [...new Map(logs.map(log => parseAttempt(log, L)).map(a => [`${a.tx}:${a.logIndex}`, a])).values()];
  // The verdict compares a failure's time with the moment the lane became due, so an undated row cannot
  // be placed — backfill it, and let a failed backfill fail the read rather than guess. The endpoint
  // that returned the log is the one asked for its block: another one may not have that block yet.
  const stampKey = a => `${L.chainId}:${a.block}`;
  rows.forEach(a => { a.ts ??= attemptStamps.get(stampKey(a)) ?? null; });
  const undated = rows.filter(a => a.ts == null);
  if (undated.length) {
    const stamps = await rpcBlockTimestamps(rpcLane.logsRpc, undated.map(a => a.block), signal);
    undated.forEach(a => {
      a.ts = stamps.get(a.block);
      if (a.block <= head - RPC_CONFIRMATIONS) attemptStamps.set(stampKey(a), a.ts);
    });
  }
  return rows.sort((a, b) => b.block - a.block || b.logIndex - a.logIndex);
}

// ── Automation ───────────────────────────────────────────────────────────────
// Three planes, three verdicts, deliberately never merged into one light: the registry read ACTIVE
// throughout the 2026-08-13 → 08-16 window in which the author gate rejected every report. A lane is
// only as good as its weakest plane, and registration never carries that verdict on its own.
const AUTOMATION_CACHE_KEY = 'direct-staking-watch.automation-cache';
// How long a lane may sit DUE before "waiting for the next tick" becomes "stalled". This is DERIVED
// from the schedules the workflow actually runs, not fixed: the consolidation moved every lane from a
// 5-minute cron to one hourly cron, and a 30-minute window against an hourly tick would raise a
// critical on essentially every healthy sync — a lane goes due at `lastExecution + delay`, which has no
// relation to its minute-of-hour slot, so a normal wait is up to a full period.
//
// Floor and slack are deliberate: never tighter than the old 30 minutes, and always a quarter-hour
// beyond one full tick period, so RPC lag or a skipped tick is late rather than "undelivered".
const DUE_GRACE_FLOOR_S = 1800;
const DUE_GRACE_SLACK_S = 900;
function dueGraceSeconds(lanes) {
  const periods = (Array.isArray(lanes) ? lanes : []).map(l => cdCron(l?.schedule).periodSec);
  // An unreadable schedule must widen the window, never narrow it: a day is the longest period this
  // page can gloss, and reporting "stalled" off a cron nobody parsed would be a verdict with no basis.
  if (!periods.length || periods.some(p => p == null)) return Math.max(DUE_GRACE_FLOOR_S, 86400 + DUE_GRACE_SLACK_S);
  return Math.max(DUE_GRACE_FLOOR_S, Math.max(...periods) + DUE_GRACE_SLACK_S);
}
// A cached `wei` is fed to BigInt() by the renderer and localStorage is persistent, attacker-adjacent
// input: anything but a plain decimal string — or the `null` that means "read, no Sync log" — would
// throw mid-render and strand the tab. Downgrade an implausible one to "unread", a claim the next
// refresh re-reads, rather than trusting it or dropping the row that carries it. A row that never
// carried an amount (any event but a sync) is left exactly as it is.
const sanitizeWei = e => !('wei' in e) || e.wei === null || (typeof e.wei === 'string' && /^\d+$/.test(e.wei))
  ? e : { ...e, wei: undefined, amtUnread: true };
// `attempts` is rebuilt from the forwarder log on every load and never restored from storage: it carries
// a verdict about the sync that is due right now, and a stored list would let last week's failures — or
// last week's absence of them — speak for today. (Mined log pages behind the reorg window are cached by
// the log reader; those do not change.)
export const automation = { regs: null, regError: null, lanes: null, logs: readAutomationCache(), logErrors: [],
  attempts: {}, attemptErrors: [] };
// The registered record's attestation, published by renderAutomation for the artifact checker.
export let regAttest = null;

// The cache is persistent attacker-adjacent input: validate its SHAPE, not just that it parsed. A row
// whose topic is not in EVT would throw inside renderAutomation and strand the tab on its loader
// across every reload until localStorage is cleared by hand.
function readAutomationCache() {
  try {
    const cache = JSON.parse(localStorage.getItem(AUTOMATION_CACHE_KEY));
    if (!cache || typeof cache !== 'object') return {};
    return Object.fromEntries(Object.entries(cache)
      .filter(([name, rows]) => LANES.some(L => L.name === name) && Array.isArray(rows))
      .map(([name, rows]) => [name, rows.filter(e => e && EVT[e.topic] && Array.isArray(e.topics) && wellFormed(e)).map(sanitizeWei)]));
  } catch { return {}; }
}
function saveAutomationCache() {
  try { localStorage.setItem(AUTOMATION_CACHE_KEY, JSON.stringify(automation.logs)); } catch {}
}

const execEvents = name => (automation.logs[name] ?? []).filter(e => e.topic === EXEC_TOPIC);

// The Delivery column. For a lane with WETH due it renders dueVerdict() — the classification the Sync
// Matrix renders too — in this plane's terms: is the report path at fault. So the two tabs can word a
// due lane differently and grade it differently, and cannot disagree about which case it is.
//
// Absence of a delivery is NOT failure: the workflow signs only when a sync is due, and then only a lane
// that has been due for longer than the schedule allows is late. And absence is not the only way to
// fail: a report can be delivered and revert. That leaves nothing in CREReceiver's history — it is read
// from the forwarder's log, and it is its own verdict, FAILED, never folded into "undelivered": the DON
// did its part. For the same reason a late lane is called UNDELIVERED only when that log was read and
// holds no report; with the log unread it is OVERDUE, which is all that was observed.
//
// The idle state is named IDLE, never "delivering". A lane whose last report is weeks old is not
// delivering anything — it has nothing to deliver, which is a different claim, and collapsing the two
// would smuggle liveness back in through a label after the card structure took it out.
export function deliveryState(L, d, auto) {
  // CREReceiver's history says what was accepted and when. No verdict about a DUE lane rests on it: a
  // lane that is still due has had no successful sync since it became due, whatever the history shows.
  const loaded = Array.isArray(automation.logs[L.name]);
  const execs = execEvents(L.name);
  const base = { n: loaded ? execs.length : null, last: execs.length ? execs[0].ts : null };
  if (d.shouldSync == null || d.canSync == null)
    return { ...base, level: 'warn', label: 'UNKNOWN', note: 'sync predicates unreadable' };
  if (d.shouldSync > 0n) {
    const { kind, path, fails, dueSince, graceS } = dueVerdict(d, auto);
    const amt = `${fmtEth(d.shouldSync, 2)} WETH`;
    const late = () => `${amt} due for ${dueFor(dueSince)} — past the ${Math.round(graceS / 60)} min this cadence allows`;
    switch (kind) {
      case 'refused': return { ...base, kind, level: 'warn', label: 'DUE, BLOCKED',
        note: 'blocked on-chain, not by the DON — see Overview' };
      case 'failed': return { ...base, kind, level: 'crit', label: 'FAILED', fails,
        note: `${plural(fails.n, 'report')} reverted`,
        title: `${amt} due. ${plural(fails.n, 'report')} delivered for it since ${
          new Date(fails.first.ts * 1000).toLocaleString()} reverted in the receiver call; none succeeded.` };
      case 'paused': return { ...base, kind, level: 'warn', label: 'DUE, PAUSED', note: `${amt} held · no report expected`,
        title: `${amt} due. No report is expected while ${pathDetail(path)}.` };
      case 'blocked': return { ...base, kind, level: 'warn', label: 'DUE, BLOCKED', note: `no report can execute — ${path.broken[0]}`,
        title: `${amt} due. No report can execute: ${pathDetail(path)}.` };
      case 'undelivered': return { ...base, kind, level: 'crit', label: 'DUE, UNDELIVERED', note: `${late()}, no report`,
        title: `${late()}, and the forwarder logged no report for this lane in that time.` };
      case 'overdue': return { ...base, kind, level: 'crit', label: 'DUE, OVERDUE', note: `${late()} · report attempts unread`,
        title: `${late()}. Whether a report was delivered and reverted is not known: the forwarder log was not read.` };
      case 'path-unread': return { ...base, kind, level: 'warn', label: 'DUE', note: 'automation state unread',
        title: `${amt} due. Whether a report is coming is not known — ${pathDetail(path)}.` };
      case 'attempts-unread': return { ...base, kind, level: 'warn', label: 'DUE', note: 'report attempts unread',
        title: `${amt} due and the path is open, but the forwarder log was not read: a reverted report would not show.` };
      default: return { ...base, kind, level: 'ok', label: 'DUE', note: 'awaiting the next DON tick' };
    }
  }
  // Nothing due. What is left to say comes from the history, and with no history it is not said:
  // absence read off an unfetched history is absence-of-evidence dressed as evidence.
  if (!loaded) return { ...base, level: 'warn', label: 'UNKNOWN', note: 'delivery history not loaded' };
  if (!execs.length) return { ...base, level: 'warn', label: 'NEVER DELIVERED', note: 'no accepted report' };
  return { ...base, level: 'ok', label: 'IDLE', note: 'nothing due' };
}

// One event's human reading, from indexed topics only — Linea's explorer decodes nothing for us.
// Every field is READ from the log, never assumed: this is the card that has to stay truthful when
// someone with the owner key allow-lists a call that is not triggerSync().
const SELECTORS = { [TRIGGER_SYNC_SEL]: 'triggerSync()' };
const selName = t => {
  if (!t) return '<span class="chip crit">unreadable selector</span>';
  const sel = '0x' + t.slice(2, 10);
  return SELECTORS[sel] ?? `<span class="chip crit">unknown call ${sel}</span>`;
};
function eventDetail(e) {
  const addr = t => t ? '0x' + t.slice(-40) : null;
  // holder() resolves the name from the ADDRESS via NAMES; an unrecognised target stays a short hex
  // string rather than borrowing a label it did not earn.
  if (e.topic === EXEC_TOPIC) {
    const call = `${selName(e.topics[2])} on ${holder(addr(e.topics[1]))}`;
    // A sync's size is part of what the row reports, so an unread or absent amount is SAID, not blank.
    if (typeof e.wei === 'string') return `${call} · <strong>${fmtEth(BigInt(e.wei))} WETH</strong>`;
    if (e.wei === null) return `${call} · <span class="chip warn"><div class="m">⚠ no Sync event</div></span>`;
    if (e.amtUnread) return `${call} · <span style="color:var(--muted)">amount unread</span>`;
    return call;
  }
  if (e.topic === '0xb35b8e3487df8622d32523c450283db1844a7a279925f30df21d27bc116189d7')
    return `${selName(e.topics[2])} on ${holder(addr(e.topics[1]))} → ${decBool(e.data) ? 'allowed' : 'blocked'}`;
  if (e.topic === '0x94b2de810873337ed265c5f8cf98c9cffefa06b8607f9a2f1fbaebdfbcfbef1c')
    return `${e.data && e.data !== '0x' ? fmtEth(decU(e.data)) : '—'} ETH → ${holder(addr(e.topics[1]))}`;
  return `${holder(addr(e.topics[1]))} → ${holder(addr(e.topics[2]))}`;
}

const RECENT_EVENTS_LIMIT = 10;
export function recentAutomationEvents(logs) {
  return LANES.flatMap(L => [...(logs[L.name] ?? [])].sort(newestLaneEventFirst).map(e => ({ ...e, L })))
    .sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0))
    .slice(0, RECENT_EVENTS_LIMIT);
}

function renderAutomation() {
  const regs = automation.regs;

  // Resolved before anything renders, because the delivery verdict depends on it: the chain's published
  // params if the record carries them, this repo's copy otherwise. Both the grace window below and the
  // Deployed Parameters card read this one answer, so they cannot disagree about which cadence is live.
  const cons = findConsolidated(regs);
  const attrsHex = cons ? cons.t[WF.attributes] : null;
  const attrs = parseAttributes(attrsHex);
  regAttest = attrs.kind === 'attest' ? attrs.a : null;   // what the artifact checker verifies against
  const repoParams = (() => { try { return JSON.parse(CRE_CONFIG_JSON); } catch { return null; } })();
  // Only the verbatim-config payload puts parameters on the chain; under an attestation the table is
  // this repo's copy, vouched for by a digest. Three states, not two, and the label says which.
  const paramsSrc = (attrs.kind === 'config' ? attrs.config : null) ?? repoParams;
  const paramsOrigin = attrs.kind === 'config' ? 'chain'
    : (attrs.kind === 'attest' && attrs.a.config === creConfigSha) ? 'attested' : 'repo';
  const paramsFromChain = paramsOrigin === 'chain';
  const graceS = dueGraceSeconds(paramsSrc?.lanes);

  // Published before this tab draws, and even when it cannot draw yet: the Sync Matrix reads the same
  // facts. A copy of the attempts, so what the Overview drew from cannot change under it.
  setAutomationFacts({ regs, attempts: { ...automation.attempts }, graceS });
  const lanes = automation.lanes;
  if (!lanes) return; // the log fetch alone cannot draw the planes; first paint comes from refresh()

  // One record governs every lane, so its checks are made once, not once per lane.
  const reg = registrationChecks(regs);
  const perLane = lanes.map(l => {
    if (l.error) return null;
    const gate = gateChecks(l.L, l.d, regs);
    const path = automationPath(reg, gate), fails = cycleFailures(automation.attempts[l.L.name], l.d);
    return { L: l.L, d: l.d, reg, gate, path, del: deliveryState(l.L, l.d, { path, fails, graceS }) };
  });
  const armed = perLane.filter(p => p && p.gate.every(c => c.level === 'ok'));
  const active = perLane.filter(p => p && reg.rows?.status.level === 'ok');
  const lastDelivery = perLane.reduce((m, p) => Math.max(m, p?.del.last ?? 0), 0) || null;
  const regsRead = regsUsable(regs);
  // "unread" is not a count and "never" is not "not fetched" — each tile states which it is.
  const deliveryRead = LANES.every(L => Array.isArray(automation.logs[L.name])) && !automation.logErrors.length;
  // Name what actually blocks, rather than assuming the reason.
  const gateBlocked = [...new Set(perLane.filter(Boolean)
    .map(p => p.gate.find(c => c.level === 'crit')?.fail).filter(Boolean))];
  // A switched-off gate is its own answer: not armed, not broken, and not "unverified" either.
  const gateOff = perLane.filter(p => p && p.gate.some(c => c.paused));
  // Read off the record itself, not off the lanes: a lane whose L2 read failed still runs under it.
  const wfPaused = !!reg.rows?.status.paused;
  const failing = perLane.filter(p => p?.del.fails);

  // ── Card A2 — the parameters the registered workflow runs on ──
  // Source order is deliberate: whatever the RECORD publishes wins over this repo's copy, because the
  // question is what is deployed, not what is declared here. The repo copy is the fallback, and it is
  // labelled as such — a lane table with no chain backing must never read like a chain reading.

  // Row 1 — is there a record at all. "Not registered yet" is the EXPECTED state until the Safe executes
  // the upsert, so it is stated as a fact and kept out of the tab's status: an unstarted step is not a fault.
  const recRow = !regsUsable(regs)
    ? { level: 'warn', html: chip('warn', 'registry unread', 'L1 read failed — record state unknown'), count: true }
    : !cons
      ? { level: 'ok', html: chip('', 'not registered yet', `no workflow named ${esc(CRE_WORKFLOW_NAME)} under ${who(AUTO_SAFE)}`), count: false }
      : { level: reg.rows.status.level,
          html: chip(reg.rows.status.level, reg.rows.status.value,
            `${holder(cons.t[WF.owner])} · registered ${ago(Number(cons.t[WF.createdAt]))}`), count: true };

  // Row 2 — are the params observable on-chain at all, and do they match this page's copy? attributes is
  // arbitrary owner-written bytes the registry never reads, which is exactly what makes it usable for
  // publishing the config verbatim — and exactly why a match is an ATTESTATION, not an oracle.
  const pubRow = !cons ? { level: 'ok', html: chip('', 'n/a', 'nothing registered to publish from'), count: false }
    : attrs.kind === 'empty'
      ? { level: 'warn', html: chip('warn', 'attributes empty', 'nothing about the deployed artifacts was published — the table below is this repo\'s copy, unconfirmed'), count: true }
    : attrs.kind === 'attest'
      // The attestation publishes DIGESTS, so the lane table below stays the repo's copy — but a copy
      // whose sha256 the record commits to is a different thing from an unchecked one, and the verdict
      // says which of the two you are looking at.
      ? (attrs.a.config === creConfigSha
          ? { level: 'ok', html: chip('ok', 'matches repo', 'config.deploy.json'), count: true }
          // The record still attests to the config it was registered with and this repo has moved on:
          // an update that has not landed yet, not a record nobody can account for.
          : attrs.a.config === CRE_DEPLOYED_CONFIG_SHA256
            ? { level: 'warn', html: chip('warn', 'repo is ahead', 'the record attests to the previously registered config.deploy.json — update pending'), count: true }
          : { level: 'crit', html: chip('crit', 'does not match repo', `<span class="mono">${esc(String(attrs.a.config ?? '—').slice(0, 16))}…</span> ≠ <span class="mono">${creConfigSha.slice(0, 16)}…</span>`), count: true })
    : attrs.kind === 'config'
      ? (a => ({ level: a.level, html: chip(a.level, a.label, a.note + (a.level === 'ok' ? '' : ' — the table below shows the CHAIN\'s')), count: true }))(
          paramsAgreement(attrsHex, attrs.config, CRE_CONFIG_JSON, repoParams))
    : { level: 'crit', html: chip('crit', 'unrecognised payload', `${attrs.bytes} bytes that are neither an attestation nor a config`), count: true };

  // Row 3 — the page's own integrity. Recomputed here so a wrong constant cannot masquerade as agreement.
  const digRow = !SHA256_OK
    ? { level: 'crit', html: chip('crit', 'digest engine failed self-test', 'no digest on this page can be trusted'), count: true }
    : creConfigSha === CRE_CONFIG_SHA256
      ? { level: 'ok', html: chip('ok', 'matches pin', `<span class="mono">${CRE_CONFIG_SHA256.slice(0, 16)}…</span>`), count: true }
      : { level: 'crit', html: chip('crit', 'sha256 ≠ pin', `computed <span class="mono">${esc(creConfigSha.slice(0, 16))}…</span> — regenerate with just cre-workflow-hash`), count: true };

  // Row 3b — the source and binary the record attests to. Only the attestation can answer this: the
  // config alone never said WHICH code was uploaded, and the artifact store answers 403 to everyone.
  const srcRow = !cons || attrs.kind !== 'attest'
    ? { level: 'ok', html: chip('', 'not attested', 'no source digest is published for this record'), count: false }
    : (() => {
        const srcOk = attrs.a.source === CRE_DEPLOYED_SOURCE_SHA256;
        return { level: srcOk ? 'ok' : 'crit', count: true, html: chip(srcOk ? 'ok' : 'crit',
          srcOk ? 'matches deployment' : 'does not match deployment',
          srcOk ? 'main.ts · c944edc'
            : `<span class="mono">${esc(String(attrs.a.source ?? '—').slice(0, 16))}…</span> ≠ <span class="mono">${CRE_DEPLOYED_SOURCE_SHA256.slice(0, 16)}…</span>`) };
      })();

  // Row 3c — the dependency set compiled in beside main.ts. The source digest cannot tell two builds of
  // the same main.ts apart; the lockfile digest can. A difference is a warning, not a fault: this
  // repo's dependencies may simply have moved on since the registration.
  const lockRow = !cons || attrs.kind !== 'attest' || attrs.a.lock == null
    ? { level: 'ok', html: chip('', 'not attested', cons && attrs.kind === 'attest' ? 'a cre-attest/3 record names no lockfile' : 'no lockfile digest is published for this record'), count: false }
    : attrs.a.lock === CRE_LOCK_SHA256
      ? { level: 'ok', html: chip('ok', 'matches repo', 'bun.lock'), count: true }
      : { level: 'warn', html: chip('warn', 'differs from repo', `<span class="mono">${esc(String(attrs.a.lock).slice(0, 16))}…</span> ≠ <span class="mono">${CRE_LOCK_SHA256.slice(0, 16)}…</span> — this repo’s bun.lock is not the one registered`), count: true };

  // Row 4 — the addresses the params point at. A config that is internally valid but aims at the wrong
  // receiver would still register, still run, and never deliver: worth its own row, not a footnote.
  const tgtRow = !paramsSrc ? { level: 'crit', html: chip('crit', 'params unparseable', 'neither chain nor repo yielded a config'), count: true }
    : eqa(paramsSrc.receiverAddress, COMMON_DEPLOYED.creReceiver) && eqa(paramsSrc.targetAddress, COMMON_DEPLOYED.syncTrigger)
      ? { level: 'ok', html: chip('ok', 'addresses match', `${short(COMMON_DEPLOYED.creReceiver)} → ${short(COMMON_DEPLOYED.syncTrigger)}`), count: true }
      : { level: 'crit', html: chip('crit', 'addresses off-pin',
          `receiver <span class="mono">${esc(short(paramsSrc.receiverAddress))}</span> · target <span class="mono">${esc(short(paramsSrc.targetAddress))}</span>`), count: true };

  // Same renderer the calldata explainer uses, so a lane table cannot say one thing before signing and
  // another after: one implementation, one set of issues.
  const laneTab = laneTableHtml(paramsSrc?.lanes);
  const paramsLevel = worst([recRow, pubRow, digRow, srcRow, lockRow, tgtRow].filter(r => r.count).map(r => r.level)
    .concat(cons ? laneTab.issues.map(i => i.level) : []));

  const paramsCard = `<div class="card">
    <div class="card-head">
      <h3>Deployed Parameters</h3>
      <span class="desc">Digests show what was declared, not what the DON runs.</span>
    </div>
    <div class="params-checks">
      <div class="params-check"><div class="params-check-label">Registration</div>${recRow.html}</div>
      <div class="params-check"><div class="params-check-label">Config</div>${pubRow.html}</div>
      <div class="params-check"><div class="params-check-label">Source</div>${srcRow.html}</div>
      <div class="params-check"><div class="params-check-label">Dependencies</div>${lockRow.html}</div>
      <div class="params-check"><div class="params-check-label">Config hash</div>${digRow.html}</div>
      <div class="params-check"><div class="params-check-label">Contracts</div>${tgtRow.html}</div>
    </div>
    <div class="card-head"><span class="desc">Lane triggers · <strong>${
      paramsOrigin === 'chain' ? 'on-chain config'
      : paramsOrigin === 'attested' ? 'attested repo config'
      : 'unverified repo config'}</strong> ·
      gas <span class="mono">${esc(paramsSrc?.writeGasLimit ?? '—')}</span></span></div>
    ${laneTab.html}
    ${laneTab.issues.map(i => `<div class="err-banner">${i.level === 'crit' ? '✕' : '⚠'} ${i.text}${
      i.level === 'crit' && laneTab.missing.length ? ` — ${paramsFromChain ? 'the registered config drives fewer lanes than this dashboard tracks' : 'the repo config is short a lane'}` : ''}</div>`).join('')}
  </div>`;

  const level = worst([
    paramsLevel,
    ...(automation.regError ? ['crit'] : []),
    ...lanes.filter(l => l.error).map(() => 'crit'),
    // An event-source outage means the delivery plane is unverified; a green tab must not be read off a
    // cache that could not be refreshed. The same holds for the forwarder log: with it unread, "no report
    // failed" is not something this tab can say.
    ...(automation.logErrors.length || automation.attemptErrors.length ? ['warn'] : []),
    ...(perLane.some(Boolean) ? [reg.level] : []),
    ...perLane.filter(Boolean).flatMap(p => [p.del.level, ...p.gate.map(c => c.level)]),
  ]);
  setTabStatus('automation', level === 'ok' ? null : level);

  const hero = `<div class="card hero">
    <div>
      <h2 class="serif">CRE automation</h2>
      <p>Registry, author gate, and delivery by lane.</p>
      ${viewRefresh('automation', 'Automation')}
    </div>
    <div class="stat">
      <!-- LANES, not workflows: under the consolidated layout there is ONE registration behind all four
           of these, so a tile headed "Workflows ACTIVE" would read as a count of records and be wrong. -->
      <div class="k">Lanes registered</div>
      <div class="v serif">${regsRead ? `${active.length}<span style="color:var(--muted)">/${LANES.length}</span>`
        : '<span style="color:var(--muted)">?</span>'}</div>
      <div class="s">${!regsRead ? 'registry unread — count unknown'
        : wfPaused ? 'workflow PAUSED — the DON is not running it'
        : `DON ${DON_FAMILY} · ${cons ? 'one record, four lanes' : 'no record governs a lane'}`}</div>
    </div>
    <div class="stat ${gateBlocked.length ? 'critical' : 'tinted'}">
      <div class="k">Author gate armed</div>
      <div class="v serif">${armed.length}<span style="color:var(--muted)">/${LANES.length}</span></div>
      <div class="s">${armed.length === LANES.length ? 'reports accepted'
        : gateBlocked.length ? 'blocked: ' + esc(gateBlocked.join(', '))
        : gateOff.length ? `switched off on ${plural(gateOff.length, 'lane')} — triggerSync off the allow-list`
        : 'gate state unverified — see the lane table'}</div>
    </div>
    <div class="stat ${failing.length ? 'critical' : 'tinted'}">
      <div class="k">Last delivery</div>
      <div class="v serif">${deliveryRead
        ? (lastDelivery ? ago(lastDelivery) : 'never')
        : '<span style="color:var(--muted)">unread</span>'}</div>
      <div class="s">${failing.length ? `reports reverting on ${failing.map(p => p.L.name).join(', ')}`
        : deliveryRead ? 'reports run only when sync is due'
        : 'event source unreachable — delivery history not verified'}</div>
    </div>
  </div>`;

  const laneRows = perLane.map((p, i) => {
    if (!p) return `<tr><td>${laneWho(lanes[i].L)}</td><td colspan="4">${chip('crit', 'RPC error', esc(lanes[i].error))}</td></tr>`;
    // Broken outranks paused on both planes: a pause that sits on top of a wrong DON family or an
    // unlinked author must not read as "just paused". So the broken check is looked for first, among
    // the checks that are not a switch — not taken as "the first check that is not ok".
    const regBroken = reg.rows
      ? [['status', reg.rows.status], ['DON family', reg.rows.don], ['tag', reg.rows.tag]]
          .find(([, c]) => c.level !== 'ok' && !c.paused)
      : null;
    const registration = !reg.rows
      ? (reg.unread ? chip('warn', 'UNKNOWN', 'registry unread') : chip('crit', 'MISSING', 'workflow not registered'))
      : regBroken ? chip(regBroken[1].level, 'MISCONFIGURED', `${regBroken[0]}: ${regBroken[1].value}`,
          reg.rows.status.paused ? 'The record is also PAUSED in the L1 WorkflowRegistry.' : null)
      : reg.rows.status.paused ? chip('warn', 'PAUSED', 'the DON is not running it',
          'The workflow record reads PAUSED in the L1 WorkflowRegistry — set by its owner; the DON runs no lane of it.')
      : chip('ok', 'ACTIVE', `<span class="mono">${esc(CRE_WORKFLOW_NAME)}</span> · one record, four lanes`);
    const gateBad = p.gate.find(c => c.level === 'crit'), gateUnread = p.gate.find(c => c.level !== 'ok' && !c.paused);
    const gate = gateBad ? chip('crit', 'BLOCKED', gateBad.fail)
      : p.gate.some(c => c.paused) ? chip('warn', 'PAUSED', 'triggerSync off the allow-list',
          'CREReceiver.isCallAllowed(SyncTrigger, triggerSync) is false: a report would be rejected with CallNotAllowed.')
      : gateUnread ? chip('warn', 'UNKNOWN', gateUnread.key)
      : chip('ok', 'ARMED');
    // What the failed reports themselves cannot say is WHY. Two readings sit next to the verdict instead
    // of a guess, each named for what it measures, because they are NOT the same quantity: the estimate is
    // for a transaction of its own (its base cost and, on Arbitrum, its L1 data fee included; the
    // forwarder's and CREReceiver's work left out), while writeGasLimit caps the whole report, of which
    // the receiver call gets less and the trigger less again. On 2026-12-13 the estimate read ≈655k under
    // a 750,000 limit and the reports were running out of gas. Observations to start from — the trace of
    // the failed transaction is the diagnosis.
    const gasLimit = Number(paramsSrc?.writeGasLimit);
    const failNote = !p.del.fails ? '' : `<div class="cell-note" title="${esc('The estimate is eth_estimateGas for a transaction sent from CREReceiver straight to SyncTrigger: it includes that transaction’s base cost and, on Arbitrum, its L1 data fee, and leaves out what the forwarder and CREReceiver spend before the call. writeGasLimit caps the whole report transaction; the receiver call gets less than that, and the trigger less again. The two are not like for like — a report can run out of gas with the estimate below the limit.')}">last ${ago(p.del.fails.last.ts)} · ${
      p.d.syncGas != null
        ? `triggerSync() simulated on its own succeeds, est. ≈${Math.round(Number(p.d.syncGas) / 1000)}k gas as a separate transaction`
        : 'triggerSync() simulated on its own: no successful simulation'
      } · ${!(Number.isFinite(gasLimit) && gasLimit > 0)
        ? 'the report’s writeGasLimit is not known to this page'
        // A limit belongs to each report; what this page reads is the record as it is NOW. So the number
        // is named for what it is: nothing when no record was read, this repo's copy when the record
        // does not attest to it, and otherwise the record's current limit — which an update may have
        // changed since the failed report was sent (the record keeps no time of its last update).
        : !cons
          ? `this repo’s config sets writeGasLimit ${gasLimit.toLocaleString('en-US')}; this page read no registered record, so the limit these reports ran under is not known`
        : paramsOrigin === 'repo'
          ? `this repo’s config sets writeGasLimit ${gasLimit.toLocaleString('en-US')}, but the registered workflow does not attest to that config — these reports may have run under another limit`
          : `the registered workflow’s writeGasLimit is now ${gasLimit.toLocaleString('en-US')} and covers the whole delivery — not like for like; a report sent before the record’s last update ran under the limit registered then`
      } · <a href="${p.L.explorer}/tx/${p.del.fails.last.tx}" target="_blank" title="${p.del.fails.last.tx}">last failed tx&thinsp;↗</a></div>`;
    return `<tr>
      <td>${laneWho(p.L)}</td>
      <td>${registration}</td>
      <td>${gate}</td>
      <td>${chip(p.del.level, p.del.label, p.del.note, p.del.title ?? p.del.note)}${failNote}</td>
      <td><span class="num"><div class="m">${p.del.last ? ago(p.del.last) : '—'}</div>
          <div class="s">${p.del.last ? new Date(p.del.last * 1000).toLocaleString()
            : p.del.n == null ? 'history not loaded' : 'no accepted report'}</div></span></td>
    </tr>`;
  }).join('');

  const laneCard = `<div class="card">
    <div class="card-head">
      <h3>Automation by lane</h3>
      ${legendHtml()}
    </div>
    ${automation.regError ? `<div class="err-banner">✕ registry unreadable: ${esc(automation.regError)}</div>` : ''}
    ${automation.logErrors.length ? `<div class="err-banner">⚠ event source unreachable: ${automation.logErrors.map(esc).join(', ')} · showing cached history<button class="retry" data-action="automation-retry">⟳ retry</button></div>` : ''}
    ${automation.attemptErrors.length ? `<div class="err-banner">⚠ forwarder log unreachable: ${automation.attemptErrors.map(esc).join(', ')} · a reverted report would not show<button class="retry" data-action="automation-retry">⟳ retry</button></div>` : ''}
    <div class="scroll-x"><table class="syncm">
      <tr><th>Lane</th><th>Workflow</th><th>Author gate</th><th>Delivery</th><th>Last accepted report</th></tr>
      ${laneRows}
    </table></div>
  </div>`;

  // Recent control-plane history.
  const visibleEvents = recentAutomationEvents(automation.logs);
  const evRows = visibleEvents.map(e => `<tr>
    <td><span class="num"><div class="m">${ago(e.ts)}</div>
        <div class="s">${e.ts ? new Date(e.ts * 1000).toLocaleString() : 'block ' + e.block}</div></span></td>
    <td><span class="who"><span class="avatar">${netLogo(e.L)}</span><span class="name">${e.L.name}</span></span></td>
    <td><span class="tag ${EVT[e.topic].kind === 'exec' ? 'sync' : ''}">${EVT[e.topic].label}</span></td>
    <td>${eventDetail(e)}</td>
    <td><a href="${e.L.explorer}/tx/${e.tx}" target="_blank" title="${e.tx}" class="mono">${short(e.tx)}&thinsp;↗</a></td>
  </tr>`).join('');
  const missingLanes = LANES.filter(L => !Array.isArray(automation.logs[L.name])).map(L => L.name);
  const evCard = `<div class="card">
    <div class="card-head">
      <h3>Recent events</h3>
      <span class="desc">Latest ${RECENT_EVENTS_LIMIT} events across all lanes.</span>
    </div>
    ${automation.logErrors.length || missingLanes.length ? `<div class="err-banner">⚠ incomplete: ${
      [...automation.logErrors.map(esc), ...missingLanes.map(n => n + ' (not loaded)')].join(', ')} — rows below are cached or partial</div>` : ''}
    ${evRows ? `<div class="scroll-x"><table>
      <tr><th>Age</th><th>Lane</th><th>Event</th><th>Detail</th><th>Tx</th></tr>${evRows}</table></div>`
      : '<div class="err-banner">no CREReceiver events found</div>'}
  </div>`;

  document.getElementById('automation-cards').innerHTML = hero + laneCard + paramsCard + evCard;
}

// ── Lane triggers: the crons and networks a config actually registers ────────
// One workflow, four cron triggers, and the only place they exist is the config — which the registry
// stores as a 403-gated URL. Wherever a copy of that config IS available (published in `attributes`, or
// this page's own pinned copy), it is worth reading properly rather than echoing: a six-field CRE cron
// misread as five-field crontab, a duplicated selector, or two lanes landing in the same minute are all
// silent at registration and only surface as behaviour weeks later.
const laneOfSelector = sel => LANES.find(L => String(sel ?? '') === `ethereum-mainnet-${L.name.toLowerCase()}-1`) ?? null;

// CRE cron carries a SECONDS field first — six fields, not crontab's five. Reading "0 15 * * * *" with
// crontab habits gives a different schedule entirely, which is why the field count is a verdict and not
// a formatting detail.
function cdCron(schedule) {
  const f = String(schedule ?? '').trim().split(/\s+/).filter(Boolean);
  if (f.length === 5) return { level: 'crit', reads: 'five fields — crontab, not CRE', periodSec: null,
    note: 'CRE takes six fields, seconds first; a five-field expression means something else here', next: [] };
  if (f.length !== 6) return { level: 'crit', reads: `${f.length} field${f.length === 1 ? '' : 's'}`, periodSec: null,
    note: 'expected six: sec min hour day month weekday', next: [] };
  const [sec, min, hour, dom, mon, dow] = f;
  const pad = n => String(n).padStart(2, '0');
  const step = spec => (/^\*\/[1-9]\d*$/.test(spec) ? Number(spec.slice(2)) : null);
  const fixed = spec => (/^\d+$/.test(spec) ? Number(spec) : null);
  const known = spec => spec === '*' || fixed(spec) !== null || step(spec) !== null;
  const hits = (spec, v) => spec === '*' || fixed(spec) === v || (step(spec) !== null && v % step(spec) === 0);

  // Only the shapes this system uses are glossed, and the seconds field must be a fixed value — the
  // scan below walks minutes, so a wildcard second would be described by a search that never looked at
  // seconds. Anything else is reported as un-glossed rather than guessed at.
  const s0 = fixed(sec);
  if (s0 === null || ![min, hour].every(known) || dom !== '*' || mon !== '*' || dow !== '*')
    return { level: 'warn', reads: 'pattern not glossed here', periodSec: null,
      note: 'read the six fields directly — this page only spells out the shapes this system uses', next: [] };
  if (s0 > 59 || fixed(min) > 59 || fixed(hour) > 23)
    return { level: 'crit', reads: 'value out of range', periodSec: null,
      note: 'seconds and minutes run 0–59, hours 0–23', next: [] };

  const mStep = step(min), hStep = step(hour), mFix = fixed(min), hFix = fixed(hour);
  const reads =
    hour === '*' && min === '*' ? `every minute at :${pad(s0)}`
    : hour === '*' && mStep ? `every ${mStep} minutes at :${pad(s0)}`
    : hour === '*' && mFix !== null ? `every hour at :${pad(mFix)}:${pad(s0)}`
    : hStep && mFix !== null ? `every ${hStep} hours at :${pad(mFix)}:${pad(s0)}`
    : hFix !== null && mFix !== null ? `once a day at ${pad(hFix)}:${pad(mFix)}:${pad(s0)}`
    : `sec ${sec} · min ${min} · hour ${hour}`;

  // Next fires by scanning forward minute by minute (bounded to 48h), which handles every shape above
  // without a per-shape formula. The PERIOD is then read off the gaps rather than assumed — for a step
  // expression that does not divide the hour, gaps are uneven, so the widest one is the honest answer.
  const now = new Date();
  const next = [];
  let t = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours(), now.getUTCMinutes(), s0));
  for (let i = 0; i < 2880 && next.length < 4; i++) {
    if (t > now && hits(hour, t.getUTCHours()) && hits(min, t.getUTCMinutes())) next.push(new Date(t));
    t = new Date(t.getTime() + 60e3);
  }
  const gaps = next.slice(1).map((d, i) => (d - next[i]) / 1000);
  return { level: 'ok', reads, note: null, next: next.slice(0, 2),
    periodSec: gaps.length ? Math.max(...gaps) : null };
}

// Renders the lane table shared by the Deployed Parameters card and the calldata explainer, and returns
// the issues it found so the caller can fold them into its own verdict instead of re-deriving them.
export function laneTableHtml(lanes) {
  const list = Array.isArray(lanes) ? lanes : [];
  const issues = [];
  const seen = new Set(), minutes = new Map();
  const rows = list.map((ln, i) => {
    const sel = String(ln?.chainSelectorName ?? '');
    const L = laneOfSelector(sel);
    const c = cdCron(ln?.schedule);
    if (!L) issues.push({ level: 'crit', text: `lane ${i + 1} names ${esc(sel) || 'no chain'} — not one of the four this system runs` });
    if (seen.has(sel)) issues.push({ level: 'crit', text: `${esc(sel)} appears twice — two triggers would write the same report to the same chain` });
    seen.add(sel);
    if (c.level !== 'ok') issues.push({ level: c.level, text: `${esc(sel) || `lane ${i + 1}`}: ${c.reads}` });
    const mm = (c.reads?.match(/^every hour at :(\d\d)/) ?? [])[1];
    if (mm != null) { minutes.set(mm, (minutes.get(mm) ?? 0) + 1); }
    return `<tr>
      <td>${L ? laneWho(L) : chip('crit', 'unknown network', esc(sel) || '(empty)')}</td>
      <td><span class="num"><div class="m mono">${esc(sel) || '—'}</div>
          <div class="s">${L ? `chain ${L.chainId}` : 'no lane on this dashboard'}</div></span></td>
      <td><span class="num"><div class="m mono">${esc(String(ln?.schedule ?? '—'))}</div>
          <div class="s">${c.level === 'ok' ? esc(c.reads) : `<span class="chip ${c.level}"><div class="m">${esc(c.reads)}</div></span>`}</div></span></td>
      <td class="s">${c.next.length
        ? `${c.next.map(d => d.toISOString().replace('T', ' ').slice(0, 19) + 'Z').join('<br>')}`
        : esc(c.note ?? '—')}</td>
    </tr>`;
  }).join('');
  [...minutes].filter(([, n]) => n > 1).forEach(([mm]) =>
    issues.push({ level: 'warn', text: `two lanes both fire at :${mm} — the stagger that keeps executions apart is gone` }));
  const missing = LANES.filter(L => !list.some(ln => laneOfSelector(ln?.chainSelectorName) === L));
  if (missing.length)
    issues.push({ level: 'crit', text: `no trigger for ${missing.map(L => L.name).join(', ')}` });
  return { issues, missing, html: `<div class="scroll-x"><table class="syncm">
    <tr><th>Network</th><th>Chain selector</th><th>Cron (seconds-first)</th><th>Next fires (UTC)</th></tr>
    ${rows || '<tr><td colspan="4">no lanes in this config</td></tr>'}
  </table></div>` };
}

export async function refreshAutomationState(lanes) {
  const currentLanes = lanes ?? await Promise.all(LANES.map(L => laneData(L)
    .then(d => ({ L, d })).catch(e => ({ L, error: e.message }))));
  // The owner set is discovered, not hardcoded: whichever address each lane currently expects as its
  // report author is the one whose registry account matters. Survives the pending Safe migration.
  // AUTO_SAFE is included EXPLICITLY, not discovered: it owns the consolidated registration even when
  // a lane's expectedAuthor points elsewhere, so a purely discovered owner set would be blind to the
  // workflow exactly when the author gate is broken — the window that most needs watching.
  const owners = [...new Set([AUTO_OWNER, AUTO_SAFE,
    ...currentLanes.filter(l => !l.error && l.d.creAuthor).map(l => l.d.creAuthor.toLowerCase())])];
  let regs = null, regError = null;
  try { regs = await registryData(owners); } catch (e) { regError = e.message; }
  // Published together: a render that pairs this cycle's lanes with the previous cycle's registry would
  // show a just-changed expectedAuthor as an unlinked author and flash a false gate failure.
  automation.lanes = currentLanes;
  automation.regs = regs;
  automation.regError = regError;
  renderAutomation();
}
// On failure the lane's rows are dropped, not kept: a stale list would go on saying "failing" or "not
// failing" about a sync it has no fresh evidence for. Unread is shown as unread.
//
// One run at a time: a second caller (the retry button during a refresh) joins the run in flight. Two
// overlapping runs could each win on different lanes and leave rows from one beside errors from the
// other — a lane unread with no banner saying so. And each lane's read has a deadline: an endpoint that
// never answers leaves that lane unread and says so, instead of holding the run and its origin's queue.
// Two minutes, not less: the public endpoints are paced one request a second per origin, and on a cold
// load this read waits its turn behind the Activity tab's catch-up on the same origin.
const ATTEMPTS_DEADLINE_MS = 120_000;
let attemptsRun = null;
export function refreshAutomationAttempts() {
  attemptsRun ??= (async () => {
    const results = await Promise.all(LANES.map(L => reportAttempts(L, AbortSignal.timeout(ATTEMPTS_DEADLINE_MS))
      .then(rows => { automation.attempts[L.name] = rows; return { L }; })
      .catch(e => {
        delete automation.attempts[L.name];
        return { L, error: e?.name === 'TimeoutError' ? `no answer in ${ATTEMPTS_DEADLINE_MS / 1000} s` : e.message };
      })));
    automation.attemptErrors = results.filter(r => r.error).map(r => `${r.L.name} (${r.error})`);
    renderAutomation();
  })().finally(() => { attemptsRun = null; });
  return attemptsRun;
}
export async function refreshAutomationLogs() {
  const results = await Promise.all(LANES.map(L => automationLogs(L)
    .then(events => { automation.logs[L.name] = events; renderAutomation(); return { L }; })
    .catch(e => ({ L, error: e.message }))));
  saveAutomationCache();
  automation.logErrors = results.filter(r => r.error).map(r => `${r.L.name} (${r.error})`);
  renderAutomation();
}
