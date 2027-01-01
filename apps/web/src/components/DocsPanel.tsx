import { useEffect, useRef, useState } from 'react'
import { fetchProjectDocs, deleteProjectDoc, type ProjectDoc } from '../api.js'

export function DocsPanel({ project, readOnly = false }: { project: string; readOnly?: boolean }) {
  const [docs, setDocs] = useState<ProjectDoc[]>([])
  const [error, setError] = useState<string | null>(null)
  const removeControllersRef = useRef(new Set<AbortController>())
  const activeProjectRef = useRef(project)

  useEffect(() => {
    activeProjectRef.current = project
    if (!project) {
      setDocs([])
      setError(null)
      return
    }
    const controller = new AbortController()
    setDocs([])
    setError(null)
    fetchProjectDocs(project, controller.signal)
      .then(list => { if (!controller.signal.aborted) setDocs(list) })
      .catch(e => {
        if (!controller.signal.aborted) setError(`Could not load documents: ${String(e)}`)
      })
    return () => {
      controller.abort()
      for (const c of removeControllersRef.current) c.abort()
      removeControllersRef.current.clear()
    }
  }, [project])

  async function remove(id: string) {
    if (readOnly) return
    const targetProject = project
    const controller = new AbortController()
    removeControllersRef.current.add(controller)
    setError(null)
    try {
      await deleteProjectDoc(targetProject, id, controller.signal)
      if (controller.signal.aborted || activeProjectRef.current !== targetProject) return
      setDocs(prev => prev.filter(d => d.id !== id))
    } catch (e) {
      if (!controller.signal.aborted && activeProjectRef.current === targetProject) {
        setError(`Could not remove the document: ${String(e)}`)
      }
    } finally {
      removeControllersRef.current.delete(controller)
    }
  }

  return (
    <div className="panel">
      <h2>Ingested documents <span className="muted small">({docs.length})</span></h2>
      {error && <div className="error">{error}</div>}
      {docs.length === 0 ? (
        <div className="empty" style={{ padding: 16 }}>
          {readOnly ? (
            <p className="muted">No ingested documents for this demo project yet.</p>
          ) : (
            <>
              <p className="muted">
                No documents ingested yet. Upload business requirements, specs, or architecture docs
                to enrich gap analysis with domain context:
              </p>
              <pre className="command">npx testpulse ingest-docs ./docs --push https://your-api --project {project} --token "$TESTPULSE_TOKEN"</pre>
              <p className="muted small">
                Supported: <code>.txt</code>, <code>.md</code>, <code>.docx</code>. Documents are chunked and
                matched to endpoints by keyword overlap when Claude runs gap analysis.
              </p>
            </>
          )}
        </div>
      ) : (
        <table>
          <thead>
            <tr><th>File</th><th className="num">Size</th><th>Source</th><th>Added</th>{!readOnly && <th></th>}</tr>
          </thead>
          <tbody>
            {docs.map(d => (
              <tr key={d.id}>
                <td><code>{d.filename}</code></td>
                <td className="num muted">{(d.charCount / 1000).toFixed(1)}k chars</td>
                <td className="muted small">{d.source}</td>
                <td className="muted small">{new Date(d.createdAt).toLocaleDateString()}</td>
                {!readOnly && (
                  <td><button className="ghost small" onClick={() => remove(d.id)} style={{ color: 'var(--bad)' }}>Remove</button></td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}
