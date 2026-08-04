const ALL_TYPES = ['mapserver', 'featureserver', 'imageserver', 'geocodeserver', 'networkserver', 'globeserver', 'gpserver'];

let onSearchStateChange = null;
let lastSearchPath = '/';

export function initRouter({ onSearchState }) {
  onSearchStateChange = onSearchState;

  document.querySelectorAll('.tab-button').forEach((btn) => {
    btn.addEventListener('click', () => {
      const path = btn.dataset.view === 'manage' ? '/manage' : lastSearchPath;
      if (window.location.pathname + window.location.search === path) return;
      window.history.pushState({}, '', path);
      applyCurrentLocation();
    });
  });

  window.addEventListener('popstate', applyCurrentLocation);

  applyCurrentLocation();
}

export function navigateToSearch(state = {}) {
  const target = buildSearchPath(state);
  const current = window.location.pathname + window.location.search;
  if (current === target) return;
  window.history.pushState({}, '', target);
  applyCurrentLocation();
}

export function syncSearchUrl({ q, type, bbox, server }) {
  const target = buildSearchPath({ q, type, bbox, server });
  const current = window.location.pathname + window.location.search;
  if (current === target) return;
  window.history.pushState({}, '', target);
  updateActiveTab('search');
  lastSearchPath = target;
}

function updateActiveTab(view) {
  document.querySelectorAll('.tab-button').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${view}`));
}

function applyCurrentLocation() {
  const path = window.location.pathname;
  const view = path === '/manage' ? 'manage' : 'search';
  updateActiveTab(view);

  if (view === 'search') {
    lastSearchPath = path + window.location.search;
    if (onSearchStateChange) {
      const params = new URLSearchParams(window.location.search);
      onSearchStateChange({
        q: params.get('q') || '',
        type: params.has('type') ? params.get('type').split(',').filter(Boolean) : null,
        bbox: params.get('bbox') || null,
        server: params.get('server') || null
      });
    }
  }
}

function buildSearchPath({ q, type, bbox, server }) {
  const params = new URLSearchParams();
  if (q) params.set('q', q);
  if (type && type.length > 0 && !isAllTypes(type)) params.set('type', type.join(','));
  if (bbox) params.set('bbox', typeof bbox === 'string' ? bbox : `${bbox.xmin},${bbox.ymin},${bbox.xmax},${bbox.ymax}`);
  if (server) params.set('server', server);
  const qs = params.toString();
  return '/' + (qs ? `?${qs}` : '');
}

function isAllTypes(type) {
  return type.length === ALL_TYPES.length && ALL_TYPES.every((t) => type.includes(t));
}
