// SPDX-License-Identifier: Apache-2.0
/**
 * Structured startup diagnostics.
 *
 * A failed start must say **where** it failed, **why**, what it expected, what
 * it received, the resolved config path, and the next command to run. The
 * fields are stable enough for `--json` consumers and complete enough for a
 * human to act on without reading the source.
 */

import { t } from '@aifudogs/gateway-i18n'

/** One startup failure, in the documented shape. */
export interface StartupDiagnostic {
  /** The stage that failed (`config`, `identity`, `guardrail`, `listen`, `upstream`, `ledger`). */
  readonly stage: 'config' | 'identity' | 'policy' | 'audit' | 'guardrail' | 'budget' | 'state' | 'listen' | 'upstream' | 'ledger' | 'usage'
  /** The plugin or component responsible, when one is. */
  readonly plugin?: string
  /** The cause, in one sentence. */
  readonly cause: string
  /** The path involved, when one is. */
  readonly path?: string
  /** What the gateway expected. */
  readonly expected?: string
  /** What it received. */
  readonly received?: string
  /** The resolved configuration file used, when one is. */
  readonly resolvedConfig?: string
  /**
   * Structured facts a refusal needs to be acted on (`keys` for a rollback
   * that would drop credentials). Never secrets; absent when nothing extra
   * is needed.
   */
  readonly details?: Readonly<Record<string, unknown>>
  /** The next command to run. */
  readonly next: string
}

/** A startup failure carrying structured diagnostics. */
export class StartupError extends Error {
  /** The structured diagnostic. */
  readonly diagnostic: StartupDiagnostic

  constructor(diagnostic: StartupDiagnostic) {
    super(diagnostic.cause)
    this.name = 'StartupError'
    this.diagnostic = diagnostic
  }
}

/**
 * Render a diagnostic for a human.
 * @param diagnostic - the diagnostic.
 * @returns the multi-line report.
 */
export function renderDiagnostic(diagnostic: StartupDiagnostic): string {
  const lines = [t('cli.diag.header', { stage: diagnostic.stage, cause: diagnostic.cause })]
  if (diagnostic.plugin !== undefined) lines.push(t('cli.diag.plugin', { plugin: diagnostic.plugin }))
  if (diagnostic.path !== undefined) lines.push(t('cli.diag.path', { path: diagnostic.path }))
  if (diagnostic.expected !== undefined) lines.push(t('cli.diag.expected', { expected: diagnostic.expected }))
  if (diagnostic.received !== undefined) lines.push(t('cli.diag.received', { received: diagnostic.received }))
  if (diagnostic.resolvedConfig !== undefined) lines.push(t('cli.diag.config', { config: diagnostic.resolvedConfig }))
  lines.push(t('cli.diag.next', { next: diagnostic.next }))
  return lines.join('\n')
}
