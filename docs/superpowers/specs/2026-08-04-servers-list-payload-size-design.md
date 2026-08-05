# Servers List Payload Size — Design

## Problem

`GET /api/servers` returns 2.4+MB of JSON, and the browser buckles parsing it. `manage.js` also polls this endpoint every 5 seconds, so the cost recurs continuously while the Manage tab is open.

Measured against the remote D1 database:
- `servers` has 3,078 rows.
- `crawl_errors` alone accounts for ~1.59MB of ~1.9MB of raw column bytes across the table (84%). 167 rows have over 1KB of `crawl_errors` each; the worst (`maps.scottsdaleaz.gov`) has ~107KB.
- `listServers()` selects `crawl_errors` for every row and the route returns it verbatim, but `manage.js`'s `rowHtml()` only renders a given row's `crawl_errors` array when that row's error toggle has been clicked — for the vast majority of rows on any given page load, this data is fetched, parsed, and serialized for nothing.

## Scope

Two changes to `GET /api/servers`, one new endpoint, and the corresponding `manage.js` updates:

1. Drop `crawl_errors` from the list response; replace with a cheap `error_count`.
2. Paginate the list (fixed page size 50) so the row count itself stays bounded as more servers get submitted over time.
3. New `GET /api/servers/:id/errors` to fetch one server's full `crawl_errors` on demand.

No auth, no schema change (both `error_count` and pagination are computed from existing columns), stays on Cloudflare Workers + Hono + D1.

---

## API changes

### `GET /api/servers`

Query params: `page` (1-indexed, default `1`). Page size is fixed at 50 (not client-configurable).

Response shape changes from a bare array to:
```json
{
  "servers": [ { "id": 1, "base_url": "...", "name": "...", "status": "...", "error": null, "error_count": 3, "submitted_at": "...", "last_crawled_at": "...", "service_count": 12 } ],
  "page": 1,
  "pageSize": 50,
  "totalCount": 3078
}
```
Each row drops `crawl_errors` and gains `error_count` (integer, `0` if null/empty), computed in SQL via `json_array_length(crawl_errors)` — the JSON blob itself is never selected or parsed for the list view.

`db.js`: `listServers(db, { page, pageSize })` runs a `SELECT ... LIMIT ?N OFFSET ?N` ordered by `submitted_at DESC` (unchanged ordering) plus a separate `SELECT COUNT(*) FROM servers` for `totalCount`. If the requested `page` is beyond the last valid page, it's clamped server-side to the last valid page (`max(1, ceil(totalCount / pageSize))`) rather than returning an error or an empty page.

### `GET /api/servers/:id/errors`

Returns `{ "crawl_errors": [ { "url": "...", "reason": "..." }, ... ] }` for one server. 404 (`{ "error": "Server not found" }`) if the id doesn't exist, matching the existing `getServer`-backed 404 in the retry route.

`db.js`: new `getServerErrors(db, id)` selects just `crawl_errors` for one row and returns the parsed array (or `null` if the server doesn't exist, for the route to turn into a 404).

---

## Frontend changes (`manage.js`)

- New module-level `currentPage` state, starting at `1`.
- `loadServers()` takes no page changes of its own — it calls `listServers(currentPage)` (updated `api.js` signature) and renders `servers`, plus pagination controls (Prev/Next + page numbers) below the table, built from `page`/`pageSize`/`totalCount`.
- The existing 5s poll (`setInterval(() => { loadServers(); ... })`) keeps refreshing whatever page the admin is currently on, instead of implicitly always showing page 1 — `loadServers()` reads the current `currentPage` value each time it's called.
- Page-number/Prev/Next clicks update `currentPage` and call `loadServers()` immediately (not waiting for the next poll tick).
- Submitting new URLs (`onSubmit`) resets `currentPage = 1` before calling `loadServers()`, since new servers appear at the top (`submitted_at DESC`) and should be visible immediately.
- Error toggle (`rowHtml` / the click handler currently in `loadServers`): on first expand of a given server id, fetch `GET /api/servers/:id/errors` (new `getServerErrors(id)` in `api.js`), cache the result in a module-level `Map<id, crawl_errors[]>`, then render. Subsequent expands of the same id reuse the cached value without a new fetch. Collapsing just hides the row (cache is kept). `onRetry(id)` deletes that id from the cache before re-loading, since a retry invalidates whatever errors were previously recorded.
- A failed errors fetch renders `Failed to load errors` inline in that row's expansion (not a full-table failure) and does not cache anything, so a later click retries the fetch.
- `errorCount` in `rowHtml` comes from `server.error_count` (from the list payload) rather than `server.crawl_errors.length`.

---

## Error handling

- Out-of-range `page` (too high, non-numeric, ≤0): clamps to the last valid page server-side, same treatment for all cases — no 400s for pagination params, since the manage UI is the only caller and always sends a valid page from its own state.
- `GET /api/servers/:id/errors` for a non-numeric or nonexistent id: 404, matching the existing pattern.
- Errors-fetch failures in the UI degrade to an inline message in the expanded row, not a thrown error that breaks the table render.

## Testing

- `test/` (db.js): pagination correctness (`page`/`pageSize`/`totalCount`, `LIMIT`/`OFFSET` boundaries, clamping past the last page), `error_count` correctness for rows with 0/1/many crawl errors, `getServerErrors` for existing/missing ids.
- `test/` (routes/servers.js): paginated `GET /servers` response shape, `GET /servers/:id/errors` happy path and 404.
- Manual: confirm a full page (50 rows, including rows that previously had large `crawl_errors`) is on the order of tens of KB, not MB.

## Out of scope (explicitly deferred)

- Filtering/sorting controls on the Manage table (status filter, etc.) — not present today, not being added here.
- Configurable page size — fixed at 50 per the current design decision; can be revisited if it proves wrong in practice.
- Gzip/response-compression tuning — the fix here is reducing payload size and row count directly, not compressing a still-large payload.
