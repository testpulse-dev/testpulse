import { RULE_REGISTRY } from '../rule-registry.js'
import type { Stats } from 'fs'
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
  configWarnings: string[]
}

const MAX_CONFIG_BYTES = 2 * 1024 * 1024
const VALID_SEVERITIES = new Set<IssueSeverity>(['critical', 'warning', 'info'])
const KNOWN_CONFIG_KEYS = new Set([
  'rules',
  'ignoreFiles',
  'productionDomains',
  'requireIgnoreReason',
  'scanUnitTests',
  '$schema'
])

async function readJson<T>(filePath: string): Promise<T> {
  let st: Stats
  try {
    st = await stat(filePath)
  } catch (err) {
    throw new Error(`Failed to read ${filePath}: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (!st.isFile() || st.size > MAX_CONFIG_BYTES) {
    throw new Error(`Failed to read ${filePath}: exceeds ${MAX_CONFIG_BYTES} byte limit or is not a regular file`)
  }
  let raw: string
  try {
    raw = await readFile(filePath, 'utf-8')
  } catch (err) {
    throw new Error(`Failed to read ${filePath}: ${err instanceof Error ? err.message : String(err)}`)
  }
  try {
    return JSON.parse(raw) as T
  } catch (err) {
    throw new Error(`Invalid JSON in ${filePath}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

function validateConfig(raw: unknown, filePath: string): { config: TestpulseConfig; warnings: string[] } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Invalid config in ${filePath}: expected a JSON object`)
  }
  const obj = raw as Record<string, unknown>
  const warnings: string[] = []

  for (const key of Object.keys(obj)) {
    if (!KNOWN_CONFIG_KEYS.has(key)) {
      warnings.push(`Unknown config key "${key}" in ${filePath}`)
    }
  }

  if (obj.ignoreFiles !== undefined) {
    if (!Array.isArray(obj.ignoreFiles) || !obj.ignoreFiles.every(x => typeof x === 'string')) {
      throw new Error(`Invalid config in ${filePath}: "ignoreFiles" must be an array of strings`)
    }
  }
  if (obj.productionDomains !== undefined) {
    if (!Array.isArray(obj.productionDomains) || !obj.productionDomains.every(x => typeof x === 'string')) {
      throw new Error(`Invalid config in ${filePath}: "productionDomains" must be an array of strings`)
    }
  }
  if (obj.requireIgnoreReason !== undefined && typeof obj.requireIgnoreReason !== 'boolean') {
    throw new Error(`Invalid config in ${filePath}: "requireIgnoreReason" must be a boolean`)
  }
  if (obj.scanUnitTests !== undefined && typeof obj.scanUnitTests !== 'boolean') {
    throw new Error(`Invalid config in ${filePath}: "scanUnitTests" must be a boolean`)
  }
  if (obj.rules !== undefined) {
    if (!obj.rules || typeof obj.rules !== 'object' || Array.isArray(obj.rules)) {
      throw new Error(`Invalid config in ${filePath}: "rules" must be a JSON object`)
    }
    for (const [ruleId, ruleVal] of Object.entries(obj.rules as Record<string, unknown>)) {
      if (!Object.hasOwn(RULE_REGISTRY, ruleId)) {
        warnings.push(`Unknown rule "${ruleId}" in ${filePath}`)
      }
      if (ruleVal === 'off') continue
      if (!ruleVal || typeof ruleVal !== 'object' || Array.isArray(ruleVal)) {
        throw new Error(`Invalid config in ${filePath}: rules["${ruleId}"] must be "off" or an object`)
      }
      const rc = ruleVal as Record<string, unknown>
      if (rc.off !== undefined && typeof rc.off !== 'boolean') {
        throw new Error(`Invalid config in ${filePath}: rules["${ruleId}"].off must be a boolean`)
      }
      if (rc.severity !== undefined && (typeof rc.severity !== 'string' || !VALID_SEVERITIES.has(rc.severity as IssueSeverity))) {
        throw new Error(`Invalid config in ${filePath}: rules["${ruleId}"].severity must be "critical", "warning", or "info" (got ${JSON.stringify(rc.severity)})`)
      }
    }
  }

  return { config: raw as TestpulseConfig, warnings }
}

function validateIgnores(raw: unknown, filePath: string): IgnoreFile {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Invalid ignores file in ${filePath}: expected a JSON object`)
  }
  const obj = raw as Record<string, unknown>
  if (!Array.isArray(obj.ignores)) {
    throw new Error(`Invalid ignores file in ${filePath}: "ignores" must be an array`)
  }
  for (let i = 0; i < obj.ignores.length; i++) {
    const entry = obj.ignores[i]
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof (entry as Record<string, unknown>).fingerprint !== 'string' || !(entry as Record<string, unknown>).fingerprint) {
      throw new Error(`Invalid ignores file in ${filePath}: ignores[${i}] must be an object with a non-empty "fingerprint" string`)
    }
  }
  return raw as IgnoreFile
}

function emptyResolvedConfig(): ResolvedConfig {
  return {
    configDir: null,
    config: null,
    ignores: null,
    ignoreSet: new Set<string>(),
    fileGlobs: [],
    baselinePath: null,
    configWarnings: []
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

  let config: TestpulseConfig | null = null
  const configWarnings: string[] = []
  if (await isSafeConfigFile(configPath, realBoundary)) {
    const parsed = validateConfig(await readJson<unknown>(configPath), configPath)
    config = parsed.config
    configWarnings.push(...parsed.warnings)
  }

  const ignores = (await isSafeConfigFile(ignoresPath, realBoundary))
    ? validateIgnores(await readJson<unknown>(ignoresPath), ignoresPath)
    : null

  const ignoreSet = new Set<string>()
  if (ignores?.ignores) {
    for (const entry of ignores.ignores) ignoreSet.add(entry.fingerprint)
  }

  const fileGlobs = (config?.ignoreFiles ?? []).map(compileGlob)
  const baselinePath = (await isSafeConfigFile(baselineCandidate, realBoundary)) ? baselineCandidate : null

  return { configDir, config, ignores, ignoreSet, fileGlobs, baselinePath, configWarnings }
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
