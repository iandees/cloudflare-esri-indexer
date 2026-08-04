# ArcGIS Service Indexer Rebuild Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the KV-blob-based ArcGIS indexer with a D1-backed indexer (relational schema + FTS5 search), a parallelized crawler, and a redesigned single-page UI, so the system scales to hundreds of servers and thousands of layers with fast, ranked search.

**Architecture:** Cloudflare Worker (Hono) backed by a single D1 database (`servers` / `services` / `layers` tables plus a `search_fts` FTS5 virtual table using the trigram tokenizer). Cloudflare Queues still drives background crawling; the crawler fetches a service's layers in concurrency-limited batches and the queue consumer runs multiple servers concurrently. The frontend is a single `index.html` with two client-toggled views (Search, Manage) instead of two separate pages.

**Tech Stack:** Cloudflare Workers, Hono, D1 (SQLite + FTS5 trigram tokenizer), Cloudflare Queues, vanilla JS/CSS frontend, Vitest + `@cloudflare/vitest-pool-workers`.

## Global Constraints

- Fresh start — no migration of existing KV data (per spec).
- No auth (personal/internal tool).
- Stays on Cloudflare Workers + Hono.
- Drop the `/api/top-secret-clear-kv-*` endpoint entirely; a full-wipe is a documented `wrangler d1 execute` script, not an HTTP route.
- Search body composition, error semantics (`auth_required` vs generic error vs partial `crawl_errors`), and the schema itself are fixed by `docs/superpowers/specs/2026-08-03-indexer-rebuild-design.md` — don't deviate without checking that doc.
- **Node version workaround (critical, every shell command):** this environment's default shell resolves `node`/`npm`/`npx` to an ancient, incompatible Node 10.24.1 — this project's tooling (Wrangler 4, workerd, `@cloudflare/vitest-pool-workers`) requires Node ≥22, and a compatible version (v22.23.2) is already installed via nvm but not reliably selected by ambient shell config. Before running **any** `node`/`npm`/`npx`/`wrangler` command, prefix it in the same shell invocation with:
  `export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && <command>`
  e.g. `export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && npm test`. Do not rely on a separate `export` in an earlier command — shell state does not persist between tool calls, so the prefix is required on every single invocation.
- **`vi.mock()` limitation (discovered in Task 8):** under this project's `@cloudflare/vitest-pool-workers` version, `vi.mock('../src/foo.js', ...)` does not intercept a module once it becomes part of the module graph reachable from wrangler's `main` entry-point (`src/index.js`). Any test needing to mock a module reachable from `src/index.js` must use `vi.spyOn(moduleNamespace, 'exportName')` on the imported `* as` namespace object instead — ES module bindings are live, so spying on the namespace object is visible to every importer regardless of resolution path. `test/crawler.test.js` and `test/queue.test.js` already use this pattern; follow it for any new test that needs to mock a module reachable from `main`.

---

## Task 1: Project setup — D1 database, schema migration, test harness

**Files:**
- Create: `migrations/0001_init.sql`
- Create: `vitest.config.js`
- Create: `test/apply-migrations.js`
- Create: `test/smoke.test.js`
- Modify: `wrangler.toml`
- Modify: `package.json`

**Interfaces:**
- Produces: a `DB` D1 binding (available as `env.DB` / `c.env.DB` at runtime, and as `env.DB` via `cloudflare:workers` in tests) with the full schema applied, migrated. All later tasks depend on this.

- [ ] **Step 1: Create the D1 database**

Run:
```bash
npx wrangler d1 create arcgis-index
```
Copy the `database_id` from the command output — you'll need it in the next step.

- [ ] **Step 2: Rewrite `wrangler.toml`**

Replace the file's contents with (substitute the real `database_id` from Step 1 for `REPLACE_WITH_D1_DATABASE_ID`):

```toml
name = "cloudflare-esri-indexer"
main = "src/index.js"
compatibility_date = "2024-09-23"
compatibility_flags = ["nodejs_compat"]

[assets]
directory = "public"

[[queues.producers]]
queue = "arcgis-processing-queue"
binding = "ARCGIS_QUEUE"

[[queues.consumers]]
queue = "arcgis-processing-queue"
max_batch_size = 1
max_batch_timeout = 30
max_retries = 3
max_concurrency = 5
dead_letter_queue = "arcgis-dlq"

[[d1_databases]]
binding = "DB"
database_name = "arcgis-index"
database_id = "REPLACE_WITH_D1_DATABASE_ID"

[vars]
ENVIRONMENT = "development"

[observability.logs]
enabled = true
```

This removes the `INDEXED_SERVICES` and `PROGRESS_TRACKER` KV namespace bindings (no longer used by the new design) and adds `max_concurrency = 5` so up to 5 servers can crawl in parallel.

- [ ] **Step 3: Write the schema migration**

Create `migrations/0001_init.sql`:

```sql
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
```

- [ ] **Step 4: Apply the migration to the remote and local D1 database**

Run:
```bash
npx wrangler d1 migrations apply arcgis-index --local
npx wrangler d1 migrations apply arcgis-index --remote
```
Expected: both commands report `1001_init.sql` (or `0001_init.sql`) applied successfully.

- [ ] **Step 5: Update `package.json`**

Replace the file's contents with:

```json
{
  "name": "cloudflare-esri-indexer",
  "version": "1.0.0",
  "main": "src/index.js",
  "type": "module",
  "scripts": {
    "dev": "wrangler dev",
    "deploy": "wrangler deploy",
    "test": "vitest run",
    "migrate:local": "wrangler d1 migrations apply arcgis-index --local",
    "migrate:remote": "wrangler d1 migrations apply arcgis-index --remote"
  },
  "keywords": [
    "cloudflare",
    "workers",
    "hono",
    "arcgis",
    "esri"
  ],
  "author": "",
  "license": "ISC",
  "description": "ArcGIS REST service indexer using Cloudflare Workers and Hono",
  "dependencies": {
    "hono": "^4.9.8"
  },
  "devDependencies": {
    "@cloudflare/vitest-pool-workers": "^0.20.1",
    "@cloudflare/workers-types": "^5.20260730.1",
    "vitest": "^4.1.0",
    "wrangler": "^4.59.2"
  }
}
```

- [ ] **Step 6: Install dependencies**

Run: `npm install`
Expected: installs `vitest` and `@cloudflare/vitest-pool-workers` without errors.

- [ ] **Step 7: Write the Vitest config**

Create `vitest.config.js`:

```js
import path from 'node:path';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-pool-workers';
import { defineConfig } from 'vitest/config';

export default defineConfig(async () => {
  const migrationsPath = path.join(import.meta.dirname, 'migrations');
  const migrations = await readD1Migrations(migrationsPath);

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: './wrangler.toml' },
        miniflare: {
          bindings: { TEST_MIGRATIONS: migrations }
        }
      })
    ],
    test: {
      setupFiles: ['./test/apply-migrations.js']
    }
  };
});
```

This is the current (v0.20.x) `@cloudflare/vitest-pool-workers` API: a `cloudflareTest()` Vite plugin passed to `defineConfig()`'s `plugins` array. The older `defineWorkersConfig`/`test.poolOptions.workers` API has been removed upstream — do not use it.

- [ ] **Step 8: Write the migration-apply test setup file**

Create `test/apply-migrations.js`:

```js
import { applyD1Migrations } from 'cloudflare:test';
import { env } from 'cloudflare:workers';

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
```

Note the split: `applyD1Migrations` comes from `cloudflare:test`, but `env` comes from `cloudflare:workers` (the old `cloudflare:test` `env`/`SELF` exports are deprecated in this version — use `cloudflare:workers` in all test files below).

- [ ] **Step 9: Write a smoke test to verify the harness works**

Create `test/smoke.test.js`:

```js
import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:workers';

describe('test harness', () => {
  it('has a migrated DB binding', async () => {
    const result = await env.DB.prepare('SELECT 1 AS one').first();
    expect(result.one).toBe(1);
  });

  it('has the servers table', async () => {
    const result = await env.DB
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='servers'")
      .first();
    expect(result.name).toBe('servers');
  });
});
```

- [ ] **Step 10: Run the tests to verify the harness works**

Run: `npm test`
Expected: 2 passing tests in `test/smoke.test.js`.

- [ ] **Step 11: Commit**

```bash
git add wrangler.toml package.json package-lock.json migrations vitest.config.js test/apply-migrations.js test/smoke.test.js
git commit -m "Set up D1 database, schema migration, and Vitest test harness"
```

---

## Task 2: Concurrency utility

**Files:**
- Create: `src/concurrency.js`
- Test: `test/concurrency.test.js`

**Interfaces:**
- Produces: `mapWithConcurrency(items: any[], limit: number, fn: (item, index) => Promise<any>) => Promise<any[]>` — used by Task 5 (crawler) to bound parallel layer/service fetches.

- [ ] **Step 1: Write the failing tests**

Create `test/concurrency.test.js`:

```js
import { describe, it, expect } from 'vitest';
import { mapWithConcurrency } from '../src/concurrency.js';

describe('mapWithConcurrency', () => {
  it('resolves all items and preserves input order regardless of completion order', async () => {
    const results = await mapWithConcurrency([30, 10, 20], 2, async (n) => {
      await new Promise((resolve) => setTimeout(resolve, n));
      return n * 2;
    });
    expect(results).toEqual([60, 20, 40]);
  });

  it('never runs more than `limit` tasks at once', async () => {
    let active = 0;
    let maxActive = 0;

    await mapWithConcurrency([1, 2, 3, 4, 5, 6], 2, async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active--;
    });

    expect(maxActive).toBeLessThanOrEqual(2);
  });

  it('returns an empty array for empty input', async () => {
    const results = await mapWithConcurrency([], 3, async (n) => n);
    expect(results).toEqual([]);
  });

  it('propagates a thrown error from a worker', async () => {
    await expect(
      mapWithConcurrency([1, 2, 3], 2, async (n) => {
        if (n === 2) throw new Error('boom');
        return n;
      })
    ).rejects.toThrow('boom');
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -- concurrency`
Expected: FAIL — `Cannot find module '../src/concurrency.js'`

- [ ] **Step 3: Implement `mapWithConcurrency`**

Create `src/concurrency.js`:

```js
export async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < items.length) {
      const currentIndex = nextIndex++;
      results[currentIndex] = await fn(items[currentIndex], currentIndex);
    }
  }

  const workerCount = Math.min(limit, items.length);
  const workers = Array.from({ length: workerCount }, () => worker());
  await Promise.all(workers);

  return results;
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -- concurrency`
Expected: PASS — 4 tests passing.

- [ ] **Step 5: Commit**

```bash
git add src/concurrency.js test/concurrency.test.js
git commit -m "Add mapWithConcurrency utility for bounded parallel fetches"
```

---

## Task 3: ArcGIS URL parsing, normalization, and fetch helpers

**Files:**
- Create: `src/arcgis.js`
- Test: `test/arcgis.test.js`

**Interfaces:**
- Consumes: nothing from earlier tasks.
- Produces (used by Task 5's crawler):
  - `getServiceIdentifier(url: string) => string | null`
  - `getServiceTypeFromUrl(url: string) => string`
  - `isCatalogUrl(url: string) => boolean`
  - `buildServiceUrl(rootUrl: string, serviceName: string, serviceType: string) => string`
  - `normalizeParentLayerId(layerJson: object) => number | null`
  - `isAuthRequiredError(json: object) => boolean`
  - `fetchArcGISJson(url: string, timeoutMs?: number) => Promise<object>`

- [ ] **Step 1: Write the failing tests**

Create `test/arcgis.test.js`:

```js
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  getServiceIdentifier,
  getServiceTypeFromUrl,
  isCatalogUrl,
  buildServiceUrl,
  normalizeParentLayerId,
  isAuthRequiredError,
  fetchArcGISJson
} from '../src/arcgis.js';

const ROOT = 'https://sawyergis2.sawyercountygov.org/server/rest/services';

describe('getServiceIdentifier', () => {
  it('extracts the service name from a MapServer URL', () => {
    expect(getServiceIdentifier(`${ROOT}/Political_Boundaries/MapServer`)).toBe('Political_Boundaries');
  });

  it('returns null for a catalog root URL', () => {
    expect(getServiceIdentifier(ROOT)).toBe(null);
  });
});

describe('getServiceTypeFromUrl', () => {
  it('extracts the service type', () => {
    expect(getServiceTypeFromUrl(`${ROOT}/WaterbodiesCollection/MapServer`)).toBe('MapServer');
  });

  it('returns Unknown when no service type is present', () => {
    expect(getServiceTypeFromUrl(ROOT)).toBe('Unknown');
  });
});

describe('isCatalogUrl', () => {
  it('treats the root services URL as a catalog', () => {
    expect(isCatalogUrl(ROOT)).toBe(true);
  });

  it('treats a folder URL as a catalog', () => {
    expect(isCatalogUrl(`${ROOT}/Utilities`)).toBe(true);
  });

  it('treats a service URL with a service type as not a catalog', () => {
    expect(isCatalogUrl(`${ROOT}/Political_Boundaries/MapServer`)).toBe(false);
  });
});

describe('buildServiceUrl', () => {
  it('joins root, name, and type', () => {
    expect(buildServiceUrl(ROOT, 'Political_Boundaries', 'MapServer'))
      .toBe(`${ROOT}/Political_Boundaries/MapServer`);
  });

  it('omits the type segment when type is falsy', () => {
    expect(buildServiceUrl(ROOT, 'Political_Boundaries', null)).toBe(`${ROOT}/Political_Boundaries`);
  });
});

describe('normalizeParentLayerId', () => {
  it('reads the modern parentLayer.id shape', () => {
    expect(normalizeParentLayerId({ parentLayer: { id: 3 } })).toBe(3);
  });

  it('falls back to the legacy parentLayerId field', () => {
    expect(normalizeParentLayerId({ parentLayerId: 2 })).toBe(2);
  });

  it('treats parentLayerId of -1 as no parent', () => {
    expect(normalizeParentLayerId({ parentLayerId: -1 })).toBe(null);
  });

  it('returns null when neither field is present', () => {
    expect(normalizeParentLayerId({})).toBe(null);
  });
});

describe('isAuthRequiredError', () => {
  it('detects ArcGIS 499 Token Required errors', () => {
    expect(isAuthRequiredError({ error: { code: 499, message: 'Token Required' } })).toBe(true);
  });

  it('returns false for other error codes', () => {
    expect(isAuthRequiredError({ error: { code: 500, message: 'Server error' } })).toBe(false);
  });

  it('returns false when there is no error', () => {
    expect(isAuthRequiredError({ layers: [] })).toBe(false);
    expect(isAuthRequiredError(null)).toBe(false);
  });
});

describe('fetchArcGISJson', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('appends f=json and returns parsed JSON on success', async () => {
    fetch.mockResolvedValue({ ok: true, json: async () => ({ mapName: 'Map3' }) });

    const result = await fetchArcGISJson('https://example.com/MapServer');

    expect(fetch).toHaveBeenCalledWith(
      'https://example.com/MapServer?f=json',
      expect.objectContaining({ signal: expect.anything() })
    );
    expect(result).toEqual({ mapName: 'Map3' });
  });

  it('uses & when the URL already has a query string', async () => {
    fetch.mockResolvedValue({ ok: true, json: async () => ({}) });

    await fetchArcGISJson('https://example.com/MapServer?foo=bar');

    expect(fetch).toHaveBeenCalledWith(
      'https://example.com/MapServer?foo=bar&f=json',
      expect.anything()
    );
  });

  it('throws on a non-ok HTTP response', async () => {
    fetch.mockResolvedValue({ ok: false, status: 503 });

    await expect(fetchArcGISJson('https://example.com/MapServer')).rejects.toThrow('503');
  });

  it('throws on an ArcGIS error payload that is not auth-required', async () => {
    fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ error: { code: 500, message: 'Boom' } })
    });

    await expect(fetchArcGISJson('https://example.com/MapServer')).rejects.toThrow('Boom');
  });

  it('does not throw on an auth-required error payload — returns it', async () => {
    fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ error: { code: 499, message: 'Token Required' } })
    });

    const result = await fetchArcGISJson('https://example.com/MapServer');
    expect(result.error.code).toBe(499);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -- arcgis`
Expected: FAIL — `Cannot find module '../src/arcgis.js'`

- [ ] **Step 3: Implement `src/arcgis.js`**

```js
const SERVICE_TYPES = [
  'MapServer', 'FeatureServer', 'ImageServer',
  'GeocodeServer', 'NetworkServer', 'GlobeServer', 'GPServer'
];

const SERVICE_TYPE_PATTERN = SERVICE_TYPES.join('|');

export function getServiceIdentifier(url) {
  const match = url.match(new RegExp(`/rest/services/(.+?)/(${SERVICE_TYPE_PATTERN})`));
  return match ? match[1] : null;
}

export function getServiceTypeFromUrl(url) {
  const match = url.match(new RegExp(`/(${SERVICE_TYPE_PATTERN})(?:/?|$)`));
  return match ? match[1] : 'Unknown';
}

export function isCatalogUrl(url) {
  const restServicesMatch = url.match(/\/rest\/services(\/[^/]*)*\/?$/);
  if (!restServicesMatch) return false;

  const pathAfterServices = restServicesMatch[1];
  if (!pathAfterServices || pathAfterServices === '/') return true;

  return !SERVICE_TYPES.some((type) => url.includes('/' + type));
}

export function buildServiceUrl(rootUrl, serviceName, serviceType) {
  const baseUrl = rootUrl.replace(/\/$/, '');
  return baseUrl + '/' + serviceName + (serviceType ? '/' + serviceType : '');
}

export function normalizeParentLayerId(layerJson) {
  if (layerJson.parentLayer && typeof layerJson.parentLayer.id === 'number') {
    return layerJson.parentLayer.id;
  }
  if (typeof layerJson.parentLayerId === 'number' && layerJson.parentLayerId !== -1) {
    return layerJson.parentLayerId;
  }
  return null;
}

export function isAuthRequiredError(json) {
  return Boolean(json && json.error && json.error.code === 499);
}

export async function fetchArcGISJson(url, timeoutMs = 5000) {
  const separator = url.includes('?') ? '&' : '?';
  const fullUrl = url + separator + 'f=json';

  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(fullUrl, { signal: controller.signal });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} fetching ${fullUrl}`);
    }

    const json = await response.json();
    if (json.error && !isAuthRequiredError(json)) {
      throw new Error(json.error.message || 'ArcGIS service error');
    }

    return json;
  } catch (err) {
    if (err.name === 'AbortError') {
      throw new Error(`Timed out fetching ${fullUrl}`);
    }
    throw err;
  } finally {
    clearTimeout(timeoutHandle);
  }
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -- arcgis`
Expected: PASS — all `arcgis.test.js` tests passing.

- [ ] **Step 5: Commit**

```bash
git add src/arcgis.js test/arcgis.test.js
git commit -m "Add ArcGIS URL parsing, layer-hierarchy normalization, and fetch helpers"
```

---

## Task 4: D1 data access layer

**Files:**
- Create: `src/db.js`
- Test: `test/db.test.js`

**Interfaces:**
- Consumes: a D1 binding (`env.DB`), passed as the first argument to every function.
- Produces (used by Task 5's crawler and Tasks 6–7's routes):
  - `submitServer(db, baseUrl: string, submittedAt: string) => Promise<{id: number, status: 'queued'|'duplicate'}>`
  - `listServers(db) => Promise<Array<{id, base_url, status, error, crawl_errors: array, submitted_at, last_crawled_at, service_count}>>`
  - `getServer(db, id: number) => Promise<object | null>`
  - `updateServerStatus(db, id, {status, error?, crawlErrors?, lastCrawledAt?, serviceCount?}) => Promise<void>`
  - `retryServer(db, id: number) => Promise<object>`
  - `upsertService(db, service: object) => Promise<number>` (returns service id)
  - `upsertLayers(db, serviceId: number, layers: array) => Promise<void>`
  - `search(db, query: string, typeFilter: string[] | null) => Promise<Array<{url, name, serviceIdentifier, serviceType, indexedAt, matchingLayers: string[]}>>`
  - `getServiceWithLayers(db, id: number) => Promise<object | null>`
  - `getStats(db) => Promise<{totalServers: number, totalServices: number}>`

- [ ] **Step 1: Write the failing tests**

Create `test/db.test.js`:

```js
import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:workers';
import {
  submitServer,
  listServers,
  getServer,
  updateServerStatus,
  retryServer,
  upsertService,
  upsertLayers,
  search,
  getServiceWithLayers,
  getStats
} from '../src/db.js';

async function clearAllTables() {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM search_fts'),
    env.DB.prepare('DELETE FROM layers'),
    env.DB.prepare('DELETE FROM services'),
    env.DB.prepare('DELETE FROM servers')
  ]);
}

beforeEach(async () => {
  await clearAllTables();
});

describe('submitServer', () => {
  it('inserts a new server as queued', async () => {
    const result = await submitServer(env.DB, 'https://host/rest/services', '2026-01-01T00:00:00Z');
    expect(result.status).toBe('queued');
    expect(result.id).toBeTypeOf('number');
  });

  it('reports a duplicate for an already-submitted URL', async () => {
    const first = await submitServer(env.DB, 'https://host/rest/services', '2026-01-01T00:00:00Z');
    const second = await submitServer(env.DB, 'https://host/rest/services', '2026-01-02T00:00:00Z');
    expect(second.status).toBe('duplicate');
    expect(second.id).toBe(first.id);
  });
});

describe('listServers / getServer / updateServerStatus / retryServer', () => {
  it('lists servers with crawl_errors parsed as an array', async () => {
    const { id } = await submitServer(env.DB, 'https://host/rest/services', '2026-01-01T00:00:00Z');
    await updateServerStatus(env.DB, id, {
      status: 'error',
      error: 'boom',
      crawlErrors: [{ url: 'https://host/rest/services/A', reason: 'timeout' }],
      lastCrawledAt: '2026-01-01T01:00:00Z',
      serviceCount: 0
    });

    const servers = await listServers(env.DB);
    expect(servers).toHaveLength(1);
    expect(servers[0].status).toBe('error');
    expect(servers[0].crawl_errors).toEqual([{ url: 'https://host/rest/services/A', reason: 'timeout' }]);
  });

  it('retryServer resets status to queued and clears error fields', async () => {
    const { id } = await submitServer(env.DB, 'https://host/rest/services', '2026-01-01T00:00:00Z');
    await updateServerStatus(env.DB, id, { status: 'error', error: 'boom', crawlErrors: [] });

    const retried = await retryServer(env.DB, id);
    expect(retried.status).toBe('queued');
    expect(retried.error).toBe(null);
  });

  it('getServer returns null for an unknown id', async () => {
    expect(await getServer(env.DB, 999999)).toBe(null);
  });
});

describe('upsertService / upsertLayers / search', () => {
  it('makes a service and its layers searchable', async () => {
    const { id: serverId } = await submitServer(env.DB, 'https://host/rest/services', '2026-01-01T00:00:00Z');

    const serviceId = await upsertService(env.DB, {
      serverId,
      url: 'https://host/rest/services/WaterbodiesCollection/MapServer',
      name: 'Map3',
      mapname: 'Map3',
      serviceIdentifier: 'WaterbodiesCollection',
      serviceType: 'MapServer',
      description: '',
      serviceDescription: '',
      docTitle: 'Wisconsin Waterbodies',
      docSubject: 'Hydrology',
      docCategory: null,
      docKeywords: 'lakes, rivers',
      currentVersion: '12',
      capabilities: 'Map,Query,Data',
      spatialReference: { wkid: 103456 },
      extent: { xmin: 0, xmax: 1 },
      authRequired: false,
      indexedAt: '2026-01-01T02:00:00Z'
    });

    await upsertLayers(env.DB, serviceId, [{
      layerId: 0,
      name: 'DBO.Waterbodies24k',
      layerType: 'Feature Layer',
      geometryType: 'esriGeometryPolygon',
      description: '',
      displayField: 'WATERBODY_NAME',
      minScale: 0,
      maxScale: 0,
      parentLayerId: null,
      fields: [{ name: 'WATERBODY_NAME', type: 'esriFieldTypeString', alias: 'WATERBODY_NAME', length: 50 }]
    }]);

    const byLayerName = await search(env.DB, 'Waterbodies24k', null);
    expect(byLayerName).toHaveLength(1);
    expect(byLayerName[0].url).toBe('https://host/rest/services/WaterbodiesCollection/MapServer');
    expect(byLayerName[0].matchingLayers).toContain('DBO.Waterbodies24k');

    const byKeyword = await search(env.DB, 'Hydrology', null);
    expect(byKeyword).toHaveLength(1);
  });

  it('filters search results by service type', async () => {
    const { id: serverId } = await submitServer(env.DB, 'https://host/rest/services', '2026-01-01T00:00:00Z');
    await upsertService(env.DB, {
      serverId, url: 'https://host/rest/services/Foo/FeatureServer', name: 'Foo',
      mapname: 'Foo', serviceIdentifier: 'Foo', serviceType: 'FeatureServer',
      description: '', serviceDescription: '', docTitle: null, docSubject: null,
      docCategory: null, docKeywords: null, currentVersion: '12', capabilities: '',
      spatialReference: null, extent: null, authRequired: false, indexedAt: '2026-01-01T02:00:00Z'
    });

    const matches = await search(env.DB, 'Foo', ['mapserver']);
    expect(matches).toHaveLength(0);

    const matchesUnfiltered = await search(env.DB, 'Foo', null);
    expect(matchesUnfiltered).toHaveLength(1);
  });

  it('re-upserting a service does not create duplicate search rows', async () => {
    const { id: serverId } = await submitServer(env.DB, 'https://host/rest/services', '2026-01-01T00:00:00Z');
    const serviceRecord = {
      serverId, url: 'https://host/rest/services/Foo/MapServer', name: 'Foo',
      mapname: 'Foo', serviceIdentifier: 'Foo', serviceType: 'MapServer',
      description: '', serviceDescription: '', docTitle: null, docSubject: null,
      docCategory: null, docKeywords: null, currentVersion: '12', capabilities: '',
      spatialReference: null, extent: null, authRequired: false, indexedAt: '2026-01-01T02:00:00Z'
    };

    await upsertService(env.DB, serviceRecord);
    await upsertService(env.DB, serviceRecord);

    const count = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM search_fts WHERE kind = 'service'"
    ).first();
    expect(count.n).toBe(1);
  });
});

describe('getServiceWithLayers', () => {
  it('returns the service with parsed JSON fields and its layers', async () => {
    const { id: serverId } = await submitServer(env.DB, 'https://host/rest/services', '2026-01-01T00:00:00Z');
    const serviceId = await upsertService(env.DB, {
      serverId, url: 'https://host/rest/services/Foo/MapServer', name: 'Foo',
      mapname: 'Foo', serviceIdentifier: 'Foo', serviceType: 'MapServer',
      description: '', serviceDescription: '', docTitle: null, docSubject: null,
      docCategory: null, docKeywords: null, currentVersion: '12', capabilities: '',
      spatialReference: { wkid: 4326 }, extent: { xmin: 0 }, authRequired: false,
      indexedAt: '2026-01-01T02:00:00Z'
    });
    await upsertLayers(env.DB, serviceId, [{
      layerId: 0, name: 'Layer 0', layerType: 'Feature Layer', geometryType: 'esriGeometryPoint',
      description: '', displayField: null, minScale: 0, maxScale: 0, parentLayerId: null, fields: []
    }]);

    const service = await getServiceWithLayers(env.DB, serviceId);
    expect(service.spatialReference).toEqual({ wkid: 4326 });
    expect(service.layers).toHaveLength(1);
    expect(service.layers[0].name).toBe('Layer 0');
  });

  it('returns null for an unknown service id', async () => {
    expect(await getServiceWithLayers(env.DB, 999999)).toBe(null);
  });
});

describe('getStats', () => {
  it('counts only done servers and all services', async () => {
    const { id: serverId } = await submitServer(env.DB, 'https://host/rest/services', '2026-01-01T00:00:00Z');
    await updateServerStatus(env.DB, serverId, { status: 'done', serviceCount: 1 });
    await upsertService(env.DB, {
      serverId, url: 'https://host/rest/services/Foo/MapServer', name: 'Foo',
      mapname: 'Foo', serviceIdentifier: 'Foo', serviceType: 'MapServer',
      description: '', serviceDescription: '', docTitle: null, docSubject: null,
      docCategory: null, docKeywords: null, currentVersion: '12', capabilities: '',
      spatialReference: null, extent: null, authRequired: false, indexedAt: '2026-01-01T02:00:00Z'
    });

    const stats = await getStats(env.DB);
    expect(stats.totalServers).toBe(1);
    expect(stats.totalServices).toBe(1);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -- db.test`
Expected: FAIL — `Cannot find module '../src/db.js'`

- [ ] **Step 3: Implement `src/db.js`**

```js
function toMatchQuery(query) {
  return '"' + query.replace(/"/g, '""') + '"';
}

export async function submitServer(db, baseUrl, submittedAt) {
  const inserted = await db.prepare(
    `INSERT INTO servers (base_url, status, submitted_at) VALUES (?1, 'queued', ?2)
     ON CONFLICT(base_url) DO NOTHING
     RETURNING id`
  ).bind(baseUrl, submittedAt).first();

  if (inserted) {
    return { id: inserted.id, status: 'queued' };
  }

  const existing = await db.prepare('SELECT id FROM servers WHERE base_url = ?1').bind(baseUrl).first();
  return { id: existing.id, status: 'duplicate' };
}

export async function listServers(db) {
  const { results } = await db.prepare(
    `SELECT id, base_url, status, error, crawl_errors, submitted_at, last_crawled_at, service_count
     FROM servers ORDER BY submitted_at DESC`
  ).all();

  return results.map((row) => ({
    ...row,
    crawl_errors: row.crawl_errors ? JSON.parse(row.crawl_errors) : []
  }));
}

export async function getServer(db, id) {
  return db.prepare(
    `SELECT id, base_url, status, error, crawl_errors, submitted_at, last_crawled_at, service_count
     FROM servers WHERE id = ?1`
  ).bind(id).first();
}

export async function updateServerStatus(db, id, {
  status, error = null, crawlErrors = null, lastCrawledAt = null, serviceCount = null
}) {
  await db.prepare(
    `UPDATE servers SET
       status = ?1,
       error = ?2,
       crawl_errors = ?3,
       last_crawled_at = COALESCE(?4, last_crawled_at),
       service_count = COALESCE(?5, service_count)
     WHERE id = ?6`
  ).bind(
    status,
    error,
    crawlErrors ? JSON.stringify(crawlErrors) : null,
    lastCrawledAt,
    serviceCount,
    id
  ).run();
}

export async function retryServer(db, id) {
  await db.prepare(
    `UPDATE servers SET status = 'queued', error = NULL, crawl_errors = NULL WHERE id = ?1`
  ).bind(id).run();
  return getServer(db, id);
}

export async function upsertService(db, service) {
  const row = await db.prepare(`
    INSERT INTO services (
      server_id, url, name, mapname, service_identifier, service_type, description,
      service_description, doc_title, doc_subject, doc_category, doc_keywords,
      current_version, capabilities, spatial_reference, extent, auth_required, indexed_at
    ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18)
    ON CONFLICT(url) DO UPDATE SET
      name = excluded.name, mapname = excluded.mapname,
      service_identifier = excluded.service_identifier, service_type = excluded.service_type,
      description = excluded.description, service_description = excluded.service_description,
      doc_title = excluded.doc_title, doc_subject = excluded.doc_subject,
      doc_category = excluded.doc_category, doc_keywords = excluded.doc_keywords,
      current_version = excluded.current_version, capabilities = excluded.capabilities,
      spatial_reference = excluded.spatial_reference, extent = excluded.extent,
      auth_required = excluded.auth_required, indexed_at = excluded.indexed_at
    RETURNING id
  `).bind(
    service.serverId, service.url, service.name, service.mapname, service.serviceIdentifier,
    service.serviceType, service.description, service.serviceDescription, service.docTitle,
    service.docSubject, service.docCategory, service.docKeywords, service.currentVersion,
    service.capabilities,
    service.spatialReference ? JSON.stringify(service.spatialReference) : null,
    service.extent ? JSON.stringify(service.extent) : null,
    service.authRequired ? 1 : 0,
    service.indexedAt
  ).first();

  const serviceId = row.id;
  const searchBody = [
    service.mapname, service.serviceIdentifier, service.description, service.serviceDescription,
    service.docTitle, service.docSubject, service.docCategory, service.docKeywords
  ].filter(Boolean).join(' ');

  await db.batch([
    db.prepare('DELETE FROM search_fts WHERE service_id = ?1 AND layer_id IS NULL').bind(serviceId),
    db.prepare(
      `INSERT INTO search_fts (title, body, kind, service_id, layer_id)
       VALUES (?1, ?2, 'service', ?3, NULL)`
    ).bind(service.name || service.serviceIdentifier || '', searchBody, serviceId)
  ]);

  return serviceId;
}

export async function upsertLayers(db, serviceId, layers) {
  const statements = [];

  for (const layer of layers) {
    statements.push(
      db.prepare(`
        INSERT INTO layers (
          service_id, layer_id, name, layer_type, geometry_type, description,
          display_field, min_scale, max_scale, parent_layer_id, fields
        ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)
        ON CONFLICT(service_id, layer_id) DO UPDATE SET
          name = excluded.name, layer_type = excluded.layer_type,
          geometry_type = excluded.geometry_type, description = excluded.description,
          display_field = excluded.display_field, min_scale = excluded.min_scale,
          max_scale = excluded.max_scale, parent_layer_id = excluded.parent_layer_id,
          fields = excluded.fields
      `).bind(
        serviceId, layer.layerId, layer.name, layer.layerType, layer.geometryType,
        layer.description, layer.displayField, layer.minScale, layer.maxScale,
        layer.parentLayerId, layer.fields ? JSON.stringify(layer.fields) : '[]'
      )
    );

    statements.push(
      db.prepare('DELETE FROM search_fts WHERE service_id = ?1 AND layer_id = ?2')
        .bind(serviceId, layer.layerId)
    );

    const layerBody = [layer.description, layer.displayField].filter(Boolean).join(' ');
    statements.push(
      db.prepare(
        `INSERT INTO search_fts (title, body, kind, service_id, layer_id)
         VALUES (?1, ?2, 'layer', ?3, ?4)`
      ).bind(layer.name || '', layerBody, serviceId, layer.layerId)
    );
  }

  if (statements.length > 0) {
    await db.batch(statements);
  }
}

export async function search(db, query, typeFilter) {
  const { results } = await db.prepare(`
    SELECT service_id, layer_id, kind, title, bm25(search_fts) AS rank
    FROM search_fts
    WHERE search_fts MATCH ?1
    ORDER BY rank
    LIMIT 200
  `).bind(toMatchQuery(query)).all();

  const serviceIds = [...new Set(results.map((r) => r.service_id))];
  if (serviceIds.length === 0) return [];

  const placeholders = serviceIds.map((_, i) => `?${i + 1}`).join(',');
  const { results: services } = await db.prepare(
    `SELECT id, url, name, service_identifier, service_type, indexed_at
     FROM services WHERE id IN (${placeholders})`
  ).bind(...serviceIds).all();

  const servicesById = new Map(services.map((s) => [s.id, s]));
  const grouped = new Map();

  for (const row of results) {
    const service = servicesById.get(row.service_id);
    if (!service) continue;

    if (
      typeFilter && typeFilter.length > 0 &&
      !typeFilter.includes((service.service_type || '').toLowerCase())
    ) {
      continue;
    }

    if (!grouped.has(row.service_id)) {
      grouped.set(row.service_id, {
        url: service.url,
        name: service.name,
        serviceIdentifier: service.service_identifier,
        serviceType: service.service_type,
        indexedAt: service.indexed_at,
        matchingLayers: []
      });
    }

    if (row.kind === 'layer') {
      grouped.get(row.service_id).matchingLayers.push(row.title);
    }
  }

  return [...grouped.values()];
}

export async function getServiceWithLayers(db, id) {
  const service = await db.prepare('SELECT * FROM services WHERE id = ?1').bind(id).first();
  if (!service) return null;

  const { results: layers } = await db.prepare(
    'SELECT * FROM layers WHERE service_id = ?1 ORDER BY layer_id'
  ).bind(id).all();

  return {
    ...service,
    spatialReference: service.spatial_reference ? JSON.parse(service.spatial_reference) : null,
    extent: service.extent ? JSON.parse(service.extent) : null,
    layers: layers.map((l) => ({ ...l, fields: l.fields ? JSON.parse(l.fields) : [] }))
  };
}

export async function getStats(db) {
  const servers = await db.prepare(`SELECT COUNT(*) AS count FROM servers WHERE status = 'done'`).first();
  const services = await db.prepare(`SELECT COUNT(*) AS count FROM services`).first();
  return { totalServers: servers.count, totalServices: services.count };
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -- db.test`
Expected: PASS — all `db.test.js` tests passing.

- [ ] **Step 5: Commit**

```bash
git add src/db.js test/db.test.js
git commit -m "Add D1 data access layer with dedup, upsert, and FTS5 search"
```

---

## Task 5: Crawler orchestration

**Files:**
- Create: `src/crawler.js`
- Test: `test/crawler.test.js`

**Interfaces:**
- Consumes:
  - From `src/arcgis.js`: `fetchArcGISJson`, `isCatalogUrl`, `getServiceIdentifier`, `getServiceTypeFromUrl`, `buildServiceUrl`, `normalizeParentLayerId`, `isAuthRequiredError`
  - From `src/concurrency.js`: `mapWithConcurrency`
  - From `src/db.js`: `updateServerStatus`, `upsertService`, `upsertLayers`
- Produces: `crawlServer(env: {DB}, serverId: number, baseUrl: string) => Promise<void>` — used by Task 8's queue consumer.

- [ ] **Step 1: Write the failing tests**

Create `test/crawler.test.js`:

```js
import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as arcgisModule from '../src/arcgis.js';
import * as dbModule from '../src/db.js';
import { crawlServer } from '../src/crawler.js';

const env = { DB: {} };
const ROOT = 'https://host/rest/services';

// `vi.mock()` does not intercept a module once it's part of the module graph
// reachable from wrangler's `main` entry-point under @cloudflare/vitest-pool-workers
// (src/crawler.js becomes reachable from src/index.js in Task 8). Spying on the live
// module namespace object works instead, since ES module bindings are shared/live
// across every import site regardless of resolution path.
let fetchArcGISJson, updateServerStatus, upsertService, upsertLayers;

beforeEach(() => {
  vi.restoreAllMocks();
  fetchArcGISJson = vi.spyOn(arcgisModule, 'fetchArcGISJson');
  updateServerStatus = vi.spyOn(dbModule, 'updateServerStatus').mockResolvedValue(undefined);
  upsertService = vi.spyOn(dbModule, 'upsertService').mockResolvedValue(1);
  upsertLayers = vi.spyOn(dbModule, 'upsertLayers').mockResolvedValue(undefined);
});

describe('crawlServer — single service URL', () => {
  it('indexes one service and its layers, then marks the server done', async () => {
    fetchArcGISJson.mockImplementation(async (url) => {
      if (url === `${ROOT}/Foo/MapServer`) {
        return { mapName: 'Foo', layers: [{ id: 0, name: 'Layer 0' }], tables: [] };
      }
      if (url === `${ROOT}/Foo/MapServer/0`) {
        return { name: 'Layer 0', geometryType: 'esriGeometryPoint', fields: [] };
      }
      throw new Error(`unexpected url ${url}`);
    });

    await crawlServer(env, 1, `${ROOT}/Foo/MapServer`);

    expect(upsertService).toHaveBeenCalledTimes(1);
    expect(upsertLayers).toHaveBeenCalledTimes(1);
    expect(upsertLayers.mock.calls[0][2][0].name).toBe('Layer 0');

    const finalCall = updateServerStatus.mock.calls.at(-1);
    expect(finalCall[2].status).toBe('done');
    expect(finalCall[2].serviceCount).toBe(1);
  });

  it('marks the server as errored when the single service URL is unreachable', async () => {
    fetchArcGISJson.mockRejectedValue(new Error('network down'));

    await crawlServer(env, 1, `${ROOT}/Foo/MapServer`);

    expect(upsertService).not.toHaveBeenCalled();
    const finalCall = updateServerStatus.mock.calls.at(-1);
    expect(finalCall[2].status).toBe('error');
    expect(finalCall[2].error).toContain('network down');
  });

  it('records auth-required services without attempting to crawl layers', async () => {
    fetchArcGISJson.mockResolvedValue({ error: { code: 499, message: 'Token Required' } });

    await crawlServer(env, 1, `${ROOT}/Foo/MapServer`);

    expect(upsertService).toHaveBeenCalledWith(env.DB, expect.objectContaining({ authRequired: true }));
    expect(upsertLayers).not.toHaveBeenCalled();
    expect(updateServerStatus.mock.calls.at(-1)[2].status).toBe('done');
  });
});

describe('crawlServer — catalog URL', () => {
  it('marks the server errored when the catalog root itself is unreachable', async () => {
    fetchArcGISJson.mockRejectedValue(new Error('dns failure'));

    await crawlServer(env, 1, ROOT);

    const finalCall = updateServerStatus.mock.calls.at(-1);
    expect(finalCall[2].status).toBe('error');
  });

  it('continues past a failed sub-service and records it in crawl_errors', async () => {
    fetchArcGISJson.mockImplementation(async (url) => {
      if (url === ROOT) {
        return { services: [{ name: 'Good', type: 'MapServer' }, { name: 'Bad', type: 'MapServer' }], folders: [] };
      }
      if (url === `${ROOT}/Good/MapServer`) {
        return { mapName: 'Good', layers: [], tables: [] };
      }
      if (url === `${ROOT}/Bad/MapServer`) {
        throw new Error('service unreachable');
      }
      throw new Error(`unexpected url ${url}`);
    });

    await crawlServer(env, 1, ROOT);

    expect(upsertService).toHaveBeenCalledTimes(1);
    const finalCall = updateServerStatus.mock.calls.at(-1);
    expect(finalCall[2].status).toBe('done');
    expect(finalCall[2].serviceCount).toBe(1);
    expect(finalCall[2].crawlErrors).toEqual([
      { url: `${ROOT}/Bad/MapServer`, reason: 'service unreachable' }
    ]);
  });

  it('recurses into folders and aggregates the service count', async () => {
    fetchArcGISJson.mockImplementation(async (url) => {
      if (url === ROOT) {
        return { services: [], folders: ['SubFolder'] };
      }
      if (url === `${ROOT}/SubFolder`) {
        return { services: [{ name: 'SubFolder/Nested', type: 'FeatureServer' }], folders: [] };
      }
      if (url === `${ROOT}/SubFolder/Nested/FeatureServer`) {
        return { mapName: 'Nested', layers: [], tables: [] };
      }
      throw new Error(`unexpected url ${url}`);
    });

    await crawlServer(env, 1, ROOT);

    expect(upsertService).toHaveBeenCalledTimes(1);
    expect(updateServerStatus.mock.calls.at(-1)[2].serviceCount).toBe(1);
  });

  it('logs an unreachable folder without aborting sibling folders', async () => {
    fetchArcGISJson.mockImplementation(async (url) => {
      if (url === ROOT) {
        return { services: [], folders: ['Broken', 'Ok'] };
      }
      if (url === `${ROOT}/Broken`) {
        throw new Error('folder unreachable');
      }
      if (url === `${ROOT}/Ok`) {
        return { services: [{ name: 'FromOk', type: 'MapServer' }], folders: [] };
      }
      if (url === `${ROOT}/FromOk/MapServer`) {
        return { mapName: 'FromOk', layers: [], tables: [] };
      }
      throw new Error(`unexpected url ${url}`);
    });

    await crawlServer(env, 1, ROOT);

    const finalCall = updateServerStatus.mock.calls.at(-1);
    expect(finalCall[2].status).toBe('done');
    expect(finalCall[2].crawlErrors).toEqual([{ url: `${ROOT}/Broken`, reason: 'folder unreachable' }]);
  });
});

describe('crawlServer — layer-level failures', () => {
  it('keeps a layer with fallback data when its detail fetch fails, and records the failure', async () => {
    fetchArcGISJson.mockImplementation(async (url) => {
      if (url === `${ROOT}/Foo/MapServer`) {
        return { mapName: 'Foo', layers: [{ id: 0, name: 'Layer 0' }], tables: [] };
      }
      if (url === `${ROOT}/Foo/MapServer/0`) {
        throw new Error('layer detail unreachable');
      }
      throw new Error(`unexpected url ${url}`);
    });

    await crawlServer(env, 1, `${ROOT}/Foo/MapServer`);

    expect(upsertLayers).toHaveBeenCalledTimes(1);
    expect(upsertLayers.mock.calls[0][2][0]).toMatchObject({ layerId: 0, name: 'Layer 0' });

    const finalCall = updateServerStatus.mock.calls.at(-1);
    expect(finalCall[2].crawlErrors).toEqual([
      { url: `${ROOT}/Foo/MapServer/0`, reason: 'layer detail unreachable' }
    ]);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -- crawler`
Expected: FAIL — `Cannot find module '../src/crawler.js'`

- [ ] **Step 3: Implement `src/crawler.js`**

```js
import {
  fetchArcGISJson, isCatalogUrl, getServiceIdentifier, getServiceTypeFromUrl,
  buildServiceUrl, normalizeParentLayerId, isAuthRequiredError
} from './arcgis.js';
import { mapWithConcurrency } from './concurrency.js';
import { updateServerStatus, upsertService, upsertLayers } from './db.js';

const LAYER_CONCURRENCY = 12;
const SERVICE_CONCURRENCY = 6;

export async function crawlServer(env, serverId, baseUrl) {
  await updateServerStatus(env.DB, serverId, { status: 'crawling' });

  const crawlErrors = [];
  let serviceCount = 0;

  try {
    if (isCatalogUrl(baseUrl)) {
      const catalogJson = await fetchArcGISJson(baseUrl);
      serviceCount = await crawlCatalogContents(env, serverId, catalogJson, baseUrl, baseUrl, crawlErrors);
    } else {
      await crawlService(env, serverId, baseUrl, crawlErrors, true);
      serviceCount = 1;
    }

    await updateServerStatus(env.DB, serverId, {
      status: 'done',
      crawlErrors,
      lastCrawledAt: new Date().toISOString(),
      serviceCount
    });
  } catch (err) {
    await updateServerStatus(env.DB, serverId, {
      status: 'error',
      error: err.message || String(err),
      crawlErrors,
      lastCrawledAt: new Date().toISOString(),
      serviceCount
    });
  }
}

async function crawlCatalogContents(env, serverId, catalogJson, catalogUrl, rootUrl, crawlErrors) {
  let count = 0;

  const services = catalogJson.services || [];
  await mapWithConcurrency(services, SERVICE_CONCURRENCY, async (service) => {
    const serviceUrl = buildServiceUrl(rootUrl, service.name, service.type);
    const ok = await crawlService(env, serverId, serviceUrl, crawlErrors, false);
    if (ok) count++;
  });

  const folders = catalogJson.folders || [];
  for (const folder of folders) {
    const folderUrl = catalogUrl.replace(/\/$/, '') + '/' + folder;
    try {
      const folderJson = await fetchArcGISJson(folderUrl);
      count += await crawlCatalogContents(env, serverId, folderJson, folderUrl, rootUrl, crawlErrors);
    } catch (err) {
      crawlErrors.push({ url: folderUrl, reason: err.message });
    }
  }

  return count;
}

async function crawlService(env, serverId, serviceUrl, crawlErrors, isRoot) {
  let serviceJson;
  try {
    serviceJson = await fetchArcGISJson(serviceUrl);
  } catch (err) {
    if (isRoot) throw err;
    crawlErrors.push({ url: serviceUrl, reason: err.message });
    return false;
  }

  const authRequired = isAuthRequiredError(serviceJson);

  const serviceId = await upsertService(env.DB, {
    serverId,
    url: serviceUrl,
    name: serviceJson.mapName || serviceJson.serviceName || 'Unnamed Service',
    mapname: serviceJson.mapName || null,
    serviceIdentifier: getServiceIdentifier(serviceUrl),
    serviceType: getServiceTypeFromUrl(serviceUrl),
    description: serviceJson.description || '',
    serviceDescription: serviceJson.serviceDescription || '',
    docTitle: serviceJson.documentInfo?.Title || null,
    docSubject: serviceJson.documentInfo?.Subject || null,
    docCategory: serviceJson.documentInfo?.Category || null,
    docKeywords: serviceJson.documentInfo?.Keywords || null,
    currentVersion: serviceJson.currentVersion != null ? String(serviceJson.currentVersion) : null,
    capabilities: serviceJson.capabilities || null,
    spatialReference: serviceJson.spatialReference || null,
    extent: serviceJson.fullExtent || serviceJson.initialExtent || null,
    authRequired,
    indexedAt: new Date().toISOString()
  });

  if (authRequired) {
    return true;
  }

  const layerDefs = [
    ...(serviceJson.layers || []).map((l) => ({ ...l, isTable: false })),
    ...(serviceJson.tables || []).map((l) => ({ ...l, isTable: true }))
  ];

  const layers = await mapWithConcurrency(layerDefs, LAYER_CONCURRENCY, (layerDef) =>
    fetchLayerDetail(serviceUrl, layerDef, crawlErrors)
  );

  await upsertLayers(env.DB, serviceId, layers);
  return true;
}

async function fetchLayerDetail(serviceUrl, layerDef, crawlErrors) {
  const layerUrl = serviceUrl.replace(/\/$/, '') + '/' + layerDef.id;
  let detail = {};

  try {
    detail = await fetchArcGISJson(layerUrl);
  } catch (err) {
    crawlErrors.push({ url: layerUrl, reason: err.message });
  }

  return {
    layerId: layerDef.id,
    name: layerDef.name || detail.name || (layerDef.isTable ? `Table ${layerDef.id}` : `Layer ${layerDef.id}`),
    layerType: detail.type || (layerDef.isTable ? 'Table' : 'Feature Layer'),
    geometryType: detail.geometryType || null,
    description: detail.description || '',
    displayField: detail.displayField || null,
    minScale: layerDef.minScale ?? detail.minScale ?? null,
    maxScale: layerDef.maxScale ?? detail.maxScale ?? null,
    parentLayerId: normalizeParentLayerId(detail),
    fields: (detail.fields || []).map((f) => ({ name: f.name, type: f.type, alias: f.alias, length: f.length }))
  };
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -- crawler`
Expected: PASS — all `crawler.test.js` tests passing.

- [ ] **Step 5: Commit**

```bash
git add src/crawler.js test/crawler.test.js
git commit -m "Add parallelized crawler with per-item error isolation and auth-required handling"
```

---

## Task 6: API routes — server submission and management

**Files:**
- Create: `src/routes/servers.js`
- Test: `test/routes/servers.test.js`

**Interfaces:**
- Consumes: `submitServer`, `listServers`, `getServer`, `retryServer` from `src/db.js`; a Hono `env` with `DB` (D1) and `ARCGIS_QUEUE` (Queue producer) bindings.
- Produces: default-exported Hono router with routes `POST /servers`, `GET /servers`, `POST /servers/:id/retry` — mounted at `/api` by Task 8's `src/index.js`.

- [ ] **Step 1: Write the failing tests**

Create `test/routes/servers.test.js`:

```js
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import serversRouter from '../../src/routes/servers.js';

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM search_fts'),
    env.DB.prepare('DELETE FROM layers'),
    env.DB.prepare('DELETE FROM services'),
    env.DB.prepare('DELETE FROM servers')
  ]);
  vi.spyOn(env.ARCGIS_QUEUE, 'send').mockResolvedValue(undefined);
});

describe('POST /servers', () => {
  it('queues a new valid URL and enqueues a crawl job', async () => {
    const res = await serversRouter.request('/servers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ urls: ['https://host/rest/services/Foo/MapServer'] })
    }, env);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.results).toEqual([{ url: 'https://host/rest/services/Foo/MapServer', status: 'queued' }]);
    expect(env.ARCGIS_QUEUE.send).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: 'https://host/rest/services/Foo/MapServer' })
    );
  });

  it('reports a duplicate without re-enqueuing', async () => {
    const url = 'https://host/rest/services/Foo/MapServer';
    await serversRouter.request('/servers', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ urls: [url] })
    }, env);
    env.ARCGIS_QUEUE.send.mockClear();

    const res = await serversRouter.request('/servers', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ urls: [url] })
    }, env);

    const body = await res.json();
    expect(body.results).toEqual([{ url, status: 'duplicate' }]);
    expect(env.ARCGIS_QUEUE.send).not.toHaveBeenCalled();
  });

  it('rejects a non-ArcGIS URL as invalid without touching the queue', async () => {
    const res = await serversRouter.request('/servers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ urls: ['https://example.com/not-arcgis'] })
    }, env);

    const body = await res.json();
    expect(body.results).toEqual([{ url: 'https://example.com/not-arcgis', status: 'invalid' }]);
    expect(env.ARCGIS_QUEUE.send).not.toHaveBeenCalled();
  });

  it('returns 400 when no urls are provided', async () => {
    const res = await serversRouter.request('/servers', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ urls: [] })
    }, env);
    expect(res.status).toBe(400);
  });
});

describe('GET /servers', () => {
  it('lists submitted servers', async () => {
    await serversRouter.request('/servers', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ urls: ['https://host/rest/services/Foo/MapServer'] })
    }, env);

    const res = await serversRouter.request('/servers', {}, env);
    const body = await res.json();
    expect(body).toHaveLength(1);
    expect(body[0].base_url).toBe('https://host/rest/services/Foo/MapServer');
  });
});

describe('POST /servers/:id/retry', () => {
  it('returns 404 for an unknown server id', async () => {
    const res = await serversRouter.request('/servers/999999/retry', { method: 'POST' }, env);
    expect(res.status).toBe(404);
  });

  it('resets an errored server to queued and re-enqueues it', async () => {
    const submitRes = await serversRouter.request('/servers', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ urls: ['https://host/rest/services/Foo/MapServer'] })
    }, env);
    const { results } = await submitRes.json();
    const listRes = await serversRouter.request('/servers', {}, env);
    const [server] = await listRes.json();

    env.ARCGIS_QUEUE.send.mockClear();
    const res = await serversRouter.request(`/servers/${server.id}/retry`, { method: 'POST' }, env);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('queued');
    expect(env.ARCGIS_QUEUE.send).toHaveBeenCalledWith(
      expect.objectContaining({ serverId: server.id, baseUrl: 'https://host/rest/services/Foo/MapServer' })
    );
    expect(results).toBeDefined();
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -- routes/servers`
Expected: FAIL — `Cannot find module '../../src/routes/servers.js'`

- [ ] **Step 3: Implement `src/routes/servers.js`**

```js
import { Hono } from 'hono';
import { submitServer, listServers, retryServer, getServer } from '../db.js';

const router = new Hono();

function isValidArcGISUrl(url) {
  return typeof url === 'string' && url.startsWith('http') && url.includes('/rest/services');
}

router.post('/servers', async (c) => {
  const body = await c.req.json().catch(() => null);
  const urls = Array.isArray(body?.urls) ? body.urls : [];

  if (urls.length === 0) {
    return c.json({ error: 'No URLs provided' }, 400);
  }

  const submittedAt = new Date().toISOString();
  const results = [];

  for (const rawUrl of urls) {
    const url = String(rawUrl).trim();

    if (!isValidArcGISUrl(url)) {
      results.push({ url, status: 'invalid' });
      continue;
    }

    const { id, status } = await submitServer(c.env.DB, url, submittedAt);
    if (status === 'queued') {
      await c.env.ARCGIS_QUEUE.send({ serverId: id, baseUrl: url });
    }
    results.push({ url, status });
  }

  return c.json({ results });
});

router.get('/servers', async (c) => {
  const servers = await listServers(c.env.DB);
  return c.json(servers);
});

router.post('/servers/:id/retry', async (c) => {
  const id = Number(c.req.param('id'));
  const server = await getServer(c.env.DB, id);

  if (!server) {
    return c.json({ error: 'Server not found' }, 404);
  }

  const updated = await retryServer(c.env.DB, id);
  await c.env.ARCGIS_QUEUE.send({ serverId: id, baseUrl: server.base_url });
  return c.json(updated);
});

export default router;
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -- routes/servers`
Expected: PASS — all `routes/servers.test.js` tests passing.

- [ ] **Step 5: Commit**

```bash
git add src/routes/servers.js test/routes/servers.test.js
git commit -m "Add server submission, listing, and retry API routes"
```

---

## Task 7: API routes — search, service detail, stats

**Files:**
- Create: `src/routes/search.js`
- Test: `test/routes/search.test.js`

**Interfaces:**
- Consumes: `search`, `getServiceWithLayers`, `getStats`, `upsertService`, `upsertLayers`, `submitServer` from `src/db.js` (the last three used only to seed test data).
- Produces: default-exported Hono router with routes `GET /search`, `GET /services/:id`, `GET /stats` — mounted at `/api` by Task 8's `src/index.js`.

- [ ] **Step 1: Write the failing tests**

Create `test/routes/search.test.js`:

```js
import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:workers';
import searchRouter from '../../src/routes/search.js';
import { submitServer, upsertService, upsertLayers } from '../../src/db.js';

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM search_fts'),
    env.DB.prepare('DELETE FROM layers'),
    env.DB.prepare('DELETE FROM services'),
    env.DB.prepare('DELETE FROM servers')
  ]);
});

async function seedService() {
  const { id: serverId } = await submitServer(env.DB, 'https://host/rest/services', '2026-01-01T00:00:00Z');
  const serviceId = await upsertService(env.DB, {
    serverId, url: 'https://host/rest/services/Parcel/MapServer', name: 'Parcel',
    mapname: 'Parcel', serviceIdentifier: 'Parcel', serviceType: 'MapServer',
    description: '', serviceDescription: '', docTitle: null, docSubject: null,
    docCategory: null, docKeywords: null, currentVersion: '12', capabilities: '',
    spatialReference: null, extent: null, authRequired: false, indexedAt: '2026-01-01T02:00:00Z'
  });
  await upsertLayers(env.DB, serviceId, [{
    layerId: 0, name: 'Parcel Boundaries', layerType: 'Feature Layer', geometryType: 'esriGeometryPolygon',
    description: '', displayField: null, minScale: 0, maxScale: 0, parentLayerId: null, fields: []
  }]);
  return serviceId;
}

describe('GET /search', () => {
  it('returns [] when no query is given', async () => {
    const res = await searchRouter.request('/search', {}, env);
    expect(await res.json()).toEqual([]);
  });

  it('finds a service by a matching layer name', async () => {
    await seedService();
    const res = await searchRouter.request('/search?q=Parcel', {}, env);
    const body = await res.json();
    expect(body).toHaveLength(1);
    expect(body[0].matchingLayers).toContain('Parcel Boundaries');
  });

  it('applies the type filter', async () => {
    await seedService();
    const res = await searchRouter.request('/search?q=Parcel&type=featureserver', {}, env);
    expect(await res.json()).toEqual([]);
  });
});

describe('GET /services/:id', () => {
  it('returns 404 for an unknown id', async () => {
    const res = await searchRouter.request('/services/999999', {}, env);
    expect(res.status).toBe(404);
  });

  it('returns the service with its layers', async () => {
    const serviceId = await seedService();
    const res = await searchRouter.request(`/services/${serviceId}`, {}, env);
    const body = await res.json();
    expect(body.layers).toHaveLength(1);
    expect(body.layers[0].name).toBe('Parcel Boundaries');
  });
});

describe('GET /stats', () => {
  it('returns service and server counts', async () => {
    await seedService();
    const res = await searchRouter.request('/stats', {}, env);
    const body = await res.json();
    expect(body.totalServices).toBe(1);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -- routes/search`
Expected: FAIL — `Cannot find module '../../src/routes/search.js'`

- [ ] **Step 3: Implement `src/routes/search.js`**

```js
import { Hono } from 'hono';
import { search, getServiceWithLayers, getStats } from '../db.js';

const router = new Hono();

router.get('/search', async (c) => {
  const query = c.req.query('q');
  const typeParam = c.req.query('type');
  const typeFilter = typeParam ? typeParam.split(',').map((t) => t.trim().toLowerCase()) : null;

  if (!query) {
    return c.json([]);
  }

  const results = await search(c.env.DB, query, typeFilter);
  return c.json(results);
});

router.get('/services/:id', async (c) => {
  const id = Number(c.req.param('id'));
  const service = await getServiceWithLayers(c.env.DB, id);

  if (!service) {
    return c.json({ error: 'Service not found' }, 404);
  }

  return c.json(service);
});

router.get('/stats', async (c) => {
  const stats = await getStats(c.env.DB);
  return c.json(stats);
});

export default router;
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -- routes/search`
Expected: PASS — all `routes/search.test.js` tests passing.

- [ ] **Step 5: Commit**

```bash
git add src/routes/search.js test/routes/search.test.js
git commit -m "Add search, service-detail, and stats API routes"
```

---

## Task 8: Wire it together — main entry point and queue consumer

**Files:**
- Create: `src/index.js` (replaces the old KV-based implementation entirely)
- Test: `test/queue.test.js`

**Interfaces:**
- Consumes: `serversRouter` (Task 6, default export), `searchRouter` (Task 7, default export), `crawlServer` (Task 5).
- Produces: the Worker's default export `{ fetch, queue }`, the deployable entry point.

- [ ] **Step 1: Write the failing test for the queue consumer**

Create `test/queue.test.js`:

```js
import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as crawlerModule from '../src/crawler.js';
import worker from '../src/index.js';

beforeEach(() => {
  vi.restoreAllMocks();
});

function makeMessage(body) {
  return { body, ack: vi.fn(), retry: vi.fn() };
}

describe('queue consumer', () => {
  it('crawls the server for each message and acks on success', async () => {
    const crawlServer = vi.spyOn(crawlerModule, 'crawlServer').mockResolvedValue(undefined);
    const message = makeMessage({ serverId: 1, baseUrl: 'https://host/rest/services/Foo/MapServer' });

    await worker.queue({ messages: [message] }, { DB: {} });

    expect(crawlServer).toHaveBeenCalledWith({ DB: {} }, 1, 'https://host/rest/services/Foo/MapServer');
    expect(message.ack).toHaveBeenCalled();
    expect(message.retry).not.toHaveBeenCalled();
  });

  it('retries the message if crawlServer throws unexpectedly', async () => {
    vi.spyOn(crawlerModule, 'crawlServer').mockRejectedValue(new Error('D1 unavailable'));
    const message = makeMessage({ serverId: 1, baseUrl: 'https://host/rest/services/Foo/MapServer' });

    await worker.queue({ messages: [message] }, { DB: {} });

    expect(message.retry).toHaveBeenCalled();
    expect(message.ack).not.toHaveBeenCalled();
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -- queue.test`
Expected: FAIL — `src/index.js` still exports the old KV-based `fetch`/`queue` handlers, so `crawlServer` is never called (or the module fails to load against the new bindings).

- [ ] **Step 3: Replace `src/index.js`**

```js
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import serversRouter from './routes/servers.js';
import searchRouter from './routes/search.js';
import { crawlServer } from './crawler.js';

const app = new Hono();

app.use('/api/*', cors());
app.route('/api', serversRouter);
app.route('/api', searchRouter);

export default {
  fetch: app.fetch,

  async queue(batch, env) {
    for (const message of batch.messages) {
      try {
        const { serverId, baseUrl } = message.body;
        await crawlServer(env, serverId, baseUrl);
        message.ack();
      } catch (err) {
        console.error('Queue message failed:', err);
        message.retry();
      }
    }
  }
};
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `npm test -- queue.test`
Expected: PASS — both `queue.test.js` tests passing.

- [ ] **Step 5: Run the full test suite**

Run: `npm test`
Expected: PASS — every test file (smoke, concurrency, arcgis, db, crawler, routes/servers, routes/search, queue) passing.

- [ ] **Step 6: Commit**

```bash
git add src/index.js test/queue.test.js
git commit -m "Wire routes and crawler into the Worker entry point and queue consumer"
```

---

## Task 9: Frontend rebuild

**Files:**
- Create: `public/index.html` (replaces the old file)
- Create: `public/styles.css` (replaces the old file)
- Create: `public/js/api.js`
- Create: `public/js/search.js`
- Create: `public/js/manage.js`
- Create: `public/js/main.js`
- Delete: `public/add-more.html`
- Delete: `public/app.js`

**Interfaces:**
- Consumes: `GET /api/stats`, `GET /api/search`, `POST /api/servers`, `GET /api/servers`, `POST /api/servers/:id/retry` (Tasks 6–8).
- Produces: nothing consumed by later tasks — this is the UI leaf.

- [ ] **Step 1: Delete the old two-page frontend files**

```bash
git rm public/add-more.html public/app.js
```

- [ ] **Step 2: Create `public/index.html`**

```html
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>ArcGIS Service Index</title>
  <link rel="stylesheet" href="/styles.css">
</head>
<body>
  <header class="app-header">
    <h1>ArcGIS Service Index</h1>
    <nav class="tabs">
      <button class="tab-button active" data-view="search">Search</button>
      <button class="tab-button" data-view="manage">Manage</button>
    </nav>
    <div class="stats" id="stats">
      <span id="statServers">—</span> servers · <span id="statServices">—</span> services indexed
    </div>
  </header>

  <main>
    <section id="view-search" class="view active">
      <div class="search-bar">
        <input type="search" id="searchQuery" placeholder="Search services and layers…" autocomplete="off">
        <div class="type-filters" id="typeFilters">
          <label><input type="checkbox" value="mapserver" checked> MapServer</label>
          <label><input type="checkbox" value="featureserver" checked> FeatureServer</label>
          <label><input type="checkbox" value="imageserver" checked> ImageServer</label>
          <label><input type="checkbox" value="geocodeserver" checked> GeocodeServer</label>
          <label><input type="checkbox" value="networkserver" checked> NetworkServer</label>
          <label><input type="checkbox" value="globeserver" checked> GlobeServer</label>
          <label><input type="checkbox" value="gpserver" checked> GPServer</label>
        </div>
      </div>
      <div id="searchResults" class="results"></div>
    </section>

    <section id="view-manage" class="view">
      <form id="submitForm" class="submit-form">
        <label for="serviceUrls">ArcGIS REST service or catalog URLs (one per line)</label>
        <textarea id="serviceUrls" rows="4" placeholder="https://gis.example.gov/server/rest/services"></textarea>
        <button type="submit">Submit for indexing</button>
      </form>
      <div id="submitStatus" class="submit-status"></div>
      <table class="servers-table">
        <thead>
          <tr><th>Server</th><th>Status</th><th>Services</th><th>Last crawled</th><th></th></tr>
        </thead>
        <tbody id="serversTableBody"></tbody>
      </table>
    </section>
  </main>

  <script type="module" src="/js/main.js"></script>
</body>
</html>
```

- [ ] **Step 3: Create `public/styles.css`**

```css
:root {
  color-scheme: light dark;
  --bg: #ffffff;
  --surface: #f5f6f8;
  --border: #e0e2e6;
  --text: #1a1c1f;
  --text-muted: #6b7280;
  --accent: #2563eb;
  --accent-contrast: #ffffff;
  --success: #16a34a;
  --error: #dc2626;
  --warn: #d97706;
  --radius: 8px;
  --font: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  --mono: ui-monospace, SFMono-Regular, Menlo, monospace;
}

@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0f1115;
    --surface: #181b21;
    --border: #2a2e37;
    --text: #e7e9ec;
    --text-muted: #9aa1ac;
    --accent: #5b8def;
  }
}

* { box-sizing: border-box; }

body {
  margin: 0;
  font-family: var(--font);
  background: var(--bg);
  color: var(--text);
  line-height: 1.5;
}

.app-header {
  display: flex;
  align-items: center;
  gap: 1.5rem;
  padding: 1rem 1.5rem;
  border-bottom: 1px solid var(--border);
  flex-wrap: wrap;
}

.app-header h1 { font-size: 1.1rem; margin: 0; white-space: nowrap; }

.tabs { display: flex; gap: 0.5rem; }

.tab-button {
  background: none;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 0.4rem 0.9rem;
  color: var(--text-muted);
  cursor: pointer;
  font: inherit;
}

.tab-button.active { background: var(--accent); border-color: var(--accent); color: var(--accent-contrast); }

.stats { margin-left: auto; color: var(--text-muted); font-size: 0.85rem; }

main { padding: 1.5rem; max-width: 960px; margin: 0 auto; }

.view { display: none; }
.view.active { display: block; }

.search-bar input[type="search"] {
  width: 100%;
  font: inherit;
  font-size: 1rem;
  padding: 0.7rem 0.9rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--surface);
  color: var(--text);
}

.type-filters {
  display: flex;
  flex-wrap: wrap;
  gap: 0.75rem;
  margin: 0.75rem 0 1.5rem;
  font-size: 0.85rem;
  color: var(--text-muted);
}

.type-filters label { display: flex; align-items: center; gap: 0.3rem; }

.results { display: flex; flex-direction: column; gap: 0.75rem; }

.result-card { border: 1px solid var(--border); border-radius: var(--radius); padding: 0.9rem 1.1rem; background: var(--surface); }
.result-card .result-title { font-weight: 600; }
.result-card .result-url { font-family: var(--mono); font-size: 0.8rem; color: var(--text-muted); word-break: break-all; }
.result-card .result-meta { display: flex; gap: 1rem; font-size: 0.8rem; color: var(--text-muted); margin-top: 0.3rem; }
.result-card .matching-layers { margin-top: 0.5rem; font-size: 0.85rem; }

.empty-state, .loading-state { color: var(--text-muted); padding: 2rem 0; text-align: center; }

.submit-form { display: flex; flex-direction: column; gap: 0.5rem; margin-bottom: 1rem; }

.submit-form textarea {
  font-family: var(--mono);
  font-size: 0.85rem;
  padding: 0.7rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--surface);
  color: var(--text);
  resize: vertical;
}

.submit-form button {
  align-self: flex-start;
  background: var(--accent);
  color: var(--accent-contrast);
  border: none;
  border-radius: var(--radius);
  padding: 0.5rem 1.1rem;
  font: inherit;
  cursor: pointer;
}

.submit-status { margin-bottom: 1rem; font-size: 0.85rem; }
.submit-status .url-result.invalid { color: var(--error); }
.submit-status .url-result.duplicate { color: var(--warn); }
.submit-status .url-result.queued { color: var(--success); }

.servers-table { width: 100%; border-collapse: collapse; font-size: 0.85rem; }
.servers-table th, .servers-table td { text-align: left; padding: 0.5rem 0.6rem; border-bottom: 1px solid var(--border); }

.status-badge { display: inline-block; padding: 0.1rem 0.5rem; border-radius: 999px; font-size: 0.75rem; }
.status-badge.queued { background: var(--surface); color: var(--text-muted); }
.status-badge.crawling { background: #fef3c7; color: #92400e; }
.status-badge.done { background: #dcfce7; color: #166534; }
.status-badge.error { background: #fee2e2; color: #991b1b; }

.retry-button {
  background: none;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 0.2rem 0.6rem;
  cursor: pointer;
  font-size: 0.8rem;
  color: var(--text);
}
```

- [ ] **Step 4: Create `public/js/api.js`**

```js
async function request(path, options) {
  const response = await fetch(path, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || `Request failed: ${response.status}`);
  }
  return data;
}

export function getStats() {
  return request('/api/stats');
}

export function searchServices(query, types) {
  const params = new URLSearchParams({ q: query });
  if (types.length > 0) params.set('type', types.join(','));
  return request(`/api/search?${params.toString()}`);
}

export function submitServers(urls) {
  return request('/api/servers', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ urls })
  });
}

export function listServers() {
  return request('/api/servers');
}

export function retryServer(id) {
  return request(`/api/servers/${id}/retry`, { method: 'POST' });
}
```

- [ ] **Step 5: Create `public/js/search.js`**

```js
import { searchServices } from './api.js';

const emojiMap = {
  MapServer: '🗺️', FeatureServer: '📝', ImageServer: '🖼️',
  GeocodeServer: '📍', NetworkServer: '🛣️', GlobeServer: '🌐', GPServer: '⚙️'
};

let debounceTimer = null;

export function initSearchView() {
  const input = document.getElementById('searchQuery');
  const filters = document.getElementById('typeFilters');

  input.addEventListener('input', () => {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(runSearch, 250);
  });
  filters.addEventListener('change', runSearch);
}

function getSelectedTypes() {
  return Array.from(document.querySelectorAll('#typeFilters input:checked')).map((cb) => cb.value);
}

async function runSearch() {
  const query = document.getElementById('searchQuery').value.trim();
  const resultsEl = document.getElementById('searchResults');

  if (!query) {
    resultsEl.innerHTML = '';
    return;
  }

  resultsEl.innerHTML = '<div class="loading-state">Searching…</div>';

  try {
    const results = await searchServices(query, getSelectedTypes());
    renderResults(resultsEl, results);
  } catch (err) {
    resultsEl.innerHTML = `<div class="empty-state">Search failed: ${escapeHtml(err.message)}</div>`;
  }
}

function renderResults(container, results) {
  if (results.length === 0) {
    container.innerHTML = '<div class="empty-state">No results found.</div>';
    return;
  }

  container.innerHTML = results.map((service) => {
    const emoji = emojiMap[service.serviceType] || '📄';
    const layers = service.matchingLayers.length > 0
      ? `<div class="matching-layers"><strong>Matching layers:</strong> ${service.matchingLayers.map(escapeHtml).join(', ')}</div>`
      : '';
    return `
      <div class="result-card">
        <div class="result-title">${emoji} ${escapeHtml(service.serviceIdentifier || service.name || service.url)}</div>
        <div class="result-url"><a href="${escapeHtml(service.url)}" target="_blank" rel="noopener">${escapeHtml(service.url)}</a></div>
        <div class="result-meta">
          <span>${escapeHtml(service.serviceType || 'Unknown')}</span>
          <span>Indexed ${service.indexedAt ? new Date(service.indexedAt).toLocaleDateString() : '—'}</span>
        </div>
        ${layers}
      </div>
    `;
  }).join('');
}

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
```

- [ ] **Step 6: Create `public/js/manage.js`**

```js
import { submitServers, listServers, retryServer } from './api.js';

const SERVERS_POLL_INTERVAL_MS = 5000;

export function initManageView() {
  document.getElementById('submitForm').addEventListener('submit', onSubmit);
  loadServers();
  setInterval(loadServers, SERVERS_POLL_INTERVAL_MS);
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
    loadServers();
  } catch (err) {
    statusEl.innerHTML = `<div class="url-result invalid">Submission failed: ${escapeHtml(err.message)}</div>`;
  }
}

async function loadServers() {
  const tbody = document.getElementById('serversTableBody');
  try {
    const servers = await listServers();
    if (servers.length === 0) {
      tbody.innerHTML = '<tr><td colspan="5">No servers submitted yet.</td></tr>';
      return;
    }
    tbody.innerHTML = servers.map(rowHtml).join('');
    tbody.querySelectorAll('.retry-button').forEach((btn) => {
      btn.addEventListener('click', () => onRetry(btn.dataset.id));
    });
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="5">Failed to load: ${escapeHtml(err.message)}</td></tr>`;
  }
}

function rowHtml(server) {
  const errorCount = server.crawl_errors ? server.crawl_errors.length : 0;
  const retryBtn = server.status === 'error'
    ? `<button class="retry-button" data-id="${server.id}">Retry</button>`
    : '';
  return `
    <tr>
      <td><a href="${escapeHtml(server.base_url)}" target="_blank" rel="noopener">${escapeHtml(server.base_url)}</a></td>
      <td><span class="status-badge ${server.status}">${server.status}</span>${errorCount ? ` (${errorCount} errors)` : ''}</td>
      <td>${server.service_count ?? 0}</td>
      <td>${server.last_crawled_at ? new Date(server.last_crawled_at).toLocaleString() : '—'}</td>
      <td>${retryBtn}</td>
    </tr>
  `;
}

async function onRetry(id) {
  await retryServer(id);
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
```

- [ ] **Step 7: Create `public/js/main.js`**

```js
import { getStats } from './api.js';
import { initSearchView } from './search.js';
import { initManageView } from './manage.js';

document.addEventListener('DOMContentLoaded', () => {
  initTabs();
  initSearchView();
  initManageView();
  loadStats();
});

function initTabs() {
  const buttons = document.querySelectorAll('.tab-button');
  buttons.forEach((btn) => {
    btn.addEventListener('click', () => {
      buttons.forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
      document.getElementById(`view-${btn.dataset.view}`).classList.add('active');
    });
  });
}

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

- [ ] **Step 8: Manually verify in the browser**

Run: `npm run dev`

In a browser at the printed local URL:
1. Confirm the page loads with a "Search" tab active and a "Manage" tab.
2. Click "Manage", paste `https://sawyergis2.sawyercountygov.org/server/rest/services` into the textarea, submit. Confirm a "queued" result line appears and the table below shows the server with a status badge.
3. Wait for the local queue consumer to process it (or run `npx wrangler dev` with queues enabled locally), then refresh — confirm status becomes `done` and the service count is non-zero.
4. Click "Search", type `waterbodies`. Confirm results appear with matching layers listed, live as you type (no button needed).
5. Toggle a service-type checkbox off and confirm results update accordingly.

- [ ] **Step 9: Commit**

```bash
git add public/index.html public/styles.css public/js
git commit -m "Rebuild frontend as a single-page app with live search and a Manage view"
```

---

## Task 10: Final integration pass

**Files:**
- Modify: `README.md`
- Create: `scripts/reset-db.sql`

**Interfaces:**
- Consumes: the fully wired system from Tasks 1–9.
- Produces: nothing — this is the final verification task.

- [ ] **Step 1: Write the documented reset script (replacement for the old clear-KV endpoint)**

Create `scripts/reset-db.sql`:

```sql
DELETE FROM search_fts;
DELETE FROM layers;
DELETE FROM services;
DELETE FROM servers;
```

Usage (documented in README in Step 3): `npx wrangler d1 execute arcgis-index --remote --file=scripts/reset-db.sql`

- [ ] **Step 2: Run the full automated test suite one more time**

Run: `npm test`
Expected: PASS — every test file passing, zero failures.

- [ ] **Step 3: Update `README.md`**

Replace the file's contents with:

```markdown
# ArcGIS Service Indexer

A Cloudflare Workers application built with Hono that indexes ArcGIS REST services (and whole catalogs of them) into a D1 database with full-text search, and provides a single-page search + management UI.

## Features

- Submit ArcGIS REST service or catalog URLs for background indexing
- Background crawling via Cloudflare Queues, parallelized across services, layers, and servers
- Full-text, ranked search over service and layer metadata (D1 + FTS5, trigram tokenizer)
- Handles secured (token-required) services gracefully — they're indexed as `auth_required`, not treated as errors
- Single-page UI: live search-as-you-type, and a Manage view for bulk submission and status/retry

## Setup

1. Install dependencies:
   ```bash
   npm install
   ```

2. Create the D1 database and apply the schema:
   ```bash
   npx wrangler d1 create arcgis-index
   # copy the database_id into wrangler.toml's [[d1_databases]] block
   npm run migrate:local
   npm run migrate:remote
   ```

3. Create the Cloudflare Queue resources (`arcgis-processing-queue`, `arcgis-dlq`) referenced in `wrangler.toml` if they don't already exist.

## Development

```bash
npm run dev
```

## Testing

```bash
npm test
```

## Deployment

```bash
npm run deploy
```

## Resetting all indexed data

There is no HTTP endpoint for this (an unauthenticated destructive endpoint is a footgun). Run:

```bash
npx wrangler d1 execute arcgis-index --remote --file=scripts/reset-db.sql
```

## API Endpoints

- `POST /api/servers` — submit `{ "urls": [...] }` for indexing
- `GET /api/servers` — list all submitted servers with status
- `POST /api/servers/:id/retry` — re-enqueue a failed server
- `GET /api/search?q=&type=` — search indexed services/layers
- `GET /api/services/:id` — get detailed service information
- `GET /api/stats` — total indexed servers/services

## Architecture

- **Main Worker** (`src/index.js`): Hono app assembly and the queue consumer entry point
- **`src/routes/servers.js`, `src/routes/search.js`**: API routes
- **`src/crawler.js`**: crawl orchestration (catalogs, services, layers), parallelized
- **`src/arcgis.js`**: ArcGIS REST URL parsing and fetch helpers
- **`src/db.js`**: D1 data access layer (schema in `migrations/`)
- **`src/concurrency.js`**: bounded-parallelism helper used by the crawler
- **D1**: relational storage plus an FTS5 (trigram) search index
- **Cloudflare Queue**: async, parallelized processing of submitted URLs
```

- [ ] **Step 4: Manual end-to-end smoke test against a real mixed catalog**

Run: `npm run dev`

1. Submit `https://sawyergis2.sawyercountygov.org/server/rest/services` via the Manage view.
2. Confirm the server eventually reaches `done` status with `service_count` reflecting the public services (`WaterbodiesCollection`, image servers, etc.).
3. Confirm the errors/badge count reflects the two token-required services (`Parcel`, `Political_Boundaries`) as `auth_required` rather than generic errors — check via `GET /api/services/:id` for one of those services and confirm `auth_required` is `1`.
4. Search for `waterbodies` and confirm a result appears with matching layers.

- [ ] **Step 5: Commit**

```bash
git add README.md scripts/reset-db.sql
git commit -m "Update README for the D1-based architecture and add a documented reset script"
```
