#!/usr/bin/env bash
set -euo pipefail

if [[ "${EUID}" -ne 0 ]]; then
  echo "Run this installer with sudo." >&2
  exit 1
fi
if [[ "$#" -ne 2 ]]; then
  echo "Usage: sudo install-linux.sh /path/to/patchnest-agent /path/to/config.json" >&2
  exit 1
fi

script_dir="$(cd "$(dirname "$0")" && pwd)"
binary="$1"
config="$2"
if [[ ! -f "$binary" || ! -f "$config" ]]; then
  echo "The binary and config file must already exist." >&2
  exit 1
fi
if ! command -v systemctl >/dev/null || ! command -v runuser >/dev/null; then
  echo "This installer requires systemd and runuser." >&2
  exit 1
fi

if ! id -u patchnest-agent >/dev/null 2>&1; then
  useradd --system --home-dir /var/lib/patchnest-agent --no-create-home \
    --shell /usr/sbin/nologin patchnest-agent
fi
install -d -o root -g patchnest-agent -m 0750 /etc/patchnest-agent
install -d -o patchnest-agent -g patchnest-agent -m 0700 /var/lib/patchnest-agent
install -o root -g root -m 0755 "$binary" /usr/local/bin/patchnest-agent
install -o root -g patchnest-agent -m 0640 "$config" /etc/patchnest-agent/config.json
install -o root -g root -m 0644 "$script_dir/patchnest-agent.service" \
  /etc/systemd/system/patchnest-agent.service

if [[ ! -f /var/lib/patchnest-agent/state.json ]]; then
  if [[ -z "${PATCHNEST_BOOTSTRAP_KEY:-}" ]]; then
    read -r -s -p "Patchnest bootstrap key: " PATCHNEST_BOOTSTRAP_KEY
    echo
    export PATCHNEST_BOOTSTRAP_KEY
  fi
  if [[ -z "$PATCHNEST_BOOTSTRAP_KEY" ]]; then
    echo "A bootstrap key is required for first registration." >&2
    exit 1
  fi
  runuser -u patchnest-agent -- env PATCHNEST_STATE_FILE=/var/lib/patchnest-agent/state.json /usr/local/bin/patchnest-agent \
    -config /etc/patchnest-agent/config.json -once
  unset PATCHNEST_BOOTSTRAP_KEY
fi

systemctl daemon-reload
systemctl enable --now patchnest-agent.service
echo "Patchnest agent installed. View logs with: journalctl -u patchnest-agent -f"
