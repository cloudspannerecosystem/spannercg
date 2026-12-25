#!/bin/sh
# SpannerCG container entrypoint.
# Indexes every mounted codebase into local SQLite, then serves CLI/MCP.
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

# SPANNERCG_CODEBASE is one path, or several comma-separated paths.
# Each path is a separate repository.
REPOS=""
REPO_COUNT=0
OLDIFS=$IFS
IFS=,
for raw in $CODEBASE; do
  repo=$(printf '%s' "$raw" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
  [ -n "$repo" ] || continue
  if [ ! -d "$repo" ]; then
    die "codebase path '$repo' is not a directory. Mount each host repo and list the in-container paths in SPANNERCG_CODEBASE."
  fi
  if [ "$repo" = "/codebase" ] && [ "${SPANNERCG_REQUIRE_MOUNT:-1}" != "0" ]; then
    if ! awk '$5 == "/codebase" { found=1 } END { exit found ? 0 : 1 }' /proc/self/mountinfo; then
      die "no codebase is mounted at /codebase. Start the container with -v /host/path/to/your-repo:/codebase (see DOCKER.md)."
    fi
  fi
  name=$(basename "$repo")
  case ",$REPOS," in
    *",$repo,"*) die "repository path '$repo' is listed twice in SPANNERCG_CODEBASE." ;;
  esac
  # Distinct folders must also have distinct names: MCP selects a repo by basename.
  saved=$IFS
  IFS=,
  for existing in $REPOS; do
    [ -n "$existing" ] || continue
    if [ "$(basename "$existing")" = "$name" ]; then
      die "two mounted repositories share the name '$name'. Mount them under distinct folder names."
    fi
  done
  IFS=$saved
  if [ -z "$REPOS" ]; then
    REPOS="$repo"
  else
    REPOS="$REPOS,$repo"
  fi
  REPO_COUNT=$((REPO_COUNT + 1))
done
IFS=$OLDIFS

if [ "$REPO_COUNT" -eq 0 ]; then
  die "SPANNERCG_CODEBASE is empty. Pass one path, or several comma-separated paths."
fi

export SPANNERCG_LOCAL_REPOS="$REPOS"
printf '%s\n' "$REPOS" > /tmp/spannercg-local-repos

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

index_one() {
  repo="$1"
  if [ "${SPANNERCG_SKIP_INDEX:-0}" = "1" ]; then
    log "Skipping index of $repo (SPANNERCG_SKIP_INDEX=1)."
    return 0
  fi
  if [ -f "$repo/.spannercg/spannercg.db" ]; then
    log "Refreshing $repo…"
    spannercg sync "$repo" --quiet
  else
    log "Indexing $repo into local SQLite (.spannercg/)…"
    spannercg index "$repo" --quiet
  fi
}

index_codebase() {
  OLDIFS=$IFS
  IFS=,
  for repo in $REPOS; do
    index_one "$repo"
  done
  IFS=$OLDIFS
}

run_status() {
  OLDIFS=$IFS
  IFS=,
  for repo in $REPOS; do
    spannercg status "$repo" || true
  done
  IFS=$OLDIFS
}

first_repo() {
  printf '%s' "${REPOS%%,*}"
}

case "$MODE" in
  serve)
    index_codebase
    run_status
    log "SpannerCG is ready for $REPO_COUNT repositor$( [ "$REPO_COUNT" -eq 1 ] && printf 'y' || printf 'ies' ): $REPOS"
    log "  repos:   docker exec <container> spannercg repos"
    log "  query:   docker exec <container> spannercg query <symbol> --path <repo-path>"
    log "  explore: docker exec <container> spannercg explore <question> --path <repo-path> --no-daemon"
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
    if [ "$REPO_COUNT" -eq 1 ]; then
      exec spannercg serve --mcp --path "$(first_repo)" --no-watch
    fi
    exec spannercg serve --mcp --no-watch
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
