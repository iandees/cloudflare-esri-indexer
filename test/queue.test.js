import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as crawlerModule from '../src/crawler.js';
import worker from '../src/index.js';

beforeEach(() => {
  vi.restoreAllMocks();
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
