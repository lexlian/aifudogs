# `@aifudogs/gateway-distribution`

The data-plane half of signed policy-bundle distribution (D37).

- **`HttpPolicyClient`** fetches the current signed bundle and holds an SSE
  stream open. Every emission is a **complete** bundle; there are no deltas.
- **`RemotePolicy`** verifies each bundle with the deployment signer, builds a
  new `PolicyEvaluator`, and swaps one reference. A bundle that fails
  verification never becomes current.
- **Last-known-good** is cached to disk and verified on startup, so a control
  plane that is down does not stop a previously-started deployment. A first
  boot with neither a cache nor a source is a startup failure.
- **Per-tenant fail-open** is explicit (`failOpenTenants`); every other tenant
  is denied while no bundle is current, and the reason is `policy_unavailable`.

The server side is `PolicyDistributor` and `LiveAdminPolicy` in
`@aifudogs/gateway-control`; the control server owns the SSE response.
