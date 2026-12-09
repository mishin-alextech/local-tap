export type QualityThresholds = { lower: number; upper: number };

export const defaultQualityThresholds: QualityThresholds = { lower: 2, upper: 4 };
export const qualitySlider = { min: 0, max: 10, step: 0.1 };

export const qualityColors = {
  low: '#4FC393',
  medium: '#F4C64C',
  high: '#EF6C61',
  missing: '#A1A9B4',
} as const;

export function qualityBand(error: number | undefined, lower: number, upper: number): keyof typeof qualityColors {
  if (error === undefined || !Number.isFinite(error) || error < 0) return 'missing';
  if (error <= lower) return 'low';
  if (error <= upper) return 'medium';
  return 'high';
}

const abodyBuilderRemark = 'REMARK  ANTIBODY STRUCTURE MODELLED USING ABODYBUILDER2';

export function readModelErrors(pdb: string): Map<string, number> {
  const errors = new Map<string, number>();
  const lines = pdb.split(/\r?\n/);
  const firstAtom = lines.findIndex(line => line.startsWith('ATOM  '));
  // ABodyBuilder2 writes its ensemble error into the PDB B-factor column.
  // Read those values only when the model identifies the prediction method.
  if (firstAtom < 0 || !lines.slice(0, firstAtom).some(line => line.trimEnd() === abodyBuilderRemark)) return errors;

  for (const line of lines.slice(firstAtom)) {
    if (line.length < 66 || !line.startsWith('ATOM  ') || line.slice(12, 16).trim() !== 'CA' || line[16] !== ' ') continue;
    const chain = line[21];
    if (chain !== 'H' && chain !== 'L') continue;
    const number = line.slice(22, 26).trim();
    const insertion = line.slice(26, 27).trim();
    const field = line.slice(60, 66).trim();
    if (!/^-?\d+$/.test(number) || !field) continue;
    const error = Number(field);
    if (Number.isFinite(error) && error >= 0) errors.set(`${chain}:${Number(number)}${insertion}`, error);
  }

  // An all-zero field can come from a single-predictor run without ensemble information.
  if (![...errors.values()].some(error => error > 0)) errors.clear();
  return errors;
}
