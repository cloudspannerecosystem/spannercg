#!/bin/sh
# SpannerCG container entrypoint.
# Indexes the mounted codebase into local SQLite, then serves CLI/MCP.
# Local mode needs no API key and no host Omni / daemon.
set -eu

CODEBASE="${SPANNERCG_CODEBASE:-/codebase}"
if [ "$#" -gt 0 ]; then
  MODE="$1"
else
  MODE="${SPANNERCG_MODE:-serve}"
fi

log() {
  printf '%s\n' "$*" >&2
}

die() {
  log "spannercg-entrypoint: $*"
  exit 1
}

if [ ! -d "$CODEBASE" ]; then
  die "codebase path '$CODEBASE' is not a directory. Mount the host repo at /codebase (or set SPANNERCG_CODEBASE to the in-container path)."
fi

# WORKDIR creates an empty /codebase even when the user forgot -v.
# Fail that case instead of indexing a blank directory.
if [ "$CODEBASE" = "/codebase" ] && [ "${SPANNERCG_REQUIRE_MOUNT:-1}" != "0" ]; then
  if ! awk '$5 == "/codebase" { found=1 } END { exit found ? 0 : 1 }' /proc/self/mountinfo; then
    die "no codebase is mounted at /codebase. Start the container with -v /host/path/to/your-repo:/codebase (see DOCKER.md)."
  fi
fi

# Independent local graph: do not look for a host daemon or Omni unless the
# operator explicitly configured a Spanner backend.
export SPANNERCG_NO_DAEMON="${SPANNERCG_NO_DAEMON:-1}"
export SPANNERCG_NO_WATCH="${SPANNERCG_NO_WATCH:-1}"

cloud_requested=0
if [ "${SPANNERCG_SPANNER_BACKEND:-}" = "cloud" ] || [ -n "${SPANNERCG_SPANNER_INSTANCE:-}" ]; then
  cloud_requested=1
fi

if [ "$cloud_requested" -eq 1 ]; then
  if [ -z "${SPANNERCG_SPANNER_INSTANCE:-}" ]; then
    die "Cloud Spanner needs SPANNERCG_SPANNER_INSTANCE (and usually SPANNERCG_SPANNER_PROJECT)."
  fi
  if [ -z "${GOOGLE_APPLICATION_CREDENTIALS:-}" ]; then
    die "Cloud Spanner needs GOOGLE_APPLICATION_CREDENTIALS pointing at a mounted service-account JSON key. Local SQLite mode needs no key: leave SPANNERCG_SPANNER_* unset."
  fi
  if [ ! -f "$GOOGLE_APPLICATION_CREDENTIALS" ]; then
    die "GOOGLE_APPLICATION_CREDENTIALS='$GOOGLE_APPLICATION_CREDENTIALS' is not a readable file inside the container. Mount the key and set the in-container path."
  fi
fi

if [ "${SPANNERCG_SPANNER_BACKEND:-}" = "omni" ]; then
  log "SPANNERCG_SPANNER_BACKEND=omni is set. SpannerCG only accepts a loopback Omni endpoint, and Omni itself binds to loopback, so a host Omni container is not reachable from this image. Default local mode uses SQLite and does not need Omni."
fi

index_codebase() {
  if [ "${SPANNERCG_SKIP_INDEX:-0}" = "1" ]; then
    log "Skipping index (SPANNERCG_SKIP_INDEX=1)."
    return 0
  fi
  log "Indexing $CODEBASE into local SQLite (.spannercg/)…"
  spannercg index "$CODEBASE" --quiet
}

run_status() {
  spannercg status "$CODEBASE" || true
}

case "$MODE" in
  serve)
    index_codebase
    run_status
    log "SpannerCG is ready for $CODEBASE"
    log "  query:   docker exec <container> spannercg query <symbol> --path $CODEBASE"
    log "  explore: docker exec <container> spannercg explore <question> --path $CODEBASE --no-daemon"
    log "  MCP:     docker run -i --rm -v <host-repo>:/codebase spannercg:local mcp"
    log "No API key is required for this local mode."
    exec sleep infinity
    ;;
  index)
    index_codebase
    run_status
    ;;
  mcp)
    index_codebase
    exec spannercg serve --mcp --path "$CODEBASE" --no-watch
    ;;
  spannercg)
    shift
    exec spannercg "$@"
    ;;
  *)
    # Allow `docker run … spannercg query …` and other CLI invocations.
    exec spannercg "$@"
    ;;
esac
