import { getStats } from './api.js';
import { initSearchView, setActiveBboxAndSearch, applySearchState } from './search.js';
import { initManageView } from './manage.js';
import { initMap } from './map.js';
import { initRouter } from './router.js';

document.addEventListener('DOMContentLoaded', () => {
  initSearchView();
  initManageView();
  initMap('resultsMap', setActiveBboxAndSearch);
  initRouter({ onSearchState: applySearchState });
  loadStats();
});

async function loadStats() {
  try {
    const stats = await getStats();
    document.getElementById('statServers').textContent = stats.totalServers ?? 0;
    document.getElementById('statServices').textContent = stats.totalServices ?? 0;
  } catch {
    // Stats are non-critical — leave the placeholder dashes on failure.
  }
}
