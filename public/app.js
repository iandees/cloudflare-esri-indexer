// Emoji map for service types
const emojiMap = {
    'MapServer': '🗺️',
    'FeatureServer': '📝',
    'ImageServer': '🖼️',
    'GeocodeServer': '📍',
    'NetworkServer': '🛣️',
    'GlobeServer': '🌐',
    'GPServer': '⚙️'
};

// Load stats on page load
document.addEventListener('DOMContentLoaded', loadStats);

async function loadStats() {
    try {
        const response = await fetch('/api/stats');
        if (response.ok) {
            const stats = await response.json();
            document.getElementById('totalServers').textContent = stats.totalServers || 0;
            document.getElementById('totalServices').textContent = stats.totalServices || 0;
        }
    } catch (error) {
        console.error('Failed to load stats:', error);
    }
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
    
    // Show loading state
    resultsDiv.innerHTML = '<p><span class="loading"></span>Searching...</p>';
    
    try {
        const response = await fetch(url);
        const results = await response.json();
        
        if (results.length === 0) {
            resultsDiv.innerHTML = '<div class="empty-state"><p>No results found.</p></div>';
            return;
        }
        
        const html = results.map(service => {
            const identifier = service.serviceIdentifier || service.url || 'Unknown Service';
            const emoji = emojiMap[service.serviceType] || '';
            
            let matchReason = '';
            if (service.serviceNameMatch && service.matchingLayers.length > 0) {
                matchReason = `<div class="match-reason"><strong>Matches:</strong> Service name and layers: ${service.matchingLayers.join(', ')}</div>`;
            } else if (service.serviceNameMatch) {
                matchReason = '<div class="match-reason"><strong>Matches:</strong> Service name</div>';
            } else if (service.matchingLayers.length > 0) {
                matchReason = `<div class="match-reason"><strong>Matches:</strong> Layer(s): ${service.matchingLayers.join(', ')}</div>`;
            }
            
            const indexedDate = service.indexedAt ? new Date(service.indexedAt).toLocaleDateString() : '';
            
            return `
                <div class="service-item">
                    <div class="service-header">${emoji} ${escapeHtml(identifier)}</div>
                    <div class="service-url"><a href="${escapeHtml(service.url)}" target="_blank">${escapeHtml(service.url)}</a></div>
                    <div class="service-meta">
                        <span><strong>Type:</strong> ${emoji} ${service.serviceType || 'Unknown'}</span>
                        <span><strong>Indexed:</strong> ${indexedDate}</span>
                    </div>
                    ${matchReason}
                </div>
            `;
        }).join('');
        
        resultsDiv.innerHTML = html;
    } catch (error) {
        resultsDiv.innerHTML = '<div class="status error">Error searching services. Please try again.</div>';
    }
}

function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}
