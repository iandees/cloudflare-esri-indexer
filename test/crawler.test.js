import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as arcgisModule from '../src/arcgis.js';
import * as dbModule from '../src/db.js';
import * as reprojectModule from '../src/reproject.js';
import { crawlServer } from '../src/crawler.js';

const env = { DB: {} };
const ROOT = 'https://host/rest/services';

// `vi.mock()` doesn't intercept modules that are part of the wrangler `main`
// entry-point's module graph under @cloudflare/vitest-pool-workers (src/crawler.js
// is now reachable from src/index.js). Spying on the live module namespace object
// works instead, since ES module bindings are shared/live across import sites.
let fetchArcGISJson, updateServerStatus, upsertService, upsertLayers, reprojectExtentToWgs84;

beforeEach(() => {
  vi.restoreAllMocks();
  fetchArcGISJson = vi.spyOn(arcgisModule, 'fetchArcGISJson');
  updateServerStatus = vi.spyOn(dbModule, 'updateServerStatus').mockResolvedValue(undefined);
  upsertService = vi.spyOn(dbModule, 'upsertService').mockResolvedValue(1);
  upsertLayers = vi.spyOn(dbModule, 'upsertLayers').mockResolvedValue(undefined);
  reprojectExtentToWgs84 = vi.spyOn(reprojectModule, 'reprojectExtentToWgs84').mockResolvedValue(null);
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
