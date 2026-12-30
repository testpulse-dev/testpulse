import { useCallback, useEffect, useRef, useState } from 'react'
import { ensureOk } from '../api.js'

interface AdminProject {
  id: string
  slug: string
  name: string
  runCount: number
  createdAt: string
}

interface Token {
  id: string
  name: string
  lastUsedAt: string | null
  createdAt: string
}

async function request<T>(url: string, init: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  const res = await fetch(url, {
    method: init.method,
    headers: init.body === undefined ? undefined : { 'content-type': 'application/json' },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: init.signal
  })
  await ensureOk(res)
  return await res.json() as T
}

export function AdminView({ onProjectsChanged }: { onProjectsChanged: () => void }) {
  const [projects, setProjects] = useState<AdminProject[]>([])
  const [error, setError] = useState<string | null>(null)
  const [newSlug, setNewSlug] = useState('')
  const [newName, setNewName] = useState('')
  const [creating, setCreating] = useState(false)
  const [createdToken, setCreatedToken] = useState<string | null>(null)

  const [selectedProject, setSelectedProject] = useState<string | null>(null)
  const [tokens, setTokens] = useState<Token[]>([])
  const [newTokenName, setNewTokenName] = useState('ci')
  const [generatedToken, setGeneratedToken] = useState<string | null>(null)
  const tokensAbortRef = useRef<AbortController | null>(null)
  const tokensReqIdRef = useRef(0)
  const selectedProjectRef = useRef<string | null>(null)
  const tokensScopeRef = useRef(0)

  /** Every action reports its own failure; nothing is shown as done unless the server said so. */
  const attempt = useCallback(async (what: string, action: () => Promise<void>) => {
    setError(null)
    try { await action() } catch (e) {
      if (e instanceof Error && e.name === 'AbortError') return
      setError(`${what} failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }, [])

  const loadProjects = useCallback(async () => {
    setProjects((await request<{ projects: AdminProject[] }>('/api/admin/projects')).projects)
  }, [])

  const fetchTokens = useCallback(async (slug: string, expectedScope = tokensScopeRef.current) => {
    tokensAbortRef.current?.abort()
    const controller = new AbortController()
    tokensAbortRef.current = controller
    const reqId = ++tokensReqIdRef.current
    const data = await request<{ tokens: Token[] }>(
      `/api/admin/projects/${encodeURIComponent(slug)}/tokens`,
      { signal: controller.signal }
    )
    if (
      reqId !== tokensReqIdRef.current ||
      tokensScopeRef.current !== expectedScope ||
      selectedProjectRef.current !== slug
    ) {
      return
    }
    setTokens(data.tokens)
  }, [])

  useEffect(() => {
    void attempt('Loading projects', loadProjects)
    return () => {
      tokensAbortRef.current?.abort()
      tokensScopeRef.current++
    }
  }, [attempt, loadProjects])

  async function createProject() {
    if (!newSlug) return
    setCreating(true)
    setCreatedToken(null)
    try {
      await attempt('Creating the project', async () => {
        const data = await request<{ token?: string }>('/api/admin/projects', { method: 'POST', body: { slug: newSlug, name: newName || newSlug } })
        setCreatedToken(data.token ?? null)
        setNewSlug('')
        setNewName('')
        await loadProjects()
        onProjectsChanged()
      })
    } finally {
      setCreating(false)
    }
  }

  async function deleteProject(slug: string) {
    if (!confirm(`Delete project "${slug}" and all its data? This cannot be undone.`)) return
    await attempt('Deleting the project', async () => {
      await request(`/api/admin/projects/${encodeURIComponent(slug)}`, { method: 'DELETE' })
      if (selectedProjectRef.current === slug) {
        tokensAbortRef.current?.abort()
        tokensReqIdRef.current++
        tokensScopeRef.current++
        selectedProjectRef.current = null
        setSelectedProject(null)
        setTokens([])
        setGeneratedToken(null)
      }
      await loadProjects()
      onProjectsChanged()
    })
  }

  async function loadTokens(slug: string) {
    selectedProjectRef.current = slug
    const scope = ++tokensScopeRef.current
    setSelectedProject(slug)
    setTokens([])
    setGeneratedToken(null)
    await attempt('Loading tokens', () => fetchTokens(slug, scope))
  }

  async function generateNewToken() {
    const targetSlug = selectedProjectRef.current
    if (!targetSlug) return
    const scope = tokensScopeRef.current
    const tokenName = newTokenName || 'default'
    setGeneratedToken(null)
    await attempt('Generating the token', async () => {
      const data = await request<{ token: string }>(`/api/admin/projects/${encodeURIComponent(targetSlug)}/tokens`, { method: 'POST', body: { name: tokenName } })
      if (tokensScopeRef.current !== scope || selectedProjectRef.current !== targetSlug) return
      setGeneratedToken(data.token)
      await fetchTokens(targetSlug, scope)
    })
  }

  async function revokeToken(token: Token) {
    const targetSlug = selectedProjectRef.current
    if (!targetSlug || !confirm(`Revoke token "${token.name}"? Pipelines using it will stop working.`)) return
    const scope = tokensScopeRef.current
    await attempt('Revoking the token', async () => {
      await request(`/api/admin/tokens/${encodeURIComponent(token.id)}`, { method: 'DELETE' })
      if (tokensScopeRef.current !== scope || selectedProjectRef.current !== targetSlug) return
      await fetchTokens(targetSlug, scope)
    })
  }

  return (
    <>
      <div className="panel">
        <h2>Projects</h2>
        {error && <div className="error">{error}</div>}
        <table>
          <thead><tr><th>Slug</th><th>Name</th><th className="num">Runs</th><th>Created</th><th></th><th></th></tr></thead>
          <tbody>
            {projects.map(p => (
              <tr key={p.slug}>
                <td><code>{p.slug}</code></td>
                <td>{p.name}</td>
                <td className="num">{p.runCount}</td>
                <td className="muted small">{new Date(p.createdAt).toLocaleDateString()}</td>
                <td><button className="ghost small" onClick={() => loadTokens(p.slug)}>Tokens</button></td>
                <td><button className="ghost small" onClick={() => deleteProject(p.slug)} style={{ color: 'var(--bad)' }}>Delete</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="panel">
        <h2>Create project</h2>
        <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end', flexWrap: 'wrap' }}>
          <div className="field" style={{ margin: 0 }}>
            <span className="field-label">Slug (lowercase, dashes)</span>
            <input className="project" value={newSlug} onChange={e => setNewSlug(e.target.value)} placeholder="my-project" />
          </div>
          <div className="field" style={{ margin: 0 }}>
            <span className="field-label">Display name</span>
            <input className="project" value={newName} onChange={e => setNewName(e.target.value)} placeholder="My Project" />
          </div>
          <button className="primary" onClick={createProject} disabled={creating || !newSlug}>
            {creating ? 'Creating…' : 'Create + generate token'}
          </button>
        </div>
        {createdToken && (
          <div className="gap-result" style={{ marginTop: 12 }}>
            <strong>Token (copy now — shown only once):</strong><br />
            <code className="token-display">{createdToken}</code>
          </div>
        )}
      </div>

      {selectedProject && (
        <div className="panel">
          <h2>Tokens for <code>{selectedProject}</code></h2>
          <table>
            <thead><tr><th>Name</th><th>Created</th><th>Last used</th><th></th></tr></thead>
            <tbody>
              {tokens.map(t => (
                <tr key={t.id}>
                  <td>{t.name}</td>
                  <td className="muted small">{new Date(t.createdAt).toLocaleDateString()}</td>
                  <td className="muted small">{t.lastUsedAt ? new Date(t.lastUsedAt).toLocaleString() : 'never'}</td>
                  <td><button className="ghost small" onClick={() => revokeToken(t)} style={{ color: 'var(--bad)' }}>Revoke</button></td>
                </tr>
              ))}
            </tbody>
          </table>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 12 }}>
            <input className="project" value={newTokenName} onChange={e => setNewTokenName(e.target.value)} placeholder="ci" style={{ width: 140 }} />
            <button className="ghost" onClick={generateNewToken}>Generate new token</button>
          </div>
          {generatedToken && (
            <div className="gap-result" style={{ marginTop: 8 }}>
              <strong>New token (copy now):</strong><br />
              <code className="token-display">{generatedToken}</code>
            </div>
          )}
        </div>
      )}
    </>
  )
}
