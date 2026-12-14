import { DON_FAMILY } from './config.js';
import { findConsolidated, regsUsable, WF } from './registry.js';
import { ago, eqa, esc, fmtEth, holder, plural, worst } from './ui.js';

// ── What a lane's sync is doing — one derivation for Overview and Automation ─
// No DOM access and no fetch of its own. Both tabs classify a due lane with dueVerdict() below, from the
// same facts, and only the wording and the level differ: the Sync Matrix answers "is WETH waiting", the
// Delivery column answers "is the report path at fault". One classification, two renderings — so one tab
// cannot call a lane late while the other is still expecting its report.
//
// The label this replaces was "DUE — awaiting DON". That is a FORECAST ("a report will come") read off
// one observation ("WETH is due and the trigger would accept it"). A report only arrives and executes
// if every condition on the path holds: the workflow is ACTIVE, the author gate passes, triggerSync is
// allow-listed, and the delivered call does not revert. On 2026-12-12/13 Arbitrum had 24 hourly reports
// delivered and reverted, then all four lanes were switched off — and the label never changed. So the
// forecast is now stated only when the whole path was read and is open, the forwarder's log was read and
// holds no reverted report, and the lane has not been due for longer than the schedule allows. Otherwise
// the lane says which other thing is true: PAUSED, BLOCKED, FAILED, late, or unread.

// The author gate plus the registry link: each conjunct is one atomic claim, three-valued. A read that
// did not answer is `unread`, never `blocked` — a per-call RPC failure must not render as a closed gate.
// `key` names the condition that has to hold; `fail` names what is wrong when it does not. A status line
// prints `fail`: "blocked — forwarder accepted" would say the opposite of what was read.
export function gateChecks(L, d, regs) {
  const read = regsUsable(regs);
  const author = d.creAuthor;
  const wf = findConsolidated(regs);
  const linked = (regs ?? []).find(a => author && a.owner.toLowerCase() === author.toLowerCase())?.linked;
  const unread = { level: 'warn', value: 'unread' };
  const cell = (key, fail, sub, chain, verdict, a) => ({ key, fail, sub, chain, ...verdict, a: a ? a.toLowerCase() : null });
  return [
    cell('owner link-registered', 'author not link-registered', 'isOwnerLinked(author)', 'L1',
      linked == null ? unread
        : linked ? { level: 'ok', value: 'linked' } : { level: 'crit', value: 'NOT linked' }, author),
    cell('registry owner = author', 'workflow owner ≠ expected author', 'workflow.owner ↔ getExpectedAuthor()', 'L1↔L2',
      !read || !author ? unread
        : !wf ? { level: 'crit', value: 'no workflow', noRecord: true }
        : eqa(wf.t[WF.owner], author) ? { level: 'ok', value: holder(author) }
        : { level: 'crit', value: holder(wf.t[WF.owner]) }, wf ? wf.t[WF.owner] : null),
    cell('forwarder accepted', 'CRE forwarder not accepted', 'CREReceiver.getForwarder()', 'L2',
      !d.creForwarderActual ? unread
        : eqa(d.creForwarderActual, L.creForwarder) ? { level: 'ok', value: holder(L.creForwarder, 'CRE Forwarder') }
        : { level: 'crit', value: holder(d.creForwarderActual) }, d.creForwarderActual),
    // A boolean whose only other position is "off": the owner's stop switch on the L2 side. Reported as
    // a pause, not as a broken gate — an address that points somewhere else is a different kind of fact.
    cell('triggerSync allow-listed', 'triggerSync off the allow-list', 'isCallAllowed()', 'L2',
      d.callAllowed == null ? unread
        : d.callAllowed ? { level: 'ok', value: 'allowed' }
        : { level: 'warn', value: 'off', paused: true }, null),
    cell('trigger accepts receiver', 'trigger rejects CREReceiver', 'SyncTrigger.getForwarder()', 'L2',
      !d.stForwarder ? unread
        : eqa(d.stForwarder, L.creReceiver) ? { level: 'ok', value: holder(L.creReceiver, 'CREReceiver') }
        : { level: 'crit', value: holder(d.stForwarder) }, d.stForwarder),
    cell('SYNC_ROLE held', 'SYNC_ROLE revoked', 'CustomSender.hasRole()', 'L2',
      d.triggerHasRole == null ? unread
        : d.triggerHasRole ? { level: 'ok', value: 'held' } : { level: 'crit', value: 'revoked' }, L.syncTrigger),
  ];
}

// Registration is a RECORD. It warrants "the DON should run this" and nothing about acceptance or delivery.
export function registrationChecks(regs) {
  if (!regsUsable(regs)) return { level: 'warn', rows: null, unread: true };
  const wf = findConsolidated(regs);
  if (!wf) return { level: 'crit', rows: null, unread: false };
  const t = wf.t;
  // PAUSED is the registry's own second value and only the workflow owner can set it: a switch in its
  // off position. Any other value is not one this page knows how to read, so it stays critical.
  const status = t[WF.status] === 0n ? { level: 'ok', value: 'ACTIVE' }
    : t[WF.status] === 1n ? { level: 'warn', value: 'PAUSED', paused: true }
    : { level: 'crit', value: `status ${t[WF.status]}` };
  const don = t[WF.donFamily] === DON_FAMILY ? { level: 'ok', value: t[WF.donFamily] }
    : { level: 'crit', value: esc(t[WF.donFamily]) || '—' };
  // The tag is what `cre workflow deploy` registered; a tag that stops matching the name means the
  // registration no longer describes the lane it is named for.
  const tag = t[WF.tag] === t[WF.name] ? { level: 'ok', value: 'tag = name' }
    : { level: 'crit', value: 'tag ≠ name', sub: esc(t[WF.tag]) || '(empty)' };
  return { level: worst([status.level, don.level, tag.level]), rows: { t, status, don, tag } };
}

// Can a DON report reach triggerSync() on this lane? One answer, with its grounds:
//   open     every condition was read and holds
//   paused   a stop switch is off (workflow PAUSED on L1, triggerSync off the L2 allow-list)
//   blocked  a condition is broken that no switch explains (wrong forwarder, unlinked author, no record…)
//   unknown  nothing is known to be closed, but not everything could be read
// A conjunction is false as soon as one conjunct is, so `paused`/`blocked` need one fact; `open` needs
// all of them. "Paused" is defined by the switch's position, not by anyone's intent — intent is not
// on-chain, and a page that claimed to read it would be guessing.
export function automationPath(reg, gate) {
  const broken = [], switches = [], unread = [];
  if (reg.unread) unread.push('registry');
  else if (!reg.rows) broken.push('no workflow registered');
  else {
    const { status, don, tag } = reg.rows;
    if (status.paused) switches.push('workflow');
    else if (status.level !== 'ok') broken.push(`workflow ${status.value}`);
    if (don.level !== 'ok') broken.push('wrong DON family');
    if (tag.level !== 'ok') broken.push('workflow tag ≠ name');
  }
  gate.forEach(c => {
    // "No workflow" is already on the list from the registry plane; the gate conjunct that compares an
    // owner against a record that does not exist is the same fact, not a second one.
    if (!reg.unread && !reg.rows && c.noRecord) return;
    if (c.paused) switches.push('allow-list');
    else if (c.level === 'crit') broken.push(c.fail);
    else if (c.level !== 'ok' && !(reg.unread && c.chain !== 'L2')) unread.push(c.key);
  });
  const state = broken.length ? 'blocked' : switches.length ? 'paused' : unread.length ? 'unknown' : 'open';
  return { state, broken, switches, unread };
}
const SWITCH_LONG = { workflow: 'the workflow is PAUSED in the L1 registry',
  'allow-list': 'triggerSync() is off the CREReceiver allow-list' };
export const pathDetail = path =>
  path.state === 'paused' ? path.switches.map(s => SWITCH_LONG[s]).join(' and ')
  : path.state === 'blocked' ? path.broken.join(', ')
  : path.state === 'unknown' ? `not read: ${path.unread.join(', ')}` : 'every condition read and open';

// Failed report attempts that belong to the sync that is due NOW.
//
// `attempts` is the forwarder's own log for this lane's receiver, newest first: one row per report the
// forwarder routed, with the receiver call's outcome. Walking back from the newest:
//   • a success ends the run — whatever failed before it, that sync went through;
//   • so does a row older than lastExecution + delay — the lane could not have been due then, so a
//     revert there is the gates doing their job (SyncNotNeeded), not a failed sync.
// What is left is "the reports delivered for the sync that is due, all reverted". Returns null when that
// cannot be said: the log was not read, or the moment the lane became due was not — without it a revert
// from before the lane could be due (a replay refused with SyncNotNeeded) would count as a failed sync.
// "None failed" and "could not ask" are different answers.
//
// Limit worth knowing: report() on the forwarder is permissionless and a report's signature names no
// chain and no receiver, so anyone can re-submit an old report. A replay that reverts adds a failed row.
// A replay that lands on a due lane executes the sync and adds a successful one — which ends the run
// above, correctly: the sync happened. So a success row proves a sync executed; it does not prove the
// DON's own delivery works.
export function cycleFailures(attempts, d) {
  if (!Array.isArray(attempts) || d.lastExec == null || d.delay == null) return null;
  const dueSince = Number(d.lastExec + d.delay);
  const fails = [];
  for (const a of attempts) {
    if (a.ok || a.ts < dueSince) break;
    fails.push(a);
  }
  return { n: fails.length, last: fails[0] ?? null, first: fails.at(-1) ?? null };
}

// Why canSync() is false — same gates the contract checks, named from data we already read.
export function canSyncCause(d) {
  if (d.triggerHasRole === false) return 'SYNC_ROLE lost';
  if (d.float != null && d.maxFees != null && d.float < d.maxFees) return 'float below maxFees';
  if (d.triggerHasRole == null || d.float == null || d.maxFees == null) return 'gate unreadable';
  return 'pool paused'; // the only remaining canSync gate
}

const UNREAD_PATH = { state: 'unknown', broken: [], switches: [], unread: ['automation'] };

// What is true of a lane with WETH due — the one classification both tabs render. `auto` carries the
// automation facts for the lane: { path, fails, graceS }. Any of them absent is unread, never fine.
// The first kind that applies wins; each rests only on what was read:
//   refused          canSync() is false — the trigger itself would revert (float, SYNC_ROLE, pool pause)
//   failed           reports were delivered for this sync and reverted
//   blocked          a condition on the report path is broken
//   paused           a stop switch is off
//   undelivered      due for longer than the schedule allows, and the forwarder logged no report
//   overdue          due for longer than the schedule allows; whether a report came and reverted is unread
//   path-unread      part of the report path could not be read
//   attempts-unread  the path is open, but the forwarder log was not read
//   awaiting         everything was read and nothing is wrong — the only kind that forecasts a report
// `graceS` is how long the workflow's schedule lets a lane sit due (one tick period plus slack). Lateness
// is measured from the moment the lane BECAME due, lastExecution + delay — never from the last delivery.
// It needs only L2 reads: a lane that is still due has, by that fact, had no successful sync since.
export function dueVerdict(d, auto) {
  const path = auto?.path ?? UNREAD_PATH, fails = auto?.fails ?? null, graceS = auto?.graceS ?? null;
  const dueSince = d.lastExec != null && d.delay != null ? Number(d.lastExec + d.delay) : null;
  const late = dueSince != null && graceS != null && Math.floor(Date.now() / 1000) - dueSince > graceS;
  const kind = !d.canSync ? 'refused'
    : fails?.n ? 'failed'
    : path.state === 'blocked' ? 'blocked'
    : path.state === 'paused' ? 'paused'
    : late ? (fails ? 'undelivered' : 'overdue')
    : path.state !== 'open' ? 'path-unread'
    : !fails ? 'attempts-unread'
    : 'awaiting';
  return { kind, path, fails, dueSince, graceS };
}
export const dueFor = dueSince => ago(dueSince).replace(' ago', '');

// The Sync Matrix chip. Every branch states only what was read:
//   UNREADABLE          the trigger's own predicates did not answer
//   BLOCKED             due, and the trigger itself would refuse
//   SYNC FAILED         due, and the reports delivered for it reverted
//   AUTOMATION BLOCKED  due, and the report path is broken
//   AUTOMATION PAUSED   a stop switch is off — due or not, no report will execute
//   UNDELIVERED/OVERDUE due for longer than the schedule allows
//   DUE                 due; "awaiting DON" only for the `awaiting` kind above
//   IMPAIRED            nothing due, but the next sync could not run
export function syncState(d, auto) {
  if (d.shouldSync == null || d.canSync == null) return { level: 'crit', label: 'UNREADABLE', note: 'probe failed' };
  const amt = fmtEth(d.shouldSync, 2) + ' WETH';
  if (d.shouldSync > 0n) {
    const { kind, path, fails, dueSince, graceS } = dueVerdict(d, auto);
    const stopped = path.state === 'paused' ? ' · paused' : path.state === 'blocked' ? ' · blocked' : '';
    const late = () => `${amt} has been due for ${dueFor(dueSince)}, past the ${Math.round(graceS / 60)} min the workflow's schedule allows`;
    switch (kind) {
      case 'refused': return { level: 'crit', label: 'BLOCKED', note: `${amt} due — ${canSyncCause(d)}` };
      case 'failed': return { level: 'crit', label: 'SYNC FAILED', note: `${plural(fails.n, 'report')} reverted${stopped}`,
        title: `${amt} due. The last ${plural(fails.n, 'CRE report')} delivered for this lane reverted, newest ${ago(fails.last.ts)}.`
          + (stopped ? ` Automation is now ${path.state}: ${pathDetail(path)}.` : '') };
      case 'blocked': return { level: 'crit', label: 'AUTOMATION BLOCKED', note: `${amt} due — ${path.broken[0]}`,
        title: `${amt} due, and no report can execute: ${pathDetail(path)}.` };
      case 'paused': return { level: 'warn', label: 'AUTOMATION PAUSED', note: `${amt} due · not syncing`,
        title: `${amt} is due and will not sync while ${pathDetail(path)}.` };
      case 'undelivered': return { level: 'crit', label: 'UNDELIVERED', note: `${amt} due ${dueFor(dueSince)} · no report`,
        title: `${late()}, and the forwarder logged no report for this lane in that time.` };
      case 'overdue': return { level: 'crit', label: 'OVERDUE', note: `${amt} due ${dueFor(dueSince)} · attempts unread`,
        title: `${late()}. Whether a report was delivered and reverted is not known: the forwarder log was not read.` };
      case 'path-unread': return { level: 'warn', label: 'DUE', note: `${amt} · automation unread`,
        title: `${amt} is due. Whether a report is coming is not known — ${pathDetail(path)}.` };
      case 'attempts-unread': return { level: 'warn', label: 'DUE', note: `${amt} · attempts unread`,
        title: `${amt} is due and the report path is open, but the forwarder log was not read: a reverted report would not show.` };
      default: return { level: 'warn', label: 'DUE', note: `${amt}, awaiting DON` };
    }
  }
  const path = auto?.path ?? UNREAD_PATH;
  // The trigger's own refusal first, as when WETH is due: it is read from the contract that would revert.
  if (!d.canSync) return { level: 'warn', label: 'IMPAIRED',
    note: canSyncCause(d) + (path.state === 'paused' ? ' · paused' : ''),
    title: `Nothing is due, but the trigger would refuse the next sync: ${canSyncCause(d)}.`
      + (path.state === 'paused' ? ` Automation is also paused: ${pathDetail(path)}.` : '') };
  if (path.state === 'blocked') return { level: 'warn', label: 'IMPAIRED', note: `automation: ${path.broken[0]}`,
    title: `Nothing is due, but no report could execute: ${pathDetail(path)}.` };
  if (path.state === 'paused') return { level: 'warn', label: 'AUTOMATION PAUSED', note: `via ${path.switches.join(' + ')}`,
    title: `Nothing is due, and nothing would sync while ${pathDetail(path)}.` };
  if (d.delay != null && d.lastExec != null && BigInt(Math.floor(Date.now() / 1000)) < d.lastExec + d.delay)
    return { level: 'ok', label: 'COOLDOWN', note: 'delay window active' };
  return { level: 'ok', label: 'IDLE', note: 'pool below min amount' };
}
