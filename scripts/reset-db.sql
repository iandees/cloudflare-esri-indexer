-- Wipes all indexed data from the D1 database.
--
-- Deletes in FK-safe order (children before parents): search_fts, then
-- layers, then services, then servers.
--
-- Usage:
--   npx wrangler d1 execute arcgis-index --remote --file=scripts/reset-db.sql
--
-- (Drop --remote for the local dev database.)

DELETE FROM search_fts;
DELETE FROM layers;
DELETE FROM services;
DELETE FROM servers;
