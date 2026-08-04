-- Rebuild search_fts using deterministic rowids so future upserts can delete/insert by rowid
-- (an O(1) FTS5 fast path) instead of filtering on service_id/kind, which are UNINDEXED
-- columns and force a full table scan on every single crawl. Service rows use rowid =
-- services.id; layer rows use rowid = -layers.id (negative, so the two ranges never collide).
DELETE FROM search_fts;

INSERT INTO search_fts (rowid, title, body, kind, service_id, layer_id)
SELECT
  id,
  COALESCE(name, service_identifier, ''),
  TRIM(
    COALESCE(mapname, '') || ' ' || COALESCE(service_identifier, '') || ' ' ||
    COALESCE(description, '') || ' ' || COALESCE(service_description, '') || ' ' ||
    COALESCE(doc_title, '') || ' ' || COALESCE(doc_subject, '') || ' ' ||
    COALESCE(doc_category, '') || ' ' || COALESCE(doc_keywords, '')
  ),
  'service',
  id,
  NULL
FROM services;

INSERT INTO search_fts (rowid, title, body, kind, service_id, layer_id)
SELECT
  -id,
  COALESCE(name, ''),
  TRIM(COALESCE(description, '') || ' ' || COALESCE(display_field, '')),
  'layer',
  service_id,
  layer_id
FROM layers;
