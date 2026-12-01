-- name: budget.readLimit
SELECT id, target_kind AS targetKind, target_id AS targetId,
              budget_window AS budgetWindow, warn_micros AS warnMicros,
              hard_micros AS hardMicros, anchor_at AS anchorAt, created_at AS createdAt
         FROM budget_limit WHERE org_id = ? AND id = ?

-- name: budget.bumpBudgetVersion
INSERT INTO budget_config_version (org_id, version, timezone, updated_at)
       VALUES (?, 1, 'UTC', ?)
       ON CONFLICT (org_id) DO UPDATE
         SET version = budget_config_version.version + 1,
             updated_at = excluded.updated_at

-- name: budget.bumpBudgetVersion.2
SELECT version FROM budget_config_version WHERE org_id = ?

-- name: budget.budgetVersion
SELECT version FROM budget_config_version WHERE org_id = ?

-- name: budget.setBudgetTimezone
INSERT INTO budget_config_version (org_id, version, timezone, updated_at)
         VALUES (?, 1, ?, ?)
         ON CONFLICT (org_id) DO UPDATE
           SET version = budget_config_version.version + 1,
               timezone = excluded.timezone,
               updated_at = excluded.updated_at

-- name: budget.setBudgetTimezone.2
SELECT version FROM budget_config_version WHERE org_id = ?

-- name: budget.createBudgetTag
INSERT INTO budget_tag (org_id, id, name, created_at) VALUES (?, ?, ?, ?)

-- name: budget.findBudgetTagByName
SELECT id FROM budget_tag WHERE org_id = ? AND name = ? LIMIT 1

-- name: budget.listBudgetTags
SELECT org_id AS orgId, id, name, created_at AS createdAt FROM budget_tag WHERE org_id = ? ORDER BY name

-- name: budget.deleteBudgetTag
SELECT id FROM budget_limit WHERE org_id = ? AND target_kind = 'budget_tag' AND target_id = ? LIMIT 1

-- name: budget.deleteBudgetTag.2
DELETE FROM budget_tag WHERE org_id = ? AND id = ?

-- name: budget.assertBudgetTarget
SELECT id FROM org_unit WHERE org_id = ? AND id = ?

-- name: budget.assertBudgetTarget.2
SELECT id FROM budget_tag WHERE org_id = ? AND id = ?

-- name: budget.assertBudgetTarget.3
SELECT id FROM virtual_key WHERE org_id = ? AND id = ?

-- name: budget.createBudgetLimit
INSERT INTO budget_limit
           (org_id, id, target_kind, target_id, budget_window, warn_micros, hard_micros, anchor_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)

-- name: budget.listBudgetLimits
SELECT id, target_kind AS targetKind, target_id AS targetId,
              budget_window AS budgetWindow, warn_micros AS warnMicros,
              hard_micros AS hardMicros, anchor_at AS anchorAt, created_at AS createdAt
         FROM budget_limit WHERE org_id = ? ORDER BY target_kind, target_id, budget_window

-- name: budget.listRateLimits
SELECT id, target_kind AS targetKind, target_id AS targetId,
              rpm, tpm, created_at AS createdAt
         FROM rate_limit WHERE org_id = ? ORDER BY target_kind, target_id

-- name: budget.createRateLimit
INSERT INTO rate_limit (org_id, id, target_kind, target_id, rpm, tpm, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)

-- name: budget.updateRateLimit
UPDATE rate_limit SET rpm = ?, tpm = ? WHERE org_id = ? AND id = ?

-- name: budget.deleteRateLimit
DELETE FROM rate_limit WHERE org_id = ? AND id = ?

-- name: budget.updateBudgetLimit
UPDATE budget_limit SET warn_micros = ?, hard_micros = ? WHERE org_id = ? AND id = ?

-- name: budget.deleteBudgetLimit
DELETE FROM budget_limit WHERE org_id = ? AND id = ?

-- name: budget.createBudgetException
INSERT INTO budget_exception
           (org_id, id, target_kind, target_id, budget_window, extra_micros, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)

-- name: budget.listBudgetExceptions
SELECT id, org_id AS orgId, target_kind AS targetKind, target_id AS targetId,
              budget_window AS window, extra_micros AS extraMicros,
              expires_at AS expiresAt, created_at AS createdAt
         FROM budget_exception WHERE org_id = ? ORDER BY expires_at

-- name: budget.deleteBudgetException
DELETE FROM budget_exception WHERE org_id = ? AND id = ?

-- name: budget.budgetSnapshot
SELECT timezone FROM budget_config_version WHERE org_id = ?

-- name: budget.budgetTimezone
SELECT timezone FROM budget_config_version WHERE org_id = ?
