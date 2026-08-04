import { Hono } from 'hono';
import { search, getServiceWithLayers, getStats } from '../db.js';

const router = new Hono();

router.get('/search', async (c) => {
  const query = c.req.query('q');
  const typeParam = c.req.query('type');
  const typeFilter = typeParam ? typeParam.split(',').map((t) => t.trim().toLowerCase()) : null;
  const bboxParam = c.req.query('bbox');
  const serverFilter = c.req.query('server') || null;

  let bbox = null;
  if (bboxParam) {
    const parts = bboxParam.split(',').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
      return c.json({ error: 'Invalid bbox parameter, expected xmin,ymin,xmax,ymax' }, 400);
    }
    const [xmin, ymin, xmax, ymax] = parts;
    bbox = { xmin, ymin, xmax, ymax };
  }

  if (!query && !bbox && !serverFilter) {
    return c.json([]);
  }

  const results = await search(c.env.DB, query || null, typeFilter, bbox, serverFilter);
  return c.json(results);
});

router.get('/services/:id', async (c) => {
  const id = Number(c.req.param('id'));
  const service = await getServiceWithLayers(c.env.DB, id);

  if (!service) {
    return c.json({ error: 'Service not found' }, 404);
  }

  return c.json(service);
});

router.get('/stats', async (c) => {
  const stats = await getStats(c.env.DB);
  return c.json(stats);
});

export default router;
