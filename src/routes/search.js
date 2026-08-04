import { Hono } from 'hono';
import { search, getServiceWithLayers, getStats } from '../db.js';

const router = new Hono();

router.get('/search', async (c) => {
  const query = c.req.query('q');
  const typeParam = c.req.query('type');
  const typeFilter = typeParam ? typeParam.split(',').map((t) => t.trim().toLowerCase()) : null;

  if (!query) {
    return c.json([]);
  }

  const results = await search(c.env.DB, query, typeFilter);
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
