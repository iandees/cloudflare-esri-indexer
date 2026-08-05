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
  getStats,
  getServerErrors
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

  it('paginates every row exactly once when a batch submission ties submitted_at', async () => {
    // Simulates POST /servers computing a single submittedAt for an entire batch: many rows
    // share a byte-identical timestamp, so ORDER BY submitted_at DESC alone is not a total
    // order. Paging must still return every row exactly once, with no duplicates or gaps.
    const sharedSubmittedAt = '2026-01-01T00:00:00Z';
    const submittedIds = [];
    for (let i = 0; i < 7; i++) {
      const { id } = await submitServer(env.DB, `https://batch-${i}/rest/services`, sharedSubmittedAt);
      submittedIds.push(id);
    }

    const pageSize = 3;
    const seenIds = [];
    const totalPages = Math.ceil(submittedIds.length / pageSize);
    for (let page = 1; page <= totalPages; page++) {
      const result = await listServers(env.DB, { page, pageSize });
      for (const server of result.servers) {
        seenIds.push(server.id);
      }
    }

    expect(seenIds).toHaveLength(submittedIds.length);
    expect(new Set(seenIds).size).toBe(submittedIds.length);
    expect([...seenIds].sort((a, b) => a - b)).toEqual([...submittedIds].sort((a, b) => a - b));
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
    expect(byLayerName[0].layerCount).toBe(1);
    expect(byLayerName[0].sampleLayerNames).toEqual(['DBO.Waterbodies24k']);

    const byKeyword = await search(env.DB, 'Hydrology', null);
    expect(byKeyword).toHaveLength(1);
  });

  it('reports layerCount and a capped sampleLayerNames independent of what matched the query', async () => {
    const { id: serverId } = await submitServer(env.DB, 'https://host/rest/services', '2026-01-01T00:00:00Z');
    const serviceId = await upsertService(env.DB, {
      serverId, url: 'https://host/rest/services/ManyLayers/MapServer', name: 'ManyLayers',
      mapname: 'ManyLayers', serviceIdentifier: 'ManyLayers', serviceType: 'MapServer',
      description: '', serviceDescription: '', docTitle: null, docSubject: null,
      docCategory: null, docKeywords: null, currentVersion: '12', capabilities: '',
      spatialReference: null, extent: null, authRequired: false, indexedAt: '2026-01-01T02:00:00Z'
    });

    await upsertLayers(env.DB, serviceId, Array.from({ length: 7 }, (_, i) => ({
      layerId: i, name: `Layer ${i}`, layerType: 'Feature Layer', geometryType: 'esriGeometryPoint',
      description: '', displayField: null, minScale: 0, maxScale: 0, parentLayerId: null, fields: []
    })));

    // No query text matches any layer/service text, but bbox/server-only branch should still
    // report layer counts and samples for every result.
    const noQueryResults = await search(env.DB, null, null, null, 'https://host/rest/services');
    expect(noQueryResults).toHaveLength(1);
    expect(noQueryResults[0].matchingLayers).toEqual([]);
    expect(noQueryResults[0].layerCount).toBe(7);
    expect(noQueryResults[0].sampleLayerNames).toEqual(['Layer 0', 'Layer 1', 'Layer 2', 'Layer 3', 'Layer 4']);

    // Query branch: search text matches the service (via serviceIdentifier), not any layer.
    const queryResults = await search(env.DB, 'ManyLayers', null);
    expect(queryResults).toHaveLength(1);
    expect(queryResults[0].matchingLayers).toEqual([]);
    expect(queryResults[0].layerCount).toBe(7);
    expect(queryResults[0].sampleLayerNames).toEqual(['Layer 0', 'Layer 1', 'Layer 2', 'Layer 3', 'Layer 4']);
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

  it('removes a layer from layers and search_fts when it disappears on re-crawl', async () => {
    const { id: serverId } = await submitServer(env.DB, 'https://host/rest/services', '2026-01-01T00:00:00Z');
    const serviceId = await upsertService(env.DB, {
      serverId, url: 'https://host/rest/services/Bar/MapServer', name: 'Bar',
      mapname: 'Bar', serviceIdentifier: 'Bar', serviceType: 'MapServer',
      description: '', serviceDescription: '', docTitle: null, docSubject: null,
      docCategory: null, docKeywords: null, currentVersion: '12', capabilities: '',
      spatialReference: null, extent: null, authRequired: false, indexedAt: '2026-01-01T02:00:00Z'
    });

    await upsertLayers(env.DB, serviceId, [{
      layerId: 0, name: 'Layer 0', layerType: 'Feature Layer', geometryType: 'esriGeometryPoint',
      description: '', displayField: null, minScale: 0, maxScale: 0, parentLayerId: null, fields: []
    }, {
      layerId: 1, name: 'Layer 1', layerType: 'Feature Layer', geometryType: 'esriGeometryPoint',
      description: '', displayField: null, minScale: 0, maxScale: 0, parentLayerId: null, fields: []
    }]);

    const layerCountBefore = await env.DB.prepare(
      'SELECT COUNT(*) AS n FROM layers WHERE service_id = ?1 AND layer_id = ?2'
    ).bind(serviceId, 1).first();
    const ftsCountBefore = await env.DB.prepare(
      'SELECT COUNT(*) AS n FROM search_fts WHERE service_id = ?1 AND layer_id = ?2'
    ).bind(serviceId, 1).first();
    expect(layerCountBefore.n).toBe(1);
    expect(ftsCountBefore.n).toBe(1);

    // Re-crawl: layer 1 no longer present upstream.
    await upsertLayers(env.DB, serviceId, [{
      layerId: 0, name: 'Layer 0', layerType: 'Feature Layer', geometryType: 'esriGeometryPoint',
      description: '', displayField: null, minScale: 0, maxScale: 0, parentLayerId: null, fields: []
    }]);

    const layerCountAfter = await env.DB.prepare(
      'SELECT COUNT(*) AS n FROM layers WHERE service_id = ?1 AND layer_id = ?2'
    ).bind(serviceId, 1).first();
    const ftsCountAfter = await env.DB.prepare(
      'SELECT COUNT(*) AS n FROM search_fts WHERE service_id = ?1 AND layer_id = ?2'
    ).bind(serviceId, 1).first();
    expect(layerCountAfter.n).toBe(0);
    expect(ftsCountAfter.n).toBe(0);

    // Layer 0 should still be present.
    const remainingLayer = await env.DB.prepare(
      'SELECT COUNT(*) AS n FROM layers WHERE service_id = ?1 AND layer_id = ?2'
    ).bind(serviceId, 0).first();
    expect(remainingLayer.n).toBe(1);
  });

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

  it('does not match a service bbox that overlaps but is not fully contained by the query bbox', async () => {
    const { id: serverId } = await submitServer(env.DB, 'https://host/rest/services', '2026-01-01T00:00:00Z');

    const hugeId = await upsertService(env.DB, {
      serverId, url: 'https://host/rest/services/Nationwide/MapServer', name: 'Nationwide',
      mapname: 'Nationwide', serviceIdentifier: 'Nationwide', serviceType: 'MapServer',
      description: '', serviceDescription: '', docTitle: null, docSubject: null,
      docCategory: null, docKeywords: null, currentVersion: '12', capabilities: '',
      spatialReference: null, extent: null, authRequired: false, indexedAt: '2026-01-01T02:00:00Z'
    });
    // This service's bbox spans a huge area that overlaps the query bbox below but is not
    // contained by it (it's a superset). Under old "intersects" semantics this would match;
    // under "contains" semantics it must not.
    await upsertLayers(env.DB, hugeId, [{
      layerId: 0, name: 'L', layerType: 'Feature Layer', geometryType: 'esriGeometryPolygon',
      description: '', displayField: null, minScale: 0, maxScale: 0, parentLayerId: null, fields: [],
      extent: null, bbox: { xmin: -125, ymin: 25, xmax: -65, ymax: 49 }
    }]);

    const results = await search(env.DB, null, null, { xmin: -94, ymin: 44, xmax: -93, ymax: 46 });
    expect(results).toHaveLength(0);
  });

  it('matches a service bbox that exactly equals the query bbox', async () => {
    const { id: serverId } = await submitServer(env.DB, 'https://host/rest/services', '2026-01-01T00:00:00Z');

    const exactId = await upsertService(env.DB, {
      serverId, url: 'https://host/rest/services/Exact/MapServer', name: 'Exact',
      mapname: 'Exact', serviceIdentifier: 'Exact', serviceType: 'MapServer',
      description: '', serviceDescription: '', docTitle: null, docSubject: null,
      docCategory: null, docKeywords: null, currentVersion: '12', capabilities: '',
      spatialReference: null, extent: null, authRequired: false, indexedAt: '2026-01-01T02:00:00Z'
    });
    await upsertLayers(env.DB, exactId, [{
      layerId: 0, name: 'L', layerType: 'Feature Layer', geometryType: 'esriGeometryPoint',
      description: '', displayField: null, minScale: 0, maxScale: 0, parentLayerId: null, fields: [],
      extent: null, bbox: { xmin: -93.4, ymin: 44.9, xmax: -93.3, ymax: 45.0 }
    }]);

    const results = await search(env.DB, null, null, { xmin: -93.4, ymin: 44.9, xmax: -93.3, ymax: 45.0 });
    expect(results).toHaveLength(1);
    expect(results[0].url).toBe('https://host/rest/services/Exact/MapServer');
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
