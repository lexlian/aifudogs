# Security Policy

The gateway holds provider credentials, enforces budgets, and produces
tamper-evident audit evidence. A vulnerability here is an enterprise incident,
not a bug report. This policy says where to report one, what happens next,
and what a report must not contain.

**Do not report a vulnerability through a public GitHub Issue, a pull request,
a chat channel, or a discussion.** Those are public from the moment you post
them.

---

## Reporting a vulnerability

### Primary channel — GitHub private vulnerability reporting

1. Open the repository on GitHub.
2. Go to the **Security** tab.
3. Select **Report a vulnerability**.

That opens GitHub's private advisory form. The report is visible only to the
maintainers until a decision is published, and it gives the disclosure a
tracked identity (an advisory id) rather than a mail thread.

> If the **Report a vulnerability** button is absent, the repository owner has
> not enabled private vulnerability reporting. Open a **non-public** advisory
> manually at
> `https://github.com/lexlian/aifudogs/security/advisories/new`
> and ask the owner to enable the feature. Do not fall back to a public issue.

### What to include

| Field | Why it matters |
|---|---|
| Affected version | The gateway version is `aifudogs version`; `aifudogs version --json` gives it machine-readably. |
| Component | Data plane, control plane, console, CLI, native SSE scanner, or the vendored tree. |
| Impact | What an attacker gains: credential disclosure, budget bypass, audit-tamper, request smuggling, privilege escalation, denial of service. |
| Reproduction | The smallest request or command that shows it. A `curl` transcript is ideal. |
| Your configuration class | Loopback vs. reverse-proxied, OIDC vs. static key, Redis present or absent. |

### What a report must not contain

- **Provider API keys, virtual keys, or the `AIFUDOGS_CONTROL_ADMIN_KEY`.**
- **Customer data, prompts, completions, or any tenant's traffic.**
- **Live tenant identifiers, budget data, or audit records.**
- **A proof-of-concept that touches production.**

If a proof of concept needs a credential to run, say so and describe the
credential in shape only (`sk-gw-…`, a JWT with `aud=…`). A maintainer can
reproduce with a scratch credential; a leaked one is a second incident.

---

## Response

| Stage | Target |
|---|---|
| Acknowledgement | 3 business days |
| Triage and severity assessment | 10 business days |
| Fix or mitigation plan for a confirmed issue | 30 days from triage |
| Advisory publication | On fix, or on expiry of the 90-day disclosure window, whichever comes first |

Severity follows the usual shape: remote unauthenticated compromise is
critical; anything requiring a valid tenant credential and bounded by the
tenant's own quota is a lower severity. The gateway's threat model is in
[`docs/enterprise-llm-gateway-design.md`](docs/enterprise-llm-gateway-design.md)
— read it before assessing.

### Safe harbour

Good-faith research is welcome. You will not be held liable for:

- accidental disclosure of customer data **as long as you redact it and stop
  once you have it**;
- accessing data that belongs to **another tenant** — do not read other
  tenants' traffic;
- degrading the service through **load testing** — use a scratch deployment,
  not a production one;
- creating accounts, or using accounts you created yourself.

If a finding requires deliberately weakening a control (for example, running
the gateway with `--no-auth` to reach an unreachable path) **state that in
the report** so the maintainer can reproduce it.

---

## Supported versions

Security fixes land on the newest release. The project is pre-1.0: there is no
long-term-support branch, and there are no backports to older minors.

| Version | Supported | Notes |
|---|---|---|
| `0.1.3` | ✅ | Current release. |
| `0.1.0` | ✅ | Previous release. |
| `0.0.2` | ✅ | Earlier release. |
| `0.0.x` | ✅ | Earlier patch line. |

**No image is published to a registry.** The `Dockerfile` in this repository
builds one locally, so `docker pull aifudogs/gateway:<version>` fails. The npm
package and the portable release asset are the published artifacts — report a
vulnerability against the version you installed from one of those.

Every first-party source file carries `// SPDX-License-Identifier: Apache-2.0`
and the release ships a CycloneDX SBOM (`sbom.cdx.json`) plus a generated
`NOTICE`. Use the SBOM to decide whether a component in your deployment is
affected.

---

## What is in scope

| In scope | Out of scope |
|---|---|
| The gateway data plane, control plane, console, and CLI | The upstream providers themselves — report those to the provider |
| The hand-written SSE scanner (`packages/native-sse`) and its pure-JS counterpart | Vulnerabilities in a dependency that the OSV scan already flags — those are upstream issues |
| The vendored Cordis framework layer (`vendor/`) | Denial of service from an authorised tenant exceeding its own budget |
| Authentication, key rotation, identity resolution, and tenant isolation | Missing features — those are feature requests |
| The append-only usage ledger and the audit hash chain | Operator misconfiguration (a listener bound to a public interface without a credential family — the gateway refuses to start) |

A vendored-tree finding is still worth reporting: the maintainer owns the
patch, so it is fixed here rather than upstream. The patch log is in
[`vendor/README.md`](vendor/README.md).

---

## Known exposure

The gateway is **not** hardened against a hostile network by default:

- It has **no anonymous mode**. It refuses to start without a credential
  family, and a config `apiKeys` list is refused on a non-loopback listener.
  If you have bound it to a public interface, you have configured credentials
  — the point of this policy is that those credentials are the perimeter.
- The **control plane** needs an admin credential:
  `AIFUDOGS_CONTROL_ADMIN_KEY`, or the `controlPlane.adminToken` setting.
  Without one, a bootstrap token is printed once. Without either,
  `/admin/api/admin/*` answers 401.
- **Tenant isolation** is a property of the deployment, not of the process.
  Reviewing the tenant mapping in your configuration is an operator task; the
  threat model assumes it is correct.

---

## From report to fix

The route from a report to a scanned fix already exists in the repository:

| Step | Where |
|---|---|
| The dependency closure is scanned for known advisories | `bun run verify:osv` — see [`docs/specs/standards/osv.md`](docs/specs/standards/osv.md) |
| The components of a release are enumerated | `bun run gen:sbom` → `sbom.cdx.json` |
| Attribution for the release is regenerated | `bun run gen:notice` → `NOTICE` |
| Every change must pass the gate chain | `bun run verify:all` (see [`CONTRIBUTING.md`](CONTRIBUTING.md)) |

Work is tracked in the [GitHub issue tracker](https://github.com/lexlian/aifudogs/issues);
the issue number appears in the commit subject.

---

## Reporting a dependency vulnerability

Do not open a report here for a vulnerability in an upstream package. Two
routes, in order:

1. Check whether it is already known: `bun run verify:osv` scans the
   production closure against the OSV database.
2. If it is not, report it **upstream** to the package's maintainers, and
   open a note here only if the gateway's handling of that package makes the
   issue worse than the upstream impact.

---

## Versions of this policy

| Version | Date | Change |
|---|---|---|
| 1 | 2026-11-27 | First published policy, covering the `0.0.x` line. |
