#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// The built CLI entry point. `pnpm run build` emits lib/, and this shim keeps
// the bin name stable without bundling the data plane into `--version`.
import { main } from '../lib/main.js'

await main(process.argv.slice(2))
