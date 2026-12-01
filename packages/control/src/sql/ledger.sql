-- name: ledger.upsertUsage
INSERT INTO usage_record (org_id, request_id, completed_at, payload, payload_bytes, received_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (org_id, request_id) DO UPDATE
             SET completed_at = excluded.completed_at,
                 payload = excluded.payload,
                 payload_bytes = excluded.payload_bytes,
                 received_at = excluded.received_at

-- name: ledger.usageRecords
SELECT payload FROM usage_record
        WHERE org_id = ? AND completed_at >= ? AND completed_at < ?
        ORDER BY completed_at, request_id

-- name: ledger.usageCount
SELECT COUNT(*) AS count FROM usage_record WHERE org_id = ?

-- name: ledger.usageSummary
SELECT COUNT(*) AS count,
       MIN(completed_at) AS createdAt,
       MAX(completed_at) AS updatedAt,
       COALESCE(SUM(payload_bytes), 0) AS sizeBytes
  FROM usage_record WHERE org_id = ?

-- name: ledger.usageRowsWithoutBytes
SELECT org_id AS orgId, request_id AS requestId, payload
  FROM usage_record WHERE payload_bytes = 0 LIMIT 1000

-- name: ledger.setUsageBytes
UPDATE usage_record SET payload_bytes = ?
 WHERE org_id = ? AND request_id = ?

-- name: ledger.usagePayloadsForPath
SELECT payload FROM usage_record
        WHERE org_id = ? AND CAST(payload AS TEXT) LIKE ?

-- name: ledger.saveCatalog
SELECT frozen, reason, period, run_id, drift FROM price_freeze WHERE org_id = ?

-- name: ledger.saveCatalog.2
INSERT INTO catalog_snapshot (org_id, payload, received_at) VALUES (?, ?, ?)
       ON CONFLICT (org_id) DO UPDATE
         SET payload = excluded.payload, received_at = excluded.received_at

-- name: ledger.loadCatalog
SELECT payload FROM catalog_snapshot WHERE org_id = ?

-- name: ledger.usageCursor
SELECT MAX(completed_at) AS completedAt FROM usage_record WHERE org_id = ?

-- name: ledger.saveChargebackStatement
INSERT INTO chargeback_statement
         (org_id, id, period, policy, policy_version, closed_at, payload)
       VALUES (?, ?, ?, ?, ?, ?, ?)

-- name: ledger.listChargebackStatements
SELECT id, period, policy, policy_version AS policyVersion, closed_at AS closedAt
         FROM chargeback_statement WHERE org_id = ? ORDER BY closed_at DESC, id DESC

-- name: ledger.getChargebackStatement
SELECT payload FROM chargeback_statement WHERE org_id = ? AND id = ?

-- name: ledger.upsertTelemetryHour
INSERT INTO telemetry_hours (org_id, hour_start, phase, entered, refused, faults)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (org_id, hour_start, phase) DO UPDATE
             SET entered = excluded.entered,
                 refused = excluded.refused,
                 faults = excluded.faults

-- name: ledger.pruneTelemetryHours
DELETE FROM telemetry_hours WHERE org_id = ? AND hour_start < ?

-- name: ledger.loadTelemetryHours
SELECT hour_start AS hourStart, phase, entered, refused, faults
         FROM telemetry_hours
        WHERE org_id = ? AND hour_start >= ?
        ORDER BY hour_start, phase

-- name: ledger.upsertTelemetryHourKpis
INSERT INTO telemetry_hour_kpis (org_id, hour_start, cache_hits, cache_misses,
                                 cache_l1_hits, cache_l1_misses,
                                 compression_requests, compression_applied,
                                 compression_skipped, compression_degraded,
                                 compression_tokens_before, compression_tokens_after)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (org_id, hour_start) DO UPDATE
           SET cache_hits = excluded.cache_hits,
               cache_misses = excluded.cache_misses,
               cache_l1_hits = excluded.cache_l1_hits,
               cache_l1_misses = excluded.cache_l1_misses,
               compression_requests = excluded.compression_requests,
               compression_applied = excluded.compression_applied,
               compression_skipped = excluded.compression_skipped,
               compression_degraded = excluded.compression_degraded,
               compression_tokens_before = excluded.compression_tokens_before,
               compression_tokens_after = excluded.compression_tokens_after

-- name: ledger.pruneTelemetryHourKpis
DELETE FROM telemetry_hour_kpis WHERE org_id = ? AND hour_start < ?

-- name: ledger.loadTelemetryHourKpis
SELECT hour_start AS hourStart, cache_hits AS cacheHits, cache_misses AS cacheMisses,
       cache_l1_hits AS cacheL1Hits, cache_l1_misses AS cacheL1Misses,
       compression_requests AS compressionRequests, compression_applied AS compressionApplied,
       compression_skipped AS compressionSkipped, compression_degraded AS compressionDegraded,
       compression_tokens_before AS compressionTokensBefore,
       compression_tokens_after AS compressionTokensAfter
  FROM telemetry_hour_kpis
 WHERE org_id = ? AND hour_start >= ?
 ORDER BY hour_start
