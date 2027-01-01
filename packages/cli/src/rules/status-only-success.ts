import type { Issue } from '../types.js'
import type { PlaywrightTestCase } from '../parsers/playwright-model.js'
import type { TsProjectIndex } from '../parsers/ts-project.js'

const HEALTH_NAME = /\b(health|ping|liveness|readiness|alive|status page)\b/i
const ACCEPTANCE_NAME = /\b(accepts?|accepted|allows?|allowed|boundary|boundaries|at (min|max)|minimum|maximum)\b/i
const STATUSY = /status|\bok\b/i
const HELPER_ASSERTION_NAME = /^(expect|assert|verify|ensure)[A-Z_]|^to(Be|Have|Contain|Equal|Match)([A-Z_]|$)/

function resolveHelperClass(
  receiver: string | null,
  fileReceiverTypes?: Map<string, string>,
  localReceiverTypes?: Map<string, string>
): string | null {
  if (!receiver) return null
  return localReceiverTypes?.get(receiver) ?? fileReceiverTypes?.get(receiver) ?? (/^[A-Z]/.test(receiver) ? receiver : null)
}

/**
 * The dominant weakness of otherwise reasonable AI-written API tests: the call is made and a 2xx status is
 * asserted, but nothing about the returned or changed data is verified.
 */
export function statusOnlySuccess(
  tc: PlaywrightTestCase,
  makesApiCall: boolean,
  tsIndex?: TsProjectIndex,
  fileReceiverTypes?: Map<string, string>
): Issue[] {
  if (!makesApiCall) return [] // rule is about API tests; `toBeOK` on UI helpers is something else
  if (tc.asserts.length === 0) return []
  if (!tc.hasSuccessStatusAssertion) return []
  if (HEALTH_NAME.test(tc.name)) return []
  if (tc.hasErrorStatusAssertion) return [] // the test also pins an error outcome: not a bare happy-path status check
  if (ACCEPTANCE_NAME.test(tc.name)) return [] // "accepts X": the status IS the behaviour
  if (!tc.asserts.every(a => a.isStatusSubject === true || (a.isStatusSubject !== false && (STATUSY.test(a.subjectExpr) || a.matcher === 'toBeOK')))) return []

  const helpers = tc.helperCalls ?? []
  if (tc.hasHelperAssertion) {
    if (!tsIndex || helpers.length === 0) return []
    const assertionHelpers = helpers.filter(h => HELPER_ASSERTION_NAME.test(h.method))
    const toCheck = assertionHelpers.length > 0 ? assertionHelpers : helpers
    const anyAssertsBodyOrUnknown = toCheck.some(h => {
      const cls = resolveHelperClass(h.receiver, fileReceiverTypes, tc.receiverTypes)
      const verdict = tsIndex.assertsBody(cls, h.method)
      return verdict === 'yes' || verdict === 'unknown'
    })
    if (anyAssertsBodyOrUnknown) return []

    const anyOtherBodyAssert = helpers.some(h => {
      const cls = resolveHelperClass(h.receiver, fileReceiverTypes, tc.receiverTypes)
      return tsIndex.assertsBody(cls, h.method) === 'yes'
    })
    if (anyOtherBodyAssert) return []
  } else if (tsIndex && helpers.length > 0) {
    const anyBodyAssert = helpers.some(h => {
      const cls = resolveHelperClass(h.receiver, fileReceiverTypes, tc.receiverTypes)
      return tsIndex.assertsBody(cls, h.method) === 'yes'
    })
    if (anyBodyAssert) return []
  }

  return [{
    rule: 'status-only-success',
    severity: 'warning',
    message: `Test "${tc.name}" asserts only a 2xx status — the returned/changed data is never verified`,
    line: tc.line,
    category: 'ai-slop',
    suggestion: 'Also assert the response body or follow up with a read (e.g. GET after create/update/delete) so a wrong payload or no-op would fail'
  }]
}
