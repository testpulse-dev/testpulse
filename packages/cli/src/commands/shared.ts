import { execFileSync } from 'child_process'
import { realpathSync } from 'fs'
import path from 'path'
import { parseArgs, type ParseArgsConfig } from 'util'
import { parseOpenApiContent, type OpenApiTarget } from '../openapi.js'

export const GIT_REF_RE = /^(?!-)[A-Za-z0-9_./~^@-]+$/

/** Git repository root containing `dir`, or null if `dir` is not inside a git worktree. */
export function gitRoot(dir: string): string | null {
  try {
    const out = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    return out || null
  } catch {
    return null
  }
}

/** Directory that report locations are relative to: the git repo root (what GitHub code scanning expects), else the analysed dir. */
export function reportRoot(dir: string): string {
  return gitRoot(dir) ?? dir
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
export function changedSinceFilter(ref: string, dir: string): (file: string) => boolean {
  validateGitRef(ref, '--changed-since')
  try {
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
 * Load an OpenAPI spec at a given git ref (`git show <ref>:<repo-relative-path>`).
 * Verifies the ref exists first so typos fail clearly; returns `[]` if the file did not exist at `ref`.
 */
export function readOpenApiAtRef(specFile: string, ref: string, flagName = '--openapi-base'): OpenApiTarget[] {
  validateGitRef(ref, flagName)
  const resolvedSpec = canonical(specFile)
  let top: string
  try {
    top = canonical(
      execFileSync('git', ['rev-parse', '--show-toplevel'], {
        cwd: path.dirname(resolvedSpec),
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe']
      }).trim()
    )
  } catch (err) {
    console.error(`${flagName} failed: not inside a git repository (${err instanceof Error ? err.message.split('\n')[0] : err})`)
    process.exit(2)
  }

  try {
    execFileSync('git', ['rev-parse', '--verify', `${ref}^{commit}`], {
      cwd: top,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe']
    })
  } catch {
    console.error(`${flagName} failed: git ref "${ref}" not found (CI needs fetch-depth: 0)`)
    process.exit(2)
  }

  const relSpec = path.relative(top, resolvedSpec).replace(/\\/g, '/')
  if (relSpec.startsWith('..') || path.isAbsolute(relSpec)) {
    console.error(`${flagName} failed: OpenAPI spec "${specFile}" is outside the git repository`)
    process.exit(2)
  }

  let baseRaw = ''
  try {
    baseRaw = execFileSync('git', ['show', `${ref}:${relSpec}`], {
      cwd: top,
      encoding: 'utf-8',
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe']
    })
  } catch {
    // Spec file did not exist at the base ref: treat all current endpoints as newly added.
    return []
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
