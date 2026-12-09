"""Local TAP-like scoring of a paired, IMGT-numbered antibody Fv."""
import argparse
import csv
import hashlib
import json
import os
import shutil
import tempfile
from contextlib import redirect_stdout
from functools import lru_cache
from importlib.metadata import version
from pathlib import Path

import freesasa
import numpy as np
from Bio import SeqIO
from Bio.PDB import PDBParser
from Bio.PDB.PICIO import read_PIC_seq
from Bio.Seq import Seq
from Bio.SeqRecord import SeqRecord
from Bio.SeqUtils.ProtParamData import kd
from ImmuneBuilder.constants import residue_atoms, restype_3to1
from ImmuneBuilder.sequence_checks import number_sequences
from scipy.spatial import cKDTree

from profiles import DEFAULT_PROFILE, PROFILES
from weights import checked_weights


CDRS = ((27, 38), (56, 65), (105, 117))
ANCHORS = {25, 26, 39, 40, 54, 55, 66, 67, 103, 104, 118, 119}
DONORS = {"K": {"NZ"}, "R": {"NH1", "NH2"}}
ACCEPTORS = {"D": {"OD1", "OD2"}, "E": {"OE1", "OE2"}}
CHARGES = {"E": -1, "D": -1, "K": 1, "R": 1, "H": 0.1}
CONTACT_RADII = freesasa.Classifier.getStandardClassifier("naccess")
PROBE = 1.4
SLICES = 128


def read_fasta(path):
    records = SeqIO.to_dict(SeqIO.parse(str(path), "fasta"))
    if set(records) != {"H", "L"}:
        raise ValueError("The FASTA must contain exactly one >H and one >L.")
    seqs = {key: str(records[key].seq).upper() for key in ("H", "L")}
    if any(set(seq) - kd.keys() for seq in seqs.values()):
        raise ValueError("Use the 20 standard amino acids in each variable domain.")
    numbered = number_sequences(seqs, scheme="imgt")
    for chain, seq in seqs.items():
        if seq != "".join(aa for pos, aa in numbered[chain]):
            raise ValueError(f"Supply only the variable domain for chain {chain}, without flanking sequences.")
    return seqs


def predict_fv(seqs, folder, stage, threads):
    import torch
    from ImmuneBuilder import ABodyBuilder2

    checked_weights(folder)
    torch.set_num_threads(threads)
    os.environ["OPENMM_CPU_THREADS"] = str(threads)
    builder = ABodyBuilder2(numbering_scheme="imgt", weights_dir=str(folder))
    prediction = builder.predict(seqs)
    model_path = stage / "fv.pdb"
    log_path = stage / "model.log"
    with log_path.open("w") as log, redirect_stdout(log):
        prediction.save(str(model_path), n_threads=threads)
    if "FAILED TO REFINE" in log_path.read_text():
        raise RuntimeError("ImmuneBuilder exhausted its refinement attempts.")
    return {"builder": "ABodyBuilder2", "inference_device": builder.device,
            "refinement": "OpenMM CPU", "threads": threads, "models": len(prediction.ranking),
            "weights_zenodo_record": 7258553}


def read_fv(path, *, deposited_imgt=False):
    structure = PDBParser(PERMISSIVE=False, QUIET=True).get_structure("fv", path)
    if len(structure) != 1 or {c.id for c in structure[0]} != {"H", "L"}:
        raise ValueError("Supply one model containing only the H and L variable domains.")
    residues = [r for chain in ("H", "L") for r in structure[0][chain]]
    for r in residues:
        aa = restype_3to1.get(r.resname)
        if r.id[0] != " " or aa is None or r.is_disordered():
            raise ValueError(f"Unsupported residue or alternate conformation at {r.full_id}")
        expected = set(residue_atoms[aa])
        atoms = {a.name for a in r if a.element not in {"H", "D"}}
        if expected - atoms or atoms - expected - {"OXT"}:
            raise ValueError(f"Incomplete or unexpected heavy atoms at {r.full_id}")
    seqs = {chain: "".join(restype_3to1[r.resname] for r in structure[0][chain]) for chain in ("H", "L")}
    numbered = number_sequences(seqs, scheme="imgt")
    for chain in seqs:
        actual = [(r.id[1:], restype_3to1[r.resname]) for r in structure[0][chain]]
        if seqs[chain] != "".join(aa for _, aa in numbered[chain]):
            raise ValueError(f"Only complete variable domains are accepted, including in chain {chain}.")
        if not deposited_imgt and actual != numbered[chain]:
            raise ValueError(f"Chain {chain} is incomplete or uses numbering different from ANARCI IMGT.")
        cr = list(structure[0][chain])
        lengths = [float(a["C"] - b["N"]) for a, b in zip(cr, cr[1:])]
        if any(d < 0.9 or d > 1.9 for d in lengths):
            raise ValueError(f"Chain {chain} contains a break or an invalid peptide bond.")
    return residues


def atom_arrays(residues):
    atoms = [a for r in residues for a in r if a.element not in {"H", "D"}]
    lookup = {r.full_id: i for i, r in enumerate(residues)}
    owners = np.array([lookup[a.parent.full_id] for a in atoms])
    xyz = np.array([a.coord for a in atoms], dtype=float)
    if not np.isfinite(xyz).all():
        raise ValueError("Non-finite atomic coordinates.")
    return atoms, owners, xyz


def sidechain_contact(residues, atoms, owners, xyz):
    radii = np.array([CONTACT_RADII.radius(a.parent.resname, a.name) for a in atoms])
    if np.any(radii <= 0):
        raise ValueError("Missing NACCESS radius for a heavy atom.")
    params = freesasa.Parameters({"algorithm": freesasa.LeeRichards, "probe-radius": PROBE,
                                 "n-slices": SLICES, "n-threads": 1})
    surface = freesasa.calcCoord(xyz.ravel().tolist(), radii.tolist(), params)
    # The accessible solid angle is the same on the inflated and contact spheres.
    sasa = np.array([surface.atomArea(i) for i in range(len(atoms))])
    contact = sasa * (radii / (radii + PROBE)) ** 2
    side = np.array([a.name not in {"N", "C", "O", "OXT"} for a in atoms])
    return np.bincount(owners[side], weights=contact[side], minlength=len(residues))


@lru_cache(maxsize=1)
def reference_contacts():
    values = {}
    for aa in kd:
        peptide = read_PIC_seq(SeqRecord(Seq(f"A{aa}A"), id="reference"))
        chain = next(peptide.get_chains())
        for r in chain:
            ic = r.internal_coord
            angles = {"phi": -75.0 if r.resname == "PRO" else -140.0, "psi": 135.0, "omg": 180.0}
            if r.resname != "PRO":
                angles.update({f"chi{i}": 180.0 for i in range(1, 6)})
            for label, value in angles.items():
                if ic.get_angle(label) is not None:
                    ic.set_angle(label, value)
        chain.internal_to_atom_coordinates()
        residues = list(chain)
        values[aa] = float(sidechain_contact(residues, *atom_arrays(residues))[1])
        if not np.isfinite(values[aa]) or values[aa] <= 0:
            raise ValueError(f"Invalid reference contact area for {aa}")
    return values


def contact_distances(nres, owners, xyz):
    left, right = cKDTree(xyz).query_pairs(7.5, output_type="ndarray").T
    d = np.linalg.norm(xyz[left] - xyz[right], axis=1)
    distances = np.full((nres, nres), np.inf)
    np.minimum.at(distances, (owners[left], owners[right]), d)
    np.minimum.at(distances, (owners[right], owners[left]), d)
    np.fill_diagonal(distances, np.inf)
    if np.any(distances == 0):
        raise ValueError("Overlapping heavy atoms in different residues.")
    return distances


def bridged_residues(atoms, owners, xyz, aa, exposed):
    donors, acceptors = [], []
    for j, atom in enumerate(atoms):
        i = owners[j]
        if exposed[i] and atom.name in DONORS.get(aa[i], ()):
            donors.append(j)
        if exposed[i] and atom.name in ACCEPTORS.get(aa[i], ()):
            acceptors.append(j)
    bridge = np.zeros(len(aa), dtype=bool)
    if donors and acceptors:
        pairs = cKDTree(xyz[donors]).query_ball_tree(cKDTree(xyz[acceptors]), 3.2)
        for d, partners in enumerate(pairs):
            for a in partners:
                bridge[owners[donors[d]]] = bridge[owners[acceptors[a]]] = True
    return bridge


def score(residues, radius=None, *, profile=DEFAULT_PROFILE):
    settings = PROFILES[profile]
    if radius is not None and radius != settings.radius:
        raise ValueError(f"Profile {profile} requires a CDR neighbourhood radius of {settings.radius} Å.")
    atoms, owners, xyz = atom_arrays(residues)
    aa = np.array([restype_3to1[r.resname] for r in residues])
    chains = np.array([r.parent.id for r in residues])
    refs = reference_contacts()
    contact = sidechain_contact(residues, atoms, owners, xyz)
    rsa = 100 * contact / np.array([refs[code] for code in aa])
    exposed = rsa >= 7.5
    numbers = [r.id[1] for r in residues]
    cdr = np.array([next((k for k, (lo, hi) in enumerate(CDRS, 1) if lo <= n <= hi), 0) for n in numbers])
    seeds = exposed & ((cdr > 0) | np.isin(numbers, list(ANCHORS)))
    distances = contact_distances(len(residues), owners, xyz)
    if not np.any(distances[chains == "H"][:, chains == "L"] < 7.5):
        raise ValueError("No VH–VL heavy-atom contact within 7.5 Å.")
    vicinity = seeds | (exposed & (distances[:, seeds] < settings.radius).any(axis=1))
    bridge = bridged_residues(atoms, owners, xyz, aa, exposed)
    hydro_nominal = np.array([1 + (kd[x] + 4.5) / 9.0 for x in aa])
    hydro = hydro_nominal.copy()
    hydro[bridge] = 1 + (kd["G"] + 4.5) / 9.0
    q = np.array([CHARGES.get(x, 0.) for x in aa], dtype=float)
    pairs = vicinity[:, None] & vicinity[None, :] & (distances < 7.5)
    i, j = np.where(np.triu(pairs, 1))
    pair_weight = 2.0 / distances[i, j] ** 2
    pos, neg = np.maximum(q, 0.), np.minimum(q, 0.)
    psh_pairs = pair_weight * hydro[i] * hydro[j]
    ppc_pairs = pair_weight * pos[i] * pos[j]
    pnc_pairs = pair_weight * neg[i] * neg[j]
    half_pair = np.column_stack((psh_pairs, ppc_pairs, pnc_pairs)) / 2.0
    contributions = np.zeros((len(residues), 3))
    np.add.at(contributions, i, half_pair)
    np.add.at(contributions, j, half_pair)
    total = {c: float(q[exposed & (chains == c)].sum()) for c in ("H", "L")}
    lengths = {f"{c}{k}": int(((chains == c) & (cdr == k)).sum()) for c in ("H", "L") for k in (1, 2, 3)}
    metrics = {"Ltot": sum(lengths.values()), "PSH": float(psh_pairs.sum()),
               "PPC": float(ppc_pairs.sum()), "PNC": float(pnc_pairs.sum()),
               "SFvCSP": total["H"] * total["L"]}
    rows = [(r.parent.id, f"{r.id[1]}{r.id[2].strip()}", aa[k], int(cdr[k]), float(contact[k]),
             float(rsa[k]), int(exposed[k]), int(vicinity[k]), int(bridge[k]), float(q[k]),
             r.id[1], r.id[2].strip(), float(hydro_nominal[k]), float(hydro[k]), float(q[k]),
             float(q[k]), float(q[k]), *map(float, contributions[k]))
            for k, r in enumerate(residues)]
    return {"metrics": metrics, "cdr_lengths": lengths, "surface_charge": total, "residues": len(residues),
            "surface_residues": int(exposed.sum()), "vicinity_residues": int(vicinity.sum()),
            "reference_contact_A2": refs}, rows


def local_flags(metrics, ref):
    flags = {}
    for name, value in metrics.items():
        t = ref["cutoffs"][name]
        low = name in {"Ltot", "PSH", "SFvCSP"}
        high = name in {"Ltot", "PSH", "PPC", "PNC"}
        if (low and value < t["min"]) or (high and value > t["max"]):
            flags[name] = "red"
        elif (low and value <= t["p05"]) or (high and value >= t["p95"]):
            flags[name] = "amber"
        else:
            flags[name] = "green"
    return flags


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--fasta", type=Path, help="Single pair of variable domains, records >H and >L")
    source.add_argument("--pdb", type=Path, help="One complete H/L Fv model already numbered in IMGT")
    parser.add_argument("--out", type=Path, required=True, help="New output directory")
    parser.add_argument("--weights", type=Path, help="Directory with antibody_model_1 through antibody_model_4")
    parser.add_argument("--threads", type=int, default=3, help="Threads for PyTorch CPU and OpenMM CPU refinement")
    parser.add_argument("--profile", choices=PROFILES, default=DEFAULT_PROFILE,
                        help=f"Scoring profile (default: {DEFAULT_PROFILE})")
    parser.add_argument("--local-reference", action="store_true", help="Classify against the local CST Run1 distribution")
    args = parser.parse_args()
    if args.threads < 1 or args.out.exists():
        parser.error("--threads must be positive and --out must be a new directory")
    profile = args.profile
    settings = PROFILES[profile]
    radius = settings.radius
    reference = None
    if args.local_reference:
        path = Path(__file__).parent / "validation" / settings.reference_file
        try:
            reference = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            parser.error(f"Unable to read the local reference for {profile}: {exc}")
        if reference.get("reference_id") != settings.reference_id or reference.get("vicinity_A") != radius:
            parser.error(f"The packaged reference does not match {profile} at {radius} Å.")
    args.out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=args.out.parent) as tmp:
        stage = Path(tmp) / "result"
        stage.mkdir()
        path = stage / "fv.pdb"
        if args.fasta:
            model = predict_fv(read_fasta(args.fasta), args.weights, stage, args.threads)
        else:
            shutil.copyfile(args.pdb, path)
            model = {"builder": "imported coordinates"}
        report, rows = score(read_fv(path))
        report.update({"profile": profile, "vicinity_A": radius,
                       "reference_compatibility": "unvalidated", "structure": model,
                       "sha256_pdb": hashlib.sha256(path.read_bytes()).hexdigest(),
                       "versions": {pkg: version(pkg) for pkg in ("ImmuneBuilder", "anarci", "torch", "openmm",
                                                                  "pdbfixer", "freesasa", "biopython", "numpy", "scipy")}})
        if reference is not None:
            report["local_comparison"] = {"reference_id": reference["reference_id"], "n": reference["n"],
                                          "flags": local_flags(report["metrics"], reference)}
        (stage / "metrics.json").write_text(json.dumps(report, indent=2, allow_nan=False) + "\n")
        with (stage / "residues.csv").open("w", newline="") as stream:
            writer = csv.writer(stream)
            writer.writerow(("chain", "imgt", "aa", "cdr", "side_contact_A2", "relative_side_contact_pct",
                             "surface", "cdr_vicinity", "salt_bridge", "effective_charge",
                             "imgt_number", "insertion_code", "hydrophobicity_nominal", "hydrophobicity_psh",
                             "q_nominal", "q_patch", "q_sfv", "psh_contribution", "ppc_contribution", "pnc_contribution"))
            writer.writerows(rows)
        stage.rename(args.out)
    print(json.dumps(report["metrics"], allow_nan=False))


if __name__ == "__main__":
    main()
