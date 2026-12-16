# Dashboard

`index.html` loads `static/main.js` as an ES module; the other files in `static/`
are its imports. Browsers block module scripts opened from `file://`, so serve the
folder to view it locally:

```sh
python3 -m http.server -d site 8000
```

Then open http://localhost:8000. GitHub Pages publishes `site/` as is.

| Module | Contents |
|---|---|
| `config.js` | Addresses, lanes, RPC defaults, CRE workflow pins |
| `rpc.js` | ABI helpers, JSON-RPC batching and pacing, log history, Blockscout logs |
| `ui.js` | Formatting, chips, holder labels, tab status |
| `core.js` | Overview and Access Control |
| `sync-status.js` | Lane sync state, shared by Overview and Automation |
| `sync-volume.js` | Synced to L1 tile |
| `activity.js` | Pool activity |
| `shuttles.js` | L1 failures |
| `receiver-history.js` | RPC receiver history and checkpoint persistence |
| `registry.js` | WorkflowRegistry reads and record attributes |
| `automation.js` | Automation tab |
| `calldata.js` | CRE Calldata tab |
| `rpc-settings.js` | RPC override dialog |
| `sha256.js` | Synchronous sha256 |
| `main.js` | Refresh loop, tabs, event wiring |

## Sync states

A lane with WETH due is classified once, by `dueVerdict()` in `sync-status.js`,
and both tabs render that classification: the Sync Matrix (Overview) and the
Delivery column (Automation). They word it differently and may grade it
differently, because they answer different questions. The Overview asks whether
WETH is waiting, so a due lane is at least a warning. Delivery asks whether the
report path is at fault, so a due lane inside its normal wait is ok. They cannot
disagree about which case a lane is in.

The first row that applies wins.

| Sync Matrix | Level | Delivery column | What was read |
|---|---|---|---|
| `UNREADABLE` | critical | `UNKNOWN` | `shouldSyncAmount()` or `canSync()` did not answer. |
| `BLOCKED` | critical | `DUE, BLOCKED` | WETH is due and `canSync()` is false: float below `getMaxFees()`, `SYNC_ROLE` lost, or the pool paused. |
| `SYNC FAILED` | critical | `FAILED` | WETH is due and the reports delivered for it reverted: the forwarder logged `ReportProcessed(receiver = CREReceiver, result = false)`, with no success since. |
| `AUTOMATION BLOCKED` | critical | `DUE, BLOCKED` | WETH is due and a condition on the report path is broken: no workflow registered, an unknown workflow status, a wrong DON family, a tag that is not the workflow name, an author that is not link-registered or is not the workflow owner, `CREReceiver.getForwarder()` not the pinned CRE forwarder, `SyncTrigger.getForwarder()` not `CREReceiver`. |
| `AUTOMATION PAUSED` | warn | `DUE, PAUSED` | A stop switch is off: the workflow reads `PAUSED` in the L1 registry, or `isCallAllowed(SyncTrigger, triggerSync)` is false. The Sync Matrix shows it whether or not WETH is due. |
| `UNDELIVERED` | critical | `DUE, UNDELIVERED` | WETH has been due for longer than the workflow's schedule allows, and the forwarder log was read and holds no report for it. |
| `OVERDUE` | critical | `DUE, OVERDUE` | WETH has been due for longer than the schedule allows, and the forwarder log was not read. A report may have been delivered and reverted. |
| `DUE` | warn | `DUE` (ok) | WETH is due and inside its normal wait. "Awaiting DON" appears only when every condition on the report path was read and holds and the forwarder log was read and holds no failed report. Otherwise the chip says which of the two is unread. |
| `IMPAIRED` | warn | — | Nothing is due, but the next sync could not run: `canSync()` is false (a revoked `SYNC_ROLE` shows here), or the report path is broken. |
| `COOLDOWN`, `IDLE` | ok | `IDLE`, `NEVER DELIVERED` | Nothing is due. |

Hover a chip for the full sentence. The Automation tab also shows the two
conditions behind a pause or a block in their own columns: Workflow (`ACTIVE`,
`PAUSED`, `MISCONFIGURED`, `MISSING`) and Author gate (`ARMED`, `PAUSED`,
`BLOCKED`). A broken condition outranks a switch that is off in every column.

What these states do and do not say:

- **Paused is a switch position, not an intent.** The page reads that a switch is
  off; it cannot read why. Only the workflow status and the `triggerSync`
  allow-list count as switches. The other documented kill switches
  (`setForwarder` to a dead address, revoking `SYNC_ROLE`, pausing the pool)
  show as `AUTOMATION BLOCKED` or `BLOCKED`, because on-chain they look the same
  as a mis-wiring.
- **A failed report belongs to the sync that is due now.** Rows are counted back
  from the newest until a success, or until a row older than
  `getLastExecution() + getDelay()`. A revert before that moment is the trigger
  refusing a sync that was not needed. If either of those two reads fails, the
  failures cannot be placed and the lane says the attempts are unread.
- **Late is measured, liveness is not.** There is no DON heartbeat to read: an
  idle DON and a dead one look the same until a lane is due. A lane is late once
  it has been due for one schedule period plus 15 minutes (never less than
  30 minutes), counted from `getLastExecution() + getDelay()`. The schedule is
  the registered config when the record publishes it, otherwise this repo's copy;
  a schedule the page cannot parse widens the wait to a day.
- **The cause is not in the log.** Next to `FAILED` the Automation tab prints two
  readings, and they are not the same quantity. The first is `eth_estimateGas`
  for a transaction sent from `CREReceiver` straight to `SyncTrigger`: it
  includes that transaction's base cost and, on Arbitrum, its L1 data fee, and
  leaves out what the forwarder and `CREReceiver` spend before the call. The
  second is the workflow's `writeGasLimit`, which caps the whole report
  transaction; the receiver call gets less, and the trigger less again. A report
  can run out of gas with the estimate below the limit: on 2026-12-13 the
  estimate read about 655k under a 750,000 limit while Arbitrum's reports were
  running out of gas. The trace of the linked transaction is the diagnosis.
- **`report()` on the forwarder is permissionless**, and a report's signature
  names no chain and no receiver, so an old report can be re-submitted by
  anyone. A replay that reverts adds a failed row. A replay that lands on a due
  lane executes the sync and adds a successful row, which clears `SYNC FAILED`.
  That is correct about the sync, which did happen. A successful row proves a
  sync executed; it does not prove the DON's own delivery works.
- **The forwarder log covers about three days per lane**, read from
  `mainnet.optimism.io` (10,000-block requests), `arb1.arbitrum.io`
  (1,000,000), `base-rpc.publicnode.com` (50,000) and
  `linea.gateway.tenderly.co` (100,000). The forwarder is shared by every CRE
  consumer on the chain, which is why the ranges are this narrow. A custom RPC
  must serve the same ranges. Each lane's read has two minutes to answer. If it
  does not, or the log cannot be parsed, the tab says so and that lane's
  deliveries are shown as unread, not as free of failures.
- **Access Control still marks the allow-list as a deviation.** That tab compares
  on-chain values with the pinned production wiring, which is a different
  question from whether the lane is syncing.

## Automation events

Recent events shows the latest 10 CREReceiver events across all lanes. Arbitrum
and Linea read automation history from their deployment blocks through JSON-RPC.
Base combines explorer history with at least the latest 300,000 blocks from
JSON-RPC (the window starts on a 50,000-block boundary so its pages stay cached),
replacing explorer and cached rows in that window while retaining older cached
events. Gaps older than that window still depend on the explorer's history.
RPC history and receipt reads use the selected custom endpoint when set. Custom
providers must support the configured history ranges: 10,000,000 blocks on
Arbitrum, 50,000,000 on Linea, and 50,000 for the Base automation tail. Activity
keeps its 2,000-block limit. Events with the same timestamp are ordered by block
and log index within their lane.

## Activity snapshots

`static/activity-snapshot.js` contains a checked block and up to 50 recent events
for each of Optimism, Arbitrum, Base and Linea. Retaining each lane's history
allows older rows to enter the table when a reorg removes newer events.
The Activity tab immediately displays the latest 50 events across all lanes,
then reads RPC logs from the checkpoint with a 1,800-block overlap. It replaces
that overlap and stores the new block and events together in `localStorage` only
after both pool transfers and SlowStake events load successfully. A newer browser
snapshot takes precedence over the bundled one. The overlap covers short reorgs;
it is not a chain finality guarantee.

Before publishing the site, update the snapshot from the repository root with
Node 22.7 or later:

```sh
node --env-file=.env script/site/update-activity-snapshot.cjs
node --test script/site/activity.test.cjs
```

The updater uses `RPC_OPTIMISM_REMOTE`, `RPC_ARBITRUM_REMOTE`, `RPC_BASE_REMOTE`
and `RPC_LINEA_REMOTE`. These endpoints must support logs since the saved blocks.
It writes no RPC URLs or credentials and saves the file after each network
succeeds, so a failure keeps the networks already updated. It stops at the first
failed network. Review and publish the changed snapshot with the site through
the existing Pages workflow. Browsers cannot update the bundled file themselves;
refresh it regularly to keep first-visit RPC scans short.

## Receiver failure history

`static/receiver-snapshot.js` contains all receiver failure, retry and recovery
events since 1 August 2026, derived from a complete RPC scan. The L1 failures
panel resumes from that checkpoint with a 1,800-block overlap; it does not use
an explorer's indexed height as evidence of complete history. Every failure is
retained, including resolved incidents. A newer valid browser checkpoint takes
precedence. The browser replaces overlapping events and saves progress only
after event decoding and all failed-message state reads succeed.

Logs and contract state are read at the same block, two blocks behind the RPC
head to allow for small differences between provider backends. Failures and
recoveries in those last two blocks appear on a later refresh. This margin and
the reorg overlap are not finality guarantees.

Update the bundled history before publishing (Node 22.7 or later):

```sh
node script/site/update-receiver-snapshot.cjs
node --test script/site/*.test.cjs
```

The updater reads `RPC_ETHEREUM_REMOTE` from the environment, checks mainnet's
chain ID, and stops 1,800 blocks behind the head. It writes only public event
data, after the whole scan and decoding succeed. Use `--rebuild` to derive the
first block at or after 1 August and scan the complete window again; that mode
requires an RPC with historical logs for the whole window. Normal updates need
history from the saved checkpoint's overlap. Refresh the snapshot regularly so
first-time visitors stay within their RPC's available log history. If that
history is unavailable, the panel reports the failed range rather than claiming
there were no failures. An RPC can still return incomplete data without an
error; this design trusts its log responses and does not prove chain completeness.
