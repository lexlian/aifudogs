-- name: schema.all
CREATE TABLE IF NOT EXISTS organizations (
  id {{text}} PRIMARY KEY,
  name {{text}} NOT NULL,
  created_at {{text}} NOT NULL
);
CREATE TABLE IF NOT EXISTS org_unit_kind (
  org_id {{text}} NOT NULL,
  kind {{text}} NOT NULL,
  rank INTEGER NOT NULL,
  allowed_parents {{text}} NOT NULL,
  segment {{text}} NOT NULL,
  singleton_per_parent {{text}} NOT NULL DEFAULT 'false',
  PRIMARY KEY (org_id, kind)
);
-- The materialized path is parsed back into kinds, so a segment may belong to
-- exactly one kind per organization (D80). An ambiguous segment makes the
-- parse wrong, so the store refuses it long before the index does.
CREATE UNIQUE INDEX IF NOT EXISTS org_unit_kind_segment ON org_unit_kind (org_id, segment);
CREATE TABLE IF NOT EXISTS org_unit (
  org_id {{text}} NOT NULL,
  id {{text}} NOT NULL,
  parent_id {{text}},
  kind {{text}} NOT NULL,
  name {{text}} NOT NULL,
  -- Optional operator-entered short reference (at most 16 characters). An
  -- empty string or NULL means the unit carries none.
  org_code {{text}},
  -- Mutable display slug derived from `name`. The id (a UUID for every
  -- non-root unit) is the immutable identity; the slug is the human-readable
  -- part of the paired materialized path and changes on rename.
  segment {{text}} NOT NULL DEFAULT '',
  path {{text}} NOT NULL,
  -- 3 = `<org>/<segment>/<uuid>/<segment>/<uuid>…` (leaf is the id). The
  -- writer stamps 3; older versions are rebuilt in place on first read.
  path_version INTEGER NOT NULL DEFAULT 3,
  created_at {{text}} NOT NULL,
  -- Set when the unit is deactivated rather than deleted (D80): the row and
  -- its history stay, and the unit may not take new credentials.
  disabled_at {{text}},
  -- The tag a key issued under this unit inherits at issuance (D83). The tag
  -- is flat and key-bound; this is a convenience default, not a hierarchy.
  default_budget_tag_id {{text}},
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, path)
);
CREATE TABLE IF NOT EXISTS org_tree_meta (
  org_id {{text}} PRIMARY KEY,
  migrated_at {{text}} NOT NULL
);
-- The once-per-tenant witness for the UUID identity backfill. A unit created
-- by an older release carried a human-chosen id; this table records that the
-- tenant's ids, paths and live references have been rewritten, so a re-run is
-- a no-op while a tenant added after the upgrade is left alone.
CREATE TABLE IF NOT EXISTS org_identity_backfill (
  org_id {{text}} PRIMARY KEY,
  migrated_at {{text}} NOT NULL
);
-- Append-only correlation for the in-place id/path rewrite. Ledger and audit
-- rows keep the path snapshot they were written with; this table maps an old
-- identity to the new one so those rows can still be attributed to a unit.
CREATE TABLE IF NOT EXISTS org_unit_identity_history (
  org_id {{text}} NOT NULL,
  old_id {{text}} NOT NULL,
  new_id {{text}} NOT NULL,
  old_path {{text}} NOT NULL,
  new_path {{text}} NOT NULL,
  renamed_at {{text}} NOT NULL,
  PRIMARY KEY (org_id, old_id)
);
CREATE TABLE IF NOT EXISTS departments (
  id {{text}} NOT NULL,
  org_id {{text}} NOT NULL,
  name {{text}} NOT NULL,
  PRIMARY KEY (org_id, id)
);
CREATE TABLE IF NOT EXISTS teams (
  id {{text}} NOT NULL,
  org_id {{text}} NOT NULL,
  department_id {{text}} NOT NULL,
  name {{text}} NOT NULL,
  PRIMARY KEY (org_id, id)
);
CREATE TABLE IF NOT EXISTS projects (
  id {{text}} NOT NULL,
  org_id {{text}} NOT NULL,
  department_id {{text}} NOT NULL,
  team_id {{text}} NOT NULL,
  name {{text}} NOT NULL,
  PRIMARY KEY (org_id, id)
);
CREATE TABLE IF NOT EXISTS applications (
  id {{text}} NOT NULL,
  org_id {{text}} NOT NULL,
  department_id {{text}} NOT NULL,
  team_id {{text}} NOT NULL,
  project_id {{text}} NOT NULL,
  name {{text}} NOT NULL,
  PRIMARY KEY (org_id, id)
);
CREATE TABLE IF NOT EXISTS cost_centres (
  id {{text}} NOT NULL,
  org_id {{text}} NOT NULL,
  code {{text}} NOT NULL,
  name {{text}} NOT NULL,
  parent_id {{text}},
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, code)
);
CREATE TABLE IF NOT EXISTS delegations (
  id {{text}} NOT NULL,
  org_id {{text}} NOT NULL,
  principal_id {{text}} NOT NULL,
  -- D84: the delegation says WHERE (one node of any kind) and WHAT (one of the
  -- three kind-agnostic console roles).
  scope_unit_id {{text}} NOT NULL,
  capability {{text}} NOT NULL DEFAULT 'operator',
  PRIMARY KEY (org_id, id)
);
-- A grant deletion and its recovery intent commit together. The API removes
-- this snapshot only after session invalidation and policy publication finish,
-- so an idempotent DELETE retry can complete a partially applied revocation.
CREATE TABLE IF NOT EXISTS delegation_revocation (
  org_id {{text}} NOT NULL,
  id {{text}} NOT NULL,
  principal_id {{text}} NOT NULL,
  scope_unit_id {{text}} NOT NULL,
  capability {{text}} NOT NULL,
  created_at {{text}} NOT NULL,
  PRIMARY KEY (org_id, id)
);
CREATE TABLE IF NOT EXISTS admin_audit (
  seq {{autoincrement}},
  org_id {{text}} NOT NULL,
  request_id {{text}} NOT NULL,
  actor {{text}} NOT NULL,
  action {{text}} NOT NULL,
  target {{text}} NOT NULL,
  scope {{text}} NOT NULL DEFAULT '',
  outcome {{text}} NOT NULL,
  at {{text}} NOT NULL,
  payload {{json}} NOT NULL
);
CREATE INDEX IF NOT EXISTS admin_audit_org_at ON admin_audit (org_id, at);
CREATE TABLE IF NOT EXISTS scim_directories (
  org_id {{text}} PRIMARY KEY,
  payload {{json}} NOT NULL
);
CREATE TABLE IF NOT EXISTS user_credential (
  org_id {{text}} NOT NULL,
  principal_id {{text}} NOT NULL,
  hash {{text}} NOT NULL,
  salt {{text}} NOT NULL,
  updated_at {{text}} NOT NULL,
  PRIMARY KEY (org_id, principal_id)
);
-- A principal's lifecycle is not a role assignment (D-offboarding). A
-- delegation says which role a principal holds over a subtree; this table says
-- whether the principal may authenticate at all. Absent means active.
CREATE TABLE IF NOT EXISTS principal_status (
  org_id {{text}} NOT NULL,
  principal_id {{text}} NOT NULL,
  status {{text}} NOT NULL CHECK (status IN ('active', 'revoked')),
  revoked_at {{text}},
  reason {{text}},
  updated_by {{text}} NOT NULL,
  updated_at {{text}} NOT NULL,
  PRIMARY KEY (org_id, principal_id)
);
CREATE TABLE IF NOT EXISTS budget_tag (
  org_id {{text}} NOT NULL,
  id {{text}} NOT NULL,
  name {{text}} NOT NULL,
  created_at {{text}} NOT NULL,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, name)
);
CREATE TABLE IF NOT EXISTS budget_limit (
  org_id {{text}} NOT NULL,
  id {{text}} NOT NULL,
  target_kind {{text}} NOT NULL,
  target_id {{text}} NOT NULL,
  budget_window {{text}} NOT NULL,
  warn_micros INTEGER,
  hard_micros INTEGER,
  anchor_at {{text}} NOT NULL,
  created_at {{text}} NOT NULL,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, target_kind, target_id, budget_window)
);
CREATE TABLE IF NOT EXISTS budget_exception (
  org_id {{text}} NOT NULL,
  id {{text}} NOT NULL,
  target_kind {{text}} NOT NULL,
  target_id {{text}} NOT NULL,
  budget_window {{text}} NOT NULL,
  extra_micros INTEGER NOT NULL,
  expires_at {{text}} NOT NULL,
  created_at {{text}} NOT NULL,
  PRIMARY KEY (org_id, id)
);
CREATE TABLE IF NOT EXISTS rate_limit (
  org_id {{text}} NOT NULL,
  id {{text}} NOT NULL,
  target_kind {{text}} NOT NULL,
  target_id {{text}} NOT NULL,
  rpm INTEGER,
  tpm INTEGER,
  created_at {{text}} NOT NULL,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, target_kind, target_id)
);
CREATE TABLE IF NOT EXISTS budget_config_version (
  org_id {{text}} PRIMARY KEY,
  version INTEGER NOT NULL,
  timezone {{text}} NOT NULL DEFAULT 'UTC',
  updated_at {{text}} NOT NULL
);
-- The last policy-bundle revision this control plane published (D37). The
-- counter must outlive the process: a data plane keeps the last verified bundle
-- in its cache and refuses a revision that is not newer, so a restart that
-- began again at 1 would leave every key and policy change unapplied until the
-- counter caught up — silently.
CREATE TABLE IF NOT EXISTS policy_version (
  org_id {{text}} PRIMARY KEY,
  version INTEGER NOT NULL,
  updated_at {{text}} NOT NULL
);
CREATE TABLE IF NOT EXISTS virtual_key (
  org_id {{text}} NOT NULL,
  id {{text}} NOT NULL,
  payload {{json}} NOT NULL,
  updated_at {{text}} NOT NULL,
  PRIMARY KEY (org_id, id)
);
CREATE TABLE IF NOT EXISTS usage_record (
  org_id {{text}} NOT NULL,
  request_id {{text}} NOT NULL,
  completed_at {{text}} NOT NULL,
  payload {{json}} NOT NULL,
  -- Exact UTF-8 byte length of the serialized payload, recorded on upsert so
  -- the usage ledger can report its storage size without reading every row.
  payload_bytes INTEGER NOT NULL DEFAULT 0,
  received_at {{text}} NOT NULL,
  PRIMARY KEY (org_id, request_id)
);
CREATE INDEX IF NOT EXISTS usage_record_period ON usage_record (org_id, completed_at);
CREATE TABLE IF NOT EXISTS catalog_snapshot (
  org_id {{text}} PRIMARY KEY,
  payload {{json}} NOT NULL,
  received_at {{text}} NOT NULL
);
CREATE TABLE IF NOT EXISTS chargeback_statement (
  org_id {{text}} NOT NULL,
  id {{text}} NOT NULL,
  period {{text}} NOT NULL,
  policy {{text}} NOT NULL,
  policy_version {{text}} NOT NULL,
  closed_at {{text}} NOT NULL,
  payload {{json}} NOT NULL,
  PRIMARY KEY (org_id, id)
);
CREATE INDEX IF NOT EXISTS chargeback_statement_period ON chargeback_statement (org_id, period);
CREATE TABLE IF NOT EXISTS role_mapping (
  org_id {{text}} NOT NULL,
  id {{text}} NOT NULL,
  external_role {{text}} NOT NULL,
  gateway_role {{text}} NOT NULL,
  scope {{text}} NOT NULL,
  PRIMARY KEY (org_id, id)
);
CREATE INDEX IF NOT EXISTS role_mapping_external ON role_mapping (org_id, external_role);
CREATE TABLE IF NOT EXISTS abac_rule (
  org_id {{text}} NOT NULL,
  id {{text}} NOT NULL,
  payload {{json}} NOT NULL,
  PRIMARY KEY (org_id, id)
);
CREATE TABLE IF NOT EXISTS service_account_revocation (
  org_id {{text}} NOT NULL,
  jti {{text}} NOT NULL,
  principal_id {{text}} NOT NULL,
  expires_at {{text}} NOT NULL,
  revoked_at {{text}} NOT NULL,
  reason {{text}},
  PRIMARY KEY (org_id, jti)
);
-- The key's model, virtual-model, operation and budget-tag entitlement, projected
-- for the queries the console and the guards need ("which keys reference this
-- virtual model / tag"). The payload in virtual_key stays authoritative (§6.2);
-- these rows are replaced with it in the same transaction.
CREATE TABLE IF NOT EXISTS key_entitlement (
  org_id {{text}} NOT NULL,
  key_id {{text}} NOT NULL,
  kind {{text}} NOT NULL CHECK (kind IN ('model','virtual_model','operation','budget_tag')),
  value {{text}} NOT NULL,
  PRIMARY KEY (org_id, key_id, kind, value)
);
CREATE INDEX IF NOT EXISTS key_entitlement_value ON key_entitlement (org_id, value);
-- The content-egress guardrail policy the control plane serves. One document
-- per tenant, edited from the
-- console and carried in the signed policy bundle so a data plane applies it
-- without a restart. The SSRF network-egress policy is deliberately NOT here:
-- it is a deployment/network control and stays in gateway.config.yaml.
CREATE TABLE IF NOT EXISTS guardrail_policy (
  org_id {{text}} PRIMARY KEY,
  payload {{json}} NOT NULL,
  updated_at {{text}} NOT NULL
);
-- Request-path telemetry the data plane retires from its in-memory minute ring.
-- One row per (org, hour, phase) makes a
-- re-post an idempotent upsert; hour_start is an ISO 8601 hour start so a text
-- comparison is also a chronological one.
CREATE TABLE IF NOT EXISTS telemetry_hours (
  org_id {{text}} NOT NULL,
  hour_start {{text}} NOT NULL,
  phase {{text}} NOT NULL,
  entered INTEGER NOT NULL,
  refused INTEGER NOT NULL,
  faults INTEGER NOT NULL,
  PRIMARY KEY (org_id, hour_start, phase)
);
CREATE INDEX IF NOT EXISTS telemetry_hours_org_start ON telemetry_hours (org_id, hour_start);
-- Cache and compression counters for the same hour, kept beside the per-phase
-- rows so a restart can restore the two value KPIs for the trailing window.
CREATE TABLE IF NOT EXISTS telemetry_hour_kpis (
  org_id {{text}} NOT NULL,
  hour_start {{text}} NOT NULL,
  cache_hits INTEGER,
  cache_misses INTEGER,
  cache_l1_hits INTEGER,
  cache_l1_misses INTEGER,
  compression_requests INTEGER,
  compression_applied INTEGER,
  compression_skipped INTEGER,
  compression_degraded INTEGER,
  compression_tokens_before INTEGER,
  compression_tokens_after INTEGER,
  PRIMARY KEY (org_id, hour_start)
);
-- Price-source acquisition metadata (pricing design §8.5, website acquisition
-- §4). Bytes stay on disk under their digest; these rows are the queryable
-- record the console deliberately does not show yet. One state row per org and
-- declared source — the deployment-level source is modelled per org, like the
-- bundle tables, so the tenant rule holds.
CREATE TABLE IF NOT EXISTS price_source_state (
  org_id {{text}} NOT NULL,
  source_id {{text}} NOT NULL,
  kind {{text}} NOT NULL CHECK (kind IN ('website', 'file')),
  url {{text}},
  -- The 40-hex commit or branch the URL named, when the source pins one.
  ref {{text}},
  loader {{text}} NOT NULL,
  version {{text}} NOT NULL,
  digest {{text}} NOT NULL,
  -- The HTTP validator is a representation token, never a content digest.
  etag {{text}},
  encoding {{text}} NOT NULL DEFAULT 'identity',
  bytes INTEGER NOT NULL,
  priced INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0,
  fetched_at {{text}} NOT NULL,
  checked_at {{text}} NOT NULL,
  next_check_at {{text}},
  outcome {{text}} NOT NULL CHECK (outcome IN ('updated', 'unchanged', 'stale', 'skipped')),
  last_error {{text}},
  updated_at {{text}} NOT NULL,
  PRIMARY KEY (org_id, source_id)
);
-- One row per acquisition attempt, including the ones that changed nothing:
-- "when did we last check, and what did the server say?" is the question the
-- history exists to answer after an invoice dispute.
CREATE TABLE IF NOT EXISTS price_source_fetch (
  seq {{autoincrement}},
  org_id {{text}} NOT NULL,
  source_id {{text}} NOT NULL,
  kind {{text}} NOT NULL,
  url {{text}},
  ref {{text}},
  loader {{text}} NOT NULL,
  version {{text}},
  digest {{text}},
  etag {{text}},
  http_status INTEGER,
  bytes INTEGER,
  outcome {{text}} NOT NULL CHECK (outcome IN ('updated', 'unchanged', 'stale', 'skipped')),
  priced INTEGER,
  skipped INTEGER,
  duration_ms INTEGER,
  error {{text}},
  fetched_at {{text}} NOT NULL
);
CREATE INDEX IF NOT EXISTS price_source_fetch_source ON price_source_fetch (org_id, source_id, fetched_at);
-- GatewayConfigBundle storage (design §4.6 / §10.3). All four tables are
-- org-scoped: ControlPlaneStore refuses a tenant-less query, so the deployment
-- singleton is modelled as one row per org. Versions are append-only; a
-- rollback inserts a new forward version with derived_from pointing at the
-- earlier one, so a counter never rewinds for an offline instance.
CREATE TABLE IF NOT EXISTS gateway_bundle_version (
  org_id {{text}} NOT NULL,
  version INTEGER NOT NULL,
  format_version INTEGER NOT NULL,
  generation {{text}} NOT NULL,
  document {{json}} NOT NULL,
  section_digests {{json}} NOT NULL,
  state {{text}} NOT NULL,
  derived_from INTEGER,
  authored_by {{text}},
  confirmed_by {{text}},
  reason {{text}},
  validation {{json}},
  artifact_dependencies {{json}} NOT NULL,
  signature {{text}} NOT NULL,
  kid {{text}} NOT NULL,
  created_at {{text}} NOT NULL,
  activated_at {{text}},
  PRIMARY KEY (org_id, version)
);
-- A version may carry at most one approval per principal. The author may not
-- approve their own version in `approvals: two` mode (enforced by the caller).
CREATE TABLE IF NOT EXISTS gateway_bundle_approval (
  org_id {{text}} NOT NULL,
  version INTEGER NOT NULL,
  principal_id {{text}} NOT NULL,
  role {{text}} NOT NULL,
  reason {{text}},
  at {{text}} NOT NULL,
  PRIMARY KEY (org_id, version, principal_id)
);
-- One active pointer per org. `version` is the CAS token: 0 means no version
-- has been activated yet, so the first activation can still use compare-and-set.
CREATE TABLE IF NOT EXISTS gateway_bundle_active (
  org_id {{text}} PRIMARY KEY,
  version INTEGER NOT NULL,
  updated_at {{text}} NOT NULL
);
-- Data-plane ACKs: applied version, sections awaiting a restart, last error.
CREATE TABLE IF NOT EXISTS gateway_bundle_instance (
  org_id {{text}} NOT NULL,
  instance_id {{text}} NOT NULL,
  applied_version INTEGER,
  pending_sections {{json}} NOT NULL,
  last_error {{text}},
  restarted_at {{text}},
  reported_at {{text}} NOT NULL,
  PRIMARY KEY (org_id, instance_id)
);
-- Strict-version mode override (§4.11). One row per org; prod ignores it.
CREATE TABLE IF NOT EXISTS gateway_bundle_publish_mode (
  org_id {{text}} PRIMARY KEY,
  strict INTEGER NOT NULL CHECK (strict IN (0, 1)),
  updated_at {{text}} NOT NULL,
  updated_by {{text}} NOT NULL
);
-- Pricing settings. The deployment singleton is one row per org, like
-- the bundle tables, so the tenant rule holds. Config seeds the row on first
-- read; a console override wins until it is cleared. `source` is the effective
-- rate source ('config' | 'manual' | 'safe' | 'none') and is named by `doctor`
-- and `config dump`; it is not the selected price source (below).
CREATE TABLE IF NOT EXISTS pricing_settings (
  org_id {{text}} PRIMARY KEY,
  currency {{text}} NOT NULL,
  currencies {{json}} NOT NULL,
  base_currency {{text}} NOT NULL,
  exchange {{json}},
  source {{text}} NOT NULL,
  as_of {{text}},
  set_by {{text}},
  updated_at {{text}} NOT NULL
);
-- The one selected price source. `Activate` writes this row; the
-- config `pricing.catalog.source` is only the seed. The previous selection is
-- kept so the audited Activate response can name what changed.
CREATE TABLE IF NOT EXISTS price_source_selection (
  org_id {{text}} PRIMARY KEY,
  source_id {{text}} NOT NULL,
  authored_from {{text}},
  updated_at {{text}} NOT NULL,
  updated_by {{text}} NOT NULL
);
-- The authored price catalog (draft and active rows). One row
-- per kind per org: `draft` is filled by sync and survives a refused publish;
-- `active` is written only by publish and is what the data plane bills from.
-- The active row also carries the provenance the console reads.
CREATE TABLE IF NOT EXISTS price_catalog (
  org_id {{text}} NOT NULL,
  kind {{text}} NOT NULL CHECK (kind IN ('active', 'draft')),
  generation INTEGER NOT NULL DEFAULT 0,
  document {{json}} NOT NULL,
  updated_at {{text}} NOT NULL,
  updated_by {{text}} NOT NULL,
  published_at {{text}},
  published_by {{text}},
  PRIMARY KEY (org_id, kind)
);
