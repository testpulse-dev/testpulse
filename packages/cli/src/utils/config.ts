import { RULE_REGISTRY } from '../rule-registry.js'
import { lstat, readFile, realpath, stat } from 'fs/promises'
import path from 'path'
import type { IssueSeverity } from '../types.js'
import { compileGlob, type GlobMatcher } from './glob.js'
import { isInsideBoundary, resolveRealIfInside } from './walk.js'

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

function emptyResolvedConfig(): ResolvedConfig {
  return {
    configDir: null,
    config: null,
    ignores: null,
    ignoreSet: new Set<string>(),
    fileGlobs: [],
    baselinePath: null
  }
}

async function isSafeConfigDir(dirPath: string, realBoundary: string | null): Promise<boolean> {
  if (realBoundary === null) return true
  try {
    const st = await lstat(dirPath)
    if (st.isSymbolicLink() || !st.isDirectory()) return false
    return (await resolveRealIfInside(dirPath, realBoundary)) !== null
  } catch {
    return false
  }
}

async function isSafeConfigFile(filePath: string, realBoundary: string | null): Promise<boolean> {
  try {
    if (realBoundary !== null) {
      const st = await lstat(filePath)
      if (st.isSymbolicLink() || !st.isFile()) return false
      return (await resolveRealIfInside(filePath, realBoundary)) !== null
    }
    return (await stat(filePath)).isFile()
  } catch {
    return false
  }
}

async function findConfigDir(startDir: string, realBoundary: string | null): Promise<string | null> {
  let dir: string
  if (realBoundary !== null) {
    try {
      dir = await realpath(startDir)
    } catch {
      return null
    }
    if (!isInsideBoundary(dir, realBoundary)) return null
  } else {
    dir = path.resolve(startDir)
  }

  while (true) {
    const candidate = path.join(dir, '.testpulse')
    // only a directory that configures something counts; a bare one (say, an old cache) must not hide the project's
    if (await isSafeConfigDir(candidate, realBoundary)) {
      for (const name of ['config.json', 'ignores.json', 'baseline.json']) {
        if (await isSafeConfigFile(path.join(candidate, name), realBoundary)) return candidate
      }
    }
    if (realBoundary !== null && dir === realBoundary) return null
    const parent = path.dirname(dir)
    if (parent === dir) return null
    if (realBoundary !== null && !isInsideBoundary(parent, realBoundary)) return null
    dir = parent
  }
}

export async function loadConfig(projectRoot: string, opts?: { stopAt?: string }): Promise<ResolvedConfig> {
  let realBoundary: string | null = null
  if (opts?.stopAt !== undefined) {
    try {
      realBoundary = await realpath(opts.stopAt)
    } catch {
      return emptyResolvedConfig()
    }
  }

  const configDir = await findConfigDir(projectRoot, realBoundary)
  if (!configDir) return emptyResolvedConfig()

  const configPath = path.join(configDir, 'config.json')
  const ignoresPath = path.join(configDir, 'ignores.json')
  const baselineCandidate = path.join(configDir, 'baseline.json')

  const config = (await isSafeConfigFile(configPath, realBoundary))
    ? await readJson<TestpulseConfig>(configPath)
    : null
  const ignores = (await isSafeConfigFile(ignoresPath, realBoundary))
    ? await readJson<IgnoreFile>(ignoresPath)
    : null

  const ignoreSet = new Set<string>()
  if (ignores?.ignores) {
    for (const entry of ignores.ignores) ignoreSet.add(entry.fingerprint)
  }

  const fileGlobs = (config?.ignoreFiles ?? []).map(compileGlob)
  const baselinePath = (await isSafeConfigFile(baselineCandidate, realBoundary)) ? baselineCandidate : null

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
