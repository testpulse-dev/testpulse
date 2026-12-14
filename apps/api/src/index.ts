import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { fileURLToPath } from 'url'
import { dirname, join } from 'path'
import { db, pool } from './db/index.js'
import { validateEncryptionKey } from './crypto.js'
import { buildApp } from './app.js'

const __dirname = dirname(fileURLToPath(import.meta.url))

// Secrets at rest (repo tokens, Slack webhooks, the MFA secret) are only encrypted when ENCRYPTION_KEY is set.
if (!process.env.ENCRYPTION_KEY) {
  const msg = 'ENCRYPTION_KEY is not set: repo tokens, Slack webhooks and the MFA secret would be stored in plaintext (generate one with `openssl rand -hex 32`)'
  if (process.env.NODE_ENV === 'production') { console.error(msg); process.exit(1) }
  console.warn(`WARNING: ${msg}`)
} else {
  try {
    validateEncryptionKey(process.env.ENCRYPTION_KEY)
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  }
}

const log = { info: (m: string) => console.log(m), warn: (o: unknown, m: string) => console.warn(m, o), error: (o: unknown, m: string) => console.error(m, o) }

// Run migrations on startup
try {
  await migrate(db, { migrationsFolder: join(__dirname, '..', 'drizzle') })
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
  log.info(`Received ${signal}, shutting down gracefully…`)
  try {
    await app.close()
    await pool.end()
    process.exit(0)
  } catch (err) {
    log.error({ err }, 'Error during shutdown')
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
