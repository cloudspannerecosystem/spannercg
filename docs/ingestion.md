# Incremental Git publication

The unit of publication is an owned row. A caller owns its outgoing edges. A provider owns its declaration. A change to either can invalidate a call. Source locations, source text and retry state remain observable data.

## Run a writer

Use a separate local index for Git mode and a registry-backed writer. Build the package from the lockfile. Set `SPANNERCG_EXTRACTION_CACHE=1` to retain extraction facts. Set `SPANNERCG_STABLE_IDS=1` before creating a **new** index to try semantic declaration IDs. Both settings are process-wide.

```js
const {CodeGraph} = require('./dist')
const graph = CodeGraph.initSync(root) // fresh local index
try {
  for (const [i, revision] of commits.entries()) {
    const input = {git: {revision, paths: ['src/', 'package.json']}}
    if (!i) {
      const r = await graph.indexAll(input)
      if (!r.success || r.filesErrored) throw Error('Incomplete initial index')
    } else await graph.sync(input)
    await graph.pushToSpanner({storeSource: true})
  }
} finally { graph.close() }
```

Pass a pinned `typeScript` option alongside `git` for compiler resolution. It accepts a project-relative config, additional export conditions and a map of virtual declaration and package bytes under `node_modules/`. Include the types the project requests. The compiler needs TypeScript installed. Git mode rejects a local SCIP artifact. A failed or incomplete sync cannot seal the new revision. Rebuild explicitly on `SPANNERCG_REBUILD_REQUIRED`.

## Decisions and failure behavior

1. **Measure necessary writes.** Inspect `PushResult.patch` on eligible updates. Before and after totals cover nodes, owned edges and unresolved references. Upserts and deletions count changed graph rows, including cascades. Auxiliary operations cover files, source and vocabulary. Group counts and planned byte estimates exclude retries. A fallback reason identifies a rejected patch. The SDK counters in the replay count actual BatchWrite requests separately.
2. **Keep declarations stable.** Tree-sitter and the native decoder derive IDs from version, path, kind, qualified name, callable signature, static flag and occurrence. Location moves no longer rename unique declarations. Indistinguishable siblings use encounter order. Moves across files, changed signatures and renamed symbols can still change identity. Specialized extractors retain their existing schemes. The identity version qualifies parse facts and remote fingerprints. To migrate or roll back, rebuild a clean writer index for the desired scheme and republish the full scope. Consumers that persist old IDs must refresh them.
3. **Recheck semantics.** Reuse compiler syntax only along sealed Git transitions with matching selected paths, compiler, project options and pinned declaration bytes. Re-probe imports, including missing and shadowing candidates. Resolve calls by declaration coordinates, abstaining on ambiguity. Reuse content-keyed surface signatures for providers with consumers. Preserve inferred return bodies, unparseable inputs and declaration locations conservatively. A changed project environment can require a rebuild.
4. **Verify the previous publication.** The existing SQLite journal collects every changed owner, including reverse dependencies. A local checkpoint is valid for the same placement, Git inputs, source policy, extractor format, previous SHA, previous job and contiguous epoch. Keep compressed per-file bundles representing the acknowledged graph. Check payload integrity and the remote file fingerprint before comparing primary keys and payloads. Missing or corrupt bundles cause scoped reads. A broken checkpoint, takeover or recovery requires reconciliation. Limit the cache to 256 entries of at most 512 KiB compressed each. Bound the staged payload and read expansion. The cache trades local disk for remote reads and contains graph metadata. Protect the writer directory as source data.
5. **Sequence the writes.** A single small patch is atomic. For larger changes drain obsolete outgoing edges before deleting their parents, install nodes before new edges, then files and bodies. Never delete surviving targets to replace one of their callers. Use the existing byte and mutation budgets. Run registry preparation during bounded Git graph updates. Permit registry writes only after the ledger transition. A fenced metadata stamp and the registry commit precede the local checkpoint. This protocol still spans two databases. Partially applied batches need recovery and do not provide atomic snapshots to concurrent readers.
6. **Bound parallel work.** Run `node scripts/ingest-fleet.cjs jobs.json 3` on a trusted manifest. Each item supplies a distinct absolute Git root, a distinct repoId and a nonempty ordered array of full local revision IDs in `revisions`. Optional paths use the same Git selector. Pin the backend, project, instance, shared graph database and registry database. Workers isolate environment pins. One worker handles one history in order and awaits each graph and registry commit. With `SPANNER_EMULATOR_HOST` set, one driver queues publications in arrival order while the other workers can index. Each push holds the slot through registry commit or worker exit. The reported push duration includes queue time. Separate driver processes have separate queues. Hosted writers retain their configured concurrency. A failure stops new work and drains in-flight writers. Rerun with the checkpoint included. A repeated terminal SHA still checks publication. Use the programmatic API when supplying pinned external declarations. The driver publishes source bodies.

## Known limits

Line and column still enter call-site and reference keys. A header insertion can move many observations even if every declaration retains its ID. A location-compression design would need exact position reconstruction for search, navigation, impact and retry. It should be evaluated with reader costs included. Full first ingest still constructs a compiler program and writes a complete graph. Bound parallelism by writer memory and backend capacity. Increasing worker count cannot shorten the serial critical path of one repository.

## Review gates

- Compare each published file, body, ordered node, edge with provenance, unresolved reference with multiplicity and registry fingerprint against a clean build. Check the head, job, fence and isolation sentinels independently.
- Compare declaration targets against a separately instantiated physical compiler and installed types. Count missing edges as missing coverage.
- Exercise takeover, partial writes, receipt loss, corrupt local state, schema mismatch and duplicate delivery.
- Report cold, changed, unchanged and aggregate serial time, reader latency, logical SQLite footprint, client CPU and planned write bytes. Report fleet throughput separately. Treat any slower measured metric as a failed strict no-regression gate until repeated runs bound the effect.
