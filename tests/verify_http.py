"""Run acceptance scenarios against an already running DAP."""

import argparse
import csv
import hashlib
import io
import json
import math
import subprocess
import time
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import ProxyHandler, Request, build_opener
from uuid import UUID, uuid4


ROOT = Path(__file__).resolve().parents[1]
EXAMPLES = ROOT / "tap_local" / "examples"
METRICS = {"Ltot", "PSH", "PPC", "PNC", "SFvCSP"}
PATCH_METRICS = ("PSH", "PPC", "PNC")
ARTIFACTS = ("fv.pdb", "metrics.json", "residues.csv")
DEFAULT_PROFILE = "tap-web-heavy-v1"
TOLERANCE = 1e-9
HTTP = build_opener(ProxyHandler({}))


def require(condition, message):
    if not condition:
        raise ValueError(message)


def fetch(url, *, data=None, content_type=None, status=200, method=None):
    headers = {"Content-Type": content_type} if content_type else {}
    request = Request(url, data=data, headers=headers, method=method)
    try:
        response = HTTP.open(request, timeout=10)
    except HTTPError as error:
        if error.code != status:
            raise
        response = error
    with response:
        require(response.status == status, f"{url} returned HTTP {response.status}, expected {status}")
        return response.read()


def post_upload(base, filename, payload, profile=None, *, status=202):
    boundary = uuid4().hex
    fields = (f"--{boundary}\r\nContent-Disposition: form-data; name=\"profile\"\r\n\r\n{profile}\r\n"
              if profile is not None else "")
    header = (f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; "
              f"filename=\"{filename}\"\r\nContent-Type: application/octet-stream\r\n\r\n")
    body = (fields + header).encode("ascii") + payload + f"\r\n--{boundary}--\r\n".encode("ascii")
    response = fetch(f"{base}/api/jobs", data=body, status=status,
                     content_type=f"multipart/form-data; boundary={boundary}")
    return json.loads(response)


def submit(base, fixture):
    report = post_upload(base, fixture.name, fixture.read_bytes())
    return str(UUID(report["job_id"]))


def await_success(job_url, timeout, restarting=False):
    deadline = time.monotonic() + timeout
    last_status = "unavailable"
    while time.monotonic() < deadline:
        try:
            job = json.loads(fetch(job_url))
        except HTTPError as error:
            if not restarting or error.code not in (502, 503, 504):
                raise
        except (URLError, TimeoutError):
            if not restarting:
                raise
        else:
            last_status = job["status"]
            if last_status == "succeeded":
                require(set(ARTIFACTS).issubset(job["files"]), "Result is missing artifacts")
                return
            require(last_status in {"queued", "running"} and not restarting,
                    f"Job {last_status}: {job.get('error') or 'completed result was lost'}")
        time.sleep(0.5)
    raise TimeoutError(f"Job did not succeed within {timeout}s (last status: {last_status})")


def read_artifacts(job_url):
    return {name: fetch(f"{job_url}/files/{name}") for name in ARTIFACTS}


def near(actual, expected, name):
    require(math.isclose(actual, expected, rel_tol=0, abs_tol=TOLERANCE),
            f"{name}: got {actual}, expected {expected} (absolute tolerance {TOLERANCE:g})")


def verify_artifacts(files):
    report = json.loads(files["metrics.json"])
    require(report["profile"] == DEFAULT_PROFILE and report["vicinity_A"] == 4.0, "Wrong TAP profile")
    reference = report["local_comparison"]
    require(reference["reference_id"] == f"{DEFAULT_PROFILE}-CST-2024-Run1" and reference["n"] == 664, "Wrong local reference")
    require(hashlib.sha256(files["fv.pdb"]).hexdigest() == report["sha256_pdb"], "PDB hash mismatch")

    metrics = report["metrics"]
    require(set(metrics) == METRICS, "Expected exactly five TAP metrics")
    require(type(metrics["Ltot"]) is int and metrics["Ltot"] > 0, "Ltot must be a positive integer")
    require(all(type(value) in (int, float) and math.isfinite(value) for value in metrics.values()),
            "The TAP metrics must all be finite numbers")

    rows = list(csv.DictReader(io.StringIO(files["residues.csv"].decode("utf-8"), newline="")))
    require(len(rows) == report["residues"], "Residue count differs from report")
    csv_ids = {(row["chain"], int(row["imgt_number"]), row["insertion_code"]) for row in rows}
    pdb_ids = {(line[21:22].decode("ascii"), int(line[22:26]), line[26:27].strip().decode("ascii"))
               for line in files["fv.pdb"].splitlines() if line.startswith(b"ATOM  ")}
    require(len(csv_ids) == len(rows) and csv_ids == pdb_ids, "Residue identities differ between CSV and PDB")
    require({chain for chain, _, _ in pdb_ids} == {"H", "L"}, "Expected both VH and VL in the result")

    cdr_lengths = {f"{chain}{cdr}": sum(row["chain"] == chain and row["cdr"] == str(cdr) for row in rows)
                   for chain in ("H", "L") for cdr in (1, 2, 3)}
    require(cdr_lengths == report["cdr_lengths"], "CDR lengths differ between CSV and report")
    require(sum(cdr_lengths.values()) == metrics["Ltot"], "Ltot differs from the six CDR lengths")
    for name in PATCH_METRICS:
        near(math.fsum(float(row[f"{name.lower()}_contribution"]) for row in rows), metrics[name], f"{name} contribution sum")
    for row in rows:
        require(float(row["q_patch"]) == float(row["q_sfv"]) == float(row["q_nominal"]), "Expected nominal charges")
    for chain in ("H", "L"):
        total = math.fsum(float(row["q_sfv"]) for row in rows if row["chain"] == chain and row["surface"] == "1")
        near(total, report["surface_charge"][chain], f"{chain} surface charge")
    near(math.prod(report["surface_charge"].values()), metrics["SFvCSP"], "SFvCSP surface charge product")
    return report, rows


def verify_fixed_pdb(report, files, fixture):
    expected = json.loads((EXAMPLES / "result/metrics.json").read_bytes())
    require(report["sha256_pdb"] == expected["sha256_pdb"] and files["fv.pdb"] == fixture.read_bytes(),
            "Expected the unchanged fixed PDB")
    require(report["cdr_lengths"] == expected["cdr_lengths"], "Numeric regression in CDR lengths")
    require(report["metrics"]["Ltot"] == expected["metrics"]["Ltot"], "Numeric regression in Ltot")
    require(report["local_comparison"] == expected["local_comparison"], "Local reference comparison changed")
    for name in sorted(METRICS - {"Ltot"}):
        near(report["metrics"][name], expected["metrics"][name], name)


def fasta_sequences(fixture):
    sequences = {}
    for line in fixture.read_text(encoding="ascii").splitlines():
        if line.startswith(">"):
            chain = line[1:]
            sequences[chain] = ""
        elif line:
            sequences[chain] += line.strip()
    return sequences


def verify_fasta(report, rows, fixture):
    sequences = fasta_sequences(fixture)
    actual = {chain: "".join(row["aa"] for row in rows if row["chain"] == chain) for chain in ("H", "L")}
    require(actual == sequences, "Predicted Fv does not contain both complete input sequences")
    require(report["structure"]["builder"] == "ABodyBuilder2", "Expected ABodyBuilder2 to generate the structure")


def archive_page(base, **parameters):
    query = f"?{urlencode(parameters)}" if parameters else ""
    return json.loads(fetch(f"{base}/api/jobs{query}"))


def verify_batch_archive(base, expected, *, succeeded=False):
    archive = archive_page(base)["jobs"]
    submitted = [job for job in archive if job["job_id"] in expected]
    require([job["job_id"] for job in submitted] == list(reversed(expected)),
            "Archive must show submitted clones in newest-first order")
    for job in submitted:
        require(job["name"] == expected[job["job_id"]] and job["kind"] == "fasta",
                "Archive lost the clone name or input type")
        require(job["profile"] == DEFAULT_PROFILE and job["created_at"] and job["updated_at"],
                "Archive lost profile or timestamps")
        if succeeded:
            require(job["status"] == "succeeded" and job["error"] is None,
                    f"Archive reported an unexpected result for {job['name']}")


def verify_archive_cursor(base):
    first = archive_page(base, limit=1)
    require(len(first["jobs"]) == 1 and type(first["next_before"]) is int,
            "Single-item archive page must offer a cursor when older jobs exist")
    second = archive_page(base, limit=1, before=first["next_before"])
    require(len(second["jobs"]) == 1 and second["jobs"][0]["job_id"] != first["jobs"][0]["job_id"],
            "Archive cursor must return a distinct older job")


def verify_batch(base, fixture, timeout, restart):
    sequences = fasta_sequences(fixture)
    vh, vl = sequences["H"], sequences["L"]
    title = f"DAP batch {uuid4().hex[:10]}"

    def clone(name):
        return f">{name}\r\n{vh}:\r\n{vl}\r\n"

    rejected = f"{title} partial"
    malformed = f"{title} invalid"
    invalid = (clone(rejected) + f">{malformed}\r\n{vh}:\r\n").encode("utf-8")
    try:
        post_upload(base, "invalid-batch.fasta", invalid)
    except HTTPError as error:
        with error:
            require(error.code == 422, f"Malformed batch returned HTTP {error.code}, expected 422")
            require(malformed in json.load(error)["detail"], "Format error should name the invalid clone")
    else:
        raise ValueError("Malformed batch was accepted")
    require(all(job["name"] not in {rejected, malformed} for job in archive_page(base)["jobs"]),
            "Malformed batch partially enqueued clones")

    first, second = f"{title} first", f"{title} second"
    wrapped = f">{second}\r\n{vh[:50].lower()}\r\n{vh[50:].lower()}:\r\n{vl[:50]}\r\n{vl[50:]}\r\n"
    payload = ("\ufeff" + clone(first) + wrapped).encode("utf-8")
    response = post_upload(base, "clones.fasta", payload)
    jobs = response["jobs"]
    require([job["name"] for job in jobs] == [first, second], "Batch response did not keep FASTA header order")
    expected = {str(UUID(job["job_id"])): job["name"] for job in jobs}
    require(len(expected) == 2 and response["job_id"] == next(iter(expected)), "Batch must return two distinct job IDs")
    require(all(job["status"] == "queued" for job in jobs), "Batch response should mark clones as queued")
    print(f"Batch accepted as jobs {', '.join(expected)}", flush=True)
    verify_batch_archive(base, expected)
    verify_archive_cursor(base)

    results = {}
    for job_id, name in expected.items():
        url = f"{base}/api/jobs/{job_id}"
        await_success(url, timeout)
        files = read_artifacts(url)
        report, rows = verify_artifacts(files)
        verify_fasta(report, rows, fixture)
        results[url] = files
        print(f"PASS clone {name}: {len(rows)} residues; {report['metrics']}", flush=True)
    verify_batch_archive(base, expected, succeeded=True)
    if restart:
        subprocess.run(["docker", "compose", "restart", "app"], cwd=ROOT, check=True, timeout=timeout)
        for url, files in results.items():
            await_success(url, timeout, restarting=True)
            require(read_artifacts(url) == files, "Completed batch artifacts changed after Compose restart")
        verify_batch_archive(base, expected, succeeded=True)
    print("PASS BATCH: malformed batch rejected, both clones and archive verified")


def verify_deleted(url):
    fetch(url, status=404)
    for filename in ARTIFACTS:
        fetch(f"{url}/files/{filename}", status=404)


def verify_deletion(base, fixture, timeout):
    archive_url = f"{base}/api/jobs"
    require(not archive_page(base)["jobs"], "Deletion requires an initially empty disposable archive")

    def add_job():
        return f"{archive_url}/{submit(base, fixture)}"

    def archive_urls():
        return {f"{archive_url}/{job['job_id']}" for job in archive_page(base)["jobs"]}

    def clear_archive():
        return json.loads(fetch(archive_url, method="DELETE"))["deleted"]

    first, second = add_job(), add_job()
    for url in (first, second):
        await_success(url, timeout)
        read_artifacts(url)
    fetch(first, method="DELETE", status=204)
    fetch(first, method="DELETE", status=404)
    verify_deleted(first)
    require(archive_urls() == {second}, "Individual deletion affected another job")

    running, protected = add_job(), add_job()
    fetch(protected, method="DELETE", status=409)
    deleted = clear_archive()
    remaining = archive_urls()
    require(protected in remaining and remaining <= {running, protected}, "Purge removed an active job or retained a terminal one")
    require(deleted == 3 - len(remaining), "Wrong purge count")
    verify_deleted(second)
    for url in remaining:
        await_success(url, timeout)
    require(clear_archive() == len(remaining), "Purge did not remove all newly completed jobs")
    for url in (running, protected):
        verify_deleted(url)
    require(clear_archive() == 0 and not archive_urls(), "Purging an empty archive should be a no-op")
    print("PASS DELETION: single deletion, active jobs, all-result purge and empty archive verified")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("scenario", choices=("pdb", "fasta", "batch", "deletion"))
    parser.add_argument("--url", default="http://127.0.0.1:8765", help="Base URL, including any application prefix")
    parser.add_argument("--timeout", type=int, default=360, help="Maximum wait for each job or restart in seconds")
    parser.add_argument("--restart", action="store_true", help="Restart the Compose app after successful FASTA jobs")
    parser.add_argument("--disposable-archive", action="store_true", help="Run deletion against an empty disposable archive")
    args = parser.parse_args()
    if args.restart and args.scenario not in {"fasta", "batch"}:
        parser.error("--restart applies to the FASTA and batch scenarios")
    if args.timeout < 1:
        parser.error("--timeout must be positive")

    base = args.url.rstrip("/")
    if args.scenario == "deletion":
        if not args.disposable_archive:
            parser.error("deletion requires --disposable-archive")
        verify_deletion(base, EXAMPLES / "result/fv.pdb", args.timeout)
        return
    fixture = EXAMPLES / ("result/fv.pdb" if args.scenario == "pdb" else "oxford_example.fasta")
    if args.scenario == "batch":
        verify_batch(base, fixture, args.timeout, args.restart)
        return
    if args.scenario == "pdb":
        post_upload(base, fixture.name, fixture.read_bytes(), "contact-local-v1", status=422)
        fetch(f"{base}/api/tap/reference/contact-local-v1", status=404)
    job_id = submit(base, fixture)
    job_url = f"{base}/api/jobs/{job_id}"
    print(f"{args.scenario.upper()} accepted as job {job_id}", flush=True)
    await_success(job_url, args.timeout)
    files = read_artifacts(job_url)
    report, rows = verify_artifacts(files)
    if args.scenario == "pdb":
        verify_fixed_pdb(report, files, fixture)
    else:
        verify_fasta(report, rows, fixture)
    if args.restart:
        subprocess.run(["docker", "compose", "restart", "app"], cwd=ROOT, check=True, timeout=args.timeout)
        await_success(job_url, args.timeout, restarting=True)
        require(read_artifacts(job_url) == files, "Completed artifacts changed after Compose restart")
    print(f"PASS {args.scenario.upper()}: {len(rows)} residues; {report['metrics']}")


if __name__ == "__main__":
    try:
        main()
    except (KeyError, OSError, TypeError, ValueError, subprocess.SubprocessError) as error:
        raise SystemExit(f"FAIL: {error}") from None
