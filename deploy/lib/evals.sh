# shellcheck shell=bash
# shellcheck disable=SC2034 # globals here are read by the files that source this library
# opentruffle installer: the Dream likelihood eval pack (spec §2.3 evals/,
# §4.7.5, L12/L18).
#
# The release workflow builds the pack with scripts/build-evals-pack.py (15
# likelihood metrics, each a fixed-seed subset, the bundled anchors, and the
# IFEval and Hermes FC generation suites under generation/) and
# ships it inside the signed release tarball as evals/. The box never downloads
# eval data itself. This step copies the active release's pack into
# $OT_DATA/evals, which the trainer mounts read-only at /evals and refuses to
# train without (python/dream-trainer evals_likelihood.build_pack_tasks).
#
# $OT_DATA belongs to the service user: root verifies the pack in the
# (root-owned) release directory, then the copy and the swap run as the service
# user, never as root inside the user's directories.

# Set by ot_evals_install: 1 when the pack was (re)installed, 0 when it was up to date.
OT_EVALS_CHANGED=0

# The 15 likelihood metrics of §4.7.5 (EVAL_METRICS.likelihood in packages/shared/src/dream.ts).
OT_EVALS_METRICS=(fineweb_edu_ppl wikitext_ppl mmlu_pro arc_challenge hellaswag gsm8k_gold_ll math500_gold_ll
  mbpp_ppl humaneval_ppl hermes_fc_traj_ppl bfcl_traj_ppl multiturn_chat_ppl flores_ppl needle_16k_ll refusal_pref_ll)
# The 2 generation evals of §4.7.5 (EVAL_METRICS.generation), in generation/<name>.jsonl.
OT_EVALS_GENERATION=(ifeval hermes_fc)

ot_evals_dest() { printf '%s/evals' "$OT_DATA"; }

# The pack of the release being installed (else the active release).
ot_evals_source() {
  if [[ -n "${OT_INSTALL_VERSION:-}" && -d "$(ot_release_dir "$OT_INSTALL_VERSION")" ]]; then
    printf '%s/evals' "$(ot_release_dir "$OT_INSTALL_VERSION")"
  else
    printf '%s/current/evals' "$OT_OPT"
  fi
}

# "SHA256  FILE" lines (sha256sum -c format) for every file a built pack
# manifest lists: each metric, the anchors and the generation suites. Fails
# when the manifest is not a built pack (no sha256 or item count), lacks one of
# the 15 metrics or 2 generation suites, or names a file outside the pack (the
# only subdirectory allowed is generation/).
ot_evals_checklist() {
  local manifest=$1 m
  [[ -f "$manifest" && ! -L "$manifest" ]] || {
    ot_err "no eval pack manifest at $manifest"
    return 1
  }
  for m in "${OT_EVALS_METRICS[@]}"; do
    jq -e --arg m "$m" '.metrics[$m] | (.count // 0) > 0 and ((.sha256 // "") | test("^[0-9a-f]{64}$"))' \
      "$manifest" >/dev/null 2>&1 || {
      ot_err "the eval pack manifest $manifest has no built '$m' metric (item count and sha256)"
      return 1
    }
  done
  for m in "${OT_EVALS_GENERATION[@]}"; do
    jq -e --arg m "$m" '.generation.suites[$m] | (.count // 0) > 0 and ((.sha256 // "") | test("^[0-9a-f]{64}$"))' \
      "$manifest" >/dev/null 2>&1 || {
      ot_err "the eval pack manifest $manifest has no built 'generation.$m' suite (item count and sha256)"
      return 1
    }
  done
  jq -e '(.anchors.count // 0) > 0' "$manifest" >/dev/null || {
    ot_err "the eval pack manifest $manifest has no built anchors"
    return 1
  }
  jq -r '([.metrics[]] + [.anchors] + [(.generation.suites // {})[]])[] | "\(.sha256)  \(.file)"' \
    "$manifest" |
    while read -r sum file; do
      local base=${file#generation/}
      if [[ ! "$sum" =~ ^[0-9a-f]{64}$ || -z "$file" || "$file" == /* || "$file" == *..* || -z "$base" ||
        "$base" == */* ]]; then
        ot_err "the eval pack manifest $manifest lists an invalid entry '$file'"
        exit 1
      fi
      printf '%s  %s\n' "$sum" "$file"
    done
}

# Verify the pack in DIR (root-readable) against its manifest.
ot_evals_verify() {
  local dir=$1 list
  list=$(ot_evals_checklist "$dir/manifest.json") || return 1
  (cd "$dir" && sha256sum -c --quiet --strict - <<<"$list") >/dev/null 2>&1 || {
    ot_err "the eval pack in $dir does not match its manifest (sha256)"
    return 1
  }
}

# Whether the installed pack is SRC's pack, intact: same manifest, every file
# matching its sha256. Runs as the service user (it owns the installed copy).
ot_evals_current() {
  local src=$1 dest list
  dest=$(ot_evals_dest)
  list=$(ot_evals_checklist "$src/manifest.json" 2>/dev/null) || return 1
  [[ -d "$dest" && ! -L "$dest" ]] || return 1
  [[ "$(ot_user_read_small "$dest/manifest.json" 4194304 | ot__sha256_stdin)" == "$(ot_sha256 "$src/manifest.json")" ]] ||
    return 1
  # shellcheck disable=SC2016 # expanded by the inner shell
  ot_probe_as_user sh -c 'cd "$1" && sha256sum -c --quiet --strict - >/dev/null 2>&1' sh "$dest" <<<"$list"
}

ot__sha256_stdin() {
  if ot_have sha256sum; then
    sha256sum | awk '{print $1}'
  else
    shasum -a 256 | awk '{print $1}'
  fi
}

# Install the release's eval pack into $OT_DATA/evals (idempotent). Without a
# pack in the release (a development build) Dream stays insights-only and says
# why; that is a warning, not an install failure.
ot_evals_install() {
  local src=${1:-$(ot_evals_source)} dest
  dest=$(ot_evals_dest)
  OT_EVALS_CHANGED=0
  if ot_is_dry_run; then
    printf '+ verify the Dream eval pack %s (sha256) and install it into %s\n' "$src" "$dest"
    return 0
  fi
  if [[ ! -f "$src/manifest.json" ]]; then
    ot_warn "this release ships no Dream eval pack ($src); Dream runs insights-only until one is installed"
    return 0
  fi
  ot_evals_verify "$src" || ot_die "the Dream eval pack shipped with the release is damaged ($src)"
  if ot_evals_current "$src"; then
    ot_ok "Dream eval pack up to date ($dest)"
    return 0
  fi
  # Copy next to the destination, then swap: a pack is never half installed.
  # shellcheck disable=SC2016 # expanded by the inner shell
  ot_as_user sh -c '
    set -e
    src=$1 dest=$2
    umask 077
    rm -rf -- "$dest.new" "$dest.old"
    mkdir -- "$dest.new"
    cp -R -- "$src"/. "$dest.new"/
    if [ -e "$dest" ] || [ -L "$dest" ]; then mv -- "$dest" "$dest.old"; fi
    mv -- "$dest.new" "$dest"
    rm -rf -- "$dest.old"' sh "$src" "$dest" ||
    ot_die "cannot install the Dream eval pack into $dest"
  ot_evals_current "$src" || ot_die "the Dream eval pack in $dest does not verify after the copy"
  OT_EVALS_CHANGED=1
  ot_ok "Dream eval pack installed ($dest)"
}
