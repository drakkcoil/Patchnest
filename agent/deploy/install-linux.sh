#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo "Usage: sudo ./install-linux.sh [--reconfigure] [agent-binary] [config.json]" >&2
}

if (( EUID != 0 )); then echo "Run this installer with sudo." >&2; exit 1; fi
if ! command -v systemctl >/dev/null || ! command -v runuser >/dev/null; then
  echo "This installer requires systemd and runuser." >&2
  exit 1
fi

reconfigure=false
arguments=()
for argument in "$@"; do
  case "$argument" in
    --reconfigure) reconfigure=true ;;
    --help|-h) usage; exit 0 ;;
    -*) usage; exit 2 ;;
    *) arguments+=("$argument") ;;
  esac
done
if (( ${#arguments[@]} > 2 )); then usage; exit 2; fi

work_dir="$(mktemp -d)"
candidate_config=""
candidate_binary=""
candidate_state=""
candidate_ca=""
cleanup() {
  rm -rf "$work_dir"
  if [[ -n "$candidate_config" ]]; then rm -f "$candidate_config"; fi
  if [[ -n "$candidate_binary" ]]; then rm -f "$candidate_binary"; fi
  if [[ -n "$candidate_state" ]]; then rm -f "$candidate_state"; fi
  if [[ -n "$candidate_ca" ]]; then rm -f "$candidate_ca"; fi
}
trap cleanup EXIT
binary="${arguments[0]:-}"
supplied_config="${arguments[1]:-}"
license_source=""
if [[ -n "$binary" && ! -f "$binary" ]]; then echo "Agent binary does not exist: $binary" >&2; exit 1; fi
if [[ -n "$supplied_config" && ! -f "$supplied_config" ]]; then echo "Configuration does not exist: $supplied_config" >&2; exit 1; fi

if [[ -z "$binary" ]]; then
  if ! command -v curl >/dev/null || ! command -v sha256sum >/dev/null; then
    echo "Automatic download requires curl and sha256sum. Supply a local binary for offline installation." >&2
    exit 1
  fi
  case "$(uname -m)" in
    x86_64) architecture=amd64 ;;
    aarch64|arm64) architecture=arm64 ;;
    *) echo "Unsupported architecture. Supply a compatible local agent binary." >&2; exit 1 ;;
  esac
  asset="patchnest-agent-linux-${architecture}"
  release_base="https://github.com/drakkcoil/Patchnest/releases/latest/download"
  binary="$work_dir/$asset"
  echo "Downloading the latest official Patchnest agent release..."
  curl --fail --location --silent --show-error --proto '=https' --proto-redir '=https' \
    "$release_base/SHA256SUMS" --output "$work_dir/SHA256SUMS"
  curl --fail --location --silent --show-error --proto '=https' --proto-redir '=https' \
    "$release_base/$asset" --output "$binary"
  checksum="$(awk -v asset="$asset" 'NF == 2 && $2 == asset { print $1 }' "$work_dir/SHA256SUMS")"
  if [[ ! "$checksum" =~ ^[[:xdigit:]]{64}$ ]]; then
    echo "Release checksum is missing, duplicated, or invalid for $asset." >&2
    exit 1
  fi
  printf '%s  %s\n' "$checksum" "$binary" | sha256sum --check --status - || {
    echo "Release binary did not match SHA256SUMS." >&2
    exit 1
  }
  license_source="$work_dir/LICENSE"
  license_checksum="$(awk 'NF == 2 && $2 == "LICENSE" { print $1 }' "$work_dir/SHA256SUMS")"
  if [[ ! "$license_checksum" =~ ^[[:xdigit:]]{64}$ ]]; then
    echo "Release checksum is missing, duplicated, or invalid for LICENSE." >&2
    exit 1
  fi
  curl --fail --location --silent --show-error --proto '=https' --proto-redir '=https' \
    "$release_base/LICENSE" --output "$license_source"
  printf '%s  %s\n' "$license_checksum" "$license_source" | sha256sum --check --status - || {
    echo "Release LICENSE did not match SHA256SUMS." >&2
    exit 1
  }
  chmod 0750 "$binary"
fi

# Offline installs can use a LICENSE beside the script or the repository root.
# Do not require a download when a local binary was supplied.
if [[ -z "$license_source" ]]; then
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  for candidate in "$script_dir/LICENSE" "$script_dir/../../LICENSE"; do
    if [[ -f "$candidate" ]] && head -n 2 "$candidate" | grep -q 'GNU AFFERO GENERAL PUBLIC LICENSE'; then
      license_source="$candidate"
      break
    fi
  done
fi

# Offline binaries may arrive without execute permission (for example after a
# browser download). Use a private executable copy for setup and validation.
install -m 0750 "$binary" "$work_dir/patchnest-agent-setup"
binary="$work_dir/patchnest-agent-setup"

agent_user=patchnest-agent
config_dir=/etc/patchnest-agent
config_path=$config_dir/config.json
state_dir=/var/lib/patchnest-agent
state_path=$state_dir/state.json
bin_dir=$state_dir/bin
target=$bin_dir/patchnest-agent

if ! id -u "$agent_user" >/dev/null 2>&1; then
  useradd --system --home-dir "$state_dir" --no-create-home --shell /usr/sbin/nologin "$agent_user"
fi
install -d -o root -g "$agent_user" -m 0750 "$config_dir"
install -d -o "$agent_user" -g "$agent_user" -m 0700 "$state_dir"
install -d -o "$agent_user" -g "$agent_user" -m 0700 "$bin_dir"

if [[ -n "$supplied_config" ]]; then
  cp "$supplied_config" "$work_dir/config.json"
  config_origin="$supplied_config"
  reconfigure_config=true
elif [[ -f "$config_path" ]]; then
  cp "$config_path" "$work_dir/config.json"
  config_origin="$config_path"
  reconfigure_config=$reconfigure
  if [[ "$reconfigure_config" == false && -t 0 ]]; then
    read -r -p "Keep the current agent settings? [Y/n] " answer
    case "${answer,,}" in n|no) reconfigure_config=true ;; esac
  fi
else
  config_origin=""
  reconfigure_config=true
fi

# A supplied config may use a CA path relative to its original directory.
if [[ -n "$config_origin" ]] && grep -q '"ca_cert_file"' "$work_dir/config.json"; then
  original_ca="$("$binary" -config "$config_origin" -show-ca-cert-file)"
  if [[ -n "$original_ca" ]]; then
    "$binary" -config "$work_dir/config.json" -set-ca-cert-file "$original_ca"
  fi
fi

if [[ "$reconfigure_config" == true ]]; then
  if [[ -n "$supplied_config" && "$reconfigure" == false ]]; then
    :
  else
    if [[ ! -t 0 ]]; then
      echo "Interactive setup requires a terminal, or supply an existing config.json." >&2
      exit 1
    fi
    "$binary" -configure -config "$work_dir/config.json"
  fi
fi
if [[ ! -f "$work_dir/config.json" ]]; then echo "Agent configuration is missing." >&2; exit 1; fi
ca_source="$("$binary" -config "$work_dir/config.json" -show-ca-cert-file)"
if [[ -n "$ca_source" ]]; then
  candidate_ca="$(mktemp "$config_dir/.patchnest-ca.XXXXXX")"
  install -o root -g "$agent_user" -m 0640 "$ca_source" "$candidate_ca"
  "$binary" -config "$work_dir/config.json" -set-ca-cert-file "$candidate_ca"
fi
candidate_config="$(mktemp "$config_dir/.patchnest-config.XXXXXX")"
install -o root -g "$agent_user" -m 0640 "$work_dir/config.json" "$candidate_config"
"$binary" -config "$candidate_config" -check-config
new_server="$("$binary" -config "$candidate_config" -show-server-url)"
old_server=""
if [[ -f "$config_path" ]]; then
  old_server="$("$binary" -config "$config_path" -show-server-url)"
fi
candidate_binary="$(mktemp "$bin_dir/.patchnest-install.XXXXXX")"
install -o "$agent_user" -g "$agent_user" -m 0750 "$binary" "$candidate_binary"

# Enroll with a candidate state file before touching a running installation.
# A server URL change needs a new token; other settings retain the old token.
if [[ ! -f "$state_path" || "$new_server" != "$old_server" ]]; then
  if [[ -z "${PATCHNEST_BOOTSTRAP_KEY:-}" ]]; then
    if [[ ! -t 0 ]]; then
      echo "First enrollment or a server change needs a site enrollment key in PATCHNEST_BOOTSTRAP_KEY or an interactive terminal." >&2
      exit 1
    fi
    read -r -s -p "Site enrollment key (from Patchnest Sites): " PATCHNEST_BOOTSTRAP_KEY
    echo
    export PATCHNEST_BOOTSTRAP_KEY
  fi
  if [[ -z "$PATCHNEST_BOOTSTRAP_KEY" ]]; then echo "A site enrollment key is required for enrollment." >&2; exit 1; fi
  candidate_state="$(mktemp "$state_dir/.patchnest-state.XXXXXX")"
  rm -f "$candidate_state"
  runuser -u "$agent_user" -- env \
    PATCHNEST_STATE_FILE="$candidate_state" PATCHNEST_INSTALL_TYPE=systemd \
    "$candidate_binary" -config "$candidate_config" -register-only
  unset PATCHNEST_BOOTSTRAP_KEY
fi

if [[ -n "$candidate_ca" ]]; then
  "$binary" -config "$candidate_config" -set-ca-cert-file "$config_dir/server-ca.pem"
  chown root:"$agent_user" "$candidate_config"
  chmod 0640 "$candidate_config"
fi
if systemctl is-active --quiet patchnest-agent.service; then systemctl stop patchnest-agent.service; fi
if [[ -n "$candidate_ca" ]]; then
  mv -f "$candidate_ca" "$config_dir/server-ca.pem"
  candidate_ca=""
fi
mv -f "$candidate_binary" "$target"
candidate_binary=""
mv -f "$candidate_config" "$config_path"
candidate_config=""
if [[ -n "$candidate_state" ]]; then
  mv -f "$candidate_state" "$state_path"
  candidate_state=""
fi

cat > /etc/systemd/system/patchnest-agent.service <<'SERVICE'
[Unit]
Description=Patchnest local network inventory agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=patchnest-agent
Group=patchnest-agent
Environment=PATCHNEST_STATE_FILE=/var/lib/patchnest-agent/state.json
Environment=PATCHNEST_INSTALL_TYPE=systemd
ExecStart=/var/lib/patchnest-agent/bin/patchnest-agent -config /etc/patchnest-agent/config.json
Restart=always
RestartSec=5s
StateDirectory=patchnest-agent
StateDirectoryMode=0700
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/patchnest-agent
CapabilityBoundingSet=
AmbientCapabilities=

[Install]
WantedBy=multi-user.target
SERVICE
chown root:root /etc/systemd/system/patchnest-agent.service
chmod 0644 /etc/systemd/system/patchnest-agent.service

systemctl daemon-reload
if [[ -n "$license_source" ]]; then
  install -d -o root -g root -m 0755 /usr/share/doc/patchnest-agent
  install -o root -g root -m 0644 "$license_source" /usr/share/doc/patchnest-agent/LICENSE
else
  echo "No local LICENSE was supplied; see https://github.com/drakkcoil/Patchnest/blob/main/LICENSE for the GNU AGPLv3 text." >&2
fi
systemctl enable --now patchnest-agent.service
echo "Patchnest agent installed. View logs with: journalctl -u patchnest-agent -f"
