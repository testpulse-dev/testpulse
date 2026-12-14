import { useCallback, useEffect, useState } from 'react'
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
import { AUTH_EXPIRED_EVENT, checkSession, logout, type SessionState } from './auth.js'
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
  const authed = session?.authenticated === true
  const [healthTrend, setHealthTrend] = useState<HealthTrendPoint[]>([])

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
    checkSession().then(setSession)
    const onExpired = () => {
      setSession(s => (s ? { ...s, authenticated: false } : s))
      setProjects([])
      setProject('')
      clearDashboardState()
    }
    window.addEventListener(AUTH_EXPIRED_EVENT, onExpired)
    return () => window.removeEventListener(AUTH_EXPIRED_EVENT, onExpired)
  }, [clearDashboardState])

  const loadProjects = useCallback(async () => {
    try {
      const list = await fetchProjects()
      setProjects(list)
      setProjectsError(null)
      setProject(current => {
        if (list.length === 0) return ''
        if (!current || !list.some(p => p.slug === current)) return list[0].slug
        return current
      })
    } catch (e) {
      setProjectsError(String(e))
    }
  }, [])

  useEffect(() => {
    if (authed) {
      void loadProjects()
    } else {
      setProjects([])
      setProject('')
      clearDashboardState()
    }
  }, [authed, loadProjects, clearDashboardState])

  const loadIgnores = useCallback(async () => {
    if (!project) return
    try {
      const list = await fetchIgnores(project)
      setIgnores(list)
    } catch { /* non-fatal */ }
  }, [project])

  useEffect(() => {
    if (!project || !authed) {
      clearDashboardState()
      return
    }
    let cancelled = false
    setRunsLoading(true)
    setRunsError(null)
    setSelectedId(null)
    setDetail(null)
    Promise.all([
      fetchRuns(project),
      fetchIgnores(project).catch(() => [] as IgnoreEntry[]),
      fetchHealth(project).catch(() => null as HealthReport | null),
      fetchHealthTrend(project).catch(() => [] as HealthTrendPoint[])
    ])
      .then(([r, igs, h, ht]) => {
        if (cancelled) return
        setRuns(r)
        setIgnores(igs)
        setHealth(h)
        setHealthTrend(ht)
      })
      .catch(e => { if (!cancelled) setRunsError(String(e)) })
      .finally(() => { if (!cancelled) setRunsLoading(false) })
    return () => { cancelled = true }
  }, [project, authed, clearDashboardState])

  useEffect(() => {
    if (!selectedId) { setDetail(null); return }
    let cancelled = false
    setDetailLoading(true)
    fetchRunDetail(selectedId)
      .then(d => { if (!cancelled) setDetail(d) })
      .catch(e => { if (!cancelled) setRunsError(String(e)) })
      .finally(() => { if (!cancelled) setDetailLoading(false) })
    return () => { cancelled = true }
  }, [selectedId])

  async function handleIgnore(issue: RunIssue, reason: string) {
    if (!project || !issue.fingerprint) return
    try {
      await addIgnore(project, {
        fingerprint: issue.fingerprint,
        rule: issue.rule,
        file: issue.file,
        line: issue.line,
        reason: reason || undefined
      })
      await Promise.all([loadIgnores(), selectedId ? fetchRunDetail(selectedId).then(setDetail) : Promise.resolve()])
    } catch (e) {
      setRunsError(String(e))
    }
  }

  async function handleUnignore(fingerprint: string) {
    if (!project) return
    try {
      await removeIgnore(project, fingerprint)
      await Promise.all([loadIgnores(), selectedId ? fetchRunDetail(selectedId).then(setDetail) : Promise.resolve()])
    } catch (e) {
      setRunsError(String(e))
    }
  }

  const latest = runs[0]

  if (session === null) return <div className="container"><div className="empty">Loading…</div></div>
  if (!authed) {
    return <LoginGate configured={session.configured} onLogin={() => setSession({ configured: true, authenticated: true })} />
  }

  return (
    <div className="container">
      <header>
        <h1>Test<span className="accent">pulse</span></h1>
        <nav className="tabs">
          <button className={view === 'about' ? 'tab active' : 'tab'} onClick={() => setView('about')}>About</button>
          <button className={view === 'dashboard' ? 'tab active' : 'tab'} onClick={() => setView('dashboard')}>Dashboard</button>
          <button className={view === 'coverage' ? 'tab active' : 'tab'} onClick={() => setView('coverage')}>Coverage</button>
          <button className={view === 'flaky' ? 'tab active' : 'tab'} onClick={() => setView('flaky')}>Flaky</button>
          <button className={view === 'admin' ? 'tab active' : 'tab'} onClick={() => setView('admin')}>Admin</button>
        </nav>
        <input
          className="project"
          value={projectDraft}
          placeholder="project-slug"
          onChange={e => setProjectDraft(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') setProject(projectDraft.trim()) }}
          onBlur={() => setProject(projectDraft.trim())}
        />
        <button className="ghost" onClick={async () => { await logout(); setProjects([]); setProject(''); clearDashboardState(); setSession(s => (s ? { ...s, authenticated: false } : s)) }}>Log out</button>
      </header>

      {view === 'about' && (
        <LandingView onTryDemo={() => { setProject(DEMO_PROJECT_SLUG); setView('dashboard') }} />
      )}
      {view !== 'about' && (<>
      {projectsError && <div className="error">Failed to load projects: {projectsError}</div>}
      {!projectsError && projects.length === 0 && (
        <div className="panel empty">
          No projects yet — run the CLI with <code>--push</code> to record a run.
        </div>
      )}

      <ProjectPicker projects={projects} selected={project} onSelect={setProject} />

      {/* keyed by project: nothing typed, selected or loaded for one project survives into another */}
      {view === 'coverage' && project && <CoverageView key={project} project={project} />}
      {view === 'flaky' && project && <FlakyView key={project} project={project} />}
      {view === 'admin' && (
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
        />
      )}

      <IgnoresPanel ignores={ignores} onRemove={handleUnignore} />
      {project && <ProjectSettingsPanel key={`settings:${project}`} project={project} hasWebhook={projects.find(p => p.slug === project)?.hasSlackWebhook ?? false} onSaved={loadProjects} />}
      {project && <BranchCompare key={`branches:${project}`} project={project} />}
      {project && <DigestPanel key={`digest:${project}`} project={project} />}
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
