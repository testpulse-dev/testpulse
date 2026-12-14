import { drizzle } from 'drizzle-orm/node-postgres'
import pg from 'pg'
import * as schema from './schema.js'

const connectionString = process.env.DATABASE_URL ?? 'postgres://testpulse:testpulse@localhost:5432/testpulse'

export const pool = new pg.Pool({ connectionString })
pool.on('error', (err) => {
  console.error('Unexpected Postgres pool error:', err instanceof Error ? err.message : err)
})
export const db = drizzle(pool, { schema })
