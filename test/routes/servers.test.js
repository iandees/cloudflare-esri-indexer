import { describe, it, expect, beforeEach, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import serversRouter from '../../src/routes/servers.js';
import { updateServerStatus } from '../../src/db.js';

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
    expect(body.results).toEqual([{ url: 'https://host/rest/services', status: 'queued' }]);
    expect(env.ARCGIS_QUEUE.send).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: 'https://host/rest/services' })
    );
  });

  it('reports a duplicate without re-enqueuing', async () => {
    const url = 'https://host/rest/services/Foo/MapServer';
    const resolvedUrl = 'https://host/rest/services';
    await serversRouter.request('/servers', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ urls: [url] })
    }, env);
    env.ARCGIS_QUEUE.send.mockClear();

    const res = await serversRouter.request('/servers', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ urls: [url] })
    }, env);

    const body = await res.json();
    expect(body.results).toEqual([{ url: resolvedUrl, status: 'duplicate' }]);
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

  it('marks the server as errored when the queue send fails, instead of leaving it stuck queued', async () => {
    env.ARCGIS_QUEUE.send.mockRejectedValueOnce(new Error('queue unavailable'));

    const res = await serversRouter.request('/servers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ urls: ['https://host/rest/services/Foo/MapServer'] })
    }, env);

    const body = await res.json();
    expect(body.results).toEqual([{ url: 'https://host/rest/services', status: 'error' }]);

    const listRes = await serversRouter.request('/servers', {}, env);
    const { servers: [server] } = await listRes.json();
    expect(server.status).toBe('error');
    expect(server.error).toContain('queue unavailable');
  });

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

  it('parses "URL | name" and stores the name', async () => {
    const res = await serversRouter.request('/servers', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ urls: ['https://host/rest/services | Example County GIS'] })
    }, env);
    const body = await res.json();
    expect(body.results).toEqual([{ url: 'https://host/rest/services', status: 'queued' }]);

    const listRes = await serversRouter.request('/servers', {}, env);
    const { servers: [server] } = await listRes.json();
    expect(server.name).toBe('Example County GIS');
  });

  it('treats a line with no "|" as having no name', async () => {
    await serversRouter.request('/servers', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ urls: ['https://host/rest/services'] })
    }, env);

    const listRes = await serversRouter.request('/servers', {}, env);
    const { servers: [server] } = await listRes.json();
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
});

describe('GET /servers', () => {
  it('lists submitted servers', async () => {
    await serversRouter.request('/servers', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ urls: ['https://host/rest/services/Foo/MapServer'] })
    }, env);

    const res = await serversRouter.request('/servers', {}, env);
    const body = await res.json();
    expect(body.servers).toHaveLength(1);
    expect(body.servers[0].base_url).toBe('https://host/rest/services');
    expect(body.page).toBe(1);
    expect(body.pageSize).toBe(50);
    expect(body.totalCount).toBe(1);
  });
});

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
    const { servers: [server] } = await listRes.json();

    env.ARCGIS_QUEUE.send.mockClear();
    const res = await serversRouter.request(`/servers/${server.id}/retry`, { method: 'POST' }, env);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('queued');
    expect(env.ARCGIS_QUEUE.send).toHaveBeenCalledWith(
      expect.objectContaining({ serverId: server.id, baseUrl: 'https://host/rest/services' })
    );
    expect(results).toBeDefined();
  });

  it('marks the server as errored when the retry queue send fails, instead of reporting success', async () => {
    const submitRes = await serversRouter.request('/servers', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ urls: ['https://host/rest/services/Foo/MapServer'] })
    }, env);
    await submitRes.json();
    const listRes = await serversRouter.request('/servers', {}, env);
    const { servers: [server] } = await listRes.json();
    expect(server.base_url).toBe('https://host/rest/services');

    env.ARCGIS_QUEUE.send.mockRejectedValueOnce(new Error('queue unavailable'));
    const res = await serversRouter.request(`/servers/${server.id}/retry`, { method: 'POST' }, env);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('error');
    expect(body.error).toContain('queue unavailable');
  });
});
