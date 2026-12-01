// SPDX-License-Identifier: Apache-2.0
/**
 * The bundled entry point. The single-file build has no `main.ts`
 * path for the direct-execution guard to match, so it calls `main` explicitly.
 */

import { main } from './main.ts'

await main(process.argv.slice(2))
