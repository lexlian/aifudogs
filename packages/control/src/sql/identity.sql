-- name: identity.loadScim
SELECT payload FROM scim_directories WHERE org_id = ?

-- name: identity.saveScim
INSERT INTO scim_directories (org_id, payload) VALUES (?, ?)
       ON CONFLICT (org_id) DO UPDATE SET payload = excluded.payload

-- name: identity.getPrincipalStatus
SELECT status, revoked_at AS revokedAt, reason, updated_by AS updatedBy, updated_at AS updatedAt
         FROM principal_status WHERE org_id = ? AND principal_id = ?

-- name: identity.upsertPrincipalStatus
INSERT INTO principal_status
         (org_id, principal_id, status, revoked_at, reason, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (org_id, principal_id) DO UPDATE
         SET status = excluded.status,
             revoked_at = excluded.revoked_at,
             reason = excluded.reason,
             updated_by = excluded.updated_by,
             updated_at = excluded.updated_at

-- name: identity.listPrincipalStatuses
SELECT principal_id AS principalId, status, revoked_at AS revokedAt, reason,
              updated_by AS updatedBy, updated_at AS updatedAt
         FROM principal_status WHERE org_id = ? ORDER BY principal_id

-- name: identity.listLegacyRevokedDelegations
SELECT org_id AS orgId, principal_id AS principalId
         FROM delegations WHERE capability = 'revoked'

-- name: identity.normalizeLegacyRevokedDelegations
UPDATE delegations SET capability = 'viewer' WHERE org_id = ? AND capability = 'revoked'

-- name: identity.getUserCredential
SELECT hash, salt, updated_at AS updatedAt FROM user_credential
         WHERE org_id = ? AND principal_id = ?

-- name: identity.saveUserCredential
INSERT INTO user_credential (org_id, principal_id, hash, salt, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (org_id, principal_id) DO UPDATE
         SET hash = excluded.hash,
             salt = excluded.salt,
             updated_at = excluded.updated_at

-- name: identity.revokeServiceAccount
INSERT INTO service_account_revocation
         (org_id, jti, principal_id, expires_at, revoked_at, reason)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (org_id, jti) DO UPDATE
         SET expires_at = excluded.expires_at,
             revoked_at = excluded.revoked_at,
             reason = excluded.reason

-- name: identity.isServiceAccountRevoked
SELECT jti FROM service_account_revocation WHERE org_id = ? AND jti = ?

-- name: identity.listServiceAccountRevocations
SELECT org_id AS orgId, jti, principal_id AS principalId,
              expires_at AS expiresAt, revoked_at AS revokedAt, reason
         FROM service_account_revocation WHERE org_id = ? ORDER BY revoked_at DESC

-- name: identity.pruneServiceAccountRevocations
DELETE FROM service_account_revocation WHERE org_id = ? AND expires_at <= ?

-- name: identity.listKeyRecords
SELECT payload FROM virtual_key WHERE org_id = ? ORDER BY updated_at, id

-- name: identity.getKeyRecord
SELECT payload FROM virtual_key WHERE org_id = ? AND id = ?

-- name: identity.listKeyPayloads
SELECT org_id AS orgId, id, payload FROM virtual_key

-- name: identity.saveKeyPayload
UPDATE virtual_key SET payload = ? WHERE org_id = ? AND id = ?

-- name: identity.saveKeyRecord
INSERT INTO virtual_key (org_id, id, payload, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (org_id, id) DO UPDATE
         SET payload = excluded.payload,
             updated_at = excluded.updated_at

-- name: identity.deleteKeyEntitlements
DELETE FROM key_entitlement WHERE org_id = ? AND key_id = ?

-- name: identity.insertKeyEntitlement
INSERT INTO key_entitlement (org_id, key_id, kind, value) VALUES (?, ?, ?, ?)

-- name: identity.listKeyEntitlements
SELECT kind, value FROM key_entitlement
         WHERE org_id = ? AND key_id = ?
         ORDER BY kind, value

-- name: identity.keysReferencingEntitlement
SELECT DISTINCT key_id AS keyId FROM key_entitlement
         WHERE org_id = ? AND kind = ? AND value = ?
         ORDER BY key_id

-- name: identity.listEntitlementValues
SELECT DISTINCT value FROM key_entitlement
         WHERE org_id = ? AND kind = ?
         ORDER BY value

-- name: identity.keyEntitlementTableSql
SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'key_entitlement'

-- name: identity.keyEntitlementConstraints
SELECT pg_get_constraintdef(c.oid) AS definition
  FROM pg_constraint c
  JOIN pg_class t ON t.oid = c.conrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
 WHERE t.relname = ? AND c.contype = 'c' AND n.nspname = current_schema()

-- The v2 projection spelled the VM kind 'group'. A CHECK cannot be altered in
-- place, so the table is renamed, recreated with the v3 CHECK, copied with the
-- kind mapped, and the old one dropped — inside one transaction, and only when
-- the old shape is present, so a second run is a no-op (§6.2).
-- name: identity.rebuildKeyEntitlements.rename
ALTER TABLE key_entitlement RENAME TO key_entitlement_pre_v3

-- name: identity.rebuildKeyEntitlements.create
CREATE TABLE key_entitlement (
  org_id {{text}} NOT NULL,
  key_id {{text}} NOT NULL,
  kind {{text}} NOT NULL CHECK (kind IN ('model','virtual_model','operation','budget_tag')),
  value {{text}} NOT NULL,
  PRIMARY KEY (org_id, key_id, kind, value)
)

-- name: identity.rebuildKeyEntitlements.copy
INSERT INTO key_entitlement (org_id, key_id, kind, value)
SELECT org_id, key_id,
       CASE kind WHEN 'group' THEN 'virtual_model' ELSE kind END,
       value
  FROM key_entitlement_pre_v3
 WHERE kind IN ('model', 'group', 'operation', 'budget_tag')
ON CONFLICT DO NOTHING

-- name: identity.rebuildKeyEntitlements.drop
DROP TABLE key_entitlement_pre_v3

-- name: identity.rebuildKeyEntitlements.index
CREATE INDEX IF NOT EXISTS key_entitlement_value ON key_entitlement (org_id, value)

-- name: identity.listRoleMappings
SELECT id, org_id AS orgId, external_role AS externalRole,
              gateway_role AS gatewayRole, scope
         FROM role_mapping WHERE org_id = ?
        ORDER BY external_role, scope, id

-- name: identity.createRoleMapping
SELECT id FROM role_mapping WHERE org_id = ? AND external_role = ? AND gateway_role = ? AND scope = ?

-- name: identity.createRoleMapping.2
INSERT INTO role_mapping (org_id, id, external_role, gateway_role, scope) VALUES (?, ?, ?, ?, ?)

-- name: identity.listAbacRules
SELECT payload FROM abac_rule WHERE org_id = ? ORDER BY id

-- name: identity.saveAbacRule
INSERT INTO abac_rule (org_id, id, payload) VALUES (?, ?, ?)
       ON CONFLICT (org_id, id) DO UPDATE SET payload = excluded.payload

-- name: identity.policyVersion
SELECT version FROM policy_version WHERE org_id = ?

-- name: identity.savePolicyVersion
INSERT INTO policy_version (org_id, version, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (org_id) DO UPDATE
         SET version = excluded.version,
             updated_at = excluded.updated_at

-- name: identity.loadGuardrailPolicy
SELECT payload FROM guardrail_policy WHERE org_id = ?

-- name: identity.saveGuardrailPolicy
INSERT INTO guardrail_policy (org_id, payload, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (org_id) DO UPDATE
         SET payload = excluded.payload,
             updated_at = excluded.updated_at
