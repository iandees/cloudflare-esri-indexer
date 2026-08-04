let mapInstance = null;
let lastSearchedBounds = null;
let onSearchThisArea = null;

export function initMap(containerId, onSearchArea) {
  onSearchThisArea = onSearchArea;

  mapInstance = new maplibregl.Map({
    container: containerId,
    style: {
      version: 8,
      sources: {
        osm: {
          type: 'raster',
          tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
          tileSize: 256,
          attribution: '© OpenStreetMap contributors'
        }
      },
      layers: [{ id: 'osm-tiles', type: 'raster', source: 'osm' }]
    },
    center: [-93.3, 44.9],
    zoom: 3
  });

  mapInstance.addControl(new maplibregl.NavigationControl(), 'top-right');

  mapInstance.on('load', () => {
    mapInstance.addSource('results', { type: 'geojson', data: emptyFeatureCollection() });
    mapInstance.addLayer({
      id: 'results-fill',
      type: 'fill',
      source: 'results',
      paint: { 'fill-color': '#2563eb', 'fill-opacity': 0.05 }
    });
    mapInstance.addLayer({
      id: 'results-outline',
      type: 'line',
      source: 'results',
      paint: { 'line-color': '#2563eb', 'line-width': 1, 'line-opacity': 0.4 }
    });
    lastSearchedBounds = currentBounds();
  });

  mapInstance.on('moveend', updateSearchAreaButtonVisibility);

  document.getElementById('searchThisArea').addEventListener('click', () => {
    const bounds = currentBounds();
    lastSearchedBounds = bounds;
    document.getElementById('searchThisArea').hidden = true;
    onSearchThisArea(bounds);
  });
}

export function markSearchedBounds(bounds) {
  lastSearchedBounds = bounds;
  document.getElementById('searchThisArea').hidden = true;
}

export function setMapBounds(bounds) {
  if (!mapInstance) return;
  mapInstance.fitBounds(
    [[bounds.xmin, bounds.ymin], [bounds.xmax, bounds.ymax]],
    { animate: false }
  );
  lastSearchedBounds = currentBounds();
  document.getElementById('searchThisArea').hidden = true;
}

export function renderFootprints(results) {
  if (!mapInstance || !mapInstance.getSource('results')) return;

  const features = results
    .filter((r) => r.bbox)
    .map((r) => ({
      type: 'Feature',
      properties: { name: r.serviceIdentifier || r.name || r.url, url: r.url },
      geometry: {
        type: 'Polygon',
        coordinates: [[
          [r.bbox.xmin, r.bbox.ymin],
          [r.bbox.xmax, r.bbox.ymin],
          [r.bbox.xmax, r.bbox.ymax],
          [r.bbox.xmin, r.bbox.ymax],
          [r.bbox.xmin, r.bbox.ymin]
        ]]
      }
    }));

  mapInstance.getSource('results').setData({ type: 'FeatureCollection', features });
}

export function setHoveredResult(url) {
  if (!mapInstance || !mapInstance.getLayer('results-fill') || !mapInstance.getLayer('results-outline')) return;

  if (url == null) {
    mapInstance.setPaintProperty('results-fill', 'fill-opacity', 0.15);
    mapInstance.setPaintProperty('results-outline', 'line-width', 2);
    mapInstance.setPaintProperty('results-outline', 'line-color', '#2563eb');
    return;
  }

  mapInstance.setPaintProperty('results-fill', 'fill-opacity', [
    'case', ['==', ['get', 'url'], url], 0.35, 0.15
  ]);
  mapInstance.setPaintProperty('results-outline', 'line-width', [
    'case', ['==', ['get', 'url'], url], 4, 2
  ]);
  mapInstance.setPaintProperty('results-outline', 'line-color', [
    'case', ['==', ['get', 'url'], url], '#1d4ed8', '#2563eb'
  ]);
}

function currentBounds() {
  const b = mapInstance.getBounds();
  return { xmin: b.getWest(), ymin: b.getSouth(), xmax: b.getEast(), ymax: b.getNorth() };
}

function emptyFeatureCollection() {
  return { type: 'FeatureCollection', features: [] };
}

function updateSearchAreaButtonVisibility() {
  const btn = document.getElementById('searchThisArea');
  if (!lastSearchedBounds) {
    btn.hidden = true;
    return;
  }
  const b = currentBounds();
  const moved = Math.abs(b.xmin - lastSearchedBounds.xmin) > 0.001 ||
    Math.abs(b.ymin - lastSearchedBounds.ymin) > 0.001 ||
    Math.abs(b.xmax - lastSearchedBounds.xmax) > 0.001 ||
    Math.abs(b.ymax - lastSearchedBounds.ymax) > 0.001;
  btn.hidden = !moved;
}
