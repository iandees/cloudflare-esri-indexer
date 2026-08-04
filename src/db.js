function toMatchQuery(query) {
  return '"' + query.replace(/"/g, '""') + '"';
}

export async function submitServer(db, baseUrl, submittedAt) {
  const inserted = await db.prepare(
    `INSERT INTO servers (base_url, status, submitted_at) VALUES (?1, 'queued', ?2)
     ON CONFLICT(base_url) DO NOTHING
     RETURNING id`
  ).bind(baseUrl, submittedAt).first();

  if (inserted) {
    return { id: inserted.id, status: 'queued' };
  }

  const existing = await db.prepare('SELECT id FROM servers WHERE base_url = ?1').bind(baseUrl).first();
  return { id: existing.id, status: 'duplicate' };
}

export async function listServers(db) {
  const { results } = await db.prepare(
    `SELECT id, base_url, status, error, crawl_errors, submitted_at, last_crawled_at, service_count
     FROM servers ORDER BY submitted_at DESC`
  ).all();

  return results.map((row) => ({
    ...row,
    crawl_errors: row.crawl_errors ? JSON.parse(row.crawl_errors) : []
  }));
}

export async function getServer(db, id) {
  return db.prepare(
    `SELECT id, base_url, status, error, crawl_errors, submitted_at, last_crawled_at, service_count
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

  await db.batch([
    db.prepare('DELETE FROM search_fts WHERE service_id = ?1 AND layer_id IS NULL').bind(serviceId),
    db.prepare(
      `INSERT INTO search_fts (title, body, kind, service_id, layer_id)
       VALUES (?1, ?2, 'service', ?3, NULL)`
    ).bind(service.name || service.serviceIdentifier || '', searchBody, serviceId)
  ]);

  return serviceId;
}

export async function upsertLayers(db, serviceId, layers) {
  const statements = [];

  for (const layer of layers) {
    statements.push(
      db.prepare(`
        INSERT INTO layers (
          service_id, layer_id, name, layer_type, geometry_type, description,
          display_field, min_scale, max_scale, parent_layer_id, fields
        ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)
        ON CONFLICT(service_id, layer_id) DO UPDATE SET
          name = excluded.name, layer_type = excluded.layer_type,
          geometry_type = excluded.geometry_type, description = excluded.description,
          display_field = excluded.display_field, min_scale = excluded.min_scale,
          max_scale = excluded.max_scale, parent_layer_id = excluded.parent_layer_id,
          fields = excluded.fields
      `).bind(
        serviceId, layer.layerId, layer.name, layer.layerType, layer.geometryType,
        layer.description, layer.displayField, layer.minScale, layer.maxScale,
        layer.parentLayerId, layer.fields ? JSON.stringify(layer.fields) : '[]'
      )
    );

    statements.push(
      db.prepare('DELETE FROM search_fts WHERE service_id = ?1 AND layer_id = ?2')
        .bind(serviceId, layer.layerId)
    );

    const layerBody = [layer.description, layer.displayField].filter(Boolean).join(' ');
    statements.push(
      db.prepare(
        `INSERT INTO search_fts (title, body, kind, service_id, layer_id)
         VALUES (?1, ?2, 'layer', ?3, ?4)`
      ).bind(layer.name || '', layerBody, serviceId, layer.layerId)
    );
  }

  if (statements.length > 0) {
    await db.batch(statements);
  }
}

export async function search(db, query, typeFilter) {
  const { results } = await db.prepare(`
    SELECT service_id, layer_id, kind, title, bm25(search_fts) AS rank
    FROM search_fts
    WHERE search_fts MATCH ?1
    ORDER BY rank
    LIMIT 200
  `).bind(toMatchQuery(query)).all();

  const serviceIds = [...new Set(results.map((r) => r.service_id))];
  if (serviceIds.length === 0) return [];

  const placeholders = serviceIds.map((_, i) => `?${i + 1}`).join(',');
  const { results: services } = await db.prepare(
    `SELECT id, url, name, service_identifier, service_type, indexed_at
     FROM services WHERE id IN (${placeholders})`
  ).bind(...serviceIds).all();

  const servicesById = new Map(services.map((s) => [s.id, s]));
  const grouped = new Map();

  for (const row of results) {
    const service = servicesById.get(row.service_id);
    if (!service) continue;

    if (
      typeFilter && typeFilter.length > 0 &&
      !typeFilter.includes((service.service_type || '').toLowerCase())
    ) {
      continue;
    }

    if (!grouped.has(row.service_id)) {
      grouped.set(row.service_id, {
        url: service.url,
        name: service.name,
        serviceIdentifier: service.service_identifier,
        serviceType: service.service_type,
        indexedAt: service.indexed_at,
        matchingLayers: []
      });
    }

    if (row.kind === 'layer') {
      grouped.get(row.service_id).matchingLayers.push(row.title);
    }
  }

  return [...grouped.values()];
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
