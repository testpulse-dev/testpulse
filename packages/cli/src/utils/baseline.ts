import { mkdir, readFile, writeFile } from 'fs/promises'
import path from 'path'
import type { AnalysisResult, Issue } from '../types.js'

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
  const seen = new Map<string, BaselineEntry>()
  for (const r of results) {
    const rel = path.relative(rootDir, r.file).replace(/\\/g, '/')
    for (const issue of r.issues) {
      if (!issue.fingerprint || seen.has(issue.fingerprint)) continue
      seen.set(issue.fingerprint, {
        fingerprint: issue.fingerprint,
        rule: issue.rule,
        file: rel
      })
    }
  }
  const entries = [...seen.values()].sort((a, b) =>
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
  try {
    const raw = await readFile(filePath, 'utf-8')
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const obj = parsed as Record<string, unknown>
    const rawEntries = Array.isArray(obj.entries)
      ? obj.entries
      : Array.isArray(obj.fingerprints)
        ? obj.fingerprints
        : null
    if (!rawEntries) return null
    const entries: BaselineEntry[] = []
    const seen = new Set<string>()
    for (const item of rawEntries) {
      if (typeof item === 'string' && item.length > 0 && !seen.has(item)) {
        seen.add(item)
        entries.push({ fingerprint: item })
      } else if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).fingerprint === 'string') {
        const rec = item as Record<string, unknown>
        const fp = rec.fingerprint as string
        if (!fp || seen.has(fp)) continue
        seen.add(fp)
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
  } catch {
    return null
  }
}

export async function writeBaselineFile(filePath: string, baseline: BaselineFile): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true })
  await writeFile(filePath, JSON.stringify(baseline, null, 2) + '\n', 'utf-8')
}

export function baselineFingerprintSet(baseline: BaselineFile): Set<string> {
  return new Set(baseline.entries.map(e => e.fingerprint))
}

/**
 * Partition analysed results into new findings vs baseline debt.
 * When `partialScan` is true (e.g. `--changed-since`), resolved fingerprints are not computed
 * because untouched files were not included in the scan.
 */
export function partitionWithBaseline(
  results: AnalysisResult[],
  baseline: BaselineFile,
  opts: { partialScan?: boolean } = {}
): BaselinePartition {
  const baseSet = baselineFingerprintSet(baseline)
  const currentFingerprints = new Set<string>()
  let existingCount = 0

  const newResults: AnalysisResult[] = results.map(r => {
    const kept: Issue[] = []
    for (const issue of r.issues) {
      if (issue.fingerprint) currentFingerprints.add(issue.fingerprint)
      if (issue.fingerprint && baseSet.has(issue.fingerprint)) {
        existingCount++
      } else {
        kept.push(issue)
      }
    }
    return { ...r, issues: kept }
  })

  const resolvedFingerprints = opts.partialScan
    ? []
    : baseline.entries.filter(e => !currentFingerprints.has(e.fingerprint)).map(e => e.fingerprint)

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
  now = new Date().toISOString()
): { updated: BaselineFile; prunedCount: number } {
  const currentFingerprints = new Set<string>()
  for (const r of currentResults) {
    for (const issue of r.issues) {
      if (issue.fingerprint) currentFingerprints.add(issue.fingerprint)
    }
  }
  const kept = baseline.entries.filter(e => currentFingerprints.has(e.fingerprint))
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
