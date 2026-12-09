import { useEffect, useState } from 'react'
import { api, format, metricInfo, tapProfile } from './data'
import type { MetricsReport } from './data'
import './tap-charts.css'

type TapMetricKey = (typeof metricInfo)[number]['key']
type ReferenceMetric = {
  published: number[]
  cutoffs: { min: number; p05: number; p95: number; max: number }
  flag_sides: { low: boolean; high: boolean }
}

type TapReference = {
  profile: string
  vicinity_A: number
  n: number
  source_publication_doi: string
  metrics: Record<TapMetricKey, ReferenceMetric>
}

function binsFor(key: TapMetricKey, published: number[], thresholds: number[]) {
  const values = [...published, ...thresholds]
  const minimum = Math.min(...values)
  const maximum = Math.max(...values)
  const rawStep = (maximum - minimum) / 22 || 1
  const magnitude = 10 ** Math.floor(Math.log10(rawStep))
  const interval = [1, 2, 2.5, 5, 10].find(value => value * magnitude >= rawStep) ?? 10
  const step = key === 'Ltot' ? 1 : interval * magnitude
  const from = key === 'Ltot' ? minimum - .5 : Math.floor(minimum / step) * step
  const count = Math.max(1, Math.ceil((maximum - from) / step))
  const bins = Array<number>(count).fill(0)
  for (const value of published) {
    const index = Math.max(0, Math.min(count - 1, Math.floor((value - from) / step)))
    bins[index]++
  }
  return { bins, step, from, to: from + count * step }
}

function TapHistogram({ metric, reference, sample }: {
  metric: TapMetricKey; reference: ReferenceMetric; sample?: number
}) {
  const cutoffs = reference.cutoffs
  const red = [...(reference.flag_sides.low ? [cutoffs.min] : []), ...(reference.flag_sides.high ? [cutoffs.max] : [])]
  const amber = [...(reference.flag_sides.low ? [cutoffs.p05] : []), ...(reference.flag_sides.high ? [cutoffs.p95] : [])]
  const { bins, step, from, to } = binsFor(metric, reference.published, [...red, ...amber])
  const maxCount = Math.max(1, ...bins)
  const yStep = Math.ceil(maxCount / 30) * 10
  const yMax = yStep * 3
  const x = (value: number) => 100 * Math.min(1, Math.max(0, (value - from) / (to - from)))
  const discrete = metric === 'Ltot'
  const lastTick = discrete ? bins.length - 1 : bins.length
  const ticks = [...new Set(Array.from({ length: 5 }, (_, index) => Math.round(index * lastTick / 4)))]
  const beyond = sample === undefined ? '' : sample < from ? 'ниже диапазона диаграммы' : sample > to ? 'выше диапазона диаграммы' : ''

  return <div className="tap-histogram">
    <div className="tap-plot-summary">
      <span>Число моделей</span>
      {sample !== undefined && <span>Текущий результат <strong>{format(sample, discrete ? 0 : 4)}</strong>{beyond && ` · ${beyond}`}</span>}
    </div>
    <div className="tap-histogram-graph">
      <div className="tap-y-axis" aria-hidden="true">{[0, 1, 2, 3].map(tick => <span key={tick} style={{ bottom: `${tick / 3 * 100}%` }}>{tick * yStep}</span>)}</div>
      <div className="tap-plot" role="img" aria-label={`Опубликованное распределение ${metric} Oxford TAP2 и пороги флагов TAP`}>
        {[1, 2, 3].map(tick => <span className="tap-grid-line" key={tick} aria-hidden="true" style={{ bottom: `${tick / 3 * 100}%` }} />)}
        <div className="tap-bins" aria-hidden="true">
          {bins.map((count, index) => {
            const lower = from + index * step
            const range = discrete ? format(lower + .5, 0) : `${format(lower, 3)}–${format(lower + step, 3)}`
            return <div className="tap-bin" key={index} title={`${range} · Oxford TAP2 ${count}`}>
              <i className="tap-published-bar" style={{ height: `${count / yMax * 100}%` }} />
            </div>
          })}
        </div>
        {red.map((value, index) => <span key={index} className="tap-plot-marker tap-red-marker" style={{ left: `${x(value)}%` }} aria-hidden="true" />)}
        {amber.map((value, index) => <span key={index} className="tap-plot-marker tap-amber-marker" style={{ left: `${x(value)}%` }} aria-hidden="true" />)}
        {sample !== undefined && <span className="tap-plot-marker tap-sample-marker" style={{ left: `${x(sample)}%` }} aria-hidden="true" />}
      </div>
      <div className="tap-x-axis" aria-hidden="true">
        {ticks.map(index => {
          const value = from + (index + (discrete ? .5 : 0)) * step
          const edge = index === 0 ? ' tap-tick-start' : index === lastTick ? ' tap-tick-end' : ''
          return <span key={index} className={`tap-x-tick${edge}`} style={{ left: `${x(value)}%` }}>{format(value, discrete ? 0 : 3)}</span>
        })}
      </div>
    </div>
    <div className="tap-histogram-legend">
      <span><i className="tap-published-bar" /> Опубликовано Oxford TAP2</span>
      <span><i className="tap-legend-line tap-amber-marker" /> <i className="tap-legend-line tap-red-marker" /> Пороги флагов TAP</span>
      {sample !== undefined && <span><i className="tap-legend-line tap-sample-marker" /> Текущий результат</span>}
    </div>
  </div>
}

type ReferenceState = { reference?: TapReference; error?: string }

export function TapCharts({ report }: { report: MetricsReport }) {
  const [state, setState] = useState<ReferenceState>()
  const [retry, setRetry] = useState(0)
  const [metric, setMetric] = useState<TapMetricKey>('Ltot')

  useEffect(() => {
    const abort = new AbortController()
    api(`api/tap/reference/${tapProfile}`, { signal: abort.signal })
      .then(response => response.json() as Promise<TapReference>)
      .then(reference => { if (!abort.signal.aborted) setState({ reference }) })
      .catch(reason => {
        if (!abort.signal.aborted) setState({ error: reason instanceof Error ? reason.message : 'Попробуйте повторить запрос.' })
      })
    return () => abort.abort()
  }, [retry])

  const reference = state?.reference
  const sameProfile = reference !== undefined && reference.profile === report.profile && reference.vicinity_A === report.vicinity_A
  const sample = sameProfile ? report.metrics[metric] : undefined

  return <section id="tap-charts" className="panel tap-charts" aria-labelledby="tap-charts-title">
    <div className="panel-heading">
      <div><h2 id="tap-charts-title">Диаграммы TAP</h2>
        {reference && <p>{reference.n} моделей клинических антител · Oxford TAP2, CST Run1 (2024) · DAP · {reference.vicinity_A.toLocaleString('ru-RU', { minimumFractionDigits: 1 })} Å</p>}
      </div>
    </div>
    {state?.error && <div className="tap-chart-status" role="alert"><p>Не удалось загрузить референс Oxford TAP2. {state.error}</p>
      <button type="button" className="quiet-button" onClick={() => { setState(undefined); setRetry(value => value + 1) }}>Повторить</button>
    </div>}
    {!state && <p className="tap-chart-status" role="status">Загрузка референса Oxford TAP2…</p>}
    {reference && <div className="tap-charts-body">
      <div className="tap-metric-tabs mode-tabs" role="group" aria-label="Метрика распределения">
        {metricInfo.map(({ key, label }) => <button type="button" key={key} aria-pressed={metric === key} title={label} onClick={() => setMetric(key)}>{key}</button>)}
      </div>
      <TapHistogram metric={metric} reference={reference.metrics[metric]} sample={sample} />
      {!sameProfile && <p className="tap-chart-note">Диаграмма показывает референс действующего профиля. Значения архивного расчёта приведены выше.</p>}
      <p className="tap-chart-sources">
        <a href={`https://doi.org/${reference.source_publication_doi}`} target="_blank" rel="noreferrer">Публикация и исходные баллы Oxford TAP2</a>
      </p>
    </div>}
  </section>
}
