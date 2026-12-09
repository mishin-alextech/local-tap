import { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { createPluginUI } from 'molstar/lib/mol-plugin-ui';
import type { PluginUIContext } from 'molstar/lib/mol-plugin-ui/context';
import { PluginSpec } from 'molstar/lib/mol-plugin/spec';
import { PluginBehaviors } from 'molstar/lib/mol-plugin/behavior';
import { PluginConfig } from 'molstar/lib/mol-plugin/config';
import { setSubtreeVisibility } from 'molstar/lib/mol-plugin/behavior/static/state';
import { createStructureRepresentationParams } from 'molstar/lib/mol-plugin-state/helpers/structure-representation-params';
import { StructureElement, Unit } from 'molstar/lib/mol-model/structure';
import type { Structure } from 'molstar/lib/mol-model/structure';
import { OrderedSet } from 'molstar/lib/mol-data/int';
import { Vec3 } from 'molstar/lib/mol-math/linear-algebra';
import { MolScriptBuilder } from 'molstar/lib/mol-script/language/builder';
import { Color } from 'molstar/lib/mol-util/color';
import { ButtonsType } from 'molstar/lib/mol-util/input/input-observer';
import { ParamDefinition as PD } from 'molstar/lib/mol-util/param-definition';
import type { ColorTheme } from 'molstar/lib/mol-theme/color';
import { defaultQualityThresholds, qualityBand, qualityColors, readModelErrors } from './model-quality';
import type { QualityThresholds } from './model-quality';
import { closestChainAtoms, closestResidueAtoms, keyAt, pickDistanceAtom } from './viewer-distance';
import type { DistanceAtom, DistancePair } from './viewer-distance';
import 'molstar/build/viewer/molstar.css';
import './viewer-distance.css';

export type ViewerMode = 'chains' | 'cdr' | 'hydrophobicity' | 'charge' | 'psh' | 'ppc' | 'pnc' | 'surface' | 'quality';
type ChargeFilter = 'all' | 'positive' | 'negative';

export type ViewerResidue = {
  key: string;
  chain: string;
  number: number;
  insertionCode: string;
  aa: string;
  cdr: number;
  vicinity: boolean;
  hydrophobicity?: number;
  charge?: number;
  pshContribution?: number;
  ppcContribution?: number;
  pncContribution?: number;
  surface?: boolean;
  qSfv?: number;
  modelError?: number;
};

export const viewerColors = {
  heavy: '#FF9698',
  light: '#64CCF8',
  cdr: '#C568C1',
  framework: '#D4D4D4',
  outside: '#FFFFFF',
  positive: '#FF6E67',
  histidine: '#FFB2AE',
  negative: '#6887FF',
  hydrophobicity: ['#6887FF', '#A6BAFF', '#E4E3E6', '#FFB2AE', '#FF6E67'],
  contributionLow: '#EEE7FC',
  contributionHigh: '#7231AA',
};

const chains = ['H', 'L'];
const themeParams = {
  mode: PD.Select<ViewerMode>('chains', [
    ['chains', 'Цепи'], ['cdr', 'CDR'], ['hydrophobicity', 'Гидрофобность'], ['charge', 'Заряд'],
    ['psh', 'Вклад в PSH'], ['ppc', 'Вклад в PPC'], ['pnc', 'Вклад в PNC'], ['surface', 'Заряд поверхности'],
    ['quality', 'Качество модели'],
  ]),
  cdrFilter: PD.Text('all'),
  chargeFilter: PD.Select<ChargeFilter>('all', [['all', 'Все'], ['positive', 'Положительные'], ['negative', 'Отрицательные']]),
  qualityLower: PD.Numeric(defaultQualityThresholds.lower),
  qualityUpper: PD.Numeric(defaultQualityThresholds.upper),
  dataRevision: PD.Numeric(0),
};

type ViewSettings = PD.Values<typeof themeParams>;
type ContributionMode = 'psh' | 'ppc' | 'pnc';
const contributionField = { psh: 'pshContribution', ppc: 'ppcContribution', pnc: 'pncContribution' } as const;
const contributionLow = Color.fromHexStyle(viewerColors.contributionLow);
const contributionHigh = Color.fromHexStyle(viewerColors.contributionHigh);
const outside = Color.fromHexStyle(viewerColors.outside);
const qualityThemeColors = {
  low: Color.fromHexStyle(qualityColors.low),
  medium: Color.fromHexStyle(qualityColors.medium),
  high: Color.fromHexStyle(qualityColors.high),
  missing: Color.fromHexStyle(qualityColors.missing),
};
const distanceColor = Color(0xffe283);
const distanceFormat = new Intl.NumberFormat('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
type MeasureKind = 'atoms' | 'residues' | 'chains';
export type MeasurementState = { kind: MeasureKind; first?: string; second?: string; distance?: number };
type SequencePick = { key: string; start: boolean };
type DistanceMeasurement =
  | { kind: 'atoms'; picks: DistanceAtom[] }
  | { kind: 'residues'; picks: string[] }
  | { kind: 'chains'; picked: boolean };

function chargeColor(charge: number | undefined, filter: ChargeFilter) {
  if (!charge) return outside;
  if (charge < 0 && filter !== 'positive') return Color.fromHexStyle(viewerColors.negative);
  if (charge > 0 && filter !== 'negative') {
    return Color.fromHexStyle(charge < 1 ? viewerColors.histidine : viewerColors.positive);
  }
  return outside;
}

function residueColor(residue: ViewerResidue, settings: ViewSettings, max: Record<ContributionMode, number>): Color {
  const { mode, cdrFilter, chargeFilter } = settings;
  switch (mode) {
    case 'chains':
      return Color.fromHexStyle(residue.chain === 'H' ? viewerColors.heavy : viewerColors.light);
    case 'cdr': {
      const highlighted = residue.cdr > 0 && (cdrFilter === 'all' || cdrFilter === `${residue.chain}${residue.cdr}`);
      return Color.fromHexStyle(highlighted ? viewerColors.cdr : viewerColors.framework);
    }
    case 'hydrophobicity': {
      if (!residue.vicinity || residue.hydrophobicity === undefined) return outside;
      const bucket = Math.max(0, Math.min(4, Math.floor((residue.hydrophobicity - 1) * 5 + 1e-9)));
      return Color.fromHexStyle(viewerColors.hydrophobicity[bucket]);
    }
    case 'charge':
      return residue.vicinity ? chargeColor(residue.charge, chargeFilter) : outside;
    case 'surface':
      return residue.surface ? chargeColor(residue.qSfv, 'all') : outside;
    case 'quality':
      return qualityThemeColors[qualityBand(residue.modelError, settings.qualityLower, settings.qualityUpper)];
    default: {
      const contribution = residue[contributionField[mode]];
      const highest = max[mode];
      return contribution && highest ? Color.interpolate(contributionLow, contributionHigh, contribution / highest) : outside;
    }
  }
}

type ViewerProps = {
  pdbUrl: string;
  residues: ViewerResidue[];
  mode: ViewerMode;
  selectedKeys: string[];
  onSelect: (key: string) => void;
  onModelErrors: (errors: Map<string, number>) => void;
  qualityThresholds: QualityThresholds;
  visibleChains?: string[];
  cdrFilter?: string;
  chargeFilter?: ChargeFilter;
  resetVersion?: number;
  measure?: boolean;
  sequencePick?: SequencePick | null;
  onMeasurementChange?: (state: MeasurementState) => void;
};

type ChainScene = { chain: string; componentRef: string; representationRef: string; structure: Structure };
type Scene = { plugin: PluginUIContext; structure: Structure; chains: ChainScene[]; theme: ColorTheme.Provider<typeof themeParams, 'dap-residues', 'group'> };

function lociForKeys(structure: Structure, keys: ReadonlySet<string>) {
  const groups: StructureElement.Loci.Element[] = [];
  for (const unit of structure.units) {
    if (!Unit.isAtomic(unit)) continue;
    const location = StructureElement.Location.create(structure, unit);
    const indices: StructureElement.UnitIndex[] = [];
    for (let index = 0; index < unit.elements.length; index++) {
      location.element = unit.elements[index];
      if (keys.has(keyAt(location))) indices.push(index as StructureElement.UnitIndex);
    }
    if (indices.length) groups.push({ unit, indices: OrderedSet.ofSortedArray(indices) });
  }
  return StructureElement.Loci(structure, groups);
}

function markSelection(scene: Scene, keys: string[], visible: string[], focus: boolean) {
  scene.plugin.managers.interactivity.lociSelects.deselectAll();
  const shownKeys = keys.filter(key => visible.includes(key.split(':')[0]));
  if (!shownKeys.length) return '';
  const all = lociForKeys(scene.structure, new Set(shownKeys));
  if (StructureElement.Loci.isEmpty(all)) return '';
  scene.plugin.managers.interactivity.lociSelects.select({ loci: all }, false);
  const latestKey = shownKeys[shownKeys.length - 1];
  const latest = lociForKeys(scene.structure, new Set([latestKey]));
  if (StructureElement.Loci.isEmpty(latest)) return '';
  if (focus) {
    scene.plugin.managers.camera.focusLoci(latest, { minRadius: 10, extraRadius: 4, durationMs: 240 });
  }
  return latestKey;
}

function repType(mode: ViewerMode) {
  return mode === 'chains' || mode === 'cdr' || mode === 'quality' ? 'cartoon' : 'spacefill';
}

function labelAtom(atom: DistanceAtom) {
  return `${atom.residue} ${atom.name}`;
}

function markLocations(plugin: PluginUIContext, locations: readonly StructureElement.Loci[]) {
  const selection = plugin.managers.interactivity.lociSelects;
  selection.deselectAll();
  for (const loci of locations) {
    if (!StructureElement.Loci.isEmpty(loci)) selection.select({ loci }, false);
  }
}

function emptyMeasurement(kind: MeasureKind = 'atoms', picked = false): DistanceMeasurement {
  if (kind === 'chains') return { kind, picked };
  return { kind, picks: [] };
}

function selectMeasuredResidue(measurement: DistanceMeasurement, key: string, start = false): DistanceMeasurement {
  if (start || measurement.kind !== 'residues' || measurement.picks.length !== 1) {
    return { kind: 'residues', picks: [key] };
  }
  const [first] = measurement.picks;
  return first === key ? measurement : { kind: 'residues', picks: [first, key] };
}

export default function MolViewer({ pdbUrl, residues, mode, selectedKeys, onSelect, onModelErrors, qualityThresholds, visibleChains = chains, cdrFilter = 'all', chargeFilter = 'all', resetVersion = 0, measure = false, sequencePick, onMeasurementChange }: ViewerProps) {
  const container = useRef<HTMLDivElement>(null);
  const { lower: qualityLower, upper: qualityUpper } = qualityThresholds;
  const [scene, setScene] = useState<Scene | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [renderedMode, setRenderedMode] = useState<ViewerMode>('chains');
  const [focusedKey, setFocusedKey] = useState('');
  const [renderedMeasure, setRenderedMeasure] = useState(false);
  const [measurement, setMeasurement] = useState(emptyMeasurement);
  const [lineState, setLineState] = useState('');
  const annotations = useMemo(() => {
    const max = { psh: 0, ppc: 0, pnc: 0 };
    const lookup = new Map<string, ViewerResidue>();
    for (const residue of residues) {
      lookup.set(residue.key, residue);
      max.psh = Math.max(max.psh, residue.pshContribution ?? 0);
      max.ppc = Math.max(max.ppc, residue.ppcContribution ?? 0);
      max.pnc = Math.max(max.pnc, residue.pncContribution ?? 0);
    }
    return { lookup, max };
  }, [residues]);
  const measuring = measure && renderedMeasure;
  const measureKind = measurement.kind;
  const residueLoci = useMemo(() => {
    if (!measuring || !scene || measurement.kind !== 'residues') return [];
    return measurement.picks.map(key => lociForKeys(scene.structure, new Set([key])));
  }, [measuring, scene, measurement]);
  const pair = useMemo((): DistancePair | undefined => {
    if (!measuring || !scene) return;
    if (measurement.kind === 'chains') return measurement.picked ? closestChainAtoms(scene.structure) : undefined;
    if (measurement.kind === 'residues') {
      const [a, b] = residueLoci;
      if (a && b) return closestResidueAtoms(a, b);
    } else {
      const [a, b] = measurement.picks;
      if (a && b) return [a, b];
    }
  }, [measuring, scene, measurement, residueLoci]);
  const distance = pair ? Vec3.distance(pair[0].position, pair[1].position) : undefined;
  const pickCount = measurement.kind === 'chains' ? (pair ? 2 : 0) : measurement.picks.length;
  const [first, second] = !measure ? [] : measurement.kind === 'residues' ? measurement.picks
    : (measurement.kind === 'atoms' ? measurement.picks : pair ?? []).map(atom => atom.residue);
  const latest = useRef({ annotations, onSelect, onMeasurementChange, selectedKeys, visibleChains, measure, measuring, measureKind });
  latest.current = { annotations, onSelect, onMeasurementChange, selectedKeys, visibleChains, measure, measuring, measureKind };
  const dataRevision = useRef(0);
  const colorUpdate = useRef<Promise<void>>(Promise.resolve());
  const lastSequencePick = useRef<SequencePick | null | undefined>(undefined);

  useEffect(() => {
    const wrapper = container.current;
    if (!wrapper) return;
    const target = document.createElement('div');
    target.style.cssText = 'position: relative; width: 100%; height: 100%';
    wrapper.replaceChildren(target);
    const abort = new AbortController();
    let active = true;
    let plugin: PluginUIContext | undefined;
    let root: Root | undefined;
    setScene(null);
    setLoading(true);
    setError('');
    setRenderedMode('chains');
    setFocusedKey('');
    setRenderedMeasure(false);
    setMeasurement(emptyMeasurement());

    const factory: ColorTheme.Factory<typeof themeParams, 'group'> = (_context, settings) => ({
      factory,
      props: settings,
      granularity: 'group',
      color: location => {
        if (!StructureElement.Location.is(location) || !Unit.isAtomic(location.unit)) return outside;
        const { lookup, max } = latest.current.annotations;
        const residue = lookup.get(keyAt(location));
        return residue ? residueColor(residue, settings, max) : settings.mode === 'quality' ? qualityThemeColors.missing : outside;
      },
    });
    const theme: Scene['theme'] = {
      name: 'dap-residues', label: 'DAP · остатки', category: 'Остатки', factory,
      getParams: () => themeParams, defaultValues: PD.getDefaultValues(themeParams),
      isApplicable: context => !!context.structure,
    };

    async function initialize() {
      try {
        const url = new URL(pdbUrl, document.baseURI);
        if (url.origin !== window.location.origin) throw new Error('Выберите PDB из этого приложения.');
        const response = await fetch(url, { signal: abort.signal, redirect: 'error' });
        if (!response.ok) throw new Error(`Не удалось загрузить PDB (${response.status}).`);
        const pdb = await response.text();
        if (!active) return;
        onModelErrors(readModelErrors(pdb));
        plugin = await createPluginUI({
          target,
          render: (element, elementTarget) => {
            root = createRoot(elementTarget);
            root.render(element);
          },
          spec: {
            actions: [],
            behaviors: [
              PluginSpec.Behavior(PluginBehaviors.Representation.HighlightLoci),
              PluginSpec.Behavior(PluginBehaviors.Representation.SelectLoci),
              PluginSpec.Behavior(PluginBehaviors.Camera.CameraControls),
              PluginSpec.Behavior(PluginBehaviors.CustomProps.SecondaryStructure),
            ],
            layout: { initial: { isExpanded: false, showControls: false } },
            components: { controls: { top: 'none', bottom: 'none', left: 'none', right: 'none' }, remoteState: 'none' },
            config: [
              [PluginConfig.Viewport.ShowControls, false],
              [PluginConfig.Viewport.ShowSettings, false],
              [PluginConfig.Viewport.ShowExpand, false],
              [PluginConfig.Viewport.ShowScreenshotControls, false],
              [PluginConfig.Viewport.ShowReset, false],
              [PluginConfig.Viewport.ShowSelectionMode, false],
              [PluginConfig.Viewport.ShowAnimation, false],
              [PluginConfig.Viewport.ShowTrajectoryControls, false],
              [PluginConfig.VolumeStreaming.Enabled, false],
            ],
          },
        });
        if (!active) {
          plugin.dispose();
          root?.unmount();
          return;
        }
        if (!plugin.canvas3d) throw new Error('WebGL недоступен. Остатки можно изучить в последовательности.');
        plugin.canvas3d.setProps({
          renderer: { backgroundColor: Color(0x182435), selectStrength: 0 },
          marking: { enabled: true, selectEdgeColor: Color(0xffe283), edgeScale: 2 },
        });
        plugin.representation.structure.themes.colorThemeRegistry.add(theme);
        const data = await plugin.builders.data.rawData({ data: pdb, label: 'Fv' });
        const trajectory = await plugin.builders.structure.parseTrajectory(data, 'pdb');
        const model = await plugin.builders.structure.createModel(trajectory);
        const protein = await plugin.builders.structure.createStructure(model);
        const structure = protein.data;
        if (!structure) throw new Error('В PDB нет структуры для отображения.');
        const chainScenes: ChainScene[] = [];
        const script = MolScriptBuilder;
        for (const chain of chains) {
          const expression = script.struct.generator.atomGroups({
            'chain-test': script.core.rel.eq([script.struct.atomProperty.macromolecular.auth_asym_id(), chain]),
          });
          const component = await plugin.builders.structure.tryCreateComponentFromExpression(protein, expression, chain);
          if (!component?.data) continue;
          const representation = await plugin.builders.structure.representation.addRepresentation(component, {
            type: plugin.representation.structure.registry.get('cartoon'), color: theme,
          });
          chainScenes.push({ chain, componentRef: component.ref, representationRef: representation.ref, structure: component.data });
        }
        if (chainScenes.length !== chains.length) throw new Error('В PDB нужны обе цепи Fv, H и L.');
        plugin.behaviors.interaction.click.subscribe(event => {
          if (!StructureElement.Loci.is(event.current.loci)) return;
          const settings = latest.current;
          if (settings.measure) {
            if (!settings.measuring || settings.measureKind === 'chains' || event.button !== ButtonsType.Flag.Primary) return;
            const atom = pickDistanceAtom(event.current.loci, structure);
            if (!atom) return;
            setMeasurement(previous => {
              if (previous.kind === 'residues') return selectMeasuredResidue(previous, atom.residue);
              if (previous.kind !== 'atoms') return previous;
              if (previous.picks.length !== 1) return { kind: 'atoms', picks: [atom] };
              const [firstAtom] = previous.picks;
              if (StructureElement.Loci.areEqual(firstAtom.locus, atom.locus)) return previous;
              return { kind: 'atoms', picks: [firstAtom, atom] };
            });
            return;
          }
          const location = StructureElement.Loci.getFirstLocation(event.current.loci);
          if (!location || !Unit.isAtomic(location.unit)) return;
          const key = keyAt(location);
          if (settings.annotations.lookup.has(key)) settings.onSelect(key);
        });
        plugin.managers.camera.reset();
        if (active) {
          setScene({ plugin, structure, chains: chainScenes, theme });
          setLoading(false);
        }
      } catch (reason) {
        if (!active) return;
        setLoading(false);
        setError(reason instanceof Error ? reason.message : 'Не удалось запустить локальный Mol*.');
      }
    }
    void initialize();
    return () => {
      active = false;
      abort.abort();
      plugin?.dispose();
      if (root) {
        const mountedRoot = root;
        queueMicrotask(() => mountedRoot.unmount());
      }
      target.remove();
    };
  }, [pdbUrl, onModelErrors]);

  useEffect(() => {
    if (!scene) return;
    let active = true;
    const { plugin, theme } = scene;
    // Slider input can arrive before Mol* has finished the last scene update.
    colorUpdate.current = colorUpdate.current.then(async () => {
      if (!active) return;
      const update = plugin.build();
      const type = plugin.representation.structure.registry.get(measure ? 'spacefill' : repType(mode));
      const colorParams = { mode: measure ? 'chains' as const : mode, cdrFilter, chargeFilter,
        qualityLower, qualityUpper, dataRevision: ++dataRevision.current };
      for (const chain of scene.chains) {
        const params = createStructureRepresentationParams(plugin, chain.structure, {
          type, color: theme, colorParams, typeParams: measure ? { sizeFactor: .42 } : undefined,
        });
        update.to(chain.representationRef).update(params);
      }
      await update.commit();
      if (!active) return;
      if (scene.chains.some(chain => plugin.state.data.cells.get(chain.representationRef)?.status !== 'ok')) {
        throw new Error('Раскраска Mol* недоступна.');
      }
      if (!measure) markSelection(scene, latest.current.selectedKeys, latest.current.visibleChains, false);
      plugin.canvas3d?.requestDraw();
      setRenderedMode(mode);
      setRenderedMeasure(measure);
      setError('');
    }).catch(() => {
      if (active) setError('Не удалось применить раскраску Mol*.');
    });
    return () => { active = false; };
  }, [scene, mode, cdrFilter, chargeFilter, qualityLower, qualityUpper, annotations, measure]);

  useEffect(() => {
    if (!scene) return;
    for (const { chain, componentRef } of scene.chains) {
      setSubtreeVisibility(scene.plugin.state.data, componentRef, !measure && !visibleChains.includes(chain));
    }
    if (measure) setFocusedKey('');
    else setFocusedKey(markSelection(scene, selectedKeys, visibleChains, true));
  }, [scene, selectedKeys, visibleChains, measure]);

  useEffect(() => {
    if (!measure) {
      lastSequencePick.current = sequencePick;
      setMeasurement(previous => previous.kind === 'atoms' && !previous.picks.length ? previous : emptyMeasurement());
      return;
    }
    if (!sequencePick || sequencePick === lastSequencePick.current) return;
    lastSequencePick.current = sequencePick;
    setMeasurement(previous => selectMeasuredResidue(previous, sequencePick.key, sequencePick.start));
  }, [measure, sequencePick]);

  useEffect(() => {
    latest.current.onMeasurementChange?.({ kind: measure ? measureKind : 'atoms', first, second, distance });
  }, [measure, measureKind, first, second, distance]);

  useEffect(() => {
    setLineState('');
    if (!measuring || !scene) return;
    const { plugin } = scene;
    const locations = pair ? pair.map(atom => atom.locus)
      : measurement.kind === 'atoms' ? measurement.picks.map(atom => atom.locus) : residueLoci;
    markLocations(plugin, locations);
    if (!pair) return;
    let active = true;
    let selectionRef: string | undefined;
    function removeLine(ref: string) {
      if (plugin.state.data.cells.has(ref)) {
        void plugin.build().delete(ref).commit({ doNotLogTiming: true }).catch(() => undefined);
      }
    }
    void plugin.managers.structure.measurement.addDistance(pair[0].locus, pair[1].locus, {
      visualParams: { linesColor: distanceColor, textColor: distanceColor, linesSize: 2.5, dashLength: .18, unitLabel: 'Å' },
    }).then(visual => {
      selectionRef = visual?.selection.ref;
      if (!active) {
        if (selectionRef) removeLine(selectionRef);
        return;
      }
      setLineState(visual?.representation.isOk ? 'ready' : 'error');
    }).catch(() => { if (active) setLineState('error'); });
    return () => {
      active = false;
      if (selectionRef) removeLine(selectionRef);
    };
  }, [scene, measuring, measurement, residueLoci, pair]);

  useEffect(() => {
    if (scene && resetVersion > 0) {
      setMeasurement(previous => emptyMeasurement(previous.kind));
      scene.plugin.managers.camera.reset();
    }
  }, [scene, resetVersion]);

  return <div className="viewer-wrap" data-state={error ? 'error' : loading ? 'loading' : 'ready'} data-mode={renderedMode} data-selected-key={focusedKey}
    data-measure={measuring} data-measure-picks={pickCount} data-measure-line={measuring ? lineState : ''}
    style={{ height: '100%', position: 'relative', overflow: 'hidden' }}>
    <div className="mol-viewer" ref={container} style={{ position: 'relative', width: '100%', height: '100%' }} />
    {loading && <div className="viewer-overlay" role="status">Загрузка локальной структуры…</div>}
    {error && <div className="viewer-overlay" role="status">{error}</div>}
    {measuring && !error && <div className="measurement-panel" aria-label="Измерение расстояния">
      <div className="measurement-options">
        <select aria-label="Способ измерения" value={measureKind} onChange={event => {
          const kind = event.target.value as MeasureKind;
          setMeasurement(emptyMeasurement(kind, true));
        }}>
          <option value="atoms">Два атома</option>
          <option value="residues">Два остатка</option>
          <option value="chains">Цепи H и L</option>
        </select>
        <button type="button" disabled={measurement.kind === 'chains' ? !measurement.picked : !pickCount}
          onClick={() => setMeasurement(emptyMeasurement(measureKind))}>Сбросить измерение</button>
      </div>
      <div aria-live="polite">
        {pair && distance !== undefined ? <>
          {measureKind !== 'atoms' && <p>Минимум между тяжёлыми атомами</p>}
          <output data-distance-value={distance}>{distanceFormat.format(distance)} Å</output>
          <span className="measurement-points">{labelAtom(pair[0])} · {labelAtom(pair[1])}</span>
        </> : measurement.kind === 'chains' ? <button type="button" onClick={() => setMeasurement(emptyMeasurement('chains', true))}>Измерить H и L</button>
          : <p>{measurement.kind === 'atoms' ? 'Выберите два атома на структуре.' : 'Выберите два остатка на модели или в последовательности.'}
            {first && <span className="measurement-points">Выбрано {measurement.kind === 'atoms' ? labelAtom(measurement.picks[0]) : first}</span>}
            {second && <span className="measurement-points">Тяжёлые атомы этой пары недоступны.</span>}</p>}
        {lineState === 'error' && <p>Линия измерения недоступна.</p>}
      </div>
    </div>}
  </div>;
}
