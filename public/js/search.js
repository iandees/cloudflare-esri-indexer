import { searchServices } from './api.js';
import { renderFootprints, markSearchedBounds, setMapBounds, setHoveredResult } from './map.js';
import { syncSearchUrl } from './router.js';

const emojiMap = {
  MapServer: '🗺️', FeatureServer: '📝', ImageServer: '🖼️',
  GeocodeServer: '📍', NetworkServer: '🛣️', GlobeServer: '🌐', GPServer: '⚙️'
};

let debounceTimer = null;
let activeBbox = null;

export function initSearchView() {
  const input = document.getElementById('searchQuery');
  const filters = document.getElementById('typeFilters');

  input.addEventListener('input', () => {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(runSearch, 250);
  });
  filters.addEventListener('change', runSearch);
}

export function setActiveBboxAndSearch(bbox) {
  activeBbox = bbox;
  markSearchedBounds(bbox);
  runSearch();
}

export function applySearchState(state) {
  const boxText = state.server ? `server:${state.server}${state.q ? ' ' + state.q : ''}` : (state.q || '');
  document.getElementById('searchQuery').value = boxText;
  const typesToCheck = state.type && state.type.length > 0 ? state.type : null;
  document.querySelectorAll('#typeFilters input[type="checkbox"]').forEach((cb) => {
    cb.checked = typesToCheck ? typesToCheck.includes(cb.value) : true;
  });
  activeBbox = parseBboxParam(state.bbox);
  if (activeBbox) setMapBounds(activeBbox);
  runSearch({ skipUrlSync: true });
}

function parseBboxParam(bboxString) {
  if (!bboxString) return null;
  const parts = bboxString.split(',').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
  const [xmin, ymin, xmax, ymax] = parts;
  return { xmin, ymin, xmax, ymax };
}

function extractServerFilter(rawText) {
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
}

function getSelectedTypes() {
  return Array.from(document.querySelectorAll('#typeFilters input:checked')).map((cb) => cb.value);
}

async function runSearch({ skipUrlSync = false } = {}) {
  const rawText = document.getElementById('searchQuery').value.trim();
  const { serverFilter, query } = extractServerFilter(rawText);
  const resultsEl = document.getElementById('searchResults');
  const selectedTypes = getSelectedTypes();

  if (!skipUrlSync) {
    syncSearchUrl({ q: query, type: selectedTypes, bbox: activeBbox, server: serverFilter });
  }

  if (!query && !activeBbox && !serverFilter) {
    resultsEl.innerHTML = '';
    renderFootprints([]);
    return;
  }

  resultsEl.innerHTML = '<div class="loading-state">Searching…</div>';

  try {
    const results = await searchServices(query, selectedTypes, activeBbox, serverFilter);
    renderResults(resultsEl, results);
    renderFootprints(results);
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
    const sample = service.sampleLayerNames || [];
    const layerSummary = service.layerCount
      ? `<div class="result-layer-summary">${service.layerCount} layer${service.layerCount === 1 ? '' : 's'}${
          sample.length ? ' (' + sample.map(escapeHtml).join(', ') + (service.layerCount > sample.length ? ', …' : '') + ')' : ''
        }</div>`
      : '';
    return `
      <div class="result-card">
        <div class="result-title">${emoji} ${escapeHtml(service.serviceIdentifier || service.name || service.url)}</div>
        <div class="result-url"><a href="${escapeHtml(service.url)}" target="_blank" rel="noopener">${escapeHtml(service.url)}</a></div>
        <div class="result-meta">
          <span>${escapeHtml(service.serviceType || 'Unknown')}</span>
          <span>Indexed ${service.indexedAt ? new Date(service.indexedAt).toLocaleDateString() : '—'}</span>
        </div>
        ${layerSummary}
        ${layers}
      </div>
    `;
  }).join('');

  container.querySelectorAll('.result-card').forEach((card, i) => {
    const service = results[i];
    card.addEventListener('mouseenter', () => setHoveredResult(service.url));
    card.addEventListener('mouseleave', () => setHoveredResult(null));
  });
}

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
