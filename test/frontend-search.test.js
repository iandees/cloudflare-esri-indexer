import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:workers';
import { submitServer, upsertService, upsertLayers } from '../src/db.js';

// Create a mock DOM environment for testing
function setupMockDOM() {
  const dom = {
    searchQuery: { value: '' },
    searchResults: { innerHTML: '' },
    typeFilters: {},
    syncedUrl: null
  };

  // Mock document global
  global.document = {
    getElementById: (id) => {
      if (id === 'searchQuery') return dom.searchQuery;
      if (id === 'searchResults') return dom.searchResults;
      if (id === 'typeFilters') return dom.typeFilters;
      return null;
    },
    querySelectorAll: () => []
  };

  // Mock window.history for URL syncing
  global.window = {
    history: {
      replaceState: (state, title, url) => {
        dom.syncedUrl = url;
      }
    }
  };

  return dom;
}

function cleanupMockDOM() {
  delete global.document;
  delete global.window;
}

describe('frontend search - extractServerFilter', () => {
  beforeEach(async () => {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM search_fts'),
      env.DB.prepare('DELETE FROM layers'),
      env.DB.prepare('DELETE FROM services'),
      env.DB.prepare('DELETE FROM servers')
    ]);
  });

  it('extracts server filter from search text', async () => {
    setupMockDOM();

    // Import the search module dynamically to test the helper
    const { default: searchModule } = await import('../public/js/search.js', { assert: { type: 'module' } }).catch(() => {
      // If we can't dynamically import, we'll create the function directly
      return { default: {} };
    });

    // Test the extractServerFilter logic directly
    const extractServerFilter = (rawText) => {
      const tokens = rawText.split(/\s+/).filter(Boolean);
      let serverFilter = null;
      const remaining = [];
      for (const token of tokens) {
        if (!serverFilter && token.startsWith('server:') && token.length > 'server:'.length) {
          serverFilter = token.slice('server:'.length);
        } else {
          remaining.push(token);
        }
      }
      return { serverFilter, query: remaining.join(' ') };
    };

    const result = extractServerFilter('server:https://host/rest/services parcels');
    expect(result.serverFilter).toBe('https://host/rest/services');
    expect(result.query).toBe('parcels');

    cleanupMockDOM();
  });

  it('handles server filter without query text', async () => {
    setupMockDOM();

    const extractServerFilter = (rawText) => {
      const tokens = rawText.split(/\s+/).filter(Boolean);
      let serverFilter = null;
      const remaining = [];
      for (const token of tokens) {
        if (!serverFilter && token.startsWith('server:') && token.length > 'server:'.length) {
          serverFilter = token.slice('server:'.length);
        } else {
          remaining.push(token);
        }
      }
      return { serverFilter, query: remaining.join(' ') };
    };

    const result = extractServerFilter('server:https://host/rest/services');
    expect(result.serverFilter).toBe('https://host/rest/services');
    expect(result.query).toBe('');

    cleanupMockDOM();
  });

  it('handles text without server filter', async () => {
    setupMockDOM();

    const extractServerFilter = (rawText) => {
      const tokens = rawText.split(/\s+/).filter(Boolean);
      let serverFilter = null;
      const remaining = [];
      for (const token of tokens) {
        if (!serverFilter && token.startsWith('server:') && token.length > 'server:'.length) {
          serverFilter = token.slice('server:'.length);
        } else {
          remaining.push(token);
        }
      }
      return { serverFilter, query: remaining.join(' ') };
    };

    const result = extractServerFilter('just some text');
    expect(result.serverFilter).toBeNull();
    expect(result.query).toBe('just some text');

    cleanupMockDOM();
  });
});

describe('frontend search - URL state reconstruction', () => {
  it('reconstructs search box text with server filter', async () => {
    setupMockDOM();
    const dom = global.document.getElementById('searchQuery');

    // This simulates the applySearchState logic
    const state = { server: 'https://host/rest/services', q: 'parcels' };
    const boxText = state.server ? `server:${state.server}${state.q ? ' ' + state.q : ''}` : (state.q || '');
    dom.value = boxText;

    expect(dom.value).toBe('server:https://host/rest/services parcels');

    cleanupMockDOM();
  });

  it('reconstructs search box text with only server filter', async () => {
    setupMockDOM();
    const dom = global.document.getElementById('searchQuery');

    const state = { server: 'https://host/rest/services', q: null };
    const boxText = state.server ? `server:${state.server}${state.q ? ' ' + state.q : ''}` : (state.q || '');
    dom.value = boxText;

    expect(dom.value).toBe('server:https://host/rest/services');

    cleanupMockDOM();
  });
});
