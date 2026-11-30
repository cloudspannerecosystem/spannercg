#!/usr/bin/env bash
# Copyright 2026 Google LLC
#
# Use of this source code is governed by an MIT-style
# license that can be found in the LICENSE file or at
# https://opensource.org/licenses/MIT.

set -euo pipefail

OMNI_TAG="${1:?Usage: scripts/ci/omni-start.sh <omni-tag>}"

ARCH="$(uname -m)"
if [ "$ARCH" != "x86_64" ]; then
  echo "ERROR: Spanner Omni container images publish linux/amd64 manifests only (detected uname -m: $ARCH)." >&2
  exit 1
fi

CPUS=$(( $(nproc) < 4 ? $(nproc) : 4 ))
echo "Starting Spanner Omni (${OMNI_TAG}) with --network host --cpus=${CPUS}..."

docker run -d --name spannercg-omni --network host --cpus="${CPUS}" -v spannercg-omni:/spanner \
  "us-docker.pkg.dev/spanner-omni/images/spanner-omni:${OMNI_TAG}" start-single-server

node -e '
  const { checkOmniHealth } = require("./dist/db/spanner-client");
  const started = Date.now();
  const capMs = 180_000;
  (async () => {
    while (Date.now() - started < capMs) {
      const res = await checkOmniHealth("127.0.0.1:15000", 2_000);
      if (res.ok) {
        console.log(`Spanner Omni SERVING (time_to_serving_ms=${Date.now() - started})`);
        process.exit(0);
      }
      await new Promise((r) => setTimeout(r, 1_000));
    }
    console.error(`Spanner Omni did not reach SERVING within ${capMs / 1000}s`);
    process.exit(1);
  })();
'
