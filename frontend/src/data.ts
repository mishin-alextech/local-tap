import type { ViewerMode, ViewerResidue } from './MolViewer'

export const tapProfile = 'tap-web-heavy-v1'

export const metricInfo = [
  { key: 'Ltot', label: 'Длина CDR', description: 'Суммарное число остатков в шести петлях CDR', mode: 'cdr' },
  { key: 'PSH', label: 'Гидрофобные участки', description: 'Гидрофобные пары в окрестности CDR', mode: 'psh' },
  { key: 'PPC', label: 'Положительные участки', description: 'Пары с положительным зарядом в окрестности CDR', mode: 'ppc' },
  { key: 'PNC', label: 'Отрицательные участки', description: 'Пары с отрицательным зарядом в окрестности CDR', mode: 'pnc' },
  { key: 'SFvCSP', label: 'Согласованность зарядов', description: 'Произведение поверхностных зарядов H и L', mode: 'surface' },
] as const

type MetricKey = (typeof metricInfo)[number]['key']
type Flag = 'green' | 'amber' | 'red'

export const flagLabel: Record<Flag, string> = {
  green: 'В пределах референса', amber: 'На границе референса', red: 'Вне референса',
}

export type MetricsReport = {
  metrics: Record<MetricKey, number>
  cdr_lengths: Record<string, number>
  surface_charge: { H: number; L: number }
  residues: number
  surface_residues: number
  vicinity_residues: number
  profile: string
  vicinity_A: number
  structure: { builder: string }
  local_comparison?: { reference_id: string; n: number; flags: Partial<Record<MetricKey, Flag>> }
}

export type Residue = ViewerResidue & {
  imgt: string
  surface: boolean
  saltBridge: boolean
  sideContact?: number
  relativeContact?: number
  hydrophobicityPsh?: number
  effectiveCharge?: number
  patchCharge?: number
  surfaceCharge?: number
}

export type Job = {
  job_id: string
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'interrupted'
  name: string
  files: string[]
  error?: string | null
}

export const jobStatus: Record<Job['status'], string> = {
  queued: 'В очереди', running: 'Идёт расчёт', succeeded: 'Готово',
  failed: 'Ошибка расчёта', interrupted: 'Расчёт прерван',
}

export const aminoAcids: Record<string, string> = {
  A: 'Аланин', C: 'Цистеин', D: 'Аспартат', E: 'Глутамат', F: 'Фенилаланин',
  G: 'Глицин', H: 'Гистидин', I: 'Изолейцин', K: 'Лизин', L: 'Лейцин',
  M: 'Метионин', N: 'Аспарагин', P: 'Пролин', Q: 'Глутамин', R: 'Аргинин',
  S: 'Серин', T: 'Треонин', V: 'Валин', W: 'Триптофан', Y: 'Тирозин',
}

const numberFormats = [0, 1, 2, 3, 4].map(maximumFractionDigits => new Intl.NumberFormat('ru-RU', { maximumFractionDigits }))

export function format(value: number | undefined, digits = 2) {
  return value !== undefined && Number.isFinite(value) ? (numberFormats[digits] ?? numberFormats[2]).format(value) : '—'
}

function numeric(value: string | undefined) {
  if (value === undefined || !value.trim()) return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

export function parseResidues(csv: string): Residue[] {
  const [header, ...lines] = csv.replace(/^\uFEFF/, '').trim().split(/\r?\n/)
  const columns = header.split(',')
  if (!['chain', 'imgt', 'aa', 'cdr'].every(column => columns.includes(column))) {
    throw new Error('В CSV остатков отсутствуют обязательные колонки.')
  }
  const keys = new Set<string>()
  return lines.filter(line => line.trim()).map(line => {
    const fields = line.split(',')
    const row = Object.fromEntries(columns.map((column, index) => [column, fields[index]?.trim() ?? '']))
    const imgt = /^(\d+)([A-Z]*)$/i.exec(row.imgt)
    const number = numeric(row.imgt_number) ?? numeric(imgt?.[1])
    const insertionCode = (row.insertion_code || imgt?.[2] || '').toUpperCase()
    const key = `${row.chain}:${number}${insertionCode}`
    if ((row.chain !== 'H' && row.chain !== 'L') || !number || !Number.isInteger(number) || keys.has(key)) {
      throw new Error('В CSV остатков найден некорректный или повторяющийся ключ IMGT.')
    }
    keys.add(key)
    return {
      key, chain: row.chain, number, insertionCode, aa: row.aa, imgt: `${number}${insertionCode}`,
      cdr: numeric(row.cdr) ?? 0,
      surface: row.surface === '1', vicinity: row.cdr_vicinity === '1', saltBridge: row.salt_bridge === '1',
      sideContact: numeric(row.side_contact_A2), relativeContact: numeric(row.relative_side_contact_pct),
      hydrophobicity: numeric(row.hydrophobicity_nominal), hydrophobicityPsh: numeric(row.hydrophobicity_psh),
      charge: numeric(row.q_nominal), patchCharge: numeric(row.q_patch), surfaceCharge: numeric(row.q_sfv),
      qSfv: numeric(row.q_sfv) ?? numeric(row.effective_charge),
      effectiveCharge: numeric(row.effective_charge),
      pshContribution: numeric(row.psh_contribution), ppcContribution: numeric(row.ppc_contribution),
      pncContribution: numeric(row.pnc_contribution),
    }
  })
}

export const contributionField = {
  psh: 'pshContribution', ppc: 'ppcContribution', pnc: 'pncContribution',
} as const

export function isContribution(mode: ViewerMode): mode is keyof typeof contributionField {
  return mode === 'psh' || mode === 'ppc' || mode === 'pnc'
}

export function modeAvailable(mode: ViewerMode, residues: Residue[]) {
  if (isContribution(mode)) return residues.some(residue => residue[contributionField[mode]] !== undefined)
  if (mode === 'hydrophobicity') return residues.some(residue => residue.hydrophobicity !== undefined)
  if (mode === 'charge') return residues.some(residue => residue.charge !== undefined)
  if (mode === 'surface') return residues.some(residue => residue.surfaceCharge !== undefined || residue.effectiveCharge !== undefined)
  if (mode === 'quality') return residues.some(residue => residue.modelError !== undefined)
  return true
}

export async function api(path: string, init?: RequestInit) {
  const response = await fetch(path, init)
  if (response.ok) return response
  const message: unknown = await response.json().then(body => body.detail ?? body.error).catch(() => null)
  throw new Error(typeof message === 'string' ? message : `Запрос не выполнен (${response.status}).`)
}
