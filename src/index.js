import { Hono } from 'hono';
import { cors } from 'hono/cors';

const app = new Hono();

// Enable CORS for API endpoints
app.use('/api/*', cors());

// HTML template for the web interface
const indexHTML = `
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>ArcGIS Service Indexer</title>
    <style>
        body { font-family: Arial, sans-serif; max-width: 1200px; margin: 0 auto; padding: 20px; }
        .form-group { margin-bottom: 20px; }
        label { display: block; margin-bottom: 5px; font-weight: bold; }
        input[type="url"] { width: 100%; padding: 10px; border: 1px solid #ddd; border-radius: 4px; }
        button { background: #0066cc; color: white; padding: 10px 20px; border: none; border-radius: 4px; cursor: pointer; }
        button:hover { background: #0052a3; }
        .search-section { margin-top: 40px; padding-top: 20px; border-top: 1px solid #eee; }
        .results { margin-top: 20px; }
        .service-item { border: 1px solid #ddd; padding: 10px 15px; margin-bottom: 8px; border-radius: 4px; display: flex; flex-direction: column; gap: 4px; }
        .service-header { font-size: 1.1em; font-weight: bold; display: flex; align-items: center; gap: 8px; }
        .service-url { font-size: 0.95em; color: #0066cc; word-break: break-all; }
        .service-meta { font-size: 0.9em; color: #555; display: flex; gap: 16px; }
        .status { padding: 10px; margin: 10px 0; border-radius: 4px; }
        .status.success { background: #d4edda; color: #155724; }
        .status.error { background: #f8d7da; color: #721c24; }
    </style>
</head>
<body>
    <h1>ArcGIS Service Indexer</h1>
    
    <div class="search-section">
        <h2>Search Indexed Services</h2>
        <div class="form-group">
            <label for="searchQuery">Search layers:</label>
            <input type="text" id="searchQuery" placeholder="Enter search terms...">
        </div>
        <div class="form-group">
            <label>Service Types:</label>
            <div id="serviceTypeCheckboxes">
                <label><input type="checkbox" value="MapServer" checked> 🗺️ MapServer</label>
                <label><input type="checkbox" value="FeatureServer" checked> 📝 FeatureServer</label>
                <label><input type="checkbox" value="ImageServer" checked> 🖼️ ImageServer</label>
                <label><input type="checkbox" value="GeocodeServer" checked> 📍 GeocodeServer</label>
                <label><input type="checkbox" value="NetworkServer" checked> 🛣️ NetworkServer</label>
                <label><input type="checkbox" value="GlobeServer" checked> 🌐 GlobeServer</label>
                <label><input type="checkbox" value="GPServer" checked> ⚙️ GPServer</label>
            </div>
        </div>
        <button onclick="searchServices()">Search</button>
        <div id="searchResults" class="results"></div>
    </div>

    <script>
        let progressPollInterval = null;

        async function submitService() {
            const url = document.getElementById('serviceUrl').value;
            const statusDiv = document.getElementById('status');

            if (!url) {
                statusDiv.innerHTML = '<div class="status error">Please enter a valid URL</div>';
                return;
            }

            try {
                const response = await fetch('/api/submit', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ url })
                });

                const result = await response.json();

                if (response.ok) {
                    statusDiv.innerHTML = '<div class="status success">Service submitted for indexing!</div>';
                    document.getElementById('serviceUrl').value = '';
                    // Start polling for progress
                    startProgressPolling(url);
                } else {
                    statusDiv.innerHTML = '<div class="status error">Error: ' + result.error + '</div>';
                }
            } catch (error) {
                statusDiv.innerHTML = '<div class="status error">Network error occurred</div>';
            }
        }

        function startProgressPolling(url) {
            const statusDiv = document.getElementById('status');
            if (progressPollInterval) {
                clearInterval(progressPollInterval);
            }
            statusDiv.innerHTML = '<div class="status">Processing...</div>';
            progressPollInterval = setInterval(async () => {
                try {
                    const response = await fetch('/api/progress?url=' + encodeURIComponent(url));
                    if (!response.ok) {
                        statusDiv.innerHTML = '<div class="status error">Error checking progress</div>';
                        clearInterval(progressPollInterval);
                        return;
                    }
                    const progress = await response.json();
                    let countHtml = '';
                    if (typeof progress.servicesIndexed === 'number') {
                        countHtml = '<div><strong>Services indexed so far:</strong> ' + progress.servicesIndexed + '</div>';
                    }
                    if (progress.state === 'processing') {
                        statusDiv.innerHTML = '<div class="status">Processing...</div>' + countHtml;
                    } else if (progress.state === 'processed') {
                        statusDiv.innerHTML = '<div class="status success">Processed!</div>' + countHtml;
                        clearInterval(progressPollInterval);
                        if (progress.results && progress.results.layers) {
                            const layersHtml = progress.results.layers.map(layer =>
                                '<li>' + (layer.name || 'Unnamed Layer') + '</li>'
                            ).join('');
                            statusDiv.innerHTML += '<div><strong>Layers found:</strong><ul>' + layersHtml + '</ul></div>';
                        }
                    } else if (progress.state === 'failed') {
                        statusDiv.innerHTML = '<div class="status error">Failed to index service.</div>' + countHtml;
                        if (progress.error) {
                            statusDiv.innerHTML += '<div><strong>Error:</strong> ' + progress.error + '</div>';
                        }
                        clearInterval(progressPollInterval);
                    } else {
                        statusDiv.innerHTML = '<div class="status error">Unknown progress state</div>' + countHtml;
                        clearInterval(progressPollInterval);
                    }
                } catch (err) {
                    statusDiv.innerHTML = '<div class="status error">Error polling progress</div>';
                    clearInterval(progressPollInterval);
                }
            }, 2000); // Poll every 2 seconds
        }

        async function searchServices() {
            const query = document.getElementById('searchQuery').value;
            const resultsDiv = document.getElementById('searchResults');
            const typeCheckboxes = document.querySelectorAll('#serviceTypeCheckboxes input[type="checkbox"]');
            const selectedTypes = Array.from(typeCheckboxes).filter(cb => cb.checked).map(cb => cb.value);
            let url = '/api/search?q=' + encodeURIComponent(query);
            if (selectedTypes.length > 0) {
                url += '&type=' + encodeURIComponent(selectedTypes.join(','));
            }
            if (!query && selectedTypes.length === 0) {
                resultsDiv.innerHTML = '';
                return;
            }
            try {
                const response = await fetch(url);
                const results = await response.json();
                
                if (results.length === 0) {
                    resultsDiv.innerHTML = '<p>No results found.</p>';
                    return;
                }
                
                const emojiMap = {
                    'MapServer': '🗺️',
                    'FeatureServer': '📝',
                    'ImageServer': '🖼️',
                    'GeocodeServer': '📍',
                    'NetworkServer': '🛣️',
                    'GlobeServer': '🌐',
                    'GPServer': '⚙️'
                };
                const html = results.map(function(service) {
                    // Use serviceIdentifier if available, else fallback to url
                    var identifier = service.serviceIdentifier || service.url || 'Unknown Service';
                    var emoji = emojiMap[service.serviceType] || '';
                    var matchReason = '';
                    if (service.serviceNameMatch && service.matchingLayers.length > 0) {
                        matchReason = '<span><strong>Matches:</strong> Service name and layers: ' + service.matchingLayers.join(', ') + '</span>';
                    } else if (service.serviceNameMatch) {
                        matchReason = '<span><strong>Matches:</strong> Service name</span>';
                    } else if (service.matchingLayers.length > 0) {
                        matchReason = '<span><strong>Matches:</strong> Layer(s): ' + service.matchingLayers.join(', ') + '</span>';
                    }
                    return (
                        '<div class="service-item">' +
                            '<div class="service-header">' + emoji + ' ' + identifier + '</div>' +
                            '<div class="service-url"><a href="' + service.url + '" target="_blank">' + service.url + '</a></div>' +
                            '<div class="service-meta">' +
                                '<span><strong>Type:</strong> ' + emoji + ' ' + (service.serviceType || 'Unknown') + '</span>' +
                                '<span><strong>Indexed:</strong> ' + (service.indexedAt ? new Date(service.indexedAt).toLocaleDateString() : '') + '</span>' +
                            '</div>' +
                            matchReason +
                        '</div>'
                    );
                }).join('');
                
                resultsDiv.innerHTML = html;
            } catch (error) {
                resultsDiv.innerHTML = '<p>Error searching services</p>';
            }
        }
    </script>
</body>
</html>`;

// Main page route
app.get('/', async (c) => {
    // Get cached counts from metadata instead of listing all keys
    let totalServers = 0;
    let totalServices = 0;
    try {
        const metadata = await c.env.INDEXED_SERVICES.get('__metadata__', 'json');
        if (metadata) {
            totalServers = metadata.totalServers || 0;
            totalServices = metadata.totalServices || 0;
        }
    } catch (err) {
        // If error, just show 0
        totalServers = 0;
        totalServices = 0;
    }
    // Inject counter into HTML
    const counterHtml = `<div style="margin-bottom: 24px; padding: 12px; background: #f5f5f5; border-radius: 6px; font-size: 1.1em;">
        <strong>Total servers processed:</strong> ${totalServers} &nbsp; | &nbsp; <strong>Total services indexed:</strong> ${totalServices}
        &nbsp; <a href="/add-more" style="color: #0066cc; text-decoration: underline; font-weight: normal; font-size: 0.95em;">Add more</a>
    </div>`;
    return c.html(indexHTML.replace('<body>', `<body>${counterHtml}`));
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

        // Add to progress tracker KV FIRST
        const progressKey = btoa(url).replace(/[^a-zA-Z0-9]/g, '');
        await c.env.PROGRESS_TRACKER.put(progressKey, JSON.stringify({
            url,
            state: 'processing',
            submittedAt: new Date().toISOString()
        }));

        // THEN add to processing queue
        await c.env.ARCGIS_QUEUE.send({
            url,
            submittedAt: new Date().toISOString()
        });

        return c.json({ message: 'URL submitted for indexing', url });
    } catch (error) {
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
        const progressKey = btoa(url).replace(/[^a-zA-Z0-9]/g, '');
        const progress = await c.env.PROGRESS_TRACKER.get(progressKey, 'json');
        if (!progress) {
            return c.json({ error: 'No progress found for this URL' }, 404);
        }
        return c.json(progress);
    } catch (error) {
        return c.json({ error: 'Failed to get progress' }, 500);
    }
});

// New route for adding more services (GET /add-more)
app.get('/add-more', async (c) => {
    // Read server stats summary from KV (single request)
    const serverStats = await c.env.INDEXED_SERVICES.get('__server_stats__', 'json') || {};
    // List all progress tracker keys (all submitted servers)
    let allServers = [];
    if (c.env.PROGRESS_TRACKER.list) {
        // Cloudflare KV supports .list()
        const allProgress = await c.env.PROGRESS_TRACKER.list();
        for (const item of allProgress.keys) {
            const progress = await c.env.PROGRESS_TRACKER.get(item.name, 'json');
            if (progress && progress.url) {
                let status = '';
                let errorMsg = '';
                if (progress.state === 'processing') {
                    status = 'Queued';
                } else if (progress.state === 'processed') {
                    status = 'Completed';
                } else if (progress.state === 'failed') {
                    status = 'Error';
                    errorMsg = progress.error ? ' (' + progress.error + ')' : '';
                } else {
                    status = progress.state || 'Unknown';
                }
                allServers.push({ url: progress.url, status, errorMsg });
            }
        }
    }
    // Build all servers table
    let allServersTable = '';
    if (allServers.length > 0) {
        allServersTable = '<table border="1" cellpadding="6" style="margin-top:24px;"><thead><tr><th>Server URL</th><th>Status</th></tr></thead><tbody>' +
            allServers.map(s => '<tr><td><a href="' + s.url + '" target="_blank">' + s.url + '</a></td><td>' + s.status + (s.errorMsg ? '<span style="color:#721c24;">' + s.errorMsg + '</span>' : '') + '</td></tr>').join('') +
            '</tbody></table>';
    } else {
        allServersTable = '<p>No servers have been submitted yet.</p>';
    }
    // Build indexed/failed servers table (unchanged)
    let tableRows = Object.entries(serverStats).map(([baseUrl, stats]) => {
        if (stats.status === 'error') {
            return '<tr><td><a href="' + baseUrl + '" target="_blank">' + baseUrl + '</a></td><td style="color:#721c24;">Error: ' + stats.error + '</td><td>' + (stats.lastAttempted ? new Date(stats.lastAttempted).toLocaleString() : '') + '</td></tr>';
        } else {
            return '<tr><td><a href="' + baseUrl + '" target="_blank">' + baseUrl + '</a></td><td>' + stats.count + '</td><td>' + (stats.lastIndexed ? new Date(stats.lastIndexed).toLocaleString() : '') + '</td></tr>';
        }
    }).join('');
    const statsTable = '<table border="1" cellpadding="6" style="margin-top:24px;"><thead><tr><th>Server URL</th><th>Service Count / Error</th><th>Last Indexed / Attempted</th></tr></thead><tbody>' + tableRows + '</tbody></table>';
    return c.html(`
        <!DOCTYPE html>
        <html lang="en">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>Add More Services</title>
            <style>
                body { font-family: Arial, sans-serif; max-width: 800px; margin: 0 auto; padding: 20px; }
                h1 { font-size: 1.5em; margin-bottom: 20px; }
                .form-group { margin-bottom: 15px; }
                label { display: block; margin-bottom: 5px; font-weight: bold; }
                textarea { width: 100%; min-height: 80px; padding: 10px; border: 1px solid #ddd; border-radius: 4px; font-family: monospace; }
                button { background: #28a745; color: white; padding: 10px 20px; border: none; border-radius: 4px; cursor: pointer; }
                button:hover { background: #218838; }
                .status { margin-top: 10px; }
                .status.success { color: #155724; }
                .status.error { color: #721c24; }
                table { border-collapse: collapse; width: 100%; }
                th, td { padding: 8px 12px; border: 1px solid #ddd; }
                th { background: #f5f5f5; }
            </style>
        </head>
        <body>
            <button onclick="window.location.href='/'" style="background:#0066cc;color:white;padding:10px 20px;border:none;border-radius:4px;cursor:pointer;margin-bottom:20px;">← Back to Search</button>
            <h1>Add More ArcGIS Services</h1>
            <div class="form-group">
                <label for="serviceUrls">ArcGIS REST Service URLs (one per line):</label>
                <textarea id="serviceUrls" placeholder="https://services.arcgis.com/example/arcgis/rest/services/MyService/MapServer\nhttps://another.server.com/arcgis/rest/services/AnotherService/MapServer"></textarea>
            </div>
            <button onclick="submitServices()">Submit for Indexing</button>
            <div id="status" class="status"></div>
            <h2 style="margin-top:32px;">All Submitted Servers</h2>
            ${allServersTable}
            <h2 style="margin-top:32px;">Indexed & Failed Servers</h2>
            ${statsTable}
            <script>
                async function submitServices() {
                    console.log("submitServices called");
                    const textarea = document.getElementById("serviceUrls");
                    const statusDiv = document.getElementById("status");
                    const urls = textarea.value.split(/\\r?\\n/).map(u => u.trim()).filter(u => u.length > 0);
                    if (urls.length === 0) {
                        statusDiv.innerHTML = "<div class=\\"error\\">Please enter at least one valid URL</div>";
                        return;
                    }
                    let successCount = 0, failCount = 0, failList = [];
                    for (const url of urls) {
                        try {
                            const response = await fetch("/api/submit", {
                                method: "POST",
                                headers: { "Content-Type": "application/json" },
                                body: JSON.stringify({ url })
                            });
                            const result = await response.json();
                            if (response.ok) {
                                successCount++;
                            } else {
                                failCount++;
                                failList.push(url + ": " + (result.error || "Unknown error"));
                            }
                        } catch (error) {
                            failCount++;
                            failList.push(url + ": Network error");
                        }
                    }
                    let msg = "<div class=\\"success\\">" + successCount + " submitted successfully.</div>";
                    if (failCount > 0) {
                        msg += "<div class=\\"error\\">" + failCount + " failed:<br>" + failList.join("<br>") + "</div>";
                    }
                    statusDiv.innerHTML = msg;
                    textarea.value = "";
                }
            </script>
        </body>
        </html>
    `);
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
                const progressKey = btoa(url).replace(/[^a-zA-Z0-9]/g, '');
                if (isCatalogUrl(url)) {
                    // For catalogs, pass progressKey to processCatalog for incremental updates
                    await processCatalog(url, env, progressKey);
                    // After catalog, get final count
                    const progress = await env.PROGRESS_TRACKER.get(progressKey, 'json');
                    servicesIndexed = progress && progress.servicesIndexed ? progress.servicesIndexed : 0;
                    results = { catalogProcessed: true };
                } else {
                    const serviceData = await processArcGISService(url);
                    results = serviceData;
                    servicesIndexed = 1;
                    const serviceKey = btoa(url).replace(/[^a-zA-Z0-9]/g, '');
                    await env.INDEXED_SERVICES.put(serviceKey, JSON.stringify({
                        ...serviceData,
                        submittedAt,
                        indexedAt: new Date().toISOString()
                    }));

                    // Update search indices
                    await updateSearchIndices(env, serviceKey, serviceData);

                    console.log(`✅ Successfully indexed service: ${url} (${serviceData.layers.length} layers processed)`);
                }
                // Update progress tracker KV
                await env.PROGRESS_TRACKER.put(progressKey, JSON.stringify({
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
                    const progressKey = btoa(url).replace(/[^a-zA-Z0-9]/g, '');
                    // Try to get current count
                    let progress = await env.PROGRESS_TRACKER.get(progressKey, 'json') || {};
                    let servicesIndexed = progress.servicesIndexed || 0;
                    await env.PROGRESS_TRACKER.put(progressKey, JSON.stringify({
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
async function processCatalog(catalogUrl, env, parentProgressKey = null, rootUrl = null) {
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
                    if (parentProgressKey) {
                        await env.PROGRESS_TRACKER.put(parentProgressKey, JSON.stringify({
                            url: catalogUrl,
                            state: 'processing',
                            processedAt: new Date().toISOString(),
                            servicesIndexed: servicesIndexed
                        }));
                    }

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
                    await processCatalog(folderUrl, env, parentProgressKey, rootUrl);
                } catch (folderError) {
                    console.error(`❌ Failed to process folder ${folderUrl}:`, folderError);
                }
            }
        }

        console.log(`✅ Catalog processing complete: ${catalogUrl} (${servicesIndexed} services indexed)`);

        // Final update to parent progress if applicable
        if (parentProgressKey) {
            await env.PROGRESS_TRACKER.put(parentProgressKey, JSON.stringify({
                url: catalogUrl,
                state: 'processed',
                processedAt: new Date().toISOString(),
                servicesIndexed
            }));
        }
    } catch (error) {
        console.error(`💥 Error processing catalog ${catalogUrl}:`, error);
        // If processing catalog fails, mark parent progress as failed (if applicable)
        if (parentProgressKey) {
            await env.PROGRESS_TRACKER.put(parentProgressKey, JSON.stringify({
                url: catalogUrl,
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
