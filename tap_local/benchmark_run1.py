"""Compare the local profile with paired coordinates and scores from Raybould et al. 2024."""
import argparse
import csv
import io
import json
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path
from zipfile import ZipFile

import numpy as np
from scipy.stats import pearsonr, spearmanr

from profiles import DEFAULT_PROFILE, PROFILES
from tap_local import read_fv, score


KEYS = ("Ltot", "PSH", "PPC", "PNC", "SFvCSP")
RUN = "ABB2_AllCSTModels/CST_Models_ABB2_Run1/"
SHEET = "FigS3_MultipleABB2Runs"


def calculate(job):
    name, path, ref = job
    row = {"CST": name, **{f"published_{k}": v for k, v in zip(KEYS, ref)}}
    try:
        # The Run1 archive uses this spelling for the Arcitumomab sequence.
        archive_name = "Arcitumumab" if name == "Arcitumomab" else name
        with ZipFile(path) as archive:
            pdb = io.StringIO(archive.read(f"{RUN}{archive_name}.pdb").decode("ascii"))
        report, _ = score(read_fv(pdb, deposited_imgt=True))
        row.update({f"local_{k}": v for k, v in report["metrics"].items()})
        row["status"] = "ok"
    except (KeyError, ValueError, AssertionError, RuntimeError) as exc:
        row["status"] = f"{type(exc).__name__}: {exc}"
    return row


def paired_values(args):
    if args.paired_csv:
        columns = [f"published_{key}" for key in KEYS]
        with args.paired_csv.open(encoding="utf-8-sig", newline="") as stream:
            rows = csv.DictReader(stream)
            if not {"CST", *columns}.issubset(rows.fieldnames or ()):
                raise ValueError("The paired CSV needs CST and all five published metric columns.")
            values = [(row["CST"], tuple(float(row[column]) for column in columns)) for row in rows]
    else:
        import openpyxl

        book = openpyxl.load_workbook(args.xlsx, read_only=True, data_only=True)
        try:
            source = tuple(book[SHEET].values)
        finally:
            book.close()
        expected = ("CST", "Total CDR Length", "PSH", "PPC", "PNC", "SFvCSP")
        if source[0][0] != "Run1" or source[2][:6] != expected:
            raise ValueError("Unexpected reference sheet layout")
        values = [(row[0], row[1:6]) for row in source[3:] if row[0]]

    names = {name for name, _ in values}
    if not names or "" in names or len(names) != len(values):
        raise ValueError("The Run1 reference needs nonempty, unique CST identifiers.")
    if not np.isfinite(np.array([scores for _, scores in values], dtype=float)).all():
        raise ValueError("The Run1 reference contains a missing or non-finite published score.")
    return values


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--models", required=True, type=Path)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--xlsx", type=Path, help="Original TAP2 Supplementary Data 1 workbook")
    source.add_argument("--paired-csv", type=Path, help="Run1 CSV with CST and published metric columns")
    parser.add_argument("--csv", required=True, type=Path)
    parser.add_argument("--jobs", type=int, default=3)
    parser.add_argument("--profile", choices=PROFILES, default=DEFAULT_PROFILE)
    parser.add_argument("--reference-out", type=Path, help="Write locally recalculated percentiles of the 664 Run1 models")
    args = parser.parse_args()
    profile = PROFILES[args.profile]
    radius = profile.radius
    jobs = [(name, args.models, scores) for name, scores in paired_values(args)]
    with ProcessPoolExecutor(max_workers=args.jobs) as pool:
        rows = list(pool.map(calculate, jobs, chunksize=6))
    fields = ["CST", "status"] + [f"{who}_{k}" for who in ("published", "local") for k in KEYS]
    with args.csv.open("x", newline="") as stream:
        writer = csv.DictWriter(stream, fields)
        writer.writeheader()
        writer.writerows(rows)
    good = [r for r in rows if r["status"] == "ok"]
    if not good:
        raise ValueError("No matching models passed structure checks; inspect the CSV.")
    stats = {}
    cutoffs = {}
    for k in KEYS:
        ref = np.array([r[f"published_{k}"] for r in good])
        local = np.array([r[f"local_{k}"] for r in good])
        delta = local - ref
        correlation_defined = len(ref) > 1 and np.ptp(ref) > 0 and np.ptp(local) > 0
        stats[k] = {"mae": float(np.abs(delta).mean()), "mean_difference": float(delta.mean()),
                    "spearman": float(spearmanr(ref, local).statistic) if correlation_defined else None,
                    "pearson": float(pearsonr(ref, local).statistic) if correlation_defined else None}
        values = np.quantile(local, [0, .05, .95, 1], method="linear")
        cutoffs[k] = dict(zip(("min", "p05", "p95", "max"), map(float, values)))
    if args.reference_out:
        if len(good) != 664 or len(rows) != 664:
            raise ValueError("The packaged reference requires the 664 complete Run1 pairs.")
        reference = {"reference_id": profile.reference_id, "profile": args.profile, "n": len(good),
                     "vicinity_A": radius, "source_models_doi": "10.5281/zenodo.10425635",
                     "source_publication_doi": "10.1038/s42003-023-05744-8",
                     "quantile_method": "linear", "cutoffs": cutoffs}
        with args.reference_out.open("x") as f:
            f.write(json.dumps(reference, indent=2, allow_nan=False) + "\n")
    print(json.dumps({"n_total": len(rows), "n_scored": len(good), "profile": args.profile,
                      "vicinity_A": radius, "statistics": stats}, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
