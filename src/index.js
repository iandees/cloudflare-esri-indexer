import { Hono } from 'hono';
import { cors } from 'hono/cors';
import serversRouter from './routes/servers.js';
import searchRouter from './routes/search.js';
import { crawlServer } from './crawler.js';

const app = new Hono();

app.use('/api/*', cors());
app.route('/api', serversRouter);
app.route('/api', searchRouter);

export default {
  fetch: app.fetch,

  async queue(batch, env) {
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
