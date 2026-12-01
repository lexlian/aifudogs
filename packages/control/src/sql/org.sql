-- name: org.createOrganization
INSERT INTO organizations (id, name, created_at) VALUES (?, ?, ?)

-- name: org.getOrganization
SELECT id, name, created_at AS createdAt FROM organizations WHERE id = ?

-- name: org.listOrganizations
SELECT id, name, created_at AS createdAt FROM organizations ORDER BY name

-- name: org.ensureTree
INSERT OR IGNORE INTO org_unit_kind
           (org_id, kind, rank, allowed_parents, segment, singleton_per_parent)
         VALUES (?, ?, ?, ?, ?, ?)

-- name: org.ensureTree.2
SELECT id FROM org_unit WHERE org_id = ? AND kind = ?

-- name: org.ensureTree.3
INSERT INTO org_unit (org_id, id, parent_id, kind, name, segment, path, path_version, created_at)
         VALUES (?, ?, NULL, ?, ?, 'org', ?, 3, ?)

-- name: org.ensureTree.4
SELECT org_id AS orgId FROM org_tree_meta WHERE org_id = ?

-- name: org.ensureTree.5
INSERT INTO org_tree_meta (org_id, migrated_at) VALUES (?, ?)

-- name: org.updateSeededParents
-- Seed installs rows with INSERT OR IGNORE, so an existing tenant keeps the
-- allowed-parent list it was created with. Move only the four kinds still
-- holding the OLD default matrix onto the new one; a tenant's own edit never
-- matches the guard and is left alone. The guard is the old JSON itself, so
-- the statement is a no-op on every run after the first.
UPDATE org_unit_kind SET allowed_parents = ?
 WHERE org_id = ? AND kind = ? AND allowed_parents = ?

-- name: org.migrateLegacyTree
SELECT id, name FROM departments WHERE org_id = ?

-- name: org.migrateLegacyTree.2
SELECT id, department_id AS departmentId, name FROM teams WHERE org_id = ?

-- name: org.migrateLegacyTree.3
SELECT id, team_id AS teamId, name FROM projects WHERE org_id = ?

-- name: org.migrateLegacyTree.4
SELECT parent_id AS parentId FROM org_unit WHERE org_id = ? AND id = ?

-- name: org.migrateLegacyTree.5
SELECT id, project_id AS projectId, name FROM applications WHERE org_id = ?

-- name: org.migrateLegacyTree.6
SELECT path FROM org_unit WHERE org_id = ? AND id = ?

-- name: org.insertUnit
INSERT INTO org_unit (org_id, id, parent_id, kind, name, segment, path, path_version, created_at, default_budget_tag_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, 3, ?, ?)

-- name: org.assertParent
SELECT allowed_parents AS allowedParents FROM org_unit_kind WHERE org_id = ? AND kind = ?

-- name: org.assertParent.2
SELECT kind FROM org_unit WHERE org_id = ? AND id = ?

-- name: org.unitPath
SELECT path FROM org_unit WHERE org_id = ? AND id = ?

-- name: org.listUnitPaths
SELECT id, parent_id AS parentId, kind, name, segment, path, path_version AS pathVersion
         FROM org_unit WHERE org_id = ?

-- name: org.setUnitPath
UPDATE org_unit SET segment = ?, path = ?, path_version = 3 WHERE org_id = ? AND id = ?

-- The display slugs already held by a unit's siblings. Used to disambiguate a
-- slug collision deterministically with the unit's own id.
-- name: org.siblingSegments
SELECT segment FROM org_unit WHERE org_id = ? AND parent_id IS ? AND id != ?

-- name: org.listDepartments
SELECT id, org_id AS orgId, name FROM org_unit WHERE org_id = ? AND kind = 'department' ORDER BY name

-- name: org.renameUnit
SELECT id, name, segment, path, parent_id AS parentId FROM org_unit WHERE org_id = ? AND id = ?

-- name: org.renameUnit.2
UPDATE org_unit SET name = ?, segment = ?, path = ?, path_version = path_version + 1
 WHERE org_id = ? AND id = ?

-- The renamed unit and every descendant, read before the rewrite so the old
-- paths can be mapped to the new ones (a rename moves the whole subtree).
-- name: org.subtreeByPath
SELECT id, parent_id AS parentId, kind, name, segment, path
  FROM org_unit WHERE org_id = ? AND (id = ? OR path LIKE ?)

-- name: org.updateDescendantPath
UPDATE org_unit SET path = ?, path_version = path_version + 1 WHERE org_id = ? AND id = ?

-- name: org.setOrgCode
UPDATE org_unit SET org_code = ? WHERE org_id = ? AND id = ?

-- name: org.orgCodeOf
SELECT org_code AS orgCode FROM org_unit WHERE org_id = ? AND id = ?

-- name: org.listTeams
SELECT id, org_id AS orgId, parent_id AS departmentId, name
         FROM org_unit WHERE org_id = ? AND kind = 'team' ORDER BY name

-- name: org.listApplications
SELECT a.id, a.org_id AS orgId,
              t.parent_id AS departmentId,
              t.id        AS teamId,
              a.parent_id AS projectId,
              a.name
         FROM org_unit a
         JOIN org_unit p ON p.org_id = a.org_id AND p.id = a.parent_id
         JOIN org_unit t ON t.org_id = a.org_id AND t.id = p.parent_id
        WHERE a.org_id = ? AND a.kind = 'application'
        ORDER BY a.name

-- name: org.unitOf
SELECT kind, parent_id AS parentId FROM org_unit WHERE org_id = ? AND id = ?

-- name: org.unitDefaultTag
SELECT default_budget_tag_id AS tagId FROM org_unit WHERE org_id = ? AND id = ? AND disabled_at IS NULL

-- name: org.deleteUnit
SELECT path FROM org_unit WHERE org_id = ? AND id = ?

-- name: org.deleteUnit.2
DELETE FROM org_unit WHERE org_id = ? AND (id = ? OR path LIKE ?)

-- name: org.createCostCentre
INSERT INTO cost_centres (id, org_id, code, name, parent_id) VALUES (?, ?, ?, ?, ?)

-- name: org.assertCostCentreParent
SELECT parent_id AS parentId FROM cost_centres WHERE org_id = ? AND id = ?

-- name: org.listCostCentres
SELECT id, org_id AS orgId, code, name, parent_id AS parentId FROM cost_centres WHERE org_id = ? ORDER BY code

-- name: org.unitForDelegation
SELECT kind, disabled_at AS disabledAt FROM org_unit WHERE org_id = ? AND id = ?

-- name: org.createDelegation
INSERT INTO delegations (id, org_id, principal_id, scope_unit_id, capability) VALUES (?, ?, ?, ?, ?)

-- name: org.listDelegations
SELECT id, org_id AS orgId, principal_id AS principalId, scope_unit_id AS scopeUnitId, capability FROM delegations WHERE org_id = ? ORDER BY principal_id

-- name: org.delegationsOf
SELECT id, org_id AS orgId, principal_id AS principalId, scope_unit_id AS scopeUnitId, capability FROM delegations WHERE org_id = ? AND principal_id = ? ORDER BY scope_unit_id

-- name: org.delegationRevocationTarget
SELECT id, org_id AS orgId, principal_id AS principalId, scope_unit_id AS scopeUnitId, capability
  FROM delegations WHERE org_id = ? AND id = ?

-- name: org.insertDelegationRevocation
INSERT INTO delegation_revocation (org_id, id, principal_id, scope_unit_id, capability, created_at)
VALUES (?, ?, ?, ?, ?, ?)

-- name: org.clearDelegationRevocation
DELETE FROM delegation_revocation WHERE org_id = ? AND id = ?

-- name: org.pendingDelegationRevocation
SELECT id, org_id AS orgId, principal_id AS principalId, scope_unit_id AS scopeUnitId, capability
  FROM delegation_revocation WHERE org_id = ? AND id = ?

-- name: org.completeDelegationRevocation
DELETE FROM delegation_revocation WHERE org_id = ? AND id = ? AND principal_id = ?

-- name: org.listOrgUnits
SELECT id, parent_id AS parentId, kind, name, org_code AS orgCode, path
         FROM org_unit WHERE org_id = ? AND disabled_at IS NULL ORDER BY path

-- name: org.listOrgUnitKinds
SELECT kind, rank, allowed_parents AS allowedParents, segment, singleton_per_parent AS singletonPerParent
         FROM org_unit_kind WHERE org_id = ? ORDER BY rank, kind

-- name: org.getOrgUnitKind
SELECT kind, rank, allowed_parents AS allowedParents, segment, singleton_per_parent AS singletonPerParent
         FROM org_unit_kind WHERE org_id = ? AND kind = ?

-- name: org.insertOrgUnitKind
INSERT INTO org_unit_kind (org_id, kind, rank, allowed_parents, segment, singleton_per_parent)
       VALUES (?, ?, ?, ?, ?, ?)

-- name: org.updateOrgUnitKind
UPDATE org_unit_kind SET rank = ?, allowed_parents = ?, segment = ?, singleton_per_parent = ?
 WHERE org_id = ? AND kind = ?

-- name: org.deleteOrgUnitKind
DELETE FROM org_unit_kind WHERE org_id = ? AND kind = ?

-- name: org.kindHoldingSegment
SELECT kind FROM org_unit_kind WHERE org_id = ? AND segment = ?

-- name: org.unitsOfKind
SELECT COUNT(*) AS count FROM org_unit WHERE org_id = ? AND kind = ?

-- name: org.duplicateSingleton
SELECT parent_id AS parentId FROM org_unit
 WHERE org_id = ? AND kind = ? GROUP BY parent_id HAVING COUNT(*) > 1

-- name: org.singletonOf
SELECT id FROM org_unit WHERE org_id = ? AND kind = ? AND parent_id = ? LIMIT 1

-- name: org.unitState
SELECT kind, parent_id AS parentId, path, disabled_at AS disabledAt
         FROM org_unit WHERE org_id = ? AND id = ?

-- name: org.unitByPath
SELECT id, disabled_at AS disabledAt FROM org_unit WHERE org_id = ? AND path = ?

-- name: org.childUnits
SELECT COUNT(*) AS count FROM org_unit WHERE org_id = ? AND parent_id = ?

-- name: org.unitBudgetLimits
SELECT COUNT(*) AS count FROM budget_limit
 WHERE org_id = ? AND target_kind = 'unit' AND target_id = ?

-- name: org.unitRateLimits
SELECT COUNT(*) AS count FROM rate_limit
 WHERE org_id = ? AND target_kind = 'unit' AND target_id = ?

-- name: org.unitDelegations
SELECT COUNT(*) AS count FROM delegations
 WHERE org_id = ? AND scope_unit_id = ?

-- name: org.disableUnit
UPDATE org_unit SET disabled_at = ? WHERE org_id = ? AND id = ?

-- name: org.budgetHard
SELECT hard_micros AS hardMicros FROM budget_limit
 WHERE org_id = ? AND target_kind = 'unit' AND target_id = ? AND budget_window = ?;

-- name: org.budgetReservedUnder
SELECT COALESCE(SUM(l.hard_micros), 0) AS reserved
  FROM budget_limit l
  JOIN org_unit u ON u.org_id = l.org_id AND u.id = l.target_id
 WHERE l.org_id = ? AND l.target_kind = 'unit'
   AND l.budget_window = ? AND u.parent_id = ?
   AND l.target_id != ?;

-- name: org.rebuildDelegations.rename
ALTER TABLE delegations RENAME TO delegations_pre_d84

-- name: org.rebuildDelegations.copy
INSERT INTO delegations (id, org_id, principal_id, scope_unit_id, capability)
SELECT id, org_id, principal_id,
       COALESCE(project_id, team_id, department_id, org_id),
       CASE role
         WHEN 'org_admin' THEN 'admin'
         WHEN 'department_admin' THEN 'operator'
         WHEN 'team_admin' THEN 'viewer'
         WHEN 'project_admin' THEN 'viewer'
         ELSE 'operator'
       END
  FROM delegations_pre_d84

-- name: org.rebuildDelegations.drop
DROP TABLE delegations_pre_d84

-- name: org.listOrgUnitChildren
-- One level of non-disabled nodes under a parent. With no parent id (the root
-- request) the visible roots are returned: a node whose parent is null or lies
-- OUTSIDE the effective scope. That keeps a delegated admin's subtree rooted
-- at its boundary node instead of showing an empty tree (D84). The scope prefix
-- (path = scope OR path LIKE scope/<descendants>) filters in the WHERE clause,
-- before LIMIT/OFFSET, so `levelTotal` stays an honest count of visible nodes.
-- `childCount` counts non-disabled direct children of each node.
SELECT u.id,
       u.parent_id AS parentId,
       u.kind,
       u.name,
       u.org_code AS orgCode,
       u.path,
       (SELECT COUNT(*) FROM org_unit c
          WHERE c.org_id = u.org_id AND c.parent_id = u.id
            AND c.disabled_at IS NULL) AS childCount,
       COUNT(*) OVER() AS levelTotal
  FROM org_unit u
 WHERE u.org_id = ?
   AND (? = 1 OR u.parent_id IS ?)
   AND u.disabled_at IS NULL
   AND (u.path = ? OR u.path LIKE ? ESCAPE '\')
   AND (? = 0 OR u.parent_id IS NULL OR NOT EXISTS (
         SELECT 1 FROM org_unit p
          WHERE p.org_id = u.org_id AND p.id = u.parent_id
            AND p.disabled_at IS NULL
            AND (p.path = ? OR p.path LIKE ? ESCAPE '\')))
 ORDER BY u.path
 LIMIT ? OFFSET ?

-- name: org.searchOrgUnits
-- Keyword search over name and materialized path only, case-insensitive, with
-- LIKE wildcards in the keyword escaped. The scope prefix and the keyword both
-- filter in the WHERE clause, before LIMIT, so `matchTotal` is the honest
-- number of visible matches.
SELECT u.id,
       u.parent_id AS parentId,
       u.kind,
       u.name,
       u.org_code AS orgCode,
       u.path,
       COUNT(*) OVER() AS matchTotal
  FROM org_unit u
 WHERE u.org_id = ?
   AND u.disabled_at IS NULL
   AND (u.path = ? OR u.path LIKE ? ESCAPE '\')
   AND (LOWER(u.name) LIKE ? ESCAPE '\' OR LOWER(u.path) LIKE ? ESCAPE '\')
 ORDER BY u.path
 LIMIT ?

-- ─────────────────────────────────────────────────────────────────────────────
-- The UUID identity backfill (one pass per tenant)
-- ─────────────────────────────────────────────────────────────────────────────

-- name: org.identityBackfillDone
SELECT org_id AS orgId FROM org_identity_backfill WHERE org_id = ?

-- name: org.markIdentityBackfill
INSERT INTO org_identity_backfill (org_id, migrated_at) VALUES (?, ?)

-- Replace an old id in place. No foreign keys are declared, so parent_id and
-- every live reference are rewritten separately and the order is immaterial.
-- name: org.setUnitIdentity
UPDATE org_unit SET id = ?, parent_id = ?, segment = ?, path = ?, path_version = 3
 WHERE org_id = ? AND id = ?

-- name: org.rewriteBudgetLimitTarget
UPDATE budget_limit SET target_id = ?
 WHERE org_id = ? AND target_kind = 'unit' AND target_id = ?

-- name: org.rewriteBudgetExceptionTarget
UPDATE budget_exception SET target_id = ?
 WHERE org_id = ? AND target_kind = 'unit' AND target_id = ?

-- name: org.rewriteRateLimitTarget
UPDATE rate_limit SET target_id = ?
 WHERE org_id = ? AND target_kind = 'unit' AND target_id = ?

-- name: org.rewriteDelegationScope
UPDATE delegations SET scope_unit_id = ? WHERE org_id = ? AND scope_unit_id = ?

-- name: org.insertIdentityHistory
INSERT INTO org_unit_identity_history (org_id, old_id, new_id, old_path, new_path, renamed_at)
VALUES (?, ?, ?, ?, ?, ?)
