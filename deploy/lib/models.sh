# shellcheck shell=bash
# shellcheck disable=SC2034 # globals here are read by the files that source this library
# opentruffle installer: model download (spec §2.5, §6.1 step 9).
#
# `ot models pull` (packages/cli + packages/inference registry) downloads with
# resume, verifies sha256 and writes models/manifest.json (ModelManifest in
# packages/shared/src/inference.ts). The engines' model paths come from that
# manifest through the launch environment (engines.sh), because split GGUF
# names (-00001-of-0000N) are only known after download.
#
# The registry contract (ModelRegistry.pull({profile, includeDreamBase})) has
# no reranker role, so the optional reranker model (§2.5, ot-llm-rerank) is
# downloaded here: the revision is resolved to a commit, the file comes from
# that commit with HTTP range resume, as the service user, and is moved into
# models/rerank/ only once its sha256 matches the pin below.

: "${OT_DREAM_CHECKPOINT_GB:=114}"
: "${OT_HF_ENDPOINT:=https://huggingface.co}"
# A branch or tag is resolved to its commit at download time; a 40-hex commit pins it.
: "${OT_RERANK_HF_REVISION:=a02f48bb4f057028298c21fa033da2b30d7742d5}"
# sha256 of OT_RERANK_FILE at that commit. Empty (with another revision): the Hub's own checksum.
: "${OT_RERANK_SHA256=22c9979ce4fbcdc5acdc310c6641c32797eff1aa980b8f7a2db8a8ea23429a48}"

ot_models_pull() {
  local profile=$1 dream=$2
  ot_cli models pull --profile "$profile"
  if [[ "$dream" == 1 && ("$profile" == standard || "$profile" == lean || "$profile" == turbo) ]]; then
    ot_info "Dream trains on the bf16 checkpoint of the core model (about ${OT_DREAM_CHECKPOINT_GB} GB)."
    if ot_confirm "Download the Dream checkpoint now?" y; then
      ot_cli models pull --profile "$profile" --include-dream-base
    else
      ot_warn "skipped the Dream checkpoint; Dream stays insights-only until you run: ot models pull --profile $profile --include-dream-base"
    fi
  fi
  # Optional (§2.4): without it memory retrieval falls back to RRF + MMR.
  ot_rerank_model_pull ||
    ot_warn "the reranker model was not downloaded; memory retrieval falls back to RRF + MMR (retry: sudo install.sh --redo models)"
}

# Download the reranker GGUF to models/rerank/ (no-op when it is there).
ot_rerank_model_pull() {
  local dest url api repo=$OT_RERANK_HF_REPO file=$OT_RERANK_FILE commit expected
  dest=$(ot_rerank_model_file)
  if ot_rerank_model_present; then
    ot_ok "reranker model present ($dest)"
    return 0
  fi
  if [[ -e "$(ot_airgap_marker)" ]]; then
    ot_warn "air-gap mode is on: not downloading the reranker model"
    return 1
  fi
  api="$OT_HF_ENDPOINT/api/models/$repo"
  if ot_is_dry_run; then
    printf '+ download %s/%s@%s (sha256 %s) -> %s\n' "$repo" "$file" "$OT_RERANK_HF_REVISION" "${OT_RERANK_SHA256:-from the Hub}" "$dest"
    return 0
  fi
  commit=$(curl -fsSL --retry 3 "$api/revision/$OT_RERANK_HF_REVISION" | jq -r '.sha // empty' 2>/dev/null) || commit=''
  [[ "$commit" =~ ^[0-9a-f]{40}$ ]] || {
    ot_err "cannot resolve $repo@$OT_RERANK_HF_REVISION to a commit"
    return 1
  }
  expected=$(curl -fsSL --retry 3 "$api/tree/$commit" |
    jq -r --arg f "$file" 'first(.[] | select(.path == $f) | .lfs.oid // .lfs.sha256) // empty' 2>/dev/null) || expected=''
  expected=${expected#sha256:}
  [[ "$expected" =~ ^[0-9a-f]{64}$ ]] || {
    ot_err "the Hub lists no sha256 for $repo/$file at $commit"
    return 1
  }
  if [[ -n "$OT_RERANK_SHA256" && "$expected" != "$OT_RERANK_SHA256" ]]; then
    ot_err "$repo/$file at $commit is not the pinned file (the Hub lists sha256 $expected, pinned $OT_RERANK_SHA256)"
    return 1
  fi
  url="$OT_HF_ENDPOINT/$repo/resolve/$commit/$file"
  ot_info "downloading the reranker model $repo/$file ($commit)"
  # As the service user, into its own models directory. A partial download is
  # kept and resumed; a complete one that does not verify is discarded.
  # shellcheck disable=SC2016 # expanded by the inner shell
  ot_as_user sh -c '
    umask 027
    dest=$1 url=$2 sum=$3 part="$1.part"
    mkdir -p "$(dirname "$dest")" || exit 1
    rc=0
    curl -fL --retry 3 -sS -C - -o "$part" "$url" || rc=$?
    if printf "%s  %s\n" "$sum" "$part" | sha256sum -c --status - 2>/dev/null; then
      mv -f "$part" "$dest"
      exit
    fi
    [ "$rc" -ne 0 ] || { echo "sha256 mismatch for $url" >&2; rm -f "$part"; }
    exit 1' sh "$dest" "$url" "$expected" || return 1
  ot_ok "reranker model verified ($dest)"
}

# [engines] rerank_url follows the reranker model: core uses the reranker only
# when the model is installed (and degrades to RRF + MMR while ot-llm-rerank is
# stopped, as in the lean and max profiles).
ot_rerank_config_sync() {
  local url="http://127.0.0.1:$OT_PORT_LLM_RERANK"
  [[ -f "$OT_CONFIG_FILE" ]] || return 0
  if ot_rerank_model_present; then
    [[ "$(ot_toml_get engines rerank_url 2>/dev/null || true)" == "$url" ]] ||
      ot_config_update engines rerank_url "\"$url\""
  else
    ot_config_unset engines rerank_url
  fi
}
