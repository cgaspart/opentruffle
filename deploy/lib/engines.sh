#!/usr/bin/env bash
# shellcheck shell=bash
# shellcheck disable=SC2034 # globals here are read by the files that source this library
# opentruffle engine launch environment and boot engine (spec §2.4, §2.6).
#
# The engine Quadlets run what the launch environment file
#   /var/lib/opentruffle/engines/<unit>.env
# says. Core's inference supervisor (packages/inference/src/supervisor.ts,
# launchEnv/writeLaunchEnv) rewrites that file before every start or restart;
# the installer writes the same file, in the same format, with the same
# generator logic, whenever core cannot: at install, after a profile switch
# from the shell, after an update (new engine flags ship with releases) and
# after a factory reset. deploy/test/engine-flags.test.ts runs both generators
# over the same manifest and config and requires identical results.
#
#   ot-llm-core.env   OT_ENGINE_ARGS (full llama-server argv incl. LoRA flags),
#                     OT_LORA_ARGS, OT_LORA_SCALES
#   ot-llm-embed.env  OT_ENGINE_ARGS
#   ot-gufo.env       OT_GUFO_MODEL, OT_GUFO_HOST, OT_GUFO_PORT, OT_GUFO_SLOTS,
#                     OT_GUFO_MODEL_PATH, OT_GUFO_MMPROJ[, OT_GUFO_DRAFT_PATH]
#
# Values are double-quoted with \ " $ ` escaped (systemd EnvironmentFile
# syntax); OT_ENGINE_ARGS and OT_LORA_ARGS are POSIX-shell quoted word lists,
# which systemd splits (with unquoting) for a bare $VAR on an Exec line.
#
# Which chat engine starts at boot (ot-llm-core or ot-gufo) is recorded in
# /var/lib/opentruffle/engines/chat-engine by the engine unit itself once it is
# healthy (ExecStartPost=... engines.sh record <unit>), so whoever starts it
# (the supervisor on a profile switch from Settings, or the installer) keeps
# the boot choice right; opentruffle-engines.service starts it at boot.
#
# The active profile (ot_active_profile) is what the engines run, not what
# opentruffle.toml says: core persists a switch from Settings → Models itself
# and cannot write the root-owned toml. It is derived from the recorded chat
# engine and the launch environment it was started with, then from
# /var/lib/opentruffle/engines/profile (written by the installer; core is to
# write it on every switch, see docs/install.md), then from the toml.
#
# The optional reranker ot-llm-rerank (§2.4: standard and turbo, not lean) is
# not managed by core's supervisor; it runs from its packaged environment
# (llama-rerank.env) and is started here at boot and by the installer.
#
# Entry points (user units):
#   engines.sh record UNIT   remember UNIT as the chat engine to start at boot
#   engines.sh boot          start the recorded chat engine (no-op without one)
#                            and the reranker when the active profile uses it

# Model layout (packages/inference/src/profiles.ts).
OT_CORE_MODEL_DIR=core/Qwen4-35B-A3B
OT_MMPROJ_FILE='mmproj-BF16.gguf'
OT_TURBO_DRAFT_FILE=Qwen4-35B-A3B-DFlash2-Q4_K_M.gguf
OT_MAX_MODEL_DIR=max/Qwen3.8-Flash-Next
OT_MAX_QUANT=UD-Q4_K_XL
OT_MAX_DRAFT_FILE=Qwen3.8-Flash-Next-DFlash2-Q4_K_M.gguf
OT_GUFO_MODEL_TURBO=qwen4-35b-a3b
OT_GUFO_MODEL_MAX=qwen3.8-flash-next

# Container mounts (CONTAINER_PATHS in packages/inference/src/llamacpp.ts).
OT_CONTAINER_MODELS=/models
OT_CONTAINER_SLOT_CACHE=/cache/slots

# Engine ports (PORTS in packages/shared/src/config.ts).
OT_PORT_LLM_CORE=7301
OT_PORT_LLM_EMBED=7302
OT_PORT_GUFO=7303
OT_PORT_LLM_RERANK=7307

# CORE_ENGINE_DEFAULTS / EMBED_ENGINE_DEFAULTS (packages/shared/src/config.ts).
OT_CORE_ALIAS=core
OT_CORE_CTX_TOTAL=524288
OT_CORE_CTX_TOTAL_REDUCED=393216
OT_CORE_PARALLEL=4
OT_CORE_BATCH=2048
OT_CORE_UBATCH=2048
OT_CORE_SPEC_DRAFT_N_MAX=2
OT_CORE_CACHE_REUSE=256
OT_CORE_REASONING_FORMAT=deepseek
OT_CORE_KV_BUDGET_BYTES=$((16 * 1024 * 1024 * 1024))
OT_EMBED_ALIAS=embed
OT_EMBED_FILE=harrier-oss-v1-0.6b.Q8_0.gguf
OT_EMBED_POOLING=last
OT_EMBED_CTX=32768
OT_EMBED_PARALLEL=4
OT_EMBED_BATCH=8192
# RERANK_ENGINE_DEFAULTS (packages/shared/src/config.ts).
OT_RERANK_ALIAS=rerank
OT_RERANK_HF_REPO=ggml-org/Qwen3-Reranker-0.6B-Q8_0-GGUF
OT_RERANK_FILE=qwen3-reranker-0.6b-q8_0.gguf
OT_RERANK_POOLING=rank
OT_RERANK_CTX=8192
OT_RERANK_PARALLEL=2
OT_RERANK_BATCH=4096

OT_CHAT_ENGINE_UNITS=(ot-llm-core ot-gufo)

ot_engines_dir() { printf '%s/engines' "$OT_DATA"; }
ot_engine_launch_env_file() { printf '%s/engines/%s.env' "$OT_DATA" "$1"; }
ot_chat_engine_record() { printf '%s/engines/chat-engine' "$OT_DATA"; }
ot_profile_record() { printf '%s/engines/profile' "$OT_DATA"; }
# The reranker model (models-relative, §2.3).
ot_rerank_model_rel() { printf 'rerank/%s' "$OT_RERANK_FILE"; }
ot_rerank_model_file() { printf '%s/models/%s' "$OT_DATA" "$(ot_rerank_model_rel)"; }

# Launch environment files ot_engines_write_launch_env changed (unit -> 1|0).
declare -gA OT_LAUNCH_ENV_CHANGED=()

# --- profiles (PROFILES in packages/inference/src/profiles.ts) ---------------

# Engine units per profile (§2.4); embeddings run in every profile.
ot_engine_units_for_profile() {
  case "$1" in
    standard | lean) printf '%s\n' ot-llm-core ot-llm-embed ;;
    turbo | max) printf '%s\n' ot-gufo ot-llm-embed ;;
    *) return 1 ;;
  esac
}

# Whether PROFILE runs the optional reranker (§2.1, §2.4: standard and turbo;
# off in lean, and in max, whose 65-95 GB model leaves no room for it).
ot_profile_wants_rerank() {
  case "$1" in
    standard | turbo) return 0 ;;
    *) return 1 ;;
  esac
}

# Whether the reranker model is downloaded (a stat, not a read).
ot_rerank_model_present() { [[ -f "$(ot_rerank_model_file)" ]]; }

# The units that run in PROFILE on this install: its engines plus the
# reranker when the profile uses it and its model is there.
ot_profile_units() {
  local profile=$1
  ot_engine_units_for_profile "$profile" || return 1
  if ot_profile_wants_rerank "$profile" && ot_rerank_model_present; then
    printf '%s\n' ot-llm-rerank
  fi
}

# The unit serving chat in PROFILE.
ot_profile_chat_unit() {
  case "$1" in
    standard | lean) printf 'ot-llm-core' ;;
    turbo | max) printf 'ot-gufo' ;;
    *) return 1 ;;
  esac
}

# Core GGUF quant directory of PROFILE (empty for max, which has no core model).
ot_profile_core_quant() {
  case "$1" in
    standard | turbo) printf 'UD-Q6_K_XL' ;;
    lean) printf 'UD-Q4_K_XL' ;;
    max) printf '' ;;
    *) return 1 ;;
  esac
}

# --- quoting ------------------------------------------------------------------

# POSIX-shell quote ARGS into one line (shellJoin in llamacpp.ts).
ot_shell_join() {
  local out='' a q="'" esc="'\\''"
  for a in "$@"; do
    if [[ "$a" =~ ^[A-Za-z0-9_@%+=:,./-]+$ ]]; then
      out+="$a "
    else
      out+="'${a//$q/$esc}' "
    fi
  done
  printf '%s' "${out% }"
}

# Split a POSIX-shell quoted word list (single quotes, backslash escapes) into
# NUL-terminated words. Fails on an unterminated quote.
ot_shell_split() {
  local s=$1 word='' in_word=0 c i n=${#1} rest part
  for ((i = 0; i < n; i++)); do
    c=${s:i:1}
    case "$c" in
      ' ' | $'\t')
        if [[ $in_word == 1 ]]; then
          printf '%s\0' "$word"
          word='' in_word=0
        fi
        ;;
      "'")
        in_word=1
        rest=${s:i+1}
        [[ "$rest" == *"'"* ]] || return 1
        part=${rest%%"'"*}
        word+=$part
        i=$((i + ${#part} + 1))
        ;;
      \\)
        in_word=1
        i=$((i + 1))
        word+=${s:i:1}
        ;;
      *)
        in_word=1
        word+=$c
        ;;
    esac
  done
  if [[ $in_word == 1 ]]; then printf '%s\0' "$word"; fi
  return 0
}

# Escape VALUE for a double-quoted EnvironmentFile value.
ot_env_quote() {
  local v=$1
  v=${v//\\/\\\\}
  v=${v//\"/\\\"}
  v=${v//\$/\\\$}
  v=${v//\`/\\\`}
  printf '"%s"' "$v"
}

# Value of KEY in env file TEXT, parsed like the supervisor's readEnvFile (and
# systemd): last assignment wins, one level of double quotes with \ " $ `
# escapes removed. Returns 1 when KEY is not assigned.
ot_env_text_get() {
  local text=$1 key=$2 line value='' found=1
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ "$line" =~ ^([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]] || continue
    [[ "${BASH_REMATCH[1]}" == "$key" ]] || continue
    value=${BASH_REMATCH[2]}
    found=0
  done <<<"$text"
  [[ $found == 0 ]] || return 1
  if [[ ${#value} -ge 2 && "$value" == \"*\" ]]; then
    value=${value:1:${#value}-2}
    local out='' i c n=${#value}
    for ((i = 0; i < n; i++)); do
      c=${value:i:1}
      if [[ "$c" == "\\" ]] && ((i + 1 < n)); then
        case "${value:i+1:1}" in
          '"' | "\\" | '$' | '`')
            i=$((i + 1))
            c=${value:i:1}
            ;;
        esac
      fi
      out+=$c
    done
    value=$out
  fi
  printf '%s' "$value"
}

# Render KEY=VALUE pairs (alternating arguments) as an env file, keys sorted.
ot_env_render() {
  local -a lines=()
  while (($# >= 2)); do
    [[ "$1" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || ot_die "invalid environment variable name '$1'"
    [[ "$2" != *$'\n'* && "$2" != *$'\r'* ]] || ot_die "environment value for $1 contains a newline"
    lines+=("$1=$(ot_env_quote "$2")")
    shift 2
  done
  printf '# Engine launch environment (spec §2.4), written by deploy/install.sh in the\n'
  printf '# format the inference supervisor writes; core rewrites it before every start.\n'
  if ((${#lines[@]} > 0)); then
    printf '%s\n' "${lines[@]}" | LC_ALL=C sort
  fi
}

# --- model files from models/manifest.json -------------------------------------

# The manifest as the service user sees it (never followed as root through a
# link the user planted), or nothing.
ot_models_manifest_text() {
  ot_user_cat "$OT_DATA/models/manifest.json" 2>/dev/null || true
}

# models-relative path of a manifest local_path (accepts absolute paths under
# the models directory). Fails for anything outside it.
ot_models_rel_path() {
  local p=$1 root="$OT_DATA/models"
  case "$p" in
    "$root"/*) p=${p#"$root"/} ;;
    "$OT_CONTAINER_MODELS"/*) p=${p#"$OT_CONTAINER_MODELS"/} ;;
    /* | '') return 1 ;;
  esac
  p=${p#./}
  [[ "/$p/" != */../* ]] || return 1
  printf '%s' "$p"
}

# Host path or manifest local_path -> path inside the engine containers.
ot_models_container_path() {
  local rel
  rel=$(ot_models_rel_path "$1") || return 1
  printf '%s/%s' "$OT_CONTAINER_MODELS" "$rel"
}

# firstGgufSplit over the manifest local_paths selected by the jq FILTER
# (applied to .files[]): the -00001-of-N shard, else the first .gguf in order.
ot__manifest_first_gguf() {
  local manifest=$1 filter=$2
  [[ -n "$manifest" ]] || return 0
  jq -r --arg root "$OT_DATA/models/" "
    [.files[]? | select($filter) | .local_path
      | if startswith(\$root) then .[(\$root | length):] else . end
      | select(endswith(\".gguf\"))] | sort
    | ((map(select(test(\"-0*1-of-[0-9]+\\\\.gguf\$\"))) | .[0]) // .[0] // empty)" <<<"$manifest" 2>/dev/null || true
}

# "MODEL MMPROJ" (models-relative) of the core GGUF for PROFILE (coreModelFiles).
ot_core_model_files() {
  local profile=$1 manifest=$2 quant model mmproj=''
  quant=$(ot_profile_core_quant "$profile")
  quant=${quant:-UD-Q6_K_XL}
  model=$(ot__manifest_first_gguf "$manifest" ".role == \"core\" and (.local_path | contains(\"/$quant/\"))")
  model=${model:-$OT_CORE_MODEL_DIR/$quant/Qwen4-35B-A3B-$quant-00001-of-00002.gguf}
  if [[ -n "$manifest" ]]; then
    mmproj=$(jq -r --arg root "$OT_DATA/models/" 'first(.files[]? | select(.role == "mmproj") | .local_path
      | if startswith($root) then .[($root | length):] else . end) // empty' <<<"$manifest" 2>/dev/null || true)
  fi
  mmproj=${mmproj:-$OT_CORE_MODEL_DIR/$OT_MMPROJ_FILE}
  printf '%s %s\n' "$model" "$mmproj"
}

# "MODEL MMPROJ [DRAFT]" (models-relative) of what Gufo loads (gufoModelFiles).
ot_gufo_model_files() {
  local profile=$1 manifest=$2 model mmproj draft='' draft_file
  if [[ "$profile" != max ]]; then
    read -r model mmproj < <(ot_core_model_files "$profile" "$manifest")
    draft_file="$OT_CORE_MODEL_DIR/draft/$OT_TURBO_DRAFT_FILE"
    if [[ -n "$manifest" ]] && jq -e --arg f "$draft_file" 'any(.files[]?; .local_path == $f)' \
      <<<"$manifest" >/dev/null 2>&1; then
      draft=$draft_file
    fi
    printf '%s %s%s\n' "$model" "$mmproj" "${draft:+ $draft}"
    return
  fi
  model=$(ot__manifest_first_gguf "$manifest" ".role == \"max\" and (.local_path | startswith(\"$OT_MAX_MODEL_DIR/$OT_MAX_QUANT/\"))")
  model=${model:-$OT_MAX_MODEL_DIR/$OT_MAX_QUANT/Qwen3.8-Flash-Next-$OT_MAX_QUANT-00001-of-00004.gguf}
  draft_file="$OT_MAX_MODEL_DIR/draft/$OT_MAX_DRAFT_FILE"
  if [[ -n "$manifest" ]] && jq -e --arg f "$draft_file" 'any(.files[]?; .role == "max" and .local_path == $f)' \
    <<<"$manifest" >/dev/null 2>&1; then
    draft=$draft_file
  fi
  printf '%s %s%s\n' "$model" "$OT_MAX_MODEL_DIR/$OT_MMPROJ_FILE" "${draft:+ $draft}"
}

# --- launch environment (launchEnv in supervisor.ts) ---------------------------

# Integer [engines] KEY from opentruffle.toml, or DEFAULT.
ot__engines_int() {
  local v
  v=$(ot_toml_get engines "$1" 2>/dev/null || true)
  if [[ "$v" =~ ^[0-9]+$ ]]; then printf '%s' "$v"; else printf '%s' "$2"; fi
}

# The core llama-server argv (coreEngineArgs), one word per line.
ot_core_engine_args() {
  local model=$1 mmproj=$2 ctx=$3 parallel=$4
  printf '%s\n' --host 0.0.0.0 --port "$OT_PORT_LLM_CORE" --alias "$OT_CORE_ALIAS" \
    -m "$model" \
    --mmproj "$mmproj" \
    -ot per_layer_token_embd=CPU \
    -ngl 999 -fa on --load-mode none --jinja \
    -c "$ctx" -np "$parallel" \
    -b "$OT_CORE_BATCH" -ub "$OT_CORE_UBATCH" \
    --spec-type draft-mtp --spec-draft-n-max "$OT_CORE_SPEC_DRAFT_N_MAX" \
    --cache-reuse "$OT_CORE_CACHE_REUSE" \
    --slot-save-path "$OT_CONTAINER_SLOT_CACHE" \
    --reasoning-format "$OT_CORE_REASONING_FORMAT" \
    --metrics --slots
}

# The embedding llama-server argv (embedEngineArgs), one word per line.
ot_embed_engine_args() {
  printf '%s\n' --host 0.0.0.0 --port "$OT_PORT_LLM_EMBED" --alias "$OT_EMBED_ALIAS" \
    -m "$OT_CONTAINER_MODELS/embed/$OT_EMBED_FILE" \
    --embedding --pooling "$OT_EMBED_POOLING" -ngl 999 -fa on \
    -c "$OT_EMBED_CTX" -np "$OT_EMBED_PARALLEL" -b "$OT_EMBED_BATCH" -ub "$OT_EMBED_BATCH"
}

# The reranker llama-server argv (§2.4), one word per line.
ot_rerank_engine_args() {
  printf '%s\n' --host 0.0.0.0 --port "$OT_PORT_LLM_RERANK" --alias "$OT_RERANK_ALIAS" \
    -m "$OT_CONTAINER_MODELS/$(ot_rerank_model_rel)" \
    --reranking --pooling "$OT_RERANK_POOLING" -ngl 999 -fa on \
    -c "$OT_RERANK_CTX" -np "$OT_RERANK_PARALLEL" -b "$OT_RERANK_BATCH" -ub "$OT_RERANK_BATCH"
}

# Print the launch env file for UNIT under PROFILE. MANIFEST is the manifest
# JSON text (may be empty); PREVIOUS the current env file text of UNIT (keeps
# the Dream adapters the supervisor set).
ot_engine_launch_env_render() {
  local unit=$1 profile=$2 manifest=$3 previous=${4:-}
  local ctx parallel
  ctx=$(ot__engines_int ctx_total "$OT_CORE_CTX_TOTAL")
  parallel=$(ot__engines_int parallel "$OT_CORE_PARALLEL")
  case "$unit" in
    ot-llm-core)
      local model mmproj lora_text scales='' args=() lora=()
      read -r model mmproj < <(ot_core_model_files "$profile" "$manifest")
      lora_text=$(ot_env_text_get "$previous" OT_LORA_ARGS 2>/dev/null || true)
      scales=$(ot_env_text_get "$previous" OT_LORA_SCALES 2>/dev/null || true)
      if [[ -n "$lora_text" ]]; then
        mapfile -d '' -t lora < <(ot_shell_split "$lora_text") || true
      fi
      mapfile -t args < <(ot_core_engine_args "$OT_CONTAINER_MODELS/$model" "$OT_CONTAINER_MODELS/$mmproj" "$ctx" "$parallel")
      ot_env_render \
        OT_ENGINE_ARGS "$(ot_shell_join "${args[@]}" ${lora[@]+"${lora[@]}"})" \
        OT_LORA_ARGS "$(ot_shell_join ${lora[@]+"${lora[@]}"})" \
        OT_LORA_SCALES "$scales"
      ;;
    ot-llm-embed)
      local args=()
      mapfile -t args < <(ot_embed_engine_args)
      ot_env_render OT_ENGINE_ARGS "$(ot_shell_join "${args[@]}")"
      ;;
    ot-gufo)
      local gprofile=$profile model mmproj draft id gctx
      [[ "$gprofile" == turbo || "$gprofile" == max ]] || gprofile=turbo
      read -r model mmproj draft < <(ot_gufo_model_files "$gprofile" "$manifest")
      id=$OT_GUFO_MODEL_TURBO
      [[ "$gprofile" == max ]] && id=$OT_GUFO_MODEL_MAX
      gctx=$((ctx / parallel))
      ((gctx < 1)) && gctx=1
      local -a kv=(
        OT_GUFO_MODEL "$id"
        OT_GUFO_HOST 0.0.0.0
        OT_GUFO_PORT "$OT_PORT_GUFO"
        OT_GUFO_SLOTS "$parallel"
        OT_GUFO_CONTEXT "$gctx"
        OT_GUFO_MODEL_PATH "$OT_CONTAINER_MODELS/$model"
        OT_GUFO_MMPROJ "$OT_CONTAINER_MODELS/$mmproj"
      )
      [[ -n "$draft" ]] && kv+=(OT_GUFO_DRAFT_PATH "$OT_CONTAINER_MODELS/$draft")
      if [[ "$gprofile" == turbo ]]; then
        local glora_text gscales='' glora=()
        glora_text=$(ot_env_text_get "$previous" OT_GUFO_LORA_ARGS 2>/dev/null || true)
        gscales=$(ot_env_text_get "$previous" OT_LORA_SCALES 2>/dev/null || true)
        if [[ -n "$glora_text" ]]; then
          mapfile -d '' -t glora < <(ot_shell_split "$glora_text") || true
        fi
        kv+=(
          OT_GUFO_LORA_ARGS "$(ot_shell_join ${glora[@]+"${glora[@]}"})"
          OT_LORA_SCALES "$gscales"
        )
      fi
      ot_env_render "${kv[@]}"
      ;;
    *) ot_die "no launch environment for unit '$unit'" ;;
  esac
}

# Write the launch env files of the inference units for PROFILE from the
# model manifest and opentruffle.toml ([engines] ctx_total / parallel).
ot_engines_write_launch_env() {
  local profile=$1 unit manifest previous
  ot_valid_profile "$profile" || ot_die "unknown profile '$profile'"
  manifest=$(ot_models_manifest_text)
  if [[ -n "$manifest" ]] && ! jq -e '.files | type == "array"' >/dev/null 2>&1 <<<"$manifest"; then
    ot_die "model manifest $OT_DATA/models/manifest.json is not valid (rerun: ot models pull --profile $profile)"
  fi
  [[ -n "$manifest" ]] || ot_warn "no model manifest yet; engine model paths use the default file names"
  local file rel
  if [[ -n "$manifest" ]]; then
    while IFS= read -r rel; do
      ot_models_rel_path "$rel" >/dev/null || ot_die "model manifest path outside $OT_DATA/models: $rel"
    done < <(jq -r '.files[]?.local_path // empty' <<<"$manifest")
  fi
  local text
  for unit in ot-llm-core ot-llm-embed ot-gufo; do
    file=$(ot_engine_launch_env_file "$unit")
    previous=$(ot_user_read_small "$file" || true)
    text=$(ot_engine_launch_env_render "$unit" "$profile" "$manifest" "$previous") ||
      ot_die "cannot render the launch environment of $unit"
    # Not in a pipeline: OT_WRITE_CHANGED must reach this shell.
    ot_write_file "$file" 0640 "$OT_USER" "$OT_USER" < <(printf '%s\n' "$text") ||
      ot_die "cannot write the launch environment $file"
    OT_LAUNCH_ENV_CHANGED[$unit]=$OT_WRITE_CHANGED
  done
  ot_ok "engine launch environment written for the $profile profile"
}

# Record UNIT as the chat engine that opentruffle-engines.service starts at boot.
ot_chat_engine_set() {
  local unit=$1
  [[ " ${OT_CHAT_ENGINE_UNITS[*]} " == *" $unit "* ]] || ot_die "not a chat engine unit: '$unit'"
  printf '%s\n' "$unit" | ot_write_file "$(ot_chat_engine_record)" 0644 "$OT_USER" "$OT_USER" ||
    ot_die "cannot record the chat engine in $(ot_chat_engine_record)"
}

ot_chat_engine_get() {
  local unit
  unit=$(ot_user_read_small "$(ot_chat_engine_record)" 64) || return 1
  unit=$(head -n 1 <<<"$unit" | tr -d '[:space:]')
  [[ " ${OT_CHAT_ENGINE_UNITS[*]} " == *" $unit "* ]] || return 1
  printf '%s' "$unit"
}

# --- the active profile ---------------------------------------------------------

# The profile the chat engine last came up healthy with: the recorded chat
# engine and the launch environment it was started with (written by core's
# supervisor on a switch from Settings, or by the installer). Fails when that
# cannot be told.
ot_profile_from_engines() {
  local unit text value
  unit=$(ot_chat_engine_get) || return 1
  text=$(ot_user_read_small "$(ot_engine_launch_env_file "$unit")") || return 1
  case "$unit" in
    ot-gufo)
      value=$(ot_env_text_get "$text" OT_GUFO_MODEL) || return 1
      case "$value" in
        "$OT_GUFO_MODEL_MAX") printf 'max' ;;
        "$OT_GUFO_MODEL_TURBO") printf 'turbo' ;;
        *) return 1 ;;
      esac
      ;;
    ot-llm-core)
      value=$(ot_env_text_get "$text" OT_ENGINE_ARGS) || return 1
      case "$value" in
        *"/$(ot_profile_core_quant lean)/"*) printf 'lean' ;;
        *"/$(ot_profile_core_quant standard)/"*) printf 'standard' ;;
        *) return 1 ;;
      esac
      ;;
    *) return 1 ;;
  esac
}

# The profile recorded in engines/profile, if valid.
ot_profile_record_get() {
  local p
  p=$(ot_user_read_small "$(ot_profile_record)" 64) || return 1
  p=$(head -n 1 <<<"$p" | tr -d '[:space:]')
  ot_valid_profile "$p" || return 1
  printf '%s' "$p"
}

# The engine profile in effect (see the header): what the engines run, then
# engines/profile, then opentruffle.toml.
ot_active_profile() {
  local p
  if p=$(ot_profile_from_engines) && ot_valid_profile "$p"; then
    printf '%s' "$p"
  elif p=$(ot_profile_record_get); then
    printf '%s' "$p"
  else
    ot_config_profile
  fi
}

# Record PROFILE as the active one: engines/profile, and the profile key of
# opentruffle.toml (core's fallback) when it names another.
ot_profile_persist() {
  local profile=$1
  ot_valid_profile "$profile" || ot_die "unknown profile '$profile'"
  printf '%s\n' "$profile" | ot_write_file "$(ot_profile_record)" 0644 "$OT_USER" "$OT_USER" ||
    ot_die "cannot record the profile in $(ot_profile_record)"
  if [[ -f "$OT_CONFIG_FILE" && "$(ot_config_profile)" != "$profile" ]]; then
    ot_config_update '' profile "\"$profile\""
  fi
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  set -euo pipefail
  _ot_lib=$(dirname "$(readlink -f "$0")")
  # shellcheck source=deploy/lib/common.sh
  source "$_ot_lib/common.sh"
  # shellcheck source=deploy/lib/config.sh
  source "$_ot_lib/config.sh"
  case "${1:-}" in
    record)
      [[ -n "${2:-}" ]] || ot_die "usage: engines.sh record UNIT"
      ot_chat_engine_set "$2"
      ;;
    boot)
      units=()
      if unit=$(ot_chat_engine_get); then
        units+=("$unit.service")
      else
        ot_info "no chat engine recorded in $(ot_chat_engine_record)"
      fi
      if profile=$(ot_active_profile) && ot_profile_wants_rerank "$profile" && ot_rerank_model_present; then
        units+=(ot-llm-rerank.service)
      fi
      if ((${#units[@]} == 0)); then
        ot_info "nothing to start"
        exit 0
      fi
      ot_info "starting ${units[*]}"
      exec systemctl --user start --no-block "${units[@]}"
      ;;
    *) ot_die "usage: engines.sh record UNIT | engines.sh boot" ;;
  esac
fi
