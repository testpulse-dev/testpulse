import { parse } from '@typescript-eslint/typescript-estree'
import type { TSESTree } from '@typescript-eslint/typescript-estree'
import { parseFeature, isIgnored, type KarateFeature } from './parsers/karate.js'
import { parseJava, type JavaFile } from './parsers/java-model.js'
import { countPlaywrightTests } from './parsers/playwright-model.js'
import { countCypressTests } from './parsers/cypress.js'
import { isJsxFile } from './parsers/jsx.js'

const JAVA_TESTS = new Set(['Test', 'ParameterizedTest', 'RepeatedTest', 'TestFactory'])
const JAVA_SKIPPED = /@(?:Disabled|Ignore)\b|enabled\s*=\s*false/

export interface CountTestsCache {
  playwrightAst?: TSESTree.Program
  karateFeature?: KarateFeature
  javaFile?: JavaFile
  filePath?: string
}

/** Number of test cases in a file; used as the denominator of the density score. Cucumber step definitions are not tests. */
export function countTests(framework: string | null, source: string, cache?: CountTestsCache): number {
  try {
    if (framework === 'playwright' || framework === 'cucumber-ts' || framework === 'vitest-api' || framework === 'vitest-unit') {
      const ast = cache?.playwrightAst ?? parse(source, { loc: false, range: false, jsx: cache?.filePath ? isJsxFile(cache.filePath) : false })
      return countPlaywrightTests(ast)
    }
    if (framework === 'cypress') {
      const ast = cache?.playwrightAst ?? parse(source, { loc: false, range: false, jsx: cache?.filePath ? isJsxFile(cache.filePath) : false })
      return countCypressTests(ast)
    }
    if (framework === 'karate') {
      const feature = cache?.karateFeature ?? parseFeature(source)
      return feature.scenarios.filter(s => !isIgnored(s, feature)).length
    }
    if (framework === 'selenium-java' || framework === 'rest-assured') {
      const parsed = cache?.javaFile ?? parseJava(source)
      return parsed.methods.filter(m => m.annotations.some(a => JAVA_TESTS.has(a)) && !JAVA_SKIPPED.test(m.annotationText)).length
    }
  } catch { /* an unparsable file simply contributes no tests */ }
  return 0
}
