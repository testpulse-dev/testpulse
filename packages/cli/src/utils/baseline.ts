import { realpathSync } from 'fs'
import { lstat, mkdir, readFile, writeFile } from 'fs/promises'
import path from 'path'
import type { AnalysisResult, Issue } from '../types.js'
import { isInsideBoundary } from './walk.js'

const MAX_BASELINE_BYTES = 2 * 1024 * 1024

function canonicalPath(target: string): string {
  try {
    return realpathSync.native(target)
  } catch {
    return path.resolve(target)
  }
}

/**
 * Returns true when a baseline or ignore entry belongs to `scanDir` relative to `rootDir`.
 * Legacy entries without a `file` field are only in scope on full root scans.
 */
export function isEntryInDirectoryScope(entryFile: string | undefined, scanDir: string, rootDir: string): boolean {
  const canonScan = canonicalPath(scanDir)
  const canonRoot = canonicalPath(rootDir)
  if (canonScan === canonRoot) return true
  if (!entryFile) return false
  const resolvedEntry = canonicalPath(path.resolve(canonRoot, entryFile.replace(/\\/g, '/')))
  return isInsideBoundary(resolvedEntry, canonScan)
}

export interface BaselineEntry {
  fingerprint: string
  rule?: string
  file?: string
}

export interface BaselineFile {
  version: 1
  createdAt: string
  updatedAt: string
  count: number
  entries: BaselineEntry[]
}

export interface BaselinePartition {
  /** Results containing only NEW issues (not present in the baseline). */
  newResults: AnalysisResult[]
  /** Number of findings present in the baseline (non-blocking debt). */
  existingCount: number
  /** Baseline fingerprints that did not appear in the current scan (already fixed). */
  resolvedFingerprints: string[]
  /** Total entries loaded from the baseline file. */
  baselineTotal: number
}

export function createBaselineFile(results: AnalysisResult[], rootDir: string, now = new Date().toISOString()): BaselineFile {
  const entries: BaselineEntry[] = []
  for (const r of results) {
    const rel = path.relative(rootDir, r.file).replace(/\\/g, '/')
    for (const issue of r.issues) {
      if (!issue.fingerprint) continue
      entries.push({
        fingerprint: issue.fingerprint,
        rule: issue.rule,
        file: rel
      })
    }
  }
  entries.sort((a, b) =>
    (a.file ?? '').localeCompare(b.file ?? '') ||
    (a.rule ?? '').localeCompare(b.rule ?? '') ||
    a.fingerprint.localeCompare(b.fingerprint)
  )
  return {
    version: 1,
    createdAt: now,
    updatedAt: now,
    count: entries.length,
    entries
  }
}

export async function readBaselineFile(filePath: string): Promise<BaselineFile | null> {
  let st
  try {
    st = await lstat(filePath)
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && (err as { code?: unknown }).code === 'ENOENT') {
      return null
    }
    throw new Error(`Invalid baseline file at ${filePath}: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Invalid baseline file at ${filePath}: not a regular file`)
  }
  if (st.size > MAX_BASELINE_BYTES) {
    throw new Error(`Invalid baseline file at ${filePath}: exceeds ${MAX_BASELINE_BYTES} byte limit`)
  }

  let raw: string
  try {
    raw = await readFile(filePath, 'utf-8')
  } catch (err) {
    throw new Error(`Invalid baseline file at ${filePath}: ${err instanceof Error ? err.message : String(err)}`)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch (err) {
    throw new Error(`Invalid baseline file at ${filePath}: invalid JSON (${err instanceof Error ? err.message : String(err)})`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid baseline file at ${filePath}: expected a JSON object`)
  }
  const obj = parsed as Record<string, unknown>
  const rawEntries = Array.isArray(obj.entries)
    ? obj.entries
    : Array.isArray(obj.fingerprints)
      ? obj.fingerprints
      : null
  if (!rawEntries) {
    throw new Error(`Invalid baseline file at ${filePath}: missing "entries" or "fingerprints" array`)
  }
  const entries: BaselineEntry[] = []
  for (const item of rawEntries) {
    if (typeof item === 'string' && item.length > 0) {
      entries.push({ fingerprint: item })
    } else if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).fingerprint === 'string') {
      const rec = item as Record<string, unknown>
      const fp = rec.fingerprint as string
      if (!fp) continue
      entries.push({
        fingerprint: fp,
        ...(typeof rec.rule === 'string' ? { rule: rec.rule } : {}),
        ...(typeof rec.file === 'string' ? { file: rec.file } : {})
      })
    }
  }
  const createdAt = typeof obj.createdAt === 'string' ? obj.createdAt : new Date().toISOString()
  const updatedAt = typeof obj.updatedAt === 'string' ? obj.updatedAt : createdAt
  return {
    version: 1,
    createdAt,
    updatedAt,
    count: entries.length,
    entries
  }
}

export async function writeBaselineFile(filePath: string, baseline: BaselineFile): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true })
  await writeFile(filePath, JSON.stringify(baseline, null, 2) + '\n', 'utf-8')
}

export function baselineFingerprintSet(baseline: BaselineFile): Set<string> {
  return new Set(baseline.entries.map(e => e.fingerprint))
}

function countFingerprints(fingerprints: Iterable<string>): Map<string, number> {
  const counts = new Map<string, number>()
  for (const fp of fingerprints) counts.set(fp, (counts.get(fp) ?? 0) + 1)
  return counts
}

/**
 * Partition analysed results into new findings vs baseline debt using multiset counting,
 * so baselining 1 occurrence of a legacy duplicate fingerprint never hides newly added duplicates.
 * When `partialScan` is true (e.g. `--changed-since`), resolved fingerprints are not computed
 * because untouched files were not included in the scan.
 */
export function partitionWithBaseline(
  results: AnalysisResult[],
  baseline: BaselineFile,
  opts: { partialScan?: boolean; inScope?: (entry: BaselineEntry) => boolean } = {}
): BaselinePartition {
  const remainingBase = countFingerprints(baseline.entries.map(e => e.fingerprint))
  const currentCounts = new Map<string, number>()
  let existingCount = 0

  const newResults: AnalysisResult[] = results.map(r => {
    const kept: Issue[] = []
    for (const issue of r.issues) {
      const fp = issue.fingerprint
      if (fp) {
        currentCounts.set(fp, (currentCounts.get(fp) ?? 0) + 1)
        const avail = remainingBase.get(fp) ?? 0
        if (avail > 0) {
          remainingBase.set(fp, avail - 1)
          existingCount++
          continue
        }
      }
      kept.push(issue)
    }
    return { ...r, issues: kept }
  })

  const resolvedFingerprints: string[] = []
  if (!opts.partialScan) {
    const inScope = opts.inScope ?? (() => true)
    for (const entry of baseline.entries) {
      if (!inScope(entry)) continue
      const avail = currentCounts.get(entry.fingerprint) ?? 0
      if (avail > 0) {
        currentCounts.set(entry.fingerprint, avail - 1)
      } else {
        resolvedFingerprints.push(entry.fingerprint)
      }
    }
  }

  return {
    newResults,
    existingCount,
    resolvedFingerprints,
    baselineTotal: baseline.entries.length
  }
}

export function pruneBaseline(
  baseline: BaselineFile,
  currentResults: AnalysisResult[],
  now = new Date().toISOString(),
  opts: { inScope?: (entry: BaselineEntry) => boolean } = {}
): { updated: BaselineFile; prunedCount: number } {
  const currentCounts = new Map<string, number>()
  for (const r of currentResults) {
    for (const issue of r.issues) {
      if (issue.fingerprint) {
        currentCounts.set(issue.fingerprint, (currentCounts.get(issue.fingerprint) ?? 0) + 1)
      }
    }
  }
  const inScope = opts.inScope ?? (() => true)
  const kept: BaselineEntry[] = []
  for (const entry of baseline.entries) {
    if (!inScope(entry)) {
      kept.push(entry)
      continue
    }
    const avail = currentCounts.get(entry.fingerprint) ?? 0
    if (avail > 0) {
      currentCounts.set(entry.fingerprint, avail - 1)
      kept.push(entry)
    }
  }
  const prunedCount = baseline.entries.length - kept.length
  return {
    updated: {
      version: 1,
      createdAt: baseline.createdAt,
      updatedAt: now,
      count: kept.length,
      entries: kept
    },
    prunedCount
  }
}
