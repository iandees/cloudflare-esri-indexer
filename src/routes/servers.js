import { Hono } from 'hono';
import { submitServer, listServers, retryServer, getServer, updateServerStatus } from '../db.js';
import { getArcGISBaseUrl } from '../arcgis.js';

const router = new Hono();

function isValidArcGISUrl(url) {
  return typeof url === 'string' && url.startsWith('http') && url.includes('/rest/services');
}

function parseSubmittedLine(rawLine) {
  const line = String(rawLine).trim();
  const pipeIndex = line.indexOf('|');
  if (pipeIndex === -1) {
    return { url: line, name: null };
  }
  const url = line.slice(0, pipeIndex).trim();
  const name = line.slice(pipeIndex + 1).trim() || null;
  return { url, name };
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
    const { url, name } = parseSubmittedLine(rawUrl);

    if (!isValidArcGISUrl(url)) {
      results.push({ url, status: 'invalid' });
      continue;
    }

    const resolvedUrl = getArcGISBaseUrl(url) || url;

    const { id, status } = await submitServer(c.env.DB, resolvedUrl, submittedAt, name);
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
  try {
    await c.env.ARCGIS_QUEUE.send({ serverId: id, baseUrl: server.base_url });
  } catch (err) {
    await updateServerStatus(c.env.DB, id, {
      status: 'error',
      error: 'Failed to enqueue crawl: ' + (err.message || String(err))
    });
    return c.json(await getServer(c.env.DB, id));
  }
  return c.json(updated);
});

export default router;
