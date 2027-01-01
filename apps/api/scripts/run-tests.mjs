// Runs every test/*.test.ts through tsx without relying on POSIX shell glob expansion (works on Windows too).
import { readdirSync } from 'fs'
import { spawnSync } from 'child_process'
import path from 'path'
import { fileURLToPath } from 'url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const dir = path.join(root, 'test')
const extra = process.argv.slice(2)
const files = extra.length > 0
  ? extra
  : readdirSync(dir).filter(f => f.endsWith('.test.ts')).sort().map(f => path.join('test', f))

const r = spawnSync(process.execPath, ['--import', 'tsx', '--test', ...files], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, NODE_ENV: 'test' }
})

process.exitCode = r.status ?? 1
