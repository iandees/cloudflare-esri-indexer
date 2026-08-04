CREATE TABLE servers (
  id INTEGER PRIMARY KEY,
  base_url TEXT UNIQUE NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  error TEXT,
  crawl_errors TEXT,
  submitted_at TEXT,
  last_crawled_at TEXT,
  service_count INTEGER DEFAULT 0
);

CREATE TABLE services (
  id INTEGER PRIMARY KEY,
  server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  url TEXT UNIQUE NOT NULL,
  name TEXT,
  mapname TEXT,
  service_identifier TEXT,
  service_type TEXT,
  description TEXT,
  service_description TEXT,
  doc_title TEXT,
  doc_subject TEXT,
  doc_category TEXT,
  doc_keywords TEXT,
  current_version TEXT,
  capabilities TEXT,
  spatial_reference TEXT,
  extent TEXT,
  auth_required INTEGER NOT NULL DEFAULT 0,
  indexed_at TEXT
);

CREATE INDEX idx_services_server_id ON services(server_id);

CREATE TABLE layers (
  id INTEGER PRIMARY KEY,
  service_id INTEGER NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  layer_id INTEGER NOT NULL,
  name TEXT,
  layer_type TEXT,
  geometry_type TEXT,
  description TEXT,
  display_field TEXT,
  min_scale REAL,
  max_scale REAL,
  parent_layer_id INTEGER,
  fields TEXT,
  UNIQUE(service_id, layer_id)
);

CREATE INDEX idx_layers_service_id ON layers(service_id);

CREATE VIRTUAL TABLE search_fts USING fts5(
  title,
  body,
  kind UNINDEXED,
  service_id UNINDEXED,
  layer_id UNINDEXED,
  tokenize = 'trigram'
);
