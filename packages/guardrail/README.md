# @aifudogs/gateway-guardrail

The Tier-A content guardrail (R2-a): deterministic PII and secret
detection at the `egressGuard` phase, and a sliding-window inspector over the
streamed response.

## Why Tier A

Tier A is the deterministic tier of the moderation engine: regex and
checksums, always inline, under a millisecond, with **no model, no vendor SDK,
and no network call**. It is the first guardrail because it makes the
compliance story concrete without adding anything to the dependency closure
(AP5) and without a cloud moderation dependency.

A syntactic match is not a hit. A 16-digit number is only a card when it passes
Luhn; an SSN-shaped string is only an SSN in an issued range. False positives
are filtered at the rule.

## The two surfaces

| Phase | What it inspects | On a hit |
|---|---|---|
| `egressGuard` | The request messages and any tool-call arguments, before the provider call | `block` throws `forbidden` and no token is spent; `revise` rewrites the request; `monitor` records |
| `streamChunk` | Decoded `text-delta` output, through a bounded rolling window | `block` aborts the upstream and ends the stream with a terminal frame; `revise` rewrites the chunk; `monitor` records |

The window is what makes streaming inspection possible: a pattern split across
two SSE frames is reconstructed and caught, while memory stays constant
regardless of stream length.

## Policy modes

| Mode | Behaviour |
|---|---|
| `monitor` | Flag and record; never block. **The default for a new policy.** |
| `revise` | Mask the matched span and continue. |
| `block` | Refuse the request (pre-egress) or abort the stream (output). |
| `off` | Disabled, and **recorded as a compliance exception**, not merely absent. |

A degraded detector is never presented as a clean one: the decision carries
`degraded: true`, the metric series records it, and `block` mode treats an
unevaluable payload as a refusal (AP8).

## Usage

```ts
import { firstPartyPlugins } from '@aifudogs/gateway-first-party-plugins'

const plugins = firstPartyPlugins({
  identity,
  registry,
  guardrail: { mode: 'monitor', onDecision: decision => metrics.decided(decision) },
})
```

Or directly:

```ts
import { guardrailPlugin } from '@aifudogs/gateway-guardrail'

runtime.use(guardrailPlugin({ mode: 'block' }))
```

## Configuration

In `gateway.config.yaml`:

```yaml
guardrail:
  mode: monitor
  windowSize: 1024
  rules:
    file: guardrail.rules.yaml   # resolved relative to this config file
    mode: extend                 # extend (default) | replace
    disable: [pii.phone-nanp]
```

The **detectors are data**. `src/rules/pack.ts` holds the 19 shipped rules as
`RuleSpec` values; `compileRulePack()` validates them and `src/rules/profile.ts`
refuses a pattern that could backtrack (no backreferences, lookbehind, named
groups, or an unbounded quantifier nested in an unbounded group). A rule file
adds patterns and names the built-in checks (`luhn`, `ssn-ranges`,
`ipv4-octets`, `iban-shape`, `cn-id-mod11`, `gb32100`,
`has-digit-and-letter`) — it can never supply a function.

`defaultRules()` compiles a fresh copy of the shipped pack, so a deployment can
extend or replace it. The CLI loads the operator file before the listener opens
and turns every fault into a `StartupError`.
