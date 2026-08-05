# Servers List Payload Size Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Shrink `GET /api/servers` from 2.4+MB down to a few tens of KB by dropping the bulky `crawl_errors` column from the list response and paginating the row set, while preserving the existing "click to see this server's errors" UX via a new on-demand endpoint.

**Architecture:** `listServers()` gains pagination (`LIMIT`/`OFFSET` + a `COUNT(*)`) and swaps the full `crawl_errors` JSON blob for a SQL-computed `error_count`. A new `getServerErrors()`/`GET /servers/:id/errors` pair serves one server's full error detail on demand. `manage.js` tracks a current page, renders Prev/Next + page-number controls, and lazily fetches+caches a server's errors only when its row is expanded.

**Tech Stack:** Cloudflare Workers, Hono, D1 (SQLite + json1), Vitest (`@cloudflare/vitest-pool-workers`), plain ES module `public/js` (no build step).

## Global Constraints

- Page size is fixed at 50, not client-configurable (per design doc `2026-08-04-servers-list-payload-size-design.md`).
- No database schema changes — `error_count` and pagination are computed from the existing `servers` table.
- `GET /api/servers`'s response shape changes from a bare array to `{ servers, page, pageSize, totalCount }` — this is a breaking change; every consumer (tests, `api.js`, `manage.js`) must be updated as part of these tasks, not left inconsistent.
- Git commits: single-line messages, no `Co-Authored-By` trailer, no category prefix (e.g. no `fix:`/`feat:`) — per user's global git preferences.

---

### Task 1: DB layer — paginated `listServers`, `error_count`, `getServerErrors`

**Files:**
- Modify: `src/db.js:23-33` (the `listServers` function)
- Modify: `test/db.test.js:44-59` (the `listServers` test that currently asserts on `crawl_errors`)
- Test: `test/db.test.js` (new `describe` blocks, added near the existing `listServers` tests)

**Interfaces:**
- Consumes: nothing new — uses the existing `servers` table and `submitServer`/`updateServerStatus` helpers already in `src/db.js`.
- Produces:
  - `listServers(db, { page = 1, pageSize = 50 } = {})` → `Promise<{ servers: Array<{ id, base_url, name, status, error, submitted_at, last_crawled_at, service_count, error_count }>, page: number, pageSize: number, totalCount: number }>`. `page` in the return value is the *clamped* page actually used (never below 1, never past the last page). Rows no longer include `crawl_errors`.
  - `getServerErrors(db, id)` → `Promise<Array<{url, reason}> | null>` — `null` means the server id doesn't exist; `[]` means it exists with no errors.
  - Task 2 (the route layer) calls both of these directly.

- [ ] **Step 1: Replace the `listServers` test that asserts on `crawl_errors`**

In `test/db.test.js`, replace the `it('lists servers with crawl_errors parsed as an array', ...)` test (inside the `describe('listServers / getServer / updateServerStatus / retryServer', ...)` block) with:

```js
  it('lists servers with an error_count instead of the full crawl_errors array', async () => {
    const { id } = await submitServer(env.DB, 'https://host/rest/services', '2026-01-01T00:00:00Z');
    await updateServerStatus(env.DB, id, {
      status: 'error',
      error: 'boom',
      crawlErrors: [{ url: 'https://host/rest/services/A', reason: 'timeout' }],
      lastCrawledAt: '2026-01-01T01:00:00Z',
      serviceCount: 0
    });

    const result = await listServers(env.DB);
    expect(result.servers).toHaveLength(1);
    expect(result.servers[0].status).toBe('error');
    expect(result.servers[0].error_count).toBe(1);
    expect(result.servers[0].crawl_errors).toBeUndefined();
  });
```

- [ ] **Step 2: Add pagination and error_count test blocks**

Add these two `describe` blocks in `test/db.test.js`, right after the `describe('listServers / getServer / updateServerStatus / retryServer', ...)` block closes:

```js
describe('listServers pagination', () => {
  async function seedServers(n) {
    for (let i = 0; i < n; i++) {
      const submittedAt = `2026-01-01T00:00:${String(i).padStart(2, '0')}Z`;
      await submitServer(env.DB, `https://host-${i}/rest/services`, submittedAt);
    }
  }

  it('returns the first page in submitted_at DESC order', async () => {
    await seedServers(5);
    const result = await listServers(env.DB, { page: 1, pageSize: 2 });
    expect(result.page).toBe(1);
    expect(result.pageSize).toBe(2);
    expect(result.totalCount).toBe(5);
    expect(result.servers).toHaveLength(2);
    expect(result.servers[0].base_url).toBe('https://host-4/rest/services');
    expect(result.servers[1].base_url).toBe('https://host-3/rest/services');
  });

  it('returns subsequent pages', async () => {
    await seedServers(5);
    const result = await listServers(env.DB, { page: 2, pageSize: 2 });
    expect(result.servers).toHaveLength(2);
    expect(result.servers[0].base_url).toBe('https://host-2/rest/services');
    expect(result.servers[1].base_url).toBe('https://host-1/rest/services');
  });

  it('clamps an out-of-range page to the last valid page', async () => {
    await seedServers(5);
    const result = await listServers(env.DB, { page: 99, pageSize: 2 });
    expect(result.page).toBe(3);
    expect(result.servers).toHaveLength(1);
    expect(result.servers[0].base_url).toBe('https://host-0/rest/services');
  });

  it('defaults to page 1 and pageSize 50 when not provided', async () => {
    const result = await listServers(env.DB);
    expect(result.page).toBe(1);
    expect(result.pageSize).toBe(50);
    expect(result.totalCount).toBe(0);
    expect(result.servers).toEqual([]);
  });
});

describe('listServers error_count', () => {
  it('reports 0 for a server with no crawl_errors', async () => {
    await submitServer(env.DB, 'https://host/rest/services', '2026-01-01T00:00:00Z');
    const result = await listServers(env.DB);
    expect(result.servers[0].error_count).toBe(0);
  });

  it('reports the array length for a server with crawl_errors', async () => {
    const { id } = await submitServer(env.DB, 'https://host/rest/services', '2026-01-01T00:00:00Z');
    await updateServerStatus(env.DB, id, {
      status: 'error',
      crawlErrors: [
        { url: 'https://host/rest/services/A', reason: 'timeout' },
        { url: 'https://host/rest/services/B', reason: 'timeout' }
      ]
    });
    const result = await listServers(env.DB);
    expect(result.servers[0].error_count).toBe(2);
  });
});

describe('getServerErrors', () => {
  it("returns a server's parsed crawl_errors", async () => {
    const { id } = await submitServer(env.DB, 'https://host/rest/services', '2026-01-01T00:00:00Z');
    await updateServerStatus(env.DB, id, {
      status: 'error',
      crawlErrors: [{ url: 'https://host/rest/services/A', reason: 'timeout' }]
    });
    const errors = await getServerErrors(env.DB, id);
    expect(errors).toEqual([{ url: 'https://host/rest/services/A', reason: 'timeout' }]);
  });

  it('returns an empty array for a server with no crawl_errors', async () => {
    const { id } = await submitServer(env.DB, 'https://host/rest/services', '2026-01-01T00:00:00Z');
    const errors = await getServerErrors(env.DB, id);
    expect(errors).toEqual([]);
  });

  it('returns null for an unknown server id', async () => {
    expect(await getServerErrors(env.DB, 999999)).toBe(null);
  });
});
```

Also add `getServerErrors` to the `import { ... } from '../src/db.js'` list at the top of `test/db.test.js`.

- [ ] **Step 3: Run the tests to verify they fail**

Run: `PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" npx vitest run test/db.test.js`
Expected: FAIL — `listServers` still returns a bare array (no `.servers`/`.page`/`.totalCount`), `error_count` is undefined, and `getServerErrors` is not exported.

- [ ] **Step 4: Implement `listServers` pagination + `error_count`, and `getServerErrors`**

Replace the existing `listServers` function in `src/db.js:23-33` with:

```js
export async function listServers(db, { page = 1, pageSize = 50 } = {}) {
  const { count: totalCount } = await db.prepare('SELECT COUNT(*) AS count FROM servers').first();
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const requestedPage = Number.isInteger(page) && page > 0 ? page : 1;
  const clampedPage = Math.min(requestedPage, totalPages);
  const offset = (clampedPage - 1) * pageSize;

  const { results } = await db.prepare(
    `SELECT id, base_url, name, status, error, submitted_at, last_crawled_at, service_count,
            COALESCE(json_array_length(crawl_errors), 0) AS error_count
     FROM servers ORDER BY submitted_at DESC LIMIT ?1 OFFSET ?2`
  ).bind(pageSize, offset).all();

  return { servers: results, page: clampedPage, pageSize, totalCount };
}

export async function getServerErrors(db, id) {
  const row = await db.prepare('SELECT crawl_errors FROM servers WHERE id = ?1').bind(id).first();
  if (!row) return null;
  return row.crawl_errors ? JSON.parse(row.crawl_errors) : [];
}
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" npx vitest run test/db.test.js`
Expected: PASS (all tests in the file, including the pre-existing ones untouched by this task).

- [ ] **Step 6: Commit**

```bash
git add src/db.js test/db.test.js
git commit -m "paginate listServers and replace crawl_errors with error_count"
```

---

### Task 2: Route layer — paginated `GET /servers`, new `GET /servers/:id/errors`

**Files:**
- Modify: `src/routes/servers.js:1-2,62-65` (imports and the `GET /servers` handler; add a new handler)
- Modify: `test/routes/servers.test.js` (5 existing call sites that destructure the old bare-array shape, plus the `GET /servers` describe block; add two new describe blocks)

**Interfaces:**
- Consumes: `listServers(db, { page, pageSize })` and `getServerErrors(db, id)` from Task 1 (`src/db.js`) — exact signatures as produced there.
- Produces:
  - `GET /servers?page=N` → `200` with body `{ servers, page, pageSize, totalCount }` (page size fixed at 50; missing/non-numeric/≤0 `page` defaults to 1; out-of-range `page` clamps server-side).
  - `GET /servers/:id/errors` → `200` with body `{ crawl_errors: [...] }`, or `404` with `{ error: 'Server not found' }` for an unknown id.
  - Task 3 (`public/js/api.js`) calls these two endpoints.

- [ ] **Step 1: Update the 5 existing test call sites that assume a bare array**

In `test/routes/servers.test.js`, these five occurrences of:
```js
    const [server] = await listRes.json();
```
(at the lines following each `const listRes = await serversRouter.request('/servers', {}, env);` call — inside the "marks the server as errored when the queue send fails" test, the "parses \"URL | name\"" test, the "treats a line with no \"|\"" test, the "resets an errored server to queued and re-enqueues it" test, and the "marks the server as errored when the retry queue send fails" test)

become:
```js
    const { servers: [server] } = await listRes.json();
```

And in the `describe('GET /servers', ...)` block, replace:
```js
    const res = await serversRouter.request('/servers', {}, env);
    const body = await res.json();
    expect(body).toHaveLength(1);
    expect(body[0].base_url).toBe('https://host/rest/services');
```
with:
```js
    const res = await serversRouter.request('/servers', {}, env);
    const body = await res.json();
    expect(body.servers).toHaveLength(1);
    expect(body.servers[0].base_url).toBe('https://host/rest/services');
    expect(body.page).toBe(1);
    expect(body.pageSize).toBe(50);
    expect(body.totalCount).toBe(1);
```

- [ ] **Step 2: Add pagination and errors-endpoint test blocks**

Add `updateServerStatus` to the existing `import { env } from 'cloudflare:workers';` block's neighbor — add this import line near the top of `test/routes/servers.test.js`:
```js
import { updateServerStatus } from '../../src/db.js';
```

Then add these two `describe` blocks after the existing `describe('GET /servers', ...)` block:

```js
describe('GET /servers pagination', () => {
  it('defaults to page 1 with the fixed page size', async () => {
    await serversRouter.request('/servers', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ urls: ['https://host/rest/services/Foo/MapServer'] })
    }, env);

    const res = await serversRouter.request('/servers', {}, env);
    const body = await res.json();
    expect(body.page).toBe(1);
    expect(body.pageSize).toBe(50);
    expect(body.totalCount).toBe(1);
  });

  it('clamps an out-of-range page to the last valid page', async () => {
    await serversRouter.request('/servers', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ urls: ['https://host/rest/services/Foo/MapServer'] })
    }, env);

    const res = await serversRouter.request('/servers?page=99', {}, env);
    const body = await res.json();
    expect(body.page).toBe(1);
    expect(body.servers).toHaveLength(1);
  });

  it('treats a non-numeric page as page 1', async () => {
    const res = await serversRouter.request('/servers?page=abc', {}, env);
    const body = await res.json();
    expect(body.page).toBe(1);
  });
});

describe('GET /servers/:id/errors', () => {
  it('returns 404 for an unknown server id', async () => {
    const res = await serversRouter.request('/servers/999999/errors', {}, env);
    expect(res.status).toBe(404);
  });

  it("returns a server's full crawl_errors", async () => {
    const submitRes = await serversRouter.request('/servers', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ urls: ['https://host/rest/services/Foo/MapServer'] })
    }, env);
    await submitRes.json();
    const listRes = await serversRouter.request('/servers', {}, env);
    const { servers: [server] } = await listRes.json();

    await updateServerStatus(env.DB, server.id, {
      status: 'error',
      crawlErrors: [{ url: 'https://host/rest/services/A', reason: 'timeout' }]
    });

    const res = await serversRouter.request(`/servers/${server.id}/errors`, {}, env);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.crawl_errors).toEqual([{ url: 'https://host/rest/services/A', reason: 'timeout' }]);
  });
});
```

- [ ] **Step 3: Run the tests to verify they fail**

Run: `PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" npx vitest run test/routes/servers.test.js`
Expected: FAIL — `GET /servers` still returns a bare array, and `GET /servers/:id/errors` doesn't exist (404 for a route Hono doesn't know about, but the "returns a server's full crawl_errors" test will fail on the body shape).

- [ ] **Step 4: Implement the route changes**

In `src/routes/servers.js`, update the import line (currently line 2) to:
```js
import { submitServer, listServers, retryServer, getServer, getServerErrors, updateServerStatus } from '../db.js';
```

Replace the existing `GET /servers` handler (currently lines 62-65):
```js
router.get('/servers', async (c) => {
  const servers = await listServers(c.env.DB);
  return c.json(servers);
});
```
with:
```js
const SERVERS_PAGE_SIZE = 50;

router.get('/servers', async (c) => {
  const rawPage = Number(c.req.query('page'));
  const page = Number.isInteger(rawPage) && rawPage > 0 ? rawPage : 1;
  const result = await listServers(c.env.DB, { page, pageSize: SERVERS_PAGE_SIZE });
  return c.json(result);
});

router.get('/servers/:id/errors', async (c) => {
  const id = Number(c.req.param('id'));
  const crawlErrors = await getServerErrors(c.env.DB, id);
  if (crawlErrors === null) {
    return c.json({ error: 'Server not found' }, 404);
  }
  return c.json({ crawl_errors: crawlErrors });
});
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" npx vitest run test/routes/servers.test.js`
Expected: PASS (all tests in the file).

- [ ] **Step 6: Run the full test suite to check for regressions**

Run: `PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" npm test`
Expected: PASS (no other test file references the old `GET /servers` shape — confirmed by grep during planning).

- [ ] **Step 7: Commit**

```bash
git add src/routes/servers.js test/routes/servers.test.js
git commit -m "paginate GET /servers and add GET /servers/:id/errors"
```

---

### Task 3: Frontend API client — `listServers(page)`, `getServerErrors(id)`

**Files:**
- Modify: `public/js/api.js:31-33` (the `listServers` function; add `getServerErrors`)

**Interfaces:**
- Consumes: `GET /api/servers?page=N` and `GET /api/servers/:id/errors` from Task 2 — exact response shapes as produced there.
- Produces:
  - `listServers(page = 1)` → `Promise<{ servers, page, pageSize, totalCount }>`.
  - `getServerErrors(id)` → `Promise<{ crawl_errors: Array<{url, reason}> }>`.
  - Task 4 (`public/js/manage.js`) imports and calls both.

There is no existing automated test coverage for `public/js/api.js` (consistent with the rest of the file — none of its other functions are unit tested either); verification for this task is the full test suite (regression safety) plus a direct read-back of the change.

- [ ] **Step 1: Update `listServers` and add `getServerErrors`**

In `public/js/api.js`, replace:
```js
export function listServers() {
  return request('/api/servers');
}
```
with:
```js
export function listServers(page = 1) {
  return request(`/api/servers?page=${page}`);
}

export function getServerErrors(id) {
  return request(`/api/servers/${id}/errors`);
}
```

- [ ] **Step 2: Run the full test suite to check for regressions**

Run: `PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" npm test`
Expected: PASS — this file isn't imported by any backend test, so this step is purely a regression check that nothing else broke.

- [ ] **Step 3: Commit**

```bash
git add public/js/api.js
git commit -m "add paginated listServers and getServerErrors to the api client"
```

---

### Task 4: Frontend UI — pagination controls + lazy-loaded error detail

**Files:**
- Modify: `public/js/manage.js` (full rewrite of the file's rendering/state logic)
- Modify: `public/index.html:51-56` (add a pagination controls container)
- Modify: `public/styles.css` (add `.pagination`/`.page-button` styles)

**Interfaces:**
- Consumes: `listServers(page)` and `getServerErrors(id)` from Task 3 (`public/js/api.js`) — exact signatures as produced there.
- Produces: no further consumers — this is the top of the chain for this feature.

There is no automated test coverage for `public/js/manage.js` (frontend-only, consistent with the rest of `public/js`). Verification is the full test suite (regression safety) plus a manual check against a running dev server.

- [ ] **Step 1: Add the pagination container to the Manage view**

In `public/index.html`, inside `<section id="view-manage" class="view">`, change:
```html
      <table class="servers-table">
        <thead>
          <tr><th>Server</th><th>Status</th><th>Services</th><th>Last crawled</th><th></th></tr>
        </thead>
        <tbody id="serversTableBody"></tbody>
      </table>
```
to:
```html
      <table class="servers-table">
        <thead>
          <tr><th>Server</th><th>Status</th><th>Services</th><th>Last crawled</th><th></th></tr>
        </thead>
        <tbody id="serversTableBody"></tbody>
      </table>
      <div id="serversPagination" class="pagination"></div>
```

- [ ] **Step 2: Add pagination control styles**

In `public/styles.css`, after the existing `.retry-button { ... }` block, add:
```css
.pagination { display: flex; flex-wrap: wrap; gap: 0.3rem; margin-top: 0.75rem; }

.page-button {
  background: none;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 0.2rem 0.6rem;
  cursor: pointer;
  font-size: 0.8rem;
  color: var(--text);
}

.page-button.active { background: var(--accent); color: var(--accent-contrast); border-color: var(--accent); }
.page-button:disabled { opacity: 0.5; cursor: default; }
```

- [ ] **Step 3: Rewrite `public/js/manage.js`**

Read the current file first (it's the file being replaced), then replace its full contents with:

```js
import { submitServers, listServers, retryServer, getStats, getServerErrors } from './api.js';
import { navigateToSearch } from './router.js';

const SERVERS_POLL_INTERVAL_MS = 5000;
const expandedErrorIds = new Set();
const serverErrorsCache = new Map();

let currentPage = 1;
let currentServers = [];

export function initManageView() {
  document.getElementById('submitForm').addEventListener('submit', onSubmit);
  loadServers();
  setInterval(() => {
    loadServers();
    loadStats();
  }, SERVERS_POLL_INTERVAL_MS);
}

async function onSubmit(event) {
  event.preventDefault();
  const textarea = document.getElementById('serviceUrls');
  const statusEl = document.getElementById('submitStatus');
  const urls = textarea.value.split(/\r?\n/).map((u) => u.trim()).filter(Boolean);

  if (urls.length === 0) return;

  statusEl.innerHTML = '<div class="loading-state">Submitting…</div>';

  try {
    const { results } = await submitServers(urls);
    statusEl.innerHTML = results.map((r) =>
      `<div class="url-result ${r.status}">${escapeHtml(r.url)} — ${r.status}</div>`
    ).join('');
    textarea.value = '';
    currentPage = 1;
    loadServers();
  } catch (err) {
    statusEl.innerHTML = `<div class="url-result invalid">Submission failed: ${escapeHtml(err.message)}</div>`;
  }
}

async function loadServers() {
  const tbody = document.getElementById('serversTableBody');
  try {
    const { servers, page, pageSize, totalCount } = await listServers(currentPage);
    currentServers = servers;
    currentPage = page;
    renderTable(tbody, servers);
    renderPagination(page, pageSize, totalCount);
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="5">Failed to load: ${escapeHtml(err.message)}</td></tr>`;
  }
}

function renderTable(tbody, servers) {
  if (servers.length === 0) {
    tbody.innerHTML = '<tr><td colspan="5">No servers submitted yet.</td></tr>';
    return;
  }
  tbody.innerHTML = servers.map(rowHtml).join('');
  attachRowHandlers(tbody);
}

function attachRowHandlers(tbody) {
  tbody.querySelectorAll('.retry-button').forEach((btn) => {
    btn.addEventListener('click', () => onRetry(btn.dataset.id));
  });
  tbody.querySelectorAll('.error-toggle').forEach((btn) => {
    btn.addEventListener('click', () => onToggleErrors(Number(btn.dataset.id)));
  });
  tbody.querySelectorAll('.server-filter-link').forEach((link) => {
    link.addEventListener('click', (e) => {
      e.preventDefault();
      navigateToSearch({ server: link.dataset.baseUrl });
    });
  });
}

async function onToggleErrors(id) {
  const tbody = document.getElementById('serversTableBody');
  if (expandedErrorIds.has(id)) {
    expandedErrorIds.delete(id);
    renderTable(tbody, currentServers);
    return;
  }

  expandedErrorIds.add(id);
  if (!serverErrorsCache.has(id)) {
    serverErrorsCache.set(id, { state: 'loading' });
    renderTable(tbody, currentServers);
    try {
      const { crawl_errors } = await getServerErrors(id);
      serverErrorsCache.set(id, { state: 'loaded', errors: crawl_errors });
    } catch (err) {
      serverErrorsCache.set(id, { state: 'error' });
    }
  }
  renderTable(tbody, currentServers);
}

function renderPagination(page, pageSize, totalCount) {
  const container = document.getElementById('serversPagination');
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));

  if (totalPages <= 1) {
    container.innerHTML = '';
    return;
  }

  const buttonHtml = (label, targetPage, disabled, active) =>
    `<button class="page-button${active ? ' active' : ''}" data-page="${targetPage}" ${disabled ? 'disabled' : ''}>${label}</button>`;

  const buttons = [buttonHtml('Prev', page - 1, page <= 1, false)];
  for (let p = 1; p <= totalPages; p++) {
    buttons.push(buttonHtml(String(p), p, p === page, p === page));
  }
  buttons.push(buttonHtml('Next', page + 1, page >= totalPages, false));

  container.innerHTML = buttons.join('');
  container.querySelectorAll('.page-button').forEach((btn) => {
    btn.addEventListener('click', () => {
      currentPage = Number(btn.dataset.page);
      loadServers();
    });
  });
}

function nameCell(server) {
  const label = escapeHtml(server.name || server.base_url);
  return `
    <a href="#" class="server-filter-link" data-base-url="${escapeHtml(server.base_url)}">${label}</a>
    <a href="${escapeHtml(server.base_url)}" target="_blank" rel="noopener" class="server-external-link" title="Open source site">↗</a>
    ${server.name ? `<div class="server-url-secondary">${escapeHtml(server.base_url)}</div>` : ''}
  `;
}

function errorDetailRow(server) {
  if (!expandedErrorIds.has(server.id) || !server.error_count) return '';

  const cached = serverErrorsCache.get(server.id);
  let content;
  if (!cached || cached.state === 'loading') {
    content = '<li>Loading…</li>';
  } else if (cached.state === 'error') {
    content = '<li>Failed to load errors</li>';
  } else {
    content = cached.errors.map((e) =>
      `<li><span class="error-detail-url">${escapeHtml(e.url)}</span> — ${escapeHtml(e.reason)}</li>`
    ).join('');
  }

  return `
    <tr class="error-detail-row">
      <td colspan="5">
        <ul class="error-detail-list">${content}</ul>
      </td>
    </tr>
  `;
}

function rowHtml(server) {
  const errorCount = server.error_count ?? 0;
  let retryBtn = '';
  if (server.status === 'error') {
    retryBtn = `<button class="retry-button" data-id="${server.id}">Retry</button>`;
  } else if (server.status === 'done') {
    retryBtn = `<button class="retry-button" data-id="${server.id}">Re-crawl</button>`;
  }

  const errorToggle = errorCount
    ? ` (<button class="error-toggle" data-id="${server.id}">${errorCount} error${errorCount === 1 ? '' : 's'}</button>)`
    : '';

  return `
    <tr>
      <td>${nameCell(server)}</td>
      <td><span class="status-badge ${server.status}">${server.status}</span>${errorToggle}</td>
      <td>${server.service_count ?? 0}</td>
      <td>${server.last_crawled_at ? new Date(server.last_crawled_at).toLocaleString() : '—'}</td>
      <td>${retryBtn}</td>
    </tr>
    ${errorDetailRow(server)}
  `;
}

async function onRetry(id) {
  await retryServer(id);
  serverErrorsCache.delete(Number(id));
  loadServers();
}

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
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

- [ ] **Step 4: Run the full test suite to check for regressions**

Run: `PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" npm test`
Expected: PASS.

- [ ] **Step 5: Manual verification against a running dev server**

Run: `PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" npx wrangler dev --local &` then, once it's listening:
```bash
curl -s "http://127.0.0.1:8787/api/servers?page=1" | head -c 500
```
Expected: a JSON object starting with `{"servers":[...` (not a bare `[`), containing `"page":1,"pageSize":50,"totalCount":...` and each server row having `error_count` instead of `crawl_errors`.

Also open `http://127.0.0.1:8787/manage` in a browser (or use the `run` skill), submit a URL that's known to produce crawl errors (or use an existing errored server if the local D1 has one from a prior migration), and confirm:
- The table loads quickly, page-number buttons appear under it once there's more than one page.
- Clicking a page number loads that page.
- Clicking an "N errors" toggle fetches and shows that server's errors (visible as a brief loading state if the network is throttled), and collapsing/re-expanding doesn't re-fetch.
- Clicking "Retry"/"Re-crawl" on a server whose errors are expanded, then re-expanding after it re-crawls, reflects updated errors (not stale cached ones).

Stop the dev server afterward.

- [ ] **Step 6: Commit**

```bash
git add public/js/manage.js public/index.html public/styles.css
git commit -m "add pagination controls and lazy-loaded crawl error detail to Manage"
```

---

## Final Verification

After all four tasks are committed:
- Run: `PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" npm test` — expect full suite green.
- Query the remote `/api/servers?page=1` response size once deployed and confirm it's on the order of tens of KB, not megabytes (the original 2.4+MB complaint).
