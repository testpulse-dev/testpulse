import path from 'path'
import { startMcpStdioServer } from '../mcp/server.js'
import { parseStrictArgs } from './shared.js'

const USAGE = 'Usage: testpulse mcp [--root <workspace-dir>]'

export async function runMcp(argv: string[]): Promise<void> {
  const { values, positionals } = parseStrictArgs(argv, {
    root: { type: 'string' },
    help: { type: 'boolean', short: 'h' }
  }, USAGE)

  if (values.help) {
    console.error(USAGE)
    return
  }

  const rootArg = typeof values.root === 'string' ? values.root : positionals[0]
  const workspaceRoot = rootArg ? path.resolve(process.cwd(), rootArg) : process.cwd()
  await startMcpStdioServer({ workspaceRoot })
}
