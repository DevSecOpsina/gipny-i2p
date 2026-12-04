#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 1 ]]; then
  echo 'Usage: scripts/stage-tor-assets.sh <tor-pkg-dir>' >&2
  exit 2
fi
src=$(cd -- "$1" && pwd)
root=$(cd -- "$(dirname -- "$0")/.." && pwd)
dest="$root/ui/public/tor"
temp=$(mktemp -d "$root/ui/.stage-tor.XXXXXXXX")
trap 'rm -rf -- "$temp"' EXIT
stage="$temp/tor"
mkdir -p "$stage/licenses"
# Pin the local i2phone build and its licence index as one set.
cat > "$temp/checksums" <<'SHA256'
9caf82badc476999605980e4d7b92042bb5ce96e9ac42e8c4af8a6c2dd7156a4  tor_js.js
95e55a3c01d0a80dcbcfb3314a730efacffadd33c04fc48a0352f4be91fd247d  tor_js_bg.wasm
7b4804f48ca69d9246a7e0798cbcab1ca2c47ae2a24f550132759a13fff494a5  sock.wasm
11f75cf61fcd148bc0787311cac73be3fea5d7462f7af24d4b1a9b85d0ee9f73  snow-client.js
0c949f4996f9a89698e4b5c586de32249c3b69b7baadb64d220073cc04acba14  wasm_exec.js
fb29f4eb11be31e98277dbdd0e0c95bbbbc896c47a3cab87afb5c307252de9a4  licenses/NOTICE
1b8747934b5b71c36d152566cf35f3ce32ecde80e55893b6b1a75825498efc42  licenses/DEPENDENCIES
911f8f5782931320f5b8d1160a76365b83aea6447ee6c04fa6d5591467db9dad  licenses/Go-LICENSE
c5beee15f5cf06f1a779dc3fff8f31137a153e73865daa65206d05483c255c88  licenses/Snowflake-LICENSE
SHA256
while read -r _ file; do
  cp -- "$src/$file" "$stage/$file"
done < "$temp/checksums"
(cd "$stage" && sha256sum --check --quiet "$temp/checksums")

# The upstream index deduplicates original notices by their SHA-256 filenames.
grep -Eo '[0-9a-f]{64}\.txt' "$stage/licenses/DEPENDENCIES" | sort -u > "$temp/notices"
while read -r notice; do
  cp -- "$src/licenses/$notice" "$stage/licenses/$notice"
  echo "${notice%.txt}  licenses/$notice"
done < "$temp/notices" > "$temp/license-checksums"
(cd "$stage" && sha256sum --check --status "$temp/license-checksums")
{
  cat "$root/browser-router/tor/NOTICE"
  printf '\nDependency notices in licenses/\n\n'
  cat "$stage/licenses/DEPENDENCIES"
} > "$stage/THIRD_PARTY_LICENSES"

if [[ -e "$dest" ]]; then mv -- "$dest" "$temp/previous"; fi
if ! mv -T -- "$stage" "$dest"; then
  if [[ -e "$temp/previous" ]]; then mv -- "$temp/previous" "$dest"; fi
  exit 1
fi
cat "$temp/checksums"
