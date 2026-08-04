import proj4 from 'proj4';

const GEOGRAPHIC_WKIDS = new Set([4326, 4269]);
const FETCH_TIMEOUT_MS = 5000;

// We deliberately do NOT register defs with proj4.defs(`EPSG:${wkid}`) or
// check that registry as a cache. proj4 has built-in auto-recognition for
// some EPSG codes (e.g. EPSG:326xx UTM zones), so proj4.defs('EPSG:32615')
// returns truthy even when we've never registered it ourselves — that
// collision would short-circuit our D1 cache and epsg.io fetch entirely.
// D1 (queried at most once per wkid per isolate, see defCache below) is the
// single source of truth for caching; we pass raw proj4 def strings directly
// to proj4() rather than names, which avoids the global registry altogether.

// Per-isolate in-memory cache, keyed by wkid, storing a Promise<string|null>.
// Collapses concurrent lookups for the same wkid (very common — a crawl's
// layers usually share one wkid) into a single D1 read / epsg.io fetch,
// instead of one D1 round trip per layer and a thundering herd against
// epsg.io on a cold cache. Exported reset hook is for tests only.
const defCache = new Map();

export function _clearProjDefCacheForTests() {
  defCache.clear();
}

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
  if (defCache.has(wkid)) {
    return defCache.get(wkid);
  }

  const promise = loadProjDef(db, wkid);
  defCache.set(wkid, promise);
  return promise;
}

async function loadProjDef(db, wkid) {
  let cached;
  try {
    cached = await db.prepare('SELECT proj4_def FROM epsg_defs WHERE wkid = ?1').bind(wkid).first();
  } catch {
    cached = null;
  }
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

  try {
    await db.prepare(
      'INSERT INTO epsg_defs (wkid, proj4_def, fetched_at) VALUES (?1, ?2, ?3) ON CONFLICT(wkid) DO NOTHING'
    ).bind(wkid, defString, new Date().toISOString()).run();
  } catch {
    // Non-fatal — we still have the resolved def for this call, we just
    // failed to persist it. A later crawl (fresh isolate) will re-fetch.
  }

  return defString;
}
