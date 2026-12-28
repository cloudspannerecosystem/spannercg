-- Copyright 2026 Google LLC
--
-- Use of this source code is governed by an MIT-style
-- license that can be found in the LICENSE file or at
-- https://opensource.org/licenses/MIT.

-- Per-repo graph schema for the PostgreSQL backend. Mirrors schema.spanner.sql
-- (same tables, same reduced index set). Applied inside one transaction with
-- `SET LOCAL search_path` pointing at the repo's schema, so names are unqualified.
--
-- Decisions (docs/designs/postgres-backend/p0-results.md, p3-results.md):
--  * Every key / ordered text column is COLLATE "C": byte order, identical to
--    Spanner's, and LIKE 'prefix%' is btree-served.
--  * name_lower is a plain column written by the client (JS toLowerCase()).
--    lower() under C collation is ASCII-only and would diverge from the shim.
--  * Indexed text is clamped client-side at 2000 bytes (btree row limit 2704).
--  * edges.source REFERENCES nodes ON DELETE CASCADE — the analog of Spanner's
--    INTERLEAVE IN PARENT nodes (an edge cannot exist without its source node).
--  * edges.target has NO foreign key: targets are re-bound after edges exist
--    (Spanner's FK is NOT ENFORCED too); P0 showed an enforced one cannot work.
--  * No full-text / trigram objects here; they arrive with native search (P5).

-- Same shape as the registry schema; written by the bootstrap itself.
CREATE TABLE schema_versions (
  component text COLLATE "C" PRIMARY KEY,
  version   integer NOT NULL
);

CREATE TABLE files (
  path              text COLLATE "C" PRIMARY KEY,
  content_hash      text NOT NULL,
  scip_doc_hash     text,
  extractor_version text,
  language          text NOT NULL,
  size              bigint NOT NULL,
  modified_at       bigint NOT NULL,
  indexed_at        bigint NOT NULL,
  node_count        bigint,
  errors            text
);

CREATE TABLE file_contents (
  path         text COLLATE "C" PRIMARY KEY REFERENCES files (path) ON DELETE CASCADE,
  content      text,
  content_hash text NOT NULL
);

CREATE TABLE nodes (
  id             text COLLATE "C" PRIMARY KEY,
  kind           text COLLATE "C" NOT NULL,
  name           text COLLATE "C" NOT NULL,
  name_lower     text COLLATE "C" NOT NULL,
  qualified_name text COLLATE "C" NOT NULL,
  file_path      text COLLATE "C" NOT NULL,
  language       text NOT NULL,
  start_line     bigint NOT NULL,
  end_line       bigint NOT NULL,
  start_column   bigint NOT NULL,
  end_column     bigint NOT NULL,
  docstring      text,
  signature      text,
  visibility     text,
  is_exported    boolean,
  is_async       boolean,
  is_static      boolean,
  is_abstract    boolean,
  decorators     text,
  type_parameters text,
  return_type    text,
  file_seq       bigint NOT NULL,
  updated_at     bigint NOT NULL
);

CREATE TABLE edges (
  source           text COLLATE "C" NOT NULL REFERENCES nodes (id) ON DELETE CASCADE,
  target           text COLLATE "C" NOT NULL,
  kind             text COLLATE "C" NOT NULL,
  line_key         bigint NOT NULL,
  col_key          bigint NOT NULL,
  line             bigint,
  col              bigint,
  provenance       text,
  metadata         text,
  source_file_path text COLLATE "C" NOT NULL,
  PRIMARY KEY (source, target, kind, line_key, col_key)
);

CREATE TABLE unresolved_refs (
  ref_id         uuid PRIMARY KEY,
  seq            bigint NOT NULL,
  from_node_id   text NOT NULL,
  reference_name text NOT NULL,
  reference_kind text NOT NULL,
  line           bigint NOT NULL,
  col            bigint NOT NULL,
  candidates     text,
  file_path      text COLLATE "C" NOT NULL,
  language       text NOT NULL,
  status         text NOT NULL,
  name_tail      text NOT NULL
);

CREATE TABLE name_segment_vocab (
  segment text COLLATE "C" NOT NULL,
  name    text COLLATE "C" NOT NULL,
  PRIMARY KEY (segment, name)
);

CREATE TABLE project_metadata (
  key        text COLLATE "C" PRIMARY KEY,
  value      text NOT NULL,
  updated_at bigint NOT NULL
);

CREATE INDEX idx_nodes_name ON nodes (name);
CREATE INDEX idx_nodes_qualified_name ON nodes (qualified_name);
CREATE INDEX idx_nodes_file_line ON nodes (file_path, start_line);
CREATE INDEX idx_nodes_lower_name ON nodes (name_lower);
CREATE INDEX idx_edges_target_kind ON edges (target, kind) INCLUDE (source, line_key, col_key);
CREATE INDEX idx_unresolved_file_path ON unresolved_refs (file_path);
-- Serves the failed-refs retry pull (getFailedRefsByTails); tiny, since failed rows are few.
CREATE INDEX idx_unresolved_failed_tail ON unresolved_refs (name_tail) WHERE status = 'failed';
