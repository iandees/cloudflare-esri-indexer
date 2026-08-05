import { describe, it, expect, vi, beforeEach } from 'vitest';
import { env } from 'cloudflare:workers';
import * as crawlerModule from '../src/crawler.js';
import { submitServer, getServer } from '../src/db.js';
import worker from '../src/index.js';

beforeEach(async () => {
  vi.restoreAllMocks();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM search_fts'),
    env.DB.prepare('DELETE FROM layers'),
    env.DB.prepare('DELETE FROM services'),
    env.DB.prepare('DELETE FROM servers')
  ]);
});

function makeMessage(body) {
  return { body, ack: vi.fn(), retry: vi.fn() };
}

describe('queue consumer', () => {
  it('crawls the server for each message and acks on success', async () => {
    const crawlServer = vi.spyOn(crawlerModule, 'crawlServer').mockResolvedValue(undefined);
    const message = makeMessage({ serverId: 1, baseUrl: 'https://host/rest/services/Foo/MapServer' });

    await worker.queue({ messages: [message] }, { DB: {} });

    expect(crawlServer).toHaveBeenCalledWith({ DB: {} }, 1, 'https://host/rest/services/Foo/MapServer');
    expect(message.ack).toHaveBeenCalled();
    expect(message.retry).not.toHaveBeenCalled();
  });

  it('retries the message if crawlServer throws unexpectedly', async () => {
    vi.spyOn(crawlerModule, 'crawlServer').mockRejectedValue(new Error('D1 unavailable'));
    const message = makeMessage({ serverId: 1, baseUrl: 'https://host/rest/services/Foo/MapServer' });

    await worker.queue({ messages: [message] }, { DB: {} });

    expect(message.retry).toHaveBeenCalled();
    expect(message.ack).not.toHaveBeenCalled();
  });
});

describe('dead-letter queue consumer', () => {
  it('marks the server as error and acks, instead of leaving it stuck', async () => {
    const { id } = await submitServer(env.DB, 'https://host/rest/services', '2026-01-01T00:00:00Z');
    const message = makeMessage({ serverId: id, baseUrl: 'https://host/rest/services' });

    await worker.queue({ queue: 'arcgis-dlq', messages: [message] }, env);

    expect(message.ack).toHaveBeenCalled();
    expect(message.retry).not.toHaveBeenCalled();
    const server = await getServer(env.DB, id);
    expect(server.status).toBe('error');
    expect(server.error).toMatch(/dead-letter/i);
  });

  it('still acks even if the status write itself fails', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { id } = await submitServer(env.DB, 'https://host/rest/services', '2026-01-01T00:00:00Z');
    const message = makeMessage({ serverId: id, baseUrl: 'https://host/rest/services' });
    const brokenDb = { prepare: () => { throw new Error('D1 unavailable'); } };

    await expect(worker.queue({ queue: 'arcgis-dlq', messages: [message] }, { DB: brokenDb })).resolves.not.toThrow();

    expect(message.ack).toHaveBeenCalled();
    expect(message.retry).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalled();
    // The row is untouched (still 'queued') — DLQ messages are dropped, not retried, on this
    // path, so a truly broken D1 won't loop forever; the row stays visibly stuck for a human
    // to investigate rather than being silently misreported.
    const server = await getServer(env.DB, id);
    expect(server.status).toBe('queued');
  });
});
