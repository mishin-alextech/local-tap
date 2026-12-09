"""Same-origin web API and static frontend for DAP."""

import logging
import os
from contextlib import asynccontextmanager
from pathlib import Path
from uuid import UUID

from fastapi import FastAPI, HTTPException, Query, Request, Response, status
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from python_multipart.exceptions import MultipartParseError
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import UploadFile

from tap_local.profiles import DEFAULT_PROFILE

from .fasta import AMINO_ACIDS, pair_fasta, parse_fasta
from .queue import ARTIFACTS, ROOT, ActiveJobError, JobQueue
from .tap_reference import load_reference


LIMIT = 4 * 1024 * 1024
LOGGER = logging.getLogger(__name__)
EXTENSIONS = {".pdb": "pdb", ".ent": "pdb", ".fa": "fasta", ".fasta": "fasta", ".faa": "fasta", ".fas": "fasta"}
MIME_TYPES = {"fv.pdb": "chemical/x-pdb", "metrics.json": "application/json",
              "residues.csv": "text/csv", "model.log": "text/plain"}
EXAMPLE = ROOT / "tap_local" / "examples" / "result"
CSP = ("default-src 'self'; connect-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
       "img-src 'self' data: blob:; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; "
       "frame-ancestors 'none'; form-action 'self'")


def path_from_env(name, default):
    return Path(os.environ.get(name, default)).resolve()


def require_same_origin(request):
    origin = request.headers.get("origin")
    if origin and origin.rstrip("/") != f"{request.url.scheme}://{request.url.netloc}":
        raise HTTPException(403, "Откройте приложение DAP.")


async def bounded_request(request):
    payload = bytearray()
    async for chunk in request.stream():
        if len(payload) + len(chunk) > LIMIT + 64 * 1024:
            raise HTTPException(413, "Максимальный размер файла — 4 МиБ.")
        payload.extend(chunk)

    async def receive():
        return {"type": "http.request", "body": bytes(payload), "more_body": False}

    return Request(request.scope, receive)


def get_text(form, key, default=""):
    values = form.getlist(key)
    if not values:
        return default
    if len(values) != 1 or not isinstance(values[0], str):
        raise HTTPException(422, "Проверьте поля задания.")
    return values[0]


async def input_from_form(form):
    profile = get_text(form, "profile", DEFAULT_PROFILE)
    if profile != DEFAULT_PROFILE:
        raise HTTPException(422, f"Для новых заданий доступен только профиль {DEFAULT_PROFILE}.")
    vh = "".join(get_text(form, "vh").split())
    vl = "".join(get_text(form, "vl").split())
    name = get_text(form, "sample_name").strip()
    upload = form.get("file")

    if isinstance(upload, UploadFile) and upload.filename:
        if vh or vl:
            raise HTTPException(422, "Выберите файл или введите пару VH/VL.")
        filename = upload.filename.replace("\\", "/").rsplit("/", 1)[-1]
        kind = EXTENSIONS.get(Path(filename).suffix.lower())
        if kind is None:
            raise HTTPException(422, "Поддерживаются файлы PDB и FASTA.")
        payload = await upload.read(LIMIT + 1)
        if not payload.strip():
            raise HTTPException(422, "Выбранный файл пуст.")
        if len(payload) > LIMIT:
            raise HTTPException(413, "Максимальный размер файла — 4 МиБ.")
        label = (name or filename)[:128]
        if kind == "fasta":
            try:
                named, clones = parse_fasta(payload, label)
            except ValueError as error:
                raise HTTPException(422, str(error)) from None
            return [(clone, kind, paired) for clone, paired in clones], named
        return [(label, kind, payload)], False

    if not vh or not vl:
        raise HTTPException(422, "Введите обе последовательности VH/VL или загрузите файл.")
    pair = vh + vl
    if not pair.isascii() or not set(pair.upper()).issubset(AMINO_ACIDS):
        raise HTTPException(422, "Используйте стандартные однобуквенные обозначения аминокислот.")
    return [((name or "Пара VH/VL")[:128], "fasta", pair_fasta(vh, vl))], False


def artifact_response(path, name):
    if not path.is_file():
        raise HTTPException(404, "Файл не найден.")
    return FileResponse(path, media_type=MIME_TYPES[name], filename=name,
                        headers={"Cache-Control": "no-store"})


def create_app():
    data_dir = path_from_env("DAP_DATA_DIR", ROOT / ".dap-data")
    weights_dir = path_from_env("DAP_WEIGHTS_DIR", ROOT / "tap_local" / "weights")
    dist_dir = path_from_env("DAP_DIST_DIR", ROOT / "frontend" / "dist")

    @asynccontextmanager
    async def lifespan(app):
        queue = JobQueue(data_dir, weights_dir)
        await run_in_threadpool(queue.start)
        app.state.queue = queue
        try:
            yield
        finally:
            await run_in_threadpool(queue.close)

    app = FastAPI(title="DAP", docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)

    @app.middleware("http")
    async def local_resources(request, call_next):
        response = await call_next(request)
        response.headers["Content-Security-Policy"] = CSP
        response.headers["X-Content-Type-Options"] = "nosniff"
        return response

    @app.post("/api/jobs", status_code=status.HTTP_202_ACCEPTED)
    async def submit_job(request: Request):
        require_same_origin(request)
        content_type = request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
        if content_type not in {"multipart/form-data", "application/x-www-form-urlencoded"}:
            raise HTTPException(415, "Загрузите данные через форму DAP.")
        form_request = await bounded_request(request)
        try:
            async with form_request.form(max_files=1, max_fields=5, max_part_size=8192) as form:
                inputs, named = await input_from_form(form)
        except MultipartParseError:
            raise HTTPException(422, "Не удалось прочитать данные формы.") from None
        jobs = await run_in_threadpool(request.app.state.queue.submit_many, inputs)
        result = {"job_id": jobs[0]["job_id"]}
        if named:
            result["jobs"] = jobs
        return result

    @app.get("/api/jobs")
    def list_jobs(request: Request, response: Response,
                  before: int | None = Query(default=None, ge=1, le=9_223_372_036_854_775_807),
                  limit: int = Query(default=100, ge=1, le=100)):
        response.headers["Cache-Control"] = "no-store"
        return request.app.state.queue.list_jobs(before=before, limit=limit)

    @app.delete("/api/jobs")
    def clear_archive(request: Request):
        require_same_origin(request)
        return {"deleted": request.app.state.queue.clear_archive()}

    @app.delete("/api/jobs/{job_id}", status_code=status.HTTP_204_NO_CONTENT)
    def delete_job(job_id: UUID, request: Request):
        require_same_origin(request)
        try:
            deleted = request.app.state.queue.delete(str(job_id))
        except ActiveJobError:
            raise HTTPException(409, "Задание можно удалить после завершения расчёта.") from None
        if not deleted:
            raise HTTPException(404, "Задание не найдено.")
        return Response(status_code=status.HTTP_204_NO_CONTENT)

    @app.get("/api/jobs/{job_id}")
    def get_job(job_id: UUID, request: Request, response: Response):
        queue = request.app.state.queue
        job = queue.get(str(job_id))
        if job is None:
            raise HTTPException(404, "Задание не найдено.")
        response.headers["Cache-Control"] = "no-store"
        return {"job_id": job["id"], "name": job["name"], "status": job["status"], "profile": job["profile"],
                "error": job["error"], "files": queue.files(job)}

    @app.get("/api/jobs/{job_id}/files/{name}")
    def get_job_file(job_id: UUID, name: str, request: Request):
        queue = request.app.state.queue
        job = queue.get(str(job_id))
        if job is None or name not in queue.files(job):
            raise HTTPException(404, "Файл не найден.")
        return artifact_response(queue.result(str(job_id)) / name, name)

    @app.get("/api/example/{name}")
    def get_example_file(name: str):
        if name not in ARTIFACTS:
            raise HTTPException(404, "Файл не найден.")
        return artifact_response(EXAMPLE / name, name)

    @app.get("/api/tap/reference/{profile}")
    def tap_reference(profile: str, response: Response):
        if profile != DEFAULT_PROFILE:
            raise HTTPException(404, "Референс для этого профиля не найден.")
        try:
            reference = load_reference(profile)
        except (OSError, ValueError, KeyError, TypeError):
            LOGGER.exception("Cannot load TAP reference %s", profile)
            raise HTTPException(503, "Данные локального референса TAP недоступны.") from None
        response.headers["Cache-Control"] = "public, max-age=300"
        return reference

    if dist_dir.is_dir():
        app.mount("/", StaticFiles(directory=dist_dir, html=True), name="frontend")
    else:
        @app.get("/")
        def missing_frontend():
            raise HTTPException(503, "Сборка веб-интерфейса пока недоступна.")

    return app


app = create_app()
