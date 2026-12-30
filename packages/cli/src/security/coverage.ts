import type { EndpointCoverage } from '../types.js'
import type { OpenApiTarget } from '../openapi.js'
import { redactSecrets } from '../utils/redact.js'
import type { TestKind } from './classify.js'

export type GapSeverity = 'critical' | 'warning' | 'info'

export interface SecurityGap {
  check: 'missing-unauthenticated-test' | 'missing-forbidden-test' | 'missing-object-level-authz-test' | 'missing-input-validation-test' | 'undocumented-endpoint-tested'
  severity: GapSeverity
  verb: string
  path: string
  detail: string
  /** 1-based line in the OpenAPI spec (for spec-derived gaps). */
  line?: number
  /** Original OpenAPI path template, e.g. `/orders/{orderId}`. */
  rawPath?: string
  /** Test file & line for `undocumented-endpoint-tested`. */
  testFile?: string
  testLine?: number
}

export interface MatrixRow {
  verb: string
  path: string
  secured: boolean
  covered: Record<TestKind, boolean>
  applicable: Record<Exclude<TestKind, 'happy'>, boolean>
  testedAt: Array<{ file: string; line: number; scenarioName: string }>
}

export interface SecurityCoverageReport {
  rows: MatrixRow[]
  gaps: SecurityGap[]
  applicableChecks: number
  satisfiedChecks: number
  coveragePct: number
}

const WRITE_VERBS = new Set(['POST', 'PUT', 'PATCH'])
const MUTATING_VERBS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
const SEVERITY_RANK: Record<GapSeverity, number> = { critical: 0, warning: 1, info: 2 }

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const OBJECT_ID_RE = /^[a-f0-9]{24}$/i
const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/i
const PREFIXED_DIGIT_ID_RE = /^[a-z]{2,8}_\d{3,}$/
const PREFIXED_MIXED_ID_RE = /^[a-z]{2,6}_(?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{10,}$/

/** Normalise a path from a test so it can be compared against a spec path. */
export function normaliseTestPath(p: string): string {
  let out = p.replace(/^https?:\/\/[^/]+/i, '').replace(/\?.*$/, '')
  out = out
    .split('/')
    .map(seg => {
      if (!seg) return seg
      if (/^\{.*\}$/.test(seg) || seg.startsWith(':') || /^#\(.*\)$/.test(seg)) return ':id'
      if (/^\d+$/.test(seg) || UUID_RE.test(seg) || OBJECT_ID_RE.test(seg) || ULID_RE.test(seg) || PREFIXED_DIGIT_ID_RE.test(seg) || PREFIXED_MIXED_ID_RE.test(seg)) return ':id'
      return seg
    })
    .join('/')
  out = out.replace(/\/+/g, '/').replace(/(.)\/$/, '$1')
  return out.startsWith('/') ? out : '/' + out
}

const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

interface CompiledTarget {
  target: OpenApiTarget
  cleanSpec: string
  prefixRe: RegExp
}

function compileTarget(target: OpenApiTarget): CompiledTarget {
  const cleanSpec = target.path.replace(/\/+/g, '/').replace(/(.)\/$/, '$1')
  const prefixes = [target.basePath ? esc(target.basePath) : '', '/api', '/api/v\\d+', '/v\\d+'].filter(Boolean)
  const prefixRe = cleanSpec === '/'
    ? new RegExp(`^(?:${prefixes.join('|')})/?$`)
    : new RegExp(`^(?:${prefixes.join('|')})${esc(cleanSpec)}$`)
  return { target, cleanSpec, prefixRe }
}

export function computeSecurityCoverage(targets: OpenApiTarget[], endpoints: EndpointCoverage[]): SecurityCoverageReport {
  const normalisedCalls = endpoints.map(e => ({ ...e, norm: normaliseTestPath(e.path) }))
  const rows: MatrixRow[] = []
  const gaps: SecurityGap[] = []
  const matchedCalls = new Set<EndpointCoverage>()
  let applicableChecks = 0
  let satisfiedChecks = 0

  const targetsByVerb = new Map<string, CompiledTarget[]>()
  for (const t of targets) {
    const compiled = compileTarget(t)
    const bucket = targetsByVerb.get(t.verb)
    if (bucket) bucket.push(compiled)
    else targetsByVerb.set(t.verb, [compiled])
  }

  // Each call is credited to exactly one operation: the most specific (longest) spec path it matches.
  const assigned = new Map<OpenApiTarget, typeof normalisedCalls>()
  for (const c of normalisedCalls) {
    const candidates = targetsByVerb.get(c.verb.toUpperCase())
    if (!candidates) continue
    let best: OpenApiTarget | null = null
    for (const cand of candidates) {
      if (c.norm !== cand.cleanSpec && !cand.prefixRe.test(c.norm)) continue
      if (!best || cand.target.path.length > best.path.length) best = cand.target
    }
    if (best) {
      const list = assigned.get(best)
      if (list) list.push(c)
      else assigned.set(best, [c])
      matchedCalls.add(c)
    }
  }

  for (const t of targets) {
    const calls = assigned.get(t) ?? []

    const covered: Record<TestKind, boolean> = { happy: false, unauth: false, forbidden: false, 'cross-user': false, 'invalid-input': false }
    for (const c of calls) for (const k of c.kinds ?? ['happy']) covered[k] = true
    if (calls.length > 0) covered.happy = covered.happy || calls.some(c => (c.kinds ?? []).includes('happy'))

    const secured = Boolean(t.secured)
    const isWrite = WRITE_VERBS.has(t.verb)
    const isMutating = MUTATING_VERBS.has(t.verb)
    const applicable = {
      unauth: secured,
      forbidden: secured && (t.responseCodes ?? []).includes('403'),
      'cross-user': secured && Boolean(t.hasObjectId),
      // Writes: any constrained input. Reads/deletes: only query parameters (a malformed path id is not worth a dedicated test per endpoint).
      'invalid-input': isWrite
        ? (t.constrainedInputs?.length ?? 0) > 0
        : (t.constrainedInputs ?? []).some(i => i.startsWith('query:')),
    }

    const safePath = redactSecrets(t.path)
    const label = `${t.verb} ${safePath}`
    const check = (kind: keyof typeof applicable, gap: Omit<SecurityGap, 'verb' | 'path' | 'line' | 'rawPath'>) => {
      if (!applicable[kind]) return
      applicableChecks++
      if (covered[kind]) satisfiedChecks++
      else gaps.push({ ...gap, verb: t.verb, path: safePath, ...(t.line ? { line: t.line } : {}), ...(t.rawPath ? { rawPath: redactSecrets(t.rawPath) } : {}) })
    }

    check('unauth', {
      check: 'missing-unauthenticated-test',
      severity: isMutating ? 'critical' : 'warning',
      detail: `${label} requires auth but no test calls it without a valid token and asserts 401`
    })
    check('forbidden', {
      check: 'missing-forbidden-test',
      severity: 'warning',
      detail: `${label} documents 403 but no test uses an under-privileged token and asserts 403`
    })
    check('cross-user', {
      check: 'missing-object-level-authz-test',
      severity: isMutating ? 'critical' : 'warning',
      detail: `${label} takes an object ID but no test accesses another user's resource and asserts 403/404 (BOLA/IDOR)`
    })
    check('invalid-input', {
      check: 'missing-input-validation-test',
      severity: 'warning',
      detail: `${label} declares input constraints (${(t.constrainedInputs ?? []).slice(0, 3).map(redactSecrets).join(', ')}) but no test sends invalid data and asserts 400/422`
    })

    rows.push({
      verb: t.verb,
      path: safePath,
      secured,
      covered,
      applicable,
      testedAt: calls.map(c => ({ file: c.file, line: c.line, scenarioName: redactSecrets(c.scenarioName) }))
    })
  }

  const seenUndocumented = new Set<string>()
  for (const c of normalisedCalls) {
    if (matchedCalls.has(c)) continue
    const key = `${c.verb} ${c.norm}`
    if (seenUndocumented.has(key)) continue
    seenUndocumented.add(key)
    const safeNorm = redactSecrets(c.norm)
    gaps.push({
      check: 'undocumented-endpoint-tested',
      severity: 'info',
      verb: c.verb,
      path: safeNorm,
      detail: `${c.verb} ${safeNorm} is exercised by tests but absent from the OpenAPI spec — stale spec or hidden API`,
      ...(c.file ? { testFile: c.file } : {}),
      ...(c.line ? { testLine: c.line } : {})
    })
  }

  gaps.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || a.path.localeCompare(b.path))
  const coveragePct = applicableChecks === 0 ? 100 : Math.round((satisfiedChecks / applicableChecks) * 100)
  return { rows, gaps, applicableChecks, satisfiedChecks, coveragePct }
}

export function printMatrix(report: SecurityCoverageReport): void {
  const mark = (applicable: boolean, ok: boolean) => (!applicable ? ' · ' : ok ? ' ✓ ' : ' ✗ ')
  const width = Math.min(48, Math.max(12, ...report.rows.map(r => `${r.verb} ${r.path}`.length)))
  console.log(`${'ENDPOINT'.padEnd(width)}  AUTH  401  403  BOLA  INPUT`)
  for (const r of report.rows) {
    const label = `${r.verb} ${r.path}`.slice(0, width).padEnd(width)
    console.log(
      `${label}  ${r.secured ? ' 🔒 ' : ' —  '} ${mark(r.applicable.unauth, r.covered.unauth)}${mark(r.applicable.forbidden, r.covered.forbidden)} ${mark(r.applicable['cross-user'], r.covered['cross-user'])}  ${mark(r.applicable['invalid-input'], r.covered['invalid-input'])}`
    )
  }
  console.log('\n  ✓ tested   ✗ missing   · not applicable per spec')
}
