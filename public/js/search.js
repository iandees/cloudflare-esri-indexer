import { searchServices } from './api.js';

const emojiMap = {
  MapServer: '🗺️', FeatureServer: '📝', ImageServer: '🖼️',
  GeocodeServer: '📍', NetworkServer: '🛣️', GlobeServer: '🌐', GPServer: '⚙️'
};

let debounceTimer = null;

export function initSearchView() {
  const input = document.getElementById('searchQuery');
  const filters = document.getElementById('typeFilters');

  input.addEventListener('input', () => {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(runSearch, 250);
  });
  filters.addEventListener('change', runSearch);
}

function getSelectedTypes() {
  return Array.from(document.querySelectorAll('#typeFilters input:checked')).map((cb) => cb.value);
}

async function runSearch() {
  const query = document.getElementById('searchQuery').value.trim();
  const resultsEl = document.getElementById('searchResults');

  if (!query) {
    resultsEl.innerHTML = '';
    return;
  }

  resultsEl.innerHTML = '<div class="loading-state">Searching…</div>';

  try {
    const results = await searchServices(query, getSelectedTypes());
    renderResults(resultsEl, results);
  } catch (err) {
    resultsEl.innerHTML = `<div class="empty-state">Search failed: ${escapeHtml(err.message)}</div>`;
  }
}

function renderResults(container, results) {
  if (results.length === 0) {
    container.innerHTML = '<div class="empty-state">No results found.</div>';
    return;
  }

  container.innerHTML = results.map((service) => {
    const emoji = emojiMap[service.serviceType] || '📄';
    const layers = service.matchingLayers.length > 0
      ? `<div class="matching-layers"><strong>Matching layers:</strong> ${service.matchingLayers.map(escapeHtml).join(', ')}</div>`
      : '';
    return `
      <div class="result-card">
        <div class="result-title">${emoji} ${escapeHtml(service.serviceIdentifier || service.name || service.url)}</div>
        <div class="result-url"><a href="${escapeHtml(service.url)}" target="_blank" rel="noopener">${escapeHtml(service.url)}</a></div>
        <div class="result-meta">
          <span>${escapeHtml(service.serviceType || 'Unknown')}</span>
          <span>Indexed ${service.indexedAt ? new Date(service.indexedAt).toLocaleDateString() : '—'}</span>
        </div>
        ${layers}
      </div>
    `;
  }).join('');
}

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
