#!/usr/bin/env bash
# Build the Chromium Isolated Web App (.swbn) that enables the browser messenger
# to use the Direct Sockets API (`transport: "raw"`) with no forwarder/bridge.
#
# The Web App Manifest already carries
#   permissions_policy.direct-sockets = ["self"]
#   permissions_policy.cross-origin-isolated = ["self"]
# (ui/vite.browser.config.ts). Direct Sockets is only exposed to an installed
# IWA, so a regular GitHub Pages page cannot use `raw`; ship this signed bundle.
#
# Requirements (run on a machine with `go`):
#   go install github.com/WICG/webpackage/go/bundle/cmd/gen-bundle@latest
#   go install github.com/WICG/webpackage/go/bundle/cmd/sign-bundle@latest
# and an Ed25519 private key (PKCS#8 PEM) for IWA signing, e.g.:
#   openssl genpkey -algorithm ed25519 -out iwa-key.pem
#
# Usage:
#   bash scripts/build-iwa.sh [out-dir] [signing-key.pem]
# Without a key the unsigned bundle is written for inspection only.
set -euo pipefail

repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
out=${1:-"$repo/iwa"}
key=${2:-""}

cd "$repo"
npm ci --prefix ui
npm run build:browser --prefix ui

command -v go >/dev/null 2>&1 || { echo "go is required to bundle/sign an IWA" >&2; exit 1; }
GOPATH_BIN="$(go env GOPATH)/bin"
[ -x "$GOPATH_BIN/gen-bundle" ] || go install github.com/WICG/webpackage/go/bundle/cmd/gen-bundle@latest
[ -x "$GOPATH_BIN/sign-bundle" ] || go install github.com/WICG/webpackage/go/bundle/cmd/sign-bundle@latest

mkdir -p "$out"
"$GOPATH_BIN/gen-bundle" \
  -dir "$repo/ui/browser-dist" \
  -baseURL "isolated-app://gipny" \
  -primaryURL "isolated-app://gipny/browser.html" \
  -o "$out/gipny.wbn"

if [ -n "$key" ]; then
  "$GOPATH_BIN/sign-bundle" \
    -privateKey "$key" \
    -bundle "$out/gipny.wbn" \
    -o "$out/gipny.swbn"
  echo "Signed IWA: $out/gipny.swbn"
else
  echo "Unsigned bundle: $out/gipny.wbn (pass a signing key to produce gipny.swbn)"
fi
