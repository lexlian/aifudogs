// SPDX-License-Identifier: Apache-2.0
/**
 * The one JSON output policy for the CLI.
 *
 * Every `--json` branch renders through this helper: two-space indentation and
 * exactly one trailing newline (the one `console.log` appends). Going through
 * `console.log` keeps the existing command tests' capture seam intact, while
 * a single definition means the contract cannot drift command by command.
 */

/** Print a value as indented JSON with one trailing newline. */
export function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2))
}
