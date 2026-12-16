#!/usr/bin/env bash
# Build the Safe Transaction Builder batches that put a new build of the consolidated CRE workflow
# into service. Read-only: it writes JSON files under safe-txs/ and sends nothing.
#
# One run = one set. The batches of earlier runs are removed first, every check runs against a staging
# directory, and the files reach safe-txs/ only after the last check passed. An aborted run therefore
# leaves none of these batches behind — never a fresh one next to a leftover.
#
#   <net>-cre-allow-trigger-sync.json     CREReceiver.setAllowedCall(trigger, triggerSync, true), ×4
#   ethereum-cre-update-workflow.json     WorkflowRegistry.upsertWorkflow(…), then — when the live record
#                                         is paused — activateWorkflow(newId, don). ONE Safe transaction:
#                                         both calls ride one MultiSend, so the record is never left
#                                         updated-but-paused. Needs the upsert calldata.
#
# The upsert calldata is the output of `just cre-attach-params` (stdin, or CRE_CALLDATA). Without it
# only the four lane batches are written: they do not depend on the registration.
#
# Every address, name and digest comes from config/state/*.yaml and the three hashed workflow files; the
# calldata is checked against them and against the live registry record before a batch is written, and
# each transaction is dry-run with eth_call from the Safe where an RPC is available.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."

# Take the piped calldata BEFORE anything else runs: the helpers below spawn `just` and `yq`, which
# inherit stdin and would swallow it.
calldata="${CRE_CALLDATA:-}"
piped_empty=0
if [[ -z "$calldata" && ! -t 0 ]]; then
  IFS= read -r calldata || true
  # A pipe that delivers nothing is the recipe before it failing: an interactive pipeline has no
  # pipefail, so its error would otherwise end in exit 0 here.
  [[ -n "${calldata//[[:space:]]/}" || ! -p /dev/stdin ]] || piped_empty=1
fi
calldata="${calldata//[[:space:]]/}"
exec </dev/null

for command in cast jq yq just; do
  command -v "$command" >/dev/null 2>&1 || { echo "$command is required" >&2; exit 1; }
done
OUT_DIR="${CRE_SAFE_BATCH_DIR:-safe-txs}"
mkdir -p "$OUT_DIR"
for name in ethereum-cre-update-workflow optimism-cre-allow-trigger-sync arbitrum-cre-allow-trigger-sync \
            base-cre-allow-trigger-sync linea-cre-allow-trigger-sync; do
  rm -f "$OUT_DIR/$name.json"
done
STAGE="$(mktemp -d)"
trap 'rc=$?; rm -rf "$STAGE"; [[ $rc == 0 ]] || echo "No batch was written; $OUT_DIR/ holds none of this recipe'"'"'s batches now." >&2' EXIT
die() { echo "ABORT: $*" >&2; exit 1; }
[[ "$piped_empty" == 0 ]] || die "the pipe into this recipe was empty — 'just cre-attach-params' failed, see its error above."

source script/shared/cre-env.sh
source script/shared/cre-artifacts.sh
cre_artifact_hashes
lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }
deployed_anchor() { yq "[.. | select(anchor == \"$2\")][0]" "config/state/$1.deployed.yaml" | tr -d '"'; }

REGISTRY="$(just _l2-input-anchor optimism creWorkflowRegistry)"
SAFE="$(cast to-check-sum-address "$(just _l2-input-anchor optimism creWorkflowOwner)")"
DON="$(just _l2-input-anchor optimism creDonFamily)"
NAME="$(just _l2-input-anchor optimism creWorkflowName)"
TAG="$(just _l2-input-anchor optimism creWorkflowTag)"
NOW_MS="$(date +%s)000"

echo "Resolved from config/state/*.yaml:"
echo "  Safe (workflow owner) = $SAFE"
echo "  registry              = $REGISTRY  (Ethereum mainnet)"
echo "  workflow name / tag   = $NAME / $TAG  ·  don family $DON"
echo "  config sha256         = $config_sha"
echo "  source sha256         = $source_sha"
echo "  bun.lock sha256       = $lock_sha"
echo

# One call inside a batch. `data` is what the Safe executes; the method and input values are there so
# the Safe UI can show a decoded call next to it.
tx_json() { # to data methodJson inputsJson
  jq -cn --arg to "$1" --arg data "$2" --argjson method "$3" --argjson inputs "$4" \
    '{ to: $to, value: "0", data: $data, contractMethod: $method, contractInputsValues: $inputs }'
}

# One Transaction Builder file, staged. The Safe executes all of its calls, in order, as ONE transaction.
write_batch() { # fileName chainId title description transactionsJsonArray
  jq -n --arg chainId "$2" --argjson createdAt "$NOW_MS" --arg name "$3" --arg description "$4" \
        --arg safe "$SAFE" --argjson transactions "$5" '{
    version: "1.0", chainId: $chainId, createdAt: $createdAt,
    meta: { name: $name, description: $description, txBuilderVersion: "1.16.5",
            createdFromSafeAddress: $safe, createdFromOwnerAddress: "" },
    transactions: $transactions
  }' > "$STAGE/$1"
  echo "  prepared $1  ($(printf '%s' "$5" | jq 'length') call(s), one Safe transaction)"
}

# ───────────────────────────── Ethereum: upsert + activate ─────────────────────────────
if [[ -z "$calldata" ]]; then
  echo "──── Ethereum ────"
  echo "  no upsert calldata given — this set has no registry batch."
  echo "  Pipe the output of 'just cre-attach-params' into this recipe to build it."
else
  [[ "$calldata" == 0x* ]] || calldata="0x$calldata"
  [[ "$calldata" =~ ^0xb377bfc5[0-9a-fA-F]+$ ]] || die "expected upsertWorkflow calldata (selector 0xb377bfc5)"
  sig='upsertWorkflow(string,string,bytes32,uint8,string,string,string,bytes,bool)'
  # cast ≥ 1.8 wraps --json output in {schema_version, success, data}; older builds print the bare array.
  decoded="$(cast decode-calldata --json "$sig" "$calldata" | jq -c 'if type == "object" then .data else . end')"
  field() { printf '%s' "$decoded" | jq -er ".[$1] | tostring"; }
  c_name="$(field 0)"; c_tag="$(field 1)"; c_id="$(field 2)"; c_status="$(field 3)"; c_don="$(field 4)"
  c_bin="$(field 5)"; c_cfg="$(field 6)"; c_attrs="$(field 7)"; c_keep="$(field 8)"

  echo "──── Ethereum: registry record ────"
  [[ "$c_name" == "$NAME" ]] || die "calldata workflowName '$c_name' is not '$NAME' — it would create a second record"
  [[ "$c_tag" == "$TAG" ]] || die "calldata tag '$c_tag' is not '$TAG' — it would create a second record"
  [[ "$c_don" == "$DON" ]] || die "calldata donFamily '$c_don' is not '$DON'"
  [[ "$c_keep" == "false" ]] || die "calldata keepAlive is '$c_keep', expected false"
  [[ "$c_attrs" != "0x" ]] || die "attributes are empty — run the calldata through 'just cre-attach-params' first"
  attrs_json="$(cast to-utf8 "$c_attrs")"
  [[ "$(printf '%s' "$attrs_json" | jq -er '.v')" == "cre-attest/4" ]] || die "attributes are not a cre-attest/4 record: $attrs_json"
  [[ "$(printf '%s' "$attrs_json" | jq -er '.config')" == "$config_sha" ]] \
    || die "attested config digest is not this tree's config.deploy.json ($config_sha): $attrs_json"
  [[ "$(printf '%s' "$attrs_json" | jq -er '.source')" == "$source_sha" ]] \
    || die "attested source digest is not this tree's main.ts ($source_sha): $attrs_json"
  [[ "$(printf '%s' "$attrs_json" | jq -er '.lock')" == "$lock_sha" ]] \
    || die "attested lockfile digest is not this tree's bun.lock ($lock_sha): $attrs_json"
  echo "  ✓ name, tag, don family and the three attested digests match this tree"
  echo "  new workflow ID = $c_id"

  L1="$(resolve_l1_rpc)"
  # getWorkflow returns one dynamic tuple: word 0 is its offset, then workflowId, owner, createdAt, status.
  raw="$(cast call "$REGISTRY" 'getWorkflow(address,string,string)' "$SAFE" "$NAME" "$TAG" --rpc-url "$L1" 2>/dev/null || true)"
  live_id=""; live_status=""
  if [[ "$raw" == 0x* && "${#raw}" -ge 322 ]]; then
    live_id="0x${raw:66:64}"
    live_status="$((16#${raw:258:64}))"
    [[ "$live_id" != "0x$(printf '0%.0s' {1..64})" ]] || live_id=""
  fi
  if [[ -n "$live_id" ]]; then
    status_word=([0]=ACTIVE [1]=PAUSED)
    echo "  live record     = $live_id  (status $live_status ${status_word[$live_status]:-?})"
    [[ "$(lower "$live_id")" != "$(lower "$c_id")" ]] || die "that workflow ID is already registered — nothing to update. To start a paused record: just cre workflow activate sync-automation --target production --unsigned"
    # The registry refuses a status change inside an update (CannotChangeStatusOnUpdate), so the
    # calldata has to carry the record's current status.
    [[ "$c_status" == "$live_status" ]] \
      || die "calldata status $c_status differs from the live record's $live_status — the registry would revert the update. Re-emit the calldata with the pinned CLI, which copies the live status."
    echo "  ✓ same (owner, name, tag) — this UPDATES the record in place; $live_id leaves the registry"
  else
    echo "  no live record under ($SAFE, $NAME, $TAG) — this CREATES one with status $c_status"
  fi

  if cast call "$REGISTRY" "$calldata" --from "$SAFE" --rpc-url "$L1" >/dev/null 2>&1; then
    echo "  ✓ eth_call of the upsert from the Safe succeeds"
  else
    die "eth_call of the upsert from the Safe reverts: $(cast call "$REGISTRY" "$calldata" --from "$SAFE" --rpc-url "$L1" 2>&1 | tail -1)"
  fi

  upsert_method='{"name":"upsertWorkflow","payable":false,"inputs":[
    {"internalType":"string","name":"workflowName","type":"string"},
    {"internalType":"string","name":"tag","type":"string"},
    {"internalType":"bytes32","name":"workflowId","type":"bytes32"},
    {"internalType":"enum WorkflowRegistry.WorkflowStatus","name":"status","type":"uint8"},
    {"internalType":"string","name":"donFamily","type":"string"},
    {"internalType":"string","name":"binaryUrl","type":"string"},
    {"internalType":"string","name":"configUrl","type":"string"},
    {"internalType":"bytes","name":"attributes","type":"bytes"},
    {"internalType":"bool","name":"keepAlive","type":"bool"}]}'
  upsert_inputs="$(jq -n --arg workflowName "$c_name" --arg tag "$c_tag" --arg workflowId "$c_id" --arg status "$c_status" \
    --arg donFamily "$c_don" --arg binaryUrl "$c_bin" --arg configUrl "$c_cfg" --arg attributes "$c_attrs" --arg keepAlive "$c_keep" \
    '{workflowName:$workflowName,tag:$tag,workflowId:$workflowId,status:$status,donFamily:$donFamily,binaryUrl:$binaryUrl,configUrl:$configUrl,attributes:$attributes,keepAlive:$keepAlive}')"
  txs="[$(tx_json "$REGISTRY" "$calldata" "$upsert_method" "$upsert_inputs")]"
  title="Ethereum: update CRE workflow $NAME"
  description="Automation Safe $SAFE calls WorkflowRegistry.upsertWorkflow for $NAME. New workflow ID $c_id, config sha256 $config_sha, source sha256 $source_sha, bun.lock sha256 $lock_sha.${live_id:+ Replaces $live_id in place.}"

  if [[ "$c_status" == "1" ]]; then
    # The record is updated PAUSED (the registry allows nothing else), so the same Safe transaction
    # activates the new ID right after. On its own this call reverts: the ID exists only once the
    # upsert before it has run.
    activate_data="$(cast calldata 'activateWorkflow(bytes32,string)' "$c_id" "$DON")"
    activate_method='{"name":"activateWorkflow","payable":false,"inputs":[
      {"internalType":"bytes32","name":"workflowId","type":"bytes32"},
      {"internalType":"string","name":"donFamily","type":"string"}]}'
    activate_inputs="$(jq -n --arg workflowId "$c_id" --arg donFamily "$DON" '{workflowId:$workflowId,donFamily:$donFamily}')"
    txs="$(jq -cn --argjson a "$txs" --argjson b "$(tx_json "$REGISTRY" "$activate_data" "$activate_method" "$activate_inputs")" '$a + [$b]')"
    title="Ethereum: update and activate CRE workflow $NAME"
    description="$description Then activateWorkflow($c_id, $DON) in the same Safe transaction: the DON starts running the new build as soon as it lands, so open the lane allow-lists first."
    echo "  the live record is paused — the batch updates it and then activates $c_id"
  else
    echo "  the live record is ACTIVE — the new build runs as soon as the upsert lands"
  fi
  write_batch ethereum-cre-update-workflow.json 1 "$title" "$description" "$txs"
fi
echo

# ───────────────────────────── L2: open the allow-list ─────────────────────────────
SELECTOR="$(cast sig 'triggerSync()')"
allow_method='{"name":"setAllowedCall","payable":false,"inputs":[
  {"internalType":"address","name":"target","type":"address"},
  {"internalType":"bytes4","name":"selector","type":"bytes4"},
  {"internalType":"bool","name":"allowed","type":"bool"}]}'
cre_env_load_rpc_bindings
for net in optimism arbitrum base linea; do
  echo "──── $net ────"
  chain_id="$(just _l2-input-anchor "$net" l2ChainId)"
  receiver="$(deployed_anchor "$net" l2CreReceiver)"
  trigger="$(deployed_anchor "$net" l2SyncTrigger)"
  [[ "$receiver" =~ ^0x[0-9a-fA-F]{40}$ && "$trigger" =~ ^0x[0-9a-fA-F]{40}$ ]] \
    || die "$net: bad l2CreReceiver/l2SyncTrigger in config/state/$net.deployed.yaml"
  data="$(cast calldata 'setAllowedCall(address,bytes4,bool)' "$trigger" "$SELECTOR" true)"

  upper="$(printf '%s' "$net" | tr '[:lower:]' '[:upper:]')"
  alias="L2_${upper}_RPC_URL"; remote="RPC_${upper}_REMOTE"
  rpc="${!alias:-${!remote:-}}"
  if [[ -n "$rpc" ]]; then
    owner="$(cast call "$receiver" 'owner()(address)' --rpc-url "$rpc")"
    [[ "$(lower "$owner")" == "$(lower "$SAFE")" ]] \
      || die "$net: CREReceiver.owner() is $owner, not the Safe $SAFE — this batch would revert"
    allowed="$(cast call "$receiver" 'isCallAllowed(address,bytes4)(bool)' "$trigger" "$SELECTOR" --rpc-url "$rpc")"
    cast call "$receiver" "$data" --from "$SAFE" --rpc-url "$rpc" >/dev/null 2>&1 \
      || die "$net: eth_call of setAllowedCall from the Safe reverts"
    echo "  ✓ receiver owner is the Safe · triggerSync allowed now: $allowed · eth_call from the Safe succeeds"
  else
    echo "  ! no $remote — batch written WITHOUT an on-chain check"
  fi
  write_batch "$net-cre-allow-trigger-sync.json" "$chain_id" \
    "$net: allow CREReceiver → SyncTrigger.triggerSync()" \
    "Automation Safe $SAFE calls CREReceiver($receiver).setAllowedCall($trigger, $SELECTOR triggerSync(), true): the lane accepts the workflow's reports." \
    "[$(tx_json "$receiver" "$data" "$allow_method" \
        "$(jq -n --arg target "$trigger" --arg selector "$SELECTOR" '{target:$target,selector:$selector,allowed:"true"}')")]"
done

# Every check passed: publish the set.
echo
for staged in "$STAGE"/*.json; do
  mv "$staged" "$OUT_DIR/"
  echo "wrote $OUT_DIR/$(basename "$staged")"
done
