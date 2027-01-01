import { execFile, execFileSync } from 'child_process'
import { mkdirSync, realpathSync, statSync, writeFileSync } from 'fs'
import { realpath } from 'fs/promises'
import path from 'path'
import { parseArgs, promisify, type ParseArgsConfig } from 'util'
import { parseOpenApiContent, type OpenApiTarget } from '../openapi.js'
import { isInsideBoundary } from '../utils/walk.js'

const execFileAsync = promisify(execFile)
const MISSING_IN_REF_RE = /exists on disk, but not in|does not exist in|path .* does not exist/i

export const GIT_REF_RE = /^(?!-)[A-Za-z0-9_./~^@-]+$/

function resolveDir(target: string): string {
  try {
    return statSync(target).isFile() ? path.dirname(target) : target
  } catch {
    return target
  }
}

/** Default CLI target path: `./e2e` when an `e2e` directory exists in `cwd`, otherwise `.`. */
export function resolveDefaultTargetPath(cwd = process.cwd()): string {
  const e2eDir = path.resolve(cwd, 'e2e')
  try {
    return statSync(e2eDir).isDirectory() ? './e2e' : '.'
  } catch {
    return '.'
  }
}

/** Write a report file after ensuring its parent directory exists. */
export function writeReportFile(filePath: string, content: string): void {
  mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true })
  writeFileSync(filePath, content, 'utf-8')
}

/** Git repository root containing `target` (file or directory), or null if not inside a git worktree. */
export function gitRoot(target: string): string | null {
  try {
    const dir = resolveDir(target)
    const out = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    return out ? canonical(out) : null
  } catch {
    return null
  }
}

/** Directory that report locations are relative to: the git repo root (what GitHub code scanning expects), else the analysed dir. */
export function reportRoot(target: string): string {
  return gitRoot(target) ?? resolveDir(target)
}

/** The path with symlinks resolved, so the same file compares equal however it was reached. */
export function canonical(file: string): string {
  try { return realpathSync.native(file) } catch { return path.resolve(file) }
}

export function validateGitRef(ref: string, flagName: string): void {
  if (!GIT_REF_RE.test(ref)) {
    console.error(`${flagName}: invalid git ref`)
    process.exit(2)
  }
}

/** A test for "is this analysed file among those changed since `ref`". */
export function changedSinceFilter(ref: string, target: string): (file: string) => boolean {
  validateGitRef(ref, '--changed-since')
  try {
    const dir = resolveDir(target)
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf-8' }).trim()
    // -z: otherwise git quotes and escapes non-ASCII file names, which then match nothing
    const diff = execFileSync('git', ['diff', '--name-only', '-z', '--diff-filter=ACMR', `${ref}...HEAD`], { cwd: top, encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 })
    const changed = new Set(diff.split('\0').filter(Boolean).map(f => canonical(path.resolve(top, f))))
    return file => changed.has(canonical(file))
  } catch (err) {
    console.error(`--changed-since failed (is "${ref}" fetched? CI needs fetch-depth: 0): ${err instanceof Error ? err.message.split('\n')[0] : err}`)
    process.exit(2)
  }
}

/**
 * Load an OpenAPI spec at the merge-base with `ref` (falling back to `ref` itself when merge-base is unavailable).
 * Verifies the ref exists first so typos fail clearly; returns `[]` only if the file did not exist at the base commit.
 */
export async function readOpenApiAtRef(
  specFile: string,
  ref: string,
  opts: { rootBoundary?: string; timeoutMs?: number } = {}
): Promise<OpenApiTarget[]> {
  if (!GIT_REF_RE.test(ref)) {
    throw new Error('invalid git ref')
  }
  const resolvedSpec = await realpath(specFile).catch(() => path.resolve(specFile))
  const execOpts = {
    encoding: 'utf-8' as const,
    ...(opts.timeoutMs !== undefined ? { timeout: opts.timeoutMs } : {})
  }

  let topRaw: string
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], {
      cwd: path.dirname(resolvedSpec),
      ...execOpts
    })
    topRaw = stdout.trim()
  } catch (err) {
    throw new Error(`not inside a git repository (${err instanceof Error ? err.message.split('\n')[0] : String(err)})`)
  }
  const top = await realpath(topRaw).catch(() => path.resolve(topRaw))
  if (opts.rootBoundary !== undefined) {
    const boundary = opts.rootBoundary
    const realBoundary = await realpath(boundary).catch(() => path.resolve(boundary))
    if (!isInsideBoundary(top, realBoundary)) {
      throw new Error('git repository root escapes workspace root')
    }
  }
  if (!isInsideBoundary(resolvedSpec, top)) {
    throw new Error(`OpenAPI spec "${specFile}" is outside the git repository`)
  }

  try {
    await execFileAsync('git', ['rev-parse', '--verify', `${ref}^{commit}`], {
      cwd: top,
      ...execOpts
    })
  } catch {
    throw new Error(`git ref "${ref}" not found (CI needs fetch-depth: 0)`)
  }

  let baseCommit = ref
  try {
    const { stdout: mbRaw } = await execFileAsync('git', ['merge-base', ref, 'HEAD'], {
      cwd: top,
      ...execOpts
    })
    const mb = mbRaw.trim()
    if (mb) baseCommit = mb
  } catch {
    // Fall back to `ref` when HEAD is unborn or shares no common ancestor.
  }

  const relSpec = path.relative(top, resolvedSpec).replace(/\\/g, '/')
  let baseRaw = ''
  try {
    const { stdout } = await execFileAsync('git', ['show', `${baseCommit}:${relSpec}`], {
      cwd: top,
      maxBuffer: 16 * 1024 * 1024,
      ...execOpts
    })
    baseRaw = stdout
  } catch (err) {
    const stderr = err && typeof err === 'object' && 'stderr' in err ? String((err as { stderr?: unknown }).stderr ?? '') : ''
    if (MISSING_IN_REF_RE.test(stderr)) {
      // Spec file did not exist at the base ref: treat all current endpoints as newly added.
      return []
    }
    throw new Error(`could not read "${relSpec}" at ${baseCommit}: ${stderr.trim() || (err instanceof Error ? err.message.split('\n')[0] : String(err))}`)
  }
  return baseRaw ? parseOpenApiContent(baseRaw, resolvedSpec.endsWith('.json')) : []
}

type ParseOptions = NonNullable<ParseArgsConfig['options']>

/**
 * Strict wrapper around Node 20's `util.parseArgs`.
 * Rejects unknown flags with a clear usage error (exit 2) instead of treating typos as positional paths.
 */
export function parseStrictArgs<T extends ParseOptions>(
  argv: string[],
  options: T,
  usage: string
): { values: Record<string, string | boolean | undefined>; positionals: string[] } {
  try {
    const parsed = parseArgs({
      args: argv,
      options,
      strict: true,
      allowPositionals: true
    })
    return {
      values: parsed.values as Record<string, string | boolean | undefined>,
      positionals: parsed.positionals
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    const refFlag = /Option '(--(?:changed-since|openapi-base))' argument is ambiguous/.exec(message)
    if (refFlag) {
      console.error(`${refFlag[1]}: invalid git ref`)
      process.exit(2)
    }
    console.error(`Invalid arguments: ${message}\n\n${usage}`)
    process.exit(2)
  }
}
