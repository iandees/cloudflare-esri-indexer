import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:workers';

describe('test harness', () => {
  it('has a migrated DB binding', async () => {
    const result = await env.DB.prepare('SELECT 1 AS one').first();
    expect(result.one).toBe(1);
  });

  it('has the servers table', async () => {
    const result = await env.DB
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='servers'")
      .first();
    expect(result.name).toBe('servers');
  });
});
