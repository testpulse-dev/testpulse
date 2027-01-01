/**
 * All `testpulse/*` subpath imports live strictly in this boundary module.
 * The CLI must be built before the API typechecks or runs (`pnpm --filter testpulse run build`).
 */
import { redactSecrets } from 'testpulse/utils/redact'

export { redactSecrets }

export interface CliEngine {
  analyzeDirectory: (dir: string, opts?: { skipIgnores?: boolean; rootBoundary?: string; maxFiles?: number }) => Promise<{
    results: Array<{ file: string; tests?: number; parseError?: string; issues: Array<{ line: number; rule: string; severity: string; message: string; fingerprint?: string; scenarioName?: string }> }>
    endpoints?: Array<{ verb: string; path: string; file?: string; line?: number; scenarioName?: string }>
  }>
  scanCodebase: (dir: string) => Promise<Array<{ relativePath: string; layer: string; content: string }>>
  redactSecrets: (text: string) => string
  computeScore: (input: { tests: number; files: number; cleanFiles: number; critical: number; warning: number; info: number; parseErrors?: number }) => { score: number }
  loadJunitResults: (root: string, glob: string) => Promise<{
    files: string[]
    results: Array<{ suite: string; name: string; classname: string | null; status: string; durationMs: number | null; failureMessage: string | null; failureDetail: string | null }>
  }>
  findJunitFiles: (root: string, glob: string) => Promise<string[]>
  parseJunitFile: (filePath: string) => Promise<Array<{ suite: string; name: string; classname: string | null; status: string; durationMs: number | null; failureMessage: string | null; failureDetail: string | null }>>
}

export async function loadCli(): Promise<CliEngine> {
  try {
    const [a, c, j, s] = await Promise.all([
      import('testpulse/analyzer'),
      import('testpulse/codebase'),
      import('testpulse/junit'),
      import('testpulse/scoring')
    ])
    return {
      analyzeDirectory: a.analyzeDirectory,
      scanCodebase: c.scanCodebase,
      loadJunitResults: j.loadJunitResults,
      findJunitFiles: j.findJunitFiles,
      parseJunitFile: j.parseJunitFile,
      redactSecrets,
      computeScore: s.computeScore
    }
  } catch (err) {
    throw new Error(`CLI engine is not available (build it with "pnpm --filter testpulse run build"): ${err instanceof Error ? err.message : err}`)
  }
}
