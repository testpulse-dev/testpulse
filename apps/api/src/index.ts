import { fileURLToPath } from 'url'
import { dirname, join } from 'path'
import { pool } from './db/index.js'
import { runMigrationsWithLock } from './db/migrate.js'
import { validateEncryptionConfig } from './crypto.js'
import { buildApp } from './app.js'
import { drainBackgroundTasks } from './background.js'

const __dirname = dirname(fileURLToPath(import.meta.url))

// Secrets at rest (repo tokens, Slack webhooks, the MFA secret) are only encrypted when ENCRYPTION_KEY is set.
const encryptionConfig = validateEncryptionConfig(process.env)
if (!encryptionConfig.ok) {
  console.error(encryptionConfig.error)
  process.exit(1)
}
if (encryptionConfig.warning) {
  console.warn(`WARNING: ${encryptionConfig.warning}`)
}

const log = { info: (m: string) => console.log(m), warn: (o: unknown, m: string) => console.warn(m, o), error: (o: unknown, m: string) => console.error(m, o) }

// Run migrations on startup
try {
  await runMigrationsWithLock(pool, join(__dirname, '..', 'drizzle'))
  log.info('Database migrations complete')
} catch (err) {
  log.error({ err }, 'Migration failed — check DATABASE_URL and schema')
  process.exit(1)
}

// Auto-seed demo project if requested
if (process.env.AUTO_SEED === 'true') {
  try {
    const { seed } = await import('./db/seed.js')
    await seed({ onlyIfMissing: true })
    log.info('Demo seed complete')
  } catch (err) {
    log.warn({ err }, 'Auto-seed failed (non-fatal)')
  }
}

const app = await buildApp()

let shuttingDown = false
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return
  shuttingDown = true
  app.log.info({ signal }, 'Received signal, shutting down gracefully')
  try {
    await app.close()
    const drained = await drainBackgroundTasks(5_000)
    if (drained.timedOut) {
      app.log.warn({ remaining: drained.remaining }, 'Timed out waiting for background tasks during shutdown')
    }
    await pool.end()
    process.exit(0)
  } catch (err) {
    app.log.error({ err }, 'Error during shutdown')
    process.exit(1)
  }
}
process.on('SIGINT', () => { void shutdown('SIGINT') })
process.on('SIGTERM', () => { void shutdown('SIGTERM') })

const port = Number(process.env.PORT ?? 3001)
const host = process.env.HOST ?? '0.0.0.0'

try {
  await app.listen({ port, host })
} catch (err) {
  app.log.error(err)
  process.exit(1)
}
