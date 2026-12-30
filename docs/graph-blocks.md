# Store graph changes in reusable blocks

**Status** — Opt-in experiment for sealed Git snapshots. The default row writer stays unchanged.

A function edit can leave almost all call bindings intact. Publishing a separate object for every
small fragment makes the transaction check hundreds of keys. The writer can instead choose
storage boundaries independently of the functions it recomputes. A larger block trades fewer
lookups for more unchanged bytes rewritten on an edit.

## Scope and compatibility

Use a fresh registry-backed scope, a sealed Git revision and no SCIP artifact. Call
`pushToSpanner({ segments: true, storeSource: true })` to publish segments with source.
Source storage is optional. The registry must support segment heads and bounded symbol-free
receipts. Keep the existing scope available during evaluation.

| Manifest | Writer setting on a fresh scope | Representation |
| --- | --- | --- |
| v1 | No format flags | One graph object and one location object per file, plus optional source |
| v2 | `SPANNERCG_FRAGMENTS=1` | Independently split each table and source body |
| v3 | `SPANNERCG_COLUMNS=1` | Use dictionary columns for nonempty edge and edge-location tables |

Deploy compatible readers before writers. These readers accept all three versions. The writer
retains the highest manifest version seen in the scope. Unchanged owners retain their existing
encoding. Disabling columns allows newly encoded tables to use JSON inside a v3 manifest.
A v1-only reader rejects a v2 or v3 root. To roll back, route reads and writes to the retained
scope after checking its revision, or rebuild a fresh scope with the previous settings.
Clearing format flags alone cannot downgrade an existing root.

## From changed files to a committed root

1. Combine the local journal, dirty owners and content hash differences. Reuse unchanged file
   entries by path. Each changed owner still requires reading and serializing its tables.
2. Separate node, edge and unresolved-reference facts from their coordinates. Corresponding
   row ordinals identify the same occurrence, including duplicate calls. JSON locations use
   signed line deltas and node end lines relative to their starts. Null lines remain null.
3. Split each encoded table independently with a rolling hash. Set `SPANNERCG_BLOCK_KIB`
   to 64, 256 or 1024 for a nominal raw target. A cut requires at least a quarter target.
   Force a cut at twice the target unless the remaining tail is shorter than the minimum.
   Leaving the setting unset uses an 8 KiB target, 4 KiB minimum and no forced cut.
4. Compress each piece with raw DEFLATE at level 1. Its key is SHA-256 over the base64
   payload. A rolling hash only selects boundaries. Within the manifest, a colon separates
   pieces and a slash separates tables. Readers concatenate bytes before parsing a table,
   so a boundary inside a UTF-8 character is safe.
5. Validate all required keys in one staging transaction. Insert absent objects whose bytes
   the writer has, reject missing inherited objects and reject existing digest mismatches.
   Commit the new root, receipts and summary under the registry writer fence. A failed or
   superseded writer can leave unused objects. Readers still see the previous committed root.

The root describes a complete snapshot with no parent traversal. Limits remain 1,000 files,
4 MiB raw manifest and 32 MiB raw / 8 MiB encoded file payloads. Repeated references count
toward file budgets. Optional endpoint hints can be dropped to fit the manifest.

`SPANNERCG_STORED_DIGEST=1` requires a fresh graph database created with the flag enabled
through the application schema builder. Spanner computes `payload_digest` on every mutation.
The transaction still checks every required key. An existing schema without that column will
fail the query. No in-place migration is provided. Disable the flag to hash during staging.

## Reading one adjacency list

`openDemandSnapshot(graph, registry, expectedSha)` pins the committed root and checks
placement and revision. Optional `SPANNERCG_DEMAND=1` writer hints narrow candidate files.
For fragmented files, fetch node identities from the node table, edge facts and edge locations.
Skip source bodies, retry tables and node locations. A v1 file requires its full graph and sites.
Verify payload keys before inflation and check edge ownership and paired occurrence counts.

Each v3 binary table begins with bytes `ff 43`, version 1, width, then little-endian 32-bit row
and dictionary byte counts. A JSON dictionary reserves index zero for null. Column-major
indexes use one, two or four bytes. Edge facts have five columns and locations have two.
The reader validates lengths, dictionary entries and indexes. It retains the column bytes and
builds incoming and outgoing links by row ordinal. Only matching rows become edge objects.
Full materialization restores ordinary tuples and the SQLite snapshot.

`next()` can inherit projections for the same path, graph and location references.
`SPANNERCG_BLOCK_CACHE=1` also permits reuse across fresh sessions with the same graph
and registry configuration objects, profiles, databases, repository, raw byte count and references.
Each fresh session still reads the selected payloads under its own credentials and verifies
their digests. The least-recently-used cache holds at most 128 owners and charges up to 8 MiB
of raw file bytes. Actual heap usage can exceed this accounting limit.

### Existing reader contracts

`openSegmentSnapshot` retains batched SQLite hydration and the final foreign-key check.
`createSegmentEdgeReader` still reads every uncached graph and site table eagerly,
checks cross-file targets and returns a detached result. Neither eager path needs the
new block cache. Both release the store after reading. The separate demand API checks
only the owners it visits. Always await `close()` on each demand snapshot, including
any successor created by `next()`. Use a full read for whole-graph validation.

## Independent work and deterministic assembly

- `SPANNERCG_PARALLEL=1` permits incremental parsing for multiple immutable Git files when
  the built worker exists. Start workers lazily on parse misses. Default to at most eight,
  bounded by available parallelism minus one and file count. `SPANNERCG_PARSE_WORKERS`
  overrides the pool size up to 16. A size of one stays serial. Queue at most twice the pool
  size, apply graph changes in file order and drain outstanding work on failure.
- `SPANNERCG_PARALLEL_ENCODE=1` compresses file blocks of at least 32 KiB on the native
  zlib pool in batches of up to four. Replace temporary handles with digests in input order
  before staging. The manifest itself stays synchronous.

## Review gates

Exercise `segment-codec`, `segment-publication`, `edge-columns`, `demand-graph` and
`parallel-sync` tests. The existing `segment-edges` suite covers eager reads. Include the local emulator for takeover, retry, missing or corrupt
objects, sibling isolation and pinned readers. Compare clean builds and full adjacency lists.

The 256 KiB target had the lowest publication time in a single TypeScript size sweep.
Columns reduced read bytes but increased elapsed time. Workers helped a larger local update
and cost time on small edits. Neither parallel mode nor binary columns ran in the combined
candidate. First-answer tails regressed during the full replay. Require repeatable per-commit
latency parity and separate measurements of owner serialization and registry time before
changing defaults. The emulator used fixture neighbors and selected file windows.
