import { submitServers, listServers, retryServer, getStats, getServerErrors } from './api.js';
import { navigateToSearch } from './router.js';

const SERVERS_POLL_INTERVAL_MS = 5000;
const expandedErrorIds = new Set();
const serverErrorsCache = new Map();

let currentPage = 1;
let currentServers = [];

export function initManageView() {
  document.getElementById('submitForm').addEventListener('submit', onSubmit);
  loadServers();
  setInterval(() => {
    loadServers();
    loadStats();
  }, SERVERS_POLL_INTERVAL_MS);
}

async function onSubmit(event) {
  event.preventDefault();
  const textarea = document.getElementById('serviceUrls');
  const statusEl = document.getElementById('submitStatus');
  const urls = textarea.value.split(/\r?\n/).map((u) => u.trim()).filter(Boolean);

  if (urls.length === 0) return;

  statusEl.innerHTML = '<div class="loading-state">Submitting…</div>';

  try {
    const { results } = await submitServers(urls);
    statusEl.innerHTML = results.map((r) =>
      `<div class="url-result ${r.status}">${escapeHtml(r.url)} — ${r.status}</div>`
    ).join('');
    textarea.value = '';
    currentPage = 1;
    loadServers();
  } catch (err) {
    statusEl.innerHTML = `<div class="url-result invalid">Submission failed: ${escapeHtml(err.message)}</div>`;
  }
}

async function loadServers() {
  const tbody = document.getElementById('serversTableBody');
  try {
    const { servers, page, pageSize, totalCount } = await listServers(currentPage);
    currentServers = servers;
    currentPage = page;
    renderTable(tbody, servers);
    renderPagination(page, pageSize, totalCount);
    await ensureExpandedErrorsLoaded(servers);
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="5">Failed to load: ${escapeHtml(err.message)}</td></tr>`;
  }
}

async function ensureExpandedErrorsLoaded(servers) {
  const staleIds = servers
    .filter((s) => expandedErrorIds.has(s.id) && s.error_count > 0 && !serverErrorsCache.has(s.id))
    .map((s) => s.id);

  if (staleIds.length === 0) return;

  await Promise.all(staleIds.map(async (id) => {
    serverErrorsCache.set(id, { state: 'loading' });
    try {
      const { crawl_errors } = await getServerErrors(id);
      serverErrorsCache.set(id, { state: 'loaded', errors: crawl_errors });
    } catch (err) {
      serverErrorsCache.set(id, { state: 'error' });
    }
  }));

  renderTable(document.getElementById('serversTableBody'), servers);
}

function renderTable(tbody, servers) {
  if (servers.length === 0) {
    tbody.innerHTML = '<tr><td colspan="5">No servers submitted yet.</td></tr>';
    return;
  }
  tbody.innerHTML = servers.map(rowHtml).join('');
  attachRowHandlers(tbody);
}

function attachRowHandlers(tbody) {
  tbody.querySelectorAll('.retry-button').forEach((btn) => {
    btn.addEventListener('click', () => onRetry(btn.dataset.id));
  });
  tbody.querySelectorAll('.error-toggle').forEach((btn) => {
    btn.addEventListener('click', () => onToggleErrors(Number(btn.dataset.id)));
  });
  tbody.querySelectorAll('.server-filter-link').forEach((link) => {
    link.addEventListener('click', (e) => {
      e.preventDefault();
      navigateToSearch({ server: link.dataset.baseUrl });
    });
  });
}

async function onToggleErrors(id) {
  const tbody = document.getElementById('serversTableBody');
  if (expandedErrorIds.has(id)) {
    expandedErrorIds.delete(id);
    renderTable(tbody, currentServers);
    return;
  }

  expandedErrorIds.add(id);
  if (!serverErrorsCache.has(id)) {
    serverErrorsCache.set(id, { state: 'loading' });
    renderTable(tbody, currentServers);
    try {
      const { crawl_errors } = await getServerErrors(id);
      serverErrorsCache.set(id, { state: 'loaded', errors: crawl_errors });
    } catch (err) {
      serverErrorsCache.set(id, { state: 'error' });
    }
  }
  renderTable(tbody, currentServers);
}

function renderPagination(page, pageSize, totalCount) {
  const container = document.getElementById('serversPagination');
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));

  if (totalPages <= 1) {
    container.innerHTML = '';
    return;
  }

  const buttonHtml = (label, targetPage, disabled, active) =>
    `<button class="page-button${active ? ' active' : ''}" data-page="${targetPage}" ${disabled ? 'disabled' : ''}>${label}</button>`;

  const buttons = [buttonHtml('Prev', page - 1, page <= 1, false)];
  for (let p = 1; p <= totalPages; p++) {
    buttons.push(buttonHtml(String(p), p, p === page, p === page));
  }
  buttons.push(buttonHtml('Next', page + 1, page >= totalPages, false));

  container.innerHTML = buttons.join('');
  container.querySelectorAll('.page-button').forEach((btn) => {
    btn.addEventListener('click', () => {
      currentPage = Number(btn.dataset.page);
      loadServers();
    });
  });
}

function nameCell(server) {
  const label = escapeHtml(server.name || server.base_url);
  return `
    <a href="#" class="server-filter-link" data-base-url="${escapeHtml(server.base_url)}">${label}</a>
    <a href="${escapeHtml(server.base_url)}" target="_blank" rel="noopener" class="server-external-link" title="Open source site">↗</a>
    ${server.name ? `<div class="server-url-secondary">${escapeHtml(server.base_url)}</div>` : ''}
  `;
}

function errorDetailRow(server) {
  if (!expandedErrorIds.has(server.id) || !server.error_count) return '';

  const cached = serverErrorsCache.get(server.id);
  let content;
  if (!cached || cached.state === 'loading') {
    content = '<li>Loading…</li>';
  } else if (cached.state === 'error') {
    content = '<li>Failed to load errors</li>';
  } else {
    content = cached.errors.map((e) =>
      `<li><span class="error-detail-url">${escapeHtml(e.url)}</span> — ${escapeHtml(e.reason)}</li>`
    ).join('');
  }

  return `
    <tr class="error-detail-row">
      <td colspan="5">
        <ul class="error-detail-list">${content}</ul>
      </td>
    </tr>
  `;
}

function rowHtml(server) {
  const errorCount = server.error_count ?? 0;
  let retryBtn = '';
  if (server.status === 'error') {
    retryBtn = `<button class="retry-button" data-id="${server.id}">Retry</button>`;
  } else if (server.status === 'done') {
    retryBtn = `<button class="retry-button" data-id="${server.id}">Re-crawl</button>`;
  }

  const errorToggle = errorCount
    ? ` (<button class="error-toggle" data-id="${server.id}">${errorCount} error${errorCount === 1 ? '' : 's'}</button>)`
    : '';

  return `
    <tr>
      <td>${nameCell(server)}</td>
      <td><span class="status-badge ${server.status}">${server.status}</span>${errorToggle}</td>
      <td>${server.service_count ?? 0}</td>
      <td>${server.last_crawled_at ? new Date(server.last_crawled_at).toLocaleString() : '—'}</td>
      <td>${retryBtn}</td>
    </tr>
    ${errorDetailRow(server)}
  `;
}

async function onRetry(id) {
  await retryServer(id);
  serverErrorsCache.delete(Number(id));
  loadServers();
}

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export async function loadStats() {
  try {
    const stats = await getStats();
    document.getElementById('statServers').textContent = stats.totalServers ?? 0;
    document.getElementById('statServices').textContent = stats.totalServices ?? 0;
  } catch {
    // Stats are non-critical — leave the placeholder dashes on failure.
  }
}
