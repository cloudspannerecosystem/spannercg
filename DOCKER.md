# SpannerCG in Docker

Clone this repository, build the image, mount a codebase, and the container indexes and serves that graph on its own. The default path stores the graph in local SQLite inside the mounted tree (`.spannercg/`). It does not use a host SpannerCG daemon and does not use Spanner Omni.

## What key is required

**Local Docker mode needs no key.** Indexing, `query`, `explore`, `status`, and MCP over stdio all run against the local SQLite graph. There is no SpannerCG API key, license key, or token in the runtime.

A key is required only when you opt into **Google Cloud Spanner**:

| Setting | Role |
|---|---|
| `GOOGLE_APPLICATION_CREDENTIALS` | Path **inside the container** to a Google service-account JSON key. This is the credential name the Spanner client already uses. |
| `SPANNERCG_SPANNER_PROJECT` | Google Cloud project id |
| `SPANNERCG_SPANNER_INSTANCE` | Cloud Spanner instance id |
| `SPANNERCG_SPANNER_BACKEND=cloud` | Optional; Cloud is the default when an instance is set |

Spanner Omni needs no Google credentials, but this image cannot talk to a **host** Omni container: SpannerCG accepts only a loopback Omni endpoint (`localhost` / `127.0.0.1` / `::1`), and Omni binds its API to loopback. Independent container use is the local SQLite path.

The live `status --dashboard` portal also needs a Spanner (Cloud or Omni) backend and binds to `127.0.0.1` only, so it is not the Docker serving path. Use CLI commands or MCP instead.

## Build

From the repository root:

```bash
docker build -t spannercg:local .
```

## Run

Replace the host path with the codebase you want indexed. The mount must be writable: the index is written to `.spannercg/` in that tree.

### Linux / macOS

```bash
docker run -d --name spannercg \
  -v /absolute/path/to/your-repo:/codebase \
  -e SPANNERCG_CODEBASE=/codebase \
  spannercg:local
```

### Windows (PowerShell)

```powershell
docker run -d --name spannercg `
  -v D:\absolute\path\to\your-repo:/codebase `
  -e SPANNERCG_CODEBASE=/codebase `
  spannercg:local
```

The container indexes on start, prints `spannercg status`, and stays up.

Query the graph:

```bash
docker exec spannercg spannercg query hello --path /codebase
docker exec spannercg spannercg explore hello --path /codebase --no-daemon
docker exec spannercg spannercg status /codebase
```

Stop:

```bash
docker rm -f spannercg
```

### Compose

```bash
# Linux / macOS
SPANNERCG_HOST_CODEBASE=/absolute/path/to/your-repo docker compose up --build

# Windows PowerShell
$env:SPANNERCG_HOST_CODEBASE = "D:\absolute\path\to\your-repo"
docker compose up --build
```

### MCP (stdio)

MCP is a stdio server. Keep stdin open (`-i`) and set `SPANNERCG_MODE=mcp` (pass `mcp` as the container command):

```bash
docker run -i --rm \
  -v /absolute/path/to/your-repo:/codebase \
  -e SPANNERCG_CODEBASE=/codebase \
  spannercg:local mcp
```

Point the agent at that `docker run -i …` command instead of a host `spannercg serve --mcp`.

### One-shot index

```bash
docker run --rm \
  -v /absolute/path/to/your-repo:/codebase \
  spannercg:local index
```

Skip re-index on later starts with `-e SPANNERCG_SKIP_INDEX=1` if `.spannercg/` is already present.

### Optional Cloud Spanner

```bash
docker run -d --name spannercg \
  -v /absolute/path/to/your-repo:/codebase \
  -v /absolute/path/to/gcp-key.json:/run/secrets/gcp-key.json:ro \
  -e GOOGLE_APPLICATION_CREDENTIALS=/run/secrets/gcp-key.json \
  -e SPANNERCG_SPANNER_BACKEND=cloud \
  -e SPANNERCG_SPANNER_PROJECT=my-gcp-project \
  -e SPANNERCG_SPANNER_INSTANCE=spanner-code-knowledge \
  spannercg:local
```

The local SQLite index is still built first. Publishing to Cloud Spanner uses the existing `SPANNERCG_SPANNER_*` environment contract.

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `SPANNERCG_CODEBASE` | `/codebase` | In-container path of the mounted codebase |
| `SPANNERCG_REQUIRE_MOUNT` | `1` | Set to `0` only if the codebase is copied into the image instead of mounted |
| `SPANNERCG_SKIP_INDEX` | unset | Set to `1` to skip indexing at start |
| `SPANNERCG_NO_DAEMON` | `1` | Serve in-process; do not spawn a background daemon |
| `SPANNERCG_NO_WATCH` | `1` | Disable the file watcher (bind mounts, especially on Docker Desktop) |
| `GOOGLE_APPLICATION_CREDENTIALS` | unset | Cloud Spanner service-account key path inside the container |
| `SPANNERCG_SPANNER_PROJECT` | unset | Cloud Spanner project |
| `SPANNERCG_SPANNER_INSTANCE` | unset | Cloud Spanner instance |

Container commands: `serve` (default), `index`, `mcp`, or any `spannercg` CLI argument list.
