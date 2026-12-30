import { useCallback, useEffect, useRef, useState } from 'react'
import {
  addIgnore,
  fetchIgnores,
  fetchProjects,
  fetchRuns,
  fetchRunDetail,
  removeIgnore,
  type IgnoreEntry,
  type ProjectSummary,
  type Run,
  type RunDetail as RunDetailData,
  type RunIssue
} from './api.js'
import { RunList } from './components/RunList.js'
import { ScoreChart } from './components/ScoreChart.js'
import { RunDetail } from './components/RunDetail.js'
import { ProjectPicker } from './components/ProjectPicker.js'
import { IgnoresPanel } from './components/IgnoresPanel.js'
import { CoverageView } from './components/CoverageView.js'
import { LandingView } from './components/LandingView.js'
import { FlakyView } from './components/FlakyView.js'
import { ProjectSettingsPanel } from './components/ProjectSettingsPanel.js'
import { HealthCard } from './components/HealthCard.js'
import { DigestPanel } from './components/DigestPanel.js'
import { HealthTrendChart } from './components/HealthTrendChart.js'
import { BranchCompare } from './components/BranchCompare.js'
import { LoginGate } from './components/LoginGate.js'
import { AdminView } from './components/AdminView.js'
import { RepoScanPanel } from './components/RepoScanPanel.js'
import { MfaSetupPanel } from './components/MfaSetupPanel.js'
import {
  AUTH_EXPIRED_EVENT,
  canEnterDashboard,
  checkSession,
  initialViewForSession,
  isDemoReadOnly,
  logout,
  resolveDemoProjectSlug,
  shouldShowAdminFeatures,
  type SessionState
} from './auth.js'
import { fetchHealth, fetchHealthTrend, type HealthReport, type HealthTrendPoint } from './api.js'

type View = 'about' | 'dashboard' | 'coverage' | 'flaky' | 'admin'
const DEMO_PROJECT_SLUG = 'demo-acme-bank'

export function App() {
  const [projects, setProjects] = useState<ProjectSummary[]>([])
  const [projectsError, setProjectsError] = useState<string | null>(null)
  const [project, setProject] = useState<string>('')
  // what is typed in the header; it becomes the project on Enter or when the field is left
  const [projectDraft, setProjectDraft] = useState('')
  useEffect(() => { setProjectDraft(project) }, [project])

  const [runs, setRuns] = useState<Run[]>([])
  const [runsError, setRunsError] = useState<string | null>(null)
  const [runsLoading, setRunsLoading] = useState(false)

  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [detail, setDetail] = useState<RunDetailData | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)

  const [ignores, setIgnores] = useState<IgnoreEntry[]>([])
  const [view, setView] = useState<View>('about')
  const [health, setHealth] = useState<HealthReport | null>(null)
  const [session, setSession] = useState<SessionState | null>(null)
  const demoReadOnly = isDemoReadOnly(session)
  const canEnter = canEnterDashboard(session)
  const showAdmin = shouldShowAdminFeatures(session)
  const demoSlug = resolveDemoProjectSlug(session)
  const [healthTrend, setHealthTrend] = useState<HealthTrendPoint[]>([])
  const activeProjectRef = useRef(project)
  const activeSelectedIdRef = useRef(selectedId)
  useEffect(() => { activeProjectRef.current = project }, [project])
  useEffect(() => { activeSelectedIdRef.current = selectedId }, [selectedId])

  const clearDashboardState = useCallback(() => {
    setRuns([])
    setRunsError(null)
    setRunsLoading(false)
    setSelectedId(null)
    setDetail(null)
    setDetailLoading(false)
    setIgnores([])
    setHealth(null)
    setHealthTrend([])
  }, [])

  useEffect(() => {
    let cancelled = false
    checkSession().then(s => {
      if (cancelled) return
      setSession(s)
      if (isDemoReadOnly(s)) {
        setView(initialViewForSession(s))
        setProject(resolveDemoProjectSlug(s))
      } else if (s.authenticated) {
        setView('dashboard')
      }
    })
    const onExpired = () => {
      setSession(s => (s ? (isDemoReadOnly(s) ? s : { ...s, authenticated: false }) : s))
    }
    window.addEventListener(AUTH_EXPIRED_EVENT, onExpired)
    return () => {
      cancelled = true
      window.removeEventListener(AUTH_EXPIRED_EVENT, onExpired)
    }
  }, [])

  const loadProjects = useCallback(async (preferredSlug?: string) => {
    try {
      const list = await fetchProjects()
      setProjects(list)
      setProjectsError(null)
      setProject(current => {
        if (list.length === 0) return current && preferredSlug ? current : ''
        if (preferredSlug && list.some(p => p.slug === preferredSlug) && (!current || !list.some(p => p.slug === current))) {
          return preferredSlug
        }
        if (!current || !list.some(p => p.slug === current)) return list[0].slug
        return current
      })
    } catch (e) {
      setProjectsError(String(e))
    }
  }, [])

  useEffect(() => {
    if (canEnter) {
      void loadProjects(demoReadOnly ? demoSlug : undefined)
    } else {
      setProjects([])
      setProject('')
      clearDashboardState()
    }
  }, [canEnter, demoReadOnly, demoSlug, loadProjects, clearDashboardState])

  const loadIgnores = useCallback(async (targetProject = project) => {
    if (!targetProject) return
    try {
      const list = await fetchIgnores(targetProject)
      if (activeProjectRef.current === targetProject) setIgnores(list)
    } catch { /* non-fatal */ }
  }, [project])

  useEffect(() => {
    if (!project || !canEnter) {
      clearDashboardState()
      return
    }
    const controller = new AbortController()
    setRuns([])
    setIgnores([])
    setHealth(null)
    setHealthTrend([])
    setRunsLoading(true)
    setRunsError(null)
    setSelectedId(null)
    setDetail(null)
    setDetailLoading(false)
    Promise.all([
      fetchRuns(project, 50, controller.signal),
      fetchIgnores(project, controller.signal).catch(() => [] as IgnoreEntry[]),
      fetchHealth(project, controller.signal).catch(() => null as HealthReport | null),
      fetchHealthTrend(project, controller.signal).catch(() => [] as HealthTrendPoint[])
    ])
      .then(([r, igs, h, ht]) => {
        if (controller.signal.aborted) return
        setRuns(r)
        setIgnores(igs)
        setHealth(h)
        setHealthTrend(ht)
      })
      .catch(e => { if (!controller.signal.aborted) setRunsError(String(e)) })
      .finally(() => { if (!controller.signal.aborted) setRunsLoading(false) })
    return () => controller.abort()
  }, [project, canEnter, clearDashboardState])

  useEffect(() => {
    if (!selectedId) { setDetail(null); setDetailLoading(false); return }
    const controller = new AbortController()
    setDetail(null)
    setDetailLoading(true)
    fetchRunDetail(selectedId, controller.signal)
      .then(d => {
        if (!controller.signal.aborted && activeSelectedIdRef.current === selectedId) {
          setDetail(d)
        }
      })
      .catch(e => {
        if (!controller.signal.aborted && activeSelectedIdRef.current === selectedId) {
          setDetail(null)
          setRunsError(String(e))
        }
      })
      .finally(() => {
        if (!controller.signal.aborted && activeSelectedIdRef.current === selectedId) {
          setDetailLoading(false)
        }
      })
    return () => controller.abort()
  }, [selectedId])

  async function handleIgnore(issue: RunIssue, reason: string) {
    if (demoReadOnly || !project || !issue.fingerprint) return
    const reqProject = project
    const reqSelectedId = selectedId
    try {
      await addIgnore(reqProject, {
        fingerprint: issue.fingerprint,
        rule: issue.rule,
        file: issue.file,
        line: issue.line,
        reason: reason || undefined
      })
      if (activeProjectRef.current !== reqProject) return
      await Promise.all([
        loadIgnores(reqProject),
        reqSelectedId
          ? fetchRunDetail(reqSelectedId).then(d => {
            if (activeProjectRef.current === reqProject && activeSelectedIdRef.current === reqSelectedId) {
              setDetail(d)
            }
          })
          : Promise.resolve()
      ])
    } catch (e) {
      if (activeProjectRef.current === reqProject) setRunsError(String(e))
    }
  }

  async function handleUnignore(fingerprint: string) {
    if (demoReadOnly || !project) return
    const reqProject = project
    const reqSelectedId = selectedId
    try {
      await removeIgnore(reqProject, fingerprint)
      if (activeProjectRef.current !== reqProject) return
      await Promise.all([
        loadIgnores(reqProject),
        reqSelectedId
          ? fetchRunDetail(reqSelectedId).then(d => {
            if (activeProjectRef.current === reqProject && activeSelectedIdRef.current === reqSelectedId) {
              setDetail(d)
            }
          })
          : Promise.resolve()
      ])
    } catch (e) {
      if (activeProjectRef.current === reqProject) setRunsError(String(e))
    }
  }

  const latest = runs[0]

  if (session === null) return <div className="container"><div className="empty">Loading…</div></div>
  if (!canEnter) {
    return (
      <LoginGate
        configured={session.configured}
        networkError={session.networkError}
        onLogin={() => {
          setSession({ configured: true, authenticated: true })
          setView('dashboard')
        }}
      />
    )
  }

  return (
    <div className="container">
      {demoReadOnly && (
        <div className="demo-banner" role="status">
          <span>
            Public read-only demo · <strong>{demoSlug}</strong> · Try it on your suite:{' '}
            <code>npx testpulse ./e2e</code>
          </span>
        </div>
      )}
      <header>
        <h1>Test<span className="accent">pulse</span></h1>
        <nav className="tabs">
          <button className={view === 'about' ? 'tab active' : 'tab'} onClick={() => setView('about')}>About</button>
          <button className={view === 'dashboard' ? 'tab active' : 'tab'} onClick={() => setView('dashboard')}>Dashboard</button>
          <button className={view === 'coverage' ? 'tab active' : 'tab'} onClick={() => setView('coverage')}>Coverage</button>
          <button className={view === 'flaky' ? 'tab active' : 'tab'} onClick={() => setView('flaky')}>Flaky</button>
          {showAdmin && (
            <button className={view === 'admin' ? 'tab active' : 'tab'} onClick={() => setView('admin')}>Admin</button>
          )}
        </nav>
        {demoReadOnly ? (
          <span className="demo-project-pill"><code>{project || demoSlug}</code></span>
        ) : (
          <input
            className="project"
            value={projectDraft}
            placeholder="project-slug"
            onChange={e => setProjectDraft(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') setProject(projectDraft.trim()) }}
            onBlur={() => setProject(projectDraft.trim())}
          />
        )}
        {!demoReadOnly && (
          <button className="ghost" onClick={async () => { await logout(); setProjects([]); setProject(''); clearDashboardState(); setView('about'); setSession(s => (s ? { ...s, authenticated: false } : s)) }}>Log out</button>
        )}
      </header>

      {view === 'about' && (
        <LandingView onTryDemo={() => { setProject(demoReadOnly ? demoSlug : DEMO_PROJECT_SLUG); setView('dashboard') }} />
      )}
      {view !== 'about' && (<>
      {projectsError && <div className="error">Failed to load projects: {projectsError}</div>}
      {!projectsError && projects.length === 0 && (
        <div className="panel empty">
          No projects yet{demoReadOnly ? '.' : <> — run the CLI with <code>--push</code> to record a run.</>}
        </div>
      )}

      {(!demoReadOnly || (!session?.demoProjectSlug && projects.length > 1)) && (
        <ProjectPicker projects={projects} selected={project} onSelect={setProject} />
      )}

      {/* keyed by project: nothing typed, selected or loaded for one project survives into another */}
      {view === 'coverage' && project && <CoverageView key={project} project={project} readOnly={demoReadOnly} />}
      {view === 'flaky' && project && <FlakyView key={project} project={project} />}
      {showAdmin && view === 'admin' && (
        <>
          <AdminView onProjectsChanged={loadProjects} />
          {project && <RepoScanPanel key={project} project={project} />}
          <MfaSetupPanel />
        </>
      )}
      {(view === 'dashboard') && (<>

      {runsError && <div className="error">Failed to load: {runsError}</div>}
      {runsLoading && runs.length === 0 && <div className="empty">Loading…</div>}

      <HealthCard report={health} />
      <HealthTrendChart trend={healthTrend} />

      {latest && (
        <div className="panel hero">
          <div className="hero-label muted small">Latest run</div>
          <div className="stat-row">
            <HeroStat label="Score" value={`${latest.score}/100`} tone={latest.score >= 80 ? 'good' : latest.score >= 50 ? 'warn' : 'bad'} big />
            <HeroStat label="Critical" value={latest.criticalIssues} tone={latest.criticalIssues > 0 ? 'bad' : 'good'} />
            <HeroStat label="Total issues" value={latest.totalIssues} />
            <HeroStat label="Files scanned" value={latest.filesScanned} />
            <HeroStat label="When" value={new Date(latest.createdAt).toLocaleString()} />
          </div>
        </div>
      )}

      <ScoreChart runs={runs} />
      <RunList runs={runs} selectedId={selectedId} onSelect={setSelectedId} />

      {detailLoading && <div className="empty">Loading run details…</div>}
      {detail && (
        <RunDetail
          key={detail.run.id}
          data={detail}
          onClose={() => setSelectedId(null)}
          onIgnore={handleIgnore}
          readOnly={demoReadOnly}
        />
      )}

      <IgnoresPanel ignores={ignores} onRemove={handleUnignore} readOnly={demoReadOnly} />
      {!demoReadOnly && project && <ProjectSettingsPanel key={`settings:${project}`} project={project} hasWebhook={projects.find(p => p.slug === project)?.hasSlackWebhook ?? false} onSaved={loadProjects} />}
      {project && <BranchCompare key={`branches:${project}`} project={project} />}
      {project && <DigestPanel key={`digest:${project}`} project={project} readOnly={demoReadOnly} />}
      </>)}
      </>)}
    </div>
  )
}

function HeroStat({ label, value, tone, big }: { label: string; value: string | number; tone?: 'good' | 'warn' | 'bad'; big?: boolean }) {
  return (
    <div className={`stat ${tone ?? ''} ${big ? 'big' : ''}`}>
      <div className="stat-value">{value}</div>
      <div className="stat-label">{label}</div>
    </div>
  )
}
