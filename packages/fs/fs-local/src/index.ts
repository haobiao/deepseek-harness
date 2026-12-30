/**
 * Host-filesystem implementation of `ctx.fs`. Realpath-derived target identity makes aliases
 * share stale guards, and writes through a symlink update its target without replacing the link.
 * @module @deepseek-ai/dsh-fs-local
 */

import { applyHunks, type PatchHunk } from '@deepseek-ai/dsh-fs-patch'
import { Context } from '@deepseek-ai/cordis'
import { constants as bufferConstants } from 'node:buffer'
import { once } from 'node:events'
import { watch } from 'chokidar'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import z from '@deepseek-ai/schemastery'
import { FileSystem, FsError, isFsCreateMode, type FsCreateMode, type FsVersion } from '@deepseek-ai/dsh-fs'
import type {
  FsDeleteOutcome,
  FsMoveOutcome,
  FsDirEntry,
  FsEditOutcome,
  FsEditRequest,
  FsInfo,
  FsPathInfo,
  FsTarget,
  FsWriteOptions,
  FsWriteBytesOutcome,
  FsWriteIntent,
  FsWriteOutcome,
} from '@deepseek-ai/dsh-fs'
import { expandHomePrefix, localFileOperation, readByteWindow, streamWholeText } from './fsio.ts'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  applyLiteralEdit, normalizeLineEndings, probe, readFileEncoding, readForEdit, readTextForDiff,
  readWholeText, removeFile, restoreLineEndings, streamWholeText as streamLegacyText, writeFileAtomic,
  DEFAULT_TEXT_ENCODING,
} from './legacy-text.ts'
import type { PathInfo, TextEncodingOptions } from './legacy-text.ts'
import { fileOperations, type FileOperationHooks, type SharedFileOperations } from '@deepseek-ai/dsh-util-file-operations'

export type { FileOperationHooks } from '@deepseek-ai/dsh-util-file-operations'

/** Configuration for the local filesystem backend. */
export interface Config {
  /** Base directory for relative paths. Defaults to `process.cwd()`. */
  cwd?: string
  /**
   * Exclusive UTF-8 byte limit on each overwrite-diff side, capped by the
   * runtime's safe allocation/decode maximum. Defaults to 10 MiB.
   */
  diffBasisMaxBytes?: number
  /**
   * Detect and preserve legacy text encodings (GB18030/GBK). Off restores strict
   * UTF-8, where a non-UTF-8 file is refused instead of read. Defaults to true.
   */
  legacyEncodings?: boolean
  /** Bytes sampled to decide a file's encoding. Defaults to 256 KiB. */
  encodingSampleBytes?: number
}


function requireWriteOptions(display: string, options: unknown): { createMode: FsCreateMode; expected?: FsWriteIntent } {
  const invalid = () => new FsError(
    `cannot write "${display}": set createMode to an integer from 0o000 through 0o777 and put the write guard in options.expected`,
    'FS_INVALID_ARGUMENT',
  )
  if (typeof options !== 'object' || options === null || !('createMode' in options)) throw invalid()
  if (Object.keys(options).some(key => key !== 'createMode' && key !== 'expected')) throw invalid()
  const { createMode } = options
  if (!isFsCreateMode(createMode)) throw invalid()
  const guard = 'expected' in options ? (options as { expected?: unknown }).expected : undefined
  if (guard === undefined) return { createMode }
  if (typeof guard !== 'object' || guard === null || !('kind' in guard)) throw invalid()
  const kind = guard.kind
  if (kind === 'createIfAbsent' && Object.keys(guard).length === 1) return { createMode, expected: { kind: 'createIfAbsent' } }
  if (kind === 'replaceIfVersion' && 'version' in guard
    && typeof guard.version === 'string' && Object.keys(guard).length === 2) {
    return { createMode, expected: { kind: 'replaceIfVersion', version: guard.version as FsVersion } }
  }
  throw invalid()
}

type ResolvedConfig = Required<Config>
const DEFAULT_DIFF_BASIS_MAX_BYTES = 10 * 1024 * 1024
/** Largest detection sample: a decision costing more than this is not worth its precision. */
const MAX_ENCODING_SAMPLE_BYTES = 16 * 1024 * 1024
const MAX_DIFF_BASIS_BYTES = Math.min(
  bufferConstants.MAX_LENGTH,
  bufferConstants.MAX_STRING_LENGTH,
)

/**
 * The host-filesystem backend. Reads resolve relative paths from {@link Config.cwd}
 * (a resolution default, NOT a containment boundary — see the filesystem
 * capability-seam Agent Note); enforce
 * containment with a stricter backend or a `tools/execute` permission plugin.
 */
export class LocalFileSystem extends FileSystem {
  override async watch(target: FsTarget, changed: (error?: Error) => void, signal: AbortSignal): Promise<() => Promise<void>> {
    signal.throwIfAborted()
    const path = resolve(this.processPath(target))
    const directory = (await this.stat(target, signal))?.type === 'directory'
    signal.throwIfAborted()
    const root = directory ? path : dirname(path)
    const watcher = watch(root, {
      ignoreInitial: true, depth: 0,
      ignored: entry => !directory && resolve(entry) !== root && resolve(entry) !== path,
    })
    watcher.on('all', (_event, entry) => {
      if (directory || resolve(entry) === path) changed()
    })
    watcher.on('error', (error) => { changed(error instanceof Error ? error : new Error(String(error))) })
    try {
      await once(watcher, 'ready', { signal })
      return () => watcher.close()
    } catch (error) {
      await watcher.close()
      throw error
    }
  }

  static Config: z<Config> = z.object({
    cwd: z.string().default(process.cwd()),
    diffBasisMaxBytes: z.number().default(DEFAULT_DIFF_BASIS_MAX_BYTES),
    legacyEncodings: z.boolean().default(true),
    encodingSampleBytes: z.number().default(DEFAULT_TEXT_ENCODING.sampleBytes),
  })

  /** Validated config (schemastery applied the defaults before construction). */
  readonly config: ResolvedConfig
  /** Native publication steps and test hooks passed to every file operation. */
  internals: FileOperationHooks = {}
  /** Encoding policy handed to every legacy text read and write. */
  private readonly encodingOptions: TextEncodingOptions
  /** Per-targetKey tail promise: serializes mutating ops so the read→guard→write
   * window can't interleave, making concurrent writes/edits deterministically
   * ordered (one wins, the rest see the new version and reject as stale). */
  private locks = new Map<string, Promise<unknown>>()
  /** The shared file operations on this machine. */
  private readonly files: SharedFileOperations

  constructor(ctx: Context, config: Config) {
    super(ctx)
    const resolved = config as ResolvedConfig
    if (!Number.isSafeInteger(resolved.diffBasisMaxBytes)
      || resolved.diffBasisMaxBytes <= 0
      || resolved.diffBasisMaxBytes > MAX_DIFF_BASIS_BYTES) {
      throw new Error(`fs-local: diffBasisMaxBytes must be a positive safe integer no greater than ${MAX_DIFF_BASIS_BYTES}`)
    }
    if (!Number.isSafeInteger(resolved.encodingSampleBytes)
      || resolved.encodingSampleBytes <= 0
      || resolved.encodingSampleBytes > MAX_ENCODING_SAMPLE_BYTES) {
      throw /* plain-error: constructor-time config validation has no HarnessError code. */ new Error(`fs-local: encodingSampleBytes must be a positive safe integer no greater than ${MAX_ENCODING_SAMPLE_BYTES}`)
    }
    this.config = resolved
    this.encodingOptions = {
      detectLegacy: resolved.legacyEncodings,
      sampleBytes: resolved.encodingSampleBytes,
    }
    this.files = fileOperations((request, signal) => localFileOperation(request, signal, this.internals), {
      keyOf: real => real, pathOf: target => target.targetKey, cwd: resolved.cwd, expandPath: expandHomePrefix,
      basisMaxBytes: resolved.diffBasisMaxBytes,
    })
  }


  /** Run one mutation under the same lock ordering as multi-target operations. */
  private withLock<T>(targetKey: string, op: () => Promise<T>): Promise<T> {
    return this.withLocks([targetKey], op)
  }

  /** Acquire distinct keys in lexical order and release inner locks before outer locks. */
  private withLocks<T>(keys: string[], op: () => Promise<T>): Promise<T> {
    const ordered = [...new Set(keys)].sort()
    const acquire = async (index: number): Promise<T> => {
      const key = ordered[index]
      if (key === undefined) return op()
      const prior = this.locks.get(key) ?? Promise.resolve()
      const run = prior.then(() => acquire(index + 1))
      const tail = run.then(() => undefined, () => undefined)
      this.locks.set(key, tail)
      try {
        return await run
      } finally {
        if (this.locks.get(key) === tail) this.locks.delete(key)
      }
    }
    return acquire(0)
  }

  override resolve(path: string, opts?: { cwd?: string; signal?: AbortSignal }): Promise<FsTarget> {
    return this.files.resolve(path, opts)
  }

  override processPath(target: FsTarget): string {
    return String(target.targetKey)
  }

  override processPathFromHostPath(hostPath: string): string | undefined {
    return isAbsolute(hostPath) ? resolve(hostPath) : undefined
  }

  override fileUrl(target: FsTarget): string {
    return pathToFileURL(this.processPath(target)).href
  }

  override contains(parent: FsTarget, child: FsTarget): boolean {
    const path = relative(this.processPath(parent), this.processPath(child))
    return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path))
  }

  override stat(target: FsTarget, signal?: AbortSignal): Promise<FsInfo | undefined> {
    return this.files.stat(target, signal)
  }

  override lstat(path: string, opts?: { cwd?: string }, signal?: AbortSignal): Promise<FsPathInfo | undefined> {
    return this.files.lstat(path, opts, signal)
  }

  override readText(target: FsTarget, signal?: AbortSignal): Promise<string> {
    if (!this.config.legacyEncodings) return this.files.readText(target, signal)
    return readWholeText({ displayPath: target.displayPath, targetKey: target.targetKey }, signal, this.encodingOptions)
  }

  override streamText(target: FsTarget, signal?: AbortSignal): Promise<AsyncIterable<string>> {
    if (!this.config.legacyEncodings) {
      return Promise.resolve(streamWholeText({ displayPath: target.displayPath, targetKey: target.targetKey }, signal))
    }
    return Promise.resolve(streamLegacyText({ displayPath: target.displayPath, targetKey: target.targetKey }, signal, this.encodingOptions))
  }

  override readBytes(target: FsTarget, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array> {
    return this.files.readBytes(target, signal, maxBytes)
  }

  override async readByteRange(target: FsTarget, range: { offset: number; length: number }, signal?: AbortSignal): Promise<Uint8Array> {
    return readByteWindow({ displayPath: target.displayPath, targetKey: target.targetKey }, range, signal)
  }

  override listDir(target: FsTarget, signal?: AbortSignal): Promise<FsDirEntry[]> {
    return this.files.listDir(target, signal)
  }

  override writeText(target: FsTarget, content: string, options: FsWriteOptions, signal?: AbortSignal): Promise<FsWriteOutcome> {
    return this.withLock(target.targetKey, async () => {
      const { createMode, expected } = requireWriteOptions(target.displayPath, options)
      if (!this.config.legacyEncodings) return this.files.writeText(target, content, options, signal)
      const existing = await this.writeTarget(target, expected)
      // A replacement keeps the file's own encoding. Transcoding a GBK file to
      // UTF-8 on every overwrite would rewrite bytes the caller never touched,
      // and a legacy file would stop being readable by the tools that wrote it.
      const encoding = existing === null
        ? undefined
        : await readFileEncoding(target.targetKey, this.encodingOptions, signal)
      const diffable = existing !== null
        && Buffer.byteLength(content, 'utf8') < this.config.diffBasisMaxBytes
      const before = diffable
        ? await readTextForDiff(target.targetKey, this.config.diffBasisMaxBytes, signal, this.encodingOptions)
        : null
      await writeFileAtomic(target.targetKey, content, existing?.mode, signal, this.internals, {
        displayPath: target.displayPath,
        createIfAbsent: expected?.kind === 'createIfAbsent',
        ...existing === null ? { createMode } : {},
        ...encoding === undefined ? {} : { encoding },
      })
      const after = await probe(target.targetKey)
      return {
        operation: existing ? 'update' : 'create',
        version: this.versionAfterWrite(after, target),
        before,
        after: normalizeLineEndings(content),
      }
    })
  }

  override writeBytes(target: FsTarget, data: Uint8Array, options: FsWriteOptions, signal?: AbortSignal): Promise<FsWriteBytesOutcome> {
    return this.withLock(target.targetKey, () => this.files.writeBytes(target, data, options, signal))
  }

  override editText(
    target: FsTarget, edit: FsEditRequest, expected?: { version: FsVersion }, signal?: AbortSignal,
  ): Promise<FsEditOutcome> {
    return this.withLock(target.targetKey, async () => {
      if (!this.config.legacyEncodings) return this.files.editText(target, edit, expected, signal)
      const existing = await probe(target.targetKey)
      if (!existing) throw new FsError(`cannot edit "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
      if (existing.type !== 'file') throw new FsError(`cannot edit "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
      if (expected && existing.version !== expected.version) {
        throw new FsError(`cannot edit "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
      }
      const original = await readForEdit(target.targetKey, target.displayPath, signal, this.encodingOptions)
      const edited = applyLiteralEdit(original.content, edit.oldString, edit.newString, edit.replaceAll, target.displayPath)
      const content = restoreLineEndings(edited.content, original.lineEndings)
      await writeFileAtomic(target.targetKey, content, existing.mode, signal, this.internals,
        { displayPath: target.displayPath, encoding: original.encoding })
      const after = await probe(target.targetKey)
      return {
        version: this.versionAfterWrite(after, target),
        before: original.content,
        after: edited.content,
        ...(edited.matchStrategy === undefined ? {} : { matchStrategy: edited.matchStrategy }),
      }
    })
  }

  override patchText(
    target: FsTarget, hunks: readonly PatchHunk[], expected?: { version: FsVersion }, signal?: AbortSignal,
  ): Promise<FsEditOutcome> {
    return this.withLock(target.targetKey, async () => {
      if (!this.config.legacyEncodings) return this.files.patchText(target, hunks, expected, signal)
      const existing = await this.requireFile(target, expected, 'patch')
      const original = await readForEdit(target.targetKey, target.displayPath, signal, this.encodingOptions)
      const after = this.patchContent(target, original.content, hunks)
      await writeFileAtomic(target.targetKey, restoreLineEndings(after, original.lineEndings), existing.mode, signal, this.internals,
        { displayPath: target.displayPath, encoding: original.encoding })
      return { version: this.versionAfterWrite(await probe(target.targetKey), target), before: original.content, after }
    })
  }

  override deleteFile(target: FsTarget, expected?: { version: FsVersion }, signal?: AbortSignal): Promise<FsDeleteOutcome> {
    return this.withLock(target.targetKey, async () => {
      if (!this.config.legacyEncodings) return this.files.deleteFile(target, expected, signal)
      await this.requireFile(target, expected, 'delete')
      const before = await readTextForDiff(target.targetKey, this.config.diffBasisMaxBytes, signal, this.encodingOptions)
      await this.internals.inspectBeforeMutation?.(target.targetKey)
      if (signal?.aborted) throw new FsError('delete aborted', 'FS_ABORTED')
      await removeFile(target.targetKey, target.displayPath, this.internals)
      return { before }
    })
  }

  override async moveFile(
    source: FsTarget, destination: FsTarget, options: Parameters<FileSystem['moveFile']>[2], signal?: AbortSignal,
  ): Promise<FsMoveOutcome> {
    if (source.targetKey === destination.targetKey) {
      throw new FsError(`cannot move "${source.displayPath}" to itself`, 'FS_SAME_TARGET')
    }
    return this.withLocks([source.targetKey, destination.targetKey], async () => {
      if (!this.config.legacyEncodings) return this.files.moveFile(source, destination, options, signal)
      const sourceInfo = await this.requireFile(source, options.expectedSource, 'move')
      const existing = await this.writeTarget(destination, options.expectedDestination)
      const original = await readForEdit(source.targetKey, source.displayPath, signal, this.encodingOptions)
      const after = options.hunks === undefined ? original.content : this.patchContent(source, original.content, options.hunks)
      const content = restoreLineEndings(after, original.lineEndings)
      const before = existing !== null && Buffer.byteLength(content, 'utf8') < this.config.diffBasisMaxBytes
        ? await readTextForDiff(destination.targetKey, this.config.diffBasisMaxBytes, signal, this.encodingOptions) : null
      await this.internals.inspectBeforeMutation?.(source.targetKey)
      if (signal?.aborted) throw new FsError('move aborted', 'FS_ABORTED')
      await writeFileAtomic(destination.targetKey, content, sourceInfo.mode, undefined, this.internals, {
        displayPath: destination.displayPath,
        createIfAbsent: options.expectedDestination?.kind === 'createIfAbsent',
        existingDestination: existing !== null,
        encoding: original.encoding,
      })
      const outcome: FsWriteOutcome = {
        operation: existing ? 'update' : 'create',
        version: this.versionAfterWrite(await probe(destination.targetKey), destination), before, after,
      }
      const sourceBefore = Buffer.byteLength(original.content, 'utf8') < this.config.diffBasisMaxBytes ? original.content : null
      try {
        await removeFile(source.targetKey, source.displayPath, this.internals)
      } catch (error) {
        /* v8 ignore next 2 -- removeFile always wraps failures in FsError; the raw throw guards a future seam. */
        if (!(error instanceof FsError)) throw error
        return { sourceBefore, destination: outcome, sourceDeleted: false, sourceFailure: { code: error.code, message: error.message } }
      }
      return { sourceBefore, destination: outcome, sourceDeleted: true }
    })
  }

  private async writeTarget(target: FsTarget, expected?: FsWriteIntent): Promise<PathInfo | null> {
    const existing = await probe(target.targetKey)
    if (existing && existing.type !== 'file') {
      throw new FsError(`cannot write "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
    }
    if (expected?.kind === 'replaceIfVersion') {
      if (!existing) throw new FsError(`cannot write "${target.displayPath}": file no longer exists`, 'FS_STALE_VERSION')
      if (existing.version !== expected.version) {
        throw new FsError(`cannot write "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
      }
    } else if (expected?.kind === 'createIfAbsent' && existing) {
      throw new FsError(`cannot overwrite existing "${target.displayPath}" without reading it first`, 'FS_NOT_OBSERVED')
    }
    return existing
  }

  private async requireFile(target: FsTarget, expected: { version: FsVersion } | undefined, verb: string): Promise<PathInfo> {
    const existing = await probe(target.targetKey)
    if (!existing) throw new FsError(`cannot ${verb} "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
    if (existing.type !== 'file') throw new FsError(`cannot ${verb} "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
    if (expected && existing.version !== expected.version) {
      throw new FsError(`cannot ${verb} "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
    }
    return existing
  }

  private patchContent(target: FsTarget, before: string, hunks: readonly PatchHunk[]): string {
    const result = applyHunks(before, hunks)
    if (!result.ok) {
      throw new FsError(`cannot patch "${target.displayPath}": hunk at patch line ${result.failure.hunkLineNumber} (${result.failure.stage}) does not match`, 'FS_PATCH_MISMATCH')
    }
    return result.after
  }

  /* v8 ignore next 5 -- the post-write probe finding the file absent requires a
   * concurrent unlink between rename and stat; fall back to a sentinel version. */
  private versionAfterWrite(after: { version: FsVersion } | null, target: FsTarget): FsVersion {
    if (after) return after.version
    return brandString<FsVersion>(`missing:${target.targetKey}`)
  }
}

export default LocalFileSystem
