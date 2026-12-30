-- Copyright 2026 Google LLC
--
-- Use of this source code is governed by an MIT-style
-- license that can be found in the LICENSE file or at
-- https://opensource.org/licenses/MIT.

-- Registry database schema (registry-schema-sketch.md §2, as frozen
-- 2026-08-17): the repo directory, the cross-repo symbol link layer, and the
-- job ledger. One `codegraph-registry` database per Spanner instance.
-- Decisions baked in: active_epoch CUT; repo_packages + packages_by_coord
-- DEFERRED (task #39); symbol_full / version_ref captured but NOT in any
-- STORING clause (backfill-vs-rebuild asymmetry).

CREATE TABLE repos (
  repo_id           STRING(128) NOT NULL,
  git_remote        STRING(MAX),
  default_branch    STRING(128),
  graph_database    STRING(128) NOT NULL,
  languages         ARRAY<STRING(32)>,
  head_sha          STRING(64),
  segment_root      STRING(64),
  extractor_version STRING(64),
  artifact_policy   STRING(16) NOT NULL DEFAULT ('optional'),
  writer_epoch      INT64 NOT NULL,
  active_job_id     STRING(64),
  status_summary    STRING(MAX),
  status_published_at TIMESTAMP OPTIONS (allow_commit_timestamp = true),
  updated_at        TIMESTAMP NOT NULL OPTIONS (allow_commit_timestamp = true),
) PRIMARY KEY (repo_id);

CREATE TABLE registry_files (
  repo_id     STRING(128) NOT NULL,
  file_path   STRING(MAX) NOT NULL,
  fingerprint STRING(64) NOT NULL,
) PRIMARY KEY (repo_id, file_path),
  INTERLEAVE IN PARENT repos ON DELETE CASCADE;

CREATE TABLE symbol_defs (
  repo_id      STRING(128) NOT NULL,
  file_path    STRING(MAX) NOT NULL,
  symbol_hash  BYTES(32) NOT NULL,
  symbol_norm  STRING(MAX) NOT NULL,
  symbol_full  STRING(MAX) NOT NULL,
  node_id      STRING(64) NOT NULL,
  kind         STRING(32),
) PRIMARY KEY (repo_id, file_path, symbol_hash),
  INTERLEAVE IN PARENT repos ON DELETE CASCADE;

CREATE INDEX defs_by_symbol ON symbol_defs(symbol_hash) STORING (symbol_norm, node_id, kind);

CREATE TABLE symbol_refs (
  repo_id      STRING(128) NOT NULL,
  file_path    STRING(MAX) NOT NULL,
  symbol_hash  BYTES(32) NOT NULL,
  edge_kind    STRING(32) NOT NULL,
  symbol_norm  STRING(MAX) NOT NULL,
  version_ref  STRING(128),
  node_id      STRING(64) NOT NULL,
  occ_count    INT64 NOT NULL,
  first_line   INT64,
) PRIMARY KEY (repo_id, file_path, symbol_hash, edge_kind),
  INTERLEAVE IN PARENT repos ON DELETE CASCADE;

CREATE INDEX refs_by_symbol ON symbol_refs(symbol_hash)
  STORING (symbol_norm, node_id, occ_count, first_line);

CREATE TABLE index_jobs (
  repo_id       STRING(128) NOT NULL,
  job_id        STRING(64) NOT NULL,
  epoch         INT64 NOT NULL,
  kind          STRING(16) NOT NULL,
  target_sha    STRING(64) NOT NULL,
  corpus_hash   STRING(64),
  state         STRING(24) NOT NULL,
  stage_detail  STRING(MAX),
  artifact_uri  STRING(MAX),
  error_stage   STRING(24),
  error_message STRING(MAX),
  log_uri       STRING(MAX),
  worker        STRING(128),
  heartbeat_at  TIMESTAMP OPTIONS (allow_commit_timestamp = true),
  created_at    TIMESTAMP NOT NULL OPTIONS (allow_commit_timestamp = true),
  finished_at   TIMESTAMP OPTIONS (allow_commit_timestamp = true),
) PRIMARY KEY (repo_id, job_id),
  INTERLEAVE IN PARENT repos ON DELETE CASCADE,
  ROW DELETION POLICY (OLDER_THAN(created_at, INTERVAL 90 DAY));

CREATE TABLE job_planned_files (
  repo_id   STRING(128) NOT NULL,
  job_id    STRING(64) NOT NULL,
  seq       INT64 NOT NULL,
  file_path STRING(MAX) NOT NULL,
) PRIMARY KEY (repo_id, job_id, seq),
  INTERLEAVE IN PARENT index_jobs ON DELETE CASCADE;

CREATE TABLE job_events (
  repo_id     STRING(128) NOT NULL,
  job_id      STRING(64) NOT NULL,
  seq         INT64 NOT NULL,
  at_time     TIMESTAMP NOT NULL OPTIONS (allow_commit_timestamp = true),
  from_state  STRING(24),
  to_state    STRING(24) NOT NULL,
  detail      STRING(MAX),
) PRIMARY KEY (repo_id, job_id, seq),
  INTERLEAVE IN PARENT index_jobs ON DELETE CASCADE;
