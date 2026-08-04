# Manage UX Improvements + Shareable URLs — Design

## Problem

Five follow-ups from using the rebuilt indexer:

1. The Manage table shows an error *count* per server but not what the errors actually were, so a failed/partial crawl gives no way to diagnose it without querying D1 directly.
2. A server's identity is often not derivable from its URL alone — "who runs this?" requires clicking through to the raw ArcGIS site and reading its metadata.
3. There's no way to see everything indexed from one particular server — you can search by text/type/location, but not "show me everything from this site."
4. The app has no URL state: switching to Manage, or running a search, doesn't change the address bar, so nothing is bookmarkable, shareable, or reachable via browser Back/Forward.
5. The server/service counts in the header only load once on page load, so they visibly go stale while the Manage table's own polling shows crawls completing in real time right below them.

## Scope

Five small-to-medium, related pieces, all touching the Search/Manage frontend and (for #2/#3) a small amount of backend:

- **A. Crawl error detail** (Manage-only, no backend change)
- **B. Optional server name at submission**
- **C. `server:` search filter + click-through from Manage**
- **D. Full client-side routing** (shareable/bookmarkable URLs, back/forward support)
- **E. Live-updating header stats**

No auth, additive schema change only, stays on Cloudflare Workers + Hono + D1, no build step (plain script tags, matches the rest of `public/js`).

---

## A. Crawl error detail

`servers.crawl_errors` (a JSON array of `{url, reason}`) is already stored and already returned by `GET /api/servers` — nothing to add server-side. In `public/js/manage.js`, the `(${errorCount} errors)` text becomes a `<button>` (or similar clickable element) that toggles an inline expansion: an indented list of `{url, reason}` pairs rendered directly below that table row (an extra `<tr>` with a full-width `<td>`, shown/hidden via a class toggle — kept as plain state in a per-row `Set` of expanded server IDs so the expansion survives the 5s poll re-render).

---

## B. Optional server name

### Data model
```sql
ALTER TABLE servers ADD COLUMN name TEXT;
```
Nullable, additive.

### Submission format
The Manage textarea's placeholder/label updates to document the optional `URL | name` format. Each line is split on the first `|`; both sides trimmed. A line with no `|` has `name: null`.

### Backend
- `submitServer(db, baseUrl, submittedAt, name)` — `INSERT ... ON CONFLICT(base_url) DO UPDATE SET name = COALESCE(excluded.name, servers.name)` (plus the existing atomic `ON CONFLICT DO NOTHING`-then-`SELECT` pattern for the duplicate-detection status, adapted to also apply the name update). Concretely: the initial `INSERT ... ON CONFLICT DO NOTHING RETURNING id` approach from the original design no longer fits cleanly once a conflict needs a name update rather than being a no-op — this needs `ON CONFLICT DO UPDATE` with a `RETURNING id` and a way to distinguish "was this a fresh insert (queued) or an update (duplicate)" from the result alone (e.g. compare `xmax` isn't portable in SQLite; instead, keep the existing SELECT-first-if-conflict shape, but have the fallback branch also run the name-update `UPDATE ... WHERE base_url = ?` when a name was provided). Exact statement shape is a plan-level detail.
- `POST /servers` parses `URL | name` per submitted line (same split-and-trim as the frontend, since the API may be called directly) before validating/resolving/submitting.
- `listServers()` includes `name` in its SELECT.

### Display
Manage table's first column shows `name` if set (bold/primary), with the URL as a secondary line (or vice versa if no name) — exact layout is a plan-level detail, but name (when present) is the primary label.

---

## C. `server:` search filter + click-through

### Backend
- `search(db, query, typeFilter, bbox, serverFilter)` — `serverFilter` is a `base_url` string or `null`. Resolved once to a `server_id` (a plain `SELECT id FROM servers WHERE base_url = ?`; no match → filter matches nothing, same null-safety pattern as the existing bbox/type filters). Both the FTS-mode query and the no-text-query "browse" mode query (currently named for bbox-only browsing — generalizes to "browse with any combination of type/bbox/server filters, no text") gain `AND (?N IS NULL OR s.server_id = ?N)`.
- The **existing bbox-only mode generalizes**: today, `query` empty + `bbox` present triggers a plain non-FTS `services` scan. This becomes: `query` empty + (`bbox` OR `serverFilter` OR `typeFilter`, i.e. any filter at all) present → the same plain scan, now with all three filters combinable. `query` empty and no filters at all → still `[]` immediately (unchanged).
- `GET /api/search` gains a `server` query param (the raw `base_url` string, URL-decoded). The "return `[]`" short-circuit becomes `!query && !bbox && !server`.

### Frontend
- `search.js`: before running a search, the box's raw text is scanned for a whitespace-delimited token starting with `server:` (e.g. `server:https://sawyergis2.../rest/services`). If found, it's extracted as `serverFilter` and removed from the text used as the FTS `query` (the rest of the box's text, if any, is still used as a normal text query — combinable, e.g. `server:https://... parcels`).
- `manage.js`: the server's name/URL cell becomes a link that navigates (via the router, see D) to Search with the box set to exactly `server:<base_url>` (browsing that server's full index, no text query). The raw ArcGIS URL moves to a small separate external-link icon next to it (`target="_blank"`), preserving the "open the actual source site" affordance separately.

---

## D. Full client-side routing

### Deployment
`wrangler.toml`'s `[assets]` block gains `not_found_handling = "single-page-application"`, so Workers serves `index.html` for any path that doesn't match a real static file (`/manage`, or a direct-loaded shared search link, currently 404).

### Router
New `public/js/router.js`, replacing `main.js`'s current standalone `initTabs()`. Owns:
- **View routing:** `/` → Search tab active, `/manage` → Manage tab active. Tab-button clicks call a `navigateTo(path)` helper that updates the active tab/view and `pushState`s.
- **Search state in the URL:** `?q=&type=&bbox=&server=` on `/`. After each debounced search actually executes (not on every keystroke — the existing 250ms debounce already batches this), the router `pushState`s the new query params. `type` is only included when it differs from the "all checked" default (keeps default-state URLs clean); `bbox`/`server` included only when active.
- **Initial load:** on `DOMContentLoaded`, the router reads the current URL (path + query params) and initializes view + search-box/filter state from it *before* the first render (populating the search box, checkboxes, and triggering the router's "state changed" callback that `search.js` listens to) — so a shared link reproduces the exact view without a flash of the default state.
- **`popstate`:** re-derives view + search state from the (now-changed) URL the same way, without pushing a new entry.
- **Programmatic navigation:** exposes a `navigateToSearch({ q, type, bbox, server })` function, used by Manage's click-through (C) instead of duplicating URL-building logic.

`search.js` and `manage.js` (for the tab-switch trigger that used to live in `main.js`) consume the router rather than owning this state themselves.

---

## E. Live-updating header stats

`main.js`'s `loadStats()` call moves into `manage.js`'s existing `setInterval(loadServers, SERVERS_POLL_INTERVAL_MS)` — both run together every 5s while Manage is the active or has ever been initialized (matches the existing pattern where `initManageView()` always starts polling regardless of which tab is active, established in the location-filtering work). `main.js` still calls `loadStats()` once on initial load for the immediate first paint.

---

## Error handling

- Malformed `URL | name` lines (e.g. empty name after trimming) treat the name as absent, not an error — no new "invalid" status category.
- An unresolvable `server:` filter value (a URL that isn't in `servers.base_url`) filters to zero results, same as an unresolvable bbox — not a 400, since the frontend always constructs this value from a real, currently-listed server.
- A malformed/unparseable URL in the address bar on direct load (garbage query params) is handled the same way `GET /api/search` already handles bad input today (400 for bbox; unrecognized/empty `q`/`server`/`type` just behave as absent).

## Out of scope (explicitly deferred)

- Editing a server's name after submission (chosen: set-at-submission-time only, per design discussion).
- Merging/coalescing rapid-fire pushState entries from fast repeated searches into one history entry — each debounced search execution gets its own entry; if this proves noisy in practice it's a fast-follow, not built now.
- Any search-history UI (recent searches list, etc.) beyond what the browser's native back/forward already provides.
