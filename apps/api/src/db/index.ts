import { drizzle } from 'drizzle-orm/node-postgres'
import pg from 'pg'
import { intParam } from '../stats.js'
import * as schema from './schema.js'

const DEV_DATABASE_URL = 'postgres://testpulse:testpulse@localhost:5432/testpulse'

/** Builds bounded pg.Pool configuration and refuses hardcoded dev credentials in production. */
export function buildPoolConfig(env: NodeJS.ProcessEnv = process.env): pg.PoolConfig {
  const rawUrl = env.DATABASE_URL?.trim()
  if (!rawUrl && env.NODE_ENV === 'production') {
    throw new Error('DATABASE_URL is required when NODE_ENV=production')
  }
  return {
    connectionString: rawUrl || DEV_DATABASE_URL,
    max: intParam(env.DB_POOL_MAX, 20, 1, 200),
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    statement_timeout: 15_000
  }
}

export const pool = new pg.Pool(buildPoolConfig())
pool.on('error', (err) => {
  console.error('Unexpected Postgres pool error:', err instanceof Error ? err.message : err)
})
export const db = drizzle(pool, { schema })
