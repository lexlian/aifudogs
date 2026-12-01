// SPDX-License-Identifier: Apache-2.0
/**
 * Department statement render (D36).
 *
 * XLSX is the finance team's working copy; PDF is the artefact that is filed.
 * Both are rendered from the closed statement, never from the ledger, so the
 * file and the close carry the same numbers.
 *
 * The dependencies are pure JavaScript under permissive licences: `exceljs`
 * (MIT) and `pdfkit` (MIT). No native module, no browser, and no service is
 * needed to produce a statement.
 */

import ExcelJS from 'exceljs'
import PDFDocument from 'pdfkit'
import { focusMoney } from './focus.ts'
import { lineResource } from './lines.ts'
import { lineBudgetTags } from './types.ts'
import { BUDGET_TAG_NOTE } from './tags.ts'
import type { ChargebackStatement, StatementLine } from './types.ts'

/** The columns of the rendered table, in order. */
const TABLE_COLUMNS = [
  'Path',
  'Budget tag',
  'Cost (USD)',
  'Requests',
  'Input',
  'Output',
  'Cache read',
  'Cache write',
  'Reasoning',
] as const

/**
 * The tag cell: every name, else every id, comma-separated.
 *
 * The statement shows the whole list rather than the first tag: a key gated by
 * two budgets would otherwise read as if the second did not exist. The cell is
 * a report of the dimension, not a claim that the row's cost is split between
 * them.
 * @param line - the statement line.
 * @returns the cell text; empty when the line carries no tag.
 */
function tagCell(line: StatementLine): string {
  const { ids, names } = lineBudgetTags(line)
  return (names.length > 0 ? names : ids).join(', ')
}

/** The cells one line contributes. */
function rowOf(line: StatementLine): string[] {
  return [
    lineResource(line).id,
    tagCell(line),
    focusMoney(line.costMicros),
    String(line.requests),
    String(line.tokens.input),
    String(line.tokens.output),
    String(line.tokens.cacheRead),
    String(line.tokens.cacheWrite),
    String(line.tokens.reasoning),
  ]
}

/**
 * The non-additivity caveat, or `undefined` when no line carries two tags.
 *
 * The statement has no per-tag report, so this is not a report header: it is
 * the caveat that keeps a reader from treating the comma-separated tag cell as
 * a partition. With every line carrying at most one tag there is nothing to
 * warn about, so the statement stays unchanged.
 * @param statement - the closed statement.
 * @returns the sentence to print, when a multi-tag line exists.
 */
function tagCaveat(statement: ChargebackStatement): string | undefined {
  const multiTagged = statement.lines.some(line => lineBudgetTags(line).ids.length > 1)
  return multiTagged ? BUDGET_TAG_NOTE : undefined
}

/** A human title for the statement. */
function titleOf(statement: ChargebackStatement): string {
  return `Chargeback statement — ${statement.period}`
}

/**
 * Render the statement as an XLSX workbook.
 * @param statement - the closed statement.
 * @returns the workbook bytes.
 */
export async function renderStatementXlsx(statement: ChargebackStatement): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook()
  workbook.creator = 'aifudogs'
  workbook.created = new Date(statement.closedAt)
  const sheet = workbook.addWorksheet(`Statement ${statement.period}`)

  sheet.addRow([titleOf(statement)])
  sheet.getRow(1).font = { bold: true, size: 14 }
  sheet.addRow([`Policy: ${statement.policy} (v${statement.policyVersion})`, `Timezone: ${statement.timezone}`])
  sheet.addRow([`Total cost: ${focusMoney(statement.totals.costMicros)} USD`, `Requests: ${statement.totals.requests}`])
  if (statement.totals.unpricedRequests > 0) {
    sheet.addRow([`Unpriced requests: ${statement.totals.unpricedRequests}`])
  }
  const caveat = tagCaveat(statement)
  if (caveat !== undefined) sheet.addRow([caveat])
  sheet.addRow([])

  const header = sheet.addRow([...TABLE_COLUMNS])
  header.font = { bold: true }
  for (const line of statement.lines) sheet.addRow(rowOf(line))

  sheet.addRow([])
  sheet.addRow(['Total', '', focusMoney(statement.totals.costMicros), String(statement.totals.requests),
    String(statement.totals.tokens.input), String(statement.totals.tokens.output),
    String(statement.totals.tokens.cacheRead), String(statement.totals.tokens.cacheWrite),
    String(statement.totals.tokens.reasoning)]).font = { bold: true }

  sheet.columns = [
    { width: 34 }, { width: 18 }, { width: 14 }, { width: 10 }, { width: 12 },
    { width: 12 }, { width: 12 }, { width: 12 }, { width: 12 },
  ]
  const written = await workbook.xlsx.writeBuffer()
  return Buffer.from(written)
}

/**
 * Render the statement as a PDF.
 * @param statement - the closed statement.
 * @returns the PDF bytes.
 */
export async function renderStatementPdf(statement: ChargebackStatement): Promise<Buffer> {
  const document = new PDFDocument({ size: 'A4', margin: 40 })
  const chunks: Buffer[] = []
  const done = new Promise<Buffer>((resolve, reject) => {
    document.on('data', (chunk: Buffer) => chunks.push(chunk))
    document.on('end', () => resolve(Buffer.concat(chunks)))
    document.on('error', reject)
  })

  document.fontSize(16).text(titleOf(statement))
  document.moveDown(0.5)
  document.fontSize(10)
    .text(`Policy: ${statement.policy} (v${statement.policyVersion})   Timezone: ${statement.timezone}`)
    .text(`Total: ${focusMoney(statement.totals.costMicros)} USD   Requests: ${statement.totals.requests}`)
    .text(`Closed: ${statement.closedAt}`)
  const caveat = tagCaveat(statement)
  if (caveat !== undefined) document.text(caveat)
  document.moveDown()

  for (const line of statement.lines) {
    const resource = lineResource(line).id
    const tags = tagCell(line)
    const tagPart = tags.length > 0 ? `   ${tags}` : ''
    document.fontSize(10).text(resource, { continued: true })
    document.text(`${tagPart}   ${focusMoney(line.costMicros)} USD   ${line.requests} requests`)
  }
  document.moveDown()
  document.fontSize(11).text(`Total: ${focusMoney(statement.totals.costMicros)} USD`, { align: 'right' })
  document.end()
  return done
}
