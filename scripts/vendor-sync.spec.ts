// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { diffTrees, renderSyncReport } from './vendor-sync.ts'

/** The guided vendor sync, tested on fixture trees. */

const directories: string[] = []

afterEach(async () => {
  while (directories.length > 0) await rm(directories.pop()!, { recursive: true, force: true })
})

async function tree(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'aifudogs-vendor-'))
  directories.push(root)
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path)
    await mkdir(join(full, '..'), { recursive: true })
    await writeFile(full, content)
  }
  return root
}

const patchLog = '- **V1 · `timer/src/index.ts`** — a patch\n- **G1 · `packages/plugin/src/x.ts`** — a gateway patch\n'

describe('vendor:sync', () => {
  it('classifies added, changed, removed, patched, and rescope-only files', async () => {
    const current = await tree({
      'package.json': '{"name":"@aifudogs/timer"}',
      'src/index.ts': 'import x from "@aifudogs/schemastery"',
      'src/same.ts': 'same',
      'src/removed.ts': 'gone',
    })
    const incoming = await tree({
      'package.json': '{"name":"@deepseek-ai/timer"}',
      'src/index.ts': 'import x from "@deepseek-ai/schemastery"',
      'src/same.ts': 'same',
      'src/added.ts': 'new',
    })
    const changes = diffTrees(current, incoming, patchLog, 'timer')
    expect(changes.map(change => [change.path, change.kind, change.patched, change.rescopeManaged])).toEqual([
      ['package.json', 'changed', false, true],
      ['src/added.ts', 'added', false, false],
      ['src/index.ts', 'changed', true, false],
      ['src/removed.ts', 'removed', false, false],
    ])
    expect(renderSyncReport('timer', changes)).toContain('src/added.ts  [UNDECLARED]')
  })

  it('treats a pure scope rename as rescope-managed', async () => {
    const current = await tree({ 'src/a.ts': 'x("@aifudogs/cordis")' })
    const incoming = await tree({ 'src/a.ts': 'x("@deepseek-ai/cordis")' })
    const changes = diffTrees(current, incoming, '', 'timer')
    expect(changes).toEqual([{ path: 'src/a.ts', kind: 'changed', patched: false, rescopeManaged: true }])
  })

  it('reports "already in sync" when the trees match', async () => {
    const current = await tree({ 'a.ts': 'same' })
    const incoming = await tree({ 'a.ts': 'same' })
    expect(renderSyncReport('timer', diffTrees(current, incoming, '', 'timer'))).toBe('vendor/timer: already in sync')
  })
})
