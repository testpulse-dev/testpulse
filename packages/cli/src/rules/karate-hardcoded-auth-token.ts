import type { Issue } from '../types.js'
import type { KarateScenario } from '../parsers/karate.js'
import { isBasicAuthCredential, isPlaceholderCredential } from './security-hygiene.js'

const BEARER_JWT = /Bearer\s+(eyJ[A-Za-z0-9._-]{20,})/
const API_KEY_HEADER = /\b(x-api-key|apikey|api[-_]?key)\s*[:=]\s*['"]([A-Za-z0-9._-]{20,})['"]/i
const BASIC_AUTH = /\bBasic\s+([A-Za-z0-9+/]{12,}={0,2})(?![A-Za-z0-9+/=])/g

export function karateHardcodedAuthToken(scenario: KarateScenario): Issue[] {
  const issues: Issue[] = []
  for (const step of scenario.steps) {
    let kind: string | null = null
    const bearer = BEARER_JWT.exec(step.text)
    if (bearer && !isPlaceholderCredential(bearer[1])) {
      kind = 'Bearer token'
    } else {
      const apiKey = API_KEY_HEADER.exec(step.text)
      if (apiKey && !isPlaceholderCredential(apiKey[2])) {
        kind = 'API key'
      } else {
        for (const basic of step.text.matchAll(BASIC_AUTH)) {
          if (isBasicAuthCredential(basic[1])) {
            kind = 'Basic auth credential'
            break
          }
        }
      }
    }
    if (!kind) continue
    // name the kind of credential, never quote it: messages travel to CI logs, PR comments and servers
    issues.push({
      rule: 'karate-hardcoded-auth-token',
      severity: 'critical',
      message: `Hardcoded ${kind} in step — move to karate-config.js / env var`,
      line: step.line
    })
  }
  return issues
}
