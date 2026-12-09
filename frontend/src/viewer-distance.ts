import { OrderedSet, SortedArray } from 'molstar/lib/mol-data/int';
import { Vec3 } from 'molstar/lib/mol-math/linear-algebra';
import { StructureElement, StructureProperties, Unit } from 'molstar/lib/mol-model/structure';
import type { Structure } from 'molstar/lib/mol-model/structure';

export type DistanceAtom = {
  locus: StructureElement.Loci;
  residue: string;
  name: string;
  position: Vec3;
};

export type DistancePair = readonly [DistanceAtom, DistanceAtom];

export function keyAt(location: StructureElement.Location) {
  const insertion = StructureProperties.residue.pdbx_PDB_ins_code(location).trim();
  const code = insertion === '?' || insertion === '.' ? '' : insertion;
  return `${StructureProperties.chain.auth_asym_id(location)}:${StructureProperties.residue.auth_seq_id(location)}${code}`;
}

function atomAt(location: StructureElement.Location): DistanceAtom {
  const { structure, unit, element } = location;
  const index = SortedArray.indexOf(unit.elements, element) as StructureElement.UnitIndex;
  return {
    locus: StructureElement.Loci(structure, [{ unit, indices: OrderedSet.ofSingleton(index) }]),
    residue: keyAt(location),
    name: StructureProperties.atom.auth_atom_id(location),
    position: unit.conformation.position(element, Vec3()),
  };
}

export function pickDistanceAtom(locus: StructureElement.Loci, structure: Structure) {
  const atom = StructureElement.Loci.firstElement(StructureElement.Loci.remap(locus, structure));
  const location = StructureElement.Loci.getFirstLocation(atom);
  if (location && Unit.isAtomic(location.unit)) return atomAt(location);
}

function heavyAtoms(locus: StructureElement.Loci, chain?: string) {
  const atoms: DistanceAtom[] = [];
  StructureElement.Loci.forEachLocation(locus, location => {
    if (!Unit.isAtomic(location.unit)) return;
    if (chain && StructureProperties.chain.auth_asym_id(location) !== chain) return;
    const element = StructureProperties.atom.type_symbol(location);
    if (element !== 'H' && element !== 'D') atoms.push(atomAt(location));
  });
  return atoms;
}

function closestPair(left: DistanceAtom[], right: DistanceAtom[]) {
  let best: DistancePair | undefined;
  let minimum = Infinity;
  for (const a of left) {
    for (const b of right) {
      const squared = Vec3.squaredDistance(a.position, b.position);
      if (squared < minimum) {
        best = [a, b];
        minimum = squared;
      }
    }
  }
  return best;
}

export function closestResidueAtoms(a: StructureElement.Loci, b: StructureElement.Loci) {
  return closestPair(heavyAtoms(a), heavyAtoms(b));
}

export function closestChainAtoms(structure: Structure) {
  const full = StructureElement.Loci.all(structure);
  return closestPair(heavyAtoms(full, 'H'), heavyAtoms(full, 'L'));
}
