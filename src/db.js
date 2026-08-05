function toMatchQuery(query) {
  return '"' + query.replace(/"/g, '""') + '"';
}

export async function submitServer(db, baseUrl, submittedAt, name = null) {
  const inserted = await db.prepare(
    `INSERT INTO servers (base_url, status, submitted_at, name) VALUES (?1, 'queued', ?2, ?3)
     ON CONFLICT(base_url) DO NOTHING
     RETURNING id`
  ).bind(baseUrl, submittedAt, name).first();

  if (inserted) {
    return { id: inserted.id, status: 'queued' };
  }

  const existing = await db.prepare('SELECT id FROM servers WHERE base_url = ?1').bind(baseUrl).first();
  if (name) {
    await db.prepare('UPDATE servers SET name = ?1 WHERE id = ?2').bind(name, existing.id).run();
  }
  return { id: existing.id, status: 'duplicate' };
}

export async function listServers(db, { page = 1, pageSize = 50 } = {}) {
  const { count: totalCount } = await db.prepare('SELECT COUNT(*) AS count FROM servers').first();
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const requestedPage = Number.isInteger(page) && page > 0 ? page : 1;
  const clampedPage = Math.min(requestedPage, totalPages);
  const offset = (clampedPage - 1) * pageSize;

  const { results } = await db.prepare(
    `SELECT id, base_url, name, status, error, submitted_at, last_crawled_at, service_count,
            COALESCE(json_array_length(crawl_errors), 0) AS error_count
     FROM servers ORDER BY submitted_at DESC, id DESC LIMIT ?1 OFFSET ?2`
  ).bind(pageSize, offset).all();

  return { servers: results, page: clampedPage, pageSize, totalCount };
}

export async function getServerErrors(db, id) {
  const row = await db.prepare('SELECT crawl_errors FROM servers WHERE id = ?1').bind(id).first();
  if (!row) return null;
  return row.crawl_errors ? JSON.parse(row.crawl_errors) : [];
}

export async function getServer(db, id) {
  return db.prepare(
    `SELECT id, base_url, name, status, error, crawl_errors, submitted_at, last_crawled_at, service_count
     FROM servers WHERE id = ?1`
  ).bind(id).first();
}

export async function updateServerStatus(db, id, {
  status, error = null, crawlErrors = null, lastCrawledAt = null, serviceCount = null
}) {
  await db.prepare(
    `UPDATE servers SET
       status = ?1,
       error = ?2,
       crawl_errors = ?3,
       last_crawled_at = COALESCE(?4, last_crawled_at),
       service_count = COALESCE(?5, service_count)
     WHERE id = ?6`
  ).bind(
    status,
    error,
    crawlErrors ? JSON.stringify(crawlErrors) : null,
    lastCrawledAt,
    serviceCount,
    id
  ).run();
}

export async function retryServer(db, id) {
  await db.prepare(
    `UPDATE servers SET status = 'queued', error = NULL, crawl_errors = NULL WHERE id = ?1`
  ).bind(id).run();
  return getServer(db, id);
}

export async function upsertService(db, service) {
  const row = await db.prepare(`
    INSERT INTO services (
      server_id, url, name, mapname, service_identifier, service_type, description,
      service_description, doc_title, doc_subject, doc_category, doc_keywords,
      current_version, capabilities, spatial_reference, extent, auth_required, indexed_at
    ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18)
    ON CONFLICT(url) DO UPDATE SET
      name = excluded.name, mapname = excluded.mapname,
      service_identifier = excluded.service_identifier, service_type = excluded.service_type,
      description = excluded.description, service_description = excluded.service_description,
      doc_title = excluded.doc_title, doc_subject = excluded.doc_subject,
      doc_category = excluded.doc_category, doc_keywords = excluded.doc_keywords,
      current_version = excluded.current_version, capabilities = excluded.capabilities,
      spatial_reference = excluded.spatial_reference, extent = excluded.extent,
      auth_required = excluded.auth_required, indexed_at = excluded.indexed_at
    RETURNING id
  `).bind(
    service.serverId, service.url, service.name, service.mapname, service.serviceIdentifier,
    service.serviceType, service.description, service.serviceDescription, service.docTitle,
    service.docSubject, service.docCategory, service.docKeywords, service.currentVersion,
    service.capabilities,
    service.spatialReference ? JSON.stringify(service.spatialReference) : null,
    service.extent ? JSON.stringify(service.extent) : null,
    service.authRequired ? 1 : 0,
    service.indexedAt
  ).first();

  const serviceId = row.id;
  const searchBody = [
    service.mapname, service.serviceIdentifier, service.description, service.serviceDescription,
    service.docTitle, service.docSubject, service.docCategory, service.docKeywords
  ].filter(Boolean).join(' ');

  // A service's search_fts row always uses rowid = its service id (layer rows use a negative
  // rowid — see upsertLayers). That lets us delete/insert by rowid, an O(1) FTS5 fast path,
  // instead of filtering on service_id, which is an UNINDEXED FTS5 column and would otherwise
  // force a full table scan on every single crawl.
  await db.batch([
    db.prepare('DELETE FROM search_fts WHERE rowid = ?1').bind(serviceId),
    db.prepare(
      `INSERT INTO search_fts (rowid, title, body, kind, service_id, layer_id)
       VALUES (?1, ?2, ?3, 'service', ?4, NULL)`
    ).bind(serviceId, service.name || service.serviceIdentifier || '', searchBody, serviceId)
  ]);

  return serviceId;
}

export async function upsertLayers(db, serviceId, layers) {
  const currentLayerIds = JSON.stringify(layers.map((l) => l.layerId));

  // Ids of layers about to disappear (no longer present on this crawl) — needed so their
  // search_fts rows (rowid = -layers.id, see below) can be cleaned up.
  const { results: removedLayers } = await db.prepare(
    `SELECT id FROM layers WHERE service_id = ?1 AND layer_id NOT IN (SELECT value FROM json_each(?2))`
  ).bind(serviceId, currentLayerIds).all();

  const layerStatements = [
    db.prepare(`DELETE FROM layers WHERE service_id = ?1 AND layer_id NOT IN (SELECT value FROM json_each(?2))`)
      .bind(serviceId, currentLayerIds)
  ];

  for (const layer of layers) {
    const extent = layer.extent || {};
    const bbox = layer.bbox || {};

    layerStatements.push(
      db.prepare(`
        INSERT INTO layers (
          service_id, layer_id, name, layer_type, geometry_type, description,
          display_field, min_scale, max_scale, parent_layer_id, fields,
          extent_xmin, extent_ymin, extent_xmax, extent_ymax,
          bbox_xmin, bbox_ymin, bbox_xmax, bbox_ymax
        ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19)
        ON CONFLICT(service_id, layer_id) DO UPDATE SET
          name = excluded.name, layer_type = excluded.layer_type,
          geometry_type = excluded.geometry_type, description = excluded.description,
          display_field = excluded.display_field, min_scale = excluded.min_scale,
          max_scale = excluded.max_scale, parent_layer_id = excluded.parent_layer_id,
          fields = excluded.fields,
          extent_xmin = excluded.extent_xmin, extent_ymin = excluded.extent_ymin,
          extent_xmax = excluded.extent_xmax, extent_ymax = excluded.extent_ymax,
          bbox_xmin = excluded.bbox_xmin, bbox_ymin = excluded.bbox_ymin,
          bbox_xmax = excluded.bbox_xmax, bbox_ymax = excluded.bbox_ymax
        RETURNING id
      `).bind(
        serviceId, layer.layerId, layer.name, layer.layerType, layer.geometryType,
        layer.description, layer.displayField, layer.minScale, layer.maxScale,
        layer.parentLayerId, layer.fields ? JSON.stringify(layer.fields) : '[]',
        extent.xmin ?? null, extent.ymin ?? null, extent.xmax ?? null, extent.ymax ?? null,
        bbox.xmin ?? null, bbox.ymin ?? null, bbox.xmax ?? null, bbox.ymax ?? null
      )
    );
  }

  const layerBatchResults = await db.batch(layerStatements);
  // layerBatchResults[0] is the DELETE result; one upsert result follows per layer, in order.
  const layerIds = layers.map((_, i) => layerBatchResults[i + 1].results[0].id);

  // A layer's search_fts row always uses rowid = -(layers.id), the negative range keeping it
  // disjoint from services' rowids (see upsertService). Deleting/inserting by rowid is an O(1)
  // FTS5 fast path, unlike filtering on service_id/kind, which are UNINDEXED FTS5 columns and
  // would otherwise force a full table scan on every single crawl.
  const ftsStatements = removedLayers.map((removed) =>
    db.prepare('DELETE FROM search_fts WHERE rowid = ?1').bind(-removed.id)
  );

  layers.forEach((layer, i) => {
    const ftsRowid = -layerIds[i];
    const layerBody = [layer.description, layer.displayField].filter(Boolean).join(' ');
    ftsStatements.push(db.prepare('DELETE FROM search_fts WHERE rowid = ?1').bind(ftsRowid));
    ftsStatements.push(
      db.prepare(
        `INSERT INTO search_fts (rowid, title, body, kind, service_id, layer_id)
         VALUES (?1, ?2, ?3, 'layer', ?4, ?5)`
      ).bind(ftsRowid, layer.name || '', layerBody, serviceId, layer.layerId)
    );
  });

  ftsStatements.push(
    db.prepare(`
      UPDATE services SET
        bbox_xmin = (SELECT MIN(bbox_xmin) FROM layers WHERE service_id = ?1 AND bbox_xmin IS NOT NULL),
        bbox_ymin = (SELECT MIN(bbox_ymin) FROM layers WHERE service_id = ?1 AND bbox_ymin IS NOT NULL),
        bbox_xmax = (SELECT MAX(bbox_xmax) FROM layers WHERE service_id = ?1 AND bbox_xmax IS NOT NULL),
        bbox_ymax = (SELECT MAX(bbox_ymax) FROM layers WHERE service_id = ?1 AND bbox_ymax IS NOT NULL)
      WHERE id = ?1
    `).bind(serviceId)
  );

  await db.batch(ftsStatements);
}

const SAMPLE_LAYER_COUNT = 5;

async function attachLayerSummaries(db, services) {
  if (services.length === 0) return services;

  const serviceIds = JSON.stringify(services.map((s) => s.id));
  const { results: layerRows } = await db.prepare(
    `SELECT service_id, name FROM layers WHERE service_id IN (SELECT value FROM json_each(?1)) ORDER BY service_id, layer_id`
  ).bind(serviceIds).all();

  const summaries = new Map();
  for (const row of layerRows) {
    let summary = summaries.get(row.service_id);
    if (!summary) {
      summary = { layerCount: 0, sampleLayerNames: [] };
      summaries.set(row.service_id, summary);
    }
    summary.layerCount += 1;
    if (summary.sampleLayerNames.length < SAMPLE_LAYER_COUNT) {
      summary.sampleLayerNames.push(row.name);
    }
  }

  return services.map(({ id, ...service }) => {
    const summary = summaries.get(id) || { layerCount: 0, sampleLayerNames: [] };
    return { ...service, layerCount: summary.layerCount, sampleLayerNames: summary.sampleLayerNames };
  });
}

export async function search(db, query, typeFilter, bbox, serverFilter) {
  const typeFilterJson = typeFilter && typeFilter.length > 0 ? JSON.stringify(typeFilter) : null;
  const bboxXmin = bbox ? bbox.xmin : null;
  const bboxXmax = bbox ? bbox.xmax : null;
  const bboxYmin = bbox ? bbox.ymin : null;
  const bboxYmax = bbox ? bbox.ymax : null;

  let serverId = null;
  if (serverFilter) {
    const server = await db.prepare('SELECT id FROM servers WHERE base_url = ?1').bind(serverFilter).first();
    serverId = server ? server.id : -1;
  }

  if (query) {
    const { results } = await db.prepare(`
      SELECT f.service_id, f.layer_id, f.kind, f.title,
             s.url, s.name, s.service_identifier, s.service_type, s.indexed_at,
             s.bbox_xmin, s.bbox_ymin, s.bbox_xmax, s.bbox_ymax
      FROM search_fts f
      JOIN services s ON s.id = f.service_id
      WHERE search_fts MATCH ?1
        AND (?2 IS NULL OR lower(s.service_type) IN (SELECT value FROM json_each(?2)))
        AND (
          ?3 IS NULL OR (
            s.bbox_xmax IS NOT NULL AND s.bbox_xmin IS NOT NULL AND
            s.bbox_ymax IS NOT NULL AND s.bbox_ymin IS NOT NULL AND
            s.bbox_xmax >= ?3 AND s.bbox_xmin <= ?4 AND s.bbox_ymax >= ?5 AND s.bbox_ymin <= ?6
          )
        )
        AND (?7 IS NULL OR s.server_id = ?7)
      ORDER BY bm25(search_fts)
      LIMIT 200
    `).bind(toMatchQuery(query), typeFilterJson, bboxXmin, bboxXmax, bboxYmin, bboxYmax, serverId).all();

    const grouped = new Map();
    for (const row of results) {
      if (!grouped.has(row.service_id)) {
        grouped.set(row.service_id, {
          id: row.service_id,
          url: row.url,
          name: row.name,
          serviceIdentifier: row.service_identifier,
          serviceType: row.service_type,
          indexedAt: row.indexed_at,
          bbox: rowBbox(row),
          matchingLayers: []
        });
      }
      if (row.kind === 'layer') {
        grouped.get(row.service_id).matchingLayers.push(row.title);
      }
    }
    return attachLayerSummaries(db, [...grouped.values()]);
  }

  if (bbox || serverId !== null) {
    const { results } = await db.prepare(`
      SELECT id, url, name, service_identifier, service_type, indexed_at,
             bbox_xmin, bbox_ymin, bbox_xmax, bbox_ymax
      FROM services
      WHERE (
              ?1 IS NULL OR (
                bbox_xmax IS NOT NULL AND bbox_xmin IS NOT NULL AND
                bbox_ymax IS NOT NULL AND bbox_ymin IS NOT NULL AND
                bbox_xmax >= ?1 AND bbox_xmin <= ?2 AND bbox_ymax >= ?3 AND bbox_ymin <= ?4
              )
            )
        AND (?5 IS NULL OR lower(service_type) IN (SELECT value FROM json_each(?5)))
        AND (?6 IS NULL OR server_id = ?6)
      LIMIT 200
    `).bind(bboxXmin, bboxXmax, bboxYmin, bboxYmax, typeFilterJson, serverId).all();

    return attachLayerSummaries(db, results.map((row) => ({
      id: row.id,
      url: row.url,
      name: row.name,
      serviceIdentifier: row.service_identifier,
      serviceType: row.service_type,
      indexedAt: row.indexed_at,
      bbox: rowBbox(row),
      matchingLayers: []
    })));
  }

  return [];
}

function rowBbox(row) {
  if (row.bbox_xmin == null || row.bbox_ymin == null || row.bbox_xmax == null || row.bbox_ymax == null) {
    return null;
  }
  return { xmin: row.bbox_xmin, ymin: row.bbox_ymin, xmax: row.bbox_xmax, ymax: row.bbox_ymax };
}

export async function getServiceWithLayers(db, id) {
  const service = await db.prepare('SELECT * FROM services WHERE id = ?1').bind(id).first();
  if (!service) return null;

  const { results: layers } = await db.prepare(
    'SELECT * FROM layers WHERE service_id = ?1 ORDER BY layer_id'
  ).bind(id).all();

  return {
    ...service,
    spatialReference: service.spatial_reference ? JSON.parse(service.spatial_reference) : null,
    extent: service.extent ? JSON.parse(service.extent) : null,
    layers: layers.map((l) => ({ ...l, fields: l.fields ? JSON.parse(l.fields) : [] }))
  };
}

export async function getStats(db) {
  const servers = await db.prepare(`SELECT COUNT(*) AS count FROM servers WHERE status = 'done'`).first();
  const services = await db.prepare(`SELECT COUNT(*) AS count FROM services`).first();
  return { totalServers: servers.count, totalServices: services.count };
}
