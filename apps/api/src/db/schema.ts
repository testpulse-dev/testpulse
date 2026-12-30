import { sql } from 'drizzle-orm'
import { pgTable, uuid, text, integer, bigint, boolean, timestamp, jsonb, index, uniqueIndex, unique, check } from 'drizzle-orm/pg-core'

export const projects = pgTable('projects', {
  id: uuid('id').primaryKey().defaultRandom(),
  slug: text('slug').notNull().unique(),
  name: text('name').notNull(),
  slackWebhookUrl: text('slack_webhook_url'),
  repoUrl: text('repo_url'),
  repoToken: text('repo_token'),
  repoBranch: text('repo_branch'),
  testPath: text('test_path'),
  appCodePath: text('app_code_path'),
  junitPath: text('junit_path'),
  lastScanAt: timestamp('last_scan_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
})

export const runs = pgTable('runs', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  commitSha: text('commit_sha'),
  branch: text('branch'),
  score: integer('score').notNull(),
  totalIssues: integer('total_issues').notNull(),
  criticalIssues: integer('critical_issues').notNull(),
  filesScanned: integer('files_scanned').notNull(),
  healthScore: integer('health_score'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
}, (t) => [
  index('runs_project_created_idx').on(t.projectId, t.createdAt.desc()),
  index('runs_project_branch_created_idx').on(t.projectId, t.branch, t.createdAt.desc()),
  index('runs_created_at_idx').on(t.createdAt.desc())
])

export const issues = pgTable('issues', {
  id: uuid('id').primaryKey().defaultRandom(),
  runId: uuid('run_id').notNull().references(() => runs.id, { onDelete: 'cascade' }),
  file: text('file').notNull(),
  line: integer('line').notNull(),
  rule: text('rule').notNull(),
  severity: text('severity').notNull(),
  message: text('message').notNull(),
  fingerprint: text('fingerprint'),
  scenarioName: text('scenario_name'),
  raw: jsonb('raw')
}, (t) => [
  index('issues_run_id_idx').on(t.runId),
  index('issues_run_rule_scenario_idx').on(t.runId, t.rule, t.scenarioName)
])

export const runEndpoints = pgTable('run_endpoints', {
  id: uuid('id').primaryKey().defaultRandom(),
  runId: uuid('run_id').notNull().references(() => runs.id, { onDelete: 'cascade' }),
  verb: text('verb').notNull(),
  path: text('path').notNull(),
  file: text('file'),
  line: integer('line'),
  scenarioName: text('scenario_name')
}, (t) => [
  index('run_endpoints_run_id_idx').on(t.runId)
])

export const scenarioRuns = pgTable('scenario_runs', {
  id: uuid('id').primaryKey().defaultRandom(),
  runId: uuid('run_id').notNull().references(() => runs.id, { onDelete: 'cascade' }),
  suite: text('suite').notNull(),
  name: text('name').notNull(),
  classname: text('classname'),
  status: text('status').notNull(),
  durationMs: integer('duration_ms'),
  failureMessage: text('failure_message'),
  failureDetail: text('failure_detail')
}, (t) => [
  index('scenario_runs_run_id_idx').on(t.runId)
])

export const coverageTargets = pgTable('coverage_targets', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  verb: text('verb').notNull(),
  path: text('path').notNull(),
  operationId: text('operation_id'),
  summary: text('summary'),
  domain: text('domain'),
  source: text('source').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
}, (t) => [
  unique('coverage_targets_project_verb_path_uq').on(t.projectId, t.verb, t.path)
])

export const gapSuggestions = pgTable('gap_suggestions', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  targetId: uuid('target_id').notNull().references(() => coverageTargets.id, { onDelete: 'cascade' }),
  title: text('title').notNull(),
  rationale: text('rationale'),
  severity: text('severity').notNull(),
  steps: jsonb('steps').notNull(),
  endpointHash: text('endpoint_hash').notNull(),
  model: text('model'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
}, (t) => [
  index('gap_suggestions_project_target_idx').on(t.projectId, t.targetId),
  index('gap_suggestions_target_id_idx').on(t.targetId),
  index('gap_suggestions_project_created_idx').on(t.projectId, t.createdAt.desc())
])

export const projectDocs = pgTable('project_docs', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  filename: text('filename').notNull(),
  contentText: text('content_text').notNull(),
  chunks: jsonb('chunks').notNull(),
  charCount: integer('char_count').notNull(),
  source: text('source').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
}, (t) => [
  unique('project_docs_project_filename_uq').on(t.projectId, t.filename)
])

export const adminSettings = pgTable('admin_settings', {
  id: uuid('id').primaryKey().defaultRandom(),
  singleton: integer('singleton').notNull().default(1).unique(),
  mfaSecret: text('mfa_secret'),
  mfaEnabled: boolean('mfa_enabled').notNull().default(false),
  lastTotpStep: bigint('last_totp_step', { mode: 'number' }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
}, (t) => [
  check('admin_settings_singleton_chk', sql`${t.singleton} = 1`)
])

export const apiTokens = pgTable('api_tokens', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull(),
  name: text('name').notNull(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
}, (t) => [
  uniqueIndex('api_tokens_token_hash_uidx').on(t.tokenHash),
  index('api_tokens_project_id_idx').on(t.projectId)
])

export const ignores = pgTable('ignores', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  fingerprint: text('fingerprint').notNull(),
  rule: text('rule'),
  file: text('file'),
  line: integer('line'),
  reason: text('reason'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
}, (t) => [
  unique('ignores_project_fingerprint_uq').on(t.projectId, t.fingerprint)
])

export type Project = typeof projects.$inferSelect
export type Run = typeof runs.$inferSelect
export type Issue = typeof issues.$inferSelect
export type Ignore = typeof ignores.$inferSelect
export type RunEndpoint = typeof runEndpoints.$inferSelect
export type ScenarioRun = typeof scenarioRuns.$inferSelect
export type CoverageTarget = typeof coverageTargets.$inferSelect
export type GapSuggestion = typeof gapSuggestions.$inferSelect
