import { readFile, stat } from 'fs/promises'
import path from 'path'
import { parseArgs } from 'util'
import { analyseTools, listToolsHttp, listToolsStdio, tokenizeCommand } from '../mcp/audit.js'
import { oneLine } from '../utils/text.js'
import { walkFiles } from '../utils/walk.js'

const MAX_TEST_FILE_BYTES = 2 * 1024 * 1024
const TEST_EXTENSIONS = ['.ts', '.js', '.py', '.java', '.feature', '.json'] as const
const USAGE = 'Usage: testpulse audit-mcp (--stdio "<command args>" | --url <endpoint>) [--env KEY=VAL] [--tests <dir>] [--fail-on critical]\nNote: --stdio runs the given command on this machine; only audit servers you trust enough to start.'

export async function runAuditMcp(argv: string[]): Promise<void> {
  let values: { stdio?: string; url?: string; tests?: string; env?: string[]; 'fail-on'?: string; help?: boolean }
  try {
    values = parseArgs({
      args: argv,
      options: {
        stdio: { type: 'string' },
        url: { type: 'string' },
        tests: { type: 'string' },
        env: { type: 'string', multiple: true },
        'fail-on': { type: 'string' },
        help: { type: 'boolean', short: 'h' }
      },
      strict: true,
      allowPositionals: true
    }).values
  } catch (err) {
    console.error(`Invalid arguments: ${err instanceof Error ? err.message : String(err)}\n\n${USAGE}`)
    process.exit(2)
  }

  if (values.help) {
    console.log(USAGE)
    return
  }

  const stdio = typeof values.stdio === 'string' ? values.stdio : undefined
  const url = typeof values.url === 'string' ? values.url : undefined
  const testsDir = typeof values.tests === 'string' ? values.tests : undefined
  const extraEnv: Record<string, string> = {}
  for (const entry of values.env ?? []) {
    const eq = entry.indexOf('=')
    if (eq <= 0) {
      console.error('--env must be KEY=VAL')
      process.exit(2)
    }
    extraEnv[entry.slice(0, eq)] = entry.slice(eq + 1)
  }

  let failOn = false
  if (typeof values['fail-on'] === 'string') {
    if (values['fail-on'] !== 'critical') {
      console.error('--fail-on must be critical')
      process.exit(2)
    }
    failOn = true
  }

  if ((!stdio && !url) || (stdio && url)) {
    console.error(USAGE)
    process.exit(2)
  }

  let tools
  try {
    if (stdio) {
      const [cmd, ...cmdArgs] = tokenizeCommand(stdio)
      tools = await listToolsStdio(cmd, cmdArgs, undefined, Object.keys(extraEnv).length > 0 ? { env: extraEnv } : undefined)
    } else {
      tools = await listToolsHttp(url!)
    }
  } catch (err) {
    console.error(`audit-mcp failed: ${err instanceof Error ? err.message : err}`)
    process.exit(2)
  }

  let testedText: string | undefined
  if (testsDir) {
    const base = path.resolve(process.cwd(), testsDir)
    let st
    try {
      st = await stat(base)
    } catch {
      console.error(`audit-mcp failed: --tests directory does not exist: ${testsDir}`)
      process.exit(2)
    }
    if (!st.isDirectory()) {
      console.error(`audit-mcp failed: --tests path is not a directory: ${testsDir}`)
      process.exit(2)
    }
    const files = await walkFiles(base, {
      extensions: TEST_EXTENSIONS,
      maxBytes: MAX_TEST_FILE_BYTES,
      rootBoundary: base
    })
    testedText = (await Promise.all(files.map(f => readFile(f.absolutePath, 'utf-8').catch(() => '')))).join('\n')
  }

  const findings = analyseTools(tools, testedText)
  console.log(`\nTestpulse — MCP audit: ${tools.length} tool(s)\n`)
  const order = { critical: 0, warning: 1, info: 2 } as const
  for (const f of [...findings].sort((a, b) => order[a.severity] - order[b.severity])) {
    console.log(`  ${f.severity === 'critical' ? '✗' : f.severity === 'warning' ? '⚠' : 'ℹ'} [${f.check}] ${oneLine(f.tool)}: ${oneLine(f.detail)}`)
  }
  if (findings.length === 0) console.log('  No findings.')
  console.log()
  if (failOn && findings.some(f => f.severity === 'critical')) process.exitCode = 1
}
