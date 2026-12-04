#!/usr/bin/env bash
set -euo pipefail
# A restored collector still needs the image's shared Boost libraries.
if [[ ${GIPNY_NETDB_TOOLS_CACHED:-} == true ]] &&
   ! ldd browser-router/target/release/collect-netdb | grep -F 'not found'; then
  exit 0
fi
git submodule update --init --depth 1 third_party/i2pd
.github/scripts/assert-i2pd-pin.sh
sudo apt-get update -qq
sudo apt-get install -y -qq libboost-dev libboost-program-options-dev libssl-dev zlib1g-dev
cargo build --locked --manifest-path browser-router/Cargo.toml --release --features native-peer \
  --bin collect-netdb --bin prepare-netdb "$@"
