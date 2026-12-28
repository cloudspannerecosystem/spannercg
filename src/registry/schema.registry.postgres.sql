-- Copyright 2026 Google LLC
--
-- Use of this source code is governed by an MIT-style
-- license that can be found in the LICENSE file or at
-- https://opensource.org/licenses/MIT.

-- Registry schema for the PostgreSQL backend. Mirrors schema.registry.sql
-- (repo directory, cross-repo symbol link layer, job ledger). Applied inside
-- one transaction with `SET LOCAL search_path` pointing at the registry schema,
-- so table names here are unqualified. Key and ordered text columns use
-- COLLATE "C" (byte order = the order JavaScript-side code assumes).

CREATE TABLE schema_versions (
  component text COLLATE "C" PRIMARY KEY,
  version   integer NOT NULL
);

CREATE TABLE repos (
  repo_id           text COLLATE "C" PRIMARY KEY,
  git_remote        text,
  default_branch    text,
  graph_database    text NOT NULL,   -- for engine=postgres: the graph SCHEMA name
  languages         text[],
  head_sha          text,
  extractor_version text,
  artifact_policy   text NOT NULL DEFAULT 'optional' CHECK (artifact_policy IN ('optional', 'required')),
  writer_epoch      bigint NOT NULL DEFAULT 0,
  active_job_id     text,
  updated_at        timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE registry_files (
  repo_id     text COLLATE "C" NOT NULL REFERENCES repos ON DELETE CASCADE,
  file_path   text COLLATE "C" NOT NULL,
  fingerprint text NOT NULL,
  PRIMARY KEY (repo_id, file_path)
);

CREATE TABLE symbol_defs (
  repo_id     text COLLATE "C" NOT NULL REFERENCES repos ON DELETE CASCADE,
  file_path   text COLLATE "C" NOT NULL,
  symbol_hash bytea NOT NULL,
  symbol_norm text NOT NULL,
  symbol_full text NOT NULL,
  node_id     text NOT NULL,
  kind        text,
  PRIMARY KEY (repo_id, file_path, symbol_hash)
);

-- symbol_norm is deliberately NOT in INCLUDE: unbounded text can exceed the
-- btree row limit (2704 bytes); it is fetched from the heap.
CREATE INDEX defs_by_symbol ON symbol_defs (symbol_hash) INCLUDE (node_id, kind);

CREATE TABLE symbol_refs (
  repo_id     text COLLATE "C" NOT NULL REFERENCES repos ON DELETE CASCADE,
  file_path   text COLLATE "C" NOT NULL,
  symbol_hash bytea NOT NULL,
  edge_kind   text NOT NULL,
  symbol_norm text NOT NULL,
  version_ref text,
  node_id     text NOT NULL,
  occ_count   bigint NOT NULL,
  first_line  bigint,
  PRIMARY KEY (repo_id, file_path, symbol_hash, edge_kind)
);

CREATE INDEX refs_by_symbol ON symbol_refs (symbol_hash) INCLUDE (node_id, occ_count, first_line);

CREATE TABLE index_jobs (
  repo_id       text COLLATE "C" NOT NULL REFERENCES repos ON DELETE CASCADE,
  job_id        text COLLATE "C" NOT NULL,
  epoch         bigint NOT NULL,
  kind          text NOT NULL,
  target_sha    text NOT NULL,
  corpus_hash   text,
  state         text NOT NULL,
  stage_detail  text,
  artifact_uri  text,
  error_stage   text,
  error_message text,
  log_uri       text,
  worker        text,
  heartbeat_at  timestamptz,
  created_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at   timestamptz,
  PRIMARY KEY (repo_id, job_id)
);

-- listRecentJobs; also serves the app-side 90-day sweep.
CREATE INDEX index_jobs_recent ON index_jobs (repo_id, created_at DESC);

CREATE TABLE job_planned_files (
  repo_id   text COLLATE "C" NOT NULL,
  job_id    text COLLATE "C" NOT NULL,
  seq       bigint NOT NULL,
  file_path text NOT NULL,
  PRIMARY KEY (repo_id, job_id, seq),
  FOREIGN KEY (repo_id, job_id) REFERENCES index_jobs ON DELETE CASCADE
);

CREATE TABLE job_events (
  repo_id    text COLLATE "C" NOT NULL,
  job_id     text COLLATE "C" NOT NULL,
  seq        bigint NOT NULL,
  at_time    timestamptz NOT NULL DEFAULT clock_timestamp(),
  from_state text,
  to_state   text NOT NULL,
  detail     text,
  PRIMARY KEY (repo_id, job_id, seq),
  FOREIGN KEY (repo_id, job_id) REFERENCES index_jobs ON DELETE CASCADE
);
