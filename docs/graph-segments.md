# Immutable graph snapshots for Git writers

Use this experimental format for bounded repositories with many reads per revision. A reader opens one committed revision and can keep serving it while a successor publishes. The existing row writer and Spanner query APIs remain the default. The full reader builds a local SQLite graph. For caller and callee lookups by known node ID, you can skip that build.

## Try it

Use a fresh registry identity and an empty graph scope. All writers for that scope must use this protocol. Keep the original scope available during evaluation. Use the [sealed Git writer](ingestion.md#run-a-writer) with a registry and pass the same opt-in on every push.

```js
const { openSegmentSnapshot } = require('./dist')

// writer has completed indexAll({git}) or sync({git}) for this revision.
const result = await writer.pushToSpanner({segments: true, storeSource: true})
console.log(result.segments) // root, inserted and reused object counts

// Set graphConfig.repoId even for a dedicated database.
const snapshot = await openSegmentSnapshot(graphConfig, registryConfig)
try {
  const revision = await snapshot.getMetadata('indexed_commit_sha')
  const hits = await snapshot.findNodesByExactName(['parse'])
  if (hits.length) {
    const callers = await snapshot.getIncomingEdges(hits[0].node.id)
    const source = await snapshot.getFileContents([hits[0].node.filePath])
    console.log(revision, callers.length, source.size)
  }
} finally {
  snapshot.close()
}
```

Use the existing graph and registry connection options. The database name in the registry must match the graph configuration, including the `shared:` prefix. A reader needs access to both databases. Keep the handle across requests and reopen to observe a later revision. A failed refresh can leave the previous handle in service.

### Follow callers across revisions

Create one reader per repository and access context. Keep the returned snapshot for a consistent sequence of queries. Call the reader again to pin the latest committed root.

```js
const { createSegmentEdgeReader } = require('./dist')
const openEdges = createSegmentEdgeReader(graphConfig, registryConfig)
const before = await openEdges()
const callers = await before.getIncomingEdges(nodeId, ['calls'])
// After the next publication, both handles still refer to their own roots.
const after = await openEdges()
const callees = await after.getOutgoingEdges(nodeId)
console.log(before.root, after.root, after.sha, callers.length, callees.length)
```

Each open reads the registry and verifies the manifest, even for an unchanged Git SHA. Any file can add a caller. On a cold open the reader fetches every graph and site pair in one request. On refresh it fetches pairs missing from the last successful open. A path, graph digest or site digest change requires a new projection. Before returning it checks owners, duplicate nodes and edges, and all targets against the new file set. An old handle never sees the new projections.

This reader serves only incoming and outgoing edges. It skips source objects, SQLite, text search and retry storage. Use `openSegmentSnapshot` for source validation, search or a complete integrity check. A cache hit trusts previously verified immutable bytes and cannot detect subsequent storage damage to those objects. Start a new reader to force fresh graph and site reads. Network handles close before return. Release the reader and snapshots when the access context ends or before retiring the scope. There is no process-wide or disk cache.

## What gets written

For each changed owner the writer packs the SQLite rows in a deterministic order. A file owns declarations, outbound edges and unresolved references, including failed retries. The writer separates three independently addressed objects.

| Object | Contents | Can be reused when |
|---|---|---|
| Graph | Declaration IDs and properties, bindings, provenance, retry state | Only locations or source text changed |
| Sites | Matching line and column tuples and node update timestamps | Only semantic properties changed and the site sequence is identical |
| Body | Optional source from the sealed Git object | The bytes match the indexed file hash |

The SHA-256 of the stored base64 string addresses each compressed JSON object. Identical encoded payloads share storage within the scope. The file entry binds the graph and site sequences by ordinal. Duplicate references retain their multiplicity. Missing coordinates stay null. A change to a single row can replace its entire file segment.

The self-contained manifest lists file descriptors and object keys in search tie order. It includes metadata, Git SHA, job and epoch. There is no chain to walk. The SQLite journal identifies changed owners, including callers whose source did not change. A lost checkpoint, failed predecessor, changed source policy or mismatched inputs forces reconstruction. Staging can reuse any existing matching object, even after a revert.

## Visibility and failure

1. The registry claim validates placement, previous SHA, format and writer ownership. It reads the previous root in the same transaction. The recovery plan has zero mutable graph paths.
2. The graph transaction reads every required key in the repository's namespace, verifies existing payload digests and writes only absent objects. A missing object without a local replacement or a corrupt object aborts staging. Concurrent uploads of identical content converge.
3. The registry commit verifies the active job, state and epoch. It changes the root, head, file receipts, status and completion events atomically. Only success advances the local checkpoint. This is the only visibility point.

A writer that loses its lease can leave unreachable objects. It cannot change the root. A crash after staging leaves the prior revision readable. A lost acknowledgment after completion leaves a committed root and forces local reconciliation. Repeating the same SHA can change the source policy, so readers always use the root returned with the head. A reader never falls back to data in a neighboring repository or to a partially populated row graph.

Opening a nonempty full snapshot takes three strong reads for the registry head, manifest and referenced objects. The reader verifies hashes, cardinality, ownership, source hashes and SQLite foreign keys. The reader batches inserts in manifest order and runs `foreign_key_check` on the private database before commit. It builds the usual FTS index once, enables query-only mode and closes the network handles. The returned store implements the local graph query interface plus file content lookup. Native GQL, the ordinary attach API, the dashboard and stateless hydration still require the row format.

## Deployment and rollback

The normal schema creation path includes both additions. For an existing installation, apply these additive changes before using a **new** scope. The first statement belongs to the registry. Choose the graph statement for your layout.

```sql
ALTER TABLE repos ADD COLUMN segment_root STRING(64);

-- Dedicated graph database
CREATE TABLE graph_segments (
  digest STRING(64) NOT NULL,
  payload STRING(MAX) NOT NULL
) PRIMARY KEY (digest);

-- Shared graph database
CREATE TABLE pool_graph_segments (
  repo_id STRING(128) NOT NULL,
  digest STRING(64) NOT NULL,
  payload STRING(MAX) NOT NULL
) PRIMARY KEY (repo_id, digest);
```

Upgraded writers that claim a registry job reject mixed committed formats. Exclude older clients, direct graph writes, sharded writers and writers without a registry claim from segment scopes. Roll back by switching clients to a separate verified row scope. Never clear a live root to convert formats.

**Limits.** This path accepts sealed Git snapshots without SCIP. The limit is 1,000 files and 1,000 changed registry receipts, 32 MiB of expanded object data, 8 MiB of encoded object data and a separate 4 MiB expanded manifest. Shared references count towards the data bounds for each use. A rejected update keeps its prior head. These are format limits, not a cap on peak process memory. File encoding and SQLite hydration also require temporary memory. Staging verifies the entire live object set, and each revision writes a complete manifest. Neither cost is constant with repository size.

**Retention.** Historical and unreachable objects remain until the scope is purged. Disabling source storage omits bodies from the next manifest but leaves prior bytes in storage and open readers. Apply source-equivalent access controls and retention policies. There is no online garbage collector. Stop all readers and writers, including superseded workers, before retiring an experimental scope with the existing repository deletion workflow. A stale worker cannot commit its root but can upload unreachable data after a purge. The protocol provides no online hard-delete guarantee.

The [codec tests](../__tests__/segment-codec.test.ts) cover tie ordering, relocation, duplicate retries and malformed inputs. The [emulator tests](../__tests__/segment-publication.test.ts) cover same-SHA policy changes, takeover, a lost commit, reader isolation, corruption and missing-object recovery.
