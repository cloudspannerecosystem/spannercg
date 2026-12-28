# Goal: run SpannerCG on native PostgreSQL

SpannerCG keeps a code knowledge graph in a remote database and serves it to AI agents over MCP. Until now the remote database had to be Cloud Spanner (or Spanner Omni). The goal of this work is to let SpannerCG run, end to end, on a plain PostgreSQL 15+ server (RDS, Aurora PostgreSQL, Cloud SQL, self-hosted, a container), so a team can host it outside GCP, AWS first.

"End to end" means: `index` and `sync` write a graph to PostgreSQL, the registry and job ledger live there too, `serve` attaches to it by repo identity, and `explore`, search, and the graph-query tools return what they return on SQLite and Spanner.

This document is the single low-level design for all of it: what the code does, why each choice was made, which source files changed, and what each test proves. It replaces the earlier per-phase plan and result documents (they remain in git history).

Branch: `feat/postgres-backend`. Status: **experimental**. Everything below is implemented and tested except the items in [section 14](#14-known-gaps-and-roadmap). Native search and the closure timeout fallback are described in sections 7.3 and 7.4.

---

## 1. Scope and non-goals

In scope
- A `PostgresStore` graph backend, a PostgreSQL registry, and a PostgreSQL job ledger, behind engine-neutral interfaces.
- Writer side (`index`, `sync`, stateless sync, SCIP refresh, sharded and multi-process push) and reader side (`serve`, attach, repo router, cross-repo lookup) on PostgreSQL.
- Spanner behavior unchanged. Spanner users see no difference.

Out of scope
- Provisioning (Terraform for AWS, networking, IAM database auth). Operators choose VPN, PrivateLink, a bastion, or SSM to reach the database.
- A lowest-common-denominator SQL subset. This targets native PostgreSQL 15+ and uses its features.
- Neptune and Aurora DSQL, both evaluated and rejected (section 2).
- Wiring `memory-mirror.ts` (dead code, nothing imports it).

## 2. Why native PostgreSQL

| Option | Verdict | Reason |
|---|---|---|
| Native PostgreSQL 15+ | Chosen | The graph is relational (nodes, edges, refs). It runs on RDS, Aurora, Cloud SQL, other clouds, on-prem, and in a local container. |
| Neptune | Rejected | Data is mostly relational, search is not built in, AWS-only. |
| Aurora DSQL | Rejected as primary | Search gaps and transaction row limits would have forced a subset design. |

## 3. Architecture

```
 MCP tools / CLI / extraction / resolution        (unchanged, engine-neutral)
            │
   GraphStore (read seam)   WriteSink   HydrationSource   TraversalOps     src/storage/remote-graph.ts
   IRegistryStore           IJobLedger                                     src/storage/registry.ts
            │
   src/storage/factory.ts   ← the only runtime importer of concrete stores
      ┌─────┴───────────────────────────┐
  Spanner family                  PostgreSQL family
  SpannerStore                    PostgresStore            src/db/postgres-store.ts
  RegistryStore, JobLedger        PostgresRegistryStore    src/registry/postgres-registry-store.ts
                                  PgJobLedger              src/registry/postgres-job-ledger.ts
                                       │
                              PgPool / withTxn / withPgRetry   src/db/postgres-client.ts  (only importer of `pg`)
```

Two facts about the existing code shaped the design:
1. The read seam `GraphStore` covers about 36 of `SpannerStore`'s roughly 70 public methods. Writing, hydration, the writer fence, and the nine `gql*` traversal operations were reached through the concrete class. So new seams were needed, not just a second `GraphStore`.
2. `BatchingStore` rejects `gql*` calls if the inner store lacks them, so a second backend must implement all nine or fail at request time.

### 3.1 The seams (`src/storage/`)

- `remote-graph.ts`: `WriteSink`, `HydrationSource`, `TraversalOps`, and `RemoteGraphStore = Omit<SpannerStore, EngineSpecific> & { dropGraph() }`. They are derived from `SpannerStore` with `Pick`/`Omit`, so they cannot drift from it. `RemoteBackendConfig = SpannerBackendConfig | PostgresBackendConfig`.
- `registry.ts`: `IRegistryStore`, `IJobLedger`, derived the same way from `RegistryStore` and `JobLedger`.
- `conformance.ts`: compile-time assertions that the Spanner classes and the PostgreSQL classes satisfy the contracts. (Checked that an impossible assertion fails `tsc`.)
- `errors.ts`: `isNotFound`, `isAlreadyExists`, `backendCodeOf`. They keep the exact old Spanner gRPC-code semantics (5 and 6) and also recognize mapped PostgreSQL errors through a `grpcCode` field. They replaced raw `5`/`6` checks in `spanner-push.ts`, `drop-repo.ts`, and `bin/codegraph.ts`. `setup/wizard.ts` was left alone because its old check read only `err.code`, and the helper (`grpcCode ?? code`) would not be strictly identical.
- `factory.ts`: `openGraphStore`, `createGraphStore`, `openOrCreateGraphStore`, `graphNameOf(cfg)`, `openOrCreateRegistry(target) → {store, ledger}`, `openRegistryReader(target)`. It imports `PostgresStore` **statically** (a lazy `require` of a `.ts` file does not resolve under vitest). The `pg` driver itself is still loaded lazily inside `postgres-client.ts`, so Spanner-only runs never load it.
- `registry/ledger-rules.ts`: the pure decisions extracted from `JobLedger` (`classifyActiveJob`, `isFenced`, `artifactBlocksClaim`, `nextWriterEpoch`). `JobLedger` now calls them and is otherwise untouched; `PgJobLedger` calls the same functions. One rules module, two transaction implementations, which is why the Spanner ledger was not rewritten.

Architecture guards (`__tests__/architecture-guards.test.ts`, each shown to fail on a violation):
1. `src/storage/` imports no database driver, and only `factory.ts` imports a concrete store at runtime.
2. Only `src/db/postgres-client.ts` imports `pg` or `pg-copy-streams`.
3. PostgreSQL source files obey PgBouncer transaction-pooling rules: no session `SET` (only `SET LOCAL`), no `set_config()`, no session advisory locks, no `LISTEN`, no `PREPARE`, no named statements.

## 4. Engine selection and configuration

Engine selection is environment first, then the machine config (`config.json`, written by `setup`/`connect`). Precedence in `isPgSelected`: `SPANNERCG_BACKEND`, then `SPANNERCG_PG_URL`/`_HOST`, then Spanner variables (mean "not PostgreSQL"), then `engine: "postgres"` in the machine config. `machinePg(env)` reads the config only for `process.env` or an env that carries `XDG_CONFIG_HOME`/`APPDATA`, so unit tests with synthetic `{}` environments stay hermetic. See section 4.1 for the config shape.

| Variable | Meaning |
|---|---|
| `SPANNERCG_BACKEND=postgres` (or `postgresql`, `pg`) | Force PostgreSQL. Any other non-empty value forces the non-PostgreSQL path. |
| `SPANNERCG_PG_URL` | `postgres://user:pass@host:port/db?sslmode=...`. Selects PostgreSQL if `SPANNERCG_BACKEND` is unset. |
| `SPANNERCG_PG_HOST`, `_PORT`, `_DATABASE`, `_USER`, `_SSLMODE`, `_SSL_CA` | Component form. `sslmode` is `disable`, `require` (default), or `verify-full` (`verify-ca` maps to `verify-full`; `prefer`/`allow` map to `require`). |
| `SPANNERCG_PG_PASSWORD` / `PGPASSWORD` | Password. Precedence: these, then the password embedded in `SPANNERCG_PG_URL`. |
| `SPANNERCG_PG_REGISTRY_SCHEMA` | Registry schema, default `codegraph_registry`. |
| `SPANNERCG_PG_SCHEMA` | Pin the graph schema for a process (writer pin). |
| `SPANNERCG_SKIP_PG_PREFLIGHT=1` | Skip the preflight probe. |
| `SPANNERCG_NO_SEARCH_SHIM=1`, `SPANNERCG_SHIM_MAX_NODES` | Search shim controls (section 7.3). |
| `SPANNERCG_PG_PUSH_CONN_BUDGET`, `SPANNERCG_PG_POOL_MAX` | Push connection budget and per-worker pool cap (section 9.3). |
| `SPANNERCG_PG_GQL_TIMEOUT_MS`, `SPANNERCG_PG_FLOW_MAX_VISITED`, `SPANNERCG_DELETE_CONCURRENCY` | Traversal timeout (default 30 s), flow visited cap (default 500k), delete concurrency (default 6). |

`src/db/pg-config.ts`:
- `PgConnectionProfile` = host, port, database, user, sslmode, sslRootCert, registrySchema. It never carries a password; the password is resolved from the environment at connection time, and `redactPgUrl`/`redactSecret` scrub it from logs and errors.
- `PostgresBackendConfig = { engine: 'postgres', profile, schema }` addresses one graph. `PgRegistryBackendConfig = { engine: 'postgres', profile, repoId }` addresses the registry. The two guards `isPostgresBackendConfig` (requires a string `schema`) and `isPgRegistryTarget` (requires a string `repoId`) each require their own discriminating field. Before this was fixed, a registry target matched the graph guard and the registry opened as Spanner.
- Identifiers are validated (`assertPgIdentifier`) and quoted (`quotePgIdent`) before reaching SQL.
- **Graph schema per repo**: the pin `SPANNERCG_PG_SCHEMA`, else `defaultPgSchemaId(repoId)`, else the registry's recorded `graph_database`. `defaultPgSchemaId` gives `cg_<id>` when the repo id is already a plain `[a-z0-9_]` name that fits; anything lossy (slashes, upper case) or over 63 bytes is slugged and gets `_` + 8 hex of sha256, so `a/b` and `a-b` cannot collide.

### 4.1 Machine config, roles, and `setup`/`connect`

**Config.** `engine: "postgres"` plus `postgres: {host, port, database, user, sslmode, sslRootCert, registrySchema}` in the machine config. There is deliberately no password field: `parsePostgresFields` ignores a hand-edited `password` key and the writer never emits one (file mode 0600). Writing the PostgreSQL profile (`writePostgresProfile`) deletes `backend/project/instance/endpoint/registryDatabase`; writing Spanner coordinates deletes `engine/postgres`, so the two can never both be live.

**Roles (`src/db/pg-roles.ts`).** NOLOGIN group roles `cg_reader` (CONNECT; USAGE and SELECT on the registry and every graph schema) and `cg_writer` (member of `cg_reader`; CREATE on the database; INSERT/UPDATE/DELETE; owner of schemas and tables). People and services are LOGIN roles that are members. `ensurePgRoles` is idempotent (a 42710 race guard on creation), grants the registry and every discovered graph schema (`listPgGraphSchemas`: schemas holding `nodes`, `edges` and `project_metadata`), and tries an ownership transfer. `grantPgSchemaToRoles` runs when `PostgresStore.create` or `PostgresRegistryStore.openOrCreate` created a schema, only if both roles exist, best effort and silent, so a new repo is readable immediately. Not a security boundary beyond ordinary PostgreSQL privileges: a login with `cg_writer` can write every graph.

**`setup` and `connect` (`src/setup/postgres.ts`).** One engine, injected effects (prompter, preflight, bootstrap, roles, probe, writer), so tests drive it with fakes. The CLI intercepts `setup` and `connect` when `validatePgSetupFlags` says the request is about PostgreSQL (`--backend postgres|postgresql|pg` or any `--pg-*`, `--registry-schema`, `--create-roles` flag); otherwise the Spanner flow runs unchanged and its messages are byte-identical. Mixing with Spanner flags, or `--pg-url` with the individual flags, is rejected.
- Coordinates come from flags, else the saved config, else prompts (non-interactive when `--pg-url`/`--pg-host` is given or stdin is not a TTY).
- The password comes from the environment only. One in the URL is used for the run, announced as not saved, and never echoed or persisted.
- Preflight runs before any write; an unreachable server writes nothing.
- `setup`: needs CREATE on the database, bootstraps the registry, with `--create-roles` creates roles and prints the `GRANT` lines; a login without CREATEROLE gets a typed message and nothing is saved.
- `connect`: runs the real read path (`probePgRegistry` lists the registry) and maps 28P01 to the password remedy, 42501 to the exact `GRANT cg_reader TO "<user>"`, 3F000/42P01 to "no registry", connection errors to the network/SSL hint. Nothing is saved on failure. Provisions nothing.

### 4.3 `status`, the dashboard and `drop-repo` on PostgreSQL

- `portal/collect.ts` gained `collectPortalDataPg` (registry schema plus one `PostgresStore` per repo, same `PortalData` shape; both adapters share `sampleFromStore`). `InstanceSummary.backend` can be `postgres`; the text and HTML renderers print the PostgreSQL label and "PostgreSQL:" location instead of the Spanner/GCP lines. Spanner rendering is unchanged (the `isOmniConfig` checks became the equivalent `backend === 'omni'`).
- `status`, `status --json`, `status --repo`, and `status --dashboard` (search, suggest, file view and graph all run against `PostgresStore`) resolve the engine like every other command.
- `drop-repo` opens `PostgresRegistryStore` and uses the already engine-neutral `planDropRepo`/`executeDropRepo` (graph schema dropped before its registry row; the Omni zombie-burn loop stays Spanner-only). Repeating it is harmless.
- Tool handlers answer a PostgreSQL outage (connection, transient, missing schema/table, rejected credentials) **success-shaped** with PostgreSQL wording, like `SpannerBackendError`; found by the ported failure matrix (F7: a repo dropped while its handle was warm returned `isError`).

### 4.2 IAM database authentication (`src/db/pg-iam.ts`)

`PgConnectionProfile` gained `auth?: 'password' | 'iam'` and `awsRegion?` (env `SPANNERCG_PG_AUTH`, `SPANNERCG_PG_AWS_REGION`; config `postgres.auth`/`awsRegion`; CLI `--pg-auth`, `--pg-aws-region`). With `auth: 'iam'`, `PgPool` passes node-postgres an async password function: `createIamTokenProvider` builds an `@aws-sdk/rds-signer` `Signer` lazily on first use, mints a token (15-minute validity) and caches it for 10 minutes; concurrent connections share one in-flight signature, a failure is explained (credentials, `rds-db:connect`) and not cached. The latest token is remembered by the pool so error text is scrubbed of it. The region is explicit, else `AWS_REGION`/`AWS_DEFAULT_REGION`, else parsed from an `*.<region>.rds.amazonaws.com` host.
- `@aws-sdk/rds-signer` is an **optional peer dependency**, `require`d only in `pg-iam.ts`; a missing package gives an install hint.
- `resolvePgProfile` rejects `sslmode=disable` with IAM and drops any password. `serializePgWorkerProfile` carries `auth`/`awsRegion` (never a token), and each forked push worker mints its own tokens from the AWS environment it inherits, so a long push survives token expiry.
- `setup`/`connect --pg-auth iam` use no password, say so, and map a login failure to the AWS remedy.
- **Not verified against real RDS/Aurora.** Tests replace the signer with a fake that returns a real login's password, which exercises the production pool path (async password function, per-connection minting, caching, scrubbing, stores working through it).

## 5. Connection layer (`src/db/postgres-client.ts`)

- **Lazy `pg` load** (`loadPgModule`), replaceable in tests (`__setPgModuleForTests`).
- **Type parsing** (spike test T1): `int8` is returned by `pg` as a string. Each pool installs its own `getTypeParser`: `int8` to `Number`, throwing `RangeError` beyond 2^53; `timestamptz` to an ISO string. Per pool, not global, so other code in the process is unaffected.
- **Error mapping** (`mapPgError`): wraps the driver error as `PgBackendError` with `sqlstate`, `transient`, and `connection` flags. A `grpcCode` of 5 (not found) is set for SQLSTATE 3F000, 42P01, 3D000, and 6 (already exists) for 23505, 42P06, 42P07, so `isNotFound`/`isAlreadyExists` work unchanged. The password is redacted from messages. Transient codes: 40001, 40P01, 57P01-03, 53300, 55P03, and class 08; a connection-class failure also covers ECONNRESET, EPIPE, ETIMEDOUT, ECONNREFUSED and "connection terminated" messages.
- **Retry** (`withPgRetry`): for idempotent work only. Up to 4 attempts, jittered exponential backoff, on transient errors. Ledger code does **not** use the default: after a lost COMMIT acknowledgement the outcome is unknown, so ledger transactions retry only when the code proves the transaction rolled back (`isRolledBackPgCode`: 40001, 40P01).
- **Transactions** (`PgPool.withTxn`): `BEGIN ISOLATION LEVEL READ COMMITTED` (optionally `READ ONLY`), `SET LOCAL statement_timeout`, COMMIT, ROLLBACK. `PgTxnAbort(value)` rolls back and returns a value (used for "guard said no"). A connection that failed at the connection level is destroyed rather than returned to the pool.
- **PgBouncer safety**: session `SET search_path` is banned. The spike measured 105 of 200 reads wrong or failing through PgBouncer in transaction pooling mode, versus 0 of 200 direct. Every statement uses schema-qualified names; only `SET LOCAL` appears, inside a transaction. The architecture guard enforces it.
- **TLS** is built from the profile (`sslConfig`): `disable`, `require` (no certificate verification), `verify-full` (with optional CA file).

Schema bootstrap (`src/db/pg-schema.ts`): `bootstrapPgSchema(pool, schema, component, version, ddl)` runs in one transaction under `pg_advisory_xact_lock(hashtext('spannercg:<schema>'))`, creates the schema, checks `schema_versions`, and applies the DDL only when the stored version is older. The transaction-scoped advisory lock is PgBouncer-safe (a session lock is not). It is idempotent and safe under concurrent callers. `pgSchemaReady` is a read-only probe. `grantPgReader` grants read access to a role.

Preflight (`src/db/pg-preflight.ts`): checks connectivity, server version is at least 15, `CREATE` privilege on the database, and whether the schema exists and already carries a graph (`project_metadata` has a `schema_version` key). `pgConnectionHint` turns failures into actionable text. Authentication failures are classified by message first, because PgBouncer reports a bad password as `08P01 "SASL authentication failed"` rather than `28P01`; without that, a wrong password looked like "cannot reach the server".

## 6. Schema design

All DDL: `src/db/schema.postgres.sql` (graph) and `src/registry/schema.registry.postgres.sql` (registry). Both are copied into `dist/` by `copy-assets`. One schema per repo for the graph; one shared registry schema.

### 6.1 Graph tables

`files`, `file_contents` (cascades from `files`), `nodes`, `edges`, `unresolved_refs`, `name_segment_vocab`, `project_metadata`, `schema_versions`. Index set: `nodes(name)`, `nodes(qualified_name)`, `nodes(file_path, start_line)`, `nodes(name_lower)`, `edges(target, kind) INCLUDE (source, line_key, col_key)`, `unresolved_refs(file_path)`, and a partial index `unresolved_refs(name_tail) WHERE status='failed'`. Primary keys: `nodes(id)`, `edges(source, target, kind, line_key, col_key)`, `files(path)`.

### 6.2 Rules and the evidence behind each

| Rule | Why (measured in the spike unless noted) |
|---|---|
| `COLLATE "C"` on every key and ordering column | `COLLATE "C"` equals UTF-8 byte order; the default collation does not, and JS `<` differs from byte order above U+FFFF. SpannerCG relies on a canonical edge ordering contract, so byte order is required. The parity suite carries a byte-order fixture (emoji, U+E000, U+FF5E). |
| `name_lower` is a plain column written by the client with JS `toLowerCase()`, indexed `COLLATE "C"` | `lower(x COLLATE "C")` matched JS on only 3 of 9 non-ASCII samples (ASCII-only). Lookups already use `toLowerCase()`, so the client writes the same function. |
| Indexed text clamped to 2000 bytes (names, qualified names, paths) | The btree row limit is 2704 bytes; text of 2700 fails with 54000. `INCLUDE` columns count toward it. 2000 leaves margin. (Spanner uses 4000 for qualified names.) |
| `edges.source REFERENCES nodes ON DELETE CASCADE` | Analogue of Spanner's interleave: an edge whose source is missing is rejected; deleting a node removes its outgoing edges. Verified by test. |
| **No foreign key on `edges.target`** | Even `DEFERRABLE INITIALLY DEFERRED` rejects at commit an edge whose target is not there yet (23503). The slab push (`spanner-push.ts:312-314`) writes edges per slab and states targets are not enforced, and sharded workers push disjoint files, so edges routinely land before their targets. A foreign key would need a two-pass push and a fully ordered multi-process push. It also cost 15 to 30 percent on insert at 1M edges. Integrity stays in the push pipeline, as on Spanner. |
| Keyset pagination, never OFFSET or cursors | 2M rows scan in 10 to 11 s (about 190k rows/s) direct and through PgBouncer with 20k-row pages. No long transaction, PgBouncer-safe. |
| One schema per repo, dropped before its registry row | Isolation and cheap removal. `dropGraph` is `DROP SCHEMA IF EXISTS … CASCADE`, so a second drop is a no-op, not an error. |
| `unresolved_refs.ref_id uuid`, with a per-tuple duplicate ordinal when building ids | Repeated identical references stay distinct rows without colliding. |
| NUL (U+0000) policy | PostgreSQL text cannot hold NUL. NUL is stripped from node text, refs, and metadata JSON (`noNul`). A file body containing NUL is **not stored at all** (never altered), so a stored body is exact or absent and the source provider falls back to disk. |

### 6.3 Registry tables

`repos` (repo id, remote, branch, `graph_database` = the graph schema name for this engine, languages `text[]`, head sha, extractor version, `artifact_policy`, `writer_epoch`, `active_job_id`, `updated_at`), `registry_files`, `symbol_defs`, `symbol_refs` (with `defs_by_symbol` and `refs_by_symbol` covering indexes for cross-repo lookup by `symbol_hash bytea`), `index_jobs`, `job_planned_files`, `job_events`, `schema_versions`. Child tables cascade from `repos`/`index_jobs`. Timestamps use `clock_timestamp()` (wall time inside a transaction), which the heartbeat age arithmetic needs.

## 7. `PostgresStore` (`src/db/postgres-store.ts`)

`PostgresStore` implements `RemoteGraphStore`: open/create/openOrCreate, `dropGraph`, `close`, all `GraphStore` reads, the write sink, hydration, writer fence, and the nine `gql*` operations. Row types and mappers live in `src/db/remote-rows.ts`, a pure move out of `spanner-store.ts` shared by both engines (checked line by line; Spanner behavior unchanged).

### 7.1 Reads

Point and batch lookups by id, name, lower name, qualified name, file; incoming and outgoing edges with kind filters; neighbor joins (`getEdgesAndNeighbors`); `findEdgesBetweenNodes`; file records and stored bodies; SCIP coverage probes; stats, top call targets, dominant file, routing manifest, unresolved-ref counts; vocabulary queries (`getSegmentNameCounts`, co-occurrence, names for a segment). Large `IN` lists use `= ANY($1::text[])`. Result ordering follows the same canonical order as SQLite, enforced by `COLLATE "C"` plus explicit `ORDER BY`. Derived values (stats, dominant file, name cache) are memoized and cleared by `invalidate()` on every write.

### 7.2 Writes

- **Unit of work**: `storeFileBundles(bundles)` writes in groups of up to 200 files per transaction (`BUNDLES_PER_TXN`), statements of up to 2000 rows (`WRITE_CHUNK`), via `INSERT … SELECT * FROM unnest($1::t[], …) ORDER BY 1 ON CONFLICT … DO UPDATE`.
- **Order inside the transaction**: nodes, vocabulary, refs, edges, then the `files` marker row last. The group is atomic, so a crash leaves all or none of a group. The marker-last order is kept as belt and braces, because `files` is what the planner reads to decide a file is done.
- **Idempotent upserts**: every `DO UPDATE` carries `WHERE (cols) IS DISTINCT FROM (EXCLUDED.cols)` with `updated_at` excluded, so an unchanged re-push writes **no new tuples** (verified through `ctid`/`xmin`).
- **Deadlock avoidance**: each statement's `unnest` rows are sorted (`ORDER BY 1, 2, …` on the primary key), so concurrent writers take row locks in a consistent order. Measured: 0 server-detected deadlocks (`pg_stat_database.deadlocks`) with six concurrent writers on overlapping vocabulary rows, on PG 15 direct and behind PgBouncer. `withPgRetry` still covers 40P01.
- **Client-side dedupe** inside each batch (`dedupeLast`) by node id, vocabulary pair, ref id, edge identity, and file path. Without it, one statement hitting the same key twice fails with SQLSTATE 21000.
- **`deleteFiles(paths)`**: in chunks of 500 paths, one transaction per chunk, run on the pool with bounded concurrency (default 6): incoming edges to the files' nodes, refs, nodes (outgoing edges cascade), then `files` (bodies cascade). The deletes are idempotent, so a deadlock between chunks sharing a cross-chunk edge is retried.
- `insertEdges`, `getUnresolvedRefs`, `deleteRefsByIds`, `markRefsFailedByIds`, `putFileContents` (bodies, hash-checked) complete the sink.
- `dumpGraphForVerification()` returns canonical sorted node and edge lines for byte comparison with SQLite (a subquery with `COLLATE "C"` and `NULLS FIRST`, matching SQLite ordering; an earlier version used an alias inside an expression and raised "column src does not exist").

### 7.3 Search

- **The in-memory `SearchShim` answers search at every repo size.** It is the same FTS5-backed index attach mode already uses for Spanner, built from a keyset scan of `nodes` (`startSearchShim`, `fetchAllNodeRows`, pages of 5000), so results are identical to SQLite. It is rebuilt after any write (`invalidate`).
- `SPANNERCG_SHIM_MAX_NODES` (default 500,000) only triggers a **warning** above the threshold. The shim is never switched off by size, which is the owner's decision (explore output must be identical to SQLite at every size). *Correction to the earlier plan text:* the plan said that above the threshold the shim would stream into a temp-file SQLite index. The implementation builds the same in-memory index and warns; startup time and memory grow with node count. Streaming to a temp file was not built.
- If the build throws, the store logs the reason and falls back to server-side search.
- **Native fallback search** (`SPANNERCG_NO_SEARCH_SHIM=1`, or no FTS5 runtime). `searchNodes` runs the same pipeline as Spanner and SQLite: parse `kind:`/`lang:`/`path:`/`name:` filters, **full-text stage**, then `LIKE` (only if the full-text stage found nothing), then fuzzy edit distance, then the exact-name supplement, then the shared rescoring (`kindBonus`, `scorePathRelevance`, `nameMatchBonus`), then the hard path/name filters. Only the first stage is new:
  - Query terms are sanitized exactly like the FTS5 path (`::` becomes a space; quotes, `*`, `()`, `:`, `^`, `|`, `&`, `-` are removed; `AND`/`OR`/`NOT`/`NEAR` dropped; at most 12 terms), each becomes a quoted prefix lexeme (`'term':*`, with `'` and `\` doubled) through `to_tsquery('simple', …)`, and the terms are OR-ed with `||`. All values are bound parameters; the tsquery text is never interpolated.
  - The match predicate is `vector @@ query OR name_lower LIKE '%query%'` (the substring leg plays the role of Spanner's n-gram leg). `ts_rank` with weights name 20 : qualified name 5 : signature 2 : docstring 1 (`{0.05, 0.1, 0.25, 1.0}` in D,C,B,A order) times `PG_FTS_SCORE_SCALE` (8) is the raw score; substring-only hits rank 0 and are ordered after token hits, then rescoring differentiates them. Candidate pool is `max(limit*5, 100)`, as in FTS5.
  - **The tsvector** is `setweight(to_tsvector('simple', …))` over `name`, `left(qualified_name, 2000)`, `left(signature, 5000)`, `left(docstring, 20000)`, concatenated (`PG_FTS_VECTOR_SQL` in `pg-schema.ts`, used verbatim for both the index and the query so the planner can use it). **Every value is first split on non-alphanumeric characters** (`regexp_replace(x, '[^[:alnum:]]+', ' ', 'g')`), as FTS5's unicode61 tokenizer does. Without this, PostgreSQL's default parser keeps `src/api/token0.ts` as one file-path lexeme and a prefix query for `token` never matches it; qualified names carry the file path, so this was the dominant source of disagreement with the shim (multi-word golden queries scored 0.6 before the fix and 0.99 after). `camelCase` names stay one lowercase lexeme, as in FTS5 and Spanner.
  - **Indexes** (`ensurePgSearchIndexes`, run by the writer in `PostgresStore.create/openOrCreate`, idempotent, race-safe): `idx_nodes_fts` (GIN on the tsvector expression) recorded as `schema_versions` component `search`; and, when `pg_trgm` is installed or creatable (`CREATE EXTENSION IF NOT EXISTS pg_trgm`, a trusted extension on RDS, Aurora and Cloud SQL), `idx_nodes_name_trgm` (GIN `gin_trgm_ops` on `name_lower`) recorded as `search-trgm`. Neither is needed for correctness: without them the same queries run as scans, and a failure to create them is logged once (full-text) or silent (trigram) and never fails open or push. A graph created before this step gains both on its next writer open; the one-time build blocks writes to `nodes` while it runs. Readers never create anything.
  - A query the tsquery parser rejects returns no rows from this stage and falls through to `LIKE`, the same contract as the FTS5 path.
  - **Measured agreement with the shim** (golden set of 35 queries over a 2,500-node Zipf-skewed synthetic graph: single words common to selective, identifiers, 2 to 3 words, prefixes, `snake_case`): tie-aware top-10 value 0.993 (each native hit weighted by the score the shim gives that node, divided by the shim's own top-10 total), 0.88 identical ids. Ties are common (same kind, similar paths), so identical ids is the wrong yardstick; the scale factor is flat between 3 and 16. `ts_rank` has no IDF, unlike bm25, so rare-term weighting differs; the shared bonuses dominate final order.
- Spike notes still true: tsvector errors above 1 MB (hence `left()`); `pg_trgm` availability on a managed service is unverified here.

### 7.4 The nine `gql*` traversal operations

All nine exist; `BatchingStore` no longer rejects.

| Operation | Implementation |
|---|---|
| `gqlNeighborhoodIds`, `gqlNeighborhoodIdsMulti` | One six-leg `UNION` over `edges` and `nodes` (out, in, out-out, in-in, out-in, in-out), degrading to the anchors on error like the per-leg catch it replaces. |
| `gqlDirectedClosureIds` | `WITH RECURSIVE r(id, d)` with a depth bound, in a read-only transaction with `statement_timeout` (`SPANNERCG_PG_GQL_TIMEOUT_MS`, default 30 s). `UNION` (not `UNION ALL`) over `(id, depth)` bounds the work at nodes times depth and ends cycles. **On SQLSTATE 57014 (the timeout) it degrades to a level-batched BFS** (`closureBfs`: one bounded query per hop, visited cap `SPANNERCG_PG_FLOW_MAX_VISITED`) that returns the same set, so a dense hub slows the answer down instead of failing it; `closureFallbacks` counts the degradations. Any other error is rethrown. |
| `gqlFlowWitnesses`, `gqlFlowWitnessesMulti` | Client-side level-batched BFS over `calls` edges, at most 7 hops and a visited cap (`SPANNERCG_PG_FLOW_MAX_VISITED`), one batched query per depth for all active seeds. |
| `gqlSupertypeImplCounts`, `gqlImplementerCounts` | Aggregates over `implements`/`extends` edges. |
| `gqlSynthEdges`, `gqlHeuristicTouchIds` | Heuristic-provenance edge selects with deterministic ordering and a limit. |

**Flow witnesses stay a client-side BFS, deliberately.** A recursive CTE cannot keep a global visited set (PostgreSQL's `CYCLE` clause is per path), so it must enumerate every simple path up to the hop limit. Measured on 20,000 nodes, fan-out 8, `calls` edges, one seed, five sinks, 7-hop limit: the level-batched BFS took 69 to 77 ms; the path-enumerating CTE took 3,079 ms for the same five sinks and grows exponentially with fan-out and depth. The CTE is faster to write and slower to run, so it was not shipped.

### 7.5 Metadata and the writer fence

- `casMetadata(key, next, allow)`: compare-and-set in one transaction. It inserts the real next value with `ON CONFLICT DO NOTHING` first; if it inserted, its own uncommitted row holds the key lock and `allow(null)` decides (reject rolls back and the row vanishes); otherwise the existing row is locked `FOR UPDATE` and `allow(current)` decides. Racing calls serialize on the key and exactly one `allow(old)` view wins.
- `stampMetadataAtomic(entries, guard?)`: atomic multi-key upsert (keys sorted for lock order), optionally guarded by a predicate over another key read `FOR SHARE`, so a concurrent `casMetadata` on that key waits for this transaction.

## 8. Registry and job ledger

### 8.1 `PostgresRegistryStore`
Implements `IRegistryStore`: `ensureRepo`, `getRepo`, `listRepos`, `getRepoHeadSha`, `listRecentJobs`, `getJobEvents`, `getRegistryFiles`, `getExistingSymbolKeys`, `pushFileBundles` (file fingerprints, symbol defs, symbol refs), `purgeRepo`, `countRepoData`, `lookupSymbol` (cross-repo, by `symbol_hash`), `dropDatabase`, `close`. Writes use the same unnest/upsert style as the graph store.

### 8.2 `PgJobLedger` (`IJobLedger`)
Every state change is **fenced**: one transaction takes `SELECT … FROM repos WHERE repo_id = $1 FOR UPDATE`, reads the job and `writer_epoch`, applies `isFenced`, and mutates only if still the live writer. This is what a Spanner read-write transaction gave for free.

- **`claim`**: locks the repo row; refuses when the artifact policy blocks it (`artifact-required`); classifies the active job with `classifyActiveJob` as `adopt` (same job id, resume), `writer-active` (fresh heartbeat, refuse), or `stale-takeover` (heartbeat older than the TTL). A takeover marks the old job `ABANDONED`, records an event, and returns the old job's planned files as `plannedHeal`. Then it computes the next epoch, inserts the new job as `PENDING`, and bumps `writer_epoch` and `active_job_id`. The spike confirmed exactly one winner among 30 parallel claimers.
- `transition`, `heartbeat`, `persistPlannedFiles`, `fail`, `commitPoint`, `fastForwardEpoch`: all through the same fenced `predicated(...)` helper.
- **Ambiguous COMMIT**: a lost acknowledgement leaves the outcome unknown. Each fenced operation takes a `landed` probe (`jobReached(handle, states)`) that re-reads the job's state and epoch on a fresh connection and treats "reached the target state under my epoch" as success. A real zombie writer still gets `false`; a landed write is never reported as fenced; no duplicate events. Tested by fault injection (`__setAfterCommitHookForTests`, which simulates a committed transaction whose ack is lost; it models the client's view, not a killed backend or proxy cut).
- **Retention**: a best-effort sweep deletes jobs older than 90 days after a claim, outside the fenced section, and never fails a claim.

### 8.3 Fence choices
`FOR UPDATE` on the repo row plus `FOR SHARE` guards in the same transaction, not `SERIALIZABLE`. The spike showed the predicated `UPDATE … WHERE epoch = 0` also yields exactly one winner under READ COMMITTED (it re-checks the predicate after the lock wait), and a serializable conflict gives 40001, which is in the retry set.

## 9. Push pipeline on PostgreSQL

### 9.1 Writer target resolution (`src/db/attach-resolver.ts`)
`WriterTarget.cfg` is a `RemoteBackendConfig`. `resolvePgWriterTargetSync` yields the PostgreSQL target (pin `SPANNERCG_PG_SCHEMA`, else `defaultPgSchemaId(repoId)`; source `machine`). The async `resolveWriterTarget` upgrades it from the PostgreSQL registry's recorded `graph_database` via `listRepos`. `resolveRegistryTarget` returns `RegistryBackendConfig | PgRegistryBackendConfig`. `hasSpannerBackend()` follows from this.

### 9.2 `pushToSpanner` in `src/index.ts` (engine-neutral)
Opens the graph store, registry store, and ledger through the factory (`openOrCreateGraphStore`, `openOrCreateRegistry`, `graphNameOf`). The claimed-job path is unchanged code now running over `IRegistryStore`/`IJobLedger`: ledger claim, graph fence (`stampMetadataAtomic`), plan persistence, takeover healing of the old job's planned files, slab push through `WriteSink`, `pushRegistry`, then `commitPoint`. A crash at any step leaves a state the next run heals, using the existing `testSeam` crash points (`SPANNERCG_TEST_CRASH_AT`). When PostgreSQL is selected but nothing is configured, a PostgreSQL-specific "No PostgreSQL backend configured" message is shown.

Semantics preserved from Spanner:
- Source bodies are stored only when opted in on that run (`--store-source`, `SPANNERCG_STORE_SOURCE`, or committed config). A `sync` without the flag drops stored bodies.
- `--quiet` index pushes only in stateless (`--no-local-state`) mode, which a pinned target selects by default.

### 9.3 Multi-process push
`pushGraphToSpannerAuto` (`spanner-push-auto.ts`) shards by row volume and forks workers (`spanner-push-worker.ts`). Worker protocol, selected by `SPANNERCG_PUSHW_ENGINE=postgres`:
- `SPANNERCG_PUSHW_PROFILE`: the connection profile as JSON (`serializePgWorkerProfile`), **never** the password. The child inherits `SPANNERCG_PG_PASSWORD`/`PGPASSWORD`/`SPANNERCG_PG_URL` from its environment. `parsePgWorkerProfile` validates it and rejects missing, malformed, or invalid-port input.
- `SPANNERCG_PUSHW_DATABASE`: the graph schema.
- `SPANNERCG_PG_POOL_MAX`: per-worker pool cap. `pgPoolMaxPerWorker(workers, budget)` = `max(1, floor(budget / (workers + 1)))` with budget `SPANNERCG_PG_PUSH_CONN_BUDGET` (default 32, below a stock `max_connections` of 100), so the parent and all workers together stay inside the budget.
- The worker opens its store through `openGraphStore(target)`. With `ENGINE` unset it runs the unchanged Spanner protocol.
- Failure handling: a failed worker is re-queued and replaced up to a respawn budget; exhausting it rejects the push ("respawn budget is exhausted"), and a clean re-run self-heals.

Note: `pushGraphToSpannerAuto` has no caller outside its own module; the production push (`pushToSpanner`) runs in-process, as for Spanner. Workers are reachable only through that function. Wiring it in would change Spanner behavior and is not part of this work.

### 9.4 Hydration and stateless sync
`sync --no-local-state` opens the store through the factory and hydrates the local SQLite working copy from the remote through `HydrationSource`, then syncs and pushes. Engine-conditional message text ("Hydrated from ${engineName}:", "Spanner database" versus "PostgreSQL graph schema") keeps Spanner output byte-identical, which an Omni test asserts on.

## 10. Serve, attach, and CLI wiring

- `CodeGraph.openAttachedFromConfig` accepts either engine; a PostgreSQL-specific "no graph yet" message. `CodeGraph.isRemoteServing()` is a plain predicate, separate from traversal capability (`getRemoteGraphOps()`).
- `src/mcp/repo-router.ts` and `engine.ts`: `RepoRouter` accepts a PostgreSQL registry; `resolveRouterRegistry` is used by `engine.ts` and the CLI router. Attach resolves by repo identity through the registry, or by the schema pin.
- `src/context/index.ts` is typed as `RemoteGraphStore` (no `SpannerStore` cast). `drop-repo.ts` takes a structural `DropGraphHandle`, and `graphOpener`/`graphCreator` accept either engine; the graph schema is dropped before its registry row.
- `PgPool` sets `allowExitOnIdle: true`: before this, a CLI command that did not close its cross-repo router (`node --repo`) lingered for the pool's 30 s idle timeout after printing its answer (found by the `cli-cross-repo-pg` port; 30 s to 0.2 s).
- `src/bin/codegraph.ts`: PostgreSQL error hints (`pgConnectionHint`) instead of Spanner classification; `shouldDefaultNoLocalState` is true for a PostgreSQL pin (`SPANNERCG_PG_SCHEMA` plus coordinates); `indexPreflight` has a PostgreSQL bind block (`backendLabel()`, `defaultPgSchemaId`); the "repo already registered" gate uses `openRegistryReader`; stateless sync uses `openGraphStore`/`graphNameOf`.

## 11. Source change map

New files

| File | Purpose |
|---|---|
| `src/storage/{remote-graph,registry,conformance,errors,factory}.ts` | Seams, compile-time conformance, error abstraction, the one concrete-store importer |
| `src/registry/ledger-rules.ts` | Pure ledger decisions shared by both engines |
| `src/db/pg-config.ts` | Profile, URL parsing, selection, redaction, identifier rules, worker profile, pool budget |
| `src/db/postgres-client.ts` | Pool, transactions, retry, error mapping (only `pg` importer) |
| `src/db/pg-schema.ts` | Idempotent schema bootstrap, readiness probe, reader grants, search index DDL and `ensurePgSearchIndexes`, the tsvector expression and score constants |
| `src/db/pg-preflight.ts` | Connectivity/version/privilege/graph-presence checks and hints |
| `src/db/postgres-store.ts` | The graph backend (about 1800 lines) |
| `src/db/remote-rows.ts` | Engine-neutral row types and mappers (moved from `spanner-store.ts`) |
| `src/db/schema.postgres.sql`, `src/registry/schema.registry.postgres.sql` | DDL |
| `src/registry/postgres-registry-store.ts`, `postgres-job-ledger.ts` | Registry and ledger |
| `scripts/ci/pg-start.sh`, `scripts/ci/pg-gate.cjs` | CI database start (PG 15/17, direct or PgBouncer; prints the direct URL, then the test URL) and the anti-false-green gate |
| `src/db/pg-roles.ts` | `cg_reader`/`cg_writer` creation, grants, auto-grant for new schemas, membership SQL |
| `src/setup/postgres.ts` | `setup`/`connect --backend postgres`: flag validation, flow, probe, remedies |
| `postgres.md` | User guide |

Modified files that touch Spanner-family code (type or branch additions; behavior unchanged)

| File | Change |
|---|---|
| `src/db/spanner-store.ts` | Row types/mappers moved to `remote-rows.ts`; `dropGraph()` alias |
| `src/db/spanner-push.ts`, `spanner-hydrate.ts` | Retyped to `WriteSink`/`HydrationSource`; raw `5`/`6` checks use `storage/errors` |
| `src/registry/job-ledger.ts` | Calls `ledger-rules.ts`; transaction code untouched |
| `src/registry/registry-push.ts`, `drop-repo.ts` | Retyped to `IRegistryStore`; `drop-repo` takes `DropGraphHandle` |
| `src/db/spanner-push-auto.ts`, `spanner-push-worker.ts` | Engine-aware worker env/profile; default protocol unchanged |
| `src/db/attach-resolver.ts` | PostgreSQL branch for writer and registry targets |
| `src/index.ts`, `src/bin/codegraph.ts`, `src/context/index.ts`, `src/mcp/{engine,repo-router,tools}.ts` | Factory use, `RemoteGraphStore` typing, PostgreSQL hints and wiring |
| `package.json` | `pg` and `pg-copy-streams` dependencies (+ `@types`); `copy-assets` copies both PostgreSQL DDL files |
| `.github/workflows/ci.yml` | `pg-integration` job (section 12.3); exports `SPANNERCG_PG_TEST_DIRECT_URL` |
| `src/setup/global-config.ts` | `engine`/`postgres` fields, `writePostgresProfile`, engine-switch clearing |
| `src/db/pg-config.ts` | `machinePg`, config fallback in `isPgSelected`/`resolvePgProfile` |
| `src/bin/codegraph.ts` | `--pg-*` options, `runPgSetupFlow`, `setup`/`connect` interception, interactive PostgreSQL choice, PostgreSQL guards in `drop-repo`/`status` |
| `src/db/postgres-store.ts`, `src/registry/postgres-registry-store.ts` | Auto-grant hooks for new schemas |

`pg-copy-streams` is installed but unused (reserved for a COPY fast path, section 14). `pg` is a regular dependency, loaded lazily; the bundle build uses `npm ci --omit=dev`.

## 12. Tests

### 12.1 Design principles
- **Oracle-based.** PostgreSQL behavior is compared against the existing implementation (local SQLite index, JS reference traversals) wherever an oracle exists, not against hand-written expectations.
- **Skip-safe locally, fail-closed in CI.** PostgreSQL suites use `describe.runIf` on `SPANNERCG_PG_TEST_URL` (helper `__tests__/helpers/pg-test-env.ts`). With no database they skip; in CI `SPANNERCG_PG_REQUIRED=1` plus `pg-gate.cjs` fail the job if any assertion in an expected `*-pg.test.ts` file is not "passed", so a skipped suite cannot go green.
- **Same tests across topologies**: PG 15 and PG 17, direct and through PgBouncer (transaction pooling, pool size 4).
- Existing Spanner/Omni tests are not modified. The only edited test file is `architecture-guards.test.ts` (new guards added).

### 12.2 Suites

No database needed

| Suite | Proves |
|---|---|
| `ledger-rules.test.ts` (15) | Pure ledger rules, including equivalence to a literal copy of the original inline Spanner logic over a grid of inputs |
| `storage-errors.test.ts` (3) | Error helpers keep the old Spanner semantics |
| `postgres-setup.test.ts` (24) | `validatePgSetupFlags` matrix; `runPostgresSetup` with fakes (connect, unreachable writes nothing, every probe-failure remedy, URL password used once and never saved or echoed, env password wins, setup blocked without CREATE, roles output, CREATEROLE failure, interactive prompts and cancel); machine-config engine switch and clearing, no password persisted, mode 0600, hand-edited password ignored, selection precedence |
| `pg-config.test.ts` (8) | URL parsing, selection, redaction, identifier rules, schema id hashing |
| `postgres-client.test.ts` (6) | Type parsing, retry classes, error mapping, using a fake `pg` module |
| `architecture-guards.test.ts` (3 added) | Storage/driver import rules; PgBouncer-safety lint |
| `postgres-workers-pg.test.ts`, first 3 tests | Worker profile round trip without a password, invalid-profile errors, pool sizing (no DB) |

Registry and ledger

| Suite | Proves |
|---|---|
| `registry-ledger-pg` (4) | Claim, adopt, takeover, heartbeat, fence, commit; 30 parallel claimers give exactly one winner; lost-COMMIT-ack fault injection (no landed write reported as fenced, a zombie gets `false`, no duplicate events) |
| `registry-data-plane-pg` (6) | Repo registration, file/symbol/ref bundles, cross-repo symbol lookup, purge, counts |
| `registry-chaos-pg` (seeded; 5 by default, 25 in CI) | Randomized interleavings of ledger operations preserve the invariants |

Graph store

| Suite | Proves |
|---|---|
| `postgres-store-pg` (23) | Bootstrap, writes, reads, NUL policy, clamp, FK behavior, `ctid`/`xmin` no-op re-push, CAS and stamp semantics, byte-order fixture, deletes |
| `postgres-store-parity-pg` (17) | `GraphTraverser` and SEARCH/SCORE port equal SQLite; all nine `gql*` operations equal a JS oracle on seeded random graphs with cycles, parallel and dangling edges. Runs twice in CI, with the shim and with `SPANNERCG_NO_SEARCH_SHIM=1` (the native full-text stage), both 17 of 17 |
| `postgres-search-pg` (9) | Native search with the shim off, on a 2,500-node seeded synthetic graph: the full-text and trigram indexes exist and ensuring them again is a no-op; tie-aware top-10 value at least 0.9 against the shim over 35 golden queries (measured 0.993); the exact name ranks first; `kind`/`language`/`path:` filters hold; paging; hostile query text (`'`, `\\`, `foo:*`, `<->`, `& | !`, an unterminated quote, 5,000 characters, emoji, SQL text) never throws and never damages data; the planner can use `idx_nodes_fts` and `idx_nodes_name_trgm`; substring lookups equal the shim; a graph created before the indexes gains them on the next writer open while six openers race |
| `postgres-traversal-pg` (5) | Directed closure on a seeded 1,500-node graph with cycles, dangling targets and a hub: the recursive CTE equals a JS oracle in both directions, with kind filters and depth bounds; the BFS fallback equals the same oracle; a 1 ms statement timeout on the hub degrades to BFS and still answers; the visited cap yields a subset without error; a non-timeout error is not swallowed |
| `postgres-roles-pg` (5) | Roles are created idempotently; a reader reads the registry and graphs and gets 42501 on every write; a login without a role gets 42501 on read; a graph created by one writer is at once readable by the reader and writable by a second writer, owned by `cg_writer`; a login without CREATEROLE gets a typed error and nothing is created. Uses the direct URL |
| `postgres-setup-pg` (5) | The real built CLI: admin `setup --create-roles` (config has coordinates, mode 0600, no password, password not in output); `connect` as a role-less login is refused with the `GRANT` remedy and saves nothing; after the grant `connect` succeeds; a wrong password is reported without leaking it; a writer indexes using only the machine config and `SPANNERCG_PG_PASSWORD` and a reader then sees the repo. Needs `dist/` and the direct URL |
| `postgres-iam.test.ts` (12) | Region resolution; token caching, shared in-flight mint, refresh after the TTL; failure explained and not cached; selection and worker-profile round trip without a secret; flag validation; `connect --pg-auth iam` uses no password and saves auth and region; the IAM login remedy |
| `postgres-iam-pg` (3) | The pool authenticates through the async token function on a real server (one token shared across the pool), the registry and a graph work through it, a rejected token fails without echoing it |
| `postgres-portal-pg` (6) | `collectPortalDataPg`; the real CLI `status --json`, text and `--repo` from any directory with only the machine config; unknown `--repo` lists what exists; `drop-repo` refuses without `--yes`, then drops the schema and registry rows, repeatably |
| `multi-repo-explore-pg` (6) | Port of `multi-repo-explore-omni`: three repos, MCP local/remote/suffix, `list_repos`, CLI equals MCP, contamination both ways |
| `cross-repo-failures-pg` (20) | Port of `cross-repo-failures-omni` F1 to F20 (F19 is the PostgreSQL counterpart: a vanished table) |
| `cli-cross-repo-pg` (10) | Port of `cli-cross-repo-omni`: `query/node/callers/callees/impact/files/affected --repo`, local path, unknown repo, and a bare directory configured only by `connect` |
| `postgres-attach-pg` (9) | Attach by schema pin and by registry identity, preflight hints, router, per-request memo reset |

Push pipeline and CLI

| Suite | Proves |
|---|---|
| `postgres-journey-pg` (6) | In-process index, claimed push, attach, `explore` equals local SQLite for three queries; registry records a DONE job; unchanged re-push is a no-op; an edit re-pushes one file and restores cross-file fan-in edges; delete removes the file and incoming edges; node/edge totals equal |
| `postgres-push-pg` (6) | Stateless hydrate then sync then push equals a from-scratch index (shifted file, parked ref via retry queue, deleted file, supertype family); six concurrent writers with overlapping vocabulary rows (0 deadlocks); concurrent delete and store on disjoint files; push interrupted before slab 2 then re-push converges to the golden index; 100k node + 100k edge throughput smoke |
| `postgres-workers-pg` (5) | Real forked workers split by row volume and converge to the oracle; a transient worker failure respawns; a permanent failure rejects with "respawn budget is exhausted" then self-heals; a push process killed with SIGKILL after slab 4 leaves a re-diffable remainder and the re-push moves exactly the rest. Needs `dist/` |
| `postgres-cli-pg` (6) | The real built CLI: `index --store-source`; the registry records the repo and a DONE job; a reader with no checkout attaches via the registry and reads the byte-identical body; a second `index` is refused; `sync --quiet --store-source` pushes an edit; default `index` stores symbols only |
| `postgres-scip-pg` (3) | `sync --scip` writer loop leaves exactly one fresh SCIP edge; an artifact-only refresh re-pushes exactly the covered file; the run-level SCIP guard sees remote coverage |
| `postgres-shard-pg` (1) | Three concurrent disjoint shards equal a single push; rerun is a no-op; an incremental rename stays shard-owned |
| `registry-chaos-graph-pg` (1, seeded) | The real CLI `sync` is crashed at seeded random points (after-claim, after-plan, graph-slab, between-pushes, registry-request, before-commit); every round heals and a follow-up is a no-op; the remote graph equals the local one. `SPANNERCG_PG_GRAPH_CHAOS_RUNS` (default 4, CI 8), `SPANNERCG_PG_CHAOS_SEED` |

### 12.3 CI (`.github/workflows/ci.yml`, job `pg-integration`)
Matrix: PG 15 and 17 by direct and PgBouncer. Steps: `npm ci`, `npm run build` (workers and CLI tests use `dist/`), start the database (`pg-start.sh`, URL masked), run all `*-pg.test.ts` sequentially excluding the two chaos suites, `pg-gate.cjs deterministic`, the parity suite again with `SPANNERCG_NO_SEARCH_SHIM=1`, then the chaos step (ledger chaos with 25 seeds plus 8 graph chaos rounds) and `pg-gate.cjs chaos`. The gate treats every file matching `/chaos/` as chaos mode.

### 12.4 Test cases deliberately not ported
- `batched-ref-cleanup`: a backend-independent resolver test over local SQLite; nothing to port.
- `batchwrite-idempotency`, `-byte-cap`, `-recovery`: they test Spanner BatchWrite mutation groups. The PostgreSQL equivalents are the `ctid`/`xmin` no-op test, the duplicate-id handling, the interrupted-push test, and the SIGKILL test.
- Not yet ported: the cross-repo PostgreSQL variants of `cross-repo-*`, `cli-cross-repo`, `multi-repo-explore` (the `*-omni` suites), and a `delete-files-concurrent` port beyond the concurrent delete-and-store test. `cross-repo-mcp-omni` is covered by `multi-repo-explore-pg` and the failure matrix rather than ported. The `stampMetadataAtomic` guard now has a real server-side lock test in `postgres-store-pg` (a concurrent CAS is observed waiting on a lock in `pg_stat_activity` until the stamp commits; the guard callback may be async for this).

## 13. Verification results

| Check | Result |
|---|---|
| `tsc --noEmit` | Clean throughout |
| All PostgreSQL suites | Pass on PG 15, PG 17, and behind PgBouncer |
| Deterministic CI gate run locally as CI runs it | 13 suite files, 100 tests, passes on PG 15 direct (earlier 11 files, 86 tests, also behind PgBouncer). The search, traversal, store and parity suites (54 tests) also pass on PG 17 and behind PgBouncer, and the parity suite with the shim off passes 17 of 17 on PG 15 and PgBouncer |
| Chaos gate | 26 tests pass (ledger chaos 25 seeds + graph chaos 8 rounds); graph chaos also 12 rounds on PG 15 direct and behind PgBouncer |
| P7 (portal, drop-repo, IAM, test ports) | Deterministic gate on PG 15: 20 suite files, 156 tests. The new and changed suites (8 files, 79 tests) also pass on PG 17 and behind PgBouncer with the direct URL. Full suite: 3 timing/environment failures under whole-suite load, each passing alone or failing on clean `main` (`daemon-socket-fallback`, `mcp-unindexed` initialize 5 s timeout); an architecture-guard failure found in the full run (`drop-repo` Omni gate text) was fixed and re-run green |
| P6 full run (PG 15 env) | Deterministic gate 15 files, 110 tests; full suite 3089 passed, 1 failed (`daemon-socket-fallback`, also fails on clean `main`), 300 skipped; `tsc` clean; architecture guards pass |
| P6 setup/connect and roles | `postgres-setup.test.ts` 24, `postgres-roles-pg` 5 and `postgres-setup-pg` 5 pass on PG 15; roles also on PG 17 and with the PgBouncer test URL plus the direct URL |
| Full suite (PG 15 env), after the native search work | 3054 passed, 2 failed, 300 skipped. The failures are `daemon-socket-fallback`, which also fails on clean `main`, and one `watcher.test.ts` file-watch timing test that fails under whole-suite load and passes alone (3 of 3). `mcp-initialize` failed once in an earlier run for the same reason |
| Deadlocks | 0 server-detected with six concurrent writers (so the retry path itself was not exercised on the graph write path) |
| Push throughput (opt-in perf smoke, `SPANNERCG_PG_PERF=1`) | 100k nodes + 100k edges: first push 3.3 s (about 60k rows/s), unchanged re-push 2.1 s. Local container on loopback, not a network or Aurora number; no Spanner Omni baseline measured |

Not verified
- The Omni suites (they need a Spanner Omni container that does not run on this arm64 machine). Spanner changes are type and branch additions, and Spanner-visible text is unchanged, but only Omni CI can confirm it.
- Aurora/RDS specifics (IAM auth token expiry in pools, `pg_trgm` install rights), real TLS, network latency beyond loopback.
- Shim startup time and memory at 500k, 1M, and 2M nodes (the fetch alone is about 11 s at 2M nodes; FTS5 build time and temp-file size were not measured).

Shim measurements (synthetic rows with typical name, path, signature and docstring text; `SearchShim.build` in a fresh Node process; Apple silicon laptop; RSS includes the transient input row array, so it is the startup peak, not steady state):

| Nodes | Tier | Build time | RSS after build | Search latency (single word / multi-word) |
|---|---|---|---|---|
| 100k | memory | 1.1 s | 284 MB | 1.2 ms / 44 ms |
| 500k | disk | 9.0 s | 838 MB | 1.2 ms / 278 ms |
| 1M | disk | 22.4 s | 1.4 GB | 8 ms / 1.06 s |
| 2M | disk | 46.4 s | 2.4 GB | 1.3 ms / 1.27 s |

Add the row fetch (about 11 s at 2M nodes from a local PostgreSQL) for a cold start of roughly 1 minute at 2M nodes. The owner's decision to keep the shim on at every size stands; this is the cost it carries. The multi-word queries (broad OR-style terms matching many symbols) are the slow case above 500k, and are exactly where the native PostgreSQL search (`SPANNERCG_NO_SEARCH_SHIM=1`) is the better choice. No behavior was changed.

## 14. Known gaps and roadmap

| Item | State |
|---|---|
| Native `tsvector`/`pg_trgm` search, fallback only, never auto-selected over the shim | Built (section 7.3). Open: `pg_trgm` on RDS/Aurora/Cloud SQL, ranking on a real repository (the golden set is synthetic), `portal/collect.ts` code search |
| Recursive-CTE flow witnesses | Evaluated and rejected on measurement (section 7.4); BFS ships. Closure gained a BFS timeout fallback |
| `setup`/`connect --backend postgres`, roles and grants, `config.json` engine field, redaction, user guide (`postgres.md`) | Built (section 4.1) |
| IAM database authentication | Built (section 4.2); verified only with a fake signer, not real RDS/Aurora |
| `status`, dashboard, `drop-repo` | Built (section 4.3). `memory-mirror.ts` is dead code |
| Agent text that says "Spanner" when source bodies are not stored (`tools.ts`, three sites) | Open (cosmetic on PostgreSQL) |
| COPY fast path and an optional transaction-granular fence | Deferred; unnest meets the measured baseline |
| Wire multi-process workers into the production `pushToSpanner` path | Not done (changes Spanner behavior) |
| Shim memory/startup measurements | Measured (section 13); no change made |
| Managed AWS offering (Terraform, IAM-token auth, query gateway) | Out of scope |

## 15. Decision log

1. **Native PostgreSQL 15+, no common-denominator subset.** Owner decision.
2. **Seams first, no behavior change.** Neutral interfaces were added before any PostgreSQL code so Spanner could not regress.
3. **Do not rewrite `JobLedger`.** Extract pure rules; add a separate `PgJobLedger`.
4. **Search shim stays on at every size.** Owner decision. Cost: startup and memory grow with node count; a warning above 500k, `SPANNERCG_NO_SEARCH_SHIM=1` opts out.
5. **No foreign key on `edges.target`.** The owner's rule was "deferrable foreign key unless the spike shows it cannot work"; the spike showed it cannot.
6. **All nine `gql*` operations built.** Owner decision; about 600 lines; nothing can reject at request time.
7. **`FOR UPDATE`/`FOR SHARE` fences, not `SERIALIZABLE`**; ledger retry only on proven rollback; outcome probe after a lost ack.
8. **PgBouncer safety by construction**: schema-qualified names, `SET LOCAL` only, transaction-scoped advisory locks, enforced by a lint and a CI leg through a real PgBouncer.
9. **Engine selection: environment first, then an explicit `engine: "postgres"` in the machine config.** Spanner variables always win over the config, and writing one engine's coordinates clears the other's, so no Spanner setup can accidentally select PostgreSQL. (Originally environment-only; the config field was added with `setup`/`connect`.)
10. **`edges.source` cascades, `edges.target` does not**, mirroring Spanner's interleave.
11. **Passwords never serialize** (profiles, worker env, logs).
12. **Spanner-visible text stays byte-identical**; PostgreSQL gets engine-conditional strings.
13. **The `pg` driver is a regular, lazily loaded dependency.**
14. **Native search normalises text before `to_tsvector`**, splitting on non-alphanumerics like FTS5 does, because the default parser's file-path and URL lexemes broke prefix matching on qualified names. Evidence: golden-set agreement with the shim went from 0.6 to 0.99 on multi-word queries.
15. **Search indexes are created by writers only, as separate versioned components** (`search`, `search-trgm`), not folded into the graph DDL, so graphs created earlier upgrade in place without a table rebuild and a missing `pg_trgm` never blocks a push.
16. **Flow witnesses stay a client-side BFS; closure falls back to BFS on a statement timeout.** A recursive CTE cannot hold a global visited set and was measured 40 times slower on a fan-out-8 graph.
17. **Roles are NOLOGIN groups; the tool never creates logins or passwords.** Credentials stay with the customer's identity system; `setup` prints the `GRANT` lines. Auto-grant on schema creation is best effort and silent so it can never fail a push.
18. **The machine config never holds a password.** A password in a URL is used once and not kept.
19. **`connect` verifies with the real read path**, not a connection test, so the message names the step that fixes it.
20. **IAM authentication through an async password function and an optional peer dependency**, not a bundled AWS SDK or a hand-rolled SigV4 signer: the SDK owns the credential chain (SSO, profiles, instance roles), and installs that do not use IAM carry no AWS code.
21. **PostgreSQL outages are answered success-shaped in tool handlers**, mirroring `SpannerBackendError`, but only for environmental classes (connection, transient, missing schema/table, rejected credentials) so a genuine query bug is still reported as an error.
22. **The `stampMetadataAtomic` guard callback may be async** (needed for a real lock-holding test; widening the parameter changes nothing for existing callers).

## Appendix A: how the design was reviewed
A proposer agent wrote the plan; a challenger agent attacked it against the code (19 findings: two blockers, nine major), all accepted and re-checked. Facts that changed the plan: `memory-mirror.ts` is dead code (attach mode is `SpannerStore` + `SearchShim` + `BatchingStore`); the seam is wider than `GraphStore`; `BatchingStore` rejects `gql*` when the inner store lacks them. No separate outside-model read was run. A council that accepts every finding produces less adversarial tension than ideal; the three points where the sides did not converge (shim size, edge foreign key, scope of the traversal operations) were settled by the owner and by the spike.

## Appendix B: the spike
A throwaway spike ran on 2026-12-27 against PostgreSQL 15 (200k rows), PostgreSQL 17.12 direct (2M rows), and PostgreSQL 17.12 behind PgBouncer in transaction pooling mode (2M rows), in Docker on Colima with the Node `pg` client. Script: `postgres-backend/spike/spike.js`. Its findings are folded into sections 5 to 8 (type parsing; `COPY` into a temp table inside a transaction works through PgBouncer; session `SET` breaks under PgBouncer while `SET LOCAL` and schema-qualified names work; `FOR UPDATE` and predicated `UPDATE` each give one winner; a serializable conflict gives 40001; collation and `lower()` behavior; btree size limit; edge foreign key; keyset throughput; tsvector and `pg_trgm`). One spike bug (a 32-bit overflow in the edge generator) was fixed and the edge test rerun on all targets.
