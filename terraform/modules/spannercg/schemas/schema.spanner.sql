-- Copyright 2026 Google LLC
--
-- Use of this source code is governed by an MIT-style
-- license that can be found in the LICENSE file or at
-- https://opensource.org/licenses/MIT.

-- SpannerCG Cloud Spanner Schema (GoogleSQL dialect)
-- Version 1
--
-- Mirrors src/db/schema.sql (SQLite) with the Spanner mapping decisions from
-- docs/design/spanner-backend.md:
--   * database-per-project: no tenant key; project identity/freshness lives
--     in project_metadata
--   * edges are INTERLEAVED children of their source node (`id` column = the
--     source node id); ON DELETE CASCADE replaces the SQLite FK cascade for
--     outgoing edges. Incoming cross-file edges are cleaned up explicitly at
--     delete-by-file time via idx_edges_target_kind.
--   * the edge identity key (source, target, kind, line_key, col_key) IS the
--     primary key. Legacy writers coalesce missing coordinates to -1.
--     Semantic occurrence writers store (source-order ordinal, -2) here.
--     With /map1, decode tagged lines and columns via files.position_map.
--     Other formats store literal source locations in line and col.
--   * FTS5 + triggers are replaced by TOKENLIST generated columns + a search
--     index that maintains itself.
--   * expression/partial indexes become stored generated columns
--     (name_lower, failed_tail) + a NULL_FILTERED index.
--   * rowid ordering is replaced by explicit columns: nodes.file_seq
--     (per-file extraction order) and unresolved_refs.seq (insertion order)
--     with ref_id UUIDs replacing AUTOINCREMENT ids.

CREATE TABLE schema_versions (
  version INT64 NOT NULL,
  applied_at INT64 NOT NULL,
  description STRING(MAX),
) PRIMARY KEY (version);

-- Optional immutable snapshot storage. Scoped by repo_id in shared pools.
CREATE TABLE graph_segments (
  digest STRING(64) NOT NULL,
  payload STRING(MAX) NOT NULL,
) PRIMARY KEY (digest);

CREATE TABLE files (
  path STRING(MAX) NOT NULL,
  content_hash STRING(64) NOT NULL,
  position_map STRING(MAX),
  scip_doc_hash STRING(64),
  extractor_version STRING(32),
  language STRING(64) NOT NULL,
  size INT64 NOT NULL,
  modified_at INT64 NOT NULL,
  indexed_at INT64 NOT NULL,
  node_count INT64,
  errors STRING(MAX),
) PRIMARY KEY (path);

CREATE TABLE file_contents (
  path STRING(MAX) NOT NULL,
  content STRING(MAX),
  content_hash STRING(64) NOT NULL,
) PRIMARY KEY (path),
  INTERLEAVE IN PARENT files ON DELETE CASCADE;

CREATE TABLE nodes (
  id STRING(MAX) NOT NULL,
  kind STRING(32) NOT NULL,
  name STRING(MAX) NOT NULL,
  name_lower STRING(MAX) AS (LOWER(name)) STORED,
  qualified_name STRING(MAX) NOT NULL,
  file_path STRING(MAX) NOT NULL,
  language STRING(64) NOT NULL,
  start_line INT64 NOT NULL,
  end_line INT64 NOT NULL,
  start_column INT64 NOT NULL,
  end_column INT64 NOT NULL,
  docstring STRING(MAX),
  signature STRING(MAX),
  visibility STRING(32),
  is_exported BOOL,
  is_async BOOL,
  is_static BOOL,
  is_abstract BOOL,
  decorators STRING(MAX),
  type_parameters STRING(MAX),
  return_type STRING(MAX),
  file_seq INT64 NOT NULL,
  updated_at INT64 NOT NULL,
  name_tokens TOKENLIST AS (TOKENIZE_FULLTEXT(name)) HIDDEN,
  qname_tokens TOKENLIST AS (TOKENIZE_FULLTEXT(qualified_name)) HIDDEN,
  doc_tokens TOKENLIST AS (TOKENIZE_FULLTEXT(docstring)) HIDDEN,
  sig_tokens TOKENLIST AS (TOKENIZE_FULLTEXT(signature)) HIDDEN,
  name_prefix_tokens TOKENLIST AS (TOKENIZE_SUBSTRING(name, ngram_size_min=>2, ngram_size_max=>3)) HIDDEN,
) PRIMARY KEY (id);

CREATE TABLE edges (
  id STRING(MAX) NOT NULL,
  target STRING(MAX) NOT NULL,
  kind STRING(32) NOT NULL,
  line_key INT64 NOT NULL,
  col_key INT64 NOT NULL,
  line INT64,
  col INT64,
  provenance STRING(32),
  metadata STRING(MAX),
  -- Denormalized source-side file path. Definitionally consistent: the edge
  -- is interleaved IN its source node, dies with it (cascade), and is only
  -- ever written alongside it — so this can never drift from the parent's
  -- file_path. (The TARGET side is deliberately NOT denormalized: targets
  -- are re-bound after the edge exists, and a stale target path would break
  -- delete-cleanup.) Lets edge-only scans and the serving read path answer
  -- "which file does this edge come from" without a backjoin to nodes.
  source_file_path STRING(MAX) NOT NULL,
  -- Informational FK (NOT ENFORCED): edges.target always references a node.
  -- The source side is guaranteed by interleaving; declaring the target side
  -- lets the optimizer ELIMINATE redundant edge->node existence scans in
  -- graph traversals and joins (maintainer-supplied tuning, 2026-08-04).
  -- NOT ENFORCED = zero write-time cost and no backfill validation; the push
  -- pipeline's delete/rewire logic remains the actual integrity mechanism.
  CONSTRAINT FK_NODES FOREIGN KEY (target) REFERENCES nodes (id) NOT ENFORCED,
) PRIMARY KEY (id, target, kind, line_key, col_key),
  INTERLEAVE IN PARENT nodes ON DELETE CASCADE;

CREATE TABLE unresolved_refs (
  ref_id STRING(36) NOT NULL,
  seq INT64 NOT NULL,
  from_node_id STRING(MAX) NOT NULL,
  reference_name STRING(MAX) NOT NULL,
  reference_kind STRING(64) NOT NULL,
  line INT64 NOT NULL,
  col INT64 NOT NULL,
  candidates STRING(MAX),
  file_path STRING(MAX) NOT NULL,
  language STRING(64) NOT NULL,
  status STRING(16) NOT NULL,
  name_tail STRING(MAX) NOT NULL,
  failed_tail STRING(MAX) AS (IF(status = 'failed', name_tail, NULL)) STORED,
) PRIMARY KEY (ref_id);

CREATE TABLE name_segment_vocab (
  segment STRING(MAX) NOT NULL,
  name STRING(MAX) NOT NULL,
) PRIMARY KEY (segment, name);

CREATE TABLE project_metadata (
  key STRING(MAX) NOT NULL,
  value STRING(MAX) NOT NULL,
  updated_at INT64 NOT NULL,
) PRIMARY KEY (key);

-- Secondary indexes: the REDUCED set (maintainer decision 2026-08-14).
-- Only the spannercg_explore key path is indexed — two rounds of query
-- profiling showed nothing else in the hot path, and every extra index is
-- pure write amplification during bulk load (the full 19-index set cost
-- ~13 writes per node row). Reduced-schema read parity was validated E2E
-- on vscode (agent A/B: identical explore counts and wall time vs local
-- SQLite; exact-count push verification).

CREATE INDEX idx_nodes_name ON nodes(name);

CREATE INDEX idx_nodes_qualified_name ON nodes(qualified_name);

CREATE INDEX idx_nodes_file_line ON nodes(file_path, start_line);

CREATE INDEX idx_nodes_lower_name ON nodes(name_lower);

CREATE INDEX idx_edges_target_kind ON edges(target, kind);

-- Serves per-chunk `deleteFiles` cleanup and stateless-sync hydration
-- (`WHERE file_path IN UNNEST(@paths)`) without scanning all `unresolved_refs`
-- rows or filtering on the client (`refToRow` clamps `file_path` to 2,000 bytes).
CREATE INDEX idx_unresolved_file_path ON unresolved_refs(file_path);

-- TABLED indexes (task #34) — dropped from the default schema; re-add per
-- workload if a profiled query justifies one. Known caveats of dropping:
--   * idx_unresolved_failed_tail had a latent bug anyway: the retry query
--     filters name_tail, which this NULL_FILTERED index cannot serve.
--   * idx_nodes_file_path is redundant — idx_nodes_file_line serves it by
--     prefix.
-- CREATE INDEX idx_nodes_kind ON nodes(kind);
-- CREATE INDEX idx_nodes_file_path ON nodes(file_path);
-- CREATE INDEX idx_nodes_language ON nodes(language);
-- CREATE INDEX idx_edges_kind ON edges(kind);
-- CREATE INDEX idx_edges_provenance ON edges(provenance);
-- CREATE INDEX idx_files_language ON files(language);
-- CREATE INDEX idx_files_modified_at ON files(modified_at);
-- CREATE INDEX idx_unresolved_from_node ON unresolved_refs(from_node_id);
-- CREATE INDEX idx_unresolved_name ON unresolved_refs(reference_name);
-- CREATE INDEX idx_unresolved_from_name ON unresolved_refs(from_node_id, reference_name);
-- CREATE INDEX idx_unresolved_status ON unresolved_refs(status, seq);
-- CREATE NULL_FILTERED INDEX idx_unresolved_failed_tail ON unresolved_refs(failed_tail);

-- KEPT deliberately (maintainer, 2026-08-14): full-text search must work on
-- every backend surface, so SEARCH()/SCORE() queries always have their
-- index. This is the single largest write-amplification item in the schema
-- (~10 min of tokenization at 2.3M-node scale) — an accepted cost.
CREATE SEARCH INDEX nodes_search
  ON nodes(name_tokens, qname_tokens, doc_tokens, sig_tokens, name_prefix_tokens);

-- Property graph over nodes/edges for server-side traversal (GQL). Costs
-- nothing at rest; used by the over-budget fallback path where the memory
-- mirror is disabled. QUERY RULE (measured 2026-08: 6.9s -> 62ms on a dense
-- hub): always anchor MATCH on the LOW-CARDINALITY side first — start from
-- the id-bound root and traverse outward, e.g.
--   MATCH ANY (root:Symbol WHERE root.id = @id)<-[e:Ref]-{1,3}(dep:Symbol)
-- never the unanchored mirror image.
CREATE PROPERTY GRAPH cg_graph
  NODE TABLES (
    nodes KEY (id) LABEL Symbol
      PROPERTIES (id, kind, name, qualified_name, file_path, start_line)
  )
  EDGE TABLES (
    edges KEY (id, target, kind, line_key, col_key)
      SOURCE KEY (id) REFERENCES nodes (id)
      DESTINATION KEY (target) REFERENCES nodes (id)
      LABEL Ref PROPERTIES (kind, line, provenance)
  );
