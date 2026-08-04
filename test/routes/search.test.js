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
    expect(body[0].layerCount).toBe(1);
    expect(body[0].sampleLayerNames).toEqual(['Parcel Boundaries']);
  });

  it('applies the type filter', async () => {
    await seedService();
    const res = await searchRouter.request('/search?q=Parcel&type=featureserver', {}, env);
    expect(await res.json()).toEqual([]);
  });
});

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
