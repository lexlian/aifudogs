// SPDX-License-Identifier: Apache-2.0
/**
 * The live IdP round trip (D50–D54).
 *
 * The mock IdP in `control-plane.spec.ts` proves the protocol. This suite
 * proves the **provider**: a real Keycloak 26.8.2 container, a real login
 * form, the authorization-code + PKCE exchange, and the claim mapping that
 * turns `org=acme` into a principal chain.
 *
 * It starts the server itself — a random port, the realm fixture imported at
 * boot — so a laptop and CI run the same command. Docker is the default. On a
 * host without Docker, `AIFUDOGS_IDP_KEYCLOAK_HOME` points at an unpacked
 * `keycloak-26.8.2` distribution and the same `start-dev --import-realm` runs
 * directly. The suite skips unless `AIFUDOGS_IDP_E2E=1`; when the flag is set,
 * a missing runtime is a failure, never a silent skip.
 *
 * What this does not cover, by decision: back-channel logout (D54) and
 * group-derived scopes (D53).
 */

import { execFile, spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { copyFile, mkdtemp, mkdir, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { startControlPlane } from '../../packages/cli/src/control.ts'
import type { CliConfig } from '../../packages/cli/src/config.ts'
import { chromeArgs, chromePath, connect, until } from './helpers/cdp.ts'

const run = promisify(execFile)

/** The image is pinned: the login form and mapper JSON are version-sensitive. */
const KEYCLOAK_IMAGE = 'quay.io/keycloak/keycloak:26.8.2'
/** The realm fixture is named `<realm>-realm.json`, as Keycloak requires. */
const REALM = 'aifudogs'
/** The redirect URI is part of the realm fixture, so the port is fixed. */
const CONTROL_PORT = 19080
const REDIRECT_URI = `http://127.0.0.1:${CONTROL_PORT}/admin/oidc/callback`
const USERNAME = 'admin'
const PASSWORD = 'aifudogs-test'
/** The directory connector's bearer token; `/scim/*` accepts nothing else. */
const SCIM_TOKEN = 'keycloak-scim-token'

const enabled = process.env.AIFUDOGS_IDP_E2E === '1'
/**
 * An unpacked `keycloak-26.8.2` directory, for a host without Docker.
 *
 * The fixture is the same one the container mounts; only the runtime differs.
 */
const LOCAL_HOME = process.env.AIFUDOGS_IDP_KEYCLOAK_HOME
/** The built SPA: the control plane serves it so the session and the page share an origin. */
const CONSOLE_DIST = fileURLToPath(new URL('../../packages/console-app/dist', import.meta.url))
const CONSOLE_BUILT = existsSync(join(CONSOLE_DIST, 'index.html'))
const CHROME = chromePath()

let keycloak = ''
let control: Awaited<ReturnType<typeof startControlPlane>> | undefined
const cleanup: Array<() => Promise<void>> = []

/** A cookie jar: Keycloak's login flow depends on the auth-session cookie. */
type Jar = Map<string, string>

/** Absorb a response's `Set-Cookie` headers into the jar. */
function absorb(jar: Jar, response: Response): void {
  const headers = (response.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.() ?? []
  for (const header of headers) {
    const [pair] = header.split(';')
    if (pair === undefined) continue
    const index = pair.indexOf('=')
    if (index <= 0) continue
    jar.set(pair.slice(0, index), pair.slice(index + 1))
  }
}

/** Render the jar as a `Cookie` header. */
function cookieHeader(jar: Jar): string {
  return [...jar].map(([name, value]) => `${name}=${value}`).join('; ')
}

/**
 * The `action` of the theme's sign-in form, unescaped.
 *
 * Keycloak 26 answers the authorize request with the rendered page (200), not
 * a redirect, so the browser's next URL is the form's `action` — the
 * `login-actions/authenticate` URL carrying `session_code`, `execution`, and
 * the client data. An older server redirects first; `signIn` handles both.
 * @param html - the sign-in page.
 * @returns the absolute form action.
 * @throws {Error} when the page carries no `#kc-form-login` form.
 */
function formAction(html: string): string {
  const form = /<form[^>]*id="kc-form-login"[^>]*>/.exec(html)
  const action = form === null ? null : /action="([^"]*)"/.exec(form[0])
  if (action?.[1] === undefined) throw new Error('the sign-in page has no #kc-form-login form')
  return action[1].replaceAll('&amp;', '&')
}

/**
 * Submit the real Keycloak login form and return the callback URL.
 *
 * The default theme posts `username` and `password` to the form's action; the
 * auth-session cookies (`AUTH_SESSION_ID`, `KC_RESTART`) come from the
 * authorize response and must travel with the post, exactly as a browser
 * would send them.
 * @param authorizeUrl - the URL `/admin/oidc/begin` produced.
 * @param username - the Keycloak user.
 * @param password - the test password.
 * @returns the callback URL the IdP redirected to.
 * @throws {Error} when the form did not accept the credentials.
 */
async function signIn(authorizeUrl: string, username: string, password: string): Promise<URL> {
  const jar: Jar = new Map()
  const authorize = await fetch(authorizeUrl, { redirect: 'manual' })
  absorb(jar, authorize)

  let page = authorize
  let pageUrl = new URL(authorizeUrl)
  if (authorize.status >= 300 && authorize.status < 400) {
    const location = authorize.headers.get('location')
    if (location === null) throw new Error(`the authorize endpoint answered ${authorize.status} without a location`)
    pageUrl = new URL(location, authorizeUrl)
    page = await fetch(pageUrl, { redirect: 'manual', headers: { cookie: cookieHeader(jar) } })
    absorb(jar, page)
  }
  const html = await page.text()
  if (page.status !== 200) {
    throw new Error(`the sign-in page answered ${page.status}: ${html.slice(0, 200)}`)
  }

  const action = formAction(html)
  const submit = await fetch(action, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      cookie: cookieHeader(jar),
      referer: pageUrl.href,
    },
    body: new URLSearchParams({ username, password, credentialId: '' }).toString(),
  })
  const location = submit.headers.get('location')
  if (submit.status !== 302 || location === null) {
    throw new Error(`the login form answered ${submit.status}; the credentials were not accepted`)
  }
  return new URL(location, action)
}

/** Wait until the realm's discovery document answers. */
async function waitForRealm(base: string): Promise<void> {
  const url = `${base}/realms/${REALM}/.well-known/openid-configuration`
  const deadline = Date.now() + 120_000
  for (;;) {
    try {
      const response = await fetch(url)
      if (response.ok) return
    } catch {
      // The container is still starting.
    }
    if (Date.now() > deadline) throw new Error(`Keycloak did not answer ${url} within 120 s`)
    await new Promise(resolve => setTimeout(resolve, 500))
  }
}

/** A free loopback port, so two runs cannot collide on a fixed one. */
async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as AddressInfo
  await new Promise<void>(resolve => server.close(() => resolve()))
  return port
}

/**
 * The `docker run` argument list for the pinned Keycloak container.
 *
 * Exported from the spec so a plain (non-gated) test can hold it still: the
 * container path is not executable on a host without a daemon, but its
 * arguments are what make the CI run work, and they can be checked everywhere.
 * @param options - the container name, the published port, the hostname, the
 * fixture directory, and the image.
 * @returns the arguments after the `docker` binary.
 */
export function dockerRunArgs(options: {
  readonly container: string
  readonly port: number
  readonly base: string
  readonly fixture: string
}): string[] {
  return [
    'run', '-d', '--rm', '--name', options.container,
    '-p', `127.0.0.1:${options.port}:8080`,
    // The hostname is pinned to the mapped port: `openid-client` validates
    // the discovery issuer, and a dynamic hostname would advertise 8080.
    '-e', `KC_HOSTNAME=${options.base}`,
    '-e', 'KC_BOOTSTRAP_ADMIN_USERNAME=admin',
    '-e', `KC_BOOTSTRAP_ADMIN_PASSWORD=${PASSWORD}`,
    '-v', `${options.fixture}:/opt/keycloak/data/import:ro`,
    KEYCLOAK_IMAGE,
    'start-dev', '--import-realm',
  ]
}

/** The container runtime; `AIFUDOGS_DOCKER` overrides the binary name. */
function dockerBinary(): string {
  return process.env.AIFUDOGS_DOCKER ?? 'docker'
}

/** Start the pinned Keycloak container with the realm fixture mounted. */
async function startContainer(fixture: string, port: number, base: string): Promise<string> {
  const container = `aifudogs-keycloak-${randomUUID().slice(0, 8)}`
  try {
    await run(dockerBinary(), dockerRunArgs({ container, port, base, fixture }), { timeout: 300_000 })
  } catch (error) {
    throw new Error(`Keycloak could not start: ${error instanceof Error ? error.message : String(error)}`)
  }
  cleanup.push(async () => {
    await run(dockerBinary(), ['rm', '-f', container]).catch(() => undefined)
  })
  try {
    await waitForRealm(base)
  } catch (error) {
    const logs = await run('docker', ['logs', '--tail', '40', container]).catch(() => ({ stdout: '', stderr: '' }))
    throw new Error(`${error instanceof Error ? error.message : String(error)}\n${logs.stdout}\n${logs.stderr}`)
  }
  return base
}

/** Terminate a child and wait for it, without hanging on a stuck JVM. */
async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGTERM')
  const exited = await Promise.race([
    new Promise<true>(resolve => child.once('exit', () => resolve(true))),
    new Promise<false>(resolve => setTimeout(() => resolve(false), 10_000)),
  ])
  if (!exited) child.kill('SIGKILL')
}

/**
 * Start an unpacked distribution directly, the Docker path without Docker.
 *
 * The realm import directory is fixed at `<home>/data/import`, so the fixture
 * is copied there (and removed afterwards); the H2 database is pointed at a
 * per-run temporary directory with `--db-url-path`, so a previous run's realm
 * can never be mistaken for this one's.
 */
async function startLocalDistribution(fixture: string, home: string, port: number, base: string): Promise<string> {
  const script = join(home, 'bin', 'kc.sh')
  if (!existsSync(script)) {
    throw new Error(`AIFUDOGS_IDP_KEYCLOAK_HOME=${home} has no bin/kc.sh; point it at an unpacked keycloak-26.8.2`)
  }
  const importDir = join(home, 'data', 'import')
  await mkdir(importDir, { recursive: true })
  const realmFile = join(importDir, `${REALM}-realm.json`)
  await copyFile(join(fixture, `${REALM}-realm.json`), realmFile)
  const database = await mkdtemp(join(tmpdir(), 'aifudogs-keycloak-db-'))

  // `db-url-path` is a config property without a CLI flag, so it travels as
  // the environment variable the property maps onto.
  const child = spawn(script, [
    'start-dev',
    '--http-port', String(port),
    '--hostname', base,
    '--import-realm',
  ], {
    stdio: ['ignore', 'pipe', 'pipe'],
    // The same bootstrap admin the Docker path pins: the admin REST API is part
    // of the round trip, so the two runtimes must be interchangeable.
    env: {
      ...process.env,
      KC_DB_URL_PATH: database,
      KC_BOOTSTRAP_ADMIN_USERNAME: 'admin',
      KC_BOOTSTRAP_ADMIN_PASSWORD: PASSWORD,
    },
  })
  let log = ''
  child.stdout?.on('data', (chunk: Buffer) => { log += chunk.toString() })
  child.stderr?.on('data', (chunk: Buffer) => { log += chunk.toString() })

  cleanup.push(async () => {
    await stopChild(child)
    await rm(database, { recursive: true, force: true })
    await rm(realmFile, { force: true })
  })

  try {
    await waitForRealm(base)
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}\n${log.slice(-4000)}`)
  }
  return base
}

/** Start the pinned Keycloak, from the local distribution when one is named. */
async function startKeycloak(): Promise<string> {
  const fixture = fileURLToPath(new URL('../fixtures/keycloak', import.meta.url))
  const port = await freePort()
  const base = `http://127.0.0.1:${port}`
  return LOCAL_HOME === undefined || LOCAL_HOME.length === 0
    ? startContainer(fixture, port, base)
    : startLocalDistribution(fixture, LOCAL_HOME, port, base)
}



/**
 * A master-realm admin token, for the Keycloak admin REST API.
 *
 * The Docker path pins the bootstrap password; a bare `start-dev` may use the
 * default. Both are tried, because this is the same server either way and the
 * test is about the provisioning round trip, not the bootstrap default.
 */
async function keycloakAdminToken(keycloakBase: string): Promise<string> {
  let last = 0
  for (const password of [PASSWORD, 'admin']) {
    const response = await fetch(`${keycloakBase}/realms/master/protocol/openid-connect/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'password',
        client_id: 'admin-cli',
        username: 'admin',
        password,
      }).toString(),
    })
    if (response.ok) return (await response.json() as { access_token: string }).access_token
    last = response.status
  }
  throw new Error(`Keycloak's admin API did not accept the bootstrap credentials (last ${last})`)
}

/** One group this test creates in the realm, and the user that joins it. */
interface KeycloakProvisioning {
  /** The `aifudogs` realm user's id. */
  readonly userId: string
  /** The new group's id. */
  readonly groupId: string
}

/**
 * Provision a group in Keycloak, with the attributes the chain needs.
 *
 * This is the source half: a real IdP holds the user and the group;
 * the SCIM client mirrors them into the gateway. The `org`/`department`
 * attributes are Keycloak group attributes, not an aifudogs-specific file.
 */
async function keycloakProvision(keycloakBase: string, groupName: string): Promise<KeycloakProvisioning> {
  const token = await keycloakAdminToken(keycloakBase)
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
  const users = await (await fetch(`${keycloakBase}/admin/realms/${REALM}/users?username=${USERNAME}`, { headers })).json() as Array<{ id: string }>
  const userId = users[0]?.id
  if (userId === undefined) throw new Error(`the realm has no user "${USERNAME}"`)
  const created = await fetch(`${keycloakBase}/admin/realms/${REALM}/groups`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: groupName, attributes: { org: ['acme'], department: ['eng'] } }),
  })
  expect(created.status).toBe(201)
  const location = created.headers.get('location')
  const groupId = location?.split('/').pop()
  if (groupId === undefined) throw new Error('Keycloak did not return the new group id')
  const joined = await fetch(`${keycloakBase}/admin/realms/${REALM}/users/${userId}/groups/${groupId}`, {
    method: 'PUT',
    headers,
  })
  expect(joined.status).toBe(204)
  return { userId, groupId }
}

/** Complete the login form and exchange the callback for a session. */
async function sessionFor(username: string): Promise<{ status: number; body: unknown }> {
  const begin = await fetch(`${control!.base}/admin/oidc/begin`, { method: 'POST' })
  const { url } = await begin.json() as { url: string }
  const callback = await signIn(url, username, PASSWORD)
  const response = await fetch(callback)
  return { status: response.status, body: await response.json() }
}

describe.skipIf(!enabled)('the live Keycloak round trip', () => {
  beforeAll(async () => {
    await initI18n('en')
    keycloak = await startKeycloak()
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-keycloak-'))
    cleanup.push(() => rm(directory, { recursive: true, force: true }))

    const config: CliConfig = {
      dataDir: directory,
      // The tenant this deployment serves. It is `accessPolicy.org` — the one
      // fact `control`, `keys` and `serve` all read — not a control-plane
      // field, so the bootstrap admin's grant is scoped to the same org the
      // IdP's `org` claim maps to. A mismatch denies every call with
      // `no_covering_grant`.
      accessPolicy: { org: 'acme' },
      controlPlane: {
        host: '127.0.0.1',
        port: CONTROL_PORT,
        admin: USERNAME,
        adminToken: 'bootstrap-token',
        signingSecret: 'keycloak-signing-secret',
        // The directory connector's credential: `/scim/*` is a service
        // surface, separate from the admin token by design.
        scimToken: SCIM_TOKEN,
        ...(CONSOLE_BUILT ? { console: CONSOLE_DIST } : {}),
        oidc: {
          issuerUrl: `${keycloak}/realms/${REALM}`,
          clientId: 'aifudogs-control',
          clientSecret: 'aifudogs-control-secret',
          redirectUri: REDIRECT_URI,
          allowHttp: true,
          mapping: { principalId: 'preferred_username', orgId: 'org' },
        },
      },
    }
    control = await startControlPlane({ config, configPath: join(directory, 'control.json') })
    cleanup.push(() => control!.dispose())
    // Keycloak's first boot imports the realm and primes Quarkus; 10 s (the
    // vitest default) is not enough.
  }, 240_000)

  afterAll(async () => {
    while (cleanup.length > 0) await cleanup.pop()!()
  })

  it('signs in through the real login form and maps org onto the chain', async () => {
    const begin = await fetch(`${control!.base}/admin/oidc/begin`, { method: 'POST' })
    expect(begin.status).toBe(200)
    const { url } = await begin.json() as { url: string }
    expect(url).toContain(`/realms/${REALM}/protocol/openid-connect/auth`)

    const callback = await signIn(url, USERNAME, PASSWORD)
    expect(callback.origin + callback.pathname).toBe(REDIRECT_URI)
    expect(callback.searchParams.get('code')).not.toBeNull()

    const signedIn = await fetch(callback)
    expect(signedIn.status).toBe(200)
    const { token } = await signedIn.json() as { token: string }
    expect(token).toMatch(/^sess_/)

    const session = await fetch(`${control!.base}/admin/api/admin/session`, {
      headers: { authorization: `Bearer ${token}` },
    })
    expect(session.status).toBe(200)
    const body = await session.json() as {
      subject: { principalId: string }
      scope: { orgId: string }
      capabilities: string[]
    }
    expect(body.subject.principalId).toBe(USERNAME)
    expect(body.scope.orgId).toBe('acme')
    expect(body.capabilities).toContain('*')

    // The org admin grant applies to the same principal, so the admin API is
    // usable with the IdP-issued session and no bootstrap token.
    const org = await fetch(`${control!.base}/admin/api/admin/org`, {
      headers: { authorization: `Bearer ${token}` },
    })
    expect(org.status).toBe(200)
  })

  it('provisions a Keycloak user through SCIM and resolves the chain at sign-in', async () => {
    const provisioning = await keycloakProvision(keycloak!, 'platform')
    // The directory connector is a service credential on its own surface:
    // `/scim/*`, never the admin API. The admin token is deliberately not
    // accepted there.
    const scim = { authorization: `Bearer ${SCIM_TOKEN}`, 'content-type': 'application/json' }

    // The SCIM client mirrors the Keycloak group; its org/department are what
    // the chain will carry.
    const groupResponse = await fetch(`${control!.base}/scim/Groups`, {
      method: 'POST',
      headers: scim,
      body: JSON.stringify({
        displayName: 'platform',
        org: 'acme',
        department: 'eng',
        externalId: provisioning.groupId,
      }),
    })
    expect(groupResponse.status).toBe(201)
    const group = await groupResponse.json() as { id: string }

    // A provisioned user with no organization and no group. The IdP's own
    // claims carry `org=acme`, so without SCIM this sign-in would succeed —
    // provisioning is authoritative, and an incomplete mapping is a deny.
    const created = await fetch(`${control!.base}/scim/Users`, {
      method: 'POST',
      headers: scim,
      body: JSON.stringify({ userName: USERNAME, externalId: provisioning.userId }),
    })
    expect(created.status).toBe(201)
    const user = await created.json() as { id: string }

    const denied = await sessionFor(USERNAME)
    expect(denied.status).toBe(401)
    expect(denied.body).toMatchObject({ error: { code: 'sign_in_failed' } })

    // Re-provision with the group: the group's org and department become the
    // chain, and the session carries the human the IdP authenticated.
    expect((await fetch(`${control!.base}/scim/Users/${user.id}`, {
      method: 'DELETE',
      headers: scim,
    })).status).toBe(204)
    const joined = await fetch(`${control!.base}/scim/Users`, {
      method: 'POST',
      headers: scim,
      body: JSON.stringify({
        userName: USERNAME,
        externalId: provisioning.userId,
        groups: [{ value: group.id }],
      }),
    })
    expect(joined.status).toBe(201)

    const allowed = await sessionFor(USERNAME)
    expect(allowed.status).toBe(200)
    const token = (allowed.body as { token: string }).token
    const session = await fetch(`${control!.base}/admin/api/admin/session`, {
      headers: { authorization: `Bearer ${token}` },
    })
    expect(session.status).toBe(200)
    const body = await session.json() as {
      subject: { principalId: string; scope: { orgId: string; departmentId?: string } }
    }
    expect(body.subject.principalId).toBe(USERNAME)
    expect(body.subject.scope).toMatchObject({ orgId: 'acme', departmentId: 'eng' })
  })

  it('refuses a user whose claims carry no organization', async () => {
    const begin = await fetch(`${control!.base}/admin/oidc/begin`, { method: 'POST' })
    const { url } = await begin.json() as { url: string }
    const callback = await signIn(url, 'noorg', PASSWORD)
    const signedIn = await fetch(callback)
    expect(signedIn.status).toBe(401)
    expect(await signedIn.json()).toMatchObject({ error: { code: 'sign_in_failed' } })
  })

  it('refuses a callback with a stale state', async () => {
    const response = await fetch(`${control!.base}/admin/oidc/callback?state=stale&code=x`)
    expect(response.status).toBe(401)
    expect(await response.json()).toMatchObject({ error: { code: 'invalid_state' } })
  })

  it.skipIf(CHROME === undefined || !CONSOLE_BUILT)(
    'signs in through the console in a headless browser',
    async () => {
      const debugPort = await freePort()
      const profile = await mkdtemp(join(tmpdir(), 'aifudogs-keycloak-chrome-'))
      // Chrome's own words are the only evidence when the debug port never
      // binds, so the launch keeps stderr instead of discarding it.
      const chromeLog: string[] = []
      const chrome = spawn(CHROME!, chromeArgs(debugPort, join(profile, 'chrome')), {
        stdio: ['ignore', 'ignore', 'pipe'],
      })
      chrome.stderr?.on('data', (chunk: Buffer) => {
        chromeLog.push(chunk.toString('utf8'))
        if (chromeLog.length > 100) chromeLog.splice(0, 50)
      })
      let browser: Awaited<ReturnType<typeof connect>> | undefined
      cleanup.push(async () => {
        // Close the socket, wait for the process, and only then remove the
        // profile: Chrome writes into `Default/` while it shuts down, and an
        // early `rm` fails with ENOTEMPTY.
        browser?.close()
        if (chrome.exitCode === null && chrome.signalCode === null) {
          await new Promise<void>((resolveExit) => {
            const timer = setTimeout(() => {
              chrome.kill('SIGKILL')
              resolveExit()
            }, 5_000)
            chrome.once('exit', () => {
              clearTimeout(timer)
              resolveExit()
            })
            chrome.kill('SIGTERM')
          })
        }
        await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      })
      try {
        browser = await connect(debugPort)
      } catch (error) {
        const log = chromeLog.join('').trim().slice(-2_000)
        throw new Error(
          `${error instanceof Error ? error.message : String(error)}`
          + `\nchrome exitCode=${String(chrome.exitCode)} signal=${String(chrome.signalCode)}`
          + (log === '' ? '\nchrome wrote nothing to stderr' : `\nchrome stderr:\n${log}`),
        )
      }

      // 1. The console guards every screen: an anonymous visit renders the
      //    sign-in card, not the overview.
      await browser.navigate(`${control!.base}/console/overview`)
      await until(
        () => browser.evaluate<boolean>('Boolean(document.querySelector(".login__card"))'),
        'the sign-in card',
      )

      // 2. SSO hands the browser to Keycloak. The card first renders in its
      //    boot state while the admin session is read; the SSO button only
      //    appears once `/admin/oidc/status` says a client is configured.
      //    Polling for the button keeps a slow status response from looking
      //    like a missing IdP (it is also why asserting on the card alone is
      //    not enough here).
      await until(
        () => browser.evaluate<boolean>(`(() => {
          const button = [...document.querySelectorAll('button')]
            .find(candidate => (candidate.textContent ?? '').includes('Sign in with SSO'))
          if (!(button instanceof HTMLButtonElement) || button.disabled) return undefined
          button.click()
          return true
        })()`),
        'the SSO button',
      )
      await until(async () => {
        const href = await browser.href()
        return href !== undefined && href.includes(`${keycloak}/realms/`) ? href : undefined
      }, 'the IdP login page')

      // 3. The real login form, filled and submitted as a person would.
      //    Keycloak can swap the form while it loads, so checking the fields
      //    and filling them in separate evaluations leaves a window where
      //    the second one lands on a replaced form. Fill atomically and let
      //    `until` retry until both inputs are really there.
      await until(
        () => browser.evaluate<boolean>(`(() => {
          const username = document.querySelector('#username')
          const password = document.querySelector('#password')
          if (!(username instanceof HTMLInputElement) || !(password instanceof HTMLInputElement)) return undefined
          username.value = ${JSON.stringify(USERNAME)}
          username.dispatchEvent(new Event('input', { bubbles: true }))
          password.value = ${JSON.stringify(PASSWORD)}
          password.dispatchEvent(new Event('input', { bubbles: true }))
          const submit = document.querySelector('#kc-login')
          if (submit instanceof HTMLElement) submit.click()
          else document.querySelector('#kc-form-login')?.submit()
          return true
        })()`),
        'the filled Keycloak login form',
      )

      // 4. The callback sets the session cookie and the SPA renders.
      await until(async () => {
        const href = await browser.href()
        return href !== undefined && href.startsWith(`${control!.base}/console/overview`) ? href : undefined
      }, 'the console after the callback', 40_000)
      await until(
        () => browser.evaluate<boolean>('Boolean(document.querySelector(".pagehead__title"))'),
        'the rendered overview',
      )

      // 5. The cookie is HttpOnly — the page can use the session but not read
      //    the token, which is the whole point of the exchange.
      const sessionStatus = await browser.evaluate<number>(
        "fetch('/admin/api/admin/session', { credentials: 'same-origin' }).then(response => response.status)",
      )
      expect(sessionStatus).toBe(200)
      const cookieVisible = await browser.evaluate<boolean>("document.cookie.includes('aifudogs_admin')")
      expect(cookieVisible).toBe(false)
    },
    120_000,
  )
})

describe('the Keycloak container invocation', () => {
  it('pins the hostname, the published port, the fixture and the image', () => {
    const args = dockerRunArgs({
      container: 'aifudogs-keycloak-test',
      port: 19080,
      base: 'http://127.0.0.1:19080',
      fixture: '/tmp/realm',
    })
    // A dynamic hostname would advertise 8080 and break discovery.
    expect(args).toContain('KC_HOSTNAME=http://127.0.0.1:19080')
    expect(args).toContain('127.0.0.1:19080:8080')
    expect(args).toContain('/tmp/realm:/opt/keycloak/data/import:ro')
    expect(args).toContain('quay.io/keycloak/keycloak:26.8.2')
    expect(args.slice(-2)).toEqual(['start-dev', '--import-realm'])
    // The admin API and the login form share one bootstrap credential.
    expect(args).toContain('KC_BOOTSTRAP_ADMIN_PASSWORD=aifudogs-test')
  })
})
