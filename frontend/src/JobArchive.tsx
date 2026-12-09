import { useEffect, useRef, useState } from 'react'
import { api, jobStatus, tapProfile } from './data'
import type { Job } from './data'
import './job-archive.css'

export type ArchiveJob = {
  job_id: string
  name: string
  status: Job['status']
  profile: string
  error?: string | null
  kind: 'pdb' | 'fasta'
  created_at: string
  updated_at: string
}

type ArchivePage = { jobs: ArchiveJob[]; next_before: number | null }
type ArchivePosition = { revision: number; before: number | null }
type ArchiveRemoval = { job: ArchiveJob | null }

const dateFormat = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'short', timeStyle: 'short' })

function archiveDate(timestamp: string) {
  const iso = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(timestamp)
    ? `${timestamp.replace(' ', 'T')}Z`
    : timestamp
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? null : { iso, label: dateFormat.format(date) }
}

function isActive(job: ArchiveJob) {
  return job.status === 'queued' || job.status === 'running'
}

export function JobArchive({ onOpen, onDelete, revision }: {
  onOpen: (job: ArchiveJob) => void
  onDelete?: (jobId: string | null) => void
  revision: number
}) {
  const [navigation, setNavigation] = useState({ revision, cursors: [null] as (number | null)[] })
  const [page, setPage] = useState<(ArchivePage & ArchivePosition) | null>(null)
  const [failure, setFailure] = useState<(ArchivePosition & { message: string }) | null>(null)
  const [refresh, setRefresh] = useState(0)
  const [removal, setRemoval] = useState<ArchiveRemoval | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [removalError, setRemovalError] = useState('')
  const [notice, setNotice] = useState('')
  const dialogRef = useRef<HTMLDialogElement>(null)
  const refreshButton = useRef<HTMLButtonElement>(null)
  const cursors = navigation.revision === revision ? navigation.cursors : [null]
  const before = cursors.at(-1) ?? null
  const current = page?.before === before && page.revision === revision ? page : null
  const error = failure?.before === before && failure.revision === revision ? failure.message : null

  useEffect(() => {
    if (deleting) return
    const controller = new AbortController()
    const path = before === null ? 'api/jobs' : `api/jobs?before=${before}`
    let timer: ReturnType<typeof setTimeout> | undefined

    async function load() {
      try {
        const response = await api(path, { signal: controller.signal, cache: 'no-store' })
        const next = await response.json() as ArchivePage
        if (controller.signal.aborted) return
        if (before !== null && next.jobs.length === 0) {
          setNavigation({ revision, cursors: [null] })
          return
        }
        setPage({ ...next, before, revision })
        setFailure(null)
        const active = next.jobs.some(isActive)
        if (active || before === null) timer = setTimeout(() => void load(), active ? 1800 : 6000)
      } catch (reason) {
        if (controller.signal.aborted) return
        setFailure({ before, revision, message: reason instanceof Error ? reason.message : 'Попробуйте обновить архив.' })
        timer = setTimeout(() => void load(), 4000)
      }
    }

    void load()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [before, revision, refresh, deleting])

  useEffect(() => {
    const dialog = dialogRef.current
    if (removal && dialog && !dialog.open) dialog.showModal()
  }, [removal])

  function promptRemoval(job: ArchiveJob | null) {
    setRemovalError('')
    setRemoval({ job })
  }

  function closeRemoval() {
    dialogRef.current?.close()
    setRemoval(null)
  }

  async function remove() {
    if (!removal || deleting) return
    const job = removal.job
    setDeleting(true)
    setRemovalError('')
    setNotice('')
    try {
      const path = job ? `api/jobs/${encodeURIComponent(job.job_id)}` : 'api/jobs'
      const response = await api(path, { method: 'DELETE' })
      const { deleted } = job ? { deleted: 1 } : await response.json() as { deleted: number }
      if (deleted > 0) {
        setPage(null)
        onDelete?.(job?.job_id ?? null)
      }
      if (!job) setNavigation({ revision, cursors: [null] })
      setNotice(job ? `Задача «${job.name}» удалена.` : deleted ? `Удалено задач — ${deleted}.` : 'В архиве нет завершённых задач для очистки.')
      closeRemoval()
      refreshButton.current?.focus()
    } catch (reason) {
      setRemovalError(reason instanceof Error ? reason.message : 'Не удалось удалить задачи.')
    } finally {
      setDeleting(false)
      setRefresh(value => value + 1)
    }
  }

  const pending = current?.jobs.filter(isActive).length ?? 0
  const canClear = current && (pending < current.jobs.length || current.next_before !== null || before !== null)

  return <section className="panel job-archive" id="job-archive" aria-label="Сохранённые задания">
    <div className="job-archive-toolbar">
      <span className="job-archive-activity" aria-live="polite">
        {pending > 0 ? `В очереди или в работе на этой странице · ${pending}` : 'Сначала новые'}
      </span>
      <div className="job-archive-actions">
        <button className="quiet-button" type="button" ref={refreshButton} onClick={() => setRefresh(value => value + 1)}>Обновить</button>
        <button className="quiet-button job-archive-danger" type="button" disabled={!canClear} onClick={() => promptRemoval(null)}>Очистить архив</button>
      </div>
    </div>
    {notice && <p className="job-archive-notice" role="status">{notice}</p>}
    {error && <p className="job-archive-error" role="alert">Не удалось загрузить архив. {error}</p>}
    {!current && !error && <p className="job-archive-empty" role="status">Загрузка архива…</p>}
    {current?.jobs.length === 0 && <p className="job-archive-empty">В архиве пока нет заданий.</p>}
    {current && current.jobs.length > 0 && <ul className="job-archive-list">
      {current.jobs.map(job => {
        const created = archiveDate(job.created_at)
        const updated = archiveDate(job.updated_at)
        return <li className="job-archive-row" key={job.job_id} data-job-id={job.job_id} data-job-status={job.status}>
          <div className="job-archive-info">
            <strong className="job-archive-name">{job.name}</strong>
            <div className="job-archive-meta">
              {created && <time dateTime={created.iso} title={updated && updated.iso !== created.iso ? `Обновлено ${updated.label}` : 'Дата создания'}>{created.label}</time>}
              <span>{job.kind === 'pdb' ? 'PDB' : 'FASTA'}</span>
              <span title={job.profile}>{job.profile === tapProfile ? 'DAP · 4,0 Å' : job.profile}</span>
            </div>
            {job.error && <p className="job-archive-row-error">{job.error}</p>}
          </div>
          <div className="job-archive-actions">
            <span className={`job-archive-tag job-archive-tag-${job.status}`}>{jobStatus[job.status]}</span>
            {job.status === 'succeeded' && <button className="quiet-button job-archive-open" type="button" aria-label={`Открыть результат ${job.name}`} onClick={() => onOpen(job)}>Открыть</button>}
            {!isActive(job) && <button className="quiet-button job-archive-danger" type="button" aria-label={`Удалить задачу ${job.name}`} onClick={() => promptRemoval(job)}>Удалить</button>}
          </div>
        </li>
      })}
    </ul>}
    {current && (cursors.length > 1 || current.next_before !== null) && <nav className="job-archive-pagination" aria-label="Страницы архива">
      <button className="quiet-button" type="button" disabled={cursors.length === 1}
        onClick={() => setNavigation({ revision, cursors: cursors.slice(0, -1) })}>Предыдущая</button>
      <span>Страница {cursors.length}</span>
      <button className="quiet-button" type="button" disabled={current.next_before === null}
        onClick={() => setNavigation({ revision, cursors: [...cursors, current.next_before] })}>Следующая</button>
    </nav>}
    {removal && <dialog className="job-archive-dialog" ref={dialogRef} aria-labelledby="archive-remove-title" aria-describedby="archive-remove-details"
      onCancel={event => { event.preventDefault(); if (!deleting) closeRemoval() }}>
      <h2 id="archive-remove-title">{removal.job ? 'Удалить задачу?' : 'Очистить архив?'}</h2>
      <p id="archive-remove-details">{removal.job
        ? <>Задача <strong>«{removal.job.name}»</strong>, её исходный файл и результаты будут удалены из local TAP.</>
        : <>Из local TAP будут удалены завершённые, ошибочные и прерванные задачи со всех страниц архива вместе с исходными файлами и результатами. Задания в очереди и в работе сохранятся.</>}
      </p>
      {removalError && <p className="job-archive-row-error" role="alert">{removalError}</p>}
      <div className="job-archive-dialog-actions">
        <button className="quiet-button" type="button" autoFocus disabled={deleting} onClick={closeRemoval}>Отмена</button>
        <button className="quiet-button job-archive-danger job-archive-confirm" type="button" disabled={deleting} onClick={() => void remove()}>
          {deleting ? 'Удаление…' : removal.job ? 'Удалить задачу' : 'Очистить архив'}
        </button>
      </div>
    </dialog>}
  </section>
}
