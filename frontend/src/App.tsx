import { useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent, MouseEvent } from 'react'
import { api, jobStatus, parseResidues } from './data'
import type { Job, MetricsReport } from './data'
import { JobArchive } from './JobArchive'
import type { ArchiveJob } from './JobArchive'
import { Results } from './Results'
import type { Result } from './Results'

const demo = {
  label: 'Контрольный образец',
  fileBase: 'api/example/',
  files: ['fv.pdb', 'metrics.json', 'residues.csv'],
}

type Source = { label: string; fileBase: string; files: string[] }
type View = 'result' | 'archive'
type Route = { view: View; jobId: string | null }
type Submission = { job_id: string; jobs?: Pick<Job, 'job_id' | 'name' | 'status'>[] }

function message(reason: unknown) {
  return reason instanceof Error ? reason.message : 'Попробуйте повторить запрос.'
}

function readRoute(): Route {
  const params = new URLSearchParams(window.location.search)
  return { view: params.get('view') === 'archive' ? 'archive' : 'result', jobId: params.get('job') }
}

function routeUrl({ view, jobId }: Route) {
  const url = new URL(window.location.href)
  if (jobId) url.searchParams.set('job', jobId)
  else url.searchParams.delete('job')
  if (view === 'archive') url.searchParams.set('view', 'archive')
  else url.searchParams.delete('view')
  url.hash = ''
  return url
}

export default function App() {
  const [route, setRoute] = useState(readRoute)
  const { view, jobId } = route
  const [result, setResult] = useState<Result | null>(null)
  const [resultError, setResultError] = useState('')
  const [resultRevision, setResultRevision] = useState(0)
  const [job, setJob] = useState<Job | null>(null)
  const [jobError, setJobError] = useState('')
  const [formError, setFormError] = useState('')
  const [pollRevision, setPollRevision] = useState(0)
  const [archiveRevision, setArchiveRevision] = useState(0)
  const [batchCount, setBatchCount] = useState(0)
  const [submitting, setSubmitting] = useState(false)
  const [formOpen, setFormOpen] = useState(false)
  const [entryMode, setEntryMode] = useState<'sequence' | 'file'>('file')
  const [fileName, setFileName] = useState('')
  const formSection = useRef<HTMLElement>(null)
  const activeJob = job?.job_id === jobId ? job : null
  const source = useMemo<Source | null>(() => {
    if (view !== 'result') return null
    if (!jobId) return demo
    if (activeJob?.status !== 'succeeded') return null
    return { label: activeJob.name, fileBase: `api/jobs/${encodeURIComponent(jobId)}/files/`, files: activeJob.files }
  }, [view, jobId, activeJob])

  useEffect(() => {
    const sync = () => setRoute(readRoute())
    window.addEventListener('popstate', sync)
    return () => window.removeEventListener('popstate', sync)
  }, [])

  useEffect(() => {
    setResult(null)
    setResultError('')
    if (!source) return
    const controller = new AbortController()
    Promise.all([
      api(source.fileBase + 'metrics.json', { signal: controller.signal }).then(response => response.json() as Promise<MetricsReport>),
      api(source.fileBase + 'residues.csv', { signal: controller.signal }).then(response => response.text()),
    ]).then(([report, csv]) => {
      if (controller.signal.aborted) return
      const residues = parseResidues(csv)
      if (report.residues !== residues.length) throw new Error('Число остатков в JSON и CSV различается.')
      setResult({ report, residues, fileBase: source.fileBase, files: source.files })
    }).catch(reason => { if (!controller.signal.aborted) setResultError(message(reason)) })
    return () => controller.abort()
  }, [source, resultRevision])

  useEffect(() => {
    setJobError('')
    if (view !== 'result' || !jobId) return
    const controller = new AbortController()
    const jobBase = `api/jobs/${encodeURIComponent(jobId)}`
    let timer: ReturnType<typeof setTimeout>
    async function poll() {
      try {
        const next = await api(jobBase, { signal: controller.signal }).then(response => response.json() as Promise<Job>)
        if (controller.signal.aborted) return
        setJobError('')
        setJob(next)
        if (next.status === 'queued' || next.status === 'running') {
          timer = setTimeout(() => void poll(), 900)
        }
      } catch (reason) {
        if (!controller.signal.aborted) {
          setJob(current => current?.job_id === jobId ? null : current)
          setJobError(message(reason))
        }
      }
    }
    void poll()
    return () => { clearTimeout(timer); controller.abort() }
  }, [jobId, view, pollRevision])

  function navigate(next: Route) {
    const url = routeUrl(next)
    if (url.href !== window.location.href) window.history.pushState(null, '', url)
    setRoute(next)
  }

  function switchView(event: MouseEvent<HTMLAnchorElement>, next: View) {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    navigate({ view: next, jobId })
    window.scrollTo(0, 0)
  }

  function openJob(archived: ArchiveJob) {
    navigate({ view: 'result', jobId: archived.job_id })
    window.scrollTo(0, 0)
  }

  function unlinkJob(deletedId: string) {
    setJob(current => current?.job_id === deletedId ? null : current)
    const currentRoute = readRoute()
    if (currentRoute.jobId !== deletedId) return
    const next = { ...currentRoute, jobId: null }
    window.history.replaceState(null, '', routeUrl(next))
    setRoute(next)
  }

  function archiveDeleted(deletedId: string | null) {
    setBatchCount(0)
    if (deletedId) {
      unlinkJob(deletedId)
      return
    }
    const currentId = readRoute().jobId
    if (!currentId) return
    void fetch(`api/jobs/${encodeURIComponent(currentId)}`, { cache: 'no-store' })
      .then(response => { if (response.status === 404) unlinkJob(currentId) })
      .catch(() => {})
  }

  function showForm() {
    setFormOpen(true)
    requestAnimationFrame(() => formSection.current?.scrollIntoView({ block: 'start' }))
  }

  function showDemo() {
    navigate({ view: 'result', jobId: null })
    window.scrollTo(0, 0)
  }

  async function createJob(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    setSubmitting(true)
    setFormError('')
    try {
      const { job_id, jobs } = await api('api/jobs', { method: 'POST', body: data }).then(response => response.json() as Promise<Submission>)
      if (jobs && jobs.length > 1) {
        setBatchCount(jobs.length)
        setArchiveRevision(revision => revision + 1)
        navigate({ view: 'archive', jobId: null })
      } else {
        setJob({ job_id, status: 'queued', name: jobs?.[0]?.name || String(data.get('sample_name') || fileName || 'VH / VL'), files: [] })
        setBatchCount(0)
        navigate({ view: 'result', jobId: job_id })
      }
      setFormOpen(false)
      setFileName('')
      window.scrollTo(0, 0)
    } catch (reason) {
      setFormError(message(reason))
    } finally {
      setSubmitting(false)
    }
  }

  return <div className="app-shell">
    <a className="skip-link" href="#result">{view === 'archive' ? 'К архиву' : 'К результату'}</a>
    <aside className="sidebar">
      <a className="brand" href={routeUrl({ view: 'result', jobId }).href} onClick={event => switchView(event, 'result')} aria-label="local TAP · анализ антител">
        <span className="brand-mark" aria-hidden="true"><i /><i /><i /></span>
        <span><strong>local TAP</strong><small>Анализ антител</small></span>
      </a>
      <nav className="site-nav" aria-label="Разделы local TAP">
        <a className={view === 'result' ? 'sidebar-active' : undefined} aria-current={view === 'result' ? 'page' : undefined}
          href={routeUrl({ view: 'result', jobId }).href} onClick={event => switchView(event, 'result')}>Результат анализа</a>
        <a className={view === 'archive' ? 'sidebar-active' : undefined} aria-current={view === 'archive' ? 'page' : undefined}
          href={routeUrl({ view: 'archive', jobId }).href} onClick={event => switchView(event, 'archive')}>Архив задач</a>
        {view === 'result' && source && <><a href="#structure">3D-структура</a><a href="#tap-charts">Диаграммы TAP</a><a href="#sequence">Последовательности</a></>}
      </nav>
      <div className="sidebar-footer">
        <button className="example-button" type="button" onClick={showDemo}>Контрольный пример</button>
        <span className="local-label"><span />Локальный режим</span>
      </div>
    </aside>

    <main id="result" className="workspace">
      <header className="workspace-heading">
        <div><p className="workspace-tag">Локальный TAP анализ антител</p><h1>{view === 'archive' ? 'Архив задач' : source?.label ?? activeJob?.name ?? 'Результат расчёта'}</h1></div>
        <button className="primary-button" type="button" aria-expanded={formOpen} aria-controls="new-analysis"
          onClick={() => {
            if (!formOpen) return showForm()
            setFormOpen(false)
            setFileName('')
            setFormError('')
          }}>
          {formOpen ? 'Свернуть форму' : <><span aria-hidden="true">+</span> Новый расчёт</>}
        </button>
      </header>

      {formOpen && <section className="panel submission-panel" id="new-analysis" ref={formSection}>
        <div className="panel-heading"><div><h2>Новый расчёт</h2><p>Загрузите PDB, FASTA с одним или несколькими клонами либо введите пару VH/VL.</p></div></div>
        <div className="entry-tabs" aria-label="Формат входных данных">
          <button type="button" aria-pressed={entryMode === 'file'} onClick={() => setEntryMode('file')}>PDB или FASTA</button>
          <button type="button" aria-pressed={entryMode === 'sequence'} onClick={() => { setEntryMode('sequence'); setFileName('') }}>VH / VL</button>
        </div>
        <form onSubmit={createJob}>
          {entryMode === 'file' ? <>
            <label className="file-entry">
              <span><strong>{fileName || 'Файл антител'}</strong><small>PDB с цепями H и L в нумерации IMGT или FASTA</small></span>
              <input name="file" type="file" accept=".pdb,.ent,.fasta,.fa,.faa,.fas" required onChange={event => { setFileName(event.target.files?.[0]?.name ?? ''); setFormError('') }} />
            </label>
            <details className="fasta-format">
              <summary>Формат FASTA для нескольких клонов</summary>
              <p>У каждого клона свой заголовок. После последовательности VH поставьте двоеточие и на следующей строке укажите VL. Имена заданий берутся из заголовков.</p>
              <pre>{'>clone_name\nVH_SEQUENCE:\nVL_SEQUENCE\n>clone_name2\nVH_SEQUENCE_2:\nVL_SEQUENCE_2'}</pre>
              <p>Для одной пары используйте также обычный FASTA с записями <code>&gt;H</code> и <code>&gt;L</code>.</p>
            </details>
          </> : <div className="sequence-fields">
            <label>Тяжёлая цепь VH<textarea name="vh" spellCheck={false} required rows={4} /></label>
            <label>Лёгкая цепь VL<textarea name="vl" spellCheck={false} required rows={4} /></label>
          </div>}
          <div className="form-footer">
            <label>Название одиночного образца<input type="text" name="sample_name" maxLength={100} placeholder="Необязательно" /></label>
            <button className="primary-button" type="submit" disabled={submitting}>{submitting ? 'Отправка…' : 'Поставить в очередь'}</button>
          </div>
          {formError && <p className="notice-message form-error" role="alert">{formError}</p>}
        </form>
      </section>}

      {view === 'archive' ? <>
        {batchCount > 1 && <p className="job-status status-queued" role="status">Заданий добавлено в очередь — {batchCount}</p>}
        <JobArchive onOpen={openJob} onDelete={archiveDeleted} revision={archiveRevision} />
      </> : <>
        <div className="status-region" aria-live="polite">
        {activeJob && <div className={`job-status status-${activeJob.status}`}><span className="status-dot" />
          <div><strong>{jobStatus[activeJob.status]}</strong><span> {activeJob.name && `· ${activeJob.name}`}</span>{activeJob.error && <p>{activeJob.error}</p>}</div>
        </div>}
        {jobError && <div className="notice-message" role="alert">{jobError}
          {jobId && !formOpen && <button className="quiet-button" type="button" onClick={() => setPollRevision(revision => revision + 1)}>Проверить статус</button>}
        </div>}
      </div>
        {resultError && <div className="panel result-state" role="alert"><h2>Результат не загрузился</h2><p>{resultError}</p><button className="quiet-button" type="button" onClick={() => setResultRevision(revision => revision + 1)}>Повторить</button></div>}
        {source && result?.fileBase !== source.fileBase && !resultError && <div className="panel result-state" role="status"><p>Читаю отчёт и данные по остаткам…</p></div>}
        {jobId && !activeJob && !jobError && <div className="panel result-state" role="status"><p>Загружаю задание…</p></div>}
        {result && result.fileBase === source?.fileBase && <Results key={result.fileBase} result={result} />}
      </>}
    </main>
  </div>
}
