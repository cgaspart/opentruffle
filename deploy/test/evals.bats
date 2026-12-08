#!/usr/bin/env bats
# Dream eval pack (spec §2.3 evals/, §4.7.5): the release's pack is verified
# and copied into $OT_DATA/evals, idempotently, and repaired when damaged.

load helpers

setup() {
  ot_test_root
  ot_load common release evals steps
  OT_DRY_RUN=0
  SRC="$OT_OPT/releases/1.2.3/evals"
  write_pack "$SRC"
  mkdir -p "$OT_DATA/evals"
}

# A built pack as scripts/build-evals-pack.py writes it.
write_pack() {
  local dir=$1 m body metrics='{}'
  mkdir -p "$dir"
  for m in "${OT_EVALS_METRICS[@]}"; do
    body="{\"id\":\"$m-0\",\"text\":\"item\"}"
    printf '%s\n' "$body" >"$dir/$m.jsonl"
    metrics=$(jq --arg m "$m" --arg s "$(sha256sum "$dir/$m.jsonl" | awk '{print $1}')" \
      '. + {($m): {kind: "likelihood", task: "text", measure: "ppl", higher_is_better: false, n: 1, file: "\($m).jsonl", count: 1, sha256: $s}}' <<<"$metrics")
  done
  printf '{"source":"bundled"}\n' >"$dir/anchors.jsonl"
  mkdir -p "$dir/generation"
  local suites='{}'
  for m in "${OT_EVALS_GENERATION[@]}"; do
    printf '{"kind":"%s","id":"%s-0"}\n' "$m" "$m" >"$dir/generation/$m.jsonl"
    suites=$(jq --arg m "$m" --arg s "$(sha256sum "$dir/generation/$m.jsonl" | awk '{print $1}')" \
      '. + {($m): {kind: "generation", n: 1, file: "generation/\($m).jsonl", count: 1, sha256: $s}}' <<<"$suites")
  done
  jq -n --argjson metrics "$metrics" --argjson suites "$suites" \
    --arg s "$(sha256sum "$dir/anchors.jsonl" | awk '{print $1}')" \
    '{schema_version: 1, seed: 1, metrics: $metrics, anchors: {file: "anchors.jsonl", count: 1, sha256: $s},
      generation: {suites: $suites}}' \
    >"$dir/manifest.json"
}

@test "installs the release's pack and verifies it" {
  ot_evals_install "$SRC"
  [ "$OT_EVALS_CHANGED" = 1 ]
  cmp "$SRC/manifest.json" "$OT_DATA/evals/manifest.json"
  [ -f "$OT_DATA/evals/refusal_pref_ll.jsonl" ]
  [ -f "$OT_DATA/evals/anchors.jsonl" ]
  cmp "$SRC/generation/ifeval.jsonl" "$OT_DATA/evals/generation/ifeval.jsonl"
  cmp "$SRC/generation/hermes_fc.jsonl" "$OT_DATA/evals/generation/hermes_fc.jsonl"
  [ ! -e "$OT_DATA/evals.new" ]
  [ ! -e "$OT_DATA/evals.old" ]
}

@test "is a no-op when the installed pack is current, and repairs a damaged one" {
  ot_evals_install "$SRC"
  ot_evals_install "$SRC"
  [ "$OT_EVALS_CHANGED" = 0 ]
  printf 'tampered\n' >"$OT_DATA/evals/mmlu_pro.jsonl"
  ot_evals_install "$SRC"
  [ "$OT_EVALS_CHANGED" = 1 ]
  cmp "$SRC/mmlu_pro.jsonl" "$OT_DATA/evals/mmlu_pro.jsonl"
  rm "$OT_DATA/evals/hellaswag.jsonl"
  ot_evals_install "$SRC"
  [ -f "$OT_DATA/evals/hellaswag.jsonl" ]
}

@test "refuses a damaged or unbuilt pack from the release" {
  printf 'tampered\n' >"$SRC/wikitext_ppl.jsonl"
  run ot_evals_install "$SRC"
  [ "$status" -ne 0 ]
  [[ "$output" == *"does not match its manifest"* ]]
  [ ! -f "$OT_DATA/evals/manifest.json" ]

  write_pack "$SRC"
  jq 'del(.metrics.flores_ppl.sha256)' "$SRC/manifest.json" >"$BATS_TEST_TMPDIR/m" && mv "$BATS_TEST_TMPDIR/m" "$SRC/manifest.json"
  run ot_evals_install "$SRC"
  [ "$status" -ne 0 ]
  [[ "$output" == *"no built 'flores_ppl' metric"* ]]

  write_pack "$SRC"
  jq '.metrics.mbpp_ppl.file = "../escape.jsonl"' "$SRC/manifest.json" >"$BATS_TEST_TMPDIR/m" && mv "$BATS_TEST_TMPDIR/m" "$SRC/manifest.json"
  run ot_evals_install "$SRC"
  [ "$status" -ne 0 ]
  [[ "$output" == *"invalid entry '../escape.jsonl'"* ]]

  write_pack "$SRC"
  jq '.metrics.mbpp_ppl.file = "sub/mbpp_ppl.jsonl"' "$SRC/manifest.json" >"$BATS_TEST_TMPDIR/m" && mv "$BATS_TEST_TMPDIR/m" "$SRC/manifest.json"
  run ot_evals_install "$SRC"
  [ "$status" -ne 0 ]
  [[ "$output" == *"invalid entry 'sub/mbpp_ppl.jsonl'"* ]]
}

@test "requires the IFEval and Hermes FC generation suites" {
  jq 'del(.generation.suites.hermes_fc)' "$SRC/manifest.json" >"$BATS_TEST_TMPDIR/m" && mv "$BATS_TEST_TMPDIR/m" "$SRC/manifest.json"
  run ot_evals_install "$SRC"
  [ "$status" -ne 0 ]
  [[ "$output" == *"no built 'generation.hermes_fc' suite"* ]]

  write_pack "$SRC"
  printf 'tampered\n' >"$SRC/generation/ifeval.jsonl"
  run ot_evals_install "$SRC"
  [ "$status" -ne 0 ]
  [[ "$output" == *"does not match its manifest"* ]]

  write_pack "$SRC"
  jq '.generation.suites.ifeval.file = "generation/deeper/ifeval.jsonl"' "$SRC/manifest.json" >"$BATS_TEST_TMPDIR/m" &&
    mv "$BATS_TEST_TMPDIR/m" "$SRC/manifest.json"
  run ot_evals_install "$SRC"
  [ "$status" -ne 0 ]
  [[ "$output" == *"invalid entry 'generation/deeper/ifeval.jsonl'"* ]]
}

@test "a release without a pack warns instead of failing" {
  run ot_evals_install "$TEST_ROOT/nowhere"
  [ "$status" -eq 0 ]
  [[ "$output" == *"ships no Dream eval pack"* ]]
  [[ "$output" == *"insights-only"* ]]
}

@test "the evals step follows the release being installed and reruns the smoke test for a new pack" {
  OT_INSTALL_VERSION=1.2.3
  [ "$(ot_evals_source)" = "$SRC" ]
  ot_state_set doctor "done"
  ot_step_evals 2>/dev/null
  [ -z "$(ot_state_get doctor)" ]
  ot_state_set doctor "done"
  ot_step_evals 2>/dev/null
  [ "$(ot_state_get doctor)" = "done" ]
}

@test "dry-run only describes the install" {
  OT_DRY_RUN=1
  run ot_evals_install "$SRC"
  [ "$status" -eq 0 ]
  [[ "$output" == *"+ verify the Dream eval pack $SRC (sha256) and install it into $OT_DATA/evals"* ]]
  [ ! -f "$OT_DATA/evals/manifest.json" ]
}
