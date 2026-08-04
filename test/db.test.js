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
