/**
 * The local backend can hand every file operation to the shared
 * `@deepseek-ai/dsh-util-file-operations` text rules instead of the legacy
 * encoding-aware implementation. These cases keep that switched-off lane
 * covered: the branch is what a host opts into when legacy charsets are not
 * wanted, so it must behave like the shared backend end to end.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'

let dir: string
let ctx: Context
let fs: LocalFileSystem
let fiber: Awaited<ReturnType<Context['use']>>

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dsh-fs-shared-'))
  ctx = new Context()
  fiber = await ctx.use(LocalFileSystem, { cwd: dir, legacyEncodings: false })
  fs = ctx.fs as LocalFileSystem
})
afterEach(async () => {
  await fiber.dispose()
  await rm(dir, { recursive: true, force: true })
})

async function readAll(chunks: AsyncIterable<string>): Promise<string> {
  let text = ''
  for await (const chunk of chunks) text += chunk
  return text
}

describe('legacy encodings disabled', () => {
  it('delegates text reads and streams to the shared rules', async () => {
    const target = await fs.resolve(join(dir, 'read.txt'))
    await fs.writeText(target, 'plain ascii', { createMode: 0o644 })
    expect(await fs.readText(target)).toBe('plain ascii')
    expect(await readAll(await fs.streamText(target))).toBe('plain ascii')
    expect(await readFile(join(dir, 'read.txt'), 'utf8')).toBe('plain ascii')
  })

  it('delegates writes, edits, patches, deletes, and moves', async () => {
    const target = await fs.resolve(join(dir, 'delegate.txt'))
    const created = await fs.writeText(target, 'one two', { createMode: 0o644 })
    expect(created.operation).toBe('create')

    const updated = await fs.writeText(target, 'one three', { createMode: 0o644 })
    expect(updated.operation).toBe('update')
    expect(updated.before).toBe('one two')

    const edited = await fs.editText(target, { oldString: 'three', newString: 'four', replaceAll: false })
    expect(edited.after).toBe('one four')

    const patched = await fs.patchText(target, [])
    expect(patched.after.trimEnd()).toBe('one four')

    const moved = join(dir, 'moved.txt')
    const destination = await fs.resolve(moved)
    const outcome = await fs.moveFile(target, destination, {})
    expect(outcome.sourceDeleted).toBe(true)
    expect((await readFile(moved, 'utf8')).trimEnd()).toBe('one four')

    const deleted = await fs.deleteFile(destination)
    expect((deleted.before ?? '').trimEnd()).toBe('one four')
    await expect(fs.readText(destination)).rejects.toMatchObject({ code: 'FS_NOT_FOUND' })
  })
})
