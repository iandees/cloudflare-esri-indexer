# Location Filtering + Submit-URL Root Resolution Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** (A) make submitting any URL under an ArcGIS site — catalog, folder, service, or specific layer — resolve to and crawl the whole site; (B) capture per-layer footprints, reproject them to WGS84, and let the Search view filter/display results by map viewport.

**Architecture:** Feature A is a small pure-function + one route change. Feature B adds `extent`/`bbox` columns to `layers` and an aggregate `bbox` to `services`, a new `epsg_defs` D1-backed cache + `proj4`-based reprojection module used by the crawler, a `bbox` parameter threaded through `search()`/`GET /api/search`, and a MapLibre GL map (CDN, no build step) added to the existing Search view.

**Tech Stack:** Same as the existing project (Cloudflare Workers, Hono, D1, Vitest + `@cloudflare/vitest-pool-workers`), plus `proj4` (npm, used server-side in the crawler) and MapLibre GL JS (CDN script tag, used client-side only).

## Global Constraints

- No auth, no data migration required — all schema changes are additive (`ALTER TABLE ... ADD COLUMN`, new tables).
- **Node version workaround (critical, every shell command):** this environment's default shell resolves `node`/`npm`/`npx` to an ancient Node 10.24.1. Before running any `node`/`npm`/`npx`/`wrangler` command, prefix it in the same shell invocation with:
  `export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && <command>`
  Shell state does not persist between tool calls — the prefix is required on every single invocation.
- **`vi.mock()` limitation:** under this project's `@cloudflare/vitest-pool-workers` version, `vi.mock()` does not intercept a module once it's reachable from wrangler's `main` entry-point (`src/index.js`). `src/crawler.js`, `src/db.js`, `src/arcgis.js`, and (after Task 6) `src/reproject.js` are all reachable from `main`. Any test mocking one of these must use `vi.spyOn(moduleNamespace, 'exportName')` on an `import * as moduleNamespace from '...'` namespace object, not `vi.mock()`. `test/crawler.test.js` already does this — follow the same pattern.
- Every `db.js` function takes the D1 binding (`db`) as its first argument — always verify a new/changed call site's argument order against the real function signature in `src/db.js` before trusting a test assertion about it (a past task in this project introduced a bug this way; catch it before writing code, not after).
- No new coordinate-system-specific tests should ever require real network access — `fetch` to `epsg.io` must always be mocked in tests, never actually called.
- Frontend changes (Task 7) have no automated test coverage, matching the rest of `public/` in this project — verify via `wrangler dev` + `curl` (and a real browser if one is available in your environment; state explicitly in your report if it isn't, don't claim visual verification you didn't do).

---

## Task 1: Resolve submitted URLs to their site root

**Files:**
- Modify: `src/arcgis.js`
- Modify: `src/routes/servers.js`
- Test: `test/arcgis.test.js`
- Test: `test/routes/servers.test.js`

**Interfaces:**
- Produces: `getArcGISBaseUrl(url: string) => string | null`, exported from `src/arcgis.js`.
- Consumed by: `src/routes/servers.js`'s `POST /servers` handler (this task only — no other task depends on this).

- [ ] **Step 1: Write the failing tests for `getArcGISBaseUrl`**

Add to `test/arcgis.test.js` (a new `describe` block, alongside the existing ones — don't remove anything):

```js
describe('getArcGISBaseUrl', () => {
  it('returns the root unchanged for a catalog root URL', () => {
    expect(getArcGISBaseUrl(ROOT)).toBe(ROOT);
  });

  it('resolves a folder URL to the root', () => {
    expect(getArcGISBaseUrl(`${ROOT}/Utilities`)).toBe(ROOT);
  });

  it('resolves a bare service URL to the root', () => {
    expect(getArcGISBaseUrl(`${ROOT}/Political_Boundaries/MapServer`)).toBe(ROOT);
  });

  it('resolves a specific layer URL to the root', () => {
    expect(getArcGISBaseUrl(`${ROOT}/HennepinData/TRANSPORTATION/MapServer/0`)).toBe(ROOT);
  });

  it('handles a trailing slash on the root', () => {
    expect(getArcGISBaseUrl(`${ROOT}/`)).toBe(ROOT);
  });

  it('returns null when there is no /rest/services segment', () => {
    expect(getArcGISBaseUrl('https://example.com/not-arcgis')).toBe(null);
  });
});
```

Add `getArcGISBaseUrl` to the existing `import { ... } from '../src/arcgis.js'` line at the top of the file (the `ROOT` constant already exists in this file — reuse it, don't redefine it).

- [ ] **Step 2: Run the tests to verify they fail**

Run: `export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && npm test -- arcgis`
Expected: FAIL — `getArcGISBaseUrl is not a function` (or similar import error).

- [ ] **Step 3: Implement `getArcGISBaseUrl` in `src/arcgis.js`**

Add this exported function (near `getArcGISBaseUrl`'s natural neighbors like `buildServiceUrl`/`isCatalogUrl` — exact placement doesn't matter):

```js
export function getArcGISBaseUrl(url) {
  const match = url.match(/^(https?:\/\/[^/]+\/(?:.*\/)?rest\/services)/);
  return match ? match[1] : null;
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && npm test -- arcgis`
Expected: PASS — all `arcgis.test.js` tests passing, including the new `getArcGISBaseUrl` block.

- [ ] **Step 5: Write the failing test for route-level resolution**

Add to `test/routes/servers.test.js`, inside the existing `describe('POST /servers', ...)` block (don't remove any existing tests):

```js
it('resolves a specific service URL to the site root before storing/enqueuing it', async () => {
  const res = await serversRouter.request('/servers', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ urls: ['https://host/rest/services/Foo/MapServer'] })
  }, env);

  const body = await res.json();
  expect(body.results).toEqual([{ url: 'https://host/rest/services', status: 'queued' }]);
  expect(env.ARCGIS_QUEUE.send).toHaveBeenCalledWith(
    expect.objectContaining({ baseUrl: 'https://host/rest/services' })
  );
});

it('resolves a specific layer URL to the site root before storing/enqueuing it', async () => {
  const res = await serversRouter.request('/servers', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ urls: ['https://host/rest/services/Foo/MapServer/0'] })
  }, env);

  const body = await res.json();
  expect(body.results).toEqual([{ url: 'https://host/rest/services', status: 'queued' }]);
});

it('dedups two different resource URLs from the same site to one server row', async () => {
  await serversRouter.request('/servers', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ urls: ['https://host/rest/services/Foo/MapServer'] })
  }, env);
  env.ARCGIS_QUEUE.send.mockClear();

  const res = await serversRouter.request('/servers', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ urls: ['https://host/rest/services/Bar/FeatureServer/2'] })
  }, env);

  const body = await res.json();
  expect(body.results).toEqual([{ url: 'https://host/rest/services', status: 'duplicate' }]);
  expect(env.ARCGIS_QUEUE.send).not.toHaveBeenCalled();
});
```

- [ ] **Step 6: Run the test to verify it fails**

Run: `export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && npm test -- routes/servers`
Expected: FAIL — the three new tests fail because the route doesn't resolve URLs yet (results will show the raw submitted URL, not the resolved root).

- [ ] **Step 7: Update `src/routes/servers.js`**

Add `getArcGISBaseUrl` to the import from `'../arcgis.js'` (add a new import line — the file currently has no import from `'../arcgis.js'` at all):

```js
import { getArcGISBaseUrl } from '../arcgis.js';
```

In the `POST /servers` handler, change the body of the `for` loop from:

```js
    const { id, status } = await submitServer(c.env.DB, url, submittedAt);
    let finalStatus = status;
    if (status === 'queued') {
      try {
        await c.env.ARCGIS_QUEUE.send({ serverId: id, baseUrl: url });
      } catch (err) {
        await updateServerStatus(c.env.DB, id, {
          status: 'error',
          error: 'Failed to enqueue crawl: ' + (err.message || String(err))
        });
        finalStatus = 'error';
      }
    }
    results.push({ url, status: finalStatus });
```

to:

```js
    const resolvedUrl = getArcGISBaseUrl(url) || url;

    const { id, status } = await submitServer(c.env.DB, resolvedUrl, submittedAt);
    let finalStatus = status;
    if (status === 'queued') {
      try {
        await c.env.ARCGIS_QUEUE.send({ serverId: id, baseUrl: resolvedUrl });
      } catch (err) {
        await updateServerStatus(c.env.DB, id, {
          status: 'error',
          error: 'Failed to enqueue crawl: ' + (err.message || String(err))
        });
        finalStatus = 'error';
      }
    }
    results.push({ url: resolvedUrl, status: finalStatus });
```

(This is the only change to this file for this task — the retry route is untouched, since retry always re-enqueues the already-stored, already-resolved `base_url`.)

- [ ] **Step 8: Run the tests to verify they pass**

Run: `export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && npm test`
Expected: PASS — full suite green, including the new tests.

- [ ] **Step 9: Commit**

```bash
git add src/arcgis.js src/routes/servers.js test/arcgis.test.js test/routes/servers.test.js
git commit -m "Resolve submitted URLs to their site root before crawling"
```

---

## Task 2: Schema migration for footprints + proj4 dependency

**Files:**
- Create: `migrations/0002_location_bboxes.sql`
- Modify: `package.json`

**Interfaces:**
- Produces: `layers.extent_xmin/ymin/xmax/ymax` (raw, native CRS), `layers.bbox_xmin/ymin/xmax/ymax` and `services.bbox_xmin/ymin/xmax/ymax` (WGS84, nullable), and an `epsg_defs(wkid, proj4_def, fetched_at)` table. All later tasks in this plan depend on this migration being applied (both `--local` and `--remote`).

- [ ] **Step 1: Write the migration**

Create `migrations/0002_location_bboxes.sql`:

```sql
ALTER TABLE layers ADD COLUMN extent_xmin REAL;
ALTER TABLE layers ADD COLUMN extent_ymin REAL;
ALTER TABLE layers ADD COLUMN extent_xmax REAL;
ALTER TABLE layers ADD COLUMN extent_ymax REAL;
ALTER TABLE layers ADD COLUMN bbox_xmin REAL;
ALTER TABLE layers ADD COLUMN bbox_ymin REAL;
ALTER TABLE layers ADD COLUMN bbox_xmax REAL;
ALTER TABLE layers ADD COLUMN bbox_ymax REAL;

ALTER TABLE services ADD COLUMN bbox_xmin REAL;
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

- [ ] **Step 2: Apply the migration to local and remote D1**

Run:
```bash
export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && npm run migrate:local
export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && npm run migrate:remote
```
Expected: both report `0002_location_bboxes.sql` applied successfully. The D1 database (`arcgis-index`) already exists from the original rebuild — this is an additive migration against it, not a new database.

- [ ] **Step 3: Verify the migration applied correctly (local)**

Run: `export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && npx wrangler d1 execute arcgis-index --local --command "SELECT name FROM sqlite_master WHERE type='table' AND name='epsg_defs'"`
Expected: one row, `epsg_defs`.

- [ ] **Step 4: Add the `proj4` dependency**

In `package.json`, add to `dependencies` (alongside the existing `"hono"` entry):

```json
    "proj4": "^2.21.0"
```

- [ ] **Step 5: Install and verify**

Run: `export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && npm install`
Expected: installs cleanly, no peer-dependency conflicts (proj4's own dependencies are `mgrs` and `wkt-parser`, both pure JS).

Run: `export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && npm test`
Expected: full suite still passes (this task doesn't change any application code, just schema + a new dependency).

- [ ] **Step 6: Commit**

```bash
git add migrations/0002_location_bboxes.sql package.json package-lock.json
git commit -m "Add footprint/bbox schema and proj4 dependency"
```

---

## Task 3: Reprojection module

**Files:**
- Create: `src/reproject.js`
- Test: `test/reproject.test.js`

**Interfaces:**
- Consumes: a D1 binding (`db`), the `proj4` npm package, `fetch` (mocked in tests).
- Produces: `reprojectExtentToWgs84(db, wkid: number | null, extent: {xmin,ymin,xmax,ymax} | null) => Promise<{xmin,ymin,xmax,ymax} | null>` — used by Task 6's crawler changes.

- [ ] **Step 1: Write the failing tests**

Create `test/reproject.test.js`:

```js
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { env } from 'cloudflare:workers';
import { reprojectExtentToWgs84 } from '../src/reproject.js';

const UTM15N_WKID = 32615;
const UTM15N_DEF = '+proj=utm +zone=15 +datum=WGS84 +units=m +no_defs';

beforeEach(async () => {
  await env.DB.prepare('DELETE FROM epsg_defs').run();
  vi.stubGlobal('fetch', vi.fn());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('reprojectExtentToWgs84', () => {
  it('returns the extent unchanged for an already-geographic wkid (4326)', async () => {
    const extent = { xmin: -93.3, ymin: 44.9, xmax: -93.2, ymax: 45.0 };
    const result = await reprojectExtentToWgs84(env.DB, 4326, extent);
    expect(result).toEqual(extent);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('returns the extent unchanged for wkid 4269 (NAD83 geographic)', async () => {
    const extent = { xmin: -93.3, ymin: 44.9, xmax: -93.2, ymax: 45.0 };
    const result = await reprojectExtentToWgs84(env.DB, 4269, extent);
    expect(result).toEqual(extent);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reprojects a projected wkid by fetching its def from epsg.io', async () => {
    fetch.mockResolvedValue({ ok: true, text: async () => UTM15N_DEF });

    // A roughly 1km x 1km box in UTM 15N, near Minneapolis, MN
    const extent = { xmin: 478000, ymin: 4979000, xmax: 479000, ymax: 4980000 };
    const result = await reprojectExtentToWgs84(env.DB, UTM15N_WKID, extent);

    expect(result).not.toBeNull();
    expect(result.xmin).toBeGreaterThan(-94);
    expect(result.xmax).toBeLessThan(-93);
    expect(result.ymin).toBeGreaterThan(44);
    expect(result.ymax).toBeLessThan(46);
    expect(fetch).toHaveBeenCalledWith('https://epsg.io/32615.proj4', expect.anything());
  });

  it('persists the fetched def to the epsg_defs cache', async () => {
    fetch.mockResolvedValue({ ok: true, text: async () => UTM15N_DEF });
    const extent = { xmin: 478000, ymin: 4979000, xmax: 479000, ymax: 4980000 };

    await reprojectExtentToWgs84(env.DB, UTM15N_WKID, extent);

    const cached = await env.DB.prepare('SELECT proj4_def FROM epsg_defs WHERE wkid = ?1')
      .bind(UTM15N_WKID).first();
    expect(cached.proj4_def).toBe(UTM15N_DEF);
  });

  it('does not re-fetch on a second lookup for the same wkid', async () => {
    fetch.mockResolvedValue({ ok: true, text: async () => UTM15N_DEF });
    const extent = { xmin: 478000, ymin: 4979000, xmax: 479000, ymax: 4980000 };

    await reprojectExtentToWgs84(env.DB, UTM15N_WKID, extent);
    fetch.mockClear();
    await reprojectExtentToWgs84(env.DB, UTM15N_WKID, extent);

    expect(fetch).not.toHaveBeenCalled();
  });

  it('returns null when wkid or extent is missing', async () => {
    expect(await reprojectExtentToWgs84(env.DB, null, { xmin: 0, ymin: 0, xmax: 1, ymax: 1 })).toBe(null);
    expect(await reprojectExtentToWgs84(env.DB, 4326, null)).toBe(null);
  });

  it('returns null when the epsg.io fetch fails', async () => {
    fetch.mockResolvedValue({ ok: false, status: 404 });
    const result = await reprojectExtentToWgs84(env.DB, 999999, { xmin: 0, ymin: 0, xmax: 1, ymax: 1 });
    expect(result).toBe(null);
  });
});
```

Note on the "does not re-fetch" test: the implementation caches solely via the `epsg_defs` D1 table (queried on every call, no in-memory/`proj4.defs()` registry layer — see the implementation note below on why). Since `beforeEach` clears `epsg_defs` before every test, this test unambiguously proves the D1 cache prevents a second fetch.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && npm test -- reproject`
Expected: FAIL — `Cannot find module '../src/reproject.js'`.

- [ ] **Step 3: Implement `src/reproject.js`**

```js
import proj4 from 'proj4';

const GEOGRAPHIC_WKIDS = new Set([4326, 4269]);
const FETCH_TIMEOUT_MS = 5000;

export async function reprojectExtentToWgs84(db, wkid, extent) {
  if (!wkid || !extent) return null;

  if (GEOGRAPHIC_WKIDS.has(wkid)) {
    return { xmin: extent.xmin, ymin: extent.ymin, xmax: extent.xmax, ymax: extent.ymax };
  }

  const def = await resolveProjDef(db, wkid);
  if (!def) return null;

  try {
    const corners = [
      [extent.xmin, extent.ymin],
      [extent.xmin, extent.ymax],
      [extent.xmax, extent.ymin],
      [extent.xmax, extent.ymax]
    ].map(([x, y]) => proj4(def, proj4.WGS84, [x, y]));

    const lons = corners.map((c) => c[0]);
    const lats = corners.map((c) => c[1]);

    return {
      xmin: Math.min(...lons),
      ymin: Math.min(...lats),
      xmax: Math.max(...lons),
      ymax: Math.max(...lats)
    };
  } catch {
    return null;
  }
}

async function resolveProjDef(db, wkid) {
  // Deliberately NOT using proj4.defs(`EPSG:${wkid}`) as a registry/cache: proj4
  // has built-in auto-recognition for some EPSG codes (e.g. EPSG:326xx UTM zones),
  // so proj4.defs('EPSG:32615') returns truthy even when never registered — that
  // collision silently short-circuits the D1 cache and epsg.io fetch entirely.
  // D1 (queried on every call) is the single source of truth; raw proj4 def
  // strings are passed directly to proj4() rather than names, avoiding the
  // global registry altogether.
  const cached = await db.prepare('SELECT proj4_def FROM epsg_defs WHERE wkid = ?1').bind(wkid).first();
  if (cached) {
    return cached.proj4_def;
  }

  let defString;
  try {
    const controller = new AbortController();
    const timeoutHandle = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    let response;
    try {
      response = await fetch(`https://epsg.io/${wkid}.proj4`, { signal: controller.signal });
    } finally {
      clearTimeout(timeoutHandle);
    }
    if (!response.ok) return null;
    defString = (await response.text()).trim();
    if (!defString) return null;
  } catch {
    return null;
  }

  await db.prepare(
    'INSERT INTO epsg_defs (wkid, proj4_def, fetched_at) VALUES (?1, ?2, ?3) ON CONFLICT(wkid) DO NOTHING'
  ).bind(wkid, defString, new Date().toISOString()).run();

  return defString;
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && npm test -- reproject`
Expected: PASS — all `reproject.test.js` tests passing. If the UTM-15N coordinate assertions don't hold (e.g. `proj4(def, proj4.WGS84, [x, y])` returns something unexpected), verify `proj4`'s actual call signature empirically (try `proj4(fromDef, toDef).forward([x, y])` as an alternative form if the 3-arg form doesn't behave as expected) — don't guess, run it and observe the real output.

- [ ] **Step 5: Commit**

```bash
git add src/reproject.js test/reproject.test.js
git commit -m "Add proj4-based extent reprojection with an epsg.io-backed D1 cache"
```

---

## Task 4: Store layer/service footprints (`upsertLayers`)

**Files:**
- Modify: `src/db.js`
- Test: `test/db.test.js`

**Interfaces:**
- Consumes: nothing new — same D1 binding as before.
- Produces: `upsertLayers(db, serviceId, layers)` now accepts (and requires, even if null) `extent: {xmin,ymin,xmax,ymax}|null` and `bbox: {xmin,ymin,xmax,ymax}|null` fields on each layer object, and additionally computes+stores the service's aggregate `bbox_*` columns as a side effect. This is a behavior-compatible extension of the existing function (same name, same first three params) — Task 6's crawler changes are the only caller that needs to pass the new fields.

- [ ] **Step 1: Write the failing tests**

Add to `test/db.test.js`, inside the existing `describe('upsertService / upsertLayers / search', ...)` block:

```js
it('stores per-layer extent/bbox and computes the service aggregate bbox', async () => {
  const { id: serverId } = await submitServer(env.DB, 'https://host/rest/services', '2026-01-01T00:00:00Z');
  const serviceId = await upsertService(env.DB, {
    serverId, url: 'https://host/rest/services/Geo/MapServer', name: 'Geo',
    mapname: 'Geo', serviceIdentifier: 'Geo', serviceType: 'MapServer',
    description: '', serviceDescription: '', docTitle: null, docSubject: null,
    docCategory: null, docKeywords: null, currentVersion: '12', capabilities: '',
    spatialReference: null, extent: null, authRequired: false, indexedAt: '2026-01-01T02:00:00Z'
  });

  await upsertLayers(env.DB, serviceId, [
    {
      layerId: 0, name: 'Layer 0', layerType: 'Feature Layer', geometryType: 'esriGeometryPolygon',
      description: '', displayField: null, minScale: 0, maxScale: 0, parentLayerId: null, fields: [],
      extent: { xmin: 0, ymin: 0, xmax: 10, ymax: 10 },
      bbox: { xmin: -93.5, ymin: 44.5, xmax: -93.3, ymax: 44.7 }
    },
    {
      layerId: 1, name: 'Layer 1', layerType: 'Feature Layer', geometryType: 'esriGeometryPoint',
      description: '', displayField: null, minScale: 0, maxScale: 0, parentLayerId: null, fields: [],
      extent: null,
      bbox: { xmin: -93.6, ymin: 44.4, xmax: -93.4, ymax: 44.6 }
    }
  ]);

  const layer0 = await env.DB.prepare('SELECT * FROM layers WHERE service_id = ?1 AND layer_id = 0')
    .bind(serviceId).first();
  expect(layer0.extent_xmin).toBe(0);
  expect(layer0.bbox_xmin).toBeCloseTo(-93.5);

  const layer1 = await env.DB.prepare('SELECT * FROM layers WHERE service_id = ?1 AND layer_id = 1')
    .bind(serviceId).first();
  expect(layer1.extent_xmin).toBe(null);
  expect(layer1.bbox_xmin).toBeCloseTo(-93.6);

  const service = await env.DB.prepare('SELECT bbox_xmin, bbox_ymin, bbox_xmax, bbox_ymax FROM services WHERE id = ?1')
    .bind(serviceId).first();
  expect(service.bbox_xmin).toBeCloseTo(-93.6); // min across both layers
  expect(service.bbox_ymin).toBeCloseTo(44.4);
  expect(service.bbox_xmax).toBeCloseTo(-93.3);
  expect(service.bbox_ymax).toBeCloseTo(44.7);
});

it('leaves the service bbox null when no layer has one', async () => {
  const { id: serverId } = await submitServer(env.DB, 'https://host/rest/services', '2026-01-01T00:00:00Z');
  const serviceId = await upsertService(env.DB, {
    serverId, url: 'https://host/rest/services/NoGeo/GPServer', name: 'NoGeo',
    mapname: 'NoGeo', serviceIdentifier: 'NoGeo', serviceType: 'GPServer',
    description: '', serviceDescription: '', docTitle: null, docSubject: null,
    docCategory: null, docKeywords: null, currentVersion: '12', capabilities: '',
    spatialReference: null, extent: null, authRequired: false, indexedAt: '2026-01-01T02:00:00Z'
  });

  await upsertLayers(env.DB, serviceId, [{
    layerId: 0, name: 'Layer 0', layerType: 'Table', geometryType: null,
    description: '', displayField: null, minScale: 0, maxScale: 0, parentLayerId: null, fields: [],
    extent: null, bbox: null
  }]);

  const service = await env.DB.prepare('SELECT bbox_xmin FROM services WHERE id = ?1').bind(serviceId).first();
  expect(service.bbox_xmin).toBe(null);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && npm test -- db.test`
Expected: FAIL — the new columns don't exist in the `layers`/`services` inserts yet (or the assertions find `undefined`/missing columns).

- [ ] **Step 3: Update `upsertLayers` in `src/db.js`**

Replace the entire `upsertLayers` function with:

```js
export async function upsertLayers(db, serviceId, layers) {
  const currentLayerIds = JSON.stringify(layers.map((l) => l.layerId));

  const statements = [
    db.prepare(`DELETE FROM layers WHERE service_id = ?1 AND layer_id NOT IN (SELECT value FROM json_each(?2))`)
      .bind(serviceId, currentLayerIds),
    db.prepare(`DELETE FROM search_fts WHERE service_id = ?1 AND kind = 'layer'`).bind(serviceId)
  ];

  for (const layer of layers) {
    const extent = layer.extent || {};
    const bbox = layer.bbox || {};

    statements.push(
      db.prepare(`
        INSERT INTO layers (
          service_id, layer_id, name, layer_type, geometry_type, description,
          display_field, min_scale, max_scale, parent_layer_id, fields,
          extent_xmin, extent_ymin, extent_xmax, extent_ymax,
          bbox_xmin, bbox_ymin, bbox_xmax, bbox_ymax
        ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19)
        ON CONFLICT(service_id, layer_id) DO UPDATE SET
          name = excluded.name, layer_type = excluded.layer_type,
          geometry_type = excluded.geometry_type, description = excluded.description,
          display_field = excluded.display_field, min_scale = excluded.min_scale,
          max_scale = excluded.max_scale, parent_layer_id = excluded.parent_layer_id,
          fields = excluded.fields,
          extent_xmin = excluded.extent_xmin, extent_ymin = excluded.extent_ymin,
          extent_xmax = excluded.extent_xmax, extent_ymax = excluded.extent_ymax,
          bbox_xmin = excluded.bbox_xmin, bbox_ymin = excluded.bbox_ymin,
          bbox_xmax = excluded.bbox_xmax, bbox_ymax = excluded.bbox_ymax
      `).bind(
        serviceId, layer.layerId, layer.name, layer.layerType, layer.geometryType,
        layer.description, layer.displayField, layer.minScale, layer.maxScale,
        layer.parentLayerId, layer.fields ? JSON.stringify(layer.fields) : '[]',
        extent.xmin ?? null, extent.ymin ?? null, extent.xmax ?? null, extent.ymax ?? null,
        bbox.xmin ?? null, bbox.ymin ?? null, bbox.xmax ?? null, bbox.ymax ?? null
      )
    );

    const layerBody = [layer.description, layer.displayField].filter(Boolean).join(' ');
    statements.push(
      db.prepare(
        `INSERT INTO search_fts (title, body, kind, service_id, layer_id)
         VALUES (?1, ?2, 'layer', ?3, ?4)`
      ).bind(layer.name || '', layerBody, serviceId, layer.layerId)
    );
  }

  statements.push(
    db.prepare(`
      UPDATE services SET
        bbox_xmin = (SELECT MIN(bbox_xmin) FROM layers WHERE service_id = ?1 AND bbox_xmin IS NOT NULL),
        bbox_ymin = (SELECT MIN(bbox_ymin) FROM layers WHERE service_id = ?1 AND bbox_ymin IS NOT NULL),
        bbox_xmax = (SELECT MAX(bbox_xmax) FROM layers WHERE service_id = ?1 AND bbox_xmax IS NOT NULL),
        bbox_ymax = (SELECT MAX(bbox_ymax) FROM layers WHERE service_id = ?1 AND bbox_ymax IS NOT NULL)
      WHERE id = ?1
    `).bind(serviceId)
  );

  await db.batch(statements);
}
```

Note this function now always has at least 3 statements in `statements` (the two leading deletes plus the trailing service-bbox update) even when `layers` is empty — this is correct: a service with zero layers should have its bbox cleared to null (the `MIN`/`MAX` subqueries over zero matching rows naturally return `NULL`).

- [ ] **Step 4: Run the tests to verify they pass**

Run: `export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && npm test -- db.test`
Expected: PASS — all `db.test.js` tests passing, including the two new ones. This also re-runs every *existing* `upsertLayers` test in this file — they should still pass unchanged, since `extent`/`bbox` being `undefined` on a layer object (as in those older tests, which don't set these fields) is handled by the `layer.extent || {}` / `layer.bbox || {}` fallback.

- [ ] **Step 5: Commit**

```bash
git add src/db.js test/db.test.js
git commit -m "Store per-layer extent/bbox and compute service aggregate bbox in upsertLayers"
```

---

## Task 5: Bbox filtering in `search()` and `GET /api/search`

**Files:**
- Modify: `src/db.js`
- Modify: `src/routes/search.js`
- Test: `test/db.test.js`
- Test: `test/routes/search.test.js`

**Interfaces:**
- Produces: `search(db, query: string|null, typeFilter: string[]|null, bbox: {xmin,ymin,xmax,ymax}|null)` — `query` may now be `null`/empty when `bbox` is provided (bbox-only browse mode). Every result item gains a `bbox: {xmin,ymin,xmax,ymax}|null` field.
- `GET /api/search` accepts an optional `bbox=xmin,ymin,xmax,ymax` query param; the route's existing "empty query → `[]`" short-circuit now only applies when `bbox` is also absent.

- [ ] **Step 1: Write the failing tests for `search()`**

Add to `test/db.test.js`, inside the existing `describe('upsertService / upsertLayers / search', ...)` block:

```js
it('filters by bbox in bbox-only mode (no text query)', async () => {
  const { id: serverId } = await submitServer(env.DB, 'https://host/rest/services', '2026-01-01T00:00:00Z');

  const insideId = await upsertService(env.DB, {
    serverId, url: 'https://host/rest/services/Inside/MapServer', name: 'Inside',
    mapname: 'Inside', serviceIdentifier: 'Inside', serviceType: 'MapServer',
    description: '', serviceDescription: '', docTitle: null, docSubject: null,
    docCategory: null, docKeywords: null, currentVersion: '12', capabilities: '',
    spatialReference: null, extent: null, authRequired: false, indexedAt: '2026-01-01T02:00:00Z'
  });
  await upsertLayers(env.DB, insideId, [{
    layerId: 0, name: 'L', layerType: 'Feature Layer', geometryType: 'esriGeometryPoint',
    description: '', displayField: null, minScale: 0, maxScale: 0, parentLayerId: null, fields: [],
    extent: null, bbox: { xmin: -93.4, ymin: 44.9, xmax: -93.3, ymax: 45.0 }
  }]);

  const outsideId = await upsertService(env.DB, {
    serverId, url: 'https://host/rest/services/Outside/MapServer', name: 'Outside',
    mapname: 'Outside', serviceIdentifier: 'Outside', serviceType: 'MapServer',
    description: '', serviceDescription: '', docTitle: null, docSubject: null,
    docCategory: null, docKeywords: null, currentVersion: '12', capabilities: '',
    spatialReference: null, extent: null, authRequired: false, indexedAt: '2026-01-01T02:00:00Z'
  });
  await upsertLayers(env.DB, outsideId, [{
    layerId: 0, name: 'L', layerType: 'Feature Layer', geometryType: 'esriGeometryPoint',
    description: '', displayField: null, minScale: 0, maxScale: 0, parentLayerId: null, fields: [],
    extent: null, bbox: { xmin: 10, ymin: 10, xmax: 11, ymax: 11 }
  }]);

  const results = await search(env.DB, null, null, { xmin: -94, ymin: 44, xmax: -93, ymax: 46 });
  expect(results).toHaveLength(1);
  expect(results[0].url).toBe('https://host/rest/services/Inside/MapServer');
  expect(results[0].bbox).toEqual({ xmin: -93.4, ymin: 44.9, xmax: -93.3, ymax: 45.0 });
});

it('never matches a bbox filter against a service with no bbox', async () => {
  const { id: serverId } = await submitServer(env.DB, 'https://host/rest/services', '2026-01-01T00:00:00Z');
  await upsertService(env.DB, {
    serverId, url: 'https://host/rest/services/NoGeo/GPServer', name: 'NoGeo',
    mapname: 'NoGeo', serviceIdentifier: 'NoGeo', serviceType: 'GPServer',
    description: '', serviceDescription: '', docTitle: null, docSubject: null,
    docCategory: null, docKeywords: null, currentVersion: '12', capabilities: '',
    spatialReference: null, extent: null, authRequired: false, indexedAt: '2026-01-01T02:00:00Z'
  });

  const results = await search(env.DB, null, null, { xmin: -180, ymin: -90, xmax: 180, ymax: 90 });
  expect(results).toHaveLength(0);
});

it('combines a text query with a bbox filter', async () => {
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
    description: '', displayField: null, minScale: 0, maxScale: 0, parentLayerId: null, fields: [],
    extent: null, bbox: { xmin: -93.4, ymin: 44.9, xmax: -93.3, ymax: 45.0 }
  }]);

  const inBbox = await search(env.DB, 'Parcel', null, { xmin: -94, ymin: 44, xmax: -93, ymax: 46 });
  expect(inBbox).toHaveLength(1);

  const outOfBbox = await search(env.DB, 'Parcel', null, { xmin: 10, ymin: 10, xmax: 11, ymax: 11 });
  expect(outOfBbox).toHaveLength(0);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && npm test -- db.test`
Expected: FAIL — `search()` doesn't accept a 4th `bbox` argument yet (or ignores it).

- [ ] **Step 3: Update `search()` in `src/db.js`**

Replace the entire `search` function with:

```js
export async function search(db, query, typeFilter, bbox) {
  const typeFilterJson = typeFilter && typeFilter.length > 0 ? JSON.stringify(typeFilter) : null;
  const bboxXmin = bbox ? bbox.xmin : null;
  const bboxXmax = bbox ? bbox.xmax : null;
  const bboxYmin = bbox ? bbox.ymin : null;
  const bboxYmax = bbox ? bbox.ymax : null;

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
      ORDER BY bm25(search_fts)
      LIMIT 200
    `).bind(toMatchQuery(query), typeFilterJson, bboxXmin, bboxXmax, bboxYmin, bboxYmax).all();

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

  if (bbox) {
    const { results } = await db.prepare(`
      SELECT url, name, service_identifier, service_type, indexed_at,
             bbox_xmin, bbox_ymin, bbox_xmax, bbox_ymax
      FROM services
      WHERE bbox_xmax IS NOT NULL AND bbox_xmin IS NOT NULL AND
            bbox_ymax IS NOT NULL AND bbox_ymin IS NOT NULL AND
            bbox_xmax >= ?1 AND bbox_xmin <= ?2 AND bbox_ymax >= ?3 AND bbox_ymin <= ?4
        AND (?5 IS NULL OR lower(service_type) IN (SELECT value FROM json_each(?5)))
      LIMIT 200
    `).bind(bboxXmin, bboxXmax, bboxYmin, bboxYmax, typeFilterJson).all();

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

function rowBbox(row) {
  if (row.bbox_xmin == null || row.bbox_ymin == null || row.bbox_xmax == null || row.bbox_ymax == null) {
    return null;
  }
  return { xmin: row.bbox_xmin, ymin: row.bbox_ymin, xmax: row.bbox_xmax, ymax: row.bbox_ymax };
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && npm test -- db.test`
Expected: PASS. This also re-runs the existing `search()` tests (called with 3 args, `bbox` implicitly `undefined`) — they must still pass, since `undefined` bbox behaves identically to `null` (both are falsy, so `bboxXmin`/etc. all become `null` and the bbox condition in each query is vacuously true).

- [ ] **Step 5: Write the failing tests for the route**

Add to `test/routes/search.test.js`:

```js
describe('GET /search with bbox', () => {
  it('returns [] when neither q nor bbox is given', async () => {
    const res = await searchRouter.request('/search', {}, env);
    expect(await res.json()).toEqual([]);
  });

  it('does not short-circuit to [] when bbox is given without q', async () => {
    const serviceId = await seedService();
    await env.DB.prepare('UPDATE services SET bbox_xmin=-93.4, bbox_ymin=44.9, bbox_xmax=-93.3, bbox_ymax=45.0 WHERE id=?1')
      .bind(serviceId).run();

    const res = await searchRouter.request('/search?bbox=-94,44,-93,46', {}, env);
    const body = await res.json();
    expect(body).toHaveLength(1);
  });

  it('returns 400 for a malformed bbox param', async () => {
    const res = await searchRouter.request('/search?q=Parcel&bbox=not,a,valid,bbox', {}, env);
    expect(res.status).toBe(400);
  });

  it('returns 400 for a bbox with the wrong number of parts', async () => {
    const res = await searchRouter.request('/search?q=Parcel&bbox=1,2,3', {}, env);
    expect(res.status).toBe(400);
  });
});
```

(`seedService` already exists in this file from earlier tasks — reuse it, don't redefine it. It returns the created service's id.)

- [ ] **Step 6: Run the test to verify it fails**

Run: `export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && npm test -- routes/search`
Expected: FAIL — the route doesn't parse `bbox` yet.

- [ ] **Step 7: Update `GET /search` in `src/routes/search.js`**

Replace the `router.get('/search', ...)` handler with:

```js
router.get('/search', async (c) => {
  const query = c.req.query('q');
  const typeParam = c.req.query('type');
  const typeFilter = typeParam ? typeParam.split(',').map((t) => t.trim().toLowerCase()) : null;
  const bboxParam = c.req.query('bbox');

  let bbox = null;
  if (bboxParam) {
    const parts = bboxParam.split(',').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
      return c.json({ error: 'Invalid bbox parameter, expected xmin,ymin,xmax,ymax' }, 400);
    }
    const [xmin, ymin, xmax, ymax] = parts;
    bbox = { xmin, ymin, xmax, ymax };
  }

  if (!query && !bbox) {
    return c.json([]);
  }

  const results = await search(c.env.DB, query || null, typeFilter, bbox);
  return c.json(results);
});
```

- [ ] **Step 8: Run the tests to verify they pass**

Run: `export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && npm test`
Expected: PASS — full suite green.

- [ ] **Step 9: Commit**

```bash
git add src/db.js src/routes/search.js test/db.test.js test/routes/search.test.js
git commit -m "Add bbox filtering to search() and GET /api/search"
```

---

## Task 6: Capture and reproject layer footprints during crawling

**Files:**
- Modify: `src/crawler.js`
- Test: `test/crawler.test.js`

**Interfaces:**
- Consumes: `reprojectExtentToWgs84` from `src/reproject.js` (Task 3); `upsertLayers` from `src/db.js` (Task 4, already accepts `extent`/`bbox` per layer).
- Produces: no new exports — `crawlServer`'s signature and behavior are otherwise unchanged, it now just populates footprint data as a side effect.

- [ ] **Step 1: Write the failing test**

Add to `test/crawler.test.js`. This file already mocks its dependencies via `vi.spyOn()` on `import * as` namespace objects (not `vi.mock()` — this project's `@cloudflare/vitest-pool-workers` version doesn't intercept `vi.mock()` for modules reachable from wrangler's `main`, per this plan's Global Constraints). Follow the exact same pattern for the new `reproject.js` dependency.

Change the top-of-file imports from:

```js
import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as arcgisModule from '../src/arcgis.js';
import * as dbModule from '../src/db.js';
import { crawlServer } from '../src/crawler.js';
```

to:

```js
import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as arcgisModule from '../src/arcgis.js';
import * as dbModule from '../src/db.js';
import * as reprojectModule from '../src/reproject.js';
import { crawlServer } from '../src/crawler.js';
```

Change the `let` declaration from:

```js
let fetchArcGISJson, updateServerStatus, upsertService, upsertLayers;
```

to:

```js
let fetchArcGISJson, updateServerStatus, upsertService, upsertLayers, reprojectExtentToWgs84;
```

Add one line to the existing `beforeEach` block (alongside the existing `upsertLayers = vi.spyOn(...)` line):

```js
  reprojectExtentToWgs84 = vi.spyOn(reprojectModule, 'reprojectExtentToWgs84').mockResolvedValue(null);
```

Then add a new test to the `describe('crawlServer — single service URL', ...)` block:

```js
it('captures layer extent and calls reprojectExtentToWgs84 with the layer wkid, storing the result as bbox', async () => {
  fetchArcGISJson.mockImplementation(async (url) => {
    if (url === `${ROOT}/Foo/MapServer`) {
      return { mapName: 'Foo', layers: [{ id: 0, name: 'Layer 0' }], tables: [] };
    }
    if (url === `${ROOT}/Foo/MapServer/0`) {
      return {
        name: 'Layer 0',
        geometryType: 'esriGeometryPolygon',
        fields: [],
        extent: {
          xmin: 478000, ymin: 4979000, xmax: 479000, ymax: 4980000,
          spatialReference: { wkid: 32615 }
        }
      };
    }
    throw new Error(`unexpected url ${url}`);
  });
  reprojectExtentToWgs84.mockResolvedValue({ xmin: -93.4, ymin: 44.9, xmax: -93.3, ymax: 45.0 });

  await crawlServer(env, 1, `${ROOT}/Foo/MapServer`);

  expect(reprojectExtentToWgs84).toHaveBeenCalledWith(
    env.DB, 32615, { xmin: 478000, ymin: 4979000, xmax: 479000, ymax: 4980000 }
  );

  const layerArg = upsertLayers.mock.calls[0][2][0];
  expect(layerArg.extent).toEqual({ xmin: 478000, ymin: 4979000, xmax: 479000, ymax: 4980000 });
  expect(layerArg.bbox).toEqual({ xmin: -93.4, ymin: 44.9, xmax: -93.3, ymax: 45.0 });
});

it('stores null extent/bbox for a layer with no extent, without calling reprojectExtentToWgs84', async () => {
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

  expect(reprojectExtentToWgs84).not.toHaveBeenCalled();
  const layerArg = upsertLayers.mock.calls[0][2][0];
  expect(layerArg.extent).toBe(null);
  expect(layerArg.bbox).toBe(null);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && npm test -- crawler`
Expected: FAIL — `fetchLayerDetail` doesn't read `detail.extent` or call `reprojectExtentToWgs84` yet.

- [ ] **Step 3: Update `src/crawler.js`**

Add the import (alongside the existing imports at the top of the file):

```js
import { reprojectExtentToWgs84 } from './reproject.js';
```

Change the call site in `crawlService` from:

```js
  const layers = await mapWithConcurrency(layerDefs, LAYER_CONCURRENCY, (layerDef) =>
    fetchLayerDetail(serviceUrl, layerDef, crawlErrors)
  );
```

to:

```js
  const layers = await mapWithConcurrency(layerDefs, LAYER_CONCURRENCY, (layerDef) =>
    fetchLayerDetail(env, serviceUrl, layerDef, crawlErrors)
  );
```

Replace the entire `fetchLayerDetail` function with:

```js
async function fetchLayerDetail(env, serviceUrl, layerDef, crawlErrors) {
  const layerUrl = serviceUrl.replace(/\/$/, '') + '/' + layerDef.id;
  let detail = {};

  try {
    detail = await fetchArcGISJson(layerUrl);
  } catch (err) {
    crawlErrors.push({ url: layerUrl, reason: err.message });
  }

  const extent = isFiniteExtent(detail.extent) ? {
    xmin: detail.extent.xmin, ymin: detail.extent.ymin,
    xmax: detail.extent.xmax, ymax: detail.extent.ymax
  } : null;

  const wkid = detail.extent?.spatialReference?.wkid || detail.extent?.spatialReference?.latestWkid || null;
  const bbox = extent && wkid ? await reprojectExtentToWgs84(env.DB, wkid, extent) : null;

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
    fields: (detail.fields || []).map((f) => ({ name: f.name, type: f.type, alias: f.alias, length: f.length })),
    extent,
    bbox
  };
}

function isFiniteExtent(extent) {
  if (!extent) return false;
  return [extent.xmin, extent.ymin, extent.xmax, extent.ymax]
    .every((v) => typeof v === 'number' && Number.isFinite(v));
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && npm test`
Expected: PASS — full suite green, including all pre-existing `crawler.test.js` tests (which don't set `extent` on their mocked layer detail responses, so `isFiniteExtent(undefined)` correctly returns `false` and those tests get `extent: null, bbox: null` on their layer objects, which their existing assertions don't check and so won't break).

- [ ] **Step 5: Commit**

```bash
git add src/crawler.js test/crawler.test.js
git commit -m "Capture and reproject layer footprints during crawling"
```

---

## Task 7: Map UI in the Search view

**Files:**
- Modify: `public/index.html`
- Modify: `public/styles.css`
- Modify: `public/js/api.js`
- Modify: `public/js/search.js`
- Modify: `public/js/main.js`
- Create: `public/js/map.js`

**Interfaces:**
- Consumes: `GET /api/search` (Task 5, now accepts `bbox` and returns `bbox` per result), MapLibre GL JS (global `maplibregl`, loaded via CDN script tag — not an ES module import).
- Produces: nothing consumed by later tasks — this is the final task in the plan.

- [ ] **Step 1: Add MapLibre GL JS to `public/index.html`**

In the `<head>`, after the existing `<link rel="stylesheet" href="/styles.css">` line, add:

```html
    <link href="https://unpkg.com/maplibre-gl@5.24.0/dist/maplibre-gl.css" rel="stylesheet">
    <script src="https://unpkg.com/maplibre-gl@5.24.0/dist/maplibre-gl.js"></script>
```

Pinned to `5.24.0` (latest 5.x), not the newer `6.x` line: MapLibre GL JS dropped its UMD/global bundle starting in v6.0.0 (`dist/` only ships `.mjs` ESM files) — this project has no bundler and loads everything via plain `<script src>` tags expecting a global `maplibregl`, which only the 5.x (and earlier) UMD build provides. The `Map`/`NavigationControl`/`getBounds()`/GeoJSON source-layer API used below is stable across 4.x/5.x/6.x — only the build/packaging format differs.

In the `#view-search` section, after the closing `</div>` of `.search-bar` and before `<div id="searchResults" class="results"></div>`, add:

```html
      <div class="map-panel">
        <div id="resultsMap"></div>
        <button id="searchThisArea" type="button" hidden>Search this area</button>
      </div>
```

- [ ] **Step 2: Add map panel styles to `public/styles.css`**

Append:

```css
.map-panel {
  position: relative;
  height: 260px;
  margin-bottom: 1rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  overflow: hidden;
}

#resultsMap {
  width: 100%;
  height: 100%;
}

#searchThisArea {
  position: absolute;
  top: 0.6rem;
  left: 50%;
  transform: translateX(-50%);
  z-index: 1;
  background: var(--accent);
  color: var(--accent-contrast);
  border: none;
  border-radius: 999px;
  padding: 0.4rem 1rem;
  font: inherit;
  font-size: 0.85rem;
  cursor: pointer;
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.2);
}
```

- [ ] **Step 3: Create `public/js/map.js`**

```js
let mapInstance = null;
let lastSearchedBounds = null;
let onSearchThisArea = null;

export function initMap(containerId, onSearchArea) {
  onSearchThisArea = onSearchArea;

  mapInstance = new maplibregl.Map({
    container: containerId,
    style: {
      version: 8,
      sources: {
        osm: {
          type: 'raster',
          tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
          tileSize: 256,
          attribution: '© OpenStreetMap contributors'
        }
      },
      layers: [{ id: 'osm-tiles', type: 'raster', source: 'osm' }]
    },
    center: [-93.3, 44.9],
    zoom: 3
  });

  mapInstance.addControl(new maplibregl.NavigationControl(), 'top-right');

  mapInstance.on('load', () => {
    mapInstance.addSource('results', { type: 'geojson', data: emptyFeatureCollection() });
    mapInstance.addLayer({
      id: 'results-fill',
      type: 'fill',
      source: 'results',
      paint: { 'fill-color': '#2563eb', 'fill-opacity': 0.15 }
    });
    mapInstance.addLayer({
      id: 'results-outline',
      type: 'line',
      source: 'results',
      paint: { 'line-color': '#2563eb', 'line-width': 2 }
    });
    // Seed a baseline so the very first pan/zoom has something real to compare
    // against — without this, lastSearchedBounds stays null forever (its only
    // other writers are downstream of the button this flag is supposed to
    // reveal), so the button could never appear via panning/zooming alone.
    lastSearchedBounds = currentBounds();
  });

  mapInstance.on('moveend', updateSearchAreaButtonVisibility);

  document.getElementById('searchThisArea').addEventListener('click', () => {
    const bounds = currentBounds();
    lastSearchedBounds = bounds;
    document.getElementById('searchThisArea').hidden = true;
    onSearchThisArea(bounds);
  });
}

export function markSearchedBounds(bounds) {
  lastSearchedBounds = bounds;
  document.getElementById('searchThisArea').hidden = true;
}

export function renderFootprints(results) {
  if (!mapInstance || !mapInstance.getSource('results')) return;

  const features = results
    .filter((r) => r.bbox)
    .map((r) => ({
      type: 'Feature',
      properties: { name: r.serviceIdentifier || r.name || r.url },
      geometry: {
        type: 'Polygon',
        coordinates: [[
          [r.bbox.xmin, r.bbox.ymin],
          [r.bbox.xmax, r.bbox.ymin],
          [r.bbox.xmax, r.bbox.ymax],
          [r.bbox.xmin, r.bbox.ymax],
          [r.bbox.xmin, r.bbox.ymin]
        ]]
      }
    }));

  mapInstance.getSource('results').setData({ type: 'FeatureCollection', features });
}

function currentBounds() {
  const b = mapInstance.getBounds();
  return { xmin: b.getWest(), ymin: b.getSouth(), xmax: b.getEast(), ymax: b.getNorth() };
}

function emptyFeatureCollection() {
  return { type: 'FeatureCollection', features: [] };
}

function updateSearchAreaButtonVisibility() {
  const btn = document.getElementById('searchThisArea');
  if (!lastSearchedBounds) {
    btn.hidden = true;
    return;
  }
  const b = currentBounds();
  const moved = Math.abs(b.xmin - lastSearchedBounds.xmin) > 0.001 ||
    Math.abs(b.ymin - lastSearchedBounds.ymin) > 0.001 ||
    Math.abs(b.xmax - lastSearchedBounds.xmax) > 0.001 ||
    Math.abs(b.ymax - lastSearchedBounds.ymax) > 0.001;
  btn.hidden = !moved;
}
```

If, when verifying in Step 7 below, `maplibregl.Map`'s constructor, `getBounds()`, `NavigationControl`, or the GeoJSON source/layer API don't behave exactly as written here (MapLibre GL JS's API is stable and this code follows its documented patterns, but verify against the real loaded library rather than assuming) — fix forward based on what you observe in the browser console/network tab, and note what changed in your report.

- [ ] **Step 4: Update `public/js/api.js`**

Replace the `searchServices` function with:

```js
export function searchServices(query, types, bbox) {
  const params = new URLSearchParams();
  if (query) params.set('q', query);
  if (types.length > 0) params.set('type', types.join(','));
  if (bbox) params.set('bbox', `${bbox.xmin},${bbox.ymin},${bbox.xmax},${bbox.ymax}`);
  return request(`/api/search?${params.toString()}`);
}
```

- [ ] **Step 5: Update `public/js/search.js`**

Add the import:

```js
import { renderFootprints, markSearchedBounds } from './map.js';
```

Add a module-level `activeBbox` variable near the existing `debounceTimer`:

```js
let activeBbox = null;
```

Add a new exported function (for `main.js` to wire up to the map's callback):

```js
export function setActiveBboxAndSearch(bbox) {
  activeBbox = bbox;
  markSearchedBounds(bbox);
  runSearch();
}
```

Change `runSearch` from:

```js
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
```

to:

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

- [ ] **Step 6: Update `public/js/main.js`**

Add the import:

```js
import { initMap } from './map.js';
import { setActiveBboxAndSearch } from './search.js';
```

(`search.js` is likely already imported for `initSearchView` — add `setActiveBboxAndSearch` to that existing import line rather than duplicating the import statement.)

In the `DOMContentLoaded` handler, add a call to `initMap` alongside the existing `initSearchView()`/`initManageView()` calls:

```js
  initMap('resultsMap', setActiveBboxAndSearch);
```

- [ ] **Step 7: Verify manually**

Run: `export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && npm run dev`

1. Confirm `curl -s http://localhost:PORT/ | grep maplibre` shows the CDN tags present in the served HTML.
2. Confirm `curl -s http://localhost:PORT/js/map.js` returns the file with no syntax errors (`node --check` the file locally as a syntax sanity check: `export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH" && node --check public/js/map.js`).
3. Submit a real ArcGIS catalog URL via the Manage view (e.g. `https://sawyergis2.sawyercountygov.org/server/rest/services`, already used in prior verification of this project) and let it crawl.
4. Once crawled, query `GET /api/services/:id` for one of its services (or query D1 directly) to confirm `bbox_xmin` etc. are now populated (non-null) for at least one service — this proves Tasks 3/4/6's reprojection pipeline actually works end-to-end against a real service, not just against mocks.
5. Hit `GET /api/search?q=waterbodies` and confirm the response now includes a `bbox` field with real WGS84-range coordinates (roughly -92 to -90 longitude, 45 to 46 latitude for this Wisconsin county).
6. Hit `GET /api/search?bbox=-92,45,-90,46` (no `q`) and confirm it returns results without needing a text query.
7. If a browser or browser-automation tool is available in your environment, load the page and confirm the map renders with an OSM basemap, panning/zooming reveals the "Search this area" button, and clicking it re-triggers a search. If no such tool is available, state that explicitly in your report — do not claim visual verification you didn't do (curl + `node --check` + the live API checks above are the fallback, same pattern used for the original frontend rebuild).

- [ ] **Step 8: Commit**

```bash
git add public/index.html public/styles.css public/js/api.js public/js/search.js public/js/main.js public/js/map.js
git commit -m "Add a MapLibre-based location filter to the Search view"
```
