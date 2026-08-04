# Manage UX Improvements + Shareable URLs Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** (A) show crawl error details inline in Manage; (B) let servers be named at submission time; (C) filter/browse search results by server, with click-through from Manage; (D) make Search and Manage real, shareable, bookmarkable URLs with back/forward support; (E) keep the header stats live.

**Architecture:** A and E are small, self-contained frontend changes. B and C are backend-first (additive schema, then `db.js`/route changes) with a frontend layer on top. D is a new hand-rolled client-side router (`public/js/router.js`, History API — no framework, matching this project's no-build-step style) that owns tab switching and Search's URL state, which C's click-through and search-box parsing plug into.

**Tech Stack:** Same as the rest of the project — Cloudflare Workers, Hono, D1, Vitest + `@cloudflare/vitest-pool-workers` for backend; plain ES modules + the History API for frontend, no new dependencies.

## Global Constraints

- No auth, additive schema only (`ALTER TABLE ADD COLUMN`), stays on Cloudflare Workers + Hono + D1.
- **Node version workaround (critical, every shell command):** this environment's default shell resolves `node`/`npm`/`npx`/`wrangler` to an ancient Node 10.24.1. Before running any `node`/`npm`/`npx`/`wrangler` command, prefix it in the same shell invocation with:
  `export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && <command>`
  Shell state does not persist between tool calls — the prefix is required on every single invocation.
- **`vi.mock()` limitation:** `vi.mock()` does not intercept a module reachable from wrangler's `main` (`src/index.js`). Any test mocking `src/db.js`, `src/arcgis.js`, `src/crawler.js`, or `src/reproject.js` must use `vi.spyOn(moduleNamespace, 'exportName')` on an `import * as moduleNamespace from '...'` namespace object — see `test/crawler.test.js` for the established pattern. (Tasks in this plan mostly touch route/db tests, which hit real D1 directly and don't need this pattern — but keep it in mind if any task ends up mocking a `src/` module.)
- Every `db.js` function takes the D1 binding (`db`) as its first argument — verify call-site argument order against the real function signature before trusting a test assertion about it; this project has had real bugs from exactly this mismatch before.
- **Frontend has no automated test coverage** (matches the rest of `public/`). Verification is manual: `wrangler dev` + curl + `node --check` for syntax + careful logical tracing, and — for any DOM/event-driven state machine (this plan's router is the highest-risk piece of that kind) — build a small executable mock-DOM harness that imports and drives the *real* file's actual functions, the technique this project has successfully used before to catch a real client-side deadlock bug. No browser automation tool has been available in this environment for any task in this project to date; state explicitly in your report if that's still true rather than claiming visual verification you didn't do.
- This plan's tasks build on top of the still-open `location-filter` branch (bbox/map work) in this same worktree — not a fresh branch off `main`. Each task's "current file" content assumes every prior task in *this* plan has already landed, on top of that existing branch state.

---

## Task 1: Crawl error detail in Manage

**Files:**
- Modify: `public/js/manage.js`
- Modify: `public/styles.css`

**Interfaces:**
- Consumes: `server.crawl_errors` (already returned by `GET /api/servers`, already parsed to an array by `listServers()` — no backend change).
- Produces: nothing consumed by later tasks in this plan.

- [ ] **Step 1: Update `public/js/manage.js`**

Add a module-level `Set` near the top of the file (after the existing `SERVERS_POLL_INTERVAL_MS` constant) to track which rows' error details are expanded across the 5s poll's re-renders:

```js
const expandedErrorIds = new Set();
```

Replace the `rowHtml` function with:

```js
function rowHtml(server) {
  const errorCount = server.crawl_errors ? server.crawl_errors.length : 0;
  let retryBtn = '';
  if (server.status === 'error') {
    retryBtn = `<button class="retry-button" data-id="${server.id}">Retry</button>`;
  } else if (server.status === 'done') {
    retryBtn = `<button class="retry-button" data-id="${server.id}">Re-crawl</button>`;
  }

  const errorToggle = errorCount
    ? ` (<button class="error-toggle" data-id="${server.id}">${errorCount} error${errorCount === 1 ? '' : 's'}</button>)`
    : '';

  const expanded = expandedErrorIds.has(server.id);
  const errorDetailRow = (expanded && errorCount) ? `
    <tr class="error-detail-row">
      <td colspan="5">
        <ul class="error-detail-list">
          ${server.crawl_errors.map((e) => `<li><span class="error-detail-url">${escapeHtml(e.url)}</span> — ${escapeHtml(e.reason)}</li>`).join('')}
        </ul>
      </td>
    </tr>
  ` : '';

  return `
    <tr>
      <td><a href="${escapeHtml(server.base_url)}" target="_blank" rel="noopener">${escapeHtml(server.base_url)}</a></td>
      <td><span class="status-badge ${server.status}">${server.status}</span>${errorToggle}</td>
      <td>${server.service_count ?? 0}</td>
      <td>${server.last_crawled_at ? new Date(server.last_crawled_at).toLocaleString() : '—'}</td>
      <td>${retryBtn}</td>
    </tr>
    ${errorDetailRow}
  `;
}
```

In `loadServers()`, after the existing `tbody.querySelectorAll('.retry-button').forEach(...)` block, add:

```js
    tbody.querySelectorAll('.error-toggle').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = Number(btn.dataset.id);
        if (expandedErrorIds.has(id)) {
          expandedErrorIds.delete(id);
        } else {
          expandedErrorIds.add(id);
        }
        loadServers();
      });
    });
```

- [ ] **Step 2: Add styles to `public/styles.css`**

Append:

```css
.error-toggle {
  background: none;
  border: none;
  padding: 0;
  color: inherit;
  font: inherit;
  text-decoration: underline;
  cursor: pointer;
}

.error-detail-row td {
  background: var(--surface);
  padding: 0.5rem 0.6rem 0.75rem 1.5rem;
}

.error-detail-list {
  margin: 0;
  padding: 0;
  list-style: none;
  font-size: 0.8rem;
  color: var(--text-muted);
}

.error-detail-list li { margin-top: 0.3rem; }
.error-detail-url { font-family: var(--mono); word-break: break-all; }
```

- [ ] **Step 3: Verify manually**

Run: `export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && node --check public/js/manage.js` — expect no output (syntax OK).

Run: `export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && npm run dev`, then in another terminal:
1. Submit a URL that will produce at least one crawl error (e.g. `https://sawyergis2.sawyercountygov.org/server/rest/services`, which has two token-required services that show up in `crawl_errors`... actually check: `auth_required` services are NOT added to `crawl_errors` per the original design — verify by checking what actually populates `crawl_errors` for this known server, or submit a URL you know will 404/fail a sub-item, e.g. append a bogus folder segment to a real catalog root). Confirm via `curl -s http://localhost:PORT/api/servers | node -e "..."` (or similar) that the submitted/crawled server actually has a non-empty `crawl_errors` array before trying the UI — if the known test server doesn't produce any, submit something that will (e.g. a catalog with one working service and one deliberately-bad folder appended, if you can construct one, or just verify the code path with a server you know errors on from this project's history).
2. Confirm the "N errors" button is clickable and expands/collapses the detail row inline, and that toggling and then waiting for the next 5s poll doesn't collapse it back (state persists via `expandedErrorIds`).

If no browser tool is available (expected, per Global Constraints), verify via curl (`GET /api/servers`, confirm `crawl_errors` shape) plus a careful read-through of the click/render logic — state explicitly in your report which you did.

- [ ] **Step 4: Commit**

```bash
git add public/js/manage.js public/styles.css
git commit -m "Show crawl error details inline in Manage"
```

---

## Task 2: Optional server name at submission

**Files:**
- Create: `migrations/0003_server_name.sql`
- Modify: `src/db.js`
- Modify: `src/routes/servers.js`
- Modify: `public/index.html`
- Test: `test/db.test.js`
- Test: `test/routes/servers.test.js`

**Interfaces:**
- Produces: `submitServer(db, baseUrl, submittedAt, name = null)` (extends the existing 3-arg signature, backward compatible), `servers.name` returned by `listServers`/`getServer`.
- Consumed by: Task 4 (Manage table's name display + click-through).

- [ ] **Step 1: Write and apply the migration**

Create `migrations/0003_server_name.sql`:

```sql
ALTER TABLE servers ADD COLUMN name TEXT;
```

Run:
```bash
export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && npm run migrate:local
export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && npm run migrate:remote
```
Expected: both report `0003_server_name.sql` applied successfully.

- [ ] **Step 2: Write the failing tests for `db.js`**

Add to `test/db.test.js`, inside the existing `describe('listServers / getServer / updateServerStatus / retryServer', ...)` block (or a new adjacent `describe` — either is fine, but reuse the file's existing `submitServer`/`getServer` imports, don't re-import):

```js
describe('submitServer with a name', () => {
  it('stores the name on a fresh submission', async () => {
    const { id } = await submitServer(env.DB, 'https://host/rest/services', '2026-01-01T00:00:00Z', 'Example County GIS');
    const server = await getServer(env.DB, id);
    expect(server.name).toBe('Example County GIS');
  });

  it('updates the name on a duplicate submission when a new name is provided', async () => {
    const first = await submitServer(env.DB, 'https://host/rest/services', '2026-01-01T00:00:00Z', 'Old Name');
    const second = await submitServer(env.DB, 'https://host/rest/services', '2026-01-02T00:00:00Z', 'New Name');
    expect(second.status).toBe('duplicate');
    expect(second.id).toBe(first.id);
    const server = await getServer(env.DB, first.id);
    expect(server.name).toBe('New Name');
  });

  it('leaves an existing name untouched when a duplicate submission has no name', async () => {
    const first = await submitServer(env.DB, 'https://host/rest/services', '2026-01-01T00:00:00Z', 'Keep Me');
    await submitServer(env.DB, 'https://host/rest/services', '2026-01-02T00:00:00Z', null);
    const server = await getServer(env.DB, first.id);
    expect(server.name).toBe('Keep Me');
  });

  it('leaves name null when never provided', async () => {
    const { id } = await submitServer(env.DB, 'https://host/rest/services', '2026-01-01T00:00:00Z');
    const server = await getServer(env.DB, id);
    expect(server.name).toBe(null);
  });
});
```

- [ ] **Step 3: Run the tests to verify they fail**

Run: `export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && npm test -- db.test`
Expected: FAIL — `submitServer` doesn't accept/store a 4th argument yet.

- [ ] **Step 4: Update `src/db.js`**

Replace `submitServer`:

```js
export async function submitServer(db, baseUrl, submittedAt, name = null) {
  const inserted = await db.prepare(
    `INSERT INTO servers (base_url, status, submitted_at, name) VALUES (?1, 'queued', ?2, ?3)
     ON CONFLICT(base_url) DO NOTHING
     RETURNING id`
  ).bind(baseUrl, submittedAt, name).first();

  if (inserted) {
    return { id: inserted.id, status: 'queued' };
  }

  const existing = await db.prepare('SELECT id FROM servers WHERE base_url = ?1').bind(baseUrl).first();
  if (name) {
    await db.prepare('UPDATE servers SET name = ?1 WHERE id = ?2').bind(name, existing.id).run();
  }
  return { id: existing.id, status: 'duplicate' };
}
```

Replace `listServers`:

```js
export async function listServers(db) {
  const { results } = await db.prepare(
    `SELECT id, base_url, name, status, error, crawl_errors, submitted_at, last_crawled_at, service_count
     FROM servers ORDER BY submitted_at DESC`
  ).all();

  return results.map((row) => ({
    ...row,
    crawl_errors: row.crawl_errors ? JSON.parse(row.crawl_errors) : []
  }));
}
```

Replace `getServer`:

```js
export async function getServer(db, id) {
  return db.prepare(
    `SELECT id, base_url, name, status, error, crawl_errors, submitted_at, last_crawled_at, service_count
     FROM servers WHERE id = ?1`
  ).bind(id).first();
}
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && npm test -- db.test`
Expected: PASS, including all pre-existing tests in this file. If any pre-existing test asserts an exact object shape via `toEqual` on a server row (rather than checking individual fields), it will now fail because the row has a new `name: null` field — if so, update that assertion to include `name: null` (or switch to checking the specific fields that matter) rather than weakening the test's intent.

- [ ] **Step 6: Write the failing tests for the route**

Add to `test/routes/servers.test.js`, inside the existing `describe('POST /servers', ...)` block:

```js
it('parses "URL | name" and stores the name', async () => {
  const res = await serversRouter.request('/servers', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ urls: ['https://host/rest/services | Example County GIS'] })
  }, env);
  const body = await res.json();
  expect(body.results).toEqual([{ url: 'https://host/rest/services', status: 'queued' }]);

  const listRes = await serversRouter.request('/servers', {}, env);
  const [server] = await listRes.json();
  expect(server.name).toBe('Example County GIS');
});

it('treats a line with no "|" as having no name', async () => {
  await serversRouter.request('/servers', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ urls: ['https://host/rest/services'] })
  }, env);

  const listRes = await serversRouter.request('/servers', {}, env);
  const [server] = await listRes.json();
  expect(server.name).toBe(null);
});

it('resolves the URL portion to its root before validating, even with a name present', async () => {
  const res = await serversRouter.request('/servers', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ urls: ['https://host/rest/services/Foo/MapServer | My Server'] })
  }, env);
  const body = await res.json();
  expect(body.results).toEqual([{ url: 'https://host/rest/services', status: 'queued' }]);
});
```

- [ ] **Step 7: Run the test to verify it fails**

Run: `export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && npm test -- routes/servers`
Expected: FAIL — the route doesn't parse `URL | name` yet.

- [ ] **Step 8: Update `src/routes/servers.js`**

Add a helper function (near the top, alongside `isValidArcGISUrl`):

```js
function parseSubmittedLine(rawLine) {
  const line = String(rawLine).trim();
  const pipeIndex = line.indexOf('|');
  if (pipeIndex === -1) {
    return { url: line, name: null };
  }
  const url = line.slice(0, pipeIndex).trim();
  const name = line.slice(pipeIndex + 1).trim() || null;
  return { url, name };
}
```

In `POST /servers`, change the `for` loop's body from:

```js
  for (const rawUrl of urls) {
    const url = String(rawUrl).trim();

    if (!isValidArcGISUrl(url)) {
      results.push({ url, status: 'invalid' });
      continue;
    }

    const resolvedUrl = getArcGISBaseUrl(url) || url;

    const { id, status } = await submitServer(c.env.DB, resolvedUrl, submittedAt);
```

to:

```js
  for (const rawUrl of urls) {
    const { url, name } = parseSubmittedLine(rawUrl);

    if (!isValidArcGISUrl(url)) {
      results.push({ url, status: 'invalid' });
      continue;
    }

    const resolvedUrl = getArcGISBaseUrl(url) || url;

    const { id, status } = await submitServer(c.env.DB, resolvedUrl, submittedAt, name);
```

(The rest of the loop body — the try/catch around `ARCGIS_QUEUE.send` and the final `results.push({ url: resolvedUrl, status: finalStatus })` — is unchanged.)

- [ ] **Step 9: Run the tests to verify they pass**

Run: `export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && npm test`
Expected: PASS — full suite green.

- [ ] **Step 10: Update the submit form label in `public/index.html`**

Change:

```html
        <label for="serviceUrls">ArcGIS REST service or catalog URLs (one per line)</label>
        <textarea id="serviceUrls" rows="4" placeholder="https://gis.example.gov/server/rest/services"></textarea>
```

to:

```html
        <label for="serviceUrls">ArcGIS REST service or catalog URLs, one per line — optionally add a name: "URL | name"</label>
        <textarea id="serviceUrls" rows="4" placeholder="https://gis.example.gov/server/rest/services | Example County GIS"></textarea>
```

- [ ] **Step 11: Commit**

```bash
git add migrations/0003_server_name.sql src/db.js src/routes/servers.js public/index.html test/db.test.js test/routes/servers.test.js
git commit -m "Add optional server name, settable at submission time"
```

---

## Task 3: Full client-side routing

**Files:**
- Modify: `wrangler.toml`
- Modify: `src/index.js` (a small, necessary catch-all route — see Step 1's note on why `not_found_handling` alone doesn't work when a `main` Worker script is present)
- Create: `public/js/router.js`
- Modify: `public/js/search.js`
- Modify: `public/js/map.js`
- Modify: `public/js/main.js`

**Interfaces:**
- Produces: `initRouter({ onSearchState })`, `navigateToSearchView()`, `syncSearchUrl({ q, type, bbox, server })`, all exported from `public/js/router.js`. `syncSearchUrl` and the state object it parses already handle a `server` field/param, even though nothing populates or consumes it until Task 4 — this task's router is fully generic infrastructure.
- Consumed by: Task 4 (Manage's click-through calls `navigateToSearchView`; search.js's server-filter parsing extends `runSearch`'s existing call to `syncSearchUrl`).

- [ ] **Step 1: Enable SPA fallback in `wrangler.toml` and `src/index.js`**

`not_found_handling = "single-page-application"` alone is **not sufficient** for this project: per Cloudflare's documented routing behavior, when a Worker has a `main` script (this project's Hono app does), an unmatched path is routed to the Worker script first — the assets `not_found_handling` fallback is only reached if the Worker itself explicitly defers to the assets binding for that request. Without that, Hono's own (un-routed) response wins and `/manage` 404s.

In the `[assets]` block of `wrangler.toml`, add `not_found_handling` and a `binding`:

```toml
[assets]
directory = "public"
not_found_handling = "single-page-application"
binding = "ASSETS"
```

In `src/index.js`, add a catch-all route *after* the existing `/api` mounts (so API routes still match first) and before the `export default { ... }` block:

```js
// Any non-API GET request that doesn't match a static asset file falls through here.
// Defer to the ASSETS binding so the [assets] `not_found_handling = "single-page-application"`
// config in wrangler.toml can serve public/index.html for client-side routes like /manage
// or /?q=... — without this, Hono's own 404 handler would answer first and the SPA
// fallback configured in wrangler.toml would never be reached.
app.get('*', (c) => c.env.ASSETS.fetch(c.req.raw));
```

Note this only affects paths with no matching real file — requests for `/`, `/styles.css`, `/js/*.js`, etc. are already served directly by the assets layer without ever reaching the Worker (Cloudflare's default behavior), so this catch-all is only actually exercised by `/manage` and any other client-side-only route.

- [ ] **Step 2: Create `public/js/router.js`**

```js
const ALL_TYPES = ['mapserver', 'featureserver', 'imageserver', 'geocodeserver', 'networkserver', 'globeserver', 'gpserver'];

let onSearchStateChange = null;
let lastSearchPath = '/';

export function initRouter({ onSearchState }) {
  onSearchStateChange = onSearchState;

  document.querySelectorAll('.tab-button').forEach((btn) => {
    btn.addEventListener('click', () => {
      const path = btn.dataset.view === 'manage' ? '/manage' : lastSearchPath;
      if (window.location.pathname + window.location.search === path) return;
      window.history.pushState({}, '', path);
      applyCurrentLocation();
    });
  });

  window.addEventListener('popstate', applyCurrentLocation);

  applyCurrentLocation();
}

export function navigateToSearchView() {
  if (window.location.pathname === '/') return;
  window.history.pushState({}, '', '/');
  applyCurrentLocation();
}

export function syncSearchUrl({ q, type, bbox, server }) {
  const target = buildSearchPath({ q, type, bbox, server });
  const current = window.location.pathname + window.location.search;
  if (current === target) return;
  window.history.pushState({}, '', target);
  updateActiveTab('search');
  lastSearchPath = target;
}

function updateActiveTab(view) {
  document.querySelectorAll('.tab-button').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${view}`));
}

function applyCurrentLocation() {
  const path = window.location.pathname;
  const view = path === '/manage' ? 'manage' : 'search';
  updateActiveTab(view);

  if (view === 'search') {
    lastSearchPath = path + window.location.search;
    if (onSearchStateChange) {
      const params = new URLSearchParams(window.location.search);
      onSearchStateChange({
        q: params.get('q') || '',
        type: params.has('type') ? params.get('type').split(',').filter(Boolean) : null,
        bbox: params.get('bbox') || null,
        server: params.get('server') || null
      });
    }
  }
}

function buildSearchPath({ q, type, bbox, server }) {
  const params = new URLSearchParams();
  if (q) params.set('q', q);
  if (type && type.length > 0 && !isAllTypes(type)) params.set('type', type.join(','));
  if (bbox) params.set('bbox', typeof bbox === 'string' ? bbox : `${bbox.xmin},${bbox.ymin},${bbox.xmax},${bbox.ymax}`);
  if (server) params.set('server', server);
  const qs = params.toString();
  return '/' + (qs ? `?${qs}` : '');
}

function isAllTypes(type) {
  return type.length === ALL_TYPES.length && ALL_TYPES.every((t) => type.includes(t));
}
```

**Design note (read before implementing):** `syncSearchUrl` intentionally does NOT call `applyCurrentLocation()` (which would re-derive search state from the URL and call `onSearchStateChange` again) — it only pushes history and fixes up the active-tab class. This is deliberate: `syncSearchUrl` is called *after* a search has already run and the UI already reflects the new state (see Step 3 below), so re-deriving and re-applying that same state from the URL it just wrote would trigger a second, redundant search execution. Only `applyCurrentLocation()` (used for actual navigation: initial load, `popstate`, tab clicks, `navigateToSearchView`) needs to derive-and-apply, because those are the cases where the UI does NOT already reflect the target state.

**Design note — preserving search state across tab switches:** the Search tab button must NOT unconditionally navigate to bare `/` — a user who switches to Manage mid-search and clicks back to Search expects their query/filters/bbox still there, not a wipe. `lastSearchPath` is the module-local memory of "the last URL the search view actually showed": it's updated in two places — `applyCurrentLocation()` (whenever the resolved view is `search`, covering initial load, `popstate`, and `navigateToSearchView`) and `syncSearchUrl()` (after a user-driven search pushes a new URL, since that path doesn't go through `applyCurrentLocation()` — see the note above). The Search tab button then navigates to `lastSearchPath` instead of a hardcoded `/`.

- [ ] **Step 3: Update `public/js/search.js`**

Add `syncSearchUrl` to the imports (new import line):

```js
import { syncSearchUrl } from './router.js';
```

Add a new exported function (placed near `setActiveBboxAndSearch`):

```js
export function applySearchState(state) {
  document.getElementById('searchQuery').value = state.q || '';
  const typesToCheck = state.type && state.type.length > 0 ? state.type : null;
  document.querySelectorAll('#typeFilters input[type="checkbox"]').forEach((cb) => {
    cb.checked = typesToCheck ? typesToCheck.includes(cb.value) : true;
  });
  activeBbox = parseBboxParam(state.bbox);
  if (activeBbox) markSearchedBounds(activeBbox);
  runSearch({ skipUrlSync: true });
}

function parseBboxParam(bboxString) {
  if (!bboxString) return null;
  const parts = bboxString.split(',').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
  const [xmin, ymin, xmax, ymax] = parts;
  return { xmin, ymin, xmax, ymax };
}
```

Change `runSearch` from:

```js
async function runSearch() {
  const query = document.getElementById('searchQuery').value.trim();
  const resultsEl = document.getElementById('searchResults');

  if (!query && !activeBbox) {
    resultsEl.innerHTML = '';
    renderFootprints([]);
    return;
  }

  resultsEl.innerHTML = '<div class="loading-state">Searching…</div>';

  try {
    const results = await searchServices(query, getSelectedTypes(), activeBbox);
    renderResults(resultsEl, results);
    renderFootprints(results);
  } catch (err) {
    resultsEl.innerHTML = `<div class="empty-state">Search failed: ${escapeHtml(err.message)}</div>`;
  }
}
```

to:

```js
async function runSearch({ skipUrlSync = false } = {}) {
  const query = document.getElementById('searchQuery').value.trim();
  const resultsEl = document.getElementById('searchResults');
  const selectedTypes = getSelectedTypes();

  if (!skipUrlSync) {
    syncSearchUrl({ q: query, type: selectedTypes, bbox: activeBbox });
  }

  if (!query && !activeBbox) {
    resultsEl.innerHTML = '';
    renderFootprints([]);
    return;
  }

  resultsEl.innerHTML = '<div class="loading-state">Searching…</div>';

  try {
    const results = await searchServices(query, selectedTypes, activeBbox);
    renderResults(resultsEl, results);
    renderFootprints(results);
  } catch (err) {
    resultsEl.innerHTML = `<div class="empty-state">Search failed: ${escapeHtml(err.message)}</div>`;
  }
}
```

The two existing callers of `runSearch()` (the debounced `input`/`change` listeners in `initSearchView`, and `setActiveBboxAndSearch`) keep calling it with no arguments — `skipUrlSync` defaults to `false`, so they still sync the URL as before. Only `applySearchState`'s internal call passes `{ skipUrlSync: true }`.

- [ ] **Step 4: Add `setMapBounds` to `public/js/map.js`**

Add a new exported function (near `markSearchedBounds`):

```js
export function setMapBounds(bounds) {
  if (!mapInstance) return;
  mapInstance.fitBounds(
    [[bounds.xmin, bounds.ymin], [bounds.xmax, bounds.ymax]],
    { animate: false }
  );
  lastSearchedBounds = currentBounds();
  document.getElementById('searchThisArea').hidden = true;
}
```

**Design note — why not `lastSearchedBounds = bounds`:** with `{ animate: false }`, MapLibre's `fitBounds` fires `moveend` *synchronously*, inside the `fitBounds()` call itself — before any code after it runs. That `moveend` fires `updateSearchAreaButtonVisibility`, which compares against whatever `lastSearchedBounds` held *before* this call (stale). Assigning `lastSearchedBounds` and explicitly hiding the button immediately after `fitBounds()` returns corrects the button state regardless of what that transient synchronous handler did. Separately, `bounds` (the requested bbox) is never exactly the actual fitted viewport — `fitBounds` pads to the map's aspect ratio — so the stored value must be `currentBounds()` (the real resulting viewport, via the existing `currentBounds()` helper below), not the requested `bounds`, or the button would spuriously reappear on the very next `moveend` even with no further user panning.

Then in `search.js`'s `applySearchState` (Step 3), change:

```js
  activeBbox = parseBboxParam(state.bbox);
  if (activeBbox) markSearchedBounds(activeBbox);
```

to:

```js
  activeBbox = parseBboxParam(state.bbox);
  if (activeBbox) setMapBounds(activeBbox);
```

(and add `setMapBounds` to `search.js`'s existing `import { renderFootprints, markSearchedBounds } from './map.js';` line, making it `import { renderFootprints, markSearchedBounds, setMapBounds } from './map.js';` — `markSearchedBounds` is still used by `setActiveBboxAndSearch`, keep that import too.)

This makes a shared link with a `bbox` param actually move the map to show that area, not just filter the results list — `setMapBounds` both moves the camera and records the bounds as "already searched" (so the "Search this area" button doesn't immediately reappear after a programmatic move).

**Verify `fitBounds`'s exact call signature empirically** (`mapInstance.fitBounds([[west, south], [east, north]], options)`) against the actual loaded MapLibre GL JS version once you can run `wrangler dev` — this project's history includes real MapLibre API/packaging surprises, so don't assume without checking.

- [ ] **Step 5: Rewrite `public/js/main.js`**

Replace the entire file with:

```js
import { getStats } from './api.js';
import { initSearchView, setActiveBboxAndSearch, applySearchState } from './search.js';
import { initManageView } from './manage.js';
import { initMap } from './map.js';
import { initRouter } from './router.js';

document.addEventListener('DOMContentLoaded', () => {
  initSearchView();
  initManageView();
  initMap('resultsMap', setActiveBboxAndSearch);
  initRouter({ onSearchState: applySearchState });
  loadStats();
});

async function loadStats() {
  try {
    const stats = await getStats();
    document.getElementById('statServers').textContent = stats.totalServers ?? 0;
    document.getElementById('statServices').textContent = stats.totalServices ?? 0;
  } catch {
    // Stats are non-critical — leave the placeholder dashes on failure.
  }
}
```

This removes the old standalone `initTabs()` function and its call (tab click handling now lives in `router.js`), and calls `initRouter(...)` in its place. `initMap`/`loadStats` behavior is otherwise unchanged from before this task.

- [ ] **Step 6: Verify manually**

Run: `export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && node --check public/js/router.js && node --check public/js/search.js && node --check public/js/map.js && node --check public/js/main.js`
Expected: no output (syntax OK) for all four.

Run: `export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && npm run dev`, then:
1. `curl -s -o /dev/null -w "%{http_code}\n" http://localhost:PORT/manage` — expect `200` (SPA fallback serving `index.html`, not a 404). This is the one piece of Step 1 that's straightforward to verify without a browser.
2. `curl -s http://localhost:PORT/manage | grep -c '<html'` — expect `1` (confirms it's actually serving the SPA shell, not an empty/error body).

**Build and run a mock-DOM harness** (the same technique used previously in this project to catch a real router-adjacent bug — a client-side state machine with no automated test coverage and no browser tool available) that imports the *real* `router.js` and `search.js` with fake `document`/`window.history`/`window.location` globals, and drives it through at minimum:
- Initial load at `/` with no query params → search box empty, all type checkboxes checked.
- Initial load at `/?q=parcels&type=mapserver,featureserver` → search box shows "parcels", only those two checkboxes checked.
- Simulating a debounced search execution (call the exported search-triggering path) → confirms `pushState` was called with the expected path/query string, and that a *second*, redundant state-derivation-and-search does NOT occur as a side effect (this is the exact class of bug `syncSearchUrl`'s design note above exists to prevent — verify it doesn't regress).
- Simulating a `popstate` event → confirms the search box/checkboxes update to match the new (fake) `location`.
- Clicking the Manage tab button → confirms `pathname` becomes `/manage` and the Manage view becomes active.

Report exactly what the harness covers and what it found. If something in this design doesn't behave as written once you can actually exercise it, fix forward and document what changed and why — this is explicitly the highest-uncertainty piece of this whole plan.

- [ ] **Step 7: Commit**

```bash
git add wrangler.toml public/js/router.js public/js/search.js public/js/map.js public/js/main.js
git commit -m "Add client-side routing for shareable Search/Manage URLs"
```

---

## Task 4: `server:` search filter + Manage click-through

**Files:**
- Modify: `src/db.js`
- Modify: `src/routes/search.js`
- Modify: `public/js/search.js`
- Modify: `public/js/manage.js`
- Modify: `public/styles.css`
- Test: `test/db.test.js`
- Test: `test/routes/search.test.js`

**Interfaces:**
- Produces: `search(db, query, typeFilter, bbox, serverFilter)` (extends the existing 4-arg signature). `GET /api/search` gains a `server` query param.
- Consumes: `router.js`'s `navigateToSearchView`/`syncSearchUrl` (Task 3, already generic over `server`).

- [ ] **Step 1: Write the failing tests for `search()`**

Add to `test/db.test.js`, inside the existing `describe('upsertService / upsertLayers / search', ...)` block:

```js
it('filters by server when serverFilter is given, with no text query', async () => {
  const { id: serverAId } = await submitServer(env.DB, 'https://host-a/rest/services', '2026-01-01T00:00:00Z');
  const serviceAId = await upsertService(env.DB, {
    serverId: serverAId, url: 'https://host-a/rest/services/Foo/MapServer', name: 'Foo',
    mapname: 'Foo', serviceIdentifier: 'Foo', serviceType: 'MapServer',
    description: '', serviceDescription: '', docTitle: null, docSubject: null,
    docCategory: null, docKeywords: null, currentVersion: '12', capabilities: '',
    spatialReference: null, extent: null, authRequired: false, indexedAt: '2026-01-01T02:00:00Z'
  });
  await upsertLayers(env.DB, serviceAId, []);

  const { id: serverBId } = await submitServer(env.DB, 'https://host-b/rest/services', '2026-01-01T00:00:00Z');
  await upsertService(env.DB, {
    serverId: serverBId, url: 'https://host-b/rest/services/Bar/MapServer', name: 'Bar',
    mapname: 'Bar', serviceIdentifier: 'Bar', serviceType: 'MapServer',
    description: '', serviceDescription: '', docTitle: null, docSubject: null,
    docCategory: null, docKeywords: null, currentVersion: '12', capabilities: '',
    spatialReference: null, extent: null, authRequired: false, indexedAt: '2026-01-01T02:00:00Z'
  });

  const results = await search(env.DB, null, null, null, 'https://host-a/rest/services');
  expect(results).toHaveLength(1);
  expect(results[0].url).toBe('https://host-a/rest/services/Foo/MapServer');
});

it('returns no results for a server filter that matches no known server', async () => {
  const { id: serverId } = await submitServer(env.DB, 'https://host/rest/services', '2026-01-01T00:00:00Z');
  await upsertService(env.DB, {
    serverId, url: 'https://host/rest/services/Foo/MapServer', name: 'Foo',
    mapname: 'Foo', serviceIdentifier: 'Foo', serviceType: 'MapServer',
    description: '', serviceDescription: '', docTitle: null, docSubject: null,
    docCategory: null, docKeywords: null, currentVersion: '12', capabilities: '',
    spatialReference: null, extent: null, authRequired: false, indexedAt: '2026-01-01T02:00:00Z'
  });

  const results = await search(env.DB, null, null, null, 'https://nonexistent/rest/services');
  expect(results).toHaveLength(0);
});

it('combines a text query with a server filter', async () => {
  const { id: serverAId } = await submitServer(env.DB, 'https://host-a/rest/services', '2026-01-01T00:00:00Z');
  const serviceAId = await upsertService(env.DB, {
    serverId: serverAId, url: 'https://host-a/rest/services/Parcel/MapServer', name: 'Parcel',
    mapname: 'Parcel', serviceIdentifier: 'Parcel', serviceType: 'MapServer',
    description: '', serviceDescription: '', docTitle: null, docSubject: null,
    docCategory: null, docKeywords: null, currentVersion: '12', capabilities: '',
    spatialReference: null, extent: null, authRequired: false, indexedAt: '2026-01-01T02:00:00Z'
  });
  await upsertLayers(env.DB, serviceAId, []);

  const { id: serverBId } = await submitServer(env.DB, 'https://host-b/rest/services', '2026-01-01T00:00:00Z');
  const serviceBId = await upsertService(env.DB, {
    serverId: serverBId, url: 'https://host-b/rest/services/Parcel/MapServer', name: 'Parcel',
    mapname: 'Parcel', serviceIdentifier: 'Parcel', serviceType: 'MapServer',
    description: '', serviceDescription: '', docTitle: null, docSubject: null,
    docCategory: null, docKeywords: null, currentVersion: '12', capabilities: '',
    spatialReference: null, extent: null, authRequired: false, indexedAt: '2026-01-01T02:00:00Z'
  });
  await upsertLayers(env.DB, serviceBId, []);

  const results = await search(env.DB, 'Parcel', null, null, 'https://host-a/rest/services');
  expect(results).toHaveLength(1);
  expect(results[0].url).toBe('https://host-a/rest/services/Parcel/MapServer');
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && npm test -- db.test`
Expected: FAIL — `search()` doesn't accept a 5th argument yet.

- [ ] **Step 3: Update `search()` in `src/db.js`**

Replace the entire `search` function with:

```js
export async function search(db, query, typeFilter, bbox, serverFilter) {
  const typeFilterJson = typeFilter && typeFilter.length > 0 ? JSON.stringify(typeFilter) : null;
  const bboxXmin = bbox ? bbox.xmin : null;
  const bboxXmax = bbox ? bbox.xmax : null;
  const bboxYmin = bbox ? bbox.ymin : null;
  const bboxYmax = bbox ? bbox.ymax : null;

  let serverId = null;
  if (serverFilter) {
    const server = await db.prepare('SELECT id FROM servers WHERE base_url = ?1').bind(serverFilter).first();
    serverId = server ? server.id : -1;
  }

  if (query) {
    const { results } = await db.prepare(`
      SELECT f.service_id, f.layer_id, f.kind, f.title,
             s.url, s.name, s.service_identifier, s.service_type, s.indexed_at,
             s.bbox_xmin, s.bbox_ymin, s.bbox_xmax, s.bbox_ymax
      FROM search_fts f
      JOIN services s ON s.id = f.service_id
      WHERE search_fts MATCH ?1
        AND (?2 IS NULL OR lower(s.service_type) IN (SELECT value FROM json_each(?2)))
        AND (
          ?3 IS NULL OR (
            s.bbox_xmax IS NOT NULL AND s.bbox_xmin IS NOT NULL AND
            s.bbox_ymax IS NOT NULL AND s.bbox_ymin IS NOT NULL AND
            s.bbox_xmax >= ?3 AND s.bbox_xmin <= ?4 AND s.bbox_ymax >= ?5 AND s.bbox_ymin <= ?6
          )
        )
        AND (?7 IS NULL OR s.server_id = ?7)
      ORDER BY bm25(search_fts)
      LIMIT 200
    `).bind(toMatchQuery(query), typeFilterJson, bboxXmin, bboxXmax, bboxYmin, bboxYmax, serverId).all();

    const grouped = new Map();
    for (const row of results) {
      if (!grouped.has(row.service_id)) {
        grouped.set(row.service_id, {
          url: row.url,
          name: row.name,
          serviceIdentifier: row.service_identifier,
          serviceType: row.service_type,
          indexedAt: row.indexed_at,
          bbox: rowBbox(row),
          matchingLayers: []
        });
      }
      if (row.kind === 'layer') {
        grouped.get(row.service_id).matchingLayers.push(row.title);
      }
    }
    return [...grouped.values()];
  }

  if (bbox || serverId !== null) {
    const { results } = await db.prepare(`
      SELECT url, name, service_identifier, service_type, indexed_at,
             bbox_xmin, bbox_ymin, bbox_xmax, bbox_ymax
      FROM services
      WHERE (
              ?1 IS NULL OR (
                bbox_xmax IS NOT NULL AND bbox_xmin IS NOT NULL AND
                bbox_ymax IS NOT NULL AND bbox_ymin IS NOT NULL AND
                bbox_xmax >= ?1 AND bbox_xmin <= ?2 AND bbox_ymax >= ?3 AND bbox_ymin <= ?4
              )
            )
        AND (?5 IS NULL OR lower(service_type) IN (SELECT value FROM json_each(?5)))
        AND (?6 IS NULL OR server_id = ?6)
      LIMIT 200
    `).bind(bboxXmin, bboxXmax, bboxYmin, bboxYmax, typeFilterJson, serverId).all();

    return results.map((row) => ({
      url: row.url,
      name: row.name,
      serviceIdentifier: row.service_identifier,
      serviceType: row.service_type,
      indexedAt: row.indexed_at,
      bbox: rowBbox(row),
      matchingLayers: []
    }));
  }

  return [];
}
```

(`rowBbox` is unchanged, keep it as-is.) Note the browse-mode guard changed from `if (bbox)` to `if (bbox || serverId !== null)` — a server filter alone (no bbox) must also enter this branch, since that's exactly what Manage's click-through needs (browse a server's full index with no text query and no location filter). A `typeFilter` alone still does **not** enter this branch (unchanged from before) — it's a narrowing dimension on top of a primary filter (text/bbox/server), not a primary filter itself.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && npm test -- db.test`
Expected: PASS, including every pre-existing `search()` test in this file (called with 3 or 4 args — `serverFilter` implicitly `undefined`, which is falsy, so behavior is unchanged for those calls).

- [ ] **Step 5: Write the failing tests for the route**

Add to `test/routes/search.test.js`, inside the existing `describe('GET /search with bbox', ...)` block or a new adjacent one:

```js
describe('GET /search with server filter', () => {
  it('does not short-circuit to [] when only server is given', async () => {
    await seedService();
    const res = await searchRouter.request(`/search?server=${encodeURIComponent('https://host/rest/services')}`, {}, env);
    const body = await res.json();
    expect(body).toHaveLength(1);
  });

  it('returns [] for a server filter matching no known server', async () => {
    await seedService();
    const res = await searchRouter.request(`/search?server=${encodeURIComponent('https://nonexistent/rest/services')}`, {}, env);
    expect(await res.json()).toEqual([]);
  });
});
```

- [ ] **Step 6: Run the test to verify it fails**

Run: `export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && npm test -- routes/search`
Expected: FAIL — the route doesn't parse `server` yet.

- [ ] **Step 7: Update `GET /search` in `src/routes/search.js`**

Replace the handler with:

```js
router.get('/search', async (c) => {
  const query = c.req.query('q');
  const typeParam = c.req.query('type');
  const typeFilter = typeParam ? typeParam.split(',').map((t) => t.trim().toLowerCase()) : null;
  const bboxParam = c.req.query('bbox');
  const serverFilter = c.req.query('server') || null;

  let bbox = null;
  if (bboxParam) {
    const parts = bboxParam.split(',').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
      return c.json({ error: 'Invalid bbox parameter, expected xmin,ymin,xmax,ymax' }, 400);
    }
    const [xmin, ymin, xmax, ymax] = parts;
    bbox = { xmin, ymin, xmax, ymax };
  }

  if (!query && !bbox && !serverFilter) {
    return c.json([]);
  }

  const results = await search(c.env.DB, query || null, typeFilter, bbox, serverFilter);
  return c.json(results);
});
```

- [ ] **Step 8: Run the tests to verify they pass**

Run: `export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && npm test`
Expected: PASS — full suite green.

- [ ] **Step 9: Update `public/js/api.js`**

Change `searchServices` from:

```js
export function searchServices(query, types, bbox) {
  const params = new URLSearchParams();
  if (query) params.set('q', query);
  if (types.length > 0) params.set('type', types.join(','));
  if (bbox) params.set('bbox', `${bbox.xmin},${bbox.ymin},${bbox.xmax},${bbox.ymax}`);
  return request(`/api/search?${params.toString()}`);
}
```

to:

```js
export function searchServices(query, types, bbox, serverFilter) {
  const params = new URLSearchParams();
  if (query) params.set('q', query);
  if (types.length > 0) params.set('type', types.join(','));
  if (bbox) params.set('bbox', `${bbox.xmin},${bbox.ymin},${bbox.xmax},${bbox.ymax}`);
  if (serverFilter) params.set('server', serverFilter);
  return request(`/api/search?${params.toString()}`);
}
```

- [ ] **Step 10: Update `public/js/search.js`**

Add a helper function (near `parseBboxParam`, added in Task 3):

```js
function extractServerFilter(rawText) {
  const tokens = rawText.split(/\s+/).filter(Boolean);
  let serverFilter = null;
  const remaining = [];
  for (const token of tokens) {
    if (!serverFilter && token.startsWith('server:') && token.length > 'server:'.length) {
      serverFilter = token.slice('server:'.length);
    } else {
      remaining.push(token);
    }
  }
  return { serverFilter, query: remaining.join(' ') };
}
```

Add a new exported function (used by Manage's click-through):

```js
export function setBoxTextAndSearch(text) {
  document.getElementById('searchQuery').value = text;
  runSearch();
}
```

Update `applySearchState` (from Task 3) to reconstruct the box's displayed text from `state.server` + `state.q` — change:

```js
export function applySearchState(state) {
  document.getElementById('searchQuery').value = state.q || '';
```

to:

```js
export function applySearchState(state) {
  const boxText = state.server ? `server:${state.server}${state.q ? ' ' + state.q : ''}` : (state.q || '');
  document.getElementById('searchQuery').value = boxText;
```

Update `runSearch` to parse the box text and pass the server filter through — change:

```js
async function runSearch({ skipUrlSync = false } = {}) {
  const query = document.getElementById('searchQuery').value.trim();
  const resultsEl = document.getElementById('searchResults');
  const selectedTypes = getSelectedTypes();

  if (!skipUrlSync) {
    syncSearchUrl({ q: query, type: selectedTypes, bbox: activeBbox });
  }

  if (!query && !activeBbox) {
    resultsEl.innerHTML = '';
    renderFootprints([]);
    return;
  }

  resultsEl.innerHTML = '<div class="loading-state">Searching…</div>';

  try {
    const results = await searchServices(query, selectedTypes, activeBbox);
    renderResults(resultsEl, results);
    renderFootprints(results);
  } catch (err) {
    resultsEl.innerHTML = `<div class="empty-state">Search failed: ${escapeHtml(err.message)}</div>`;
  }
}
```

to:

```js
async function runSearch({ skipUrlSync = false } = {}) {
  const rawText = document.getElementById('searchQuery').value.trim();
  const { serverFilter, query } = extractServerFilter(rawText);
  const resultsEl = document.getElementById('searchResults');
  const selectedTypes = getSelectedTypes();

  if (!skipUrlSync) {
    syncSearchUrl({ q: query, type: selectedTypes, bbox: activeBbox, server: serverFilter });
  }

  if (!query && !activeBbox && !serverFilter) {
    resultsEl.innerHTML = '';
    renderFootprints([]);
    return;
  }

  resultsEl.innerHTML = '<div class="loading-state">Searching…</div>';

  try {
    const results = await searchServices(query, selectedTypes, activeBbox, serverFilter);
    renderResults(resultsEl, results);
    renderFootprints(results);
  } catch (err) {
    resultsEl.innerHTML = `<div class="empty-state">Search failed: ${escapeHtml(err.message)}</div>`;
  }
}
```

- [ ] **Step 11: Update `public/js/manage.js`**

Add imports (new import lines at the top of the file):

```js
import { navigateToSearchView } from './router.js';
import { setBoxTextAndSearch } from './search.js';
```

Replace the first `<td>` in `rowHtml` (currently `<td><a href="${escapeHtml(server.base_url)}" target="_blank" rel="noopener">${escapeHtml(server.base_url)}</a></td>`) with:

```js
      <td>${nameCell(server)}</td>
```

Add a new `nameCell` function (near `rowHtml`):

```js
function nameCell(server) {
  const label = escapeHtml(server.name || server.base_url);
  return `
    <a href="#" class="server-filter-link" data-base-url="${escapeHtml(server.base_url)}">${label}</a>
    <a href="${escapeHtml(server.base_url)}" target="_blank" rel="noopener" class="server-external-link" title="Open source site">↗</a>
    ${server.name ? `<div class="server-url-secondary">${escapeHtml(server.base_url)}</div>` : ''}
  `;
}
```

In `loadServers()`, after the existing `.error-toggle` click-wiring block, add:

```js
    tbody.querySelectorAll('.server-filter-link').forEach((link) => {
      link.addEventListener('click', (e) => {
        e.preventDefault();
        navigateToSearchView();
        setBoxTextAndSearch(`server:${link.dataset.baseUrl}`);
      });
    });
```

- [ ] **Step 12: Add styles to `public/styles.css`**

Append:

```css
.server-filter-link { color: var(--text); text-decoration: none; }
.server-filter-link:hover { text-decoration: underline; }
.server-external-link { margin-left: 0.4rem; text-decoration: none; opacity: 0.6; }
.server-external-link:hover { opacity: 1; }
.server-url-secondary { font-family: var(--mono); font-size: 0.75rem; color: var(--text-muted); word-break: break-all; margin-top: 0.15rem; }
```

- [ ] **Step 13: Verify manually**

Run: `export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && node --check public/js/search.js && node --check public/js/manage.js`
Expected: no output.

Extend the mock-DOM harness from Task 3 (or write a focused addition to it) to also cover:
- Typing `server:https://host/rest/services parcels` into the search box and running a search → confirms the box's raw text is correctly split into `serverFilter = 'https://host/rest/services'` and `query = 'parcels'`, and that the URL ends up with both `?q=parcels&server=https%3A%2F%2Fhost%2Frest%2Fservices` (or equivalent encoding).
- Simulating a click on a Manage row's name link → confirms it navigates to `/` and the search box ends up containing exactly `server:<that server's base_url>`.

Run: `export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && npm run dev`, submit two different real servers via Manage, then verify via curl that `GET /api/search?server=<one of them>` returns only that server's services (cross-check against `GET /api/servers` to get real base URLs and `GET /api/search?q=...` to confirm the servers actually have distinct indexed content).

- [ ] **Step 14: Commit**

```bash
git add src/db.js src/routes/search.js public/js/api.js public/js/search.js public/js/manage.js public/styles.css test/db.test.js test/routes/search.test.js
git commit -m "Add server: search filter with click-through from Manage"
```

---

## Task 5: Live-updating header stats

**Files:**
- Modify: `public/js/manage.js`
- Modify: `public/js/main.js`

**Interfaces:**
- Produces: `loadStats()` exported from `public/js/manage.js` (moved from `main.js`).
- Consumes: nothing new — `getStats()` from `api.js` already exists.

- [ ] **Step 1: Update `public/js/manage.js`**

Add `getStats` to the existing `import { submitServers, listServers, retryServer } from './api.js';` line, making it:

```js
import { submitServers, listServers, retryServer, getStats } from './api.js';
```

Change `initManageView` from:

```js
export function initManageView() {
  document.getElementById('submitForm').addEventListener('submit', onSubmit);
  loadServers();
  setInterval(loadServers, SERVERS_POLL_INTERVAL_MS);
}
```

to:

```js
export function initManageView() {
  document.getElementById('submitForm').addEventListener('submit', onSubmit);
  loadServers();
  setInterval(() => {
    loadServers();
    loadStats();
  }, SERVERS_POLL_INTERVAL_MS);
}

export async function loadStats() {
  try {
    const stats = await getStats();
    document.getElementById('statServers').textContent = stats.totalServers ?? 0;
    document.getElementById('statServices').textContent = stats.totalServices ?? 0;
  } catch {
    // Stats are non-critical — leave the placeholder dashes on failure.
  }
}
```

- [ ] **Step 2: Update `public/js/main.js`**

Change the import from:

```js
import { getStats } from './api.js';
import { initSearchView, setActiveBboxAndSearch, applySearchState } from './search.js';
import { initManageView } from './manage.js';
import { initMap } from './map.js';
import { initRouter } from './router.js';
```

to:

```js
import { initSearchView, setActiveBboxAndSearch, applySearchState } from './search.js';
import { initManageView, loadStats } from './manage.js';
import { initMap } from './map.js';
import { initRouter } from './router.js';
```

(`getStats` import is dropped — no longer used directly in this file.)

Remove the standalone `loadStats` function definition at the bottom of the file entirely (it now lives in `manage.js`). The file's `DOMContentLoaded` handler is unchanged (`loadStats()` is still called once there, now resolving to the imported one):

```js
document.addEventListener('DOMContentLoaded', () => {
  initSearchView();
  initManageView();
  initMap('resultsMap', setActiveBboxAndSearch);
  initRouter({ onSearchState: applySearchState });
  loadStats();
});
```

- [ ] **Step 3: Verify manually**

Run: `export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && node --check public/js/manage.js && node --check public/js/main.js`
Expected: no output.

Run: `export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && npm run dev`, submit a new server, and poll `GET /api/stats` a few times over ~15-20 seconds while the server crawls — confirm the counts change as the crawl completes, and reason through the code that the header's `#statServers`/`#statServices` elements would receive the same updated values every 5s poll cycle (same mechanism already proven for the Manage table itself).

- [ ] **Step 4: Commit**

```bash
git add public/js/manage.js public/js/main.js
git commit -m "Keep header stats live via the existing Manage poll interval"
```
