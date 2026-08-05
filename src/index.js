import { Hono } from 'hono';
import { cors } from 'hono/cors';
import serversRouter from './routes/servers.js';
import searchRouter from './routes/search.js';
import { crawlServer } from './crawler.js';
import { updateServerStatus } from './db.js';

const app = new Hono();

app.use('/api/*', cors());
app.route('/api', serversRouter);
app.route('/api', searchRouter);

// Any unmatched /api/* request (typo'd or removed route) gets a real 404 instead of
// falling through to the SPA catch-all below, which would otherwise silently return
// index.html with a 200 for a broken API call.
app.all('/api/*', (c) => c.json({ error: 'Not found' }, 404));

// Any non-API GET request that doesn't match a static asset file falls through here.
// Defer to the ASSETS binding so the [assets] `not_found_handling = "single-page-application"`
// config in wrangler.toml can serve public/index.html for client-side routes like /manage
// or /?q=... — without this, Hono's own 404 handler would answer first and the SPA
// fallback configured in wrangler.toml would never be reached.
app.get('*', (c) => c.env.ASSETS.fetch(c.req.raw));

export default {
  fetch: app.fetch,

  async queue(batch, env) {
    // A message only reaches the dead-letter queue after exhausting max_retries on the main
    // processing queue — which, given crawlServer's own internal try/catch already reports
    // ordinary crawl failures as a 'error' status, generally means even the *status write*
    // itself kept failing (e.g. a transient D1 outage). Without this consumer, those servers
    // are left stuck at 'crawling' forever with no automatic recovery.
    if (batch.queue === 'arcgis-dlq') {
      for (const message of batch.messages) {
        try {
          const { serverId } = message.body;
          await updateServerStatus(env.DB, serverId, {
            status: 'error',
            error: 'Crawl failed after repeated retries and was moved to the dead-letter queue',
            lastCrawledAt: new Date().toISOString()
          });
        } catch (err) {
          console.error('Failed to record dead-lettered crawl:', err);
        }
        message.ack();
      }
      return;
    }

    for (const message of batch.messages) {
      try {
        const { serverId, baseUrl } = message.body;
        await crawlServer(env, serverId, baseUrl);
        message.ack();
      } catch (err) {
        console.error('Queue message failed:', err);
        message.retry();
      }
    }
  }
};
