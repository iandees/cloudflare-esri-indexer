import { submitServers, listServers, retryServer, getStats } from './api.js';
import { navigateToSearchView } from './router.js';
import { setBoxTextAndSearch } from './search.js';

const SERVERS_POLL_INTERVAL_MS = 5000;
const expandedErrorIds = new Set();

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
    loadServers();
  } catch (err) {
    statusEl.innerHTML = `<div class="url-result invalid">Submission failed: ${escapeHtml(err.message)}</div>`;
  }
}

async function loadServers() {
  const tbody = document.getElementById('serversTableBody');
  try {
    const servers = await listServers();
    if (servers.length === 0) {
      tbody.innerHTML = '<tr><td colspan="5">No servers submitted yet.</td></tr>';
      return;
    }
    tbody.innerHTML = servers.map(rowHtml).join('');
    tbody.querySelectorAll('.retry-button').forEach((btn) => {
      btn.addEventListener('click', () => onRetry(btn.dataset.id));
    });
    tbody.querySelectorAll('.error-toggle').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = Number(btn.dataset.id);
        if (expandedErrorIds.has(id)) {
          expandedErrorIds.delete(id);
        } else {
          expandedErrorIds.add(id);
        }
        loadServers();
      });
    });
    tbody.querySelectorAll('.server-filter-link').forEach((link) => {
      link.addEventListener('click', (e) => {
        e.preventDefault();
        navigateToSearchView();
        setBoxTextAndSearch(`server:${link.dataset.baseUrl}`);
      });
    });
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="5">Failed to load: ${escapeHtml(err.message)}</td></tr>`;
  }
}

function nameCell(server) {
  const label = escapeHtml(server.name || server.base_url);
  return `
    <a href="#" class="server-filter-link" data-base-url="${escapeHtml(server.base_url)}">${label}</a>
    <a href="${escapeHtml(server.base_url)}" target="_blank" rel="noopener" class="server-external-link" title="Open source site">↗</a>
    ${server.name ? `<div class="server-url-secondary">${escapeHtml(server.base_url)}</div>` : ''}
  `;
}

function rowHtml(server) {
  const errorCount = server.crawl_errors ? server.crawl_errors.length : 0;
  let retryBtn = '';
  if (server.status === 'error') {
    retryBtn = `<button class="retry-button" data-id="${server.id}">Retry</button>`;
  } else if (server.status === 'done') {
    retryBtn = `<button class="retry-button" data-id="${server.id}">Re-crawl</button>`;
  }

  const errorToggle = errorCount
    ? ` (<button class="error-toggle" data-id="${server.id}">${errorCount} error${errorCount === 1 ? '' : 's'}</button>)`
    : '';

  const expanded = expandedErrorIds.has(server.id);
  const errorDetailRow = (expanded && errorCount) ? `
    <tr class="error-detail-row">
      <td colspan="5">
        <ul class="error-detail-list">
          ${server.crawl_errors.map((e) => `<li><span class="error-detail-url">${escapeHtml(e.url)}</span> — ${escapeHtml(e.reason)}</li>`).join('')}
        </ul>
      </td>
    </tr>
  ` : '';

  return `
    <tr>
      <td>${nameCell(server)}</td>
      <td><span class="status-badge ${server.status}">${server.status}</span>${errorToggle}</td>
      <td>${server.service_count ?? 0}</td>
      <td>${server.last_crawled_at ? new Date(server.last_crawled_at).toLocaleString() : '—'}</td>
      <td>${retryBtn}</td>
    </tr>
    ${errorDetailRow}
  `;
}

async function onRetry(id) {
  await retryServer(id);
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
