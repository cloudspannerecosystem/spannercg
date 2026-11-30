# Multi-language repos: composing SCIP artifacts (Python + JS example)

A repo is rarely one language. `--scip` accepts a **directory**, and every
`*.scip` file inside it is applied together — the per-file coverage partition
decides which artifact owns which source file, so artifacts from different
indexers compose without conflicting. Files no artifact covers (YAML, XML,
build configs) simply keep their tree-sitter extraction.

```
scip-python  → scip/index-python.scip ┐
                                      ├─ spannercg index --scip scip/
scip-typescript → scip/index-js.scip  ┘   spannercg sync  --scip scip/
```

Proven on [django](https://github.com/django/django) (~2,900 Python files +
45 JavaScript files under `contrib/admin/static` and `js_tests`): five
snapshot→tip incremental syncs, each byte-identical to a fresh full index
with both overlays applied.

## 1. Python side (scip-python)

scip-python needs the project importable, so install it into a venv first:

```bash
python3 -m venv .venv
./.venv/bin/pip install -e .
scip-python index . --project-name <name> --output scip/index-python.scip
```

Note: scip-python skips hidden files and directories (any path segment
starting with `.`), so dot-file fixtures stay tree-sitter-only. That is
expected, not a coverage bug.

## 2. JavaScript side (scip-typescript)

scip-typescript requires a `tsconfig.json`. A TypeScript project already has
one (run against the directory that contains it). For a **plain-JS** repo,
`--infer-tsconfig` may work; when it doesn't (it bailed on django), commit or
drop in a minimal tsconfig scoped to the JS you want indexed:

```json
{
  "compilerOptions": {
    "allowJs": true,
    "checkJs": false,
    "noEmit": true,
    "target": "es2021",
    "module": "es2022",
    "moduleResolution": "node"
  },
  "include": ["<app>/**/*.js", "<tests>/**/*.js"]
}
```

```bash
scip-typescript index . --output scip/index-js.scip
```

`node_modules` is not required for indexing the repo's own files — external
imports just resolve to nothing, which is fine: cross-repo symbols are out of
scope for a single-repo graph anyway.

## 3. Index / sync with both artifacts

```bash
mkdir -p scip
# ... produce both artifacts into scip/ (steps 1–2) ...
spannercg index --scip scip/    # full index, both overlays
spannercg sync  --scip scip/    # incremental, same artifacts rebuilt at the new state
```

Rebuild **both** artifacts at every state you sync from — the overlay's
per-document hashing detects which files' SCIP data actually changed, so an
unchanged artifact costs nothing at sync time.

## What the second artifact buys

On django, adding the JS artifact over an existing Python one:

- 45 JS files moved from name-matcher resolution to SCIP-verified resolution.
- The overlay **removed ~430 name-matched edges** in those files and replaced
  them with ~50 compiler-verified ones — the removals are the point: DOM/jQuery
  style calls (`get`, `render`, …) had been name-matched to same-named Python
  methods, which is exactly the cross-language false-edge class the coverage
  partition eliminates.
- Incremental sync stayed drift-free (oracle-identical to fresh) with both
  artifacts in play.
