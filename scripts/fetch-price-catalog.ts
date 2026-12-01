// SPDX-License-Identifier: Apache-2.0
/**
 * Materialise a `genai-prices` document for a `kind: file` pricing source.
 *
 * The npm package ships no `data.json` — the array is inlined into
 * `dist/index.js` — so a `file` source has nothing to read until something
 * writes the bytes. This script is that something, and it is the only price
 * path that touches the network: `serve` never fetches.
 *
 * Usage:
 *   node scripts/fetch-price-catalog.ts --out data/prices/genai-prices.json
 *   node scripts/fetch-price-catalog.ts --ref <40-hex> --out /etc/aifudogs/prices/genai-prices.json
 *   node scripts/fetch-price-catalog.ts --out … --sha256 <64 hex>   # pin a known artifact
 *   node scripts/fetch-price-catalog.ts --out … --dry-run --json
 *
 * It writes the document verbatim (so the digest is the published artifact's)
 * and a `sha256sum`-compatible `<out>.sha256` beside it, which is what the
 * source config's `sha256:` pin compares against.
 */

import { writeFile, mkdir } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { readPriceDocumentWebsite } from '../packages/accounting/src/sources/read.ts'
import { priceSourceLoader } from '../packages/accounting/src/sources/index.ts'

/** The upstream repository, where the canonical generated document lives. */
const UPSTREAM = 'https://raw.githubusercontent.com/pydantic/genai-prices'

/** The generated document's path inside the repository. */
const DOCUMENT_PATH = 'prices/new_data/v2/data.json'

/** The parsed command line. */
interface Options {
  readonly out: string | undefined
  readonly url: string
  readonly sha256: string | undefined
  readonly dryRun: boolean
  readonly json: boolean
  readonly timeoutMs: number
}

/**
 * Parse the command line.
 * @param argv - the arguments after the script name.
 * @returns the options.
 * @throws {Error} on an unknown flag or a malformed value.
 */
function options(argv: readonly string[]): Options {
  const read = (name: string): string | undefined => {
    const index = argv.indexOf(`--${name}`)
    if (index < 0) return undefined
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('--')) throw new Error(`--${name} needs a value`)
    return value
  }
  const ref = read('ref')
  if (ref !== undefined && !/^[0-9a-f]{40}$/.test(ref)) {
    throw new Error('--ref must be a 40-character hex commit, not a branch name')
  }
  const sha256 = read('sha256')
  if (sha256 !== undefined && !/^[0-9a-f]{64}$/.test(sha256)) {
    throw new Error('--sha256 must be 64 lowercase hex characters')
  }
  const url = read('url') ?? `${UPSTREAM}/${ref ?? 'main'}/${DOCUMENT_PATH}`
  const timeout = read('timeoutMs')
  return {
    out: read('out'),
    url,
    sha256,
    dryRun: argv.includes('--dry-run'),
    json: argv.includes('--json'),
    timeoutMs: timeout === undefined ? 30_000 : Number(timeout),
  }
}

/**
 * Run the fetch.
 * @param argv - the arguments after the script name.
 * @returns the process exit code: `0` wrote (or would write) a valid document,
 *   `1` the document was refused or the pin did not match.
 */
async function main(argv: readonly string[]): Promise<number> {
  let config: Options
  try {
    config = options(argv)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return 1
  }
  if (config.out === undefined && !config.dryRun) {
    console.error('--out is required unless --dry-run is set')
    return 1
  }

  let document
  try {
    document = await readPriceDocumentWebsite(config.url, { timeoutMs: config.timeoutMs })
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return 1
  }

  const digest = document.digest.replace(/^sha256:/, '')
  if (config.sha256 !== undefined && config.sha256 !== digest) {
    console.error(`refused: --sha256 ${config.sha256} does not match the fetched ${digest}`)
    return 1
  }

  let parsed
  try {
    parsed = await priceSourceLoader('genai-prices').parse(document)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return 1
  }

  const providers = new Set(parsed.catalog.models.map((model) => model.providerId)).size
  const summary = {
    url: config.url,
    version: parsed.version,
    sha256: digest,
    bytes: document.bytes.byteLength,
    providers,
    models: parsed.catalog.models.length,
    skipped: parsed.skipped.length,
    written: config.dryRun ? undefined : config.out,
  }

  if (!config.dryRun && config.out !== undefined) {
    try {
      await mkdir(dirname(config.out), { recursive: true })
      await writeFile(config.out, document.bytes)
      await writeFile(`${config.out}.sha256`, `${digest}  ${basename(config.out)}\n`)
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error))
      return 1
    }
  }

  if (config.json) {
    console.log(JSON.stringify(summary))
  } else {
    const wrote = config.dryRun ? 'dry run, nothing written' : `wrote ${config.out}`
    console.log(
      `${wrote} · ${document.bytes.byteLength} bytes · sha256:${digest} · ${providers} providers · ${parsed.catalog.models.length} models · ${parsed.skipped.length} skipped · ${parsed.version}`,
    )
  }
  return 0
}

process.exitCode = await main(process.argv.slice(2))
