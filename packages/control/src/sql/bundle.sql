-- name: bundle.nextVersion
SELECT COALESCE(MAX(version), 0) + 1 AS version FROM gateway_bundle_version WHERE org_id = ?

-- name: bundle.insertVersion
INSERT INTO gateway_bundle_version
  (org_id, version, format_version, generation, document, section_digests,
   state, derived_from, authored_by, confirmed_by, reason, validation,
   artifact_dependencies, signature, kid, created_at, activated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)

-- name: bundle.getVersion
SELECT org_id AS orgId, version, format_version AS formatVersion, generation,
       document, section_digests AS sectionDigests, state,
       derived_from AS derivedFrom, authored_by AS authoredBy,
       confirmed_by AS confirmedBy, reason, validation,
       artifact_dependencies AS artifactDependencies, signature, kid,
       created_at AS createdAt, activated_at AS activatedAt
  FROM gateway_bundle_version WHERE org_id = ? AND version = ?

-- name: bundle.listVersions
SELECT org_id AS orgId, version, format_version AS formatVersion, generation,
       document, section_digests AS sectionDigests, state,
       derived_from AS derivedFrom, authored_by AS authoredBy,
       confirmed_by AS confirmedBy, reason, validation,
       artifact_dependencies AS artifactDependencies, signature, kid,
       created_at AS createdAt, activated_at AS activatedAt
  FROM gateway_bundle_version WHERE org_id = ? ORDER BY version DESC

-- Retention (design §15). One table holds drafts and published versions; the
-- cap keeps the newest N plus the active version and, when the active version
-- is outside the window, its immediate predecessor. The lightweight state list
-- avoids loading whole documents on every publish.
-- name: bundle.listVersionStates
SELECT version, state FROM gateway_bundle_version WHERE org_id = ? ORDER BY version DESC

-- name: bundle.deleteVersionApprovals
DELETE FROM gateway_bundle_approval WHERE org_id = ? AND version = ?

-- name: bundle.deleteVersion
DELETE FROM gateway_bundle_version WHERE org_id = ? AND version = ?

-- A force-prune is an explicit operator action, so the removal of validated
-- versions is attributed here instead of disappearing silently. Written in the
-- same transaction as the deletions it describes.
-- name: bundle.appendPruneAudit
INSERT INTO admin_audit
  (org_id, request_id, actor, action, target, scope, outcome, at, payload)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)

-- name: bundle.setState
UPDATE gateway_bundle_version SET state = ? WHERE org_id = ? AND version = ?

-- name: bundle.setValidation
UPDATE gateway_bundle_version SET validation = ? WHERE org_id = ? AND version = ?

-- name: bundle.setConfirmed
UPDATE gateway_bundle_version SET confirmed_by = ? WHERE org_id = ? AND version = ?

-- name: bundle.addApproval
INSERT INTO gateway_bundle_approval
  (org_id, version, principal_id, role, reason, at)
VALUES (?, ?, ?, ?, ?, ?)

-- name: bundle.listApprovals
SELECT org_id AS orgId, version, principal_id AS principalId, role, reason, at
  FROM gateway_bundle_approval WHERE org_id = ? AND version = ?
 ORDER BY at, principal_id

-- name: bundle.ensureActive
INSERT INTO gateway_bundle_active (org_id, version, updated_at) VALUES (?, 0, ?)
  ON CONFLICT (org_id) DO NOTHING

-- name: bundle.getActive
SELECT org_id AS orgId, version, updated_at AS updatedAt
  FROM gateway_bundle_active WHERE org_id = ?

-- name: bundle.activateCas
UPDATE gateway_bundle_active SET version = ?, updated_at = ?
 WHERE org_id = ? AND version = ?

-- name: bundle.markActive
UPDATE gateway_bundle_version SET state = 'active', activated_at = ?
 WHERE org_id = ? AND version = ?

-- name: bundle.supersedeOthers
UPDATE gateway_bundle_version SET state = 'superseded'
 WHERE org_id = ? AND version <> ? AND state = 'active'

-- name: bundle.upsertInstance
INSERT INTO gateway_bundle_instance
  (org_id, instance_id, applied_version, pending_sections, last_error, restarted_at, reported_at)
VALUES (?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (org_id, instance_id) DO UPDATE
    SET applied_version = excluded.applied_version,
        pending_sections = excluded.pending_sections,
        last_error = excluded.last_error,
        restarted_at = excluded.restarted_at,
        reported_at = excluded.reported_at

-- name: bundle.listInstances
SELECT org_id AS orgId, instance_id AS instanceId,
       applied_version AS appliedVersion, pending_sections AS pendingSections,
       last_error AS lastError, restarted_at AS restartedAt,
       reported_at AS reportedAt
  FROM gateway_bundle_instance WHERE org_id = ? ORDER BY instance_id

-- name: bundle.getPublishMode
SELECT strict, updated_at AS updatedAt, updated_by AS updatedBy
  FROM gateway_bundle_publish_mode WHERE org_id = ?

-- name: bundle.setPublishMode
INSERT INTO gateway_bundle_publish_mode (org_id, strict, updated_at, updated_by)
VALUES (?, ?, ?, ?)
ON CONFLICT(org_id) DO UPDATE SET
  strict = excluded.strict,
  updated_at = excluded.updated_at,
  updated_by = excluded.updated_by
