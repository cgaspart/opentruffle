# shellcheck shell=bash
# shellcheck disable=SC2034 # globals here are read by the files that source this library
# opentruffle installer: model download and engine model paths (spec §2.5,
# §6.1 step 9).
#
# `ot models pull` (packages/cli + packages/inference registry) downloads with
# resume, verifies sha256 and writes models/manifest.json (ModelManifest in
# packages/shared/src/inference.ts). The installer then points the engine env
# overrides at the files the manifest lists, because split GGUF names
# (-00001-of-0000N) are only known after download.

: "${OT_DREAM_CHECKPOINT_GB:=114}"

ot_engine_override() { printf '%s/engines/%s.env' "$OT_DATA" "$1"; }

ot_models_pull() {
  local profile=$1 dream=$2
  ot_cli models pull --profile "$profile"
  if [[ "$dream" == 1 && ( "$profile" == standard || "$profile" == lean ) ]]; then
    ot_info "Dream trains on the bf16 checkpoint of the core model (about ${OT_DREAM_CHECKPOINT_GB} GB)."
    if ot_confirm "Download the Dream checkpoint now?" y; then
      ot_cli models pull --profile "$profile" --role core_hf
    else
      ot_warn "skipped the Dream checkpoint; Dream stays insights-only until you run: ot models pull --role core_hf"
    fi
  fi
}

# Host path under the models dir -> path inside the engine container (/models/...).
ot_models_container_path() {
  local p=$1 root="$OT_DATA/models"
  case "$p" in
    "$root"/*) printf '/models/%s' "${p#"$root"/}" ;;
    /models/*) printf '%s' "$p" ;;
    /*) return 1 ;;
    *) printf '/models/%s' "${p#./}" ;;
  esac
}

# First local_path (sorted, so shard 00001 wins) for ROLE with a .gguf name.
ot_models_manifest_path() {
  local manifest=$1 role=$2
  jq -r --arg r "$role" '[.files[] | select(.role == $r) | .local_path | select(endswith(".gguf"))] | sort | .[0] // empty' "$manifest"
}

# Write OT_CORE_MODEL / OT_CORE_MMPROJ / OT_EMBED_MODEL overrides from the manifest.
ot_models_apply_manifest() {
  local manifest="$OT_DATA/models/manifest.json"
  if [[ ! -r "$manifest" ]]; then
    if ot_is_dry_run; then
      printf '+ set engine model paths from %s\n' "$manifest"
      return 0
    fi
    ot_die "model manifest $manifest not found (did 'ot models pull' fail?)"
  fi
  local role key file path
  for role in core:OT_CORE_MODEL:ot-llm-core mmproj:OT_CORE_MMPROJ:ot-llm-core embed:OT_EMBED_MODEL:ot-llm-embed; do
    IFS=: read -r role key file <<<"$role"
    path=$(ot_models_manifest_path "$manifest" "$role")
    if [[ -z "$path" ]]; then
      [[ "$role" == mmproj ]] && continue
      ot_die "model manifest lists no '$role' GGUF"
    fi
    path=$(ot_models_container_path "$path") || ot_die "model path outside $OT_DATA/models: $path"
    ot_env_set "$(ot_engine_override "$file")" "$key" "$path" 0644 "$OT_USER" "$OT_USER"
  done
  ot_ok "engine model paths set from $manifest"
}
