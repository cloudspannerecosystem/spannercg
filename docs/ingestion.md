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

1. **Measure necessary writes.** Inspect `PushResult.patch` on eligible updates. Before and after totals cover nodes, owned edges and unresolved references. Upserts count full graph row writes. Relocations count sparse updates to existing keys. Deletions include cascades. Auxiliary operations cover files, source and vocabulary. Group counts and planned byte estimates exclude retries. A fallback reason identifies a rejected patch. The SDK counters in the replay count actual BatchWrite requests separately.
2. **Keep declarations stable.** Tree-sitter and the native decoder derive IDs from version, path, kind, qualified name, callable signature, static flag and occurrence. Location moves no longer rename unique declarations. Indistinguishable siblings use encounter order. Moves across files, changed signatures and renamed symbols can still change identity. Specialized extractors retain their existing schemes. The identity version qualifies parse facts and remote fingerprints. To migrate or roll back, rebuild a clean writer index for the desired scheme and republish the full scope. Consumers that persist old IDs must refresh them.
3. **Recheck semantics.** Reuse compiler syntax only along sealed Git transitions with matching selected paths, compiler, project options and pinned declaration bytes. Re-probe imports, including missing and shadowing candidates. Resolve calls by declaration coordinates, abstaining on ambiguity. Reuse content-keyed surface signatures for providers with consumers. Preserve inferred return bodies, unparseable inputs and declaration locations conservatively. A changed project environment can require a rebuild.
4. **Verify the previous publication.** The existing SQLite journal collects every changed owner, including reverse dependencies. A local checkpoint is valid for the same placement, Git inputs, source policy, extractor format, previous SHA, previous job and contiguous epoch. Keep compressed per-file bundles representing the acknowledged graph. Check payload integrity and the remote file fingerprint before comparing primary keys and payloads. Missing or corrupt bundles cause scoped reads. A broken checkpoint, takeover or recovery requires reconciliation. Limit the cache to 256 entries of at most 512 KiB compressed each. Bound the staged payload and read expansion. The cache trades local disk for remote reads and contains graph metadata. Protect the writer directory as source data.
5. **Sequence the writes.** A single small patch is atomic. For larger changes drain obsolete outgoing edges before deleting their parents, install nodes before new edges, then files and bodies. Never delete surviving targets to replace one of their callers. Use the existing byte and mutation budgets. Run registry preparation during bounded Git graph updates. Fold up to 32 symbol-free registry receipt changes into the fenced commit as described below. Other writes wait for the ledger transition. The fenced graph commit and the registry commit precede the local checkpoint. This protocol still spans two databases. Partially applied batches need recovery and do not provide atomic snapshots to concurrent readers.
6. **Bound parallel work.** Run `node scripts/ingest-fleet.cjs jobs.json 3` on a trusted manifest. Each item supplies a distinct absolute Git root, a distinct repoId and a nonempty ordered array of full local revision IDs in `revisions`. Optional paths use the same Git selector. Pin the backend, project, instance, shared graph database and registry database. Workers isolate environment pins. One worker handles one history in order and awaits each graph and registry commit. With `SPANNER_EMULATOR_HOST` set, one driver queues publications in arrival order while the other workers can index. Each push holds the slot through registry commit or worker exit. The reported push duration includes queue time. Separate driver processes have separate queues. Hosted writers retain their configured concurrency. A failure stops new work and drains in-flight writers. Rerun with the checkpoint included. A repeated terminal SHA still checks publication. Use the programmatic API when supplying pinned external declarations. The driver publishes source bodies.

## Reusing work across revisions

- **SQLite.** Each active writer starts one worker lazily. It processes checkpoint and maintenance requests in order and closes its SQLite connection before each reply. The original backpressure, busy timeout, checkpoint order and recovery checks still apply. The idle worker holds no database locks and does not keep the process alive. Closing the writer terminates it. An unexpected exit settles pending requests as unavailable and the next pass creates a worker.
- **TypeScript.** Persist successful calls in the existing edges and unsuccessful calls in the failed-reference queue. On a sealed Git sync, recompute affected owners from old and new imports and graph dependencies. A matching name alone no longer retries TypeScript calls. Hash scripts, declarations, module augmentations and their transitive inputs in compiler order. An absent or changed hash invalidates all indexed TypeScript callers. Reuse after a line shift inside a typed body or eligible constructor also requires no incoming graph edge, matching isolated declarations and identical unmasked source. Recheck inferred fields and invalid declaration emits. No second per-call cache or schema migration is required.
## Publishing a bounded Git update

The registry and graph live in separate databases. The registry head is the completion signal. A sealed Git writer can reduce the ordinary update from five transactions and a separate graph BatchWrite to three transactions. It keeps the durable recovery plan and the same four job events. There is no reader, schema or configuration change.

The writer holds the local index lock throughout publication. It reads the previous job ID from SQLite, checks the full checkpoint and rotates the journal. It compares the selected owners with the remote file receipts before the claim. This is speculation. Each database validates its own version before accepting a write.

| Commit | Required proof | Writes that succeed or fail together |
|---|---|---|
| Registry claim | Expected placement, head and next epoch, permitted artifact policy, no active job, at most 1,000 planned paths | Acquire the lease, persist the entire plan, record PENDING and PUSH_GRAPH |
| Graph publication | Exact previous writer epoch and job ID, live heartbeat on each transaction attempt | Patch graph rows, file maps and source, stamp metadata and job ID, advance the graph fence |
| Registry completion | Same active job and epoch in PUSH_GRAPH, at most 32 receipt changes with no old or new symbols | Publish receipts, record PUSH_REGISTRY and DONE, update the head and release the lease |

Only a single part that fits one mutation group can use the combined graph commit. The group retains the existing 60,000 estimated mutation budget and the smaller of the configured byte budget and 4 MiB. Metadata has its own 1,000-entry and 4 MiB bounds. A metadata-only revision still verifies the old fence and job. Shared pools use the same repository prefix for transaction mutations and BatchWrite.

**Fallback and recovery**

- A missing checkpoint, changed inputs, unknown ancestry or takeover uses normal reconciliation. A competing claim invalidates a speculative plan. An ambiguous adopted plan stops the attempt. The next push reconciles the rotated journal.
- Large patches and streamed registry changes keep the staged protocol. A writer that saved its plan with the claim must acquire the graph fence against the exact previous job and epoch before its first staged write. Concurrent first batches share that acquisition. Later attempts recheck the live fence. The writer publishes the metadata stamp separately at the end.
- A stale graph predicate aborts before applying any mutation. Retry with a fresh claim. If the graph commits but registry completion fails, the old registry head remains authoritative. The next writer cannot match the local checkpoint and reconciles both stores. Only a confirmed registry completion promotes the local journal.
- There is no distributed snapshot. A direct graph reader can observe a newer graph before registry completion. Use the existing immutable-reader contract. A staged push can still expose partial data. To roll back, drain active writers and resume with the previous writer. The receipt and journal formats are unchanged.

The emulator tests in [publication.test.ts](../__tests__/publication.test.ts) exercise takeover, a replaced job marker, an advanced epoch on a no-op, parallel first batches, and recovery after a lost registry commit. [patch-bundles.test.ts](../__tests__/patch-bundles.test.ts) verifies that an oversized patch cannot take the combined path.

For bounded Git scopes, [immutable graph snapshots](graph-segments.md) can publish one registry root over shared content-addressed objects. The format has a separate reader and an explicit opt-in.

## Source positions and identity

### Literal positions (default)

With `SPANNERCG_STABLE_IDS=1` alone, moving a site preserves its Spanner key as long as its owner, relationship and rank within the following group stay the same.

| Row | Identity | Stored position |
|---|---|---|
| Declaration | Existing semantic declaration ID | Start and end line and column, file sequence |
| Edge | Source, target, kind, occurrence rank | Literal nullable line and column |
| Unresolved reference | Unclamped path, owner, name, kind, occurrence rank | Literal line and column |

Rank starts at zero in source order within each group. For edges, collapse duplicate sites before ranking and sort missing coordinates first, matching the SQLite uniqueness contract. For references, count exact duplicates separately and break ties by input order. The reference cursor retains its sequence on a move. Inserting, deleting or reordering indistinguishable siblings can reassign their ranks. A rank cannot track an individual statement across arbitrary edits.

The writer stores edge rank in `line_key` and a format tag of `-2` in `col_key`. Use `line` and `col` for locations. The existing primary key also maintains source order. Search, navigation, graph traversal, hydration and retries read exact values from the same rows. Literal positions require no map decoding. SQLite remains the source of exact sites. Its local uniqueness constraint is unchanged.

When only the position changes, update the existing key with absolute values. Redelivery repeats the same coordinates. A changed payload such as provenance, binding candidates or retry status still requires a full write. Large moves obey the same byte and mutation budgets as other graph writes. A complete fan-in restore already owns every occurrence of each relationship. A standalone partial edge append instead reads and merges its siblings in a transaction to avoid overwriting a slot.

**Upgrade and rollback.** The `/occ1` suffix versions graph and registry receipts together. It invalidates the publication checkpoint and old before-images without changing declaration IDs. Use one writer version per scope and let a stateful writer reconcile the entire scope before resuming stateless writers. The same reconciliation applies on rollback. A stateless writer rejects incompatible receipts. Disabling semantic IDs still requires a clean local rebuild. No DDL change is required.

### File position maps (experimental)

Enable `SPANNERCG_STABLE_IDS=1 SPANNERCG_POSITION_MAPS=1` on the writer to use `/semantic-v1/map1`. For an edit that shifts a whole file by 28 lines, the writer can change one file receipt and leave every existing graph row alone. It still publishes changed source and registry records. SQLite and Git keep physical positions.

- **Logical sites.** Declaration IDs and edge keys stay the same as in `/occ1`. A reference key hashes its unclamped path, owner, name, kind, logical line and column, and an ordinal for duplicates at the same site. Adding another call with the same name no longer forces every later reference to change keys.
- **One map per owner.** The nullable `files.position_map` column holds `{"v":1,"runs":[[anchor,firstLine,columnDelta],...]}`. Each tagged line is a negative integer below −2³¹. An empty map uses `anchor = (physicalLine - 2³¹) × 1024`. A run starts at its anchor and continues up to the next run. Reconstruct the line as `firstLine + (storedLine - anchor) / 1024` and add the column delta. Endpoints use independent lookups. Missing edge coordinates stay null. Untagged values remain literal.
- **Publication.** Reconstruct prior anchors from the acknowledged file map and the journal's physical image, or read stored rows directly. Match declarations and edge slots, then use matching reference prefixes and suffixes as hints. Always encode the newly extracted locations. Gaps accommodate insertions. A discontinuity on one line may require residual writes. Compose against original anchors each time. If a gap fills or more than 64 runs are needed, rewrite that file against an empty map. Compaction may change reference IDs. Map and graph mutations use replacement values, so retries do not apply a shift twice.
- **Queries.** The Spanner store detects tagged rows without a writer flag. Cold adjacency, frontier, node-ID and pending-reference queries join the file receipts at the same read timestamp. Both sides of a frontier can have different maps. A left join preserves dangling edges. Repeated unfiltered single-node queries and first queue pages can omit the join while the relevant maps remain cached. The store caches up to 4,096 files and 4,096 coverage keys, clearing coverage on eviction. It does not cache the edge results. The joined projection can repeat map bytes for high fan-out. Older schemas fall back to literal queries after the first missing-column error. Bulk hydration, search and other reads can still fetch missing maps in batches of up to 512 owners. Invalid or missing maps on tagged rows fail the read. As with the search shim, keep handles scoped to an immutable published graph. Local publication invalidates the cache. Reopen readers after an external publish. Concurrent in-place publishing and reading has no snapshot guarantee.

**Rollout.** Use a fresh scope or add `position_map STRING(MAX)` to `files` (dedicated) or `pool_files` (shared) before enabling the writer. Upgrade readers first. Direct SQL, GQL and old clients can expose encoded values. Use the decoding store API for locations. Pause readers during migration, finish one full stateful reconciliation and verify the published head before accepting stateless pushes. Roll back by clearing only the map flag and reconciling the entire scope under `/occ1` before switching readers back. A stateless writer rejects mixed versions. Keep the column until all tagged rows are gone.

## Known limits

The literal format still writes positions per moved site. Maps target coherent shifts. Structural edits, sequence changes, compactions and edits with several different column shifts on one line can still cost individual writes. Recovery must finish after interrupted multi-stage publications. Full first ingest still constructs a compiler program and writes a complete graph. Bound parallelism by writer memory and backend capacity. Increasing worker count cannot shorten the serial critical path of one repository.

## Review gates

- Compare each published file, body, ordered node, edge with provenance, unresolved reference with multiplicity and registry fingerprint against a clean build. Check the head, job, fence and isolation sentinels independently.
- Compare declaration targets against a separately instantiated physical compiler and installed types. Count missing edges as missing coverage.
- Exercise takeover, partial writes, receipt loss, corrupt local state, schema mismatch and duplicate delivery.
- Report cold, changed, unchanged and aggregate serial time, reader latency, logical SQLite footprint, client CPU and planned write bytes. Report fleet throughput separately. Treat any slower measured metric as a failed strict no-regression gate until repeated runs bound the effect.
