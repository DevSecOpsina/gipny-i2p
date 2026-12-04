#!/usr/bin/env bash
# Run the release-pinned collector on the runner; only the packer chooses
# publishable RouterInfos. Keep the router datadir outside the Pages tree.
set -euo pipefail
data=${1:?usage: collect-browser-netdb.sh DATADIR}
mkdir -p "$data"
browser-router/target/release/collect-netdb "$data" | tee "$data.log"
if [[ -n ${GITHUB_ENV:-} ]]; then
  echo "GIPNY_NETDB_SOURCE=$data" >> "$GITHUB_ENV"
  tail -n 1 "$data.log" >> "$GITHUB_STEP_SUMMARY"
fi
