# ArcGIS Service Indexer

A Cloudflare Workers application built with Hono that indexes ArcGIS REST services (and whole catalogs of them) into a D1 database with full-text search, and provides a single-page search + management UI.

## Features

- Submit ArcGIS REST service or catalog URLs for background indexing
- Background crawling via Cloudflare Queues, parallelized across services, layers, and servers
- Full-text, ranked search over service and layer metadata (D1 + FTS5, trigram tokenizer)
- Handles secured (token-required) services gracefully — they're indexed as `auth_required`, not treated as errors
- Single-page UI: live search-as-you-type, and a Manage view for bulk submission and status/retry

## Setup

1. Install dependencies:
   ```bash
   npm install
   ```

2. Create the D1 database and apply the schema:
   ```bash
   npx wrangler d1 create arcgis-index
   # copy the database_id into wrangler.toml's [[d1_databases]] block
   npm run migrate:local
   npm run migrate:remote
   ```

3. Create the Cloudflare Queue resources (`arcgis-processing-queue`, `arcgis-dlq`) referenced in `wrangler.toml` if they don't already exist.

## Development

```bash
npm run dev
```

## Testing

```bash
npm test
```

## Deployment

```bash
npm run deploy
```

## Resetting all indexed data

There is no HTTP endpoint for this (an unauthenticated destructive endpoint is a footgun). Run:

```bash
npx wrangler d1 execute arcgis-index --remote --file=scripts/reset-db.sql
```

## API Endpoints

- `POST /api/servers` — submit `{ "urls": [...] }` for indexing
- `GET /api/servers` — list all submitted servers with status
- `POST /api/servers/:id/retry` — re-enqueue a failed server
- `GET /api/search?q=&type=` — search indexed services/layers
- `GET /api/services/:id` — get detailed service information
- `GET /api/stats` — total indexed servers/services

## Architecture

- **Main Worker** (`src/index.js`): Hono app assembly and the queue consumer entry point
- **`src/routes/servers.js`, `src/routes/search.js`**: API routes
- **`src/crawler.js`**: crawl orchestration (catalogs, services, layers), parallelized
- **`src/arcgis.js`**: ArcGIS REST URL parsing and fetch helpers
- **`src/db.js`**: D1 data access layer (schema in `migrations/`)
- **`src/concurrency.js`**: bounded-parallelism helper used by the crawler
- **D1**: relational storage plus an FTS5 (trigram) search index
- **Cloudflare Queue**: async, parallelized processing of submitted URLs
