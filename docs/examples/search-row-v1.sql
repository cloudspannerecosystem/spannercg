-- Optional, for read-heavy graphs. Substitute pool_nodes for nodes in a pool.
-- Grant SELECT on this column only to readers of ALL fields below. Enable
-- SPANNERCG_SEARCH_ROW_V1=1 after backfill. Unset it to roll back reads.
-- Drop search_row_v1 after readers roll back to reclaim the storage.
-- Each write stores an additional derived string. Bound the input before
-- JSON escaping (at most six characters per input byte). NULL requests
-- the original projection for the entire snapshot.
ALTER TABLE nodes ADD COLUMN search_row_v1 STRING(MAX) AS (
  IF(BYTE_LENGTH(id) + BYTE_LENGTH(kind) + BYTE_LENGTH(name) +
     BYTE_LENGTH(qualified_name) + BYTE_LENGTH(file_path) + BYTE_LENGTH(language) +
     COALESCE(BYTE_LENGTH(docstring), 0) + COALESCE(BYTE_LENGTH(signature), 0) +
     COALESCE(BYTE_LENGTH(visibility), 0) + COALESCE(BYTE_LENGTH(decorators), 0) +
     COALESCE(BYTE_LENGTH(type_parameters), 0) + COALESCE(BYTE_LENGTH(return_type), 0)
     <= 400000,
     TO_JSON_STRING(JSON_ARRAY(
       id, kind, name, qualified_name, file_path, language, start_line, end_line,
       start_column, end_column, docstring, signature, visibility, is_exported,
       is_async, is_static, is_abstract, decorators, type_parameters, return_type,
       file_seq, updated_at)),
     NULL)
) STORED
