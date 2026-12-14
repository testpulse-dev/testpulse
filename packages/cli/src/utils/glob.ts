import path from 'path'

export type GlobMatcher = (filePath: string) => boolean

type Token =
  | { type: 'globstarSlash' }
  | { type: 'globstar' }
  | { type: 'star' }
  | { type: 'qmark' }
  | { type: 'char'; ch: string }

export function toPosixPath(p: string): string {
  return p.replace(/\\/g, '/')
}

function tokenize(pattern: string): Token[] {
  const norm = toPosixPath(pattern)
  const tokens: Token[] = []
  let i = 0
  while (i < norm.length) {
    if (norm.startsWith('**/', i)) {
      // Collapse consecutive **/ segments
      if (tokens[tokens.length - 1]?.type !== 'globstarSlash') {
        tokens.push({ type: 'globstarSlash' })
      }
      i += 3
    } else if (norm.startsWith('**', i)) {
      if (tokens[tokens.length - 1]?.type !== 'globstar') {
        tokens.push({ type: 'globstar' })
      }
      i += 2
    } else if (norm[i] === '*') {
      if (tokens[tokens.length - 1]?.type !== 'star' && tokens[tokens.length - 1]?.type !== 'globstar') {
        tokens.push({ type: 'star' })
      }
      i += 1
    } else if (norm[i] === '?') {
      tokens.push({ type: 'qmark' })
      i += 1
    } else {
      tokens.push({ type: 'char', ch: norm[i] })
      i += 1
    }
  }
  return tokens
}

/**
 * Compile a glob pattern into a linear-time (ReDoS-free), Windows-safe matcher.
 * Both pattern and candidate paths are normalised to forward slashes before matching.
 * Supports `**` (including `**\/` matching zero or more directories), `*` (non-slash), and `?` (single non-slash).
 */
export function compileGlob(pattern: string): GlobMatcher {
  const tokens = tokenize(pattern)
  return (filePath: string): boolean => {
    const s = toPosixPath(filePath)
    const n = s.length
    let dp = new Uint8Array(n + 1)
    dp[0] = 1

    for (const tok of tokens) {
      const next = new Uint8Array(n + 1)
      switch (tok.type) {
        case 'char':
          for (let j = 0; j < n; j++) {
            if (dp[j] && s[j] === tok.ch) next[j + 1] = 1
          }
          break
        case 'qmark':
          for (let j = 0; j < n; j++) {
            if (dp[j] && s[j] !== '/') next[j + 1] = 1
          }
          break
        case 'star':
          if (dp[0]) next[0] = 1
          for (let j = 0; j < n; j++) {
            if (dp[j + 1] || (next[j] && s[j] !== '/')) next[j + 1] = 1
          }
          break
        case 'globstar':
          if (dp[0]) next[0] = 1
          for (let j = 0; j < n; j++) {
            if (dp[j + 1] || next[j]) next[j + 1] = 1
          }
          break
        case 'globstarSlash': {
          let seen = false
          for (let j = 0; j <= n; j++) {
            if (dp[j]) {
              next[j] = 1
              seen = true
            }
            if (j < n && seen && s[j] === '/') {
              next[j + 1] = 1
            }
          }
          break
        }
      }
      dp = next
    }
    return dp[n] === 1
  }
}

export function matchGlob(filePath: string, pattern: string): boolean {
  return compileGlob(pattern)(filePath)
}

/**
 * Determine the deepest concrete directory prefix of an absolute glob pattern,
 * handling both POSIX `/` and Windows `\` separators.
 */
export function globSearchRoot(absPattern: string): string {
  const norm = toPosixPath(absPattern)
  const wildcardIdx = norm.search(/[*?]/)
  if (wildcardIdx === -1) return path.dirname(absPattern)
  const prefix = norm.slice(0, wildcardIdx)
  const lastSlash = prefix.lastIndexOf('/')
  if (lastSlash === -1) return path.dirname(absPattern)
  if (lastSlash === 0) return '/'
  // Keep Windows drive root like `C:/` intact
  if (/^[A-Za-z]:$/.test(prefix.slice(0, lastSlash))) return prefix.slice(0, lastSlash + 1)
  return prefix.slice(0, lastSlash)
}
