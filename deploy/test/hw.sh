#!/usr/bin/env bash
# Hardware tier (spec §7.1, `pnpm test:hw`): run on an installed Strix Halo box
# whose engines are up. It checks the real stack, not a mock:
#
#   1. The engine contract suite (packages/inference/test/contract.ts) against
#      the running chat engine and embeddings: the same assertions mock-llm
#      passes in CI, so the mock cannot drift from llama-server or Gufo.
#   2. `ot doctor`: engine health, the prefill/decode baseline, the KV +
#      compute memory against the §2.6 budget and the tool-call canary. Its
#      reports go to a scratch directory, not to the installer's
#      engines/benchmark.json.
#   3. With OT_HW_DREAM=1: `ot dream doctor`, the Dream smoke test (load, LoRA
#      targets, 5 training steps, GGUF conversion, the adapter served once by
#      llama-server). It stops and restarts the engines, and a failure switches
#      Dream to insights-only mode, as it does at install.
#
# Environment:
#   OT_ENGINE          gufo for the turbo/max profiles (default: llama.cpp)
#   OT_ENGINE_URL      chat engine (default http://127.0.0.1:7301, or :7303 for gufo)
#   OT_EMBED_URL       embeddings (default http://127.0.0.1:7302)
#   OT_ENGINE_SLOTS    1 (default) to also test slot save/restore
#   OT_CLI             the `ot` command (default /usr/local/bin/ot, else the repo build)
#   OT_SERVICE_USER    user that runs `ot doctor` (default opentruffle)
#   OT_HW_DREAM        1 to run the Dream smoke test

set -euo pipefail

repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
svc=${OT_SERVICE_USER:-opentruffle}
export OT_ENGINE=${OT_ENGINE:-llamacpp}
if [[ "$OT_ENGINE" == gufo ]]; then
  export OT_ENGINE_URL=${OT_ENGINE_URL:-http://127.0.0.1:7303}
else
  export OT_ENGINE_URL=${OT_ENGINE_URL:-http://127.0.0.1:7301}
fi
export OT_EMBED_URL=${OT_EMBED_URL:-http://127.0.0.1:7302}
export OT_ENGINE_SLOTS=${OT_ENGINE_SLOTS:-1}

die() {
  echo "test:hw: $*" >&2
  exit 2
}

# The engines must already run: this tier measures them, it does not start them.
for url in "$OT_ENGINE_URL" "$OT_EMBED_URL"; do
  curl -fsS -o /dev/null --max-time 10 "$url/health" ||
    die "no healthy engine at $url (start the engines, or set OT_ENGINE_URL / OT_EMBED_URL)"
done

ot=()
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
out=$(as_service mktemp -d -t ot-hw.XXXXXX)
as_service "${ot[@]}" doctor --out-dir "$out"
echo "reports: $out/doctor.json, $out/benchmark.json"

if [[ "${OT_HW_DREAM:-0}" == 1 ]]; then
  echo "== ot dream doctor (Dream smoke test; restarts the engines)"
  as_service "${ot[@]}" dream doctor
else
  echo "== Dream smoke test skipped (set OT_HW_DREAM=1; it restarts the engines)"
fi
echo "test:hw: passed"
