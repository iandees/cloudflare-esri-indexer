import { searchServices } from './api.js';
import { renderFootprints, markSearchedBounds, setMapBounds, setHoveredResult } from './map.js';
import { syncSearchUrl } from './router.js';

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

export function setActiveBboxAndSearch(bbox) {
  const roundedBbox = roundBbox(bbox);
  markSearchedBounds(roundedBbox);
  const rawText = document.getElementById('searchQuery').value.trim();
  const { serverFilter, query } = extractFilters(rawText);
  document.getElementById('searchQuery').value = buildBoxText({ bboxFilter: roundedBbox, serverFilter, query });
  runSearch();
}

export function applySearchState(state) {
  const bboxFilter = parseBboxParam(state.bbox);
  document.getElementById('searchQuery').value = buildBoxText({ bboxFilter, serverFilter: state.server, query: state.q });
  const typesToCheck = state.type && state.type.length > 0 ? state.type : null;
  document.querySelectorAll('#typeFilters input[type="checkbox"]').forEach((cb) => {
    cb.checked = typesToCheck ? typesToCheck.includes(cb.value) : true;
  });
  if (bboxFilter) setMapBounds(bboxFilter);
  runSearch({ skipUrlSync: true });
}

function parseBboxParam(bboxString) {
  if (!bboxString) return null;
  const parts = bboxString.split(',').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
  const [xmin, ymin, xmax, ymax] = parts;
  return { xmin, ymin, xmax, ymax };
}

// Rounds each bbox coordinate to 5 decimal places (~1.1m precision) so
// map-drag-derived bounds display readably in the query text box.
function roundBbox(bbox) {
  return {
    xmin: Number(bbox.xmin.toFixed(5)),
    ymin: Number(bbox.ymin.toFixed(5)),
    xmax: Number(bbox.xmax.toFixed(5)),
    ymax: Number(bbox.ymax.toFixed(5))
  };
}

function formatBboxToken(bbox) {
  const r = roundBbox(bbox);
  return `${r.xmin},${r.ymin},${r.xmax},${r.ymax}`;
}

// Builds the search box text with a consistent token order: bbox:, then
// server:, then free text.
function buildBoxText({ bboxFilter, serverFilter, query }) {
  const parts = [];
  if (bboxFilter) parts.push(`bbox:${formatBboxToken(bboxFilter)}`);
  if (serverFilter) parts.push(`server:${serverFilter}`);
  if (query) parts.push(query);
  return parts.join(' ');
}

function parseBboxToken(value) {
  const parts = value.split(',').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
  const [xmin, ymin, xmax, ymax] = parts;
  return { xmin, ymin, xmax, ymax };
}

function extractFilters(rawText) {
  const tokens = rawText.split(/\s+/).filter(Boolean);
  let serverFilter = null;
  let bboxFilter = null;
  const remaining = [];
  for (const token of tokens) {
    if (!serverFilter && token.startsWith('server:') && token.length > 'server:'.length) {
      serverFilter = token.slice('server:'.length);
    } else if (!bboxFilter && token.startsWith('bbox:') && token.length > 'bbox:'.length) {
      const parsed = parseBboxToken(token.slice('bbox:'.length));
      if (parsed) {
        bboxFilter = parsed;
      } else {
        remaining.push(token);
      }
    } else {
      remaining.push(token);
    }
  }
  return { serverFilter, bboxFilter, query: remaining.join(' ') };
}

function getSelectedTypes() {
  return Array.from(document.querySelectorAll('#typeFilters input:checked')).map((cb) => cb.value);
}

async function runSearch({ skipUrlSync = false } = {}) {
  const rawText = document.getElementById('searchQuery').value.trim();
  const { serverFilter, bboxFilter, query } = extractFilters(rawText);
  const resultsEl = document.getElementById('searchResults');
  const selectedTypes = getSelectedTypes();

  if (!skipUrlSync) {
    syncSearchUrl({ q: query, type: selectedTypes, bbox: bboxFilter, server: serverFilter });
  }

  if (!query && !bboxFilter && !serverFilter) {
    resultsEl.innerHTML = '';
    renderFootprints([]);
    return;
  }

  resultsEl.innerHTML = '<div class="loading-state">Searching…</div>';

  try {
    const results = await searchServices(query, selectedTypes, bboxFilter, serverFilter);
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
