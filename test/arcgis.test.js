import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  getServiceIdentifier,
  getServiceTypeFromUrl,
  isCatalogUrl,
  buildServiceUrl,
  normalizeParentLayerId,
  isAuthRequiredError,
  fetchArcGISJson,
  getArcGISBaseUrl
} from '../src/arcgis.js';

const ROOT = 'https://sawyergis2.sawyercountygov.org/server/rest/services';

describe('getServiceIdentifier', () => {
  it('extracts the service name from a MapServer URL', () => {
    expect(getServiceIdentifier(`${ROOT}/Political_Boundaries/MapServer`)).toBe('Political_Boundaries');
  });

  it('returns null for a catalog root URL', () => {
    expect(getServiceIdentifier(ROOT)).toBe(null);
  });
});

describe('getServiceTypeFromUrl', () => {
  it('extracts the service type', () => {
    expect(getServiceTypeFromUrl(`${ROOT}/WaterbodiesCollection/MapServer`)).toBe('MapServer');
  });

  it('returns Unknown when no service type is present', () => {
    expect(getServiceTypeFromUrl(ROOT)).toBe('Unknown');
  });
});

describe('isCatalogUrl', () => {
  it('treats the root services URL as a catalog', () => {
    expect(isCatalogUrl(ROOT)).toBe(true);
  });

  it('treats a folder URL as a catalog', () => {
    expect(isCatalogUrl(`${ROOT}/Utilities`)).toBe(true);
  });

  it('treats a service URL with a service type as not a catalog', () => {
    expect(isCatalogUrl(`${ROOT}/Political_Boundaries/MapServer`)).toBe(false);
  });
});

describe('buildServiceUrl', () => {
  it('joins root, name, and type', () => {
    expect(buildServiceUrl(ROOT, 'Political_Boundaries', 'MapServer'))
      .toBe(`${ROOT}/Political_Boundaries/MapServer`);
  });

  it('omits the type segment when type is falsy', () => {
    expect(buildServiceUrl(ROOT, 'Political_Boundaries', null)).toBe(`${ROOT}/Political_Boundaries`);
  });
});

describe('normalizeParentLayerId', () => {
  it('reads the modern parentLayer.id shape', () => {
    expect(normalizeParentLayerId({ parentLayer: { id: 3 } })).toBe(3);
  });

  it('falls back to the legacy parentLayerId field', () => {
    expect(normalizeParentLayerId({ parentLayerId: 2 })).toBe(2);
  });

  it('treats parentLayerId of -1 as no parent', () => {
    expect(normalizeParentLayerId({ parentLayerId: -1 })).toBe(null);
  });

  it('returns null when neither field is present', () => {
    expect(normalizeParentLayerId({})).toBe(null);
  });
});

describe('isAuthRequiredError', () => {
  it('detects ArcGIS 499 Token Required errors', () => {
    expect(isAuthRequiredError({ error: { code: 499, message: 'Token Required' } })).toBe(true);
  });

  it('returns false for other error codes', () => {
    expect(isAuthRequiredError({ error: { code: 500, message: 'Server error' } })).toBe(false);
  });

  it('returns false when there is no error', () => {
    expect(isAuthRequiredError({ layers: [] })).toBe(false);
    expect(isAuthRequiredError(null)).toBe(false);
  });
});

describe('fetchArcGISJson', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('appends f=json and returns parsed JSON on success', async () => {
    fetch.mockResolvedValue({ ok: true, json: async () => ({ mapName: 'Map3' }) });

    const result = await fetchArcGISJson('https://example.com/MapServer');

    expect(fetch).toHaveBeenCalledWith(
      'https://example.com/MapServer?f=json',
      expect.objectContaining({ signal: expect.anything() })
    );
    expect(result).toEqual({ mapName: 'Map3' });
  });

  it('uses & when the URL already has a query string', async () => {
    fetch.mockResolvedValue({ ok: true, json: async () => ({}) });

    await fetchArcGISJson('https://example.com/MapServer?foo=bar');

    expect(fetch).toHaveBeenCalledWith(
      'https://example.com/MapServer?foo=bar&f=json',
      expect.anything()
    );
  });

  it('throws on a non-ok HTTP response', async () => {
    fetch.mockResolvedValue({ ok: false, status: 503 });

    await expect(fetchArcGISJson('https://example.com/MapServer')).rejects.toThrow('503');
  });

  it('throws on an ArcGIS error payload that is not auth-required', async () => {
    fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ error: { code: 500, message: 'Boom' } })
    });

    await expect(fetchArcGISJson('https://example.com/MapServer')).rejects.toThrow('Boom');
  });

  it('does not throw on an auth-required error payload — returns it', async () => {
    fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ error: { code: 499, message: 'Token Required' } })
    });

    const result = await fetchArcGISJson('https://example.com/MapServer');
    expect(result.error.code).toBe(499);
  });
});

describe('getArcGISBaseUrl', () => {
  it('returns the root unchanged for a catalog root URL', () => {
    expect(getArcGISBaseUrl(ROOT)).toBe(ROOT);
  });

  it('resolves a folder URL to the root', () => {
    expect(getArcGISBaseUrl(`${ROOT}/Utilities`)).toBe(ROOT);
  });

  it('resolves a bare service URL to the root', () => {
    expect(getArcGISBaseUrl(`${ROOT}/Political_Boundaries/MapServer`)).toBe(ROOT);
  });

  it('resolves a specific layer URL to the root', () => {
    expect(getArcGISBaseUrl(`${ROOT}/HennepinData/TRANSPORTATION/MapServer/0`)).toBe(ROOT);
  });

  it('handles a trailing slash on the root', () => {
    expect(getArcGISBaseUrl(`${ROOT}/`)).toBe(ROOT);
  });

  it('returns null when there is no /rest/services segment', () => {
    expect(getArcGISBaseUrl('https://example.com/not-arcgis')).toBe(null);
  });
});
