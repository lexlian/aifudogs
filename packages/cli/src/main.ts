// SPDX-License-Identifier: Apache-2.0
/**
 * The `aifudogs` CLI entry point.
 *
 * Every command is loaded lazily: `--version` reads one JSON file and exits,
 * while `serve` pulls the data plane in only when it is actually asked for.
 */

import { initI18n, t } from '@aifudogs/gateway-i18n'
import { parseArgs, UsageError, helpText } from './args.ts'
import type { Command } from './args.ts'
import { StartupError, renderDiagnostic } from './diagnostics.ts'
import { printJson } from './output.ts'

/** Print the human doctor report; the marker validates the status vocabulary. */
function printDoctor(
  report: { ok: boolean; checks: ReadonlyArray<{ name: string; status: string; detail: string }> },
  mark: (status: string) => string,
): void {
  for (const check of report.checks) {
    console.log(t('cli.doctor.row', { mark: mark(check.status), name: check.name.padEnd(10), detail: check.detail }))
  }
  console.log(report.ok ? t('cli.doctor.ok') : t('cli.doctor.failed'))
}

/** Run one parsed command. */
async function dispatch(command: Command): Promise<number> {
  switch (command.kind) {
    case 'help':
      console.log(helpText(t))
      return 0

    case 'version': {
      const { readVersion } = await import('./version.ts')
      const version = readVersion()
      if (command.json) printJson(version)
      else console.log(t('cli.version', { version: version.version, node: version.node }))
      return 0
    }

    case 'vendor': {
      const { readVendored } = await import('./vendor.ts')
      const packages = readVendored()
      if (command.json) printJson(packages)
      else for (const entry of packages) console.log(t('cli.vendor.row', { name: entry.name, version: entry.version, license: entry.license, path: entry.path }))
      return 0
    }

    case 'config': {
      const { loadConfig, redactConfig, dumpConfigYaml, documentOfConfig, configuredCheckpointRateRisk } = await import('./config.ts')
      try {
        const loaded = loadConfig(command.path)
        if (command.sub === 'check') {
          // A valid cadence is still reported when it outruns the writer: the
          // config is accepted, the operator is told what the measured ceiling
          // and the drop counter will say later.
          const risk = configuredCheckpointRateRisk(loaded.config)
          if (command.json) {
            printJson({
              ok: true, path: loaded.path, found: loaded.found,
              ...(risk === undefined ? {} : { warnings: [risk] }),
            })
          } else {
            console.log(loaded.found ? t('cli.config.ok', { path: loaded.path }) : t('cli.config.okDefaults', { path: loaded.path }))
            if (risk !== undefined) console.error(`aifudogs: warning: ${risk.message}`)
          }
        } else if (command.yaml) {
          // D70: `--json` stays the machine-readable contract; `--yaml` is the
          // human path and round-trips the file that was read.
          console.log(dumpConfigYaml(redactConfig(loaded.config)))
        } else {
          // The file contract is the six-key document, so the machine-readable
          // dump uses the same shape as --yaml.
          printJson(redactConfig(documentOfConfig(loaded.config) as never))
        }
        return 0
      } catch (error) {
        if (!(error instanceof StartupError)) throw error
        if (command.json) printJson({ ok: false, error: error.diagnostic })
        else console.error(renderDiagnostic(error.diagnostic))
        return 1
      }
    }

    case 'configBundle': {
      const { loadConfig } = await import('./config.ts')
      const { controlConnectionOf } = await import('./control.ts')
      const { runConfigBundle, probeBundleChannel } = await import('./config-bundle.ts')
      const loaded = loadConfig(command.config)
      const connection = controlConnectionOf(loaded.config, {
        ...(command.url !== undefined ? { url: command.url } : {}),
        ...(command.token !== undefined ? { adminToken: command.token } : {}),
      })
      // Provenance is an observation surface: the probe is best effort and
      // never fails the dump. Only --provenance dumps are routed here, so the
      // plain `config dump` branch above stays byte-identical.
      const bundleProvenance = command.sub === 'dump'
        ? await probeBundleChannel(loaded.config, connection)
        : undefined
      return runConfigBundle(command, {
        url: connection.url,
        org: connection.org,
        ...(connection.adminToken !== undefined ? { token: connection.adminToken } : {}),
        config: loaded.config,
        configPath: loaded.path,
        found: loaded.found,
        sources: loaded.sources,
        ...(bundleProvenance === undefined ? {} : { bundleProvenance }),
      })
    }

    case 'budgets': {
      const { loadConfig, budgetsConfig, resolvePaths } = await import('./config.ts')
      const { controlConnectionOf } = await import('./control.ts')
      const { runBudgets } = await import('./budgets.ts')
      const loaded = loadConfig(command.config)
      const budgets = budgetsConfig(loaded.config, loaded.path, resolvePaths(loaded.config, loaded.path).dataDir)
      if (budgets === undefined) {
        throw new StartupError({
          stage: 'budget',
          cause: 'budgets are not enabled in the deployment config',
          expected: 'a budgets section with enabled != false',
          received: 'no budgets section',
          resolvedConfig: loaded.path,
          next: 'add a budgets section to gateway.config.yaml',
        })
      }
      const connection = controlConnectionOf(loaded.config, {
        ...(command.url !== undefined ? { url: command.url } : {}),
        ...(command.token !== undefined ? { adminToken: command.token } : {}),
      })
      try {
        return await runBudgets(command, {
          url: connection.url,
          ...(connection.adminToken !== undefined ? { token: connection.adminToken } : {}),
          org: connection.org,
        })
      } catch (error) {
        if (error instanceof StartupError) throw error
        const message = error instanceof Error ? error.message : String(error)
        if (command.json) printJson({ ok: false, error: message })
        else console.error(`aifudogs: budgets: ${message}`)
        return 1
      }
    }

    case 'doctor': {
      try {
        const { loadConfig, resolvePaths } = await import('./config.ts')
        const { loadRegistry } = await import('./registry-config.ts')
        const { runDoctor, doctorMark } = await import('./doctor.ts')
        const loaded = loadConfig(command.config)
        // D69: the upstream a doctor check reaches is the registry's, not the
        // deployment config's.
        const paths = resolvePaths(loaded.config, loaded.path)
        const registry = loadRegistry(command.registry ?? paths.registry, {
          required: command.registry !== undefined || paths.registryRequired,
        })
        const report = await runDoctor(
          loaded.config,
          loaded.path,
          registry.models,
          registry.providers,
          command.strict,
        )
        if (command.json) printJson(report)
        else printDoctor(report, doctorMark)
        return report.ok ? 0 : 1
      } catch (error) {
        if (!(error instanceof StartupError)) throw error
        if (command.json) printJson({ ok: false, error: error.diagnostic })
        else console.error(renderDiagnostic(error.diagnostic))
        return 1
      }
    }

    case 'org': {
      const { loadConfig } = await import('./config.ts')
      const { controlConnectionOf } = await import('./control.ts')
      const { runOrg } = await import('./org.ts')
      const loaded = loadConfig()
      // The control plane's listener, not the data plane's: the tree lives in
      // the control plane and the data plane only evaluates a snapshot of it.
      const connection = controlConnectionOf(loaded.config, {
        url: command.url,
        adminToken: command.token,
      })
      try {
        return await runOrg(command, {
          url: connection.url,
          ...(connection.adminToken !== undefined ? { token: connection.adminToken } : {}),
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        console.error(t('cli.org.failed', { message }))
        return 1
      }
    }

    case 'keys': {
      const { loadConfig, resolvePaths } = await import('./config.ts')
      const { controlConnectionOf } = await import('./control.ts')
      const { catalogueOf, openControlKeys, runKeys } = await import('./keys.ts')
      const loaded = loadConfig(command.config)
      const identityFile = loaded.config.identityFile ?? `${resolvePaths(loaded.config, loaded.path).dataDir}/identity.json`
      // `--identity` names the single-node document; the default store is the
      // control database, because that is the record the control plane signs
      // into the distribution bundle.
      if (command.identity !== undefined) return runKeys(command, identityFile)
      const { loadRegistry } = await import('./registry-config.ts')
      const { controlDatabasePath } = await import('./reconcile.ts')
      const connection = controlConnectionOf(loaded.config, {
        org: command.org,
        url: command.url,
        adminToken: command.token,
      })
      const paths = resolvePaths(loaded.config, loaded.path)
      const catalogue = catalogueOf(loadRegistry(paths.registry, { required: paths.registryRequired }))
      const control = await openControlKeys({ database: controlDatabasePath(loaded.config), orgId: connection.org, catalogue })
      try {
        // The listener publishes; the store is the fallback. `main` passes both
        // so the choice is made in one place (`runKeys`), not here.
        return await runKeys(command, {
          identityFile,
          control,
          listener: {
            url: connection.url,
            ...(connection.adminToken === undefined ? {} : { token: connection.adminToken }),
          },
        })
      } finally {
        await control.close?.()
      }
    }

    case 'cache': {
      // D-C2: the linter and the advisor are the same functions the console
      // and the admin API call; this is the authoring surface.
      const { runCache } = await import('./commands/cache.ts')
      return runCache(command)
    }

    case 'registry': {
      // The registry travels with the deployment config (D69): `--config`
      // resolves the registry beside it, and `--registry` overrides that.
      const { loadConfig } = await import('./config.ts')
      const { runRegistry } = await import('./commands/registry.ts')
      const loaded = loadConfig(command.config)
      return runRegistry(command, loaded.path)
    }

    case 'serve':
    case 'admin': {
      const { loadConfig } = await import('./config.ts')
      const { runServe } = await import('./serve.ts')
      const loaded = loadConfig(command.config)
      await runServe({
        config: loaded.config,
        configPath: loaded.path,
        ...(command.registry !== undefined ? { registryPath: command.registry } : {}),
        ...(command.host !== undefined ? { host: command.host } : {}),
        ...(command.port !== undefined ? { port: command.port } : {}),
        ...(command.only !== undefined ? { only: command.only } : {}),
        ...(command.forcePruneBundles ? { forcePruneBundles: true } : {}),
        ...(command.kind === 'admin' && !command.noOpen ? { open: true } : {}),
      })
      return 0
    }

    case 'audit': {
      // The audit family is registered in args.ts like every other command;
      // only the heavy runners load lazily, so --version stays light.
      if (command.sub === 'export-pack') {
        const { runAuditExportPack } = await import('./audit-export-pack.ts')
        return runAuditExportPack(command)
      }
      const { runAuditCommand } = await import('./audit-verify.ts')
      return runAuditCommand(command)
    }

    case 'control': {
      const { loadConfig } = await import('./config.ts')
      const loaded = loadConfig(command.config)
      if (command.sub === 'reconcile') {
        const { runControlReconcile } = await import('./reconcile.ts')
        return runControlReconcile(command, loaded.config)
      }
      if (command.sub === 'audit-prune') {
        const { runControlAuditPrune } = await import('./audit-prune.ts')
        return runControlAuditPrune(command, loaded.config)
      }
      if (command.sub === 'upgrade-registry-bundle') {
        const { runControlUpgradeRegistry } = await import('./upgrade-registry.ts')
        return runControlUpgradeRegistry(command, loaded.config, loaded.path)
      }
      const { runControlServe } = await import('./control.ts')
      await runControlServe({
        config: loaded.config,
        configPath: loaded.path,
        ...(command.registry !== undefined ? { registryPath: command.registry } : {}),
        ...(command.host !== undefined ? { host: command.host } : {}),
        ...(command.port !== undefined ? { port: command.port } : {}),
        ...(command.org !== undefined ? { org: command.org } : {}),
        ...(command.admin !== undefined ? { admin: command.admin } : {}),
      })
      return 0
    }
  }
}

/**
 * Run the CLI.
 * @param argv - arguments after the program name.
 */
export async function main(argv: readonly string[]): Promise<void> {
  try {
    await initI18n()
    const command = parseArgs(argv, t)
    const exitCode = await dispatch(command)
    process.exitCode = exitCode
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(t('cli.errorPrefix', { message: error.message }))
      console.error(t('cli.next', { next: error.next }))
      process.exitCode = 2
      return
    }
    if (error instanceof StartupError) {
      console.error(renderDiagnostic(error.diagnostic))
      process.exitCode = 1
      return
    }
    console.error(t('cli.unexpected', { message: error instanceof Error ? error.message : String(error) }))
    process.exitCode = 1
  }
}

// Direct execution: `node packages/cli/src/main.ts ...`.
if (process.argv[1] !== undefined && /(?:^|\/)main\.(?:ts|js)$/.test(process.argv[1])) {
  await main(process.argv.slice(2))
}
