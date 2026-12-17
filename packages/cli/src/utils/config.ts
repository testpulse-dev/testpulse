import { RULE_REGISTRY } from '../rule-registry.js'
import { readFile, stat } from 'fs/promises'
import path from 'path'
import type { IssueSeverity } from '../types.js'
import { compileGlob, type GlobMatcher } from './glob.js'

export interface RuleConfig {
  off?: boolean
  severity?: IssueSeverity
}

export interface TestpulseConfig {
  rules?: Record<string, 'off' | RuleConfig>
  ignoreFiles?: string[]
  productionDomains?: string[]
  /** When true, inline `testpulse-disable-next-line` directives must include `-- <reason>` to take effect. */
  requireIgnoreReason?: boolean
  /** When true, plain Vitest/Jest unit tests without an HTTP layer are also analysed (default: false). */
  scanUnitTests?: boolean
}

export interface IgnoreEntry {
  fingerprint: string
  rule?: string
  reason?: string
  file?: string
}

export interface IgnoreFile {
  version: number
  ignores: IgnoreEntry[]
}

export interface ResolvedConfig {
  configDir: string | null
  config: TestpulseConfig | null
  ignores: IgnoreFile | null
  ignoreSet: Set<string>
  fileGlobs: GlobMatcher[]
  baselinePath: string | null
}

async function readJson<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await readFile(filePath, 'utf-8')
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

async function findConfigDir(startDir: string): Promise<string | null> {
  let dir = startDir
  while (true) {
    const candidate = path.join(dir, '.testpulse')
    // only a directory that configures something counts; a bare one (say, an old cache) must not hide the project's
    for (const name of ['config.json', 'ignores.json', 'baseline.json']) {
      try {
        if ((await stat(path.join(candidate, name))).isFile()) return candidate
      } catch { /* continue looking */ }
    }
    const parent = path.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

export async function loadConfig(projectRoot: string): Promise<ResolvedConfig> {
  const configDir = await findConfigDir(projectRoot)
  const config = configDir ? await readJson<TestpulseConfig>(path.join(configDir, 'config.json')) : null
  const ignores = configDir ? await readJson<IgnoreFile>(path.join(configDir, 'ignores.json')) : null

  const ignoreSet = new Set<string>()
  if (ignores?.ignores) {
    for (const entry of ignores.ignores) ignoreSet.add(entry.fingerprint)
  }

  const fileGlobs = (config?.ignoreFiles ?? []).map(compileGlob)
  let baselinePath: string | null = null
  if (configDir) {
    const candidate = path.join(configDir, 'baseline.json')
    try {
      if ((await stat(candidate)).isFile()) baselinePath = candidate
    } catch { /* no baseline file */ }
  }

  return { configDir, config, ignores, ignoreSet, fileGlobs, baselinePath }
}

export function isFileIgnored(relPath: string, globs: GlobMatcher[]): boolean {
  const normalised = relPath.replace(/\\/g, '/')
  return globs.some(match => match(normalised))
}

export function shouldSkipRule(ruleName: string, config: TestpulseConfig | null): boolean {
  const entry = config?.rules?.[ruleName]
  if (entry === undefined && RULE_REGISTRY[ruleName]?.defaultOff) return true // opt-in rule, not enabled
  if (entry === 'off') return true
  if (entry && typeof entry === 'object' && entry.off) return true
  return false
}

export function applySeverityOverride(ruleName: string, current: IssueSeverity, config: TestpulseConfig | null): IssueSeverity {
  if (!config?.rules) return current
  const entry = config.rules[ruleName]
  if (!entry || typeof entry !== 'object') return current
  return entry.severity ?? current
}
