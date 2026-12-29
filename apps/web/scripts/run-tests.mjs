// Compiles pure TS web modules and unit tests to a temp directory and runs node --test (zero extra deps, cross-platform).
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { spawnSync } from 'child_process'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'
import ts from 'typescript'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tmp = mkdtempSync(path.join(os.tmpdir(), 'tp-web-test-'))

function emit(relFile) {
  const srcPath = path.join(root, relFile)
  const source = readFileSync(srcPath, 'utf-8')
  const { outputText } = ts.transpileModule(source, {
    fileName: srcPath,
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      isolatedModules: true
    }
  })
  const outRel = relFile.replace(/\.ts$/, '.js')
  const outPath = path.join(tmp, outRel)
  mkdirSync(path.dirname(outPath), { recursive: true })
  writeFileSync(outPath, outputText)
  return outPath
}

try {
  writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ type: 'module' }))
  for (const f of ['src/auth.ts', 'src/format.ts', 'src/api.ts', 'src/components/gap-export.ts']) emit(f)
  const testDir = path.join(root, 'test')
  const testFiles = readdirSync(testDir)
    .filter(f => f.endsWith('.test.ts'))
    .sort()
    .map(f => emit(path.join('test', f)))

  const r = spawnSync(process.execPath, ['--test', ...testFiles], { stdio: 'inherit' })
  process.exitCode = r.status ?? 1
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
