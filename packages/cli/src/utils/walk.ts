import type { Stats } from 'fs'
import { lstat, readdir, realpath } from 'fs/promises'
import path from 'path'

/** Installed dependencies, version control, caches, and build/report output directories. */
export const DEFAULT_SKIPPED_DIRS: ReadonlySet<string> = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'target',
  'playwright-report',
  'test-results',
  '.next',
  '.turbo',
  'coverage',
  'vendor',
  '.venv'
])

export interface WalkOptions {
  skipDirs?: ReadonlySet<string>
  maxBytes?: number
  maxFiles?: number
  rootBoundary?: string
  extensions?: readonly string[]
}

export interface WalkedFile {
  absolutePath: string
  relPath: string
  size: number
}

/** Returns true when `candidatePath` is equal to or strictly inside `boundaryPath`. */
export function isInsideBoundary(candidatePath: string, boundaryPath: string): boolean {
  const rel = path.relative(boundaryPath, candidatePath)
  if (rel === '') return true
  if (path.isAbsolute(rel)) return false
  return rel !== '..' && !rel.startsWith(`..${path.sep}`)
}

/** Resolves both paths and returns the real target path only if it stays inside `boundaryDir`. */
export async function resolveRealIfInside(targetPath: string, boundaryDir: string): Promise<string | null> {
  try {
    const [realBoundary, realTarget] = await Promise.all([realpath(boundaryDir), realpath(targetPath)])
    return isInsideBoundary(realTarget, realBoundary) ? realTarget : null
  } catch {
    return null
  }
}

/**
 * Safely walks `rootDir` using `readdir` + `lstat`:
 * - Always skips symlinks (`lstat().isSymbolicLink()`).
 * - Skips directories listed in `skipDirs` before recursing into them.
 * - Verifies `realpath` stays inside `rootBoundary` (when provided) before recursing or emitting files.
 * - Records file `size` so callers can enforce `maxBytes` before calling `readFile`.
 */
export async function walkFiles(rootDir: string, opts: WalkOptions = {}): Promise<WalkedFile[]> {
  const skipDirs = opts.skipDirs ?? DEFAULT_SKIPPED_DIRS
  const normalizedExts = opts.extensions?.map(ext => ext.toLowerCase())
  const maxFiles = opts.maxFiles ?? Number.POSITIVE_INFINITY
  if (maxFiles <= 0) return []
  const resolvedRoot = path.resolve(rootDir)

  let rootReal: string
  try {
    rootReal = await realpath(resolvedRoot)
  } catch {
    return []
  }

  let boundaryReal: string | undefined
  if (opts.rootBoundary !== undefined) {
    try {
      boundaryReal = await realpath(path.resolve(opts.rootBoundary))
    } catch {
      return []
    }
    if (!isInsideBoundary(rootReal, boundaryReal)) return []
  }

  const results: WalkedFile[] = []
  const visitedDirs = new Set<string>([rootReal])

  async function visit(currentDir: string): Promise<void> {
    if (results.length >= maxFiles) return
    let entries: string[]
    try {
      entries = await readdir(currentDir)
    } catch {
      return
    }
    for (const entry of entries) {
      if (results.length >= maxFiles) return
      const full = path.join(currentDir, entry)
      let st: Stats
      try {
        st = await lstat(full)
      } catch {
        continue
      }
      if (st.isSymbolicLink()) continue

      if (st.isDirectory()) {
        if (skipDirs.has(entry)) continue
        let dirReal: string
        try {
          dirReal = await realpath(full)
        } catch {
          continue
        }
        if (boundaryReal !== undefined && !isInsideBoundary(dirReal, boundaryReal)) continue
        if (visitedDirs.has(dirReal)) continue
        visitedDirs.add(dirReal)
        await visit(full)
        if (results.length >= maxFiles) return
      } else if (st.isFile()) {
        if (opts.maxBytes !== undefined && st.size > opts.maxBytes) continue
        if (normalizedExts && !normalizedExts.some(ext => entry.toLowerCase().endsWith(ext))) continue
        if (boundaryReal !== undefined) {
          let fileReal: string
          try {
            fileReal = await realpath(full)
          } catch {
            continue
          }
          if (!isInsideBoundary(fileReal, boundaryReal)) continue
        }
        const relPath = path.relative(resolvedRoot, full).replace(/\\/g, '/')
        results.push({ absolutePath: full, relPath, size: st.size })
        if (results.length >= maxFiles) return
      }
    }
  }

  await visit(resolvedRoot)
  return results
}
