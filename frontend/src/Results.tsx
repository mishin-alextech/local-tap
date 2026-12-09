import { Component, lazy, Suspense, useMemo, useState } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'
import type { MeasurementState, ViewerMode } from './MolViewer'
import { aminoAcids, contributionField, flagLabel, format, isContribution, metricInfo, modeAvailable, tapProfile } from './data'
import type { MetricsReport, Residue } from './data'
import { defaultQualityThresholds, qualityColors, qualitySlider } from './model-quality'
import type { QualityThresholds } from './model-quality'
import { TapCharts } from './TapCharts'

const MolViewer = lazy(() => import('./MolViewer'))

export type Result = {
  report: MetricsReport
  residues: Residue[]
  fileBase: string
  files: string[]
}

const viewerModes = [
  { value: 'chains', label: 'Цепи' }, { value: 'cdr', label: 'CDR' },
  { value: 'hydrophobicity', label: 'Гидрофобность' }, { value: 'charge', label: 'Заряд' },
  { value: 'psh', label: 'PSH' }, { value: 'ppc', label: 'PPC' },
  { value: 'pnc', label: 'PNC' }, { value: 'surface', label: 'SFvCSP' },
  { value: 'quality', label: 'Качество модели' },
] as const

const colors = {
  heavy: '#FF9698', light: '#64CCF8', cdr: '#C568C1', framework: '#D4D4D4', neutral: '#FFFFFF',
  positive: '#FF6E67', histidine: '#FFB2AE', negative: '#6887FF',
  hydrophobicity: ['#6887FF', '#A6BAFF', '#E4E3E6', '#FFB2AE', '#FF6E67'],
}

const chainIds = ['H', 'L'] as const
const cdrIds = ['H1', 'H2', 'H3', 'L1', 'L2', 'L3']
const downloads = [
  { file: 'fv.pdb', label: 'PDB' }, { file: 'metrics.json', label: 'JSON' }, { file: 'residues.csv', label: 'CSV' },
]

function legendDot(color: string, label: string) {
  return <span className="legend-item" key={label}><span className="legend-dot" style={{ backgroundColor: color }} />{label}</span>
}

type ChargeFilter = 'all' | 'positive' | 'negative'

function ModelQualityControls({ residues, thresholds, onChange }: {
  residues: Residue[]; thresholds: QualityThresholds; onChange: (thresholds: QualityThresholds) => void
}) {
  const { lower, upper } = thresholds
  const lowerText = `${format(lower, 1)} Å`
  const upperText = `${format(upper, 1)} Å`
  const sliderMaximum = residues.reduce((maximum, residue) => Math.max(maximum, Math.ceil(residue.modelError ?? 0)), qualitySlider.max)

  return <div className="model-quality-controls">
    <div className="model-quality-thresholds" role="group" aria-label="Пороги оценки ошибки ABodyBuilder2">
      <div className="model-quality-threshold">
        <label htmlFor="quality-lower-threshold">Нижний порог</label><strong aria-hidden="true">{lowerText}</strong>
        <input id="quality-lower-threshold" type="range" min={qualitySlider.min} max={upper} step={qualitySlider.step} value={lower}
          aria-valuetext={lowerText} onChange={event => onChange({ ...thresholds, lower: event.currentTarget.valueAsNumber })} />
      </div>
      <div className="model-quality-threshold">
        <label htmlFor="quality-upper-threshold">Верхний порог</label><strong aria-hidden="true">{upperText}</strong>
        <input id="quality-upper-threshold" type="range" min={lower} max={sliderMaximum} step={qualitySlider.step} value={upper}
          aria-valuetext={upperText} onChange={event => onChange({ ...thresholds, upper: event.currentTarget.valueAsNumber })} />
      </div>
    </div>
    <div className="legend model-quality-legend">
      <span className="legend-context">Оценка ошибки ABodyBuilder2</span>
      {legendDot(qualityColors.low, `≤ ${lowerText}`)}
      {lower < upper && legendDot(qualityColors.medium, `> ${format(lower, 1)} и ≤ ${upperText}`)}
      {legendDot(qualityColors.high, `> ${upperText}`)}
      {residues.some(residue => residue.modelError === undefined) && legendDot(qualityColors.missing, 'Нет оценки')}
    </div>
  </div>
}

function Legend({ mode, residues, chargeFilter, radius, nominal }: {
  mode: ViewerMode; residues: Residue[]; chargeFilter: ChargeFilter; radius: number; nominal: boolean
}) {
  if (isContribution(mode)) {
    const maximum = Math.max(0, ...residues.map(residue => residue[contributionField[mode]] ?? 0))
    if (!maximum) return <div className="legend">Все вклады в {mode.toUpperCase()} равны 0</div>
    return <div className="legend contribution-legend"><span>Вклад в {mode.toUpperCase()}</span><span>0</span><span className="legend-gradient" /><span>{format(maximum, 4)}</span></div>
  }
  let items: ReactNode[]
  if (mode === 'chains') items = [legendDot(colors.heavy, 'VH · тяжёлая'), legendDot(colors.light, 'VL · лёгкая')]
  else if (mode === 'cdr') items = [legendDot(colors.cdr, 'CDR'), legendDot(colors.framework, 'Каркас')]
  else if (mode === 'hydrophobicity') {
    items = colors.hydrophobicity.map((color, index) => legendDot(color, ['1,0–1,2', '1,2–1,4', '1,4–1,6', '1,6–1,8', '1,8–2,0'][index]))
    items.push(legendDot(colors.neutral, 'Вне окрестности'))
  } else {
    const context = mode === 'surface'
      ? `${nominal ? 'Номинальный' : 'Эффективный'} заряд поверхности`
      : `Номинальный заряд · окрестность CDR ${format(radius, 1)} Å`
    items = [<span className="legend-context" key="context">{context}</span>]
    if (mode === 'surface' || chargeFilter !== 'negative') items.push(legendDot(colors.positive, '+1'), legendDot(colors.histidine, '+0,1'))
    if (mode === 'surface' || chargeFilter !== 'positive') items.push(legendDot(colors.negative, '−1'))
    items.push(legendDot(colors.neutral, 'Прочие остатки'))
  }
  return <div className="legend">{items}</div>
}

class ViewerBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    if (this.state.failed) return <div className="viewer-message">Модуль Mol* недоступен. Выберите остаток в последовательности или скачайте PDB.</div>
    return this.props.children
  }
}

const frameworkRegions = [
  [1, 26, 'FR1'], [39, 55, 'FR2'], [66, 104, 'FR3'], [118, 128, 'FR4'],
] as const

function residueRegion(residue: Residue) {
  if (residue.cdr) return `CDR ${residue.chain}${residue.cdr}`
  return frameworkRegions.find(([start, end]) => residue.number >= start && residue.number <= end)?.[2] ?? 'FR'
}

function ResidueDetails({ residue, report }: { residue?: Residue; report: MetricsReport }) {
  return <aside className="panel residue-detail" aria-labelledby="residue-detail-title">
    <div className="panel-heading"><h2 id="residue-detail-title">Остаток</h2><span className="metadata-label">IMGT</span></div>
    {residue ? <>
      <div className="amino-heading">
        <span className={`amino-badge chain-${residue.chain.toLowerCase()}`}>{residue.aa}</span>
        <div><strong>{aminoAcids[residue.aa] ?? residue.aa}</strong><span className="residue-identifier">{residue.key} · {residueRegion(residue)}</span></div>
      </div>
      <div className="residue-tags">
        {residue.surface && <span>Поверхность</span>}
        {residue.vicinity && <span>Окрестность CDR</span>}
        {residue.saltBridge && <span>Солевой мостик</span>}
      </div>
      <dl className="detail-list">
        {residue.modelError !== undefined && <div><dt>Оценка ошибки ABodyBuilder2</dt><dd className="model-error-value">{format(residue.modelError)} Å</dd></div>}
        <div><dt>Контактная площадь боковой цепи</dt><dd>{format(residue.sideContact)} Å²</dd></div>
        <div><dt>Отн. контактная площадь боковой цепи</dt><dd>{format(residue.relativeContact)} %</dd></div>
        <div><dt>Гидрофобность</dt><dd>{format(residue.hydrophobicity, 3)}</dd></div>
        <div><dt>Гидрофобность для PSH</dt><dd>{format(residue.hydrophobicityPsh, 3)}</dd></div>
        <div><dt>Номинальный заряд</dt><dd>{format(residue.charge, 3)}</dd></div>
        <div><dt>Заряд для PPC / PNC</dt><dd>{format(residue.patchCharge ?? residue.effectiveCharge, 3)}</dd></div>
        <div><dt>Заряд для SFvCSP</dt><dd>{format(residue.surfaceCharge ?? residue.effectiveCharge, 3)}</dd></div>
      </dl>
      <div className="residue-contributions">
        <h3>Вклады в метрики</h3>
        <dl>
          <div><dt>PSH</dt><dd>{format(residue.pshContribution, 4)}</dd></div>
          <div><dt>PPC</dt><dd>{format(residue.ppcContribution, 4)}</dd></div>
          <div><dt>PNC</dt><dd>{format(residue.pncContribution, 4)}</dd></div>
        </dl>
      </div>
    </> : <p className="empty-detail">Выберите остаток на 3D-модели или в последовательности.</p>}
    {!residue && <dl className="overview-chips" aria-label="Число остатков по петлям CDR">{cdrIds.map(id => <div key={id}><dt>CDR {id}</dt><dd>{report.cdr_lengths[id] ?? '—'}</dd></div>)}</dl>}
  </aside>
}

function SequenceStrip({ chain, residues, selectedKeys, matches, measuring, disabled, onSelect }: {
  chain: (typeof chainIds)[number]; residues: Residue[]; selectedKeys: string[]; matches: Set<string> | null; onSelect: (key: string) => void
  measuring: boolean; disabled: boolean
}) {
  function keyboardSelect(event: KeyboardEvent<HTMLButtonElement>) {
    const next = event.key === 'ArrowLeft' ? event.currentTarget.previousElementSibling
      : event.key === 'ArrowRight' ? event.currentTarget.nextElementSibling : null
    if (!(next instanceof HTMLButtonElement) || !next.dataset.residueKey || next.disabled) return
    event.preventDefault()
    next.focus()
    if (!measuring) onSelect(next.dataset.residueKey)
  }

  return <div className="sequence-row">
    <div className={`chain-heading chain-${chain.toLowerCase()}`}><strong>V{chain}</strong><span>{residues.length} ост.</span></div>
    <div className="sequence-strip" role="group" aria-label={`Аминокислоты цепи ${chain}`}>
      {residues.map(residue => <button type="button" className={`sequence-card${residue.cdr ? ' cdr-card' : ''}${matches?.has(residue.key) ? ' search-match' : ''}`}
        key={residue.key} data-residue-key={residue.key} aria-pressed={selectedKeys.includes(residue.key)} disabled={disabled}
        aria-label={`${residue.key} ${aminoAcids[residue.aa] ?? residue.aa}`} onClick={() => onSelect(residue.key)} onKeyDown={keyboardSelect}>
        <span>{residue.imgt}</span><strong>{residue.aa}</strong><small>{format(residue.relativeContact, 0)}%</small>
      </button>)}
    </div>
  </div>
}

function SequenceMeasurement({ measurement }: { measurement: MeasurementState | null }) {
  let text: ReactNode = 'Выберите первый остаток.'
  if (!measurement) {
    text = 'Подготовка режима измерения…'
  } else if (measurement.kind !== 'residues') {
    text = 'Нажмите карточку, чтобы измерить расстояние между остатками.'
  } else if (measurement.distance !== undefined) {
    text = <>{measurement.first} и {measurement.second} · <strong>{format(measurement.distance)} Å</strong></>
  } else if (measurement.first) {
    text = <>Первый остаток <strong>{measurement.first}</strong>. Выберите второй.</>
  }

  return <div className="sequence-measurement" role="status">
    <span>{text}</span>
    <a href="#structure">Открыть 3D-модель</a>
  </div>
}

function matchesQuery(residue: Residue, query: string) {
  if (/^[A-Z](?:[\s,;/]+[A-Z])*$/.test(query)) return query.split(/[\s,;/]+/).includes(residue.aa)
  return residue.key.includes(query.replace(/\s/g, '')) || aminoAcids[residue.aa]?.toUpperCase().includes(query)
}

function ChargeHelp({ nominal }: { nominal: boolean }) {
  return <details className="metric-help">
    <summary>Как рассчитываются PPC, PNC и SFvCSP?</summary>
    <div>
      <p><strong>Заряд.</strong> Окраска показывает номинальные заряды остатков в окрестности CDR. У лизина и аргинина +1, у гистидина +0,1, у аспартата и глутамата −1.</p>
      <p><strong>PPC и PNC.</strong> Для пары положительных (PPC) или отрицательных (PNC) остатков в окрестности CDR вклад равен 2qᵢqⱼ/d². Здесь d — наименьшее расстояние между тяжёлыми атомами двух остатков. Учитываются пары ближе 7,5 Å. {nominal ? 'Используются номинальные заряды, включая остатки в солевых мостиках.' : 'Заряды остатков в солевых мостиках обнуляются.'}</p>
      <p><strong>SFvCSP.</strong> Окраска показывает {nominal ? 'номинальные' : 'эффективные'} заряды на всей доступной поверхности Fv. Балл равен произведению сумм зарядов цепей VH и VL.</p>
    </div>
  </details>
}

export function Results({ result }: { result: Result }) {
  const { report, fileBase, files } = result
  const nominalCharges = report.profile === tapProfile
  const [mode, setMode] = useState<ViewerMode>('chains')
  const [modelErrors, setModelErrors] = useState(() => new Map<string, number>())
  const [qualityThresholds, setQualityThresholds] = useState<QualityThresholds>(defaultQualityThresholds)
  const [measure, setMeasure] = useState(false)
  const [sequencePick, setSequencePick] = useState<{ key: string; start: boolean } | null>(null)
  const [measurement, setMeasurement] = useState<MeasurementState | null>(null)
  const [selectedKeys, setSelectedKeys] = useState<string[]>([])
  const [multiple, setMultiple] = useState(false)
  const [visibleChains, setVisibleChains] = useState<string[]>([...chainIds])
  const [cdrFilter, setCdrFilter] = useState('all')
  const [chargeFilter, setChargeFilter] = useState<ChargeFilter>('all')
  const [resetVersion, setResetVersion] = useState(0)
  const [query, setQuery] = useState('')

  const residues = useMemo(() => modelErrors.size
    ? result.residues.map(residue => ({ ...residue, modelError: modelErrors.get(residue.key) }))
    : result.residues, [result.residues, modelErrors])
  const chainResidues = useMemo(() => ({ H: residues.filter(residue => residue.chain === 'H'), L: residues.filter(residue => residue.chain === 'L') }), [residues])
  const selectedResidue = residues.find(residue => residue.key === selectedKeys.at(-1))
  const sequenceSelection = measure ? [measurement?.first, measurement?.second].filter(key => key !== undefined) : selectedKeys
  const matches = useMemo(() => {
    const normalized = query.trim().toUpperCase()
    return normalized ? new Set(residues.filter(residue => matchesQuery(residue, normalized)).map(residue => residue.key)) : null
  }, [residues, query])

  function selectResidue(key: string) {
    setSelectedKeys(previous => multiple
      ? previous.includes(key) ? previous.filter(entry => entry !== key) : [...previous, key]
      : [key])
  }

  function selectSequenceResidue(key: string) {
    if (measure) setSequencePick({ key, start: false })
    else selectResidue(key)
  }

  function setMeasurementMode(active: boolean, first?: string) {
    setMeasure(active)
    setMeasurement(null)
    setSequencePick(first ? { key: first, start: true } : null)
  }

  function resetSelection() {
    setSelectedKeys([])
    setResetVersion(version => version + 1)
  }

  function changeMode(next: ViewerMode) {
    setMeasurementMode(false)
    setMode(next)
    if (next === 'cdr') setCdrFilter('all')
  }

  return <>
    <div className="metric-grid" aria-label="Метрики TAP">
      {metricInfo.map(metric => {
        const flag = report.local_comparison?.flags[metric.key]
        const available = modeAvailable(metric.mode, residues)
        return <button className="metric-card" key={metric.key} type="button" disabled={!available} aria-pressed={!measure && mode === metric.mode}
          onClick={() => changeMode(metric.mode)} title={available ? metric.description : `${metric.description}. Данные раскраски отсутствуют.`}>
          <span className="metric-top"><span className="metric-code">{metric.key}</span>{flag && <span className={`reference-dot ${flag}`} aria-label={flagLabel[flag]} title={flagLabel[flag]} />}</span>
          <strong className="metric-value">{format(report.metrics[metric.key], metric.key === 'Ltot' ? 0 : 4)}</strong>
          <span className="metric-label">{metric.label}</span>
        </button>
      })}
    </div>

    <section className="analysis-grid" id="structure" aria-label="Структура и свойства остатка">
      <div className="panel structure-panel">
        <div className="panel-heading"><div><h2>Структура Fv</h2><p>{report.residues} остатков <span className="soft-divider">·</span> {report.structure.builder === 'imported coordinates' ? 'Импорт PDB' : report.structure.builder}</p></div>
          <div className="downloads" aria-label="Скачать результат">{downloads.filter(item => files.includes(item.file)).map(({ file, label }) => <a key={file} href={fileBase + file} download={file}>{label}</a>)}</div>
        </div>
        <div className="mode-tabs" role="group" aria-label="Режим просмотра структуры">{viewerModes.map(({ value, label }) => <button type="button" key={value}
          disabled={!modeAvailable(value, residues)} title={modeAvailable(value, residues) ? undefined : value === 'quality'
            ? 'Для этого PDB нет оценки ошибки ABodyBuilder2' : 'В этом отчёте нет данных для раскраски'}
          aria-pressed={!measure && mode === value} onClick={() => changeMode(value)}>{label}</button>)}
          <button className="distance-toggle" type="button" aria-pressed={measure} onClick={() => setMeasurementMode(!measure)}>Расстояние</button>
        </div>
        {!measure && mode === 'quality' && <ModelQualityControls residues={residues} thresholds={qualityThresholds} onChange={setQualityThresholds} />}
        <div className="viewer-frame">
          <ViewerBoundary><Suspense fallback={<div className="viewer-message">Загрузка Mol*…</div>}>
            <MolViewer pdbUrl={fileBase + 'fv.pdb'} residues={residues} mode={mode} measure={measure} selectedKeys={selectedKeys} onSelect={selectResidue}
              sequencePick={sequencePick} onMeasurementChange={setMeasurement} onModelErrors={setModelErrors}
              visibleChains={visibleChains} cdrFilter={cdrFilter} chargeFilter={chargeFilter} qualityThresholds={qualityThresholds} resetVersion={resetVersion} />
          </Suspense></ViewerBoundary>
          <span className="viewer-mark">Mol*</span>
        </div>
        <div className={`viewer-footer${measure || mode === 'quality' ? ' viewer-footer-actions' : ''}`}>
          {!measure && mode !== 'quality' && <Legend mode={mode} residues={residues} chargeFilter={chargeFilter} radius={report.vicinity_A} nominal={nominalCharges} />}
          <div className="viewer-options">
            {!measure && mode === 'chains' && <div className="chain-toggles" aria-label="Видимость цепей">{chainIds.map(chain => <button key={chain} type="button"
              aria-pressed={visibleChains.includes(chain)} onClick={() => setVisibleChains(chains => chains.includes(chain) ? chains.filter(item => item !== chain) : [...chains, chain])}>{chain}</button>)}</div>}
            {!measure && mode === 'cdr' && <select aria-label="Фильтр CDR" value={cdrFilter} onChange={event => setCdrFilter(event.target.value)}>
              <option value="all">Все петли</option>{cdrIds.map(id => <option value={id} key={id}>CDR {id} · {report.cdr_lengths[id] ?? '—'}</option>)}
            </select>}
            {!measure && mode === 'charge' && <select aria-label="Фильтр заряда" value={chargeFilter} onChange={event => setChargeFilter(event.target.value as typeof chargeFilter)}>
              <option value="all">Оба знака</option><option value="positive">Положительные</option><option value="negative">Отрицательные</option>
            </select>}
            <button className="quiet-button" type="button" onClick={resetSelection}>Сбросить вид</button>
          </div>
        </div>
        {!measure && mode === 'surface' && <p className="surface-summary">SFvCSP = заряд VH × заряд VL <strong>{format(report.surface_charge.H, 3)} × {format(report.surface_charge.L, 3)} = {format(report.metrics.SFvCSP, 4)}</strong></p>}
        <ChargeHelp nominal={nominalCharges} />
      </div>
      <ResidueDetails residue={selectedResidue} report={report} />
    </section>

    <section className="panel sequence-panel" id="sequence">
      <div className="panel-heading"><div><h2>Последовательности</h2><p>Номер IMGT и относительная контактная площадь боковой цепи</p></div>
        <div className="sequence-tools">
          <input type="search" aria-label="Поиск по аминокислоте или позиции IMGT" placeholder="H:112A, K/R/H…" value={query} onChange={event => setQuery(event.target.value)} />
          {!measure && <label className="check-label"><input type="checkbox" checked={multiple} onChange={event => {
            setMultiple(event.target.checked)
            if (!event.target.checked) setSelectedKeys(keys => keys.slice(-1))
          }} /> Множественный выбор</label>}
          <button className="quiet-button" type="button" onClick={() => setMeasurementMode(!measure, measure ? undefined : selectedResidue?.key)}>
            {measure ? 'Завершить измерение' : selectedResidue ? `Измерить от ${selectedResidue.key}` : 'Измерить расстояние'}
          </button>
        </div>
      </div>
      {measure && <SequenceMeasurement measurement={measurement} />}
      {matches && <p className="sequence-matches" role="status">Совпадений в последовательностях {matches.size}</p>}
      {chainIds.map(chain => <SequenceStrip key={chain} chain={chain} residues={chainResidues[chain]} selectedKeys={sequenceSelection}
        matches={matches} measuring={measure} disabled={measure && !measurement} onSelect={selectSequenceResidue} />)}
    </section>

    <TapCharts report={report} />
  </>
}
