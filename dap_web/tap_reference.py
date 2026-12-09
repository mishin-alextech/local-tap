"""Expose paired TAP publication and DAP scores for the packaged Run1 cohort."""

import csv
import json
import math
from functools import lru_cache
from statistics import StatisticsError, correlation, fmean

from tap_local.profiles import PROFILES

from .queue import METRICS, ROOT


VALIDATION = ROOT / "tap_local" / "validation"
LOW_FLAGS = {"Ltot", "PSH", "SFvCSP"}
HIGH_FLAGS = {"Ltot", "PSH", "PPC", "PNC"}


def coefficient(published, local, method):
    try:
        return correlation(published, local, method=method)
    except StatisticsError:
        return None


def paired_statistics(published, local):
    differences = [calculated - original for original, calculated in zip(published, local, strict=True)]
    return {
        "pearson": coefficient(published, local, "linear"),
        "spearman": coefficient(published, local, "ranked"),
        "mae": fmean(map(abs, differences)),
        "mean_difference": fmean(differences),
    }


@lru_cache(maxsize=len(PROFILES))
def load_reference(profile):
    settings = PROFILES[profile]
    reference = json.loads((VALIDATION / settings.reference_file).read_text(encoding="utf-8"))
    if reference["reference_id"] != settings.reference_id or reference["vicinity_A"] != settings.radius:
        raise ValueError("Mismatched TAP reference metadata")

    scores_name = f"{profile}-run1.csv"
    with (VALIDATION / scores_name).open(encoding="utf-8-sig", newline="") as stream:
        rows = list(csv.DictReader(stream))
    models = [row["CST"] for row in rows]
    if (not models or not all(models) or len(set(models)) != len(models)
            or len(models) != reference["n"] or any(row["status"] != "ok" for row in rows)):
        raise ValueError("Incomplete paired TAP reference cohort")

    metrics = {}
    for key in METRICS:
        published = [float(row[f"published_{key}"]) for row in rows]
        local = [float(row[f"local_{key}"]) for row in rows]
        if not all(map(math.isfinite, published + local)):
            raise ValueError(f"Non-finite TAP reference value for {key}")
        metrics[key] = {
            "published": published,
            "local": local,
            "cutoffs": reference["cutoffs"][key],
            "flag_sides": {"low": key in LOW_FLAGS, "high": key in HIGH_FLAGS},
            "statistics": paired_statistics(published, local),
        }

    metadata = {key: reference[key] for key in (
        "reference_id", "vicinity_A", "n", "source_models_doi", "source_publication_doi",
    )}
    return {"profile": profile, **metadata, "models": models, "metrics": metrics}
