#!/usr/bin/env bats
# The hardware tier's own checks (deploy/test/hw.sh): the perf baseline
# comparison and the LoRA hot-swap against a stubbed llama-server.

load helpers

setup() {
  # shellcheck source=deploy/test/hw.sh
  source "$DEPLOY_DIR/test/hw.sh"
}

dream_result() {
  jq -n '{
    ok:true, mode:"weights", serve_check:{ok:true},
    report:{ok:true, served:false, max_seq_len:8192, peak_mem_gb:41.2, gguf_path:"/work/adapter.gguf",
      checks: (["model_load", "targets", "train", "seq_len", "save", "convert"] |
        map({name:., ok:true, status:"ok"})) + [{name:"llama_server", ok:false, status:"skipped"}]}
  }'
}

@test "Dream proof accepts a live adapter response from either the trainer or core" {
  run hw_dream_verified <<<"$(dream_result)"
  [ "$status" -eq 0 ]
  run hw_dream_verified <<<"$(dream_result | jq '.report.served=true | .serve_check=null |
    .report.checks[-1] = {name:"llama_server", ok:true, status:"ok"}')"
  [ "$status" -eq 0 ]
}

@test "Dream proof rejects a skipped or incomplete check even with a zero CLI exit" {
  local change doc
  doc=$(dream_result)
  for change in '.skipped=true' '.report=null' '.serve_check.ok=false' '.ok=false' '.report.ok=false' \
      '.mode="insights_only"' '.report.checks[0].ok=false' '.report.checks=[]' '.report.gguf_path=null' \
      '.report.max_seq_len=128' '.report.peak_mem_gb=null' '.report.checks[2].status="skipped"' \
      '.report.checks[-1].status="failed"' 'del(.report.checks[4])' '.report.served=true'; do
    run hw_dream_verified <<<"$(jq "$change" <<<"$doc")"
    [ "$status" -ne 0 ] || { echo "accepted $change"; false; }
  done
  run hw_dream_verified </dev/null
  [ "$status" -ne 0 ]
  run hw_dream_verified <<<"$doc $doc"
  [ "$status" -ne 0 ]
}

@test "Dream recovery requires a visible answer and a nonzero embedding vector" {
  ot_stub curl
  export STUB_BODY_curl='echo "{\"choices\":[{\"message\":{\"reasoning_content\":\"thinking\"}}]}"'
  run _hw_lora_serve http://127.0.0.1:7301
  [ "$status" -ne 0 ]
  export STUB_BODY_curl='echo "{\"data\":[{\"embedding\":[]}]}"'
  run hw_embed_serve http://127.0.0.1:7302
  [ "$status" -ne 0 ]
  export STUB_BODY_curl='echo "{\"data\":[{\"embedding\":[0,0]}]}"'
  run hw_embed_serve http://127.0.0.1:7302
  [ "$status" -ne 0 ]
  export STUB_BODY_curl='echo "{\"data\":[{\"embedding\":[0.2,0.3]}]}"'
  run hw_embed_serve http://127.0.0.1:7302
  [ "$status" -eq 0 ]
}

bench() {
  local file=$1 profile=$2 model=$3 prefill=$4 decode=$5
  jq -n --arg p "$profile" --arg m "$model" --argjson pf "$prefill" --argjson dc "$decode" \
    '{version: 1, measured_at: 1, profile: $p, engine_unit: "ot-llm-core", engine_url: "http://127.0.0.1:7301",
      model: $m, prefill_tok_s: $pf, decode_tok_s: $dc, ttft_ms: 900, prompt_tokens: 2048, completion_tokens: 128}' >"$file"
}

@test "perf baseline: within the tolerance passes" {
  bench "$BATS_TEST_TMPDIR/base.json" standard qwen 800 40
  bench "$BATS_TEST_TMPDIR/cur.json" standard qwen 730 37
  run hw_perf_compare "$BATS_TEST_TMPDIR/base.json" "$BATS_TEST_TMPDIR/cur.json" 10
  [ "$status" -eq 0 ] || { echo "$output"; false; }
  [[ "$output" == *"prefill_tok_s: 730 tok/s (baseline 800 tok/s, floor 720)"* ]]
  [[ "$output" == *"decode_tok_s: 37 tok/s (baseline 40 tok/s, floor 36)"* ]]
}

@test "perf baseline: a regression beyond the tolerance fails" {
  bench "$BATS_TEST_TMPDIR/base.json" standard qwen 800 40
  bench "$BATS_TEST_TMPDIR/cur.json" standard qwen 810 33.5
  run hw_perf_compare "$BATS_TEST_TMPDIR/base.json" "$BATS_TEST_TMPDIR/cur.json" 10
  [ "$status" -eq 1 ]
  [[ "$output" == *"decode_tok_s: 33.5 tok/s is more than 10% below the baseline 40 tok/s"* ]]
  # A wider tolerance lets it pass.
  run hw_perf_compare "$BATS_TEST_TMPDIR/base.json" "$BATS_TEST_TMPDIR/cur.json" 20
  [ "$status" -eq 0 ]
}

@test "perf baseline: a rate that was not measured fails" {
  bench "$BATS_TEST_TMPDIR/base.json" standard qwen 800 40
  bench "$BATS_TEST_TMPDIR/cur.json" standard qwen 800 null
  run hw_perf_compare "$BATS_TEST_TMPDIR/base.json" "$BATS_TEST_TMPDIR/cur.json" 10
  [ "$status" -eq 1 ]
  [[ "$output" == *"decode_tok_s: not measured (baseline 40 tok/s)"* ]]
}

@test "perf baseline: another profile or model, a missing baseline or a bad tolerance cannot be compared" {
  bench "$BATS_TEST_TMPDIR/base.json" standard qwen 800 40
  bench "$BATS_TEST_TMPDIR/cur.json" lean qwen 900 45
  run hw_perf_compare "$BATS_TEST_TMPDIR/base.json" "$BATS_TEST_TMPDIR/cur.json" 10
  [ "$status" -eq 2 ]
  [[ "$output" == *"with profile 'standard', this run with 'lean'"* ]]
  bench "$BATS_TEST_TMPDIR/cur.json" standard other 900 45
  run hw_perf_compare "$BATS_TEST_TMPDIR/base.json" "$BATS_TEST_TMPDIR/cur.json" 10
  [ "$status" -eq 2 ]
  run hw_perf_compare "$BATS_TEST_TMPDIR/missing.json" "$BATS_TEST_TMPDIR/cur.json" 10
  [ "$status" -eq 2 ]
  [[ "$output" == *"no baseline benchmark"* ]]
  run hw_perf_compare "$BATS_TEST_TMPDIR/base.json" "$BATS_TEST_TMPDIR/base.json" ten
  [ "$status" -eq 2 ]
}

# A llama-server with LORA_STATE as its adapter list: POST /lora-adapters
# updates the scales (unless LORA_IGNORE=1), chat completions answer.
lora_stub() {
  ot_stub curl
  export LORA_STATE="$BATS_TEST_TMPDIR/lora.json"
  printf '%s' "$1" >"$LORA_STATE"
  STUB_BODY_curl='args=("$@"); data=""; url=${args[-1]}
    for ((i = 0; i < ${#args[@]}; i++)); do [[ "${args[i]}" == -d ]] && data=${args[i + 1]}; done
    case "$url" in
      */lora-adapters)
        if [[ -z "$data" ]]; then cat "$LORA_STATE"
        elif [[ "${LORA_IGNORE:-0}" != 1 ]]; then
          jq -c --argjson w "$data" "map(. as \$a | (\$w | map(select(.id == \$a.id))[0]) as \$n | if \$n then .scale = \$n.scale else . end)" \
            "$LORA_STATE" >"$LORA_STATE.new" && mv "$LORA_STATE.new" "$LORA_STATE"
          echo "{\"success\":true}"
        else echo "{\"success\":true}"; fi ;;
      */v1/chat/completions) echo "{\"choices\":[{\"message\":{\"content\":\"Hi there.\"}}]}" ;;
    esac'
  export STUB_BODY_curl
}

@test "LoRA hot-swap: each adapter alone, then none, each served; the scales are restored" {
  lora_stub '[{"id":0,"path":"/adapters/a1/adapter.gguf","scale":1},{"id":1,"path":"/adapters/a0/adapter.gguf","scale":0}]'
  run hw_lora_hotswap http://127.0.0.1:7301
  [ "$status" -eq 0 ] || { echo "$output"; false; }
  [[ "$output" == *"adapter 0 on alone: applied and served"* ]]
  [[ "$output" == *"adapter 1 on alone: applied and served"* ]]
  [[ "$output" == *"every adapter off: applied and served"* ]]
  mapfile -t posts < <(grep -o -- '-d \[[^ ]*' "$STUB_LOG" | cut -c4-)
  [ "${posts[0]}" = '[{"id":0,"scale":1},{"id":1,"scale":0}]' ]
  [ "${posts[1]}" = '[{"id":0,"scale":0},{"id":1,"scale":1}]' ]
  [ "${posts[2]}" = '[{"id":0,"scale":0},{"id":1,"scale":0}]' ]
  [ "${posts[3]}" = '[{"id":0,"scale":1},{"id":1,"scale":0}]' ]
  [ "$(grep -c 'v1/chat/completions' "$STUB_LOG")" -eq 3 ]
  [ "$(jq -c '[.[] | .scale]' "$LORA_STATE")" = '[1,0]' ]
}

@test "LoRA hot-swap: an engine that does not apply the scales fails, and the scales are restored" {
  lora_stub '[{"id":0,"path":"/adapters/a1/adapter.gguf","scale":0.5}]'
  export LORA_IGNORE=1
  run hw_lora_hotswap http://127.0.0.1:7301
  [ "$status" -eq 1 ]
  [[ "$output" == *'llama-server did not apply [{"id":0,"scale":1}]'* ]]
  [[ "$output" == *"original scales restored"* ]]
  [ "$(jq -c '[.[] | .scale]' "$LORA_STATE")" = '[0.5]' ]
}

@test "LoRA hot-swap: no adapter loaded is reported apart" {
  lora_stub '[]'
  run hw_lora_hotswap http://127.0.0.1:7301
  [ "$status" -eq 3 ]
  run ! grep -q -- '-d ' "$STUB_LOG"
}
