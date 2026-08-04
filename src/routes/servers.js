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
