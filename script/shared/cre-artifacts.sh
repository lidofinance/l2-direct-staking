#!/usr/bin/env bash
# Source from the repository root to hash the files used for deployment.
sha256_file() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    echo "shasum or sha256sum is required" >&2
    return 1
  fi
}

# The upload and the attestation both take working-tree bytes, while the dashboard pins are rebuilt
# from git. Refuse to deploy or attest from workflow files that no commit holds.
# CRE_ALLOW_DIRTY=1 skips the check, for rehearsals only.
cre_require_committed() {
  [[ "${CRE_ALLOW_DIRTY:-}" != 1 ]] || return 0
  local dirty
  dirty="$(git status --porcelain -- cre-workflows)" || { echo "cannot read git status" >&2; return 1; }
  [[ -z "$dirty" ]] && return 0
  echo "ABORT: uncommitted changes under cre-workflows/ — commit them first, so the registration attests to bytes a commit holds:" >&2
  echo "$dirty" >&2
  return 1
}

cre_artifact_hashes() {
  config_sha="$(sha256_file cre-workflows/sync-automation/config.deploy.json)" || return 1
  source_sha="$(sha256_file cre-workflows/sync-automation/main.ts)" || return 1
  # main.ts alone does not fix the binary: the SDK and every other dependency are compiled into it,
  # and bun.lock is what pins their resolved versions.
  lock_sha="$(sha256_file cre-workflows/sync-automation/bun.lock)" || return 1
}
