# Runbook — control-plane and region loss

The posture: **a region loss degrades the gateway, it does not stop
it.** The data plane is the serving path; the control plane distributes signed
configuration into it. When the control plane is unreachable, the data plane
keeps serving the last signed policy bundle and budget snapshot it verified.

## 1. What is local and what is shared

| State | Lives in | Crosses a region? |
|---|---|---|
| Policy bundle | Signed, fetched over SSE, cached at `policy.remote.cache` | Replicated by the control plane; the data plane keeps the last good copy |
| Budget snapshot | Signed, fetched from the control plane, cached at `budgets.cachePath` | Same |
| Budget counters / reservations | Redis at `state.redis` | **Region-local.** The design's cost of a two-region deployment is that a team's headroom is per-region; that is a budget-policy decision, not a code one |
| Usage ledger | Append-only JSONL per instance | Shipped to the control plane; the control plane merges by request id |
| Admin sessions | `control.sqlite` (`SqliteSessionStore`) | Survives a process restart; a second control-plane instance over the same store accepts the session |
| Audit chain | NDJSON per instance + signed anchors | Ships to the SIEM; the control plane verifies the anchor |
| Audit/checkpoint anchors | Anchor log next to the ledger | The verifier reads the same path the producer writes |

## 2. Detection

| Symptom | Signal |
|---|---|
| Control plane unreachable | `policy.distribution-error` log lines; the data plane still serves |
| Budget snapshot stale | `gateway_budget_snapshot_age_seconds`; alert `GatewayBudgetSnapshotStale` |
| Bad signed bundle | `gateway_policy_verification_failures_total`; alert `GatewayPolicyVerificationFailure` |
| Redis (state) unreachable | Readiness is still 200 for the data plane; budget operations fail **closed** (`402`/`503`) — this is by design |
| Provider region degraded | `gateway_provider_error_total`; alert `GatewayProviderErrorRate` |
| Audit export stalled | `gateway_ledger_pending_records` / the SIEM sink's retry; alert `GatewayLedgerLag` |
| Guardrail silently failing | `gateway_guardrail_degraded_total`; alert `GatewayGuardrailDegraded` |

`GET /readyz` answers for **this instance only**. It must not fail because the
control plane is down; a readiness check on a control dependency is a restart
storm waiting to happen (the edge tier, `deploy/`).

## 3. Region loss — response

1. **Confirm the data plane is serving.** Check one canary request through the
   edge tier; `/readyz` on each instance should be 200.
2. **Check the staleness bounds.** The policy bundle and budget snapshot stay
   in force. Watch `gateway_budget_snapshot_age_seconds`; past the configured
   bound the alert fires, and the snapshot is still applied. A stale budget is
   safer than an unenforced one (AP8).
3. **Do not restart the data plane for a control-plane outage.** A restart is
   safe (the cache is read first and verified) but unnecessary; the running
   process already holds the last-good bundle.
4. **If the loss is the control plane's storage**, restore `control.sqlite`
   from its backup before restarting it. Admin sessions, delegations, budget
   limits and the audit trail all live there. The data plane does not need the
   restore to keep serving.
5. **If the loss is the region itself**, move traffic at the edge (DNS/LB
   weight) to the surviving region's data plane. The surviving region has its
   own signed policy and budget snapshot; it does not need the failed region's
   control plane.

## 4. Recovery

1. Start the control plane over the restored database:
   `aifudogs control serve --config <config>`.
2. Confirm it signs with the deployment's pinned secret
   (`AIFUDOGS_CONTROL_SIGNING_SECRET`, or `controlPlane.signingSecret`). A
   secret mismatch is a *verification failure* at the data plane, not a
   reconnect: the bundle is refused and the last good one stays.
3. Nudge each data plane to reload the budget snapshot
   (`SIGHUP`, or the co-located writer event). The policy stream reconnects on
   its own with backoff.
4. Verify:
   - `POST /admin/api/admin/policy/recompile` returns the new bundle;
   - the data plane's `policyVersion()` advanced;
   - `gateway_policy_verification_failures_total` is flat;
   - a canary request is 200.
5. Run the nightly reconciliation for any period that closed during the
   outage: `aifudogs control reconcile --period YYYY-MM --invoice <file>`.
   Exit `3` means the month did not reconcile or price writes are on hold.

## 5. Tested evidence

| Claim | Test |
|---|---|
| Serves through a control-plane outage; readiness stays green; reload resumes | [`tests/integration/region-loss.spec.ts`](../../tests/integration/region-loss.spec.ts) |
| A first boot with no cache and no control plane fails loudly | same file |
| A session minted by one control-plane instance is accepted by another, across a restart | [`tests/integration/control-sessions.spec.ts`](../../tests/integration/control-sessions.spec.ts) |
| Two data planes behind real nginx share one budget counter; a mid-stream kill loses no reservation | [`tests/integration/two-instance-l7.spec.ts`](../../tests/integration/two-instance-l7.spec.ts) |
| A rolling deploy drops no in-flight request | [`tests/integration/rolling-deploy.spec.ts`](../../tests/integration/rolling-deploy.spec.ts) |
| The audit chain verifies against its anchor after a producer restart | [`tests/integration/audit-publish.spec.ts`](../../tests/integration/audit-publish.spec.ts) |

## 6. Not covered

- **Region-local Redis is a single point of failure** for budget enforcement.
  The state client reconnects, but while Redis is unreachable the budget
  operations fail closed. A cross-region Redis (or a replicated one) is a
  storage-provider task, not a data-plane one.
- **The ledger is not merged across regions.** Each instance appends locally
  and ships; the control plane upserts by request id. Two regions writing to
  two control planes is a billing-period decision, not a failover one.
- **DNS/LB failover automation.** The runbook states the steps; the mechanism
  is the operator's edge tier (`deploy/`).
