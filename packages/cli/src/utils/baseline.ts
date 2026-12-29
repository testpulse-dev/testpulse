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
  opts: { partialScan?: boolean } = {}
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
    for (const entry of baseline.entries) {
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
  now = new Date().toISOString()
): { updated: BaselineFile; prunedCount: number } {
  const currentCounts = new Map<string, number>()
  for (const r of currentResults) {
    for (const issue of r.issues) {
      if (issue.fingerprint) {
        currentCounts.set(issue.fingerprint, (currentCounts.get(issue.fingerprint) ?? 0) + 1)
      }
    }
  }
  const kept: BaselineEntry[] = []
  for (const entry of baseline.entries) {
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
