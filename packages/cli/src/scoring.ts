/**
 * Score formula, version 2.
 *
 * Version 1 subtracted 10 per critical and 3 per other finding from 100 with no regard to suite size, so any suite with more than about
 * 34 findings scored 0. Version 2 measures density: weighted findings per test.
 *
 *   weight   = 10 * critical + 3 * warning + min(info, 0.3 * denominator)
 *   density  = weight / max(tests, MIN_TESTS)
 *   score    = round(100 * max(0, 1 - density / 3))        (an average of 3 weighted points per test is 0;
 *                                                           stylistic info findings cap at a 10-point penalty so
 *                                                           Grade A never sits next to score 0)
 *   grade    = by (critical + warning) per 100 tests: A <= 5, B <= 15, C <= 40, D <= 100, F above;
 *              any critical finding caps the grade at B, so an "A" never sits next to "fix before merging"
 *
 * MIN_TESTS keeps tiny suites from being judged on a handful of tests: with fewer than 10 tests, 10 is used.
 * The constants are a judgement, not a calibration against any outcome; see docs/CONFIG.md.
 */
export const SCORE_VERSION = 2
export const MIN_TESTS = 10
const DENSITY_ZERO = 3
const MAX_INFO_DENSITY = 0.3

export type Grade = 'A' | 'B' | 'C' | 'D' | 'F'

export interface ScoreInput {
  tests: number
  files: number
  cleanFiles: number
  critical: number
  warning: number
  info: number
  parseErrors?: number
}

export interface ScoreResult {
  score: number
  grade: Grade
  tests: number
  /** Findings (critical + warning) per 100 tests, on max(tests, MIN_TESTS). */
  findingsPer100Tests: number
  /** Share of analysed files with no finding at all, 0-100 (0 when no files were analysed). */
  cleanFilesPercent: number
  version: number
}

export function computeScore(i: ScoreInput): ScoreResult {
  // When every scanned file failed to parse (or yielded zero clean files, tests, and findings), score 0/F.
  if (
    i.files > 0 &&
    ((i.parseErrors !== undefined && i.parseErrors >= i.files) ||
      (i.cleanFiles === 0 && i.tests === 0 && i.critical === 0 && i.warning === 0 && i.info === 0))
  ) {
    return {
      score: 0,
      grade: 'F',
      tests: 0,
      findingsPer100Tests: 0,
      cleanFilesPercent: 0,
      version: SCORE_VERSION
    }
  }
  const denominator = Math.max(i.tests, MIN_TESTS)
  const effectiveInfo = Math.min(i.info, denominator * MAX_INFO_DENSITY)
  const weight = 10 * i.critical + 3 * i.warning + effectiveInfo
  const score = Math.round(100 * Math.max(0, 1 - weight / denominator / DENSITY_ZERO))
  const findingsPer100Tests = Math.round((100 * (i.critical + i.warning)) / denominator)
  let grade: Grade = findingsPer100Tests <= 5 ? 'A' : findingsPer100Tests <= 15 ? 'B' : findingsPer100Tests <= 40 ? 'C' : findingsPer100Tests <= 100 ? 'D' : 'F'
  if (i.critical > 0 && grade === 'A') grade = 'B'
  return {
    score,
    grade,
    tests: i.tests,
    findingsPer100Tests,
    cleanFilesPercent: i.files === 0 ? 0 : Math.round((100 * i.cleanFiles) / i.files),
    version: SCORE_VERSION
  }
}
