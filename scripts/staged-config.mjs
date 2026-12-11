// SPDX-License-Identifier: Apache-2.0
/**
 * The deployment files a published package carries.
 *
 * A published package is not code alone. `npm install -g aifudogs && aifudogs
 * serve` has to answer "which deployment?" on its own — without a clone, a
 * config file beside the working directory, or a flag — and the answer is a
 * deployment config plus the registry it points at. Both live under `config/`,
 * one level above the bundle, so the bundle finds them relative to *itself*
 * (`new URL('../config/gateway.config.yaml', import.meta.url)`), the same way
 * it finds `../package.json` and `../console/`.
 *
 * The list has one home. The npm tarball and the release asset are the same
 * tree, and a seed that differed between them would be a drift nothing tests
 * for.
 */

/** The files every published tree carries under `config/`. */
export const SEED_CONFIG_FILES = ['gateway.config.yaml', 'registry.yaml']
