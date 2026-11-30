#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"
mkdir -p dist
version="${PATCHNEST_AGENT_VERSION:-0.5.13}"

for target in linux/amd64 linux/arm64 windows/amd64 windows/arm64; do
  os="${target%/*}"
  arch="${target#*/}"
  output="dist/patchnest-agent-${os}-${arch}"
  if [[ "$os" == windows ]]; then
    output="${output}.exe"
  fi
  echo "Building ${target}"
  CGO_ENABLED=0 GOOS="$os" GOARCH="$arch" go build \
    -trimpath -ldflags="-s -w -X main.version=${version}" \
    -o "$output" .
done

cp THIRD_PARTY_NOTICES.txt dist/THIRD_PARTY_NOTICES.txt
cp ../LICENSE dist/LICENSE
