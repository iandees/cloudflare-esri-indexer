import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { env } from 'cloudflare:workers';
import { reprojectExtentToWgs84, _clearProjDefCacheForTests } from '../src/reproject.js';

const UTM15N_WKID = 32615;
const UTM15N_DEF = '+proj=utm +zone=15 +datum=WGS84 +units=m +no_defs';

beforeEach(async () => {
  await env.DB.prepare('DELETE FROM epsg_defs').run();
  _clearProjDefCacheForTests();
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
