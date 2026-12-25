# SpannerCG

Code graph for a local codebase, including 1C (BSL). Index a repository, then query symbols, explore call paths, or serve the same graph to an AI agent over MCP.

Local mode stores the graph in SQLite under `.spannercg/` in the indexed tree. It needs no SpannerCG API key, no Google Cloud project, and no Spanner Omni.

## What to install

**Local CLI**

- Node.js 22.16 or later (`node --version`)
- npm

**Docker**

- Docker Engine or Docker Desktop

## Local launch

From a clone of this repository:

```bash
npm install
npm run build
```

On Windows, if `npm run build` fails on the final `chmod`, run:

```bash
npx tsc
npm run copy-assets
```

Index a codebase and query it:

```bash
node dist/bin/codegraph.js index /absolute/path/to/your-repo
node dist/bin/codegraph.js status /absolute/path/to/your-repo
node dist/bin/codegraph.js query MyProcedure --path /absolute/path/to/your-repo
node dist/bin/codegraph.js explore MyProcedure --path /absolute/path/to/your-repo --no-daemon
```

Refresh after edits:

```bash
node dist/bin/codegraph.js sync /absolute/path/to/your-repo
```

MCP for an agent (stdio):

```bash
node dist/bin/codegraph.js serve --mcp --path /absolute/path/to/your-repo
```

You can put the CLI on `PATH` with `npm link` after the build; then the same commands are `spannercg index`, `spannercg query`, and so on.

`index` writes `.spannercg/` into the target repo. Local SQLite mode does not need `spannercg setup`.

## Docker launch

The image is self-contained. Build it from a clone, mount the codebase at **`/codebase`**, and the container indexes that tree on start.

```bash
docker build -t spannercg:local .
```

Linux / macOS:

```bash
docker run -d --name spannercg \
  -v /absolute/path/to/your-repo:/codebase \
  spannercg:local
```

Windows PowerShell:

```powershell
docker run -d --name spannercg `
  -v D:\absolute\path\to\your-repo:/codebase `
  spannercg:local
```

The mount must be writable. Local Docker mode needs **no SpannerCG API key**.

Query the running container:

```bash
docker exec spannercg spannercg query MyProcedure --path /codebase
docker exec spannercg spannercg explore MyProcedure --path /codebase --no-daemon
docker exec spannercg spannercg status /codebase
```

MCP over stdio:

```bash
docker run -i --rm -v /absolute/path/to/your-repo:/codebase spannercg:local mcp
```

Compose:

```bash
SPANNERCG_HOST_CODEBASE=/absolute/path/to/your-repo docker compose up --build
```

Stop the container with `docker rm -f spannercg`. More Docker flags are in [DOCKER.md](DOCKER.md).

## Optional Cloud Spanner

Cloud Spanner is optional. Local CLI and local Docker work without it.

If you do publish to Cloud Spanner, the runtime uses Google credentials, not a SpannerCG API key:

- `GOOGLE_APPLICATION_CREDENTIALS` — path to a service-account JSON key
- `SPANNERCG_SPANNER_PROJECT`
- `SPANNERCG_SPANNER_INSTANCE`

## License

MIT. See [LICENSE](LICENSE).
