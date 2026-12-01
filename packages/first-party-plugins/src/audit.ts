// SPDX-License-Identifier: Apache-2.0
/**
 * The `audit` phase producer.
 *
 * The audit package ([`@aifudogs/gateway-audit`]) owns the canonical JSON, the
 * SHA-256 chain, the checkpoint verifier, the modes, and the sinks. What it
 * never had was a producer: nothing in the shipped gateway wrote a record. This
 * plugin is that producer, and it runs last — after `complete`, so the record
 * carries the priced cost the request actually incurred.
 *
 * The mode shapes the record ([`applyMode`]): `metadata_only` keeps the hashes
 * and drops the text, `full_payload` keeps both. The response digest is
 * recorded in **both** modes, which is what lets an investigator join a
 * full-payload capture to a metadata-only window by hash.
 *
 * When the composition root supplies a redaction policy, the plugin
 * attaches it to the event; `applyMode` consumes `event.redaction` before it
 * hashes, so the stored bytes are already redacted and the decision rides in
 * the chained metadata. No policy means the historical bytes, unchanged.
 *
 * **D-C06-6.** The record states what the control decided, not only that a
 * request happened. The guardrail's mode, action, surface, layer, rules,
 * redaction count, policy version and termination ride on the event, together
 * with the tool-call observation, the route reason and the served model. The
 * `outcome` is decided from the settled facts — a request the audit phase runs
 * for is not automatically an allowed one.
 */

import { AuditChain, resolveControl } from '@aifudogs/gateway-audit'
import type {
  AuditEvent,
  AuditMode,
  AuditRecord,
  AuditRedactionPolicy,
  AuditSink,
  CompiledControlMap,
} from '@aifudogs/gateway-audit'
import {
  CONTROL_CONTEXT_KEY,
  POLICY_DECISION_KEY,
  attributionRecord,
  auditResponse,
  billingFacts,
  billingPriceOf,
  cacheDecision,
  cacheDecisionRecord,
  definePlugin,
  guardrailDecisionRecord,
  guardrailFacts,
  intentClassification,
  phaseOutcomes,
  requestOutcome,
  routeDecisionRecord,
  setAuditRecordHash,
  toolCallFacts,
  traceId,
  writeback,
} from '@aifudogs/gateway-plugin'
import type {
  GatewayPlugin,
  PolicyDecisionRecord,
  RequestScope,
} from '@aifudogs/gateway-plugin'
import type { GatewayRequest } from '@aifudogs/gateway-core'
import { ROUTE_MODEL_VERSION_KEY } from './route.ts'

/** The most input text one record retains (1 MiB). */
export const AUDIT_INPUT_LIMIT = 1024 * 1024

/**
 * The most route candidates one record projects.
 *
 * A virtual model can fan out to many pairs; storing them all would bloat every
 * chained record. The first {@link AUDIT_CANDIDATE_LIMIT} candidates are kept in
 * order and the rest are counted with `candidatesTruncated`, so a large fan-out
 * is visible without being copied wholesale.
 */
export const AUDIT_CANDIDATE_LIMIT = 8

/** One bounded candidate projection, with only facts the route already holds. */
interface CandidateProjection {
  readonly model: string
  readonly provider?: string
  readonly target?: string
  readonly selected: boolean
  readonly reason?: string
}

/**
 * Project the route's ordered candidate set into a compact, bounded shape.
 *
 * `selected` is derived by identity from the route the phase published; a
 * candidate's own `reason` is copied only when the registry supplied one. No
 * rejection reason is invented — where the route holds no reason, the record
 * holds none. Absent or empty candidate sets produce no projection, which
 * keeps records from deployments without failover byte-identical.
 * @param request - the routed request.
 * @returns the projection and its truncation flag, or `undefined`.
 */
function projectCandidates(
  request: GatewayRequest,
): { readonly candidates: readonly CandidateProjection[]; readonly truncated: boolean } | undefined {
  const list = request.candidates
  if (list === undefined || list.length === 0) return undefined
  const truncated = list.length > AUDIT_CANDIDATE_LIMIT
  const selected = request.route
  const candidates = list.slice(0, AUDIT_CANDIDATE_LIMIT).map((candidate, index) => ({
    model: candidate.model,
    ...(candidate.provider !== undefined ? { provider: candidate.provider } : {}),
    ...(candidate.targetId !== undefined ? { target: candidate.targetId } : {}),
    selected: selected === undefined ? index === 0 : candidate === selected,
    ...(candidate.reason !== undefined ? { reason: candidate.reason } : {}),
  }))
  return { candidates, truncated }
}

/** The request facts the audit phase reads from the control-context seam. */
interface ControlContext {
  readonly approver?: string
  readonly modelClass?: string
  readonly residency?: string
}

/** The options the audit producer takes. */
export interface AuditPluginOptions {
  /** The plugin name; defaults to `audit.chain`. */
  readonly name?: string
  /** The chain the record is appended to. */
  readonly chain: AuditChain
  /** The durable sink, when one is configured. */
  readonly sink?: AuditSink
  /** The logging mode for this deployment; defaults to the chain's mode. */
  readonly mode?: AuditMode
  /**
   * Optional versioned redaction policy. Attached to the event so
   * `applyMode` applies it before hashing in both modes; the decision is
   * chained in metadata. Absent means no redaction: existing chains stay
   * byte-identical.
   */
  readonly redaction?: AuditRedactionPolicy
  /**
   * The signed, verified control map. Absent means no clause-level
   * binding: records stay byte-identical to a deployment without controls.
   * The composition root verifies and compiles the artifact at startup, so a
   * request-time failure here is impossible without a code defect.
   */
  readonly controlMap?: CompiledControlMap
  /** The retained input cap; defaults to {@link AUDIT_INPUT_LIMIT}. */
  readonly inputLimit?: number
  /**
   * Called after each record is appended to the in-memory chain and its hash
   * is published to the request scope. The disk write is the sink's concern;
   * a deferred drain, when configured, belongs to the composition root.
   *
   * The composition root owns what happens here — step status, the console
   * window, and any checkpoint or export bookkeeping — not this plugin. It
   * runs inside the audit phase, so a throw degrades the request per the
   * plugin's `fail-open` policy rather than failing a response that was
   * already sent.
   */
  readonly onRecord?: (record: AuditRecord) => void | Promise<void>
}

/** Render the conversation as the audit record's input text. */
function renderInput(request: GatewayRequest, limit: number): { text: string; truncated: boolean } {
  const text = request.messages.map(message => `${message.role}: ${message.content}`).join('\n')
  if (text.length <= limit) return { text, truncated: false }
  return { text: text.slice(0, limit), truncated: true }
}

/**
 * Decide the event outcome from the settled facts.
 *
 * `deny` is a control decision (a guardrail terminated or the policy refused),
 * `error` is a request that failed, `allow` is everything else. A client
 * disconnect is not a denial and not an error: the response was admitted.
 * @param scope - the request scope.
 * @param denied - whether the policy refused.
 * @returns the outcome.
 */
function outcomeOf(scope: RequestScope, denied: boolean): NonNullable<AuditEvent['outcome']> {
  if (denied) return 'deny'
  const settled = requestOutcome(scope)
  if (settled === 'guardrail') return 'deny'
  if (settled === 'error') return 'error'
  return 'allow'
}

/**
 * Write one chained audit record per served request.
 * @param options - the chain, the sink, and the mode.
 * @returns the plugin.
 */
export function auditPlugin(options: AuditPluginOptions): GatewayPlugin {
  const limit = options.inputLimit ?? AUDIT_INPUT_LIMIT
  return definePlugin({
    name: options.name ?? 'audit.chain',
    phase: 'audit',
    // An audit failure must not take a served response down, and it must not
    // be silent either: the runtime records the degradation on the request.
    onError: 'fail-open',
    apply(_ctx, hooks) {
      hooks.on('audit', async (scope, request) => {
        const input = renderInput(request, limit)
        const response = auditResponse(scope)
        const billing = billingFacts(scope)
        // The audit's exact micros and the span's USD float both come from
        // the one billing projection; consume named fields, not a re-read.
        const price = billingPriceOf(billing)
        const trace = traceId(scope)
        const principal = scope.principal
        // The one attribution projection owns the tenant/id/path/family
        // encoding. The event takes its `actor`/`orgId` views; metadata takes
        // exactly the six declared identity keys. The ledger takes the narrower
        // `usage` subset (in `@aifudogs/gateway-http`). `roles` is deliberately
        // not carried — an owner decision; FOCUS re-aggregates StatementLines.
        const { actor, orgId, usage: _usage, ...identityMetadata } = attributionRecord(principal)
        // D-abac-authoring: the verdict and the rule ride alongside the data
        // class the guardrail produced. (The credential family now comes from
        // the attribution projection above, never inferred from an id or the tenant.)
        const policy = scope.getData(POLICY_DECISION_KEY) as PolicyDecisionRecord | undefined
        // Read the policy facts once. The clause binding (`resolveControl`)
        // and the metadata below consume this one local value, so a future
        // normalization cannot make the two disagree inside one record.
        const policyFacts = {
          ...(policy?.reason === undefined ? {} : { reason: policy.reason }),
          ...(policy?.rule === undefined ? {} : { rule: policy.rule }),
          ...(policy?.dataClass === undefined ? {} : { dataClass: policy.dataClass }),
        }
        // The control context is request-scoped fact data, never a header.
        // A MANUAL verdict needs a named human here or it fails closed as
        // BLOCKED (`manual-approver-missing`) in `resolveControl`.
        const controlContext = scope.getData(CONTROL_CONTEXT_KEY) as ControlContext | undefined
        const route = request.route
        // Read-only evidence already on the routed request/scope. Each is
        // omitted below when absent, so un-instrumented deployments keep their
        // exact historical bytes (no invented facts).
        const candidates = projectCandidates(request)
        const modelVersion = request.metadata.get(ROUTE_MODEL_VERSION_KEY)
        const intent = intentClassification(scope)
        const writebackFact = writeback(scope)
        const control = options.controlMap === undefined
          ? undefined
          : resolveControl(options.controlMap, {
              ...(policyFacts.rule === undefined ? {} : { rule: policyFacts.rule }),
              ...(policyFacts.dataClass === undefined ? {} : { dataClass: policyFacts.dataClass }),
              // Residency falls back to the admission/route facts; model class
              // and approver can only come from an explicit control context.
              ...(controlContext?.residency ?? principal.dataRegion ?? route?.region === undefined
                ? {}
                : { residency: controlContext?.residency ?? principal.dataRegion ?? route.region }),
              ...(controlContext?.modelClass === undefined ? {} : { modelClass: controlContext.modelClass }),
              ...(controlContext?.approver === undefined ? {} : { approver: controlContext.approver }),
            })
        const guardrail = guardrailFacts(scope)
        const toolCalls = toolCallFacts(scope)
        const cache = cacheDecision(scope)
        const phasePath = phaseOutcomes(scope)
        const denied = policy?.allowed === false || guardrail?.action === 'block'
        const event: AuditEvent = {
          type: 'inference.request',
          // The existing `principalId ?? keyId ?? tenant` precedence is
          // computed once in the projection and kept exactly as before.
          actor,
          action: request.action ?? 'chat:complete',
          target: request.model,
          requestId: scope.requestId,
          ...(trace !== undefined ? { traceId: trace } : {}),
          orgId,
          outcome: outcomeOf(scope, denied),
          metadata: {
            model: request.model,
            // An externally supplied classification, with the classifier
            // that produced it. No classifier runs in the gateway.
            ...(intent === undefined ? {} : { intent: { ...intent } }),
            // D-C06-6: the model that actually served the request, why the
            // router chose it, and its provider/upstream/region. The full route
            // decision record is embedded here; the ledger and the span take
            // declared subsets. `servedModel` and `upstreamModel` are both
            // derived from the one `route.model` field by the projection.
            ...routeDecisionRecord(route === undefined ? {} : { route }),
            // Every eligible target in route order, with the selected one
            // marked. The list is capped so a wide VM fan-out stays small; the
            // flag is set only when candidates were actually dropped.
            ...(candidates === undefined ? {} : {
              candidates: candidates.candidates,
              ...(candidates.truncated ? { candidatesTruncated: true } : {}),
            }),
            // The served target's pinned revision/artifact digest, as read
            // from the registry descriptor by the route phase. Omitted when the
            // deployment does not pin a revision.
            ...(typeof modelVersion === 'string' && modelVersion.length > 0 ? { modelVersion } : {}),
            ...(principal.dataRegion !== undefined ? { dataRegion: principal.dataRegion } : {}),
            // Exactly the declared audit identity keys from the one
            // projection — `principalType`, `keyId` (the credential the console
            // filters by), `credentialFamily`, `attributed`, `policyGeneration`
            // and `principalPath` (the full chain, D-C06-6). No `roles`, and no
            // ledger-only alias such as `path` or `principalId`, leaks in.
            ...identityMetadata,
            // All three names come from the one local policy-fact read
            // that also fed `resolveControl` above.
            ...(policyFacts.dataClass === undefined ? {} : { dataClass: policyFacts.dataClass }),
            ...(policyFacts.reason === undefined ? {} : { policyReason: policyFacts.reason }),
            ...(policyFacts.rule === undefined ? {} : { policyRule: policyFacts.rule }),
            // D-C06-6: moderation facts. `mode` is present even when it is
            // `off`, so a deliberately disabled control is evidence, not an
            // absence. The record is the one projection in `gateway-plugin`;
            // `terminated` is derived there, not restated here.
            ...(guardrail !== undefined
              ? { guardrail: { ...guardrailDecisionRecord(guardrail) } }
              : {}),
            ...(toolCalls !== undefined
              ? { toolCalls: { completed: toolCalls.completed, names: toolCalls.names } }
              : {}),
            // The audit's boolean is the declared `hit` view of the cache
            // decision — narrower than the layer the span and ledger report.
            ...(cache === undefined
              ? {}
              : { cacheHit: cacheDecisionRecord({ mode: cache.mode, servedL1: cache.mode === 'hit' }).hit }),
            // The gates the request passed and where it stopped, so "audit every
            // step" is verifiable from the chain itself rather than a correlation
            // to the span log.
            ...(phasePath !== undefined ? { phaseOutcomes: phasePath.phases } : {}),
            ...(options.mode !== undefined ? { auditMode: options.mode } : {}),
            ...(request.usage !== undefined ? { usage: request.usage } : {}),
            // A priced row carries the amount; an unpriced one carries its
            // reason instead. `costMicros` is never written as `undefined` — the
            // audit record is canonical JSON, and an explicit undefined has no
            // canonical form (a deployment with no priced model settles every
            // request this way).
            ...(price.costMicros === undefined ? {} : { costMicros: price.costMicros }),
            ...(price.rateCardVersion === undefined ? {} : { rateCardVersion: price.rateCardVersion }),
            ...(billing?.unpricedReason === undefined ? {} : { unpricedReason: billing.unpricedReason }),
            ...(response !== undefined
              ? {
                responseChars: response.chars,
                responseTruncated: response.truncated,
                // The digest is recorded even when the text is not, so the two
                // modes join by hash.
                responseHash: response.hash,
              }
              : {}),
            // The downstream system the response was written to, when a
            // caller recorded one. Absent means the loop is not closed here.
            ...(writebackFact === undefined ? {} : { writeback: { ...writebackFact } }),
            ...(input.truncated ? { inputTruncated: true } : {}),
          },
          // The clause binding is a typed, immutable sibling of metadata.
          // applyMode carries it through every mode and the chain hash covers it.
          ...(control === undefined ? {} : { control }),
          input: input.text,
          ...(response?.text !== undefined ? { output: response.text } : {}),
          // The policy travels on the event, which is what applyMode
          // reads. chain.append intentionally keeps its two-argument seam.
          ...(options.redaction === undefined ? {} : { redaction: options.redaction }),
        }
        const record = options.chain.append(event, options.mode)
        // Publish the REAL chained hash to the request scope. The HTTP
        // layer reads it when it builds the span, after this (last) phase runs,
        // so the span resolves to exactly this record. The setter writes one
        // scope key: it cannot change the audit record, the sink or the
        // plugin's fail-open policy.
        setAuditRecordHash(scope, record.hash)
        await options.sink?.write([record])
        await options.onRecord?.(record)
      })
    },
  })
}
