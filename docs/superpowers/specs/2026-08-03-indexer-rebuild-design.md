# ArcGIS Service Indexer Rebuild — Design

## Problem

The current app (Hono on Cloudflare Workers, two KV namespaces) has three problems at the target scale of hundreds of servers / thousands of layers:

1. **Search is slow and will hit a hard ceiling.** `/api/search` loads a single `__search_index__` JSON blob out of KV and linearly scans its terms on every request. KV values cap at 25MB, which this blob will approach well before "thousands of layers."
2. **The UI is messy.** Two separate static HTML pages (`index.html` search page, `add-more.html` admin page), default browser styling, button-triggered search only.
3. **Adding servers is clumsy.** A raw newline-separated URL textarea with only pass/fail feedback per submission; no dedup, no clear per-URL status.

There's also a live bug: in the queue consumer, indexing a single (non-catalog) service calls `updateSearchIndices(env, serviceKey, serviceData)` where `serviceKey` is never defined in that code path — it throws and the message retries to the dead-letter queue. Only catalog-URL submissions (where `serviceKey` is defined) currently work.

## Scope

Full rebuild, fresh start — no migration of existing KV data. Stays on Cloudflare Workers + Hono. Personal/internal tool, no auth.

## Architecture overview

Replace both KV namespaces with a single **D1 database** (relational tables + an FTS5 full-text index). Cloudflare Queues remains for background crawling, parallelized at two levels: within a crawl (a service's layers are fetched concurrently in batches) and across crawls (queue consumer concurrency lets multiple servers crawl at once). The frontend becomes a single-page app instead of two separate HTML files.

## Data model (D1)

```sql
servers(
  id INTEGER PRIMARY KEY,
  base_url TEXT UNIQUE NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',   -- queued | crawling | done | error
  error TEXT,
  crawl_errors TEXT,                        -- JSON array of {url, reason} for partial failures
  submitted_at TEXT,
  last_crawled_at TEXT,
  service_count INTEGER DEFAULT 0
)

services(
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
  spatial_reference TEXT,     -- JSON
  extent TEXT,                -- JSON
  auth_required INTEGER DEFAULT 0,   -- boolean: ArcGIS "499 Token Required"
  indexed_at TEXT
)

layers(
  id INTEGER PRIMARY KEY,
  service_id INTEGER NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  layer_id INTEGER NOT NULL,      -- the ArcGIS layer/table id within the service
  name TEXT,
  layer_type TEXT,                -- raw ArcGIS value: "Feature Layer" | "Table" | etc.
  geometry_type TEXT,
  description TEXT,
  display_field TEXT,
  min_scale REAL,
  max_scale REAL,
  parent_layer_id INTEGER,        -- normalized from parentLayerId OR parentLayer.id
  fields TEXT,                    -- JSON array of {name, type, alias, length}
  UNIQUE(service_id, layer_id)
)

CREATE VIRTUAL TABLE search_fts USING fts5(
  title,
  body,
  kind UNINDEXED,         -- 'service' | 'layer'
  service_id UNINDEXED,
  layer_id UNINDEXED,
  tokenize = 'trigram'
);
```

One `search_fts` row per service and per layer.

- Service `body` = name + mapname + serviceIdentifier + description + serviceDescription + doc_title + doc_subject + doc_category + doc_keywords
- Layer `body` = name + description + displayField
- Ranking via `bm25()`. Trigram tokenizer gives substring/typo resilience — true fuzzy edit-distance isn't native to SQLite FTS5; trigram is the closest practical option and what Cloudflare recommends for D1 full-text search.
- `base_url` / `url` uniqueness gives dedup for free via `INSERT OR IGNORE`.

### Real-world validation

Verified against a live catalog (`sawyercountygov.org/server/rest/services`) and the ArcGIS REST API docs for MapService:

- **Some services require tokens.** `Parcel` and `Political_Boundaries` on that server both return `{"error":{"code":499,"message":"Token Required"}}`. Catalogs commonly mix public and secured services — this is treated as a distinct outcome (`auth_required`), not a generic crawl failure, so the Manage UI can show "🔒 Requires authentication" instead of a red error.
- **Layer hierarchy field names vary by server version.** Newer ArcGIS Server versions (this one: `currentVersion: 12`, cimVersion 3.6) return `parentLayer` (object/null) and `subLayers` (array) instead of the older `parentLayerId`/`subLayerIds`. The crawler normalizes both into `parent_layer_id`.
- **`documentInfo` (Title/Subject/Category/Keywords) carries real searchable metadata** beyond the raw service name — e.g. a service named `WaterbodiesCollection` may have keywords like "Wisconsin," "Hydrology" that help search. Folded into the service search body.
- Coded-value field `domain`s (e.g. a layer's `HYDROTYPE` field enumerating "Lake/Pond," "Reservoir Flowage," "Stream/River") are informative but explicitly **out of scope for v1** — indexing enum value labels is a much larger surface for uncertain search payoff.

## Backend (Hono routes)

- `POST /api/servers` — bulk submit `{urls: [...]}`. `INSERT OR IGNORE` per URL against `servers.base_url` (dedup for free), enqueues a crawl job per newly-inserted URL, returns per-URL result: `queued` | `duplicate` | `invalid`.
- `GET /api/servers` — list all servers with status, error/crawl_errors, service_count, timestamps. Replaces `progress-list` + `server-stats`.
- `GET /api/search?q=&type=` — FTS5 query (`bm25()` ranked), results grouped into the existing service+matching-layers shape the UI already expects.
- `GET /api/services/:id` — service detail with its layers.
- `GET /api/stats` — `SELECT COUNT(*)` against `servers`/`services`.
- `POST /api/servers/:id/retry` — re-enqueue a failed server's crawl.
- **Drop** `/api/top-secret-clear-kv-*`. An unauthenticated destructive HTTP endpoint is a footgun even on a personal tool. Replaced by a documented `wrangler d1 execute` reset script for when a full wipe is actually wanted.

### Queue consumer

One message = one server to crawl. The crawl function walks the catalog/service tree and fetches a service's layers in concurrency-limited batches (~10–15 at a time) rather than the current one-at-a-time sequential loop. Rows are written via `env.DB.batch()`. `max_concurrency` is set on the queue consumer so multiple servers crawl in parallel. This also fixes the `serviceKey` bug (the whole indexing path is rewritten).

## Frontend

Single page, two views toggled client-side (no more `add-more.html`):

- **Search** (default view): live search-as-you-type (debounced), since D1 FTS is fast enough not to need a submit button. Results grouped by service showing matching layers, with type filter chips.
- **Manage**: bulk-URL textarea submit with immediate per-URL feedback (queued/duplicate/invalid), and a status table (queued/crawling/done/error/auth-required) polling `GET /api/servers`, with a retry action on errored servers.

Actual visual design (typography, color, layout) is deliberately not settled in this spec — it'll be worked out with the frontend-design skill during implementation.

## Error handling

- A single bad layer fetch doesn't fail its service; a single bad service doesn't fail its server's crawl. Partial failures collected in `servers.crawl_errors` (JSON array) and surfaced in the Manage table.
- A service/layer returning ArcGIS's `499`/"Token Required" is recorded as `auth_required`, distinct from other errors.
- A server's crawl is only marked `error` outright if the root catalog/service URL itself is unreachable.
- Invalid/non-ArcGIS submitted URLs are rejected at submit time (unchanged behavior from today).

## Testing

Personal-scale tool — not chasing full coverage:

- vitest + `@cloudflare/vitest-pool-workers` for pure-function helpers (URL/catalog parsing — where the current bug lives, and the `parentLayerId`/`parentLayer` normalization) and the search-query/grouping logic.
- Manual `wrangler dev` smoke test crawling a couple of real public ArcGIS servers (including one with a mix of public and token-required services, to exercise that path) before deploy.
