import { Hono } from 'hono';
import { cors } from 'hono/cors';

const app = new Hono();

// Enable CORS for API endpoints
app.use('/api/*', cors());

// API endpoint to get stats for the frontend
app.get('/api/stats', async (c) => {
    try {
        const metadata = await c.env.INDEXED_SERVICES.get('__metadata__', 'json');
        return c.json({
            totalServers: metadata?.totalServers || 0,
            totalServices: metadata?.totalServices || 0
        });
    } catch (error) {
        return c.json({ totalServers: 0, totalServices: 0 });
    }
});

// API endpoint to submit a service URL for indexing
app.post('/api/submit', async (c) => {
    try {
        const { url } = await c.req.json();

        if (!url || !url.startsWith('http')) {
            return c.json({ error: 'Invalid URL provided' }, 400);
        }

        // Validate that it's an ArcGIS REST service URL (catalog or individual service)
        if (!url.includes('/rest/services')) {
            return c.json({ error: 'URL must be an ArcGIS REST services URL' }, 400);
        }

        await c.env.PROGRESS_TRACKER.put(url, JSON.stringify({
            url,
            state: 'queued',
            submittedAt: new Date().toISOString()
        }));

        // THEN add to processing queue
        await c.env.ARCGIS_QUEUE.send({
            url,
            submittedAt: new Date().toISOString()
        });

        return c.json({ message: 'URL submitted for indexing', url });
    } catch (error) {
        console.error('Error in /api/submit:', error);
        return c.json({ error: 'Failed to submit URL' }, 500);
    }
});

// API endpoint to search indexed services
app.get('/api/search', async (c) => {
    try {
        const query = c.req.query('q');
        const typeParam = c.req.query('type'); // comma-separated list
        let typeFilter = null;
        if (typeParam) {
            typeFilter = typeParam.split(',').map(t => t.trim().toLowerCase());
        }

        if (!query && !typeFilter) {
            return c.json([]);
        }

        const results = [];

        // If we have a query, search the search index
        if (query) {
            const searchIndex = await c.env.INDEXED_SERVICES.get('__search_index__', 'json');
            if (searchIndex) {
                const lowerQuery = query.toLowerCase();
                const queryWords = lowerQuery.split(/\s+/).filter(word => word.length > 0);

                // Search through the index
                for (const [term, serviceKeys] of Object.entries(searchIndex)) {
                    const termMatches = queryWords.some(word => term.includes(word) || word.includes(term));
                    if (termMatches) {
                        for (const serviceKey of serviceKeys) {
                            // Fetch service data
                            const serviceData = await c.env.INDEXED_SERVICES.get(serviceKey, 'json');
                            if (serviceData) {
                                // Apply type filter if provided
                                if (typeFilter && !typeFilter.includes(serviceData.serviceType?.toLowerCase())) {
                                    continue;
                                }

                                // Check if already in results
                                if (results.find(r => r.url === serviceData.url)) {
                                    continue;
                                }

                                // Find matching layers for this query
                                const matchingLayers = [];
                                const serviceName = serviceData.name ? serviceData.name.toLowerCase() : '';
                                const serviceIdentifier = serviceData.serviceIdentifier ? serviceData.serviceIdentifier.toLowerCase() : '';

                                let serviceMatches = queryWords.some(word => serviceName.includes(word));
                                let identifierMatches = queryWords.some(word => serviceIdentifier.includes(word));

                                if (serviceData.layers) {
                                    for (const layer of serviceData.layers) {
                                        const layerName = layer.name ? layer.name.toLowerCase() : '';
                                        if (queryWords.some(word => layerName.includes(word))) {
                                            matchingLayers.push(layer.name);
                                        }
                                    }
                                }

                                results.push({
                                    url: serviceData.url,
                                    name: serviceData.name,
                                    serviceIdentifier: serviceData.serviceIdentifier,
                                    layerCount: serviceData.layers ? serviceData.layers.length : 0,
                                    indexedAt: serviceData.indexedAt,
                                    matchingLayers: matchingLayers,
                                    serviceNameMatch: serviceMatches,
                                    identifierMatch: identifierMatches,
                                    serviceType: serviceData.serviceType
                                });
                            }
                        }
                    }
                }
            }
        }

        return c.json(results);
    } catch (error) {
        return c.json({ error: 'Search failed' }, 500);
    }
});

// API endpoint to get service details
app.get('/api/service/:id', async (c) => {
    try {
        const id = c.req.param('id');
        const serviceData = await c.env.INDEXED_SERVICES.get(id, 'json');

        if (!serviceData) {
            return c.json({ error: 'Service not found' }, 404);
        }

        return c.json(serviceData);
    } catch (error) {
        return c.json({ error: 'Failed to get service details' }, 500);
    }
});

// API endpoint to get progress for a submitted service
app.get('/api/progress', async (c) => {
    try {
        const url = c.req.query('url');
        if (!url) {
            return c.json({ error: 'Missing url parameter' }, 400);
        }
        const progress = await c.env.PROGRESS_TRACKER.get(url, 'json');
        if (!progress) {
            return c.json({ error: 'No progress found for this URL' }, 404);
        }
        return c.json(progress);
    } catch (error) {
        return c.json({ error: 'Failed to get progress' }, 500);
    }
});

// API endpoint to get all submitted servers with their progress
app.get('/api/progress-list', async (c) => {
    try {
        const allServers = [];
        const allProgress = await c.env.PROGRESS_TRACKER.list();
        const allKeys = allProgress.keys.map(k => k.name);

        // Fetch all progress items
        const progressPromises = allKeys.map(key => c.env.PROGRESS_TRACKER.get(key, 'json'));
        const progressItems = await Promise.all(progressPromises);

        // Build the sorted list
        const itemsWithDates = progressItems
            .filter(p => p && p.url)
            .map(p => ({
                url: p.url,
                status: p.state === 'queued' ? 'Queued' :
                        p.state === 'processing' ? 'Processing' :
                        p.state === 'processed' ? 'Completed' :
                        p.state === 'failed' ? 'Error' : (p.state || 'Unknown'),
                errorMsg: p.state === 'failed' && p.error ? ` (${p.error})` : '',
                submittedAt: p.submittedAt || null
            }))
            .sort((a, b) => new Date(b.submittedAt || 0) - new Date(a.submittedAt || 0));

        return c.json(itemsWithDates);
    } catch (error) {
        return c.json({ error: 'Failed to get progress list' }, 500);
    }
});

// API endpoint to get server stats
app.get('/api/server-stats', async (c) => {
    try {
        const serverStats = await c.env.INDEXED_SERVICES.get('__server_stats__', 'json') || {};
        return c.json(serverStats);
    } catch (error) {
        return c.json({});
    }
});

// Top secret endpoint to clear out the KV
app.post('/api/top-secret-clear-kv-20250919', async (c) => {
    let results = []
    try {
        // List all keys in the KV namespace
        const listResult = await c.env.INDEXED_SERVICES.list();
        const keys = listResult.keys.map(k => k.name);
        let deleted = 0;
        // Delete keys in batches of 100
        for (let i = 0; i < keys.length; i += 100) {
            const batch = keys.slice(i, i + 100);
            await Promise.all(batch.map(key => c.env.INDEXED_SERVICES.delete(key)));
            deleted += batch.length;
        }
        results.push({ success: true, deleted, message: `Deleted ${deleted} keys from INDEXED_SERVICES.` });
    } catch (err) {
        results.push({ success: false, error: err.message || err.toString() });
    }

    // Also do the same for PROGRESS_TRACKER
    try {
        const listResult = await c.env.PROGRESS_TRACKER.list();
        const keys = listResult.keys.map(k => k.name);
        let deleted = 0;
        for (let i = 0; i < keys.length; i += 100) {
            const batch = keys.slice(i, i + 100);
            await Promise.all(batch.map(key => c.env.PROGRESS_TRACKER.delete(key)));
            deleted += batch.length;
        }
        results.push({ success: true, deleted, message: `Deleted ${deleted} keys from PROGRESS_TRACKER.` });
    } catch (err) {
        results.push({ success: false, error: err.message || err.toString() });
    }

    return c.json({ results });
});

export default {
    fetch: app.fetch,

    // Queue handler for processing ArcGIS services
    async queue(batch, env) {
        for (const message of batch.messages) {
            try {
                const { url, submittedAt } = message.body;
                console.log(`🚀 Starting to process ArcGIS URL: ${url}`);
                let results = null;
                let servicesIndexed = 0;

                await env.PROGRESS_TRACKER.put(url, JSON.stringify({
                    url,
                    state: 'processing',
                    processedAt: new Date().toISOString(),
                    results,
                    servicesIndexed
                }));

                if (isCatalogUrl(url)) {
                    // For catalogs, pass progressKey to processCatalog for incremental updates
                    await processCatalog(url, env, url);
                    // After catalog, get final count
                    const progress = await env.PROGRESS_TRACKER.get(url, 'json');
                    servicesIndexed = progress && progress.servicesIndexed ? progress.servicesIndexed : 0;
                    results = { catalogProcessed: true };
                } else {
                    const serviceData = await processArcGISService(url);
                    results = serviceData;
                    servicesIndexed = 1;
                    await env.INDEXED_SERVICES.put(url, JSON.stringify({
                        ...serviceData,
                        submittedAt,
                        indexedAt: new Date().toISOString()
                    }));

                    // Update search indices
                    await updateSearchIndices(env, serviceKey, serviceData);

                    console.log(`✅ Successfully indexed service: ${url} (${serviceData.layers.length} layers processed)`);
                }

                // Update progress tracker KV
                await env.PROGRESS_TRACKER.put(url, JSON.stringify({
                    url,
                    state: 'processed',
                    processedAt: new Date().toISOString(),
                    results,
                    servicesIndexed
                }));

                message.ack();
            } catch (error) {
                try {
                    const url = message.body.url;
                    // Try to get current count
                    let progress = await env.PROGRESS_TRACKER.get(url, 'json') || {};
                    let servicesIndexed = progress.servicesIndexed || 0;
                    await env.PROGRESS_TRACKER.put(url, JSON.stringify({
                        url,
                        state: 'failed',
                        processedAt: new Date().toISOString(),
                        error: error.message || String(error),
                        servicesIndexed
                    }));
                } catch (progressError) {
                    console.error('Failed to update progress tracker for error:', progressError);
                }
                console.error(`❌ Failed to process message:`, error);
                message.retry();
            }
        }
    }
};

// Helper to extract service identifier from URL
function getServiceIdentifier(url) {
    const match = url.match(/\/rest\/services\/(.+?)\/(MapServer|FeatureServer|ImageServer|GeocodeServer|NetworkServer|GlobeServer|GPServer)/);
    return match ? match[1] : null;
}

// Helper to extract service type from URL
function getServiceTypeFromUrl(url) {
    const match = url.match(/\/(MapServer|FeatureServer|ImageServer|GeocodeServer|NetworkServer|GlobeServer|GPServer)(?:\/?|$)/);
    return match ? match[1] : 'Unknown';
}

// Helper for fetch with timeout
async function fetchWithTimeout(url, options = {}, timeoutMs = 2000) {
    const controller = new AbortController();
    const id = setTimeout(() => controller.abort(), timeoutMs);
    options.signal = controller.signal;
    try {
        const response = await fetch(url, options);
        clearTimeout(id);
        return response;
    } catch (err) {
        clearTimeout(id);
        if (err.name === 'AbortError') {
            throw new Error('Fetch timed out');
        }
        throw err;
    }
}

async function processArcGISService(serviceUrl) {
    try {
        // Ensure the URL ends with the service endpoint
        let baseUrl = serviceUrl;
        if (!baseUrl.endsWith('?f=json')) {
            baseUrl = baseUrl.replace(/\/$/, '') + '?f=json';
        }

        // Fetch service metadata with timeout
        console.log(`🌐 Fetching metadata from: ${baseUrl}`);
        let response;
        try {
            response = await fetchWithTimeout(baseUrl, {}, 1000);
        } catch (err) {
            throw new Error(`Failed to fetch service metadata: ${err.message}`);
        }
        if (!response.ok) {
            throw new Error(`Failed to fetch service metadata: ${response.status}`);
        }

        const serviceInfo = await response.json();

        if (serviceInfo.error) {
            throw new Error(`ArcGIS service error: ${serviceInfo.error.message}`);
        }

        // Extract basic service information
        const processedService = {
            url: serviceUrl,
            name: serviceInfo.mapName || serviceInfo.serviceName || 'Unnamed Service',
            serviceIdentifier: getServiceIdentifier(serviceUrl),
            description: serviceInfo.serviceDescription || serviceInfo.description || '',
            currentVersion: serviceInfo.currentVersion || 'Unknown',
            spatialReference: serviceInfo.spatialReference,
            initialExtent: serviceInfo.initialExtent,
            fullExtent: serviceInfo.fullExtent,
            serviceType: getServiceTypeFromUrl(serviceUrl), // Use extracted type
            capabilities: serviceInfo.capabilities,
            layers: []
        };

        let processedCount = 0;
        const totalItems = (serviceInfo.layers || []).length + (serviceInfo.tables || []).length;

        // Process layers if they exist
        if (serviceInfo.layers && Array.isArray(serviceInfo.layers)) {
            for (const layer of serviceInfo.layers) {
                const layerInfo = await processLayer(serviceUrl, layer);
                processedService.layers.push(layerInfo);
                processedCount++;
            }
        }

        // Process tables if they exist
        if (serviceInfo.tables && Array.isArray(serviceInfo.tables)) {
            for (const table of serviceInfo.tables) {
                const tableInfo = await processLayer(serviceUrl, table, true);
                processedService.layers.push(tableInfo);
                processedCount++;
            }
        }

        console.log(`🎉 Service processing complete! Indexed ${processedCount} items total`);
        return processedService;

    } catch (error) {
        console.error(`💥 Error processing ArcGIS service ${serviceUrl}:`, error);
        throw error;
    }
}

async function processLayer(serviceUrl, layerDef, isTable = false) {
    try {
        const layerId = layerDef.id;
        const layerUrl = serviceUrl.replace(/\/$/, '') + '/' + layerId + '?f=json';
        // Fetch detailed layer information with timeout
        let detailedInfo = {};
        try {
            const response = await fetchWithTimeout(layerUrl, {}, 1000);
            if (response.ok) {
                detailedInfo = await response.json();
            }
        } catch (err) {
            if (err.message === 'Fetch timed out') {
                detailedInfo = { error: 'Layer fetch timed out' };
            } else {
                throw err;
            }
        }

        return {
            id: layerId,
            name: layerDef.name || detailedInfo.name || (isTable ? 'Table ' + layerId : 'Layer ' + layerId),
            type: isTable ? 'table' : 'layer',
            parentLayerId: layerDef.parentLayerId,
            defaultVisibility: layerDef.defaultVisibility,
            subLayerIds: layerDef.subLayerIds,
            minScale: layerDef.minScale || detailedInfo.minScale,
            maxScale: layerDef.maxScale || detailedInfo.maxScale,
            geometryType: detailedInfo.geometryType,
            description: detailedInfo.description || '',
            fields: detailedInfo.fields ? detailedInfo.fields.map(field => ({
                name: field.name,
                type: field.type,
                alias: field.alias,
                length: field.length
            })) : [],
            extent: detailedInfo.extent,
            capabilities: detailedInfo.capabilities,
            drawingInfo: detailedInfo.drawingInfo
        };
    } catch (error) {
        console.error('Error processing layer ' + layerDef.id + ':', error);
        // Return basic info even if detailed fetch fails
        return {
            id: layerDef.id,
            name: layerDef.name || (isTable ? 'Table ' + layerDef.id : 'Layer ' + layerDef.id),
            type: isTable ? 'table' : 'layer',
            parentLayerId: layerDef.parentLayerId,
            defaultVisibility: layerDef.defaultVisibility,
            subLayerIds: layerDef.subLayerIds,
            minScale: layerDef.minScale,
            maxScale: layerDef.maxScale,
            error: 'Failed to fetch detailed information'
        };
    }
}

// Helper function to determine if URL is a catalog or individual service
function isCatalogUrl(url) {
    // If URL ends with /rest/services or /rest/services/ it's a catalog root
    // If URL contains a folder path like /rest/services/FolderName it's also a catalog
    // If URL contains a service name with service type (e.g., MapServer, FeatureServer), it's an individual service

    const restServicesMatch = url.match(/\/rest\/services(\/[^\/]*)*\/?$/);
    if (!restServicesMatch) return false;

    const pathAfterServices = restServicesMatch[1];
    if (!pathAfterServices || pathAfterServices === '/') {
        return true; // Root catalog
    }

    // Check if it ends with a service type
    const serviceTypes = ['MapServer', 'FeatureServer', 'ImageServer', 'GeocodeServer', 'NetworkServer', 'GlobeServer', 'GPServer'];
    const hasServiceType = serviceTypes.some(type => url.includes('/' + type));
    return !hasServiceType; // If no service type, it's likely a folder/catalog
}

// Process ArcGIS catalog (folders and services) with batched operations
async function processCatalog(catalogUrl, env, rootUrl = null) {
    try {
        console.log(`📂 Processing catalog: ${catalogUrl}`);

        // On first call, extract rootUrl from catalogUrl if not provided
        if (!rootUrl) {
            const match = catalogUrl.match(/^(https?:\/\/[^\/]+\/.*?\/rest\/services)/);
            rootUrl = match ? match[1] : catalogUrl.replace(/\/[^\/]*$/, '');
        }

        let baseUrl = catalogUrl;
        if (!baseUrl.endsWith('?f=json')) {
            baseUrl = baseUrl.replace(/\/$/, '') + '?f=json';
        }

        let response;
        try {
            response = await fetchWithTimeout(baseUrl, {}, 1000);
        } catch (err) {
            throw new Error(`Failed to fetch catalog: ${err.message}`);
        }

        if (!response.ok) {
            throw new Error(`Failed to fetch catalog: ${response.status}`);
        }

        const catalogInfo = await response.json();
        if (catalogInfo.error) {
            throw new Error(`ArcGIS catalog error: ${catalogInfo.error.message}`);
        }

        let totalServices = 0;
        let totalFolders = 0;
        let servicesIndexed = 0;

        // Batch storage for services and index updates
        const serviceBatch = [];
        const indexUpdateBatch = [];

        // Process services in this catalog
        if (catalogInfo.services && Array.isArray(catalogInfo.services)) {
            totalServices = catalogInfo.services.length;
            console.log(`📋 Found ${totalServices} services in catalog`);

            for (const service of catalogInfo.services) {
                // Use rootUrl for service URL construction
                const serviceUrl = buildServiceUrl(rootUrl, service.name, service.type);
                try {
                    const serviceData = await processArcGISService(serviceUrl);
                    const serviceKey = btoa(serviceUrl).replace(/[^a-zA-Z0-9]/g, '');

                    // Add to batch instead of writing immediately
                    serviceBatch.push({
                        key: serviceKey,
                        value: JSON.stringify({
                            ...serviceData,
                            indexedAt: new Date().toISOString()
                        })
                    });

                    indexUpdateBatch.push({ serviceKey, serviceData });
                    servicesIndexed++;

                } catch (serviceError) {
                    console.error(`❌ Failed to process service ${serviceUrl}:`, serviceError);
                    // Note: Not adding failed services to progress tracker in batch mode to reduce KV calls
                }

                // Process batches when they get large (every 50 services)
                if (serviceBatch.length >= 50) {
                    console.log(`📦 Writing batch of ${serviceBatch.length} services`);

                    // Write service data in parallel
                    const serviceWrites = serviceBatch.map(item =>
                        env.INDEXED_SERVICES.put(item.key, item.value)
                    );
                    await Promise.all(serviceWrites);

                    // Update search indices in batch
                    await updateSearchIndicesBatch(env, indexUpdateBatch);

                    // Update progress less frequently
                    await env.PROGRESS_TRACKER.put(rootUrl, JSON.stringify({
                        url: rootUrl,
                        state: 'processing',
                        processedAt: new Date().toISOString(),
                        servicesIndexed: servicesIndexed
                    }));

                    // Clear batches
                    serviceBatch.length = 0;
                    indexUpdateBatch.length = 0;
                }
            }

            // Process remaining services in final batch
            if (serviceBatch.length > 0) {
                console.log(`📦 Writing final batch of ${serviceBatch.length} services`);

                const serviceWrites = serviceBatch.map(item =>
                    env.INDEXED_SERVICES.put(item.key, item.value)
                );
                await Promise.all(serviceWrites);
                await updateSearchIndicesBatch(env, indexUpdateBatch);
            }
        }

        // Process folders (sub-catalogs) if they exist
        if (catalogInfo.folders && Array.isArray(catalogInfo.folders)) {
            totalFolders = catalogInfo.folders.length;
            console.log(`📂 Found ${totalFolders} folders in catalog`);

            for (const folder of catalogInfo.folders) {
                const folderUrl = catalogUrl.replace(/\/$/, '') + '/' + folder;
                try {
                    // Pass rootUrl down recursively
                    await processCatalog(folderUrl, env, rootUrl);
                } catch (folderError) {
                    console.error(`❌ Failed to process folder ${folderUrl}:`, folderError);
                }
            }
        }

        console.log(`✅ Catalog processing complete: ${catalogUrl} (${servicesIndexed} services indexed)`);
    } catch (error) {
        console.error(`💥 Error processing catalog ${catalogUrl}:`, error);
        // If processing catalog fails, mark progress as failed
        if (rootUrl) {
            await env.PROGRESS_TRACKER.put(rootUrl, JSON.stringify({
                url: rootUrl,
                state: 'failed',
                processedAt: new Date().toISOString(),
                error: error.message || String(error)
            }));
        }
        throw error;
    }
}

// Build full service URL from root URL and service name/type
function buildServiceUrl(rootUrl, serviceName, serviceType) {
    // Always use the rootUrl ending in /rest/services
    const baseUrl = rootUrl.replace(/\/$/, '');
    return baseUrl + '/' + serviceName + (serviceType ? '/' + serviceType : '');
}

// Helper function to update search indices when a service is indexed
async function updateSearchIndices(env, serviceKey, serviceData) {
    await updateSearchIndicesBatch(env, [{ serviceKey, serviceData }]);
}

// Helper function to update search indices when services are indexed (batched version)
async function updateSearchIndicesBatch(env, updates) {
    try {
        if (updates.length === 0) return;
        // Batch read all indices at once
        const [searchIndex, typeIndex, metadata, servers, serverStats] = await Promise.all([
            env.INDEXED_SERVICES.get('__search_index__', 'json'),
            env.INDEXED_SERVICES.get('__type_index__', 'json'),
            env.INDEXED_SERVICES.get('__metadata__', 'json'),
            env.INDEXED_SERVICES.get('__servers__', 'json'),
            env.INDEXED_SERVICES.get('__server_stats__', 'json')
        ]);
        const currentSearchIndex = searchIndex || {};
        const currentTypeIndex = typeIndex || {};
        const currentMetadata = metadata || { totalServers: 0, totalServices: 0 };
        const currentServers = new Set(servers || []);
        const currentServerStats = serverStats || {};
        // Process all updates
        for (const { serviceKey, serviceData } of updates) {
            // Extract searchable terms from service data
            const searchTerms = new Set();

            // Add service name terms
            if (serviceData.name) {
                const nameWords = serviceData.name.toLowerCase().split(/\s+/).filter(word => word.length > 2);
                nameWords.forEach(word => searchTerms.add(word));
            }

            // Add service identifier terms
            if (serviceData.serviceIdentifier) {
                const identifierWords = serviceData.serviceIdentifier.toLowerCase().split(/[\s\/]+/).filter(word => word.length > 2);
                identifierWords.forEach(word => searchTerms.add(word));
            }

            // Add layer name terms
            if (serviceData.layers) {
                for (const layer of serviceData.layers) {
                    if (layer.name) {
                        const layerWords = layer.name.toLowerCase().split(/\s+/).filter(word => word.length > 2);
                        layerWords.forEach(word => searchTerms.add(word));
                    }
                }
            }

            // Update search index with all terms
            for (const term of searchTerms) {
                if (!currentSearchIndex[term]) {
                    currentSearchIndex[term] = [];
                }
                if (!currentSearchIndex[term].includes(serviceKey)) {
                    currentSearchIndex[term].push(serviceKey);
                }
            }

            // Update type index
            if (serviceData.serviceType) {
                const serviceType = serviceData.serviceType.toLowerCase();
                if (!currentTypeIndex[serviceType]) {
                    currentTypeIndex[serviceType] = [];
                }
                if (!currentTypeIndex[serviceType].includes(serviceKey)) {
                    currentTypeIndex[serviceType].push(serviceKey);
                }
            }

            // Update metadata counters
            currentMetadata.totalServices = (currentMetadata.totalServices || 0) + 1;

            // Count unique servers by base URL up to /rest/services
            const baseUrl = getArcGISBaseUrl(serviceData.url);
            if (baseUrl) {
                if (!currentServers.has(baseUrl)) {
                    currentServers.add(baseUrl);
                    currentMetadata.totalServers = currentServers.size;
                }
                // Update server stats summary
                // Ensure indexedAt is set
                if (!serviceData.indexedAt) {
                    serviceData.indexedAt = new Date().toISOString();
                }
                if (!currentServerStats[baseUrl]) {
                    currentServerStats[baseUrl] = { count: 1, lastIndexed: serviceData.indexedAt };
                } else {
                    currentServerStats[baseUrl].count++;
                    // Update lastIndexed if newer
                    if (!currentServerStats[baseUrl].lastIndexed || new Date(serviceData.indexedAt) > new Date(currentServerStats[baseUrl].lastIndexed)) {
                        currentServerStats[baseUrl].lastIndexed = serviceData.indexedAt;
                    }
                }
            }
        }
        // Batch write all indices at once
        await Promise.all([
            env.INDEXED_SERVICES.put('__search_index__', JSON.stringify(currentSearchIndex)),
            env.INDEXED_SERVICES.put('__type_index__', JSON.stringify(currentTypeIndex)),
            env.INDEXED_SERVICES.put('__metadata__', JSON.stringify(currentMetadata)),
            env.INDEXED_SERVICES.put('__servers__', JSON.stringify([...currentServers])),
            env.INDEXED_SERVICES.put('__server_stats__', JSON.stringify(currentServerStats))
        ]);
        console.log(`📑 Updated search indices for ${updates.length} services`);
    } catch (error) {
        console.error('Error updating search indices:', error);
        // Don't throw - search index update failure shouldn't stop service indexing
    }
}

// Helper to extract the base URL up to /rest/services
function getArcGISBaseUrl(url) {
    try {
        const match = url.match(/^(https?:\/\/[^\/]+\/.*?\/rest\/services)/);
        return match ? match[1] : null;
    } catch {
        return null;
    }
}
