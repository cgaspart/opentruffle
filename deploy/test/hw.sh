#!/usr/bin/env bash
# Hardware tier (spec §7.1, `pnpm test:hw`): run on an installed Strix Halo box
# whose engines are up. It checks the real stack, not a mock, and gates each
# release (§9: contract and perf baselines):
#
#   1. The engine contract suite (packages/inference/test/contract.ts) against
#      the running chat engine and embeddings: the same assertions mock-llm
#      passes in CI, so the mock cannot drift from llama-server or Gufo.
#   2. `ot doctor`: engine health, the prefill/decode benchmark, the KV +
#      compute memory against the §2.6 budget and the tool-call canary. Its
#      reports go to a scratch directory, not to the installer's
#      engines/benchmark.json.
#   3. Perf baseline: the new prefill and decode rates are compared with the
#      baseline the installer measured (<data>/engines/benchmark.json); more
#      than OT_HW_PERF_TOLERANCE percent slower fails.
#   4. LoRA hot-swap (llama.cpp): every adapter the core engine loaded is
#      switched on alone, then all off, through POST /lora-adapters, each
#      state read back and served once, and the original scales restored.
#   5. `ot dream doctor`, the Dream smoke test: load, LoRA targets, 5 training
#      steps, GGUF conversion, and the adapter loaded into llama-server and
#      served once. Both engines must answer real requests after recovery.
#
# Environment:
#   OT_ENGINE              gufo for the turbo/max profiles (default: llama.cpp)
#   OT_ENGINE_URL          chat engine (default http://127.0.0.1:7301, or :7303 for gufo)
#   OT_EMBED_URL           embeddings (default http://127.0.0.1:7302)
#   OT_ENGINE_SLOTS        1 (default) to also test slot save/restore
#   OT_CLI                 the `ot` command (default /usr/local/bin/ot, else the repo build)
#   OT_SERVICE_USER        user that runs `ot doctor` (default opentruffle)
#   OT_DATA                data directory (default /var/lib/opentruffle)
#   OT_HW_BASELINE         baseline benchmark (default $OT_DATA/engines/benchmark.json)
#   OT_HW_PERF_TOLERANCE   allowed slowdown in percent (default 10)
#   OT_HW_DREAM            0 to skip the Dream smoke test (default 1)
#   OT_HW_LORA_LLAMA_URL   llama-server for the hot-swap check (default http://127.0.0.1:7301)
#
# The checks are functions (deploy/test/hw.bats sources this file to test
# them); running the file runs hw_main.

repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)

die() {
  echo "test:hw: $*" >&2
  exit 2
}

fail() {
  echo "test:hw: FAIL: $*" >&2
  exit 1
}

# hw_perf_compare BASELINE CURRENT TOLERANCE_PERCENT
# Compares the prefill and decode rates of two `ot doctor` benchmark.json
# files measured on the same profile and model. Prints one line per rate;
# returns 1 when either is more than TOLERANCE_PERCENT below the baseline or
# was not measured, 2 when the files cannot be compared.
hw_perf_compare() {
  local base=$1 cur=$2 tol=$3 key b c bp cp floor rc=0
  [[ -f "$base" ]] || {
    echo "no baseline benchmark (the installer's ot doctor step writes engines/benchmark.json; set OT_HW_BASELINE)" >&2
    return 2
  }
  [[ "$tol" =~ ^[0-9]+([.][0-9]+)?$ ]] || {
    echo "OT_HW_PERF_TOLERANCE must be a number of percent, not '$tol'" >&2
    return 2
  }
  for key in profile model; do
    bp=$(jq -r ".$key // empty" "$base")
    cp=$(jq -r ".$key // empty" "$cur")
    if [[ "$bp" != "$cp" ]]; then
      echo "the baseline was measured with $key '${bp:-?}', this run with '${cp:-?}': compare like with like (run ot doctor as the service user for a new baseline, or set OT_HW_BASELINE)" >&2
      return 2
    fi
  done
  for key in prefill_tok_s decode_tok_s; do
    b=$(jq -r ".$key // empty" "$base")
    c=$(jq -r ".$key // empty" "$cur")
    if [[ -z "$b" ]]; then
      echo "$key: no baseline value, not compared"
      continue
    fi
    if [[ -z "$c" ]]; then
      echo "$key: not measured (baseline $b tok/s)"
      rc=1
      continue
    fi
    floor=$(jq -n --argjson b "$b" --argjson t "$tol" '$b * (1 - $t / 100)')
    if jq -e -n --argjson c "$c" --argjson f "$floor" '$c < $f' >/dev/null; then
      echo "$key: $c tok/s is more than $tol% below the baseline $b tok/s"
      rc=1
    else
      echo "$key: $c tok/s (baseline $b tok/s, floor $floor)"
    fi
  done
  return "$rc"
}

# A skipped doctor exits successfully. Require evidence of training, conversion
# and a live serve check, which core performs for trainer images without llama-server.
hw_dream_verified() {
  jq -es '
    def passed: .ok == true and .status == "ok";
    length == 1 and (.[0] |
      .ok == true and .skipped != true and .mode == "weights" and .report.ok == true and
      .report.max_seq_len == 8192 and (.report.peak_mem_gb | type == "number" and . > 0) and
      (.report.gguf_path | type == "string" and test("\\S")) and
      (.report.served == true or .serve_check.ok == true) and
      (.report as $r |
        (["model_load", "targets", "train", "seq_len", "save", "convert"] +
          (if $r.served then ["llama_server"] else [] end) -
          [$r.checks[] | select(passed) | .name] | length == 0) and
        all($r.checks[]; passed or
          (.name == "llama_server" and .status == "skipped" and $r.served == false))))' >/dev/null
}

hw_embed_serve() {
  local out
  out=$(curl -fsS --max-time 60 -H 'content-type: application/json' \
    -d '{"input":"OpenTruffle Dream recovery check","model":"embedding"}' "$1/v1/embeddings") || return 1
  jq -es 'length == 1 and (.[0].data[0].embedding |
    type == "array" and all(.[]; type == "number") and any(.[]; . != 0))' <<<"$out" >/dev/null
}

# _hw_lora_set URL JSON: POST /lora-adapters, then check GET reports the scales.
_hw_lora_set() {
  local url=$1 want=$2 got
  curl -fsS --max-time 30 -H 'content-type: application/json' -d "$want" "$url/lora-adapters" >/dev/null ||
    {
      echo "POST /lora-adapters $want failed"
      return 1
    }
  got=$(curl -fsS --max-time 30 "$url/lora-adapters") || {
    echo "GET /lora-adapters failed"
    return 1
  }
  if ! jq -e -n --argjson want "$want" --argjson got "$got" \
    '[$want[] | . as $w | $got | map(select(.id == $w.id))[0].scale == $w.scale] | all' >/dev/null; then
    echo "llama-server did not apply $want (it reports $(jq -c '[.[] | {id, scale}]' <<<"$got"))"
    return 1
  fi
}

# _hw_lora_serve URL: one short completion under the current scales.
_hw_lora_serve() {
  local url=$1 out
  out=$(curl -fsS --max-time 120 -H 'content-type: application/json' \
    -d '{"messages":[{"role":"user","content":"Reply with one short sentence."}],"max_tokens":32,"temperature":0,"chat_template_kwargs":{"enable_thinking":false}}' \
    "$url/v1/chat/completions") || {
    echo "the completion failed"
    return 1
  }
  jq -es 'length == 1 and (.[0].choices[0].message.content | type == "string" and test("\\S"))' <<<"$out" >/dev/null ||
    {
      echo "the completion returned no text"
      return 1
    }
}

# hw_lora_hotswap URL
# LoRA hot-swap on a running llama-server (§2.4: adapters loaded with
# --lora-init-without-apply, scales set with POST /lora-adapters): switches
# each loaded adapter on alone, then every adapter off, reads each state back,
# serves a completion under it, and restores the original scales (also when a
# step fails). Returns 0 when it passed, 1 when it failed and 3 when the
# engine has no adapter loaded.
hw_lora_hotswap() {
  local url=$1 orig ids id want rc=0
  orig=$(curl -fsS --max-time 30 "$url/lora-adapters") || {
    echo "GET /lora-adapters failed"
    return 1
  }
  orig=$(jq -c '[.[] | {id, scale}]' <<<"$orig")
  mapfile -t ids < <(jq -r '.[].id' <<<"$orig")
  ((${#ids[@]} > 0)) || return 3
  for id in "${ids[@]}"; do
    want=$(jq -c --argjson on "$id" '[.[] | {id, scale: (if .id == $on then 1 else 0 end)}]' <<<"$orig")
    if _hw_lora_set "$url" "$want" && _hw_lora_serve "$url"; then
      echo "adapter $id on alone: applied and served"
    else
      rc=1
      break
    fi
  done
  if ((rc == 0)); then
    want=$(jq -c '[.[] | {id, scale: 0}]' <<<"$orig")
    if _hw_lora_set "$url" "$want" && _hw_lora_serve "$url"; then
      echo "every adapter off: applied and served"
    else
      rc=1
    fi
  fi
  if _hw_lora_set "$url" "$orig"; then
    echo "original scales restored: $orig"
  else
    echo "could not restore the original scales $orig"
    rc=1
  fi
  return "$rc"
}

# Wait until URL/health answers 200 (the engines restart during Dream doctor).
hw_wait_healthy() {
  local url=$1 timeout=${2:-900} deadline
  deadline=$((SECONDS + timeout))
  until curl -fsS -o /dev/null --max-time 10 "$url/health"; do
    ((SECONDS < deadline)) || return 1
    sleep 5
  done
}

hw_main() {
  local svc=${OT_SERVICE_USER:-opentruffle}
  local data=${OT_DATA:-/var/lib/opentruffle}
  local baseline=${OT_HW_BASELINE:-$data/engines/benchmark.json}
  local tolerance=${OT_HW_PERF_TOLERANCE:-10}
  local lora_url=${OT_HW_LORA_LLAMA_URL:-http://127.0.0.1:7301}
  export OT_ENGINE=${OT_ENGINE:-llamacpp}
  if [[ "$OT_ENGINE" == gufo ]]; then
    export OT_ENGINE_URL=${OT_ENGINE_URL:-http://127.0.0.1:7303}
  else
    export OT_ENGINE_URL=${OT_ENGINE_URL:-http://127.0.0.1:7301}
  fi
  export OT_EMBED_URL=${OT_EMBED_URL:-http://127.0.0.1:7302}
  export OT_ENGINE_SLOTS=${OT_ENGINE_SLOTS:-1}

  # The engines must already run: this tier measures them, it does not start them.
  local url
  for url in "$OT_ENGINE_URL" "$OT_EMBED_URL"; do
    curl -fsS -o /dev/null --max-time 10 "$url/health" ||
      die "no healthy engine at $url (start the engines, or set OT_ENGINE_URL / OT_EMBED_URL)"
  done

  local ot=()
  if [[ -n "${OT_CLI:-}" ]]; then
    read -r -a ot <<<"$OT_CLI"
  elif [[ -x /usr/local/bin/ot ]]; then
    ot=(/usr/local/bin/ot)
  elif [[ -f "$repo/packages/cli/dist/ot.js" ]]; then
    ot=(node "$repo/packages/cli/dist/ot.js")
  else
    die "no ot CLI: install opentruffle, run pnpm build, or set OT_CLI"
  fi

  # `ot doctor` and `ot dream doctor` read the service user's data directory.
  as_service() {
    if [[ "$(id -un)" == "$svc" ]]; then
      "$@"
    elif command -v sudo >/dev/null; then
      sudo -u "$svc" -- "$@"
    else
      die "run as $svc, or install sudo"
    fi
  }

  echo "== engine contract suite against $OT_ENGINE_URL (embeddings $OT_EMBED_URL)"
  (cd "$repo" && pnpm exec vitest run --project inference contract.real)

  echo "== ot doctor (benchmark, memory, tool-call canary)"
  local out
  out=$(as_service mktemp -d -t ot-hw.XXXXXX)
  as_service "${ot[@]}" doctor --out-dir "$out"
  echo "reports: $out/doctor.json, $out/benchmark.json"

  echo "== perf baseline ($baseline, tolerance $tolerance%)"
  # Both files belong to the service user: read them as it.
  local cmp rc=0
  cmp=$(mktemp -d -t ot-hw-cmp.XXXXXX)
  as_service cat "$out/benchmark.json" >"$cmp/current.json" || die "ot doctor wrote no $out/benchmark.json"
  if as_service test -f "$baseline"; then
    as_service cat "$baseline" >"$cmp/baseline.json"
  fi
  hw_perf_compare "$cmp/baseline.json" "$cmp/current.json" "$tolerance" || rc=$?
  rm -rf "$cmp"
  case $rc in
    0) ;;
    1) fail "prefill/decode regressed against the baseline" ;;
    *) die "cannot compare with the perf baseline" ;;
  esac

  echo "== LoRA hot-swap on $lora_url"
  local dream_smoke=1
  [[ "${OT_HW_DREAM:-1}" == 0 ]] && dream_smoke=0
  if [[ "$OT_ENGINE" == gufo ]]; then
    dream_smoke=0
    echo "skipped: Gufo (turbo/max) serves no LoRA; Dream adapters run on llama.cpp"
  else
    rc=0
    hw_lora_hotswap "$lora_url" || rc=$?
    case $rc in
      0) ;;
      3)
        # No promoted adapter yet: the Dream smoke test below loads one into
        # llama-server (--lora-init-without-apply) and serves it with its scale.
        ((dream_smoke)) || fail "no LoRA adapter is loaded and the Dream smoke test is off (OT_HW_DREAM=0): nothing tests LoRA"
        echo "no adapter loaded yet: the Dream smoke test covers loading and scaling one"
        ;;
      *) fail "LoRA hot-swap" ;;
    esac
  fi

  if ((dream_smoke)); then
    echo "== ot dream doctor (Dream smoke test; restarts the engines)"
    local result started=$SECONDS
    result=$(as_service "${ot[@]}" dream doctor --local --steps 5 --max-seq-len 8192 --json) || fail "Dream smoke test failed"
    hw_dream_verified <<<"$result" || fail "Dream smoke test was skipped or lacks training, conversion or serving evidence"
    hw_wait_healthy "$OT_ENGINE_URL" || fail "the chat engine did not come back after the Dream smoke test"
    hw_wait_healthy "$OT_EMBED_URL" || fail "the embedding engine did not come back after the Dream smoke test"
    _hw_lora_serve "$OT_ENGINE_URL" || fail "the restored chat engine did not answer"
    hw_embed_serve "$OT_EMBED_URL" || fail "the restored embedding engine did not return a vector"
    # Keep the completion, prompts and local paths out of the shareable result.
    jq --argjson elapsed "$((SECONDS - started))" '{
      finished_at: (now | todate), elapsed_seconds: $elapsed, synthetic: true,
      training_steps: 5, max_seq_len: .report.max_seq_len, peak_mem_gb: .report.peak_mem_gb,
      gguf_converted: true,
      adapter_served_by: (if .report.served then "trainer" else "core" end),
      chat_restored: true, embeddings_restored: true
    }' <<<"$result" | as_service tee "$out/dream-check.json"
    echo "Dream training, conversion, adapter serving and both restored engines passed"
  elif [[ "$OT_ENGINE" != gufo ]]; then
    echo "== Dream smoke test skipped (OT_HW_DREAM=0)"
  fi
  echo "test:hw: passed"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  set -euo pipefail
  hw_main "$@"
fi
