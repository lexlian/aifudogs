# Support

Where to take a question, a problem, or a report.

| You want to… | Go to | Response |
|---|---|---|
| Report a **bug** | [`.github/ISSUE_TEMPLATE/bug_report.yml`](.github/ISSUE_TEMPLATE/bug_report.yml) | A maintainer triages it into the tracker |
| Propose a **capability** | [`.github/ISSUE_TEMPLATE/feature_request.yml`](.github/ISSUE_TEMPLATE/feature_request.yml) | Discussed, then decided — a proposal may change a principle, and that is the point of raising it |
| Report a **vulnerability** | [`SECURITY.md`](SECURITY.md) — the private channel | Acknowledged within 3 days; see the SLA table there |
| Ask how to **run** it | [`docs/using-the-cli-and-test-client.md`](docs/using-the-cli-and-test-client.md) and the [CLI reference](#3) below | Self-service |
| Ask how to **operate** it | [`docs/runbooks/`](docs/runbooks/) | Self-service |
| Understand **what it is meant to do** | [`docs/enterprise-llm-gateway-design.md`](docs/enterprise-llm-gateway-design.md), [`docs/architecture.md`](docs/architecture.md) | Self-service |
| Ask a **question** | [GitHub Issues](https://github.com/lexlian/aifudogs/issues/new) | Community |

> **Where a question goes.** Discussions is not enabled on the repository, so
> a question is an issue with the "Not sure" component, or a question in the
> pull request or thread that raised it.

## 1. Before you report a bug

Three checks save a round trip:

1. **Is it a known limitation?** The design documents record the boundaries
   on purpose. `docs/enterprise-llm-gateway-design.md` §8 lists the
   principles; `docs/architecture.md` §9 lists the operational traps.
2. **Is the local check already telling you?**
   ```bash
   node packages/cli/bin/aifudogs.mjs doctor --json
   ```
   `doctor` is a **live** check — it exits 1 when the server is not running,
   and its `models-gate` asserts that `/v1/models` returns 401 unauthenticated.
3. **Is it an operator problem rather than a bug?** Load, throughput and
   region-loss behaviour have their own runbooks below.

## 2. Operator runbooks

| Runbook | When |
|---|---|
| [`docs/runbooks/load-harness.md`](docs/runbooks/load-harness.md) | Load testing against a real model server |
| [`docs/runbooks/perf-traffic.md`](docs/runbooks/perf-traffic.md) | Throughput and latency characterisation |
| [`docs/runbooks/region-loss.md`](docs/runbooks/region-loss.md) | A provider region is unreachable or degraded |

Each runbook lists the metrics it reads; `docs/architecture.md` §3–§5 names
their producers.

## 3. The command surface

The full surface, with every flag, is §3 of
[`docs/using-the-cli-and-test-client.md`](docs/using-the-cli-and-test-client.md).

```bash
node packages/cli/bin/aifudogs.mjs <serve|admin|control|doctor|config|budgets|keys|org|cache|registry|audit|vendor|version>
```

Two of these are worth knowing before anything else:

```bash
aifudogs doctor        # a live check; exits 1 when the server is not running
aifudogs config check  # validates the YAML config and refuses JSON
```

`dataDir` is relative to the **current working directory** — run from the
repository root, or you will silently create a second data directory.

## 4. What a good report contains

- The output of `aifudogs version --json`.
- The exact error text, not a paraphrase.
- The smallest request or command that shows the problem — a `curl`
  transcript is ideal.
- **No credentials.** No provider keys, no virtual keys (`sk-gw-…`), no
  `AIFUDOGS_CONTROL_ADMIN_KEY`, no customer traffic, no live tenant
  information. If a report contains one of these, it is not a report, it is
  an incident — rotate the credential and open a security report.

## 5. Where the work is tracked

Work is tracked in [GitHub issues](https://github.com/lexlian/aifudogs/issues).
Search before opening one: a duplicate splits the discussion.

To pick up work, read [`CONTRIBUTING.md`](CONTRIBUTING.md): the build, the
gates, the commit convention, and the vendored-tree discipline.
