-- The price-source acquisition record (pricing design §8.5, website
-- acquisition §4). The tables live in `schema.sql` with the rest of the DDL;
-- these are the statements that write and read them.
--
-- Nothing here is a projection the console reads. The record exists so an
-- operator can answer "which document version, fetched when, did this period
-- bill from?" after the fact, without the runtime having to keep it in memory.

-- name: price.saveSourceState
INSERT INTO price_source_state (
         org_id, source_id, kind, url, ref, loader, version, digest, etag, encoding,
         bytes, priced, skipped, fetched_at, checked_at, next_check_at, outcome,
         last_error, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (org_id, source_id) DO UPDATE
         SET kind = excluded.kind,
             url = excluded.url,
             ref = excluded.ref,
             loader = excluded.loader,
             version = excluded.version,
             digest = excluded.digest,
             etag = excluded.etag,
             encoding = excluded.encoding,
             bytes = excluded.bytes,
             priced = excluded.priced,
             skipped = excluded.skipped,
             fetched_at = excluded.fetched_at,
             checked_at = excluded.checked_at,
             next_check_at = excluded.next_check_at,
             outcome = excluded.outcome,
             last_error = excluded.last_error,
             updated_at = excluded.updated_at

-- name: price.loadSourceState
SELECT source_id AS sourceId, kind, url, ref, loader, version, digest, etag,
       encoding, bytes, priced, skipped, fetched_at AS fetchedAt,
       checked_at AS checkedAt, next_check_at AS nextCheckAt, outcome,
       last_error AS lastError, updated_at AS updatedAt
  FROM price_source_state
 WHERE org_id = ? AND source_id = ?

-- name: price.listSourceStates
SELECT source_id AS sourceId, kind, url, ref, loader, version, digest, etag,
       encoding, bytes, priced, skipped, fetched_at AS fetchedAt,
       checked_at AS checkedAt, next_check_at AS nextCheckAt, outcome,
       last_error AS lastError, updated_at AS updatedAt
  FROM price_source_state
 WHERE org_id = ?
 ORDER BY source_id

-- name: price.appendSourceFetch
INSERT INTO price_source_fetch (
         org_id, source_id, kind, url, ref, loader, version, digest, etag,
         http_status, bytes, outcome, priced, skipped, duration_ms, error,
         fetched_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)

-- name: price.listSourceFetches
SELECT seq, source_id AS sourceId, kind, url, ref, loader, version, digest,
       etag, http_status AS httpStatus, bytes, outcome, priced, skipped,
       duration_ms AS durationMs, error, fetched_at AS fetchedAt
  FROM price_source_fetch
 WHERE org_id = ? AND source_id = ?
 ORDER BY seq DESC
 LIMIT ?

-- name: price.pruneSourceFetches
DELETE FROM price_source_fetch
 WHERE org_id = ? AND source_id = ?
   AND seq NOT IN (
     SELECT seq FROM price_source_fetch
      WHERE org_id = ? AND source_id = ?
      ORDER BY seq DESC
      LIMIT ?
   )

-- Pricing settings: config seeds, the console overrides, and 'clear'
-- removes the override so the config seed wins again.
-- name: price.loadSettings
SELECT currency, currencies, base_currency AS baseCurrency, exchange, source,
       as_of AS asOf, set_by AS setBy, updated_at AS updatedAt
  FROM pricing_settings
 WHERE org_id = ?

-- name: price.saveSettings
INSERT INTO pricing_settings (
         org_id, currency, currencies, base_currency, exchange, source,
         as_of, set_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (org_id) DO UPDATE
         SET currency = excluded.currency,
             currencies = excluded.currencies,
             base_currency = excluded.base_currency,
             exchange = excluded.exchange,
             source = excluded.source,
             as_of = excluded.as_of,
             set_by = excluded.set_by,
             updated_at = excluded.updated_at

-- name: price.clearSettings
DELETE FROM pricing_settings WHERE org_id = ?

-- The one selected price source and the price-catalog draft.
-- name: price.loadSourceSelection
SELECT source_id AS sourceId, authored_from AS authoredFrom
  FROM price_source_selection
 WHERE org_id = ?

-- name: price.saveSourceSelection
INSERT INTO price_source_selection (
         org_id, source_id, authored_from, updated_at, updated_by)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (org_id) DO UPDATE
         SET source_id = excluded.source_id,
             authored_from = excluded.authored_from,
             updated_at = excluded.updated_at,
             updated_by = excluded.updated_by

-- One row per kind per org. The draft survives a refused publish; the
-- active row is written only by publish and carries its provenance.
-- name: price.loadCatalog
SELECT kind, generation, document, updated_at AS updatedAt, updated_by AS updatedBy,
       published_at AS publishedAt, published_by AS publishedBy
  FROM price_catalog
 WHERE org_id = ? AND kind = ?

-- name: price.saveCatalogDraft
INSERT INTO price_catalog (org_id, kind, generation, document, updated_at, updated_by)
       VALUES (?, 'draft', ?, ?, ?, ?)
       ON CONFLICT (org_id, kind) DO UPDATE
         SET document = excluded.document,
             updated_at = excluded.updated_at,
             updated_by = excluded.updated_by

-- name: price.saveCatalogActive
INSERT INTO price_catalog (org_id, kind, generation, document, updated_at, updated_by,
                           published_at, published_by)
       VALUES (?, 'active', ?, ?, ?, ?, ?, ?)
       ON CONFLICT (org_id, kind) DO UPDATE
         SET generation = excluded.generation,
             document = excluded.document,
             updated_at = excluded.updated_at,
             updated_by = excluded.updated_by,
             published_at = excluded.published_at,
             published_by = excluded.published_by

-- name: price.advanceCatalogDraftGeneration
UPDATE price_catalog SET generation = ? WHERE org_id = ? AND kind = 'draft'

-- The migration: the old table had one row per org and no `kind`. Rebuild it
-- with the composite key, treating the legacy row as the draft.
-- name: price.rebuildCatalog.rename
ALTER TABLE price_catalog RENAME TO price_catalog_pre_v2

-- name: price.rebuildCatalog.copy
INSERT INTO price_catalog (org_id, kind, generation, document, updated_at, updated_by)
SELECT org_id, 'draft', generation, document, updated_at, updated_by
  FROM price_catalog_pre_v2

-- name: price.rebuildCatalog.drop
DROP TABLE price_catalog_pre_v2
