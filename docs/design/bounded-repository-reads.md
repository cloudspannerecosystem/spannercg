# Reading one file in a catalog of 50,000 repositories

**Proposal.** An exact repository ID and file path should cost the same
amount of discovery work as the catalog grows. In a local replay, 14 of 268
requests refreshed the catalog. Those 14 were also the 14 slowest requests.
We can address this without changing the schema.

Consider a coding agent asking for the first five lines of a known file.

```json
{"repo":"org/r49999","file":"src/jsx/components.ts","offset":1,"limit":5}
```

Today [the router](../../src/mcp/repo-router.ts) resolves names against the
repository list. [Attachment](../../src/index.ts) starts copying nodes into a
local search index. [The file view](../../src/mcp/tools.ts) lists files to
resolve the path. Even if the caller never searches, those operations compete
with reading the source and computing the dependency header.

## Decision requested

Can we make the following a regression test for a cold, successful
`spannercg_node` request? Both keyed reads exist today.

| Work | Observed on main | Proposed contract |
| --- | --- | --- |
| Resolve the repository | One full catalog listing | At most one [getRepo](../../src/registry/registry-store.ts) by primary key |
| Resolve the file | One full file listing | One [getFileByPath](../../src/db/spanner-store.ts) by primary key |
| Prepare ranked search | Start a full node fetch | No search build |
| Return source and context | Numbered lines, symbols and dependents | Same response, including ordering and truncation |

This bounds *discovery*. Reading the body, listing declarations in that file
and finding dependents still cost work. A five-line response can require the
whole stored body. Two key lookups do not imply two total RPCs.

## First change and failure behavior

1. **Route exact requests by key.** Coalesce concurrent lookups within the
   same catalog and authorization scope. Recheck the single row at freshness
   expiry. A confirmed deletion invalidates that entry. A request for a
   partial name can still use discovery and report ambiguity. A denial or an
   unavailable catalog must never select a guessed write destination.
   Reserve a handle slot before opening a graph and release the lease after
   the response. An in-flight request must survive eviction.
2. **Read the normalized path first.** On a miss, retain the existing
   case-insensitive, suffix and substring rules. Exact spelling wins if two
   paths differ only by case. Test that choice explicitly. Keep path
   validation, configuration-file redaction and the stored-body hash check.
   A mismatched hash must never return stale text as current source.
3. **Start full-text indexing on demand.** Keep exact symbol predicates on
   indexed columns. Preserve SQLite case folding, file order and tie breaks
   before and after the search index warms. Concurrent ranked queries should
   share one build per authorized publication. Measure the first ranked
   search separately because it now pays the deferred cost.

These changes fit the existing [dedicated graph layout](../../repo-management.md).
Reuse the handle lifetime work in
[#66](https://github.com/cloudspannerecosystem/spannercg/pull/66) and
[#90](https://github.com/cloudspannerecosystem/spannercg/pull/90).
Publication identity and cache reuse belong with
[#91](https://github.com/cloudspannerecosystem/spannercg/pull/91).
A catalog timestamp alone cannot guarantee a consistent graph snapshot.

## What the prototype measured

All 14 requests that listed the catalog took over a second. The other 254
finished within 224 ms. The prototype kept the freshness check, switched
it to a key read and avoided both inventories. The median barely changed.

| Five-line file requests, reused router | p50 | p95 | p99 | Catalog listings | File listings |
| --- | ---: | ---: | ---: | ---: | ---: |
| [Main at 74ada9f](https://github.com/cloudspannerecosystem/spannercg/commit/74ada9f2c3754b084ad21ba70c4278d1cb7e2ecc) | 127 ms | 1,007 ms | 1,265 ms | 14 | 268 |
| Experimental branch | 125 ms | 175 ms | 206 ms | 0 | 0 |

All 268 warm pairs and five separate cold pairs returned identical complete
responses. The numbered lines also matched the checkout. Each cold baseline
request called `listRepos`, `getAllFiles` and `startSearchShim` once. Each cold
prototype request called `getRepo` and `getFileByPath` once, with no search
build. These counts describe method calls. Search initialization is asynchronous.

### How to repeat the comparison

1. On the [Spanner Emulator](https://docs.cloud.google.com/spanner/docs/emulator),
   seed the registry with 50,000 distinct IDs. Only one needs a graph.
   Index the `src` tree of [Hono at e04b4f2](https://github.com/honojs/hono/tree/e04b4f2fd72bf9f91b124ad6d422bc7eee39a074)
   with main and enable stored source. Verify 268 files, 3,922 nodes and 20,120
   edges. Point both readers at this same graph.
2. Sort the indexed paths. Starting at index zero, advance by 73 modulo 268
   to visit every path once. Request lines 1–5. Give each variant its own
   router, warm each three times on the first path and alternate which runs
   first for every pair. Leave the five-second freshness interval enabled.
3. Time `ToolHandler.execute` through receipt of the result with Node 24.24
   and `@google-cloud/spanner` 8.10. Count the methods above, compare the
   entire result and check the source independently. Keep slow requests in
   the sample and use nearest-rank percentiles. Repeat with a fresh router
   for each of the first five files to check the cold path.

This measures the combined prototype. The implementation is separate from this proposal.
This single sequential run excludes indexing, process startup and MCP transport.
Its refresh frequency depends on request pacing. The emulator cannot predict
managed Spanner latency or capacity.

### Other operations

The following experiments use different controls. They ran on a shared host,
with some overlap. They do not estimate changes relative to main.

| Operation | Local evidence | Interpretation |
| --- | --- | --- |
| Status | 500 pages of 100 rows. Page p99 was 929 ms with a SQL cursor and 201 ms with a native key range. | Both runs used the new collector with synthetic summaries. These were separate runs on a shared host. |
| Shared storage | 50,000 one-file graphs with identical paths and node IDs. All 200 sampled responses matched their own source. | A collision test with small graphs. Dedicated storage had no equivalent pooled operation. |
| Consumer lookup | 400 pages returned 40,000 expected references across 50 authorization scopes. | Checks ordering, exclusions and version evidence. A page limit alone cannot bound rows scanned. |
| One changed file | Each inventory returned 1 row instead of 2,000. Whole-push p99 rose 7.3% in the first trial. After batching metadata, a second trial measured 2,083 to 1,850 ms. | In 150 pairs the revised p95 rose 1.8%. The paired bootstrap interval for the p99 ratio included 1. Whole-push improvement is inconclusive. |

## Independent follow-ups

Each of these can be evaluated separately. None is required to land the
exact-read contract.

### Publish overview metrics with the successful job

Have the writer reuse local counts and publish a small summary in the
[ledger commit](../../src/registry/job-ledger.ts) that advances the head.
Bind it to the repository, placement, writer epoch and revision. Show active
work separately from the last successful publication. Read a page in
repository-ID order using an exclusive cursor and one lookahead row.
Label page totals explicitly. Fetch detailed timelines on expansion.

A page of valid summaries should open zero graph databases. For an older
registry, a missing summary or an epoch mismatch, cap concurrent live reads
and expose unavailable data. The sampling limit in
[#108](https://github.com/cloudspannerecosystem/spannercg/pull/108) remains
useful on this path. Coordinate with
[#67](https://github.com/cloudspannerecosystem/spannercg/pull/67) for single
repository status and [#83](https://github.com/cloudspannerecosystem/spannercg/pull/83)
for presentation. Roll out nullable columns before writers and retain live
detail reads during backfill.

### Page authorized consumers of a symbol

Use the existing [refs_by_symbol index](../../src/registry/schema.registry.sql).
Seek by normalized symbol hash, verify the normalized text and apply the
trusted caller's allowed repositories before returning paths or counts.
For a fixed symbol, resume after the last repository ID, file path and edge
kind. Bind the cursor to the query and publication and recheck access on
each page. A changed snapshot requires a restart or an explicit partial result.

Preserve individual callers where available. Report absent or conflicting
version evidence as unknown. A version difference alone cannot establish
breakage. Check for index back joins when projecting the version column.
Coordinate with [#93](https://github.com/cloudspannerecosystem/spannercg/pull/93).

### Reconcile changed paths on the writer

A Git delta can accelerate source discovery, as proposed in
[#92](https://github.com/cloudspannerecosystem/spannercg/pull/92). The files
that need publishing can differ from the files that changed in Git. Journal
local changes including deletions, both sides of renames, SCIP-only changes
and files whose outgoing edges changed. Compare graph and registry receipts
independently for those paths.

Advance the checkpoint only after both fenced metadata publication and
ledger commit succeed. Fall back to full reconciliation on unknown ancestry,
a missing journal, a changed extractor, a takeover or a mismatched publication.
A final metadata fence cannot by itself prevent late data writes from an
expired worker. Reproduce [#68](https://github.com/cloudspannerecosystem/spannercg/issues/68)
before enabling the fast path for concurrent writers.

### Evaluate shared placement last

Keep dedicated databases as the default. A shared placement must include
repository identity in every primary key, secondary index, graph endpoint,
search partition, cache key, metadata operation and delete. Bind the ID from
trusted placement data. A row prefix is insufficient as a permission boundary
for principals with direct database access.

Require a repository-scoped purge that excludes writers, survives interruption
and never drops the containing database. Reject a placement change between
confirmation and execution. Before migration, compare shadow reads at a fixed
revision, switch the catalog pointer under the writer fence, retain the old
placement for rollback and wait for readers to drain. Test two repositories
with identical IDs for nodes, paths and edges across reads, writes and cleanup.

## Acceptance criteria for implementation PRs

- Vary catalog size from 1,000 to 50,000 with the same graph and request
  sequence. Count inventories, rows, RPCs, errors and timeouts. Include cache
  expiry, concurrent cold opens, ambiguous paths and high-degree symbols.
- Require identical authorized responses on a fixed publication. Exercise a
  permission change, a paused writer, takeover and out-of-order completion.
  A mixed-revision result blocks rollout regardless of latency.
- Before claiming a production gain, compare repeated runs on the same
  managed instance at equal offered load. Report p50, p95, p99, CPU, rows
  scanned, retries, peak memory and time to first ranked search. Inspect
  plans for seeks, sorts and back joins. Roll back each change independently
  if it shifts work into a slower or less reliable path.
