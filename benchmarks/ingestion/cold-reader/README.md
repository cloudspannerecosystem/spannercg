# SpannerCG cold readers

30 December 2026 · Local Cloud Spanner emulator · One completed 35-revision replay

The full reader went from **95.88 to 57.51 ms** for the median first answer. If the caller already knows a node ID, the dedicated edge reader took **32.46 ms** with an empty cache. For comparison, #121 took 34.60 ms. The full reader still validates sources and supports ranked search, exact lookup and retry inspection. The edge reader answers incoming and outgoing queries only.

[Per-revision measurements](revisions.csv) · [Reader API and snapshot guarantees](../../../docs/graph-segments.md) · [Original replay and inputs](https://github.com/vamsiramakrishnan/spannercg/tree/32fad401206ce60b29eb551e4c40fb16612f973e/benchmarks/ingestion/segments)

## First answer

Open plus one incoming query to the most referenced target on each revision. The first four rows use new handles and no prior reader data. The session row includes six initial misses and 29 refreshes. The last row reopens each root immediately after priming the session. It excludes the priming cost and is a diagnostic only.

| Path | Open mean, ms | Query mean, ms | Total mean, ms | p50, ms | p95, ms | Wins vs #121 | Wins vs #122 |
|---|---:|---:|---:|---:|---:|---:|---:|
| #121 rows | 3.98 | 37.74 | 41.72 | 34.60 | 102.02 | — | 33 |
| #122 full | 160.11 | 0.39 | 160.50 | 95.88 | 506.77 | 2 | — |
| Patched full | 73.34 | 0.65 | 73.98 | 57.51 | 196.46 | 3 | 34 |
| New edge reader | 43.83 | 0.23 | 44.06 | 32.46 | 102.60 | 17 | 35 |
| Edge reader across revisions | 32.02 | 0.36 | 32.38 | 28.90 | 63.72 | 24 | 35 |
| Reopen unchanged root | 18.83 | 0.22 | 19.06 | 16.31 | 29.81 | 33 | 35 |

The full patch beat #122 on 34 of 35 pairs. The exception was Helpers at `09f1732` (66.16 → 69.89 ms). Mean query execution after opening increased from 0.39 to 0.65 ms. The edge reader with an empty cache beat #121 on 17 of 35 pairs and was slightly slower at p95. A per-window edge session beat #121 on 24 of 35 pairs. These data support reuse for repeated reads, with no general cold-latency guarantee over rows.

The slowest #122 registry read took 674.63 ms on hono `2b188b9`. All results include it. Removing the entire pair for sensitivity gives mean open-plus-query times of 141.50 ms for #122 and 73.79 ms for patched full. With 35 observations, p95 is the second-slowest observation.

## What opening costs

Mean milliseconds across 35 opens. These are new measurements. The [December 29 paired runs](https://github.com/vamsiramakrishnan/spannercg/blob/32fad401206ce60b29eb551e4c40fb16612f973e/benchmarks/ingestion/segments/README.md) recorded 175.35 ms opening and 0.59 ms querying for the earlier segment build at `589d156`. Those timings do not enter the comparisons.

| Phase | #122 full | Patched full | New edge reader | Edge reader across revisions |
|---|---:|---:|---:|---:|
| Registry read | 40.67 | 14.05 | 15.61 | 15.35 |
| Manifest read | 13.66 | 4.52 | 4.58 | 4.56 |
| Object read | 24.54 | 8.09 | 11.46 | 5.22 |
| Digest and source hashes | 1.25 | 1.42 | 0.55 | 0.18 |
| Base64 and inflate | 3.49 | 4.79 | 2.04 | 0.88 |
| UTF-8 and JSON | 4.65 | 5.19 | 3.71 | 1.78 |
| SQLite load and row validation | 67.23 | 29.37 | 0.00 | 0.00 |
| Separate foreign-key sweep | 0.00 | 1.14 | 0.00 | 0.00 |
| FTS5 rebuild | 1.43 | 1.47 | 0.00 | 0.00 |
| Name vocabulary | 1.82 | 2.06 | 0.00 | 0.00 |
| Other, including edge projection | 1.37 | 1.25 | 5.88 | 4.05 |

The native reads returned the same encoded byte count as #122 on the full path. Mean read time fell from 78.87 to 26.66 ms. Median read time fell from 45.46 to 23.89 ms. SQLite hydration and the final FK sweep together fell from 67.23 to 30.50 ms. FTS cost about 1.5 ms in both. Deferring FTS would gain little here and move work onto the first search.

Read times include the SDK, session setup, transport and emulator. The original SQLite loader checks foreign keys during insertion. The patch checks the complete private database before committing, restores FK enforcement and returns a query-only handle. The SQLite row includes ownership checks, binding, ordinary indexes and metadata. For edge readers, shape, ownership, endpoint checks and adjacency construction are in Other. A zero means that there was no separate phase.

## Git to first result

Seconds summed over the selected histories. Each total adds separately measured ingestion and reader times, following the original replay. The three patched paths use the same measured #122 writes and roots. This isolates the reader change. The modified native read helper also serves writer manifest reads in the patch, so a deployed writer may differ. Validation, schema and seeding are outside the clocks.

| Path | Publish only | Git through commit | First reads | Total, 35 | Initial 6 total | Updates 29 total |
|---|---:|---:|---:|---:|---:|---:|
| #121 rows | 22.45 | 51.54 | 1.46 | 53.00 | 26.12 | 26.88 |
| #122 full | 6.04 | 32.50 | 5.62 | 38.11 | 15.50 | 22.61 |
| Patched full | 6.04 | 32.50 | 2.59 | 35.09 | 14.39 | 20.70 |
| New edge reader | 6.04 | 32.50 | 1.54 | 34.04 | 14.14 | 19.90 |
| Edge reader across revisions | 6.04 | 32.50 | 1.13 | 33.63 | 14.15 | 19.48 |

Patched full saved 3.03 s over #122, a 1.09× change end to end. Even a free reader would cap improvement over #122 at 1.17× on this run.

### First-answer median by window, ms

| Window | Revisions | #121 rows | #122 full | Patched full | New edge reader | Edge reader across revisions |
|---|---:|---:|---:|---:|---:|---:|
| helpers | 12 | 28.92 | 71.81 | 43.56 | 29.15 | 22.14 |
| hono | 9 | 35.43 | 95.88 | 54.31 | 32.46 | 23.72 |
| zod | 5 | 44.25 | 210.87 | 94.97 | 44.69 | 43.12 |
| typescript | 3 | 34.60 | 282.58 | 124.51 | 94.15 | 43.06 |
| kubernetes | 3 | 33.28 | 53.83 | 30.86 | 25.05 | 23.26 |
| guava | 3 | 51.01 | 220.97 | 111.96 | 41.05 | 37.32 |

## Reuse and warm queries

| 29 updates | Segment payload bytes | Objects incl. manifests | SQL + native reads | First p50, ms | First p95, ms |
|---|---:|---:|---:|---:|---:|
| #122 full | 5,485,372 | 953 | 87 | 94.03 | 328.90 |
| Patched full | 5,485,372 | 953 | 87 | 54.31 | 196.46 |
| New edge reader | 3,022,196 | 645 | 87 | 30.89 | 102.60 |
| Edge reader across revisions | 1,044,992 | 145 | 84 | 23.90 | 54.30 |
| Reopen unchanged root | 110,540 | 29 | 58 | 16.27 | 29.81 |

Skipping bodies removed 44.9% of returned encoded segment bytes on updates. Reusing unchanged graph and site pairs removed a further 65.4% relative to a new edge reader. Bytes include manifests and exclude keys, registry, framing and billing overhead.

Warm p95 in milliseconds after dropping iteration zero, 114 probes per cell. These terminal probes use a different declaration from the high-fan-in first query. A dash means the API has no such operation.

| Operation | #121 | #122 | Patched full | Edge session |
|---|---:|---:|---:|---:|
| callers | 42.528 | 0.296 | 0.224 | 0.136 |
| outgoing | 38.071 | 0.177 | 0.141 | 0.080 |
| exact | 0.639 | 0.655 | 0.438 | — |
| ranked | 12.488 | 11.355 | 10.834 | — |

## SQLite-only experiment

Median milliseconds for six measured loads of predecoded graph and site tuples per initial Git window. One warmup, rotating order. The middle arm changes only foreign-key validation in #122 to a final sweep. The patch also batches inserts and shares row validation with the edge reader. These timings exclude downloads, decoding, bodies and publication.

| Window | #122 | Final FK sweep | Sweep and batching |
|---|---:|---:|---:|
| helpers | 14.41 | 9.99 | 9.26 |
| hono | 32.97 | 17.16 | 13.85 |
| zod | 108.62 | 34.22 | 25.96 |
| typescript | 172.02 | 77.93 | 50.64 |
| kubernetes | 5.25 | 6.70 | 5.08 |
| guava | 142.79 | 42.54 | 40.44 |

The final sweep accounted for most of the improvement on Guava, Zod and TypeScript. On Kubernetes, the smallest graph, the sweep alone cost more than the baseline. Batching recovered that difference.

## Why the two APIs differ

The full path uses native scoped key reads with SQL fallback, ordered multi-row SQLite inserts and a final foreign-key check. It keeps manifest order for search ties. Mutating a live SQLite image could change results for a pinned reader. Replacing node rows can cascade-delete edges owned by unchanged callers. Cloning and repairing a second database would also have to reproduce row order and text indexes. This patch leaves full hydration independent per open.

The optional edge reader projects each file into two local adjacency maps. It keys reuse by path and both graph and site digests inside one repository session. On refresh it reads a fresh head and manifest, rebuilds changed owners, removes deleted owners, checks every target against the new node set and replaces the cache only after validation. Each handle retains its own projections. A v1 manifest cannot identify every caller of a target. A cold reader therefore requests all graph and site objects together. It skips bodies, FTS and retry storage. Cache hits trust previously verified immutable content and do not check subsequent damage to the server copy. Drop the session to force a cold read. Use full snapshots for complete source validation.

## Reading the measurements

The [CSV](revisions.csv) contains one paired observation per Git revision. Step 0 starts a window. The writer columns include ingestion through publication. The other time columns measure open through first incoming result. Use `rows` for #121, `eager` for #122, `full` for patched full, `edges` for a new edge reader, `successor` for the reader retained across revisions, and `repin` for an immediate same-root reopen. Each byte column includes the manifest and returned segment payloads.

Alternate the two writers within each window. For each segment publication, rotate the order of the original, patched full, fresh edge and session reads. Measure the same-root reopen last. For the Git-to-first-result totals, sum each first answer and its writer time across the 35 rows. Pair the row reader with the row writer and all other readers with the segment writer. Use nearest-rank percentiles. Exclude the same-root diagnostic from journey totals.

## Evidence and limits

- [#121](https://github.com/cloudspannerecosystem/spannercg/pull/121) at `8771a8625547b572ea481b484a3ab90c4f22ff1c` and [#122](https://github.com/cloudspannerecosystem/spannercg/pull/122) at `7783face3411a17d3f83f5be607a33d8dcade6ea`. Node 24.24.0 and SQLite 3.54.1. The reader change starts at #122.
- Both published formats matched their writers and clean rebuilds on all 35 revisions. All 521 ordered probes agreed where supported. Both edge variants matched #122 in both directions for 12,791 node-revisions. The harness rechecked old handles after updates and verified all 49,988 neighboring sentinels. This checks storage parity. Compiler recall remains unmeasured.
- 89 tests passed across eight suites including corruption, takeover, same-SHA policy changes, relocation, query-only mode, cache invalidation and failed refresh. Two incomplete runs stopped under memory pressure. Their observations are excluded. The completed run capped V8 old space at 1,536 MiB and requested GC outside timed intervals.
- One loopback emulator replay, six small windows from five real histories. Only six segment scopes. The remaining 49,994 scopes used rows. Reader-cold means a fresh application reader in a running Node process. The OS, SDK and server caches were not flushed. No hosted requests, billing measurements or production latency claims.
