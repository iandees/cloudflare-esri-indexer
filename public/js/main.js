import { getStats } from './api.js';
import { initSearchView, setActiveBboxAndSearch } from './search.js';
import { initManageView } from './manage.js';
import { initMap } from './map.js';

document.addEventListener('DOMContentLoaded', () => {
  initTabs();
  initSearchView();
  initManageView();
  initMap('resultsMap', setActiveBboxAndSearch);
  loadStats();
});

function initTabs() {
  const buttons = document.querySelectorAll('.tab-button');
  buttons.forEach((btn) => {
    btn.addEventListener('click', () => {
      buttons.forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
      document.getElementById(`view-${btn.dataset.view}`).classList.add('active');
    });
  });
}

async function loadStats() {
  try {
    const stats = await getStats();
    document.getElementById('statServers').textContent = stats.totalServers ?? 0;
    document.getElementById('statServices').textContent = stats.totalServices ?? 0;
  } catch {
    // Stats are non-critical — leave the placeholder dashes on failure.
  }
}
