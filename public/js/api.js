async function request(path, options) {
  const response = await fetch(path, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || `Request failed: ${response.status}`);
  }
  return data;
}

export function getStats() {
  return request('/api/stats');
}

export function searchServices(query, types, bbox, serverFilter) {
  const params = new URLSearchParams();
  if (query) params.set('q', query);
  if (types.length > 0) params.set('type', types.join(','));
  if (bbox) params.set('bbox', `${bbox.xmin},${bbox.ymin},${bbox.xmax},${bbox.ymax}`);
  if (serverFilter) params.set('server', serverFilter);
  return request(`/api/search?${params.toString()}`);
}

export function submitServers(urls) {
  return request('/api/servers', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ urls })
  });
}

export function listServers(page = 1) {
  return request(`/api/servers?page=${page}`);
}

export function getServerErrors(id) {
  return request(`/api/servers/${id}/errors`);
}

export function retryServer(id) {
  return request(`/api/servers/${id}/retry`, { method: 'POST' });
}
