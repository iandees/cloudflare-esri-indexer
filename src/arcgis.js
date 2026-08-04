const SERVICE_TYPES = [
  'MapServer', 'FeatureServer', 'ImageServer',
  'GeocodeServer', 'NetworkServer', 'GlobeServer', 'GPServer'
];

const SERVICE_TYPE_PATTERN = SERVICE_TYPES.join('|');

export function getServiceIdentifier(url) {
  const match = url.match(new RegExp(`/rest/services/(.+?)/(${SERVICE_TYPE_PATTERN})`));
  return match ? match[1] : null;
}

export function getServiceTypeFromUrl(url) {
  const match = url.match(new RegExp(`/(${SERVICE_TYPE_PATTERN})(?:/?|$)`));
  return match ? match[1] : 'Unknown';
}

export function isCatalogUrl(url) {
  const restServicesMatch = url.match(/\/rest\/services(\/[^/]*)*\/?$/);
  if (!restServicesMatch) return false;

  const pathAfterServices = restServicesMatch[1];
  if (!pathAfterServices || pathAfterServices === '/') return true;

  return !SERVICE_TYPES.some((type) => url.includes('/' + type));
}

export function buildServiceUrl(rootUrl, serviceName, serviceType) {
  const baseUrl = rootUrl.replace(/\/$/, '');
  return baseUrl + '/' + serviceName + (serviceType ? '/' + serviceType : '');
}

export function getArcGISBaseUrl(url) {
  const match = url.match(/^(https?:\/\/[^/]+\/(?:.*\/)?rest\/services)/);
  return match ? match[1] : null;
}

export function normalizeParentLayerId(layerJson) {
  if (layerJson.parentLayer && typeof layerJson.parentLayer.id === 'number') {
    return layerJson.parentLayer.id;
  }
  if (typeof layerJson.parentLayerId === 'number' && layerJson.parentLayerId !== -1) {
    return layerJson.parentLayerId;
  }
  return null;
}

export function isAuthRequiredError(json) {
  return Boolean(json && json.error && json.error.code === 499);
}

export async function fetchArcGISJson(url, timeoutMs = 5000) {
  const separator = url.includes('?') ? '&' : '?';
  const fullUrl = url + separator + 'f=json';

  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(fullUrl, { signal: controller.signal });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} fetching ${fullUrl}`);
    }

    const json = await response.json();
    if (json.error && !isAuthRequiredError(json)) {
      throw new Error(json.error.message || 'ArcGIS service error');
    }

    return json;
  } catch (err) {
    if (err.name === 'AbortError') {
      throw new Error(`Timed out fetching ${fullUrl}`);
    }
    throw err;
  } finally {
    clearTimeout(timeoutHandle);
  }
}
