# shellcheck shell=bash
# shellcheck disable=SC2034 # globals here are read by the files that source this library
# opentruffle installer: shared helpers (logging, dry-run aware mutations,
# install state, env files, versions). Sourced by deploy/install.sh and the
# other deploy/lib/*.sh files; it never changes shell options itself.
#
# Every path is overridable through the environment so the bats suite can run
# the real code against a temporary root. Defaults mirror PATHS in
# packages/shared/src/config.ts (asserted by deploy/test/engine-flags.test.ts).

: "${OT_USER:=opentruffle}"
: "${OT_HOME:=/home/opentruffle}"
: "${OT_OPT:=/opt/opentruffle}"
: "${OT_ETC:=/etc/opentruffle}"
: "${OT_DATA:=/var/lib/opentruffle}"
: "${OT_CONFIG_FILE:=$OT_ETC/opentruffle.toml}"
: "${OT_VAULT_CRED:=$OT_ETC/vault.cred}"
: "${OT_VAPID_CRED:=$OT_ETC/vapid.cred}"
: "${OT_TLS_DIR:=$OT_ETC/tls}"
: "${OT_PUBKEY_FILE:=$OT_ETC/minisign.pub}"
: "${OT_STATE_FILE:=$OT_DATA/.install-state}"
# Root-owned system locations (overridable for tests).
: "${OT_SYSTEMD_SYSTEM_DIR:=/etc/systemd/system}"
: "${OT_POLKIT_DIR:=/etc/polkit-1/rules.d}"
: "${OT_AVAHI_SERVICES_DIR:=/etc/avahi/services}"
: "${OT_BIN_DIR:=/usr/local/bin}"
: "${OT_GRUB_DROPIN:=/etc/default/grub.d/opentruffle.cfg}"
# Prefix for files the preflight reads (/proc, /sys, /boot, /etc/os-release).
: "${OT_SYSROOT:=}"
: "${OT_DRY_RUN:=0}"
: "${OT_ASSUME_YES:=0}"
: "${OT_VERBOSE:=0}"

# Ports (§2.2) used by the installer itself.
OT_PORT_CORE=7300
OT_PORT_LAN=7443

# Exit code that means "reboot, then rerun install.sh".
OT_EXIT_REBOOT=10

# ---------------------------------------------------------------------------
# Logging
# ---------------------------------------------------------------------------

if [[ -t 2 && -z "${NO_COLOR:-}" ]]; then
  _OT_C_RED=$'\033[31m' _OT_C_YEL=$'\033[33m' _OT_C_GRN=$'\033[32m' _OT_C_BLD=$'\033[1m' _OT_C_RST=$'\033[0m'
else
  _OT_C_RED='' _OT_C_YEL='' _OT_C_GRN='' _OT_C_BLD='' _OT_C_RST=''
fi

ot_info() { printf '%s\n' "$*" >&2; }
ot_ok() { printf '%s✓%s %s\n' "$_OT_C_GRN" "$_OT_C_RST" "$*" >&2; }
ot_warn() { printf '%swarning:%s %s\n' "$_OT_C_YEL" "$_OT_C_RST" "$*" >&2; }
ot_err() { printf '%serror:%s %s\n' "$_OT_C_RED" "$_OT_C_RST" "$*" >&2; }
ot_debug() { [[ "$OT_VERBOSE" == 1 ]] && printf 'debug: %s\n' "$*" >&2; return 0; }
ot_heading() { printf '\n%s==> %s%s\n' "$_OT_C_BLD" "$*" "$_OT_C_RST" >&2; }
ot_die() {
  ot_err "$*"
  exit 1
}

ot_is_dry_run() { [[ "$OT_DRY_RUN" == 1 ]]; }

# Shell-quote arguments for display (one line).
ot_quote() {
  local out='' a
  for a in "$@"; do
    if [[ "$a" =~ ^[A-Za-z0-9_./:=@%+,-]+$ ]]; then
      out+="$a "
    else
      out+="$(printf '%q' "$a") "
    fi
  done
  printf '%s' "${out% }"
}

# ---------------------------------------------------------------------------
# Mutations (all of them go through these so --dry-run is complete)
# ---------------------------------------------------------------------------

# Run a command that changes the system. In dry-run mode, print it instead.
ot_run() {
  if ot_is_dry_run; then
    printf '+ %s\n' "$(ot_quote "$@")"
    return 0
  fi
  ot_debug "run: $(ot_quote "$@")"
  "$@"
}

# Uid of the service user, or a placeholder while it does not exist yet (dry-run).
ot_user_uid() {
  local uid
  if uid=$(id -u "$OT_USER" 2>/dev/null); then
    printf '%s' "$uid"
  else
    printf '%s' '<uid>'
  fi
}

# Run a command as the service user with its systemd user environment
# (rootless Podman needs XDG_RUNTIME_DIR; linger keeps /run/user/<uid> alive).
ot_as_user() {
  local uid
  uid=$(ot_user_uid)
  if [[ "$(id -un 2>/dev/null)" == "$OT_USER" ]]; then
    ot_run "$@"
    return
  fi
  ot_run runuser -u "$OT_USER" -- env \
    HOME="$OT_HOME" \
    XDG_RUNTIME_DIR="/run/user/$uid" \
    DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" \
    OT_CONFIG="$OT_CONFIG_FILE" \
    "$@"
}

# Read-only command as the service user; runs even in dry-run mode when the
# user exists (used for probes such as `podman image exists`).
ot_probe_as_user() {
  local uid
  id -u "$OT_USER" >/dev/null 2>&1 || return 1
  uid=$(id -u "$OT_USER")
  if [[ "$(id -un 2>/dev/null)" == "$OT_USER" ]]; then
    "$@"
    return
  fi
  (cd / && runuser -u "$OT_USER" -- env HOME="$OT_HOME" XDG_RUNTIME_DIR="/run/user/$uid" "$@")
}

# systemctl against the service user's manager (spec §6.1 step 11).
ot_user_systemctl() {
  ot_run systemctl --user -M "${OT_USER}@" "$@"
}

# Write stdin to PATH atomically with MODE and OWNER:GROUP. No-op (and returns
# 0) when content and metadata already match. Sets OT_WRITE_CHANGED=1|0.
# Options before PATH: --secret (never print content in dry-run).
OT_WRITE_CHANGED=0
ot_write_file() {
  local secret=0
  if [[ "${1:-}" == --secret ]]; then
    secret=1
    shift
  fi
  local path=$1 mode=${2:-0644} owner=${3:-root} group=${4:-${3:-root}}
  local content
  content=$(cat; printf x)
  content=${content%x}
  OT_WRITE_CHANGED=0
  if [[ -f "$path" ]] && ot__same_content "$path" "$content" && ot__same_meta "$path" "$mode" "$owner" "$group"; then
    ot_debug "unchanged: $path"
    return 0
  fi
  OT_WRITE_CHANGED=1
  if ot_is_dry_run; then
    printf '+ write %s (mode %s, %s:%s)\n' "$path" "$mode" "$owner" "$group"
    if [[ $secret == 1 ]]; then
      printf '  | <secret, %d bytes>\n' "${#content}"
    else
      printf '%s' "$content" | sed 's/^/  | /'
      [[ -z "$content" || "$content" == *$'\n' ]] || printf '\n'
    fi
    return 0
  fi
  local dir tmp
  dir=$(dirname "$path")
  [[ -d "$dir" ]] || mkdir -p "$dir"
  tmp=$(mktemp "$dir/.ot-write.XXXXXX")
  printf '%s' "$content" >"$tmp"
  chmod "$mode" "$tmp"
  if [[ "$(id -u)" == 0 ]]; then
    chown "$owner:$group" "$tmp"
  fi
  mv -f "$tmp" "$path"
}

ot__same_content() {
  local path=$1 content=$2 current
  [[ -r "$path" ]] || return 1
  current=$(cat "$path"; printf x)
  [[ "${current%x}" == "$content" ]]
}

ot__same_meta() {
  local path=$1 mode=$2 owner=$3 group=$4 actual
  actual=$(stat -c '%a %U %G' "$path" 2>/dev/null) || return 1
  local want_mode=$((8#$mode))
  local have_mode=$((8#${actual%% *}))
  [[ $want_mode == "$have_mode" ]] || return 1
  # Ownership only matters (and is only settable) when running as root.
  [[ "$(id -u)" != 0 ]] && return 0
  [[ "${actual#* }" == "$owner $group" ]]
}

# Install a file from SRC (same semantics as ot_write_file).
ot_install_file() {
  local src=$1 dst=$2
  shift 2
  [[ -f "$src" ]] || ot_die "missing source file: $src"
  ot_write_file "$dst" "$@" <"$src"
}

# Create a directory with mode and ownership (idempotent).
ot_mkdir() {
  local path=$1 mode=${2:-0755} owner=${3:-root} group=${4:-${3:-root}}
  if [[ -d "$path" ]] && ot__same_meta "$path" "$mode" "$owner" "$group"; then
    return 0
  fi
  if [[ "$(id -u)" == 0 ]] || ot_is_dry_run; then
    ot_run install -d -m "$mode" -o "$owner" -g "$group" "$path"
  else
    ot_run install -d -m "$mode" "$path"
  fi
}

# Atomically point symlink LINK at TARGET.
ot_symlink_swap() {
  local target=$1 link=$2
  if [[ -L "$link" && "$(readlink "$link")" == "$target" ]]; then
    return 0
  fi
  ot_run ln -sfn "$target" "$link.new"
  ot_run mv -T "$link.new" "$link"
}

# ---------------------------------------------------------------------------
# Install state (§6.1: resumable through /var/lib/opentruffle/.install-state)
# Format: one "step=status" line per step.
# ---------------------------------------------------------------------------

ot_state_get() {
  local step=$1
  [[ -r "$OT_STATE_FILE" ]] || return 0
  sed -n "s/^${step}=//p" "$OT_STATE_FILE" | tail -n 1
}

ot_state_set() {
  local step=$1 status=$2
  if ot_is_dry_run; then
    printf '+ state %s=%s\n' "$step" "$status"
    return 0
  fi
  local dir tmp
  dir=$(dirname "$OT_STATE_FILE")
  [[ -d "$dir" ]] || mkdir -p "$dir"
  tmp=$(mktemp "$dir/.install-state.XXXXXX")
  if [[ -f "$OT_STATE_FILE" ]]; then
    grep -v "^${step}=" "$OT_STATE_FILE" >"$tmp" || true
  fi
  printf '%s=%s\n' "$step" "$status" >>"$tmp"
  chmod 0600 "$tmp"
  mv -f "$tmp" "$OT_STATE_FILE"
}

ot_state_clear() {
  local step=$1
  [[ -f "$OT_STATE_FILE" ]] || return 0
  if ot_is_dry_run; then
    printf '+ state %s=<cleared>\n' "$step"
    return 0
  fi
  local tmp
  tmp=$(mktemp "$(dirname "$OT_STATE_FILE")/.install-state.XXXXXX")
  grep -v "^${step}=" "$OT_STATE_FILE" >"$tmp" || true
  chmod 0600 "$tmp"
  mv -f "$tmp" "$OT_STATE_FILE"
}

# ---------------------------------------------------------------------------
# KEY=value env files (systemd EnvironmentFile syntax, unquoted values)
# ---------------------------------------------------------------------------

# Print the value of KEY (last assignment wins, like systemd).
ot_env_get() {
  local file=$1 key=$2
  [[ -r "$file" ]] || return 1
  local line value='' found=1
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ "$line" =~ ^[[:space:]]*# ]] && continue
    if [[ "$line" =~ ^[[:space:]]*${key}=(.*)$ ]]; then
      value=${BASH_REMATCH[1]}
      found=0
    fi
  done <"$file"
  [[ $found == 0 ]] || return 1
  # Strip one level of matching quotes, as systemd does.
  if [[ "$value" =~ ^\"(.*)\"$ || "$value" =~ ^\'(.*)\'$ ]]; then
    value=${BASH_REMATCH[1]}
  fi
  printf '%s' "$value"
}

# Render FILE's content with KEY set to VALUE (replacing every assignment, or
# appending). Prints the new content; ot_env_set writes it.
ot_env_render_set() {
  local file=$1 key=$2 value=$3
  [[ "$value" != *$'\n'* ]] || ot_die "env value for $key contains a newline"
  local line replaced=0
  if [[ -r "$file" ]]; then
    while IFS= read -r line || [[ -n "$line" ]]; do
      if [[ "$line" =~ ^[[:space:]]*${key}= ]]; then
        if [[ $replaced == 0 ]]; then
          printf '%s=%s\n' "$key" "$value"
          replaced=1
        fi
      else
        printf '%s\n' "$line"
      fi
    done <"$file"
  fi
  [[ $replaced == 1 ]] || printf '%s=%s\n' "$key" "$value"
}

ot_env_set() {
  local file=$1 key=$2 value=$3 mode=${4:-0644} owner=${5:-root} group=${6:-${5:-root}}
  ot_env_render_set "$file" "$key" "$value" | ot_write_file "$file" "$mode" "$owner" "$group"
}

# Source a KEY=value file into the current shell without evaluating anything.
ot_env_load() {
  local file=$1 line key value
  [[ -r "$file" ]] || ot_die "cannot read $file"
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ -z "$line" || "$line" =~ ^[[:space:]]*# ]] && continue
    [[ "$line" =~ ^([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]] || ot_die "invalid line in $file: $line"
    key=${BASH_REMATCH[1]}
    value=${BASH_REMATCH[2]}
    printf -v "$key" '%s' "$value"
    # shellcheck disable=SC2163 # exporting the variable named by $key is intended
    export "$key"
  done <"$file"
}

# ---------------------------------------------------------------------------
# Versions
# ---------------------------------------------------------------------------

# True when version A >= version B (dotted numeric, GNU sort -V semantics).
ot_version_ge() {
  local a=$1 b=$2
  [[ "$a" == "$b" ]] && return 0
  [[ "$(printf '%s\n%s\n' "$a" "$b" | sort -V | head -n 1)" == "$b" ]]
}

# Release versions are semver without a leading v (validated before use as paths).
ot_valid_release_version() {
  [[ "$1" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]]
}

# ---------------------------------------------------------------------------
# Prompts
# ---------------------------------------------------------------------------

# ot_confirm "question" [default y|n]. --yes answers yes; no TTY answers the default.
ot_confirm() {
  local question=$1 default=${2:-n} reply
  [[ "$OT_ASSUME_YES" == 1 ]] && return 0
  if [[ ! -t 0 ]]; then
    [[ "$default" == y ]]
    return
  fi
  local hint='[y/N]'
  [[ "$default" == y ]] && hint='[Y/n]'
  read -r -p "$question $hint " reply || reply=''
  reply=${reply:-$default}
  [[ "$reply" =~ ^[Yy] ]]
}

# ---------------------------------------------------------------------------
# OS detection (§6.1: Ubuntu 26.04 first, Fedora 44 second)
# ---------------------------------------------------------------------------

OT_OS_ID='' OT_OS_VERSION_ID='' OT_OS_CODENAME='' OT_OS_PRETTY='' OT_PKG=''

# Parse an os-release file into OT_OS_* without sourcing it.
ot_parse_os_release() {
  local file=${1:-$OT_SYSROOT/etc/os-release}
  [[ -r "$file" ]] || file=$OT_SYSROOT/usr/lib/os-release
  [[ -r "$file" ]] || return 1
  local line key value
  OT_OS_ID='' OT_OS_VERSION_ID='' OT_OS_CODENAME='' OT_OS_PRETTY=''
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ "$line" =~ ^([A-Z_]+)=(.*)$ ]] || continue
    key=${BASH_REMATCH[1]}
    value=${BASH_REMATCH[2]}
    value=${value#\"}
    value=${value%\"}
    value=${value#\'}
    value=${value%\'}
    case "$key" in
      ID) OT_OS_ID=$value ;;
      VERSION_ID) OT_OS_VERSION_ID=$value ;;
      VERSION_CODENAME) OT_OS_CODENAME=$value ;;
      UBUNTU_CODENAME) [[ -n "$OT_OS_CODENAME" ]] || OT_OS_CODENAME=$value ;;
      PRETTY_NAME) OT_OS_PRETTY=$value ;;
    esac
  done <"$file"
  case "$OT_OS_ID" in
    ubuntu | debian) OT_PKG=apt ;;
    fedora) OT_PKG=dnf ;;
    *) OT_PKG='' ;;
  esac
  [[ -n "$OT_OS_ID" ]]
}

# ---------------------------------------------------------------------------
# Misc
# ---------------------------------------------------------------------------

ot_have() { command -v "$1" >/dev/null 2>&1; }

ot_require_root() {
  ot_is_dry_run && return 0
  [[ "$(id -u)" == 0 ]] || ot_die "this command must run as root (try again with sudo)"
}

# Nearest existing ancestor of PATH (for df on directories not created yet).
ot_existing_ancestor() {
  local p=$1
  while [[ ! -e "$p" && "$p" != / ]]; do
    p=$(dirname "$p")
  done
  printf '%s' "$p"
}

ot_now() { date +%s; }
ot_timestamp() { date -u +%Y%m%dT%H%M%SZ; }
