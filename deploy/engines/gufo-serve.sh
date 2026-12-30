#!/bin/sh
# opentruffle: start Gufo from the engine launch environment (spec §2.4).
#
# Installed in the gufo image as /opt/gufo/bin/ot-gufo-serve (its entrypoint);
# deploy/quadlets/ot-gufo.container passes every OT_GUFO_* variable in:
#
#   OT_GUFO_MODEL        model id clients ask for (qwen4-35b-a3b, qwen3.8-flash-next)
#   OT_GUFO_MODEL_PATH   container path of the first weight shard (Gufo finds the rest)
#   OT_GUFO_MMPROJ       container path of the vision projector (optional)
#   OT_GUFO_DRAFT_PATH   DFlash2 drafter (turbo and max profiles, optional)
#   OT_GUFO_CONTEXT      per-session context length (`--context`, optional; default 131072)
#   OT_GUFO_HOST, OT_GUFO_PORT, OT_GUFO_SLOTS
#   OT_GUFO_LORA_ARGS    Dream LoRA flags from the supervisor (POSIX-shell quoted list)
#   OT_GUFO_ARGS         static flags from the packaged deploy/engines/gufo.env
#   OT_GUFO_EXTRA_ARGS   extra flags from the supervisor (POSIX-shell quoted list)
#
# The first ones come from the launch environment core's inference supervisor
# (packages/inference/src/gufo.ts gufoEnv) or the installer
# (deploy/lib/engines.sh) writes. Gufo's flag names live here: the image build
# runs `ot-gufo-serve --flags` and fails if `gufo serve --help` lacks any of
# them, which keeps them checked against Gufo's docs/cli.md at the pinned
# release (OT_GUFO_VERSION in deploy/engines/versions.env).
#
#   ot-gufo-serve          exec gufo serve with the flags above
#   ot-gufo-serve --flags  print every flag this wrapper can pass (build check)

set -eu

if [ "${1:-}" = --flags ]; then
  printf '%s\n' --host --port --model --served-model-name --sessions --context --mmproj --dflash-model --lora --lora-init-without-apply
  set -f
  # shellcheck disable=SC2086 # OT_GUFO_ARGS is a plain word list
  printf '%s\n' ${OT_GUFO_ARGS:-} | grep -- '^--' || true
  exit 0
fi
if [ "$#" -gt 0 ]; then
  echo "ot-gufo-serve: unexpected arguments: $*" >&2
  echo "usage: ot-gufo-serve [--flags]   (configuration comes from OT_GUFO_* variables)" >&2
  exit 2
fi

: "${OT_GUFO_MODEL:?OT_GUFO_MODEL is not set (engine launch environment missing?)}"
: "${OT_GUFO_MODEL_PATH:?OT_GUFO_MODEL_PATH is not set (engine launch environment missing?)}"

set -- serve \
  --host "${OT_GUFO_HOST:-0.0.0.0}" \
  --port "${OT_GUFO_PORT:-7303}" \
  llm \
  --model "$OT_GUFO_MODEL_PATH" \
  --served-model-name "$OT_GUFO_MODEL" \
  --sessions "${OT_GUFO_SLOTS:-4}"
if [ -n "${OT_GUFO_CONTEXT:-}" ]; then
  set -- "$@" --context "$OT_GUFO_CONTEXT"
fi
if [ -n "${OT_GUFO_MMPROJ:-}" ]; then
  set -- "$@" --mmproj "$OT_GUFO_MMPROJ"
fi
if [ -n "${OT_GUFO_DRAFT_PATH:-}" ]; then
  set -- "$@" --dflash-model "$OT_GUFO_DRAFT_PATH"
fi
# Static flags: plain words (no quoting, no globbing).
set -f
# shellcheck disable=SC2086 # split on purpose
set -- "$@" ${OT_GUFO_ARGS:-}
set +f
# Dream LoRA flags and supervisor extras are shellJoin output: let the shell undo the quoting.
if [ -n "${OT_GUFO_LORA_ARGS:-}" ]; then
  eval "set -- \"\$@\" $OT_GUFO_LORA_ARGS"
fi
if [ -n "${OT_GUFO_EXTRA_ARGS:-}" ]; then
  eval "set -- \"\$@\" $OT_GUFO_EXTRA_ARGS"
fi

exec gufo "$@"
