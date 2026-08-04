import {
  fetchArcGISJson, isCatalogUrl, getServiceIdentifier, getServiceTypeFromUrl,
  buildServiceUrl, normalizeParentLayerId, isAuthRequiredError
} from './arcgis.js';
import { mapWithConcurrency } from './concurrency.js';
import { updateServerStatus, upsertService, upsertLayers } from './db.js';
import { reprojectExtentToWgs84 } from './reproject.js';

const LAYER_CONCURRENCY = 12;
const SERVICE_CONCURRENCY = 6;

export async function crawlServer(env, serverId, baseUrl) {
  await updateServerStatus(env.DB, serverId, { status: 'crawling' });

  const crawlErrors = [];
  let serviceCount = 0;

  try {
    if (isCatalogUrl(baseUrl)) {
      const catalogJson = await fetchArcGISJson(baseUrl);
      serviceCount = await crawlCatalogContents(env, serverId, catalogJson, baseUrl, baseUrl, crawlErrors);
    } else {
      await crawlService(env, serverId, baseUrl, crawlErrors, true);
      serviceCount = 1;
    }

    await updateServerStatus(env.DB, serverId, {
      status: 'done',
      crawlErrors,
      lastCrawledAt: new Date().toISOString(),
      serviceCount
    });
  } catch (err) {
    await updateServerStatus(env.DB, serverId, {
      status: 'error',
      error: err.message || String(err),
      crawlErrors,
      lastCrawledAt: new Date().toISOString(),
      serviceCount
    });
  }
}

async function crawlCatalogContents(env, serverId, catalogJson, catalogUrl, rootUrl, crawlErrors) {
  let count = 0;

  const services = catalogJson.services || [];
  await mapWithConcurrency(services, SERVICE_CONCURRENCY, async (service) => {
    const serviceUrl = buildServiceUrl(rootUrl, service.name, service.type);
    const ok = await crawlService(env, serverId, serviceUrl, crawlErrors, false);
    if (ok) count++;
  });

  const folders = catalogJson.folders || [];
  for (const folder of folders) {
    const folderUrl = catalogUrl.replace(/\/$/, '') + '/' + folder;
    try {
      const folderJson = await fetchArcGISJson(folderUrl);
      count += await crawlCatalogContents(env, serverId, folderJson, folderUrl, rootUrl, crawlErrors);
    } catch (err) {
      crawlErrors.push({ url: folderUrl, reason: err.message });
    }
  }

  return count;
}

async function crawlService(env, serverId, serviceUrl, crawlErrors, isRoot) {
  let serviceJson;
  try {
    serviceJson = await fetchArcGISJson(serviceUrl);
  } catch (err) {
    if (isRoot) throw err;
    crawlErrors.push({ url: serviceUrl, reason: err.message });
    return false;
  }

  const authRequired = isAuthRequiredError(serviceJson);

  const serviceId = await upsertService(env.DB, {
    serverId,
    url: serviceUrl,
    name: serviceJson.mapName || serviceJson.serviceName || 'Unnamed Service',
    mapname: serviceJson.mapName || null,
    serviceIdentifier: getServiceIdentifier(serviceUrl),
    serviceType: getServiceTypeFromUrl(serviceUrl),
    description: serviceJson.description || '',
    serviceDescription: serviceJson.serviceDescription || '',
    docTitle: serviceJson.documentInfo?.Title || null,
    docSubject: serviceJson.documentInfo?.Subject || null,
    docCategory: serviceJson.documentInfo?.Category || null,
    docKeywords: serviceJson.documentInfo?.Keywords || null,
    currentVersion: serviceJson.currentVersion != null ? String(serviceJson.currentVersion) : null,
    capabilities: serviceJson.capabilities || null,
    spatialReference: serviceJson.spatialReference || null,
    extent: serviceJson.fullExtent || serviceJson.initialExtent || null,
    authRequired,
    indexedAt: new Date().toISOString()
  });

  if (authRequired) {
    return true;
  }

  const layerDefs = [
    ...(serviceJson.layers || []).map((l) => ({ ...l, isTable: false })),
    ...(serviceJson.tables || []).map((l) => ({ ...l, isTable: true }))
  ];

  const layers = await mapWithConcurrency(layerDefs, LAYER_CONCURRENCY, (layerDef) =>
    fetchLayerDetail(env, serviceUrl, layerDef, crawlErrors)
  );

  await upsertLayers(env.DB, serviceId, layers);
  return true;
}

async function fetchLayerDetail(env, serviceUrl, layerDef, crawlErrors) {
  const layerUrl = serviceUrl.replace(/\/$/, '') + '/' + layerDef.id;
  let detail = {};

  try {
    detail = await fetchArcGISJson(layerUrl);
  } catch (err) {
    crawlErrors.push({ url: layerUrl, reason: err.message });
  }

  const extent = isFiniteExtent(detail.extent) ? {
    xmin: detail.extent.xmin, ymin: detail.extent.ymin,
    xmax: detail.extent.xmax, ymax: detail.extent.ymax
  } : null;

  const wkid = detail.extent?.spatialReference?.wkid || detail.extent?.spatialReference?.latestWkid || null;
  const bbox = extent && wkid ? await reprojectExtentToWgs84(env.DB, wkid, extent) : null;

  return {
    layerId: layerDef.id,
    name: layerDef.name || detail.name || (layerDef.isTable ? `Table ${layerDef.id}` : `Layer ${layerDef.id}`),
    layerType: detail.type || (layerDef.isTable ? 'Table' : 'Feature Layer'),
    geometryType: detail.geometryType || null,
    description: detail.description || '',
    displayField: detail.displayField || null,
    minScale: layerDef.minScale ?? detail.minScale ?? null,
    maxScale: layerDef.maxScale ?? detail.maxScale ?? null,
    parentLayerId: normalizeParentLayerId(detail),
    fields: (detail.fields || []).map((f) => ({ name: f.name, type: f.type, alias: f.alias, length: f.length })),
    extent,
    bbox
  };
}

function isFiniteExtent(extent) {
  if (!extent) return false;
  return [extent.xmin, extent.ymin, extent.xmax, extent.ymax]
    .every((v) => typeof v === 'number' && Number.isFinite(v));
}
