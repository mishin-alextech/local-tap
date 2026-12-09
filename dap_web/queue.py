"""Persistent FIFO queue for the local TAP CLI."""

import csv
import hashlib
import json
import logging
import math
import re
import shutil
import sqlite3
import subprocess
import sys
import threading
from contextlib import closing
from pathlib import Path
from uuid import UUID, uuid4

from tap_local.profiles import DEFAULT_PROFILE, LEGACY_PROFILE, PROFILES


ROOT = Path(__file__).resolve().parents[1]
CLI = ROOT / "tap_local" / "tap_local.py"
ARTIFACTS = ("fv.pdb", "metrics.json", "residues.csv", "model.log")
REQUIRED_ARTIFACTS = ARTIFACTS[:3]
METRICS = ("Ltot", "PSH", "PPC", "PNC", "SFvCSP")
INTERRUPTED = "Расчёт прерван при остановке сервиса."
RETIRED_PROFILE = "Профиль этого задания снят с поддержки. Отправьте исходные данные на новый расчёт."
ARCHIVED = "status IN ('succeeded', 'failed', 'interrupted')"
LOGGER = logging.getLogger(__name__)


class ActiveJobError(Exception):
    """The queued or running job must finish before it can be removed."""


def complete_result(folder, profile):
    """Check the atomically published CLI output against its JSON metadata."""
    if not all((folder / name).is_file() for name in REQUIRED_ARTIFACTS):
        return False
    try:
        report = json.loads((folder / "metrics.json").read_text(encoding="utf-8"))
        radius = 4.5 if profile == LEGACY_PROFILE else PROFILES[profile].radius
        if report["profile"] != profile or report["vicinity_A"] != radius:
            return False
        metrics = report["metrics"]
        if not all(type(metrics[key]) in (int, float) and math.isfinite(metrics[key]) for key in METRICS):
            return False
        with (folder / "fv.pdb").open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != report["sha256_pdb"]:
                return False
        with (folder / "residues.csv").open(encoding="utf-8", newline="") as stream:
            rows = csv.DictReader(stream)
            return {"chain", "imgt", "aa"}.issubset(rows.fieldnames or ()) and sum(1 for _ in rows) == report["residues"] > 0
    except (OSError, ValueError, TypeError, KeyError, OverflowError, csv.Error):
        return False


def failure_message(log_path, kind):
    with log_path.open("rb") as stream:
        stream.seek(max(0, log_path.stat().st_size - 8192))
        lines = stream.read().decode("utf-8", errors="replace").splitlines()
    last_line = lines[-1] if lines else ""
    messages = {
        "ValueError: Supply one model containing only the H and L variable domains.": "PDB должен содержать одну полную модель с цепями H и L.",
        "ValueError: The FASTA must contain exactly one >H and one >L.": "В FASTA нужны ровно две записи с заголовками >H и >L.",
        "ValueError: Use the 20 standard amino acids in each variable domain.": "Используйте стандартные однобуквенные обозначения аминокислот.",
        "ValueError: No VH–VL heavy-atom contact within 7.5 Å.": "В PDB отсутствует контакт между цепями VH и VL.",
        "RuntimeError: ImmuneBuilder exhausted its refinement attempts.": "Моделирование завершилось ошибкой релаксации OpenMM.",
    }
    if last_line in messages:
        return messages[last_line]
    if match := re.fullmatch(r"ValueError: Chain ([HL]) contains a break or an invalid peptide bond\.", last_line):
        return f"Цепь {match[1]} содержит разрыв или неверную пептидную связь."
    if match := re.fullmatch(r"ValueError: Chain ([HL]) is incomplete or uses numbering different from ANARCI IMGT\.", last_line):
        return f"Проверьте полноту цепи {match[1]} и её нумерацию IMGT."
    if match := re.fullmatch(r"ValueError: Only complete variable domains are accepted, including in chain ([HL])\.", last_line):
        return f"Для цепи {match[1]} нужен полный вариабельный домен."
    if last_line.startswith("ValueError: Incomplete or unexpected heavy atoms at "):
        return "PDB содержит неполный или неожиданный набор тяжёлых атомов."
    if last_line.startswith("ValueError: Unsupported residue or alternate conformation at "):
        return "PDB содержит неподдерживаемый остаток или альтернативную конформацию."
    if match := re.fullmatch(r"ValueError: Missing or invalid Zenodo 7258553 weight: .*[/\\](antibody_model_[1-4])", last_line):
        return f"Файл весов {match[1]} отсутствует или не прошёл проверку."
    return "Расчёт PDB завершился ошибкой. Проверьте структуру и нумерацию IMGT." if kind == "pdb" else "Расчёт FASTA завершился ошибкой. Проверьте пару вариабельных доменов."


class JobQueue:
    def __init__(self, data_dir, weights_dir):
        self.jobs = data_dir / "jobs"
        self.removed = self.jobs / ".removed"
        self.db = data_dir / "jobs.sqlite3"
        self.weights_dir = weights_dir
        self.stop = threading.Event()
        self.wake = threading.Event()
        self.worker = threading.Thread(target=self._work, name="tap-worker", daemon=True)

    def _connect(self):
        conn = sqlite3.connect(self.db, isolation_level=None)
        conn.row_factory = sqlite3.Row
        return closing(conn)

    def start(self):
        self.removed.mkdir(parents=True, exist_ok=True)
        with self._connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            conn.execute(f"""
                CREATE TABLE IF NOT EXISTS jobs (
                    ordinal INTEGER PRIMARY KEY,
                    id TEXT UNIQUE NOT NULL,
                    name TEXT NOT NULL,
                    kind TEXT NOT NULL,
                    profile TEXT NOT NULL DEFAULT '{DEFAULT_PROFILE}',
                    status TEXT NOT NULL,
                    error TEXT,
                    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
                )
            """)
            columns = {row["name"] for row in conn.execute("PRAGMA table_info(jobs)")}
            if "profile" not in columns:
                conn.execute(f"ALTER TABLE jobs ADD COLUMN profile TEXT NOT NULL DEFAULT '{LEGACY_PROFILE}'")
            running = conn.execute("SELECT id, profile FROM jobs WHERE status = 'running'").fetchall()
            self._recover_removals(conn)
            conn.commit()
        for row in running:
            if row["profile"] == DEFAULT_PROFILE:
                self._reconcile(row["id"], row["profile"], "interrupted", INTERRUPTED)
            else:
                self._reconcile(row["id"], row["profile"], "failed", RETIRED_PROFILE)
        self.worker.start()

    def close(self):
        self.stop.set()
        self.wake.set()
        self.worker.join()

    def submit(self, name, kind, payload, *, profile=DEFAULT_PROFILE):
        return self.submit_many([(name, kind, payload)], profile=profile)[0]["job_id"]

    def submit_many(self, inputs, *, profile=DEFAULT_PROFILE):
        if profile != DEFAULT_PROFILE:
            raise ValueError(f"Unsupported TAP profile: {profile}")
        staged = []
        entries = []
        try:
            for name, kind, payload in inputs:
                if kind not in {"pdb", "fasta"}:
                    raise ValueError(f"Unknown input kind: {kind}")
                job_id = str(uuid4())
                folder = self.jobs / job_id
                folder.mkdir()
                source = folder / f"input.{kind}"
                staged.append(source)
                source.write_bytes(payload)
                entries.append((job_id, name, kind, profile))
            with self._connect() as conn:
                conn.execute("BEGIN")
                conn.executemany(
                    "INSERT INTO jobs (id, name, kind, profile, status) VALUES (?, ?, ?, ?, 'queued')", entries,
                )
                conn.commit()
        except Exception:
            for source in staged:
                try:
                    source.unlink(missing_ok=True)
                    source.parent.rmdir()
                except OSError:
                    LOGGER.exception("Could not remove rejected input for job %s", source.parent.name)
            raise
        self.wake.set()
        return [{"job_id": job_id, "name": name, "status": "queued"} for job_id, name, _, _ in entries]

    def get(self, job_id):
        with self._connect() as conn:
            return conn.execute("SELECT id, name, profile, status, error FROM jobs WHERE id = ?", (job_id,)).fetchone()

    def list_jobs(self, *, before, limit):
        where = "" if before is None else "WHERE ordinal < ?"
        params = (limit + 1,) if before is None else (before, limit + 1)
        with self._connect() as conn:
            rows = conn.execute(f"""
                SELECT ordinal, id AS job_id, name, status, profile, error, kind,
                       strftime('%Y-%m-%dT%H:%M:%SZ', created_at) AS created_at,
                       strftime('%Y-%m-%dT%H:%M:%SZ', updated_at) AS updated_at
                FROM jobs {where} ORDER BY ordinal DESC LIMIT ?
            """, params).fetchall()
        jobs = [dict(row) for row in rows[:limit]]
        next_before = rows[limit - 1]["ordinal"] if len(rows) > limit else None
        for job in jobs:
            del job["ordinal"]
        return {"jobs": jobs, "next_before": next_before}

    def delete(self, job_id):
        return bool(self._remove_archive_rows(job_id))

    def clear_archive(self):
        return self._remove_archive_rows()

    def _remove_archive_rows(self, job_id=None):
        selection = "" if job_id is None else "AND id = ?"
        params = () if job_id is None else (job_id,)
        moved = []
        with self._connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            rows = conn.execute(f"DELETE FROM jobs WHERE {ARCHIVED} {selection} RETURNING id", params).fetchall()
            if job_id is not None and not rows and conn.execute("SELECT 1 FROM jobs WHERE id = ?", params).fetchone():
                raise ActiveJobError()

            # Keep the inputs and results recoverable until the archive transaction commits.
            try:
                for row in rows:
                    identifier = str(UUID(row["id"]))
                    source = self.jobs / identifier
                    if source.exists():
                        folder = self.removed / identifier
                        source.rename(folder)
                        moved.append(folder)
                conn.commit()
            except Exception:
                for folder in moved:
                    try:
                        folder.rename(self.jobs / folder.name)
                    except OSError:
                        LOGGER.exception("Could not restore job folder %s", folder.name)
                raise

        for folder in moved:
            self._discard_removed(folder)
        return len(rows)

    def _recover_removals(self, conn):
        for folder in self.removed.iterdir():
            try:
                identifier = str(UUID(folder.name))
            except ValueError:
                continue
            if folder.name != identifier or folder.is_symlink() or not folder.is_dir():
                continue
            if conn.execute("SELECT 1 FROM jobs WHERE id = ?", (identifier,)).fetchone():
                folder.rename(self.jobs / identifier)
            else:
                self._discard_removed(folder)

    def _discard_removed(self, folder):
        try:
            removal_dir = self.removed.resolve()
            if removal_dir.parent != self.jobs.resolve() or folder.resolve().parent != removal_dir:
                raise OSError("Job folder is outside the removal directory")
            shutil.rmtree(folder)
        except FileNotFoundError:
            pass
        except OSError:
            LOGGER.exception("Could not clean up deleted job %s", folder.name)

    def result(self, job_id):
        return self.jobs / job_id / "result"

    def files(self, job):
        if job["status"] == "succeeded":
            result = self.result(job["id"])
            if all((result / name).is_file() for name in REQUIRED_ARTIFACTS):
                return [name for name in ARTIFACTS if (result / name).is_file()]
        return []

    def _claim(self):
        with self._connect() as conn:
            return conn.execute("""
                UPDATE jobs SET status = 'running', updated_at = CURRENT_TIMESTAMP
                WHERE ordinal = (SELECT ordinal FROM jobs WHERE status = 'queued' ORDER BY ordinal LIMIT 1)
                  AND NOT EXISTS (SELECT 1 FROM jobs WHERE status = 'running')
                RETURNING id, kind, profile
            """).fetchone()

    def _finish(self, job_id, status, error=None):
        with self._connect() as conn:
            conn.execute("""
                UPDATE jobs SET status = ?, error = ?, updated_at = CURRENT_TIMESTAMP
                WHERE id = ? AND status = 'running'
            """, (status, error, job_id))

    def _reconcile(self, job_id, profile, fallback, error):
        if complete_result(self.result(job_id), profile):
            self._finish(job_id, "succeeded")
        else:
            self._finish(job_id, fallback, error)

    def _work(self):
        while not self.stop.is_set():
            self.wake.clear()
            job = self._claim()
            if job is None:
                self.wake.wait(timeout=1)
                continue
            if job["profile"] != DEFAULT_PROFILE:
                self._reconcile(job["id"], job["profile"], "failed", RETIRED_PROFILE)
                continue
            try:
                self._run(job["id"], job["kind"], job["profile"])
            except Exception:
                LOGGER.exception("TAP job %s failed", job["id"])
                self._reconcile(job["id"], job["profile"], "failed", "Не удалось завершить локальный расчёт.")

    def _run(self, job_id, kind, profile):
        folder = self.jobs / job_id
        args = [sys.executable, str(CLI), f"--{kind}", str(folder / f"input.{kind}"),
                "--profile", profile, "--local-reference", "--out", str(self.result(job_id))]
        if kind == "fasta":
            args.extend(["--weights", str(self.weights_dir)])
        log_path = folder / "cli.log"
        with log_path.open("wb") as log:
            with subprocess.Popen(args, cwd=folder, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT) as process:
                while process.poll() is None:
                    if self.stop.wait(timeout=0.1):
                        process.terminate()
                        try:
                            process.wait(timeout=3)
                        except subprocess.TimeoutExpired:
                            process.kill()
                        break

        if self.stop.is_set():
            self._reconcile(job_id, profile, "interrupted", INTERRUPTED)
        elif process.returncode:
            self._finish(job_id, "failed", failure_message(log_path, kind))
        else:
            self._reconcile(job_id, profile, "failed", "Расчёт не сформировал полный комплект результатов.")
