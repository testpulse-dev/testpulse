import { execFile } from 'child_process'
import { lookup } from 'dns/promises'
import { realpath } from 'fs/promises'
import { BlockList, isIP } from 'net'
import path from 'path'
import { promisify } from 'util'

const execFileAsync = promisify(execFile)
const MIN_GIT_MAJOR = 2
const MIN_GIT_MINOR = 37

// ── input hardening ─────────────────────────────────────────────────────────

// Everything that is not ordinary public unicast: private, loopback, link-local, CGNAT, documentation, benchmarking,
// multicast and reserved ranges, plus the IPv6 forms that smuggle an IPv4 address.
const BLOCKED_V4 = new BlockList()
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]
] as const) BLOCKED_V4.addSubnet(net, prefix, 'ipv4')

const BLOCKED_V6 = new BlockList()
for (const [net, prefix] of [
  ['::', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 32], ['2001:db8::', 32], ['2002::', 16],
  ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8]
] as const) BLOCKED_V6.addSubnet(net, prefix, 'ipv6')

export function isPrivateAddress(addr: string): boolean {
  const family = isIP(addr)
  if (family === 4) return BLOCKED_V4.check(addr, 'ipv4')
  if (family !== 6 || addr.includes('%')) return true // not an address we understand: refuse it
  const canonical = new URL(`http://[${addr}]`).hostname.slice(1, -1)
  return canonical.startsWith('::ffff:') || BLOCKED_V6.check(canonical, 'ipv6')
}

/** https only, no embedded credentials, and the host must resolve to public addresses (blocks SSRF to internal services). */
export async function resolveSafeRepoUrl(raw: string): Promise<{ url: URL; addresses: string[] }> {
  const u = new URL(raw)
  if (u.protocol !== 'https:') throw new Error('repoUrl must use https')
  if (u.username || u.password) throw new Error('repoUrl must not contain credentials; use the access-token field')
  const host = u.hostname.replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) throw new Error('repoUrl host is not allowed')
  const addresses = isIP(host) ? [host] : (await lookup(host, { all: true })).map(a => a.address)
  if (addresses.length === 0 || addresses.some(isPrivateAddress)) throw new Error('repoUrl host resolves to a non-public address')
  return { url: u, addresses }
}

export async function assertSafeRepoUrl(raw: string): Promise<URL> {
  return (await resolveSafeRepoUrl(raw)).url
}

/**
 * Git config pinning the clone to the addresses that were just checked, so a DNS answer that changes between the
 * check and the clone cannot point git at an internal host (git 2.37+; older versions ignore it).
 */
export function pinnedResolve(url: URL, addresses: string[]): Array<[string, string]> {
  if (isIP(url.hostname.replace(/^\[|\]$/g, ''))) return []
  const list = addresses.map(a => (isIP(a) === 6 ? `[${a}]` : a)).join(',')
  return [['http.curloptResolve', `${url.hostname}:${url.port || 443}:${list}`]]
}

export function parseGitVersion(output: string): { major: number; minor: number; patch: number } | null {
  const match = output.match(/git version (\d+)\.(\d+)(?:\.(\d+))?/i)
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: match[3] ? Number(match[3]) : 0
  }
}

/** Verifies git >= 2.37 so `http.curloptResolve` DNS pinning is guaranteed active rather than ignored. */
export async function assertGitVersionSupported(
  readVersion: () => Promise<string> = async () => {
    const { stdout } = await execFileAsync('git', ['--version'], { timeout: 5_000 })
    return stdout
  }
): Promise<void> {
  const parsed = parseGitVersion(await readVersion())
  if (!parsed) {
    throw new Error(`Unable to determine git version (minimum required: ${MIN_GIT_MAJOR}.${MIN_GIT_MINOR})`)
  }
  if (parsed.major < MIN_GIT_MAJOR || (parsed.major === MIN_GIT_MAJOR && parsed.minor < MIN_GIT_MINOR)) {
    throw new Error(`git ${parsed.major}.${parsed.minor}.${parsed.patch} is too old; git >= ${MIN_GIT_MAJOR}.${MIN_GIT_MINOR} is required for DNS-pinned clones`)
  }
}

/** A stored access token belongs to the server it was entered for. */
export function sameOrigin(a: string | null, b: string): boolean {
  try { return a !== null && new URL(a).origin === new URL(b).origin } catch { return false }
}

export const SAFE_BRANCH = /^(?!-)[a-zA-Z0-9_./-]{1,100}$/
// no line breaks: `.` does not cross them, so they would hide a `..` segment from the lookahead
export const SAFE_REL_PATH = /^(?!\/)(?!.*(^|\/)\.\.(\/|$))[^\0\r\n\u2028\u2029]{1,200}$/

export function sanitizeError(err: unknown, secrets: Array<string | null | undefined>): string {
  let msg = err instanceof Error ? err.message : String(err)
  for (const s of secrets) {
    if (!s) continue
    msg = msg.split(s).join('[redacted]').split(Buffer.from(`x-access-token:${s}`).toString('base64')).join('[redacted]')
  }
  return msg.replace(/https:\/\/[^@\s/]+@/g, 'https://[redacted]@').slice(0, 500)
}

export async function resolveInside(root: string, rel: string): Promise<string> {
  const rootReal = await realpath(root)
  const full = await realpath(path.resolve(rootReal, rel))
  if (full !== rootReal && !full.startsWith(rootReal + path.sep)) throw new Error('configured path escapes the repository')
  return full
}
