# ArcGIS Service Indexer

A Cloudflare Workers application built with Hono that allows users to submit ArcGIS REST service URLs for background indexing and provides a search interface for the indexed layers.

## Features

- Submit ArcGIS REST service URLs through a web interface
- Background processing using Cloudflare Queues
- Index all layers and tables from ArcGIS services
- Search indexed services and layers
- Store indexed data in Cloudflare KV

## Setup

1. Install dependencies:
   ```bash
   npm install
   ```

2. Configure Cloudflare resources (you'll need to create these in your Cloudflare dashboard):
   - KV Namespace: `indexed_services`
   - Queue: `arcgis-processing-queue`

3. Update the KV namespace IDs in `wrangler.toml` with your actual namespace IDs from Cloudflare.

## Development

Run the development server:
```bash
npm run dev
```

## Deployment

Deploy to Cloudflare Workers:
```bash
npm run deploy
```

## Usage

1. Open the web interface in your browser
2. Enter an ArcGIS REST service URL (e.g., `https://services.arcgis.com/example/arcgis/rest/services/MyService/MapServer`)
3. Click "Submit for Indexing" - the service will be processed in the background
4. Use the search functionality to find indexed layers and services

## API Endpoints

- `POST /api/submit` - Submit a service URL for indexing
- `GET /api/search?q=query` - Search indexed services
- `GET /api/service/:id` - Get detailed service information

## Architecture

- **Main Worker** (`src/index.js`): Web interface and API endpoints
- **Queue Consumer** (`src/queue-consumer.js`): Background processor for ArcGIS services
- **Cloudflare KV**: Storage for indexed service data
- **Cloudflare Queue**: Async processing of submitted URLs
