import { and, eq, gte, sql } from 'drizzle-orm'
import { db } from '../db/index.js'
import { gapSuggestions, scenarioRuns } from '../db/schema.js'
import { historyRunLimit } from '../db/history.js'
import { decryptIfNeeded, decryptStoredSecret } from '../crypto.js'
import { postWebhook, slackText } from '../webhook.js'
import { sanitizeError } from '../scan-safety.js'
import { intParam } from '../stats.js'
import { diffScenarioStatuses, findPreviousScenarios } from './scenarios.js'

export type DigestSummaryRow = {
  runs_in_window: number
  min_score: number | null
  max_score: number | null
  total_criticals: number
  latest_score: number | null
}

export type DigestFlakyRow = {
  suite: string
  classname: string | null
  name: string
  pass_rate: number
  appearances: number
}

export type DigestSlowestRow = {
  suite: string
  classname: string | null
  name: string
  avg_ms: number
  appearances: number
}

export function digestDays(raw: unknown): number {
  return intParam(raw, 7, 1, 90)
}

export function resolveDigestWebhook(
  storedUrl: string | null | undefined
): { ok: true; url: string } | { ok: false; status: 400 | 500; error: string } {
  const secret = decryptStoredSecret(storedUrl)
  if (secret.status === 'error') {
    return { ok: false, status: 500, error: 'The stored Slack webhook URL cannot be decrypted. Enter it again.' }
  }
  if (secret.status === 'absent') {
    return { ok: false, status: 400, error: 'project has no Slack webhook configured' }
  }
  return { ok: true, url: secret.value }
}

/** Bounded SQL summary replacing full 90-day run loads and Math.min(...scores) spreads. */
export function buildDigestRunSummaryQuery(projectId: string, windowStart: Date) {
  const startIso = windowStart.toISOString()
  return sql`
    SELECT
      count(*)::int AS runs_in_window,
      MIN(r.score)::int AS min_score,
      MAX(r.score)::int AS max_score,
      COALESCE(SUM(r.critical_issues), 0)::int AS total_criticals,
      (
        SELECT r2.score
        FROM runs r2
        WHERE r2.project_id = ${projectId} AND r2.created_at >= ${startIso}::timestamptz
        ORDER BY r2.created_at DESC, r2.id DESC
        LIMIT 1
      )::int AS latest_score
    FROM runs r
    WHERE r.project_id = ${projectId} AND r.created_at >= ${startIso}::timestamptz
  `
}

export function buildDigestFlakyTopQuery(
  projectId: string,
  windowStart: Date,
  maxRuns = historyRunLimit(),
  limit = 5
) {
  const startIso = windowStart.toISOString()
  return sql`
    WITH recent_window_runs AS (
      SELECT r.id
      FROM runs r
      WHERE r.project_id = ${projectId} AND r.created_at >= ${startIso}::timestamptz
      ORDER BY r.created_at DESC, r.id DESC
      LIMIT ${maxRuns}
    ),
    per_run AS (
      SELECT
        raw.run_id,
        raw.suite,
        COALESCE(raw.classname, '') AS classname_key,
        MIN(raw.classname) AS classname,
        raw.name,
        CASE
          WHEN bool_or(raw.status IN ('fail', 'error')) THEN 'fail'
          WHEN bool_or(raw.status = 'pass') THEN 'pass'
          ELSE 'skip'
        END AS status
      FROM scenario_runs raw
      INNER JOIN recent_window_runs rr ON rr.id = raw.run_id
      GROUP BY raw.run_id, raw.suite, COALESCE(raw.classname, ''), raw.name
    )
    SELECT
      sr.suite,
      MIN(sr.classname) AS classname,
      sr.name,
      ROUND((
        count(*) FILTER (WHERE sr.status = 'pass')::numeric /
        NULLIF(count(*) FILTER (WHERE sr.status IN ('pass', 'fail', 'error')), 0)
      ) * 100)::int AS pass_rate,
      count(*)::int AS appearances
    FROM per_run sr
    GROUP BY sr.suite, sr.classname_key, sr.name
    HAVING count(*) >= 3
      AND count(*) FILTER (WHERE sr.status = 'pass') > 0
      AND count(*) FILTER (WHERE sr.status IN ('fail', 'error')) > 0
    ORDER BY pass_rate ASC, appearances DESC, sr.suite ASC, sr.name ASC
    LIMIT ${limit}
  `
}

export function buildDigestSlowestTopQuery(
  projectId: string,
  windowStart: Date,
  maxRuns = historyRunLimit(),
  limit = 5
) {
  const startIso = windowStart.toISOString()
  return sql`
    WITH recent_window_runs AS (
      SELECT r.id
      FROM runs r
      WHERE r.project_id = ${projectId} AND r.created_at >= ${startIso}::timestamptz
      ORDER BY r.created_at DESC, r.id DESC
      LIMIT ${maxRuns}
    )
    SELECT
      sr.suite,
      MIN(sr.classname) AS classname,
      sr.name,
      ROUND(AVG(sr.duration_ms))::int AS avg_ms,
      count(*)::int AS appearances
    FROM scenario_runs sr
    INNER JOIN recent_window_runs rr ON rr.id = sr.run_id
    WHERE sr.duration_ms IS NOT NULL
    GROUP BY sr.suite, COALESCE(sr.classname, ''), sr.name
    ORDER BY avg_ms DESC, appearances DESC, sr.suite ASC, sr.name ASC
    LIMIT ${limit}
  `
}

export async function buildDigest(project: { id: string; slug: string; name: string }, days: number) {
  const windowStart = new Date(Date.now() - days * 24 * 60 * 60 * 1000)

  const [summaryRes, suggestionRows] = await Promise.all([
    db.execute<DigestSummaryRow>(buildDigestRunSummaryQuery(project.id, windowStart)),
    db
      .select({ count: sql<number>`count(*)::int`.as('count') })
      .from(gapSuggestions)
      .where(and(eq(gapSuggestions.projectId, project.id), gte(gapSuggestions.createdAt, windowStart)))
  ])

  const summary = summaryRes.rows[0]
  const runsInWindow = summary?.runs_in_window ?? 0
  const scoreRange = runsInWindow > 0 && summary?.min_score !== null && summary?.max_score !== null && summary?.latest_score !== null
    ? { min: summary.min_score, max: summary.max_score, latest: summary.latest_score }
    : null

  let flakyTop: Array<{ suite: string; classname: string | null; name: string; passRate: number; appearances: number }> = []
  let slowestTop: Array<{ suite: string; classname: string | null; name: string; avgMs: number; appearances: number }> = []

  if (runsInWindow > 0) {
    const [flakyRes, slowestRes] = await Promise.all([
      db.execute<DigestFlakyRow>(buildDigestFlakyTopQuery(project.id, windowStart)),
      db.execute<DigestSlowestRow>(buildDigestSlowestTopQuery(project.id, windowStart))
    ])
    flakyTop = flakyRes.rows.map(b => ({
      suite: b.suite,
      classname: b.classname,
      name: b.name,
      passRate: b.pass_rate,
      appearances: b.appearances
    }))
    slowestTop = slowestRes.rows.map(b => ({
      suite: b.suite,
      classname: b.classname,
      name: b.name,
      avgMs: b.avg_ms,
      appearances: b.appearances
    }))
  }

  return {
    project: { slug: project.slug, name: project.name },
    windowDays: days,
    windowStart: windowStart.toISOString(),
    runsInWindow,
    scoreRange,
    totalCriticals: summary?.total_criticals ?? 0,
    flakyTop,
    slowestTop,
    newSuggestionCount: suggestionRows[0]?.count ?? 0
  }
}

export function formatDigestSlackMessage(digest: Awaited<ReturnType<typeof buildDigest>>) {
  const lines: string[] = []
  lines.push(`:chart_with_upwards_trend: *${slackText(digest.project.name)}* — weekly digest (last ${digest.windowDays}d)`)
  if (!digest.scoreRange) {
    lines.push(`_No runs in the window._`)
  } else {
    lines.push(`Runs: *${digest.runsInWindow}* · score range *${digest.scoreRange.min}–${digest.scoreRange.max}* (latest ${digest.scoreRange.latest}) · criticals ${digest.totalCriticals} · new suggestions ${digest.newSuggestionCount}`)
  }
  if (digest.flakyTop.length > 0) {
    lines.push('')
    lines.push(`*Top flaky:*`)
    for (const f of digest.flakyTop) lines.push(`• ${slackText(f.name)} — ${f.passRate}% pass`)
  }
  if (digest.slowestTop.length > 0) {
    lines.push('')
    lines.push(`*Slowest:*`)
    for (const s of digest.slowestTop) {
      const dur = s.avgMs < 1000 ? `${s.avgMs}ms` : `${(s.avgMs / 1000).toFixed(1)}s`
      lines.push(`• ${slackText(s.name)} — ${dur} avg`)
    }
  }

  return {
    preview: lines.join('\n'),
    body: {
      text: lines[0],
      blocks: [{ type: 'section', text: { type: 'mrkdwn', text: lines.join('\n') } }]
    }
  }
}

export async function fireSlackWebhookIfNeeded(
  project: { id: string; slug: string; name: string; slackWebhookUrl: string | null },
  run: { id: string; score: number; criticalIssues: number; totalIssues: number; branch: string | null; commitSha: string | null; createdAt: Date | string }
): Promise<void> {
  const webhookUrl = decryptIfNeeded(project.slackWebhookUrl)
  if (!webhookUrl) return

  const currentScenarios = await db.select().from(scenarioRuns).where(eq(scenarioRuns.runId, run.id))
  let newFailures: Array<{ suite: string; classname: string | null; name: string }> = []

  if (currentScenarios.length > 0) {
    const prev = await findPreviousScenarios(project.id, run.id)
    if (prev) {
      newFailures = diffScenarioStatuses(prev.scenarios, currentScenarios).newFailures
    }
  }

  const hasRegressions = newFailures.length > 0
  const hasCriticals = run.criticalIssues > 0
  if (!hasRegressions && !hasCriticals) return

  const headline = hasRegressions
    ? `:warning: *${slackText(project.name)}* — ${newFailures.length} new test regression${newFailures.length > 1 ? 's' : ''}`
    : `:warning: *${slackText(project.name)}* — ${run.criticalIssues} critical issue${run.criticalIssues > 1 ? 's' : ''}`
  const meta = [
    `Score: *${run.score}/100*`,
    run.branch ? `branch: \`${slackText(run.branch)}\`` : null,
    run.commitSha ? `commit: \`${slackText(run.commitSha.slice(0, 7))}\`` : null
  ].filter(Boolean).join(' · ')

  const regressionList = newFailures.slice(0, 5).map(f => `• \`${slackText(f.classname ?? f.suite)}\` — ${slackText(f.name)}`).join('\n')
  const more = newFailures.length > 5 ? `\n…and ${newFailures.length - 5} more.` : ''

  const body = {
    text: headline,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: headline } },
      { type: 'context', elements: [{ type: 'mrkdwn', text: meta }] },
      ...(hasRegressions ? [{
        type: 'section',
        text: { type: 'mrkdwn', text: `*New failures:*\n${regressionList}${more}` }
      }] : []),
      { type: 'context', elements: [{ type: 'mrkdwn', text: `Run id: \`${run.id}\`` }] }
    ]
  }

  try {
    const res = await postWebhook(webhookUrl, body)
    await res.body?.cancel().catch(() => {})
    if (!res.ok) {
      console.error(`slack webhook rejected: HTTP ${res.status}`)
    }
  } catch (err) {
    console.error('slack webhook failed:', sanitizeError(err, [webhookUrl]))
  }
}
