import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import type pg from 'pg'
import { pool } from './index.js'
import * as schema from './schema.js'

/** Stable Postgres session advisory lock key ("tpmi" = Testpulse migrations). */
export const MIGRATION_LOCK_KEY = 0x74706d69

const DEFAULT_MIGRATIONS_FOLDER = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'drizzle')

type LockableClient = Pick<pg.PoolClient, 'query' | 'release'>
type LockablePool = { connect: () => Promise<LockableClient> }
type MigrateFn = (
  dbInstance: NodePgDatabase<typeof schema>,
  config: { migrationsFolder: string }
) => Promise<void>

/** Runs Drizzle migrations on a single dedicated session protected by a Postgres advisory lock. */
export async function runMigrationsWithLock(
  targetPool: LockablePool = pool,
  migrationsFolder = DEFAULT_MIGRATIONS_FOLDER,
  migrateFn: MigrateFn = migrate
): Promise<void> {
  const client = await targetPool.connect()
  let destroyClientErr: Error | boolean | undefined
  try {
    await client.query('SET statement_timeout = 0')
    try {
      await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY])
      try {
        await migrateFn(drizzle(client as pg.PoolClient, { schema }), { migrationsFolder })
      } finally {
        try {
          await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY])
        } catch (unlockErr) {
          // Destroy the session so Postgres releases the advisory lock rather than returning a locked client to the pool.
          destroyClientErr = unlockErr instanceof Error ? unlockErr : true
        }
      }
    } finally {
      try {
        await client.query('RESET statement_timeout')
      } catch (resetErr) {
        // Destroy the session if statement_timeout could not be restored for future pool borrowers.
        destroyClientErr = destroyClientErr ?? (resetErr instanceof Error ? resetErr : true)
      }
    }
  } finally {
    client.release(destroyClientErr)
  }
}

if (process.argv[1]?.endsWith('migrate.ts') || process.argv[1]?.endsWith('migrate.js')) {
  runMigrationsWithLock()
    .then(async () => {
      await pool.end()
      console.log('migrations complete')
    })
    .catch(async (err) => {
      console.error(err)
      await pool.end().catch(() => {})
      process.exit(1)
    })
}
