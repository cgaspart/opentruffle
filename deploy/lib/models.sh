# shellcheck shell=bash
# shellcheck disable=SC2034 # globals here are read by the files that source this library
# opentruffle installer: model download (spec §2.5, §6.1 step 9).
#
# `ot models pull` (packages/cli + packages/inference registry) downloads with
# resume, verifies sha256 and writes models/manifest.json (ModelManifest in
# packages/shared/src/inference.ts). The engines' model paths come from that
# manifest through the launch environment (engines.sh), because split GGUF
# names (-00001-of-0000N) are only known after download.

: "${OT_DREAM_CHECKPOINT_GB:=114}"

ot_models_pull() {
  local profile=$1 dream=$2
  ot_cli models pull --profile "$profile"
  if [[ "$dream" == 1 && ("$profile" == standard || "$profile" == lean) ]]; then
    ot_info "Dream trains on the bf16 checkpoint of the core model (about ${OT_DREAM_CHECKPOINT_GB} GB)."
    if ot_confirm "Download the Dream checkpoint now?" y; then
      ot_cli models pull --profile "$profile" --role core_hf
    else
      ot_warn "skipped the Dream checkpoint; Dream stays insights-only until you run: ot models pull --role core_hf"
    fi
  fi
}
