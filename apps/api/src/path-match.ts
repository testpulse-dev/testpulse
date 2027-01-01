/**
 * Matches endpoint calls found in tests against coverage targets from a spec. Both sides are normalised, so the
 * spellings of a path parameter (`{id}`, `:userId`, `:var`, `:uuid`, `#(id)`, literal numbers, UUIDs, MongoDB
 * ObjectIds, ULIDs, or prefixed IDs like `usr_12345` / `cus_NffrFeUfNV2Hib`) are equal.
 * A call may carry a base prefix the spec leaves out: an unresolved base URL, `/api`, `/rest`, `/v1`, or one of
 * COVERAGE_BASE_PATHS. Any other extra segment means it is a different endpoint (`/admin/users` is not `/users`).
 */
const TEMPLATE_PARAMETER = /^(?:\{.*\}|:.*|#\(.*\))$/
const LITERAL_ID = /^(?:\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[a-f0-9]{24}|[0-9A-HJKMNP-TV-Z]{26})$/i
const PREFIXED_DIGIT_ID = /^[a-z]{2,8}_\d{3,}$/
const PREFIXED_MIXED_ID = /^[a-z]{2,6}_(?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{10,}$/
const BASE_SEGMENT = /^(?::id|api|rest|v\d+)$/i
const ROOT_PREFIX_SEGMENT = /^(?:api|rest|v\d+)$/i

function isParameterSegment(segment: string): boolean {
  return (
    TEMPLATE_PARAMETER.test(segment) ||
    LITERAL_ID.test(segment) ||
    PREFIXED_DIGIT_ID.test(segment) ||
    PREFIXED_MIXED_ID.test(segment)
  )
}

export function normalisePath(raw: string): string {
  const segments = raw.replace(/^https?:\/\/[^/]+/i, '').replace(/\?.*$/, '').split('/').filter(Boolean)
  return `/${segments.map(s => (isParameterSegment(s) ? ':id' : s)).join('/')}`
}

export function configuredBasePaths(raw: string | undefined = process.env.COVERAGE_BASE_PATHS): string[] {
  return (raw ?? '').split(',').map(s => s.trim()).filter(Boolean).map(normalisePath).filter(p => p !== '/')
}

interface Endpoint { verb: string; path: string }

/** More base segments than this is not a real URL; the limit keeps the work per call small for any input. */
const MAX_BASE_SEGMENTS = 8

export function indexTargets<T extends Endpoint>(targets: T[], basePaths: string[] = configuredBasePaths()) {
  const byKey = new Map<string, T[]>()
  for (const t of targets) {
    const key = `${t.verb.toUpperCase()} ${normalisePath(t.path)}`
    byKey.set(key, [...(byKey.get(key) ?? []), t])
  }

  /** The targets a call exercises: those of the most specific spec path it matches. */
  function match(call: Endpoint): T[] {
    const verb = call.verb.toUpperCase()
    const path = normalisePath(call.path)
    const candidates: string[] = [path]
    for (const b of basePaths) {
      if (path === b) candidates.push('/')
      else if (path.startsWith(`${b}/`)) candidates.push(path.slice(b.length))
    }
    for (const candidate of candidates) {
      const segments = candidate === '/' ? [] : candidate.slice(1).split('/')
      let allRootPrefixes = true
      const maxSkip = Math.min(segments.length, MAX_BASE_SEGMENTS)
      for (let skip = 0; skip <= maxSkip; skip++) {
        if (skip === segments.length && segments.length > 0 && !allRootPrefixes) break
        const found = byKey.get(`${verb} /${segments.slice(skip).join('/')}`)
        if (found) return found
        if (skip === segments.length || !BASE_SEGMENT.test(segments[skip])) break
        if (!ROOT_PREFIX_SEGMENT.test(segments[skip])) allRootPrefixes = false
      }
    }
    return []
  }

  function covered(calls: Iterable<Endpoint>): Set<T> {
    const out = new Set<T>()
    for (const call of calls) for (const t of match(call)) out.add(t)
    return out
  }

  return { match, covered }
}
