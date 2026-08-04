# Location Filtering + Submit-URL Root Resolution — Design

## Problem

Two follow-ups to the D1 rebuild:

1. **Submitting a specific service or layer URL produces broken or narrowly-scoped data.** Right now, pasting a URL like `https://gis.hennepin.us/arcgis/rest/services/HennepinData/TRANSPORTATION/MapServer/0` (a single layer resource) is misread by the crawler: `isCatalogUrl` doesn't recognize a trailing numeric layer segment as anything special, so `crawlService` fetches the layer's own JSON (which has no `layers`/`tables` array) and treats it as if it were a zero-layer service. Even a well-formed bare service URL (`.../MapServer`) only indexes that one service, when in practice a user pasting any link from a site almost always wants the whole site indexed.
2. **There's no way to search or browse by geography.** Most layers carry a footprint (bounding extent) from ArcGIS, but nothing captures, stores, or exposes it. A user searching a broad term (e.g. "parcels") gets results from every indexed county in the country with no way to narrow to "just the ones near here."

## Scope

Two independent, small-to-medium features, designed together but implementable (and reviewable) as separate tracks:

- **Feature A — Resolve submitted URLs to their site root.**
- **Feature B — Location filtering** (crawl-time footprint capture + reprojection, query-time bbox filtering, a map in the Search view).

No auth, no migration of existing data required (D1 schema changes are additive), stays on Cloudflare Workers + Hono + D1, matches all Global Constraints from the original rebuild's design doc.

---

## Feature A: Resolve submitted URLs to their site root

### Behavior

Any URL submitted via `POST /api/servers` — whether it points at a catalog root, a folder, a specific service, or a specific layer — is resolved to its site's root catalog URL (everything up through and including `/rest/services`) *before* being stored or enqueued. The entire site is then crawled, not just the submitted resource.

This means a folder URL (`.../rest/services/Utilities`) no longer scopes a crawl to just that folder — it also expands to the full root. This is a deliberate simplification: there is no longer a way to submit a URL that indexes anything narrower than "the whole site." (If narrower scoping is ever wanted again, it would need to be a separate, explicit UI affordance — not implied by which URL was pasted.)

### Design

- **`src/arcgis.js`**: add `getArcGISBaseUrl(url)`, extracting the root via `url.match(/^(https?:\/\/[^/]+\/(?:.*\/)?rest\/services)/)` (the optional group handles both a URL with a path prefix before `/rest/services`, e.g. `.../arcgis/rest/services`, and one without, e.g. `https://host/rest/services` directly). Returns `null` if the URL doesn't contain `/rest/services` at all (shouldn't happen given `isValidArcGISUrl` already gated on this, but the function should be safe to call standalone).
- **`src/routes/servers.js`**: in `POST /servers`, after `isValidArcGISUrl(url)` passes, compute `const resolvedUrl = getArcGISBaseUrl(url)` and use `resolvedUrl` for everything downstream (`submitServer`, the queue message's `baseUrl`, and the per-URL result's `url` field). The per-URL result now reports the *resolved* URL, not the originally-typed one — this is what's actually being tracked/crawled/deduped, and what the Manage table will show.
- **No crawler changes.** `crawlServer`'s `isCatalogUrl(baseUrl)` branch already handles a bare `/rest/services` root correctly (it's unambiguously a catalog). The single-service crawl path (`isRoot: true` in `crawlService`) becomes unreachable via the public submission flow but stays in the code, still covered by its existing unit tests, since `crawlServer` is a general-purpose function not only called via this one route.
- **Manage UI**: no changes needed — it already just renders whatever `base_url` is stored, which will now always be a root URL.

### Testing

- `getArcGISBaseUrl` pure-function tests: catalog root (no-op), folder URL, bare service URL, single-layer URL, URL with a trailing slash, URL with `?f=json` already appended.
- Route-level test: submitting a layer URL and a bare service URL both result in a `servers.base_url` equal to the resolved root; submitting two different resources from the same site dedups to one server row (`status: 'duplicate'` on the second).

---

## Feature B: Location filtering

### Data model additions

```sql
ALTER TABLE layers ADD COLUMN extent_xmin REAL;
ALTER TABLE layers ADD COLUMN extent_ymin REAL;
ALTER TABLE layers ADD COLUMN extent_xmax REAL;
ALTER TABLE layers ADD COLUMN extent_ymax REAL;
ALTER TABLE layers ADD COLUMN bbox_xmin REAL;  -- WGS84 (EPSG:4326), reprojected
ALTER TABLE layers ADD COLUMN bbox_ymin REAL;
ALTER TABLE layers ADD COLUMN bbox_xmax REAL;
ALTER TABLE layers ADD COLUMN bbox_ymax REAL;

ALTER TABLE services ADD COLUMN bbox_xmin REAL;  -- WGS84, aggregate across this service's layers
ALTER TABLE services ADD COLUMN bbox_ymin REAL;
ALTER TABLE services ADD COLUMN bbox_xmax REAL;
ALTER TABLE services ADD COLUMN bbox_ymax REAL;

CREATE INDEX idx_services_bbox ON services(bbox_xmin, bbox_ymin, bbox_xmax, bbox_ymax);

CREATE TABLE epsg_defs (
  wkid INTEGER PRIMARY KEY,
  proj4_def TEXT NOT NULL,
  fetched_at TEXT NOT NULL
);
```

`extent_*` columns hold the layer's raw extent in its native CRS (kept for reference/debugging, not used in queries). `bbox_*` columns hold the WGS84-reprojected footprint used for map display and filtering — nullable, since a layer may have no extent, or reprojection may fail (unsupported/undefined CRS). `services.bbox_*` is the min/max envelope across that service's layers with a valid `bbox_*`; also nullable if none of its layers have one.

`epsg_defs` caches proj4 definition strings by WKID so the same coordinate system — near-universally shared across every layer in a catalog, and often across many catalogs from the same state/vendor — is fetched from epsg.io at most once, ever.

### Crawler changes (`src/crawler.js`, `src/arcgis.js`)

- `fetchLayerDetail` captures `detail.extent` (`xmin`/`ymin`/`xmax`/`ymax`) and the extent's own `spatialReference` (`wkid` or `latestWkid`), falling back to the parent service's `spatialReference` if the layer's extent doesn't carry one (ArcGIS layer extents usually do, but not always).
- New helper, e.g. `src/reproject.js`: `async function reprojectToWgs84(env, wkid, extent)`.
  1. If `wkid` is `4326`/`4269` (already geographic — treat as a no-op, WGS84/NAD83 are close enough at this scale) → return the extent unchanged.
  2. Check `proj4.defs(wkid)` — proj4js ships built-in defs for common ones including `3857` (Web Mercator); if known, reproject directly.
  3. Otherwise, check the `epsg_defs` D1 cache for this `wkid`. If present, register it with `proj4.defs(...)` and reproject.
  4. Otherwise, fetch `https://epsg.io/{wkid}.proj4` (short timeout, matching the pattern already used for ArcGIS fetches), cache the result in `epsg_defs`, register it, and reproject.
  5. Any failure at any step (unknown wkid, fetch failure, malformed def) → return `null` (no bbox for this layer), and do **not** add this to `crawl_errors` — a missing footprint is an expected, non-exceptional outcome, not a crawl failure worth surfacing to the Manage UI.
- Reprojecting a bounding box means reprojecting all 4 corners (not just min/max points — a rotated/skewed projection can otherwise produce an incorrect envelope) and taking the new min/max. proj4js's `proj4(fromDef, toDef, [x, y])` operates on points; reproject all 4 corners of the extent and take the resulting envelope.
- After `upsertLayers` for a service, compute that service's aggregate bbox from whichever of its layers got a non-null `bbox_*`, and persist it via a new `db.js` function (e.g. `updateServiceBbox(db, serviceId)` run as part of the same crawl step, or folded into `upsertLayers` itself — an implementation detail for the plan).

### Query/API changes (`src/db.js`, `src/routes/search.js`)

- `search(db, query, typeFilter, bbox)` — `bbox` is `{xmin, ymin, xmax, ymax}` or `null`.
  - When `bbox` is provided, add a plain overlap condition against the joined `services` row: `NOT (s.bbox_xmax < ?xmin OR s.bbox_xmin > ?xmax OR s.bbox_ymax < ?ymin OR s.bbox_ymin > ?ymax)` (standard axis-aligned bbox intersection; a service with null bbox columns never matches, which is correct — it has no known footprint).
  - When `query` is non-empty: existing FTS path, with the bbox condition added to the same query (still one round trip, still parameter-count-safe — no per-row parameters here, `bbox` is always exactly 4 fixed params regardless of result size).
  - When `query` is empty and `bbox` is provided: a different, simpler query — no `search_fts` involved at all, just `SELECT ... FROM services WHERE bbox overlaps AND (type filter)`, `matchingLayers` empty array in the result shape (there's no text match to attribute to specific layers in this mode).
  - When both `query` and `bbox` are empty/absent: unchanged — returns `[]` immediately, as today.
- Each result item gains `bbox: {xmin, ymin, xmax, ymax} | null` so the frontend can draw it.
- `GET /api/search` route: accept an optional `bbox=xmin,ymin,xmax,ymax` query param, parsed to 4 floats (400 on malformed input), and no longer short-circuits to `[]` when `q` is absent *if* `bbox` is present.

### Frontend changes (`public/`)

- Add MapLibre GL JS via CDN (`<script src="https://unpkg.com/maplibre-gl@.../maplibre-gl.js">` + matching CSS) to `index.html`, with a `raster` tile source pointed at OpenStreetMap's standard tile endpoint (`https://tile.openstreetmap.org/{z}/{x}/{y}.png`, with the required attribution).
- A compact map panel in the Search view (new `public/js/map.js`), showing:
  - A rectangle per search result that has a `bbox` (skipping results with `bbox: null`).
  - A "Search this area" button that appears once the user has panned/zoomed away from the last-searched viewport; clicking it reads the map's current bounds and re-triggers search with those bounds as the `bbox` param (combined with whatever's currently in the text/type filters).
- `search.js`/`api.js` updated to pass `bbox` through to `GET /api/search` when active, and to hand results (with their `bbox`) to `map.js` for rendering.

### Testing

- `reprojectToWgs84`: unit tests with a mocked `fetch` (for the epsg.io call) and a mocked/real proj4 — covering known built-in wkid (3857), cache-hit wkid, cache-miss-then-fetch wkid, and failure (unfetchable/unknown wkid → `null`).
- `epsg_defs` cache behavior: a D1-backed test confirming a second lookup for the same wkid doesn't re-fetch.
- `db.js` `search()`: bbox-only mode (no query), query+bbox combined mode, confirm services without a bbox never match a bbox filter, confirm the type filter still works in bbox-only mode.
- No automated test for the MapLibre rendering itself (same rationale as the rest of the frontend — manual/curl-level verification, consistent with how Task 9 of the original rebuild was verified).

---

## Error handling

- Reprojection failures are silent-and-skipped (null bbox), not crawl errors — consistent with "a missing footprint is normal, not exceptional."
- A malformed `bbox` query param on `GET /api/search` returns 400, not a silently-ignored filter.
- `getArcGISBaseUrl` returning `null` (shouldn't happen given upstream validation, but defensively) should fall back to treating the raw submitted URL as-is rather than crashing the route.

## Out of scope (explicitly deferred)

- Per-layer footprints in the UI (only the service-level aggregate is shown/filtered on).
- A draw-your-own-box tool (viewport-based "search this area" only, per design discussion).
- Any coordinate systems proj4js/epsg.io can't resolve (extremely rare for US local-government ArcGIS deployments, but not zero).
- Reprojecting/backfilling footprints for services already indexed before this feature ships — they'll simply have null bboxes until their next re-crawl (via Retry or a future re-crawl mechanism, not built here).
