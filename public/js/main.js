import { initSearchView, setActiveBboxAndSearch, applySearchState } from './search.js';
import { initManageView, loadStats } from './manage.js';
import { initMap } from './map.js';
import { initRouter } from './router.js';

document.addEventListener('DOMContentLoaded', () => {
  initSearchView();
  initManageView();
  initMap('resultsMap', setActiveBboxAndSearch);
  initRouter({ onSearchState: applySearchState });
  loadStats();
});
