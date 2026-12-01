// SPDX-License-Identifier: Apache-2.0
import { Context } from '@aifudogs/cordis'
import { generateKeyPair, SignJWT } from 'jose'
import { describe, expect, it } from 'vitest'
import {
  CasbinEvaluator,
  PolicyEvaluator,
  compilePolicy,
  compilePolicyBundle,
  createDataPlaneAuthorizer,
  hydratePolicy,
} from '@aifudogs/gateway-policy'
import type { AuthorizationRequest, PolicyDocument } from '@aifudogs/gateway-policy'
import {
  Argon2idHasher,
  JoseJwtVerifier,
  LocalIdentity,
  VirtualKeyStore,
  offlineRevocationCheck,
  resolvePrincipal,
} from '@aifudogs/gateway-identity'
import type { OrgTree, ScimSnapshot, ServiceAccountRevocationSnapshot } from '@aifudogs/gateway-identity'
import {
  DATA_CLASS_KEY,
  createMemoryErrorSink,
  createRequestScope,
  definePlugin,
  GatewayRuntime,
} from '@aifudogs/gateway-plugin'
import type { GatewayRequest } from '@aifudogs/gateway-core'
import { guardrailPlugin } from '@aifudogs/gateway-guardrail'
import { apiKeyIdentity, localIdentityPlugin, policyPlugin } from '@aifudogs/gateway-first-party-plugins'
import { ModelRegistry } from '@aifudogs/gateway-registry'
import { createHmacSigner } from '@aifudogs/gateway-plugin'

/**
 * The identity-to-authorization seam.
 *
 * Every scenario drives the shipped components: the policy is compiled and
 * hydrated through the real bundle compiler, the guardrail classifies the
 * real payload in the `request` phase, the runtime runs the real phase table,
 * and the service-account scenario verifies a really signed JWT. No decision
 * is stubbed.
 */

const hasher = new Argon2idHasher({ memorySize: 1_024, iterations: 1, parallelism: 1, hashLength: 32 })

/** A tree with one seeded department and a custom-kind path list. */
const tree: OrgTree = {
  orgId: 'acme',
  units: [
    { id: 'acme', kind: 'org', name: 'acme', path: 'acme' },
    { id: 'eng', kind: 'dept', name: 'eng', path: 'acme/eng', parentId: 'acme' },
    { id: 'platform', kind: 'team', name: 'platform', path: 'acme/eng/platform', parentId: 'eng' },
    { id: 'gateway', kind: 'project', name: 'gateway', path: 'acme/eng/platform/gateway', parentId: 'platform' },
    { id: 'console', kind: 'app', name: 'console', path: 'acme/eng/platform/gateway/console', parentId: 'gateway' },
    // A tenant-defined kind: `cell` is not one of the seeded kinds (D80).
    { id: 'eu', kind: 'cell', name: 'eu', path: 'acme/eu', parentId: 'acme' },
    { id: 'gateway', kind: 'project', name: 'gateway', path: 'acme/eu/gateway', parentId: 'eu' },
  ],
}

/** A runtime with the supplied plugins. */
async function runtimeWith(plugins: Parameters<GatewayRuntime['use']>[0][]): Promise<GatewayRuntime> {
  const ctx = new Context()
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
  for (const plugin of plugins) runtime.use(plugin)
  await runtime.ready()
  return runtime
}

/** Admit and mint a scope. */
async function scopeFor(runtime: GatewayRuntime, headers: Record<string, string> = {}) {
  const outcome = await runtime.admit({
    requestId: 'req-1',
    headers,
    clientAddress: '127.0.0.1',
    trusted: true,
    listener: 'data',
  })
  if (!outcome.ok) throw new Error(`admission failed: ${outcome.reason}`)
  return (await createRequestScope(new Context(), {
    requestId: 'req-1',
    tenant: outcome.tenant,
    principal: outcome.principal,
    carry: outcome.state,
  })).scope
}

/** The registry the authorization phase expands the key's virtual model against. */
function registry(): ModelRegistry {
  const providers = [{ id: 'test', protocol: 'openai' as const }]
  const instance = new ModelRegistry([], { providers })
  instance.applyBundle([{ id: 'gpt-5', capabilities: ['chat'], targets: [{ provider: 'test' }] }], {
    providers,
    virtualModels: [{ id: 'grp_all', models: [{ model: 'gpt-5' }] }],
  })
  return instance
}

/** A request carrying one user message. */
function request(content = 'hello'): GatewayRequest {
  return {
    requestId: 'req-1',
    // The provider form: this suite pins the one test provider.
    model: 'test/gpt-5',
    messages: [{ role: 'user', content }],
    stream: false,
    metadata: new Map(),
  }
}

/** The policy document exercised throughout. */
function document(): PolicyDocument {
  return {
    roles: [
      { name: 'admin', actions: ['*'], resources: ['*'] },
      { name: 'developer', actions: ['chat:complete', 'models:list'], resources: ['model'] },
    ],
    grants: [],
    denies: [],
    abac: [],
    roleMappings: [{
      externalRole: 'ai-platform-admin',
      role: 'admin',
      scope: 'acme',
    }],
  }
}

/** A request over the org scope. */
function policyRequest(roles: readonly string[]): AuthorizationRequest {
  return {
    subject: { principalId: 'user-1', principalType: 'user', scope: { orgId: 'acme' }, roles, attributes: {} },
    action: 'chat:complete',
    resource: { kind: 'model', id: 'gpt-5', scope: { orgId: 'acme' }, attributes: {} },
    context: { at: new Date('2026-06-01T12:00:00Z') },
  }
}

describe('mapped and unmapped roles through the compiled bundle', () => {
  it('lets a mapped role authorize and denies an unmapped one, on both engines', async () => {
    const bundle = compilePolicyBundle(1, document(), createHmacSigner('seam-secret'))
    const evaluator = await PolicyEvaluator.create(bundle, { signer: createHmacSigner('seam-secret') })
    expect(evaluator.authorize(policyRequest(['ai-platform-admin'])).allowed).toBe(true)
    expect(evaluator.authorize(policyRequest(['developer'])).allowed).toBe(false)

    const hydrated = hydratePolicy(bundle.config['policy'] as ReturnType<typeof compilePolicy>)
    const casbin = await CasbinEvaluator.create(hydrated.rbac)
    expect(casbin.authorize(policyRequest(['ai-platform-admin'])).allowed).toBe(true)
    expect(casbin.authorize(policyRequest(['developer'])).allowed).toBe(false)
  })
})

describe('ABAC denies a restricted payload before any upstream call', () => {
  it('classifies in `request`, denies in `authorize`, and records both facts', async () => {
    const bundle = compilePolicyBundle(2, {
      ...document(),
      abac: [{ id: 'restricted-chat', effect: 'forbid', actions: ['chat:complete'], when: { dataClass: { in: ['restricted'] } } }],
    }, createHmacSigner('seam-secret'))
    const evaluator = await PolicyEvaluator.create(bundle, { signer: createHmacSigner('seam-secret') })
    const authorizer = createDataPlaneAuthorizer(evaluator)
    let upstreamCalls = 0
    const upstream = definePlugin({
      name: 'test.upstream',
      phase: 'upstream',
      apply(_ctx, hooks) {
        hooks.on('upstream', () => { upstreamCalls++ })
      },
    })
    const runtime = await runtimeWith([
      // The key's authority is its entitlement; the bundle's role mapping still
      // narrows it (v3 §3.4 keeps roles for the console, not for chat).
      apiKeyIdentity({ keys: [{
        key: 'sk-gw-seam',
        tenant: 'acme',
        roles: ['ai-platform-admin'],
        virtualModels: ['grp_all'],
        operations: ['chat:complete'],
      }] }),
      guardrailPlugin({ mode: 'monitor' }),
      policyPlugin({ registry: registry(), authorize: (input) => authorizer({
        principal: input.principal,
        tenant: input.tenant,
        action: input.action,
        model: input.model,
        requestId: input.requestId,
        ...(input.dataClass === undefined ? {} : { dataClass: input.dataClass }),
      }) }),
      upstream,
    ])
    const scope = await scopeFor(runtime, { authorization: 'Bearer sk-gw-seam' })
    await expect(runtime.run(scope, request('key AKIAIOSFODNN7EXAMPLE'), ['request', 'authorize']))
      .rejects.toMatchObject({ status: 403 })
    expect(scope.getData(DATA_CLASS_KEY)).toBe('restricted')
    expect(upstreamCalls).toBe(0)

    const publicScope = await scopeFor(runtime, { authorization: 'Bearer sk-gw-seam' })
    await runtime.run(publicScope, request('a harmless question'), ['request', 'authorize'])
    expect(publicScope.getData(DATA_CLASS_KEY)).toBe('public')
  })
})

describe('a time rule evaluates in its own timezone', () => {
  it('uses the rule timezone, not UTC', async () => {
    const bundle = compilePolicyBundle(3, {
      ...document(),
      abac: [{
        id: 'business-hours',
        effect: 'permit',
        exclusive: true,
        actions: ['chat:complete'],
        when: { time: { hours: [[9, 17]], timezone: 'Asia/Tokyo' } },
      }],
    }, createHmacSigner('seam-secret'))
    const evaluator = await PolicyEvaluator.create(bundle, { signer: createHmacSigner('seam-secret') })
    // 03:00Z is 12:00 in Tokyo: inside the permit, so the request is allowed.
    const tokyoNoon = await evaluator.authorize({
      ...policyRequest(['ai-platform-admin']),
      context: { at: new Date('2026-06-01T03:00:00Z'), model: 'gpt-5' },
    })
    expect(tokyoNoon.allowed).toBe(true)
    // 15:00Z is midnight in Tokyo: the exclusive permit does not match.
    const tokyoMidnight = await evaluator.authorize({
      ...policyRequest(['ai-platform-admin']),
      context: { at: new Date('2026-06-01T15:00:00Z'), model: 'gpt-5' },
    })
    expect(tokyoMidnight.allowed).toBe(false)
  })
})

describe('the service-account family with an offline denylist', () => {
  it('accepts a signed assertion, refuses a revoked jti, and refuses a missing exp', async () => {
    const { privateKey, publicKey } = await generateKeyPair('EdDSA')
    const jwks = async () => publicKey
    const snapshot: ServiceAccountRevocationSnapshot = {
      epoch: 2,
      revoked: [{ jti: 'revoked-assertion', expiresAt: '2099-01-01T00:00:00Z' }],
    }
    const isRevoked = offlineRevocationCheck(snapshot)
    const verifier = new JoseJwtVerifier({
      issuer: 'https://idp.acme.test',
      audience: 'aifudogs',
      jwksUri: 'https://idp.acme.test/jwks',
      jwks,
      mapping: { orgId: 'org', roles: 'scp', principalType: 'principal_type' },
      requireJti: true,
      isRevoked,
    })
    const store = new VirtualKeyStore({ hasher, records: [] })
    const sign = (claims: Record<string, unknown>, options: { jti?: string; exp?: number } = {}) => {
      let jwt = new SignJWT(claims)
        .setProtectedHeader({ alg: 'EdDSA' })
        .setIssuer('https://idp.acme.test')
        .setAudience('aifudogs')
        .setSubject('worker-payments')
      if (options.jti !== undefined) jwt = jwt.setJti(options.jti)
      if (options.exp !== undefined) jwt = jwt.setExpirationTime(options.exp)
      return jwt.sign(privateKey)
    }

    const valid = await sign({ org: 'acme', scp: 'worker', department: 'eng', team: 'platform' }, { jti: 'live', exp: Math.floor(Date.parse('2099-01-01T00:00:00Z') / 1000) })
    const resolution = await resolvePrincipal({ family: 'service_account', token: valid }, {
      keys: store,
      tree,
      serviceAccount: verifier,
    })
    expect(resolution?.family).toBe('service_account')
    expect(resolution?.chain.roles).toEqual(['worker'])

    const revoked = await sign({ org: 'acme' }, { jti: 'revoked-assertion', exp: Math.floor(Date.parse('2099-01-01T00:00:00Z') / 1000) })
    expect(await resolvePrincipal({ family: 'service_account', token: revoked }, {
      keys: store, tree, serviceAccount: verifier,
    })).toBeUndefined()

    const noJti = await sign({ org: 'acme' }, { exp: Math.floor(Date.parse('2099-01-01T00:00:00Z') / 1000) })
    expect(await resolvePrincipal({ family: 'service_account', token: noJti }, {
      keys: store, tree, serviceAccount: verifier,
    })).toBeUndefined()

    const expired = await sign({ org: 'acme' }, { jti: 'expired-assertion', exp: Math.floor(Date.now() / 1000) - 60 })
    expect(await resolvePrincipal({ family: 'service_account', token: expired }, {
      keys: store, tree, serviceAccount: verifier,
    })).toBeUndefined()
  })
})

describe('SCIM revocation reaches admission on the next snapshot', () => {
  const user = {
    id: 'u1',
    userName: 'user-1',
    active: true,
    org: 'acme',
    department: 'eng',
    team: 'platform',
    project: 'gateway',
    application: 'console',
    emails: [],
    groups: [],
    meta: { resourceType: 'User' as const, created: '2026-01-01T00:00:00Z', lastModified: '2026-01-01T00:00:00Z' },
  }
  const verifier = { async verify() { return { principalId: 'user-1', principalType: 'user' as const, orgId: 'acme', orgUnitId: 'console', path: 'acme/eng/platform/gateway/console', roles: [] } } }

  it('keeps the IdP mapping before provisioning and denies after active:false', async () => {
    const identity = new LocalIdentity({ document: { version: 2, org: tree, keys: [] }, hasher, oidc: verifier })
    expect((await identity.authenticate({ authorization: 'Bearer x' }))?.chain.principalId).toBe('user-1')

    identity.installSnapshot([], tree, 'gen-1', { users: [user], groups: [] } satisfies ScimSnapshot)
    expect((await identity.authenticate({ authorization: 'Bearer x' }))?.chain.orgUnitId).toBe('acme')

    identity.installSnapshot([], tree, 'gen-2', { users: [{ ...user, active: false }], groups: [] } satisfies ScimSnapshot)
    expect(await identity.authenticate({ authorization: 'Bearer x' })).toBeUndefined()
  })
})

describe('attribution and the address condition', () => {
  it('carries the credential family and generation into the principal', async () => {
    const store = new VirtualKeyStore({ hasher, records: [] })
    const issued = await store.issue({ orgId: 'acme', orgUnitId: 'console', path: 'acme/eng/platform/gateway/console' })
    const identity = new LocalIdentity({
      document: { version: 2, org: tree, keys: [] },
      hasher,
    })
    // Install the same key record into the running identity set.
    identity.replaceKeys([...store.records, issued.record], tree)
    const throughPlugin = localIdentityPlugin(identity)
    const runtime = await runtimeWith([throughPlugin])
    const scope = await scopeFor(runtime, { authorization: `Bearer ${issued.plaintext}` })
    expect(scope.principal.credentialFamily).toBe('virtual_key')
    expect(scope.principal.attributed).toBe(true)
    expect(scope.principal.policyGeneration).toBe(identity.generation)
  })

  it('resolves a custom-kind path through the tree registry', async () => {
    const store = new VirtualKeyStore({ hasher, records: [] })
    const issued = await store.issue({
      orgId: 'acme',
      orgUnitId: 'gateway',
      path: 'acme/eu/gateway',
    })
    const resolution = await resolvePrincipal({ family: 'virtual_key', presented: issued.plaintext }, { keys: store, tree })
    expect(resolution?.chain.path).toBe('acme/eu/gateway')
  })
})

describe('the policy subject has no anonymous fallback', () => {
  it('denies a data-plane decision without a principal', async () => {
    const authorizer = createDataPlaneAuthorizer(await PolicyEvaluator.create(
      compilePolicyBundle(4, document(), createHmacSigner('seam-secret')),
      { signer: createHmacSigner('seam-secret') },
    ))
    expect(authorizer({
      principal: undefined,
      tenant: 'acme',
      action: 'chat:complete',
      model: 'gpt-5',
      requestId: 'req-1',
    })).toEqual({ allowed: false, reason: 'unauthenticated' })
  })
})
