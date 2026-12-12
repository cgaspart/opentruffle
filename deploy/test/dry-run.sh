#!/usr/bin/env bash
# Full `install.sh --dry-run` on a *stock* distro image (no extra packages),
# asserting the planned changes and that nothing on the system changed.
#   bash deploy/test/dry-run.sh ubuntu|fedora|arch  (run inside the container)

set -euo pipefail

distro=${1:?usage: dry-run.sh ubuntu|fedora|arch}
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
installer="$here/../install.sh"
out=$(mktemp)
failures=0

expect() {
  if grep -qF -- "$1" "$out"; then
    echo "  ok: $1"
  else
    echo "  MISSING: $1"
    failures=$((failures + 1))
  fi
}

reject() {
  if grep -qF -- "$1" "$out"; then
    echo "  UNEXPECTED: $1"
    failures=$((failures + 1))
  else
    echo "  ok (absent): $1"
  fi
}

run_dry() {
  echo "-- install.sh $*"
  if ! bash "$installer" "$@" >"$out" 2>&1; then
    cat "$out"
    echo "install.sh $* exited non-zero"
    exit 1
  fi
}

snapshot() {
  find /etc /opt /var/lib /usr/local /home -xdev \( -path /etc/hostname -o -path /etc/hosts -o -path /etc/resolv.conf \) \
    -prune -o -print 2>/dev/null | sort
}

before=$(snapshot)

run_dry --dry-run --yes
expect "==> [1/14] preflight"
expect "==> [14/14] finish"
expect "+ useradd --system --user-group --create-home --home-dir /home/opentruffle"
expect "+ loginctl enable-linger opentruffle"
expect "+ write /etc/opentruffle/opentruffle.toml (mode 0640, root:opentruffle)"
expect "  | profile = \"standard\""
expect "+ systemd-creds encrypt --with-key=auto --uid=opentruffle --name=vault - - >/etc/opentruffle/vault.cred"
expect "+ write /home/opentruffle/.config/containers/systemd/ot-llm-core.container"
expect "+ write /etc/systemd/system/opentruffle-airgap.service"
expect "+ write /etc/polkit-1/rules.d/50-opentruffle.rules"
expect "+ write /home/opentruffle/.config/systemd/user/opentruffle-engines.service"
expect "+ systemctl --user -M opentruffle@ enable opentruffle-core.service opentruffle-engines.service"
expect "+ write /var/lib/opentruffle/engines/chat-engine (mode 0644, opentruffle:opentruffle)"
expect "  | ot-llm-core"
expect "+ write /var/lib/opentruffle/engines/ot-llm-core.env (mode 0640, opentruffle:opentruffle)"
expect "  | OT_ENGINE_ARGS=\"--host 0.0.0.0 --port 7301 --alias core -m /models/core/Qwen4-35B-A3B/UD-Q6_K_XL/"
expect "+ write /var/lib/opentruffle/engines/ot-llm-embed.env (mode 0640, opentruffle:opentruffle)"
reject "ot-llm-core.disabled"
reject "ot-gufo.enabled"
expect "+ systemctl --user -M opentruffle@ enable --now podman.socket"
# The engines the profile does not use stop first; then its engines (new
# launch environment) start.
expect "+ systemctl --user -M opentruffle@ stop ot-gufo.service"
expect "+ systemctl --user -M opentruffle@ restart --no-block ot-llm-core.service"
expect "+ systemctl --user -M opentruffle@ restart --no-block ot-llm-embed.service"
# Every release image whatever the profile, and the optional reranker model.
expect "localhost/opentruffle/gufo:current"
expect "+ download mradermacher/mxbai-rerank-large-v2-GGUF/mxbai-rerank-large-v2.Q8_0.gguf@d9e60235acf5b1a316f903c7302186879a4246b2"
expect "+ write /var/lib/opentruffle/engines/profile (mode 0644, opentruffle:opentruffle)"
expect "+ tailscale set --operator=opentruffle"
expect "ot.js models pull --profile standard"
expect "ot.js models pull --profile standard --include-dream-base"
expect "+ verify the Dream eval pack /opt/opentruffle/current/evals (sha256) and install it into /var/lib/opentruffle/evals"
expect "ot.js dream doctor"
expect "amd_iommu=off ttm.pages_limit=29360128"
reject "amdgpu.gttsize="
case "$distro" in
  ubuntu)
    expect "apt-get install -y -q --no-install-recommends podman passt"
    expect "ffmpeg"
    expect "tailscale=1.106.4"
    expect "+ write /etc/default/grub.d/opentruffle.cfg"
    expect "+ update-grub"
    ;;
  fedora)
    expect "+ dnf install -y -q podman passt"
    expect "ffmpeg-free"
    expect "tailscale-1.106.4"
    expect "+ grubby --update-kernel=ALL --args=amd_iommu=off\\ ttm.pages_limit=29360128"
    ;;
  arch)
    expect "+ pacman -S --noconfirm --needed -- podman passt slirp4netns"
    expect "ffmpeg"
    expect "+ pacman -S --noconfirm --needed -- tailscale"
    expect "would configure boot loader with 'amd_iommu=off ttm.pages_limit=29360128'"
    ;;
esac

run_dry --dry-run --yes --keep-iommu --profile turbo --no-dream --no-lan
expect "iommu=pt ttm.pages_limit=29360128"
expect "  | profile = \"turbo\""
expect "  | enabled = false"
expect "localhost/opentruffle/gufo:current"
expect "  | ot-gufo"
expect "  | OT_GUFO_MODEL=\"qwen4-35b-a3b\""
reject "ot-llm-core.disabled"
expect "+ systemctl --user -M opentruffle@ stop ot-llm-core.service"
expect "+ systemctl --user -M opentruffle@ restart --no-block ot-gufo.service"
expect "+ systemctl disable --now opentruffle-lan-mdns.service"
reject "ot.js dream doctor"
reject "--role core_hf"
reject "--include-dream-base"
reject "openssl: issue"

after=$(snapshot)
if [[ "$before" != "$after" ]]; then
  echo "  FILESYSTEM CHANGED during --dry-run:"
  diff <(echo "$before") <(echo "$after") || true
  failures=$((failures + 1))
else
  echo "  ok: nothing on the filesystem changed"
fi

if ((failures > 0)); then
  echo "dry-run on $distro: $failures failure(s)"
  exit 1
fi
echo "dry-run on $distro: all checks passed"
