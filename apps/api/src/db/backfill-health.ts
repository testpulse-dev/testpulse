import { eq, desc } from 'drizzle-orm'
import { db, pool } from './index.js'
import { runs, projects } from './schema.js'
import { computeHealthForRun } from '../services/health.js'

async function run() {
  const allRuns = await db
    .select({ id: runs.id, projectId: runs.projectId, createdAt: runs.createdAt, score: runs.score, criticalIssues: runs.criticalIssues })
    .from(runs)
    .orderBy(runs.createdAt)

  console.log(`Backfilling health_score for ${allRuns.length} runs…`)
  let updated = 0
  for (const r of allRuns) {
    const createdAt = r.createdAt instanceof Date ? r.createdAt : new Date(r.createdAt)
    const { score: health } = await computeHealthForRun(r.projectId, r.id, createdAt, r.score, r.criticalIssues)
    await db.update(runs).set({ healthScore: health }).where(eq(runs.id, r.id))
    updated++
    if (updated % 10 === 0) console.log(`  ${updated}/${allRuns.length}`)
  }
  console.log(`✓ ${updated} runs updated`)

  const projectsList = await db.select({ slug: projects.slug, id: projects.id }).from(projects)
  for (const p of projectsList) {
    const [latest] = await db.select({ healthScore: runs.healthScore }).from(runs).where(eq(runs.projectId, p.id)).orderBy(desc(runs.createdAt)).limit(1)
    if (latest) console.log(`  ${p.slug}: latest healthScore = ${latest.healthScore}`)
  }

  await pool.end()
}

run().catch(err => { console.error(err); process.exit(1) })
