FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS frontend-build
WORKDIR /build
COPY frontend/package.json frontend/package-lock.json ./
RUN SCARF_ANALYTICS=false npm ci --no-audit --no-fund
COPY frontend/ ./
RUN npm run build

FROM python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64 AS python-deps
RUN apt-get update \
    && apt-get install -y --no-install-recommends gcc libc6-dev \
    && rm -rf /var/lib/apt/lists/*
RUN python -m venv /opt/dap
ENV PATH="/opt/dap/bin:${PATH}"
COPY tap_local/requirements.txt /tmp/tap-requirements.txt
RUN pip install --no-cache-dir --index-url https://download.pytorch.org/whl/cpu 'torch==2.7.1' \
    && pip install --no-cache-dir -r /tmp/tap-requirements.txt

FROM python-deps AS web-deps
COPY dap_web/requirements.txt /tmp/web-requirements.txt
RUN pip install --no-cache-dir -r /tmp/web-requirements.txt && pip check

FROM python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64 AS dap
RUN apt-get update \
    && apt-get install -y --no-install-recommends hmmer libgomp1 \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /data /run/dap /weights \
    && chown 10001:10001 /data /run/dap
COPY --from=web-deps /opt/dap /opt/dap
ENV PATH="/opt/dap/bin:${PATH}" \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    DAP_DATA_DIR=/data \
    DAP_WEIGHTS_DIR=/weights
WORKDIR /app
COPY dap_web/ ./dap_web/
COPY tap_local/tap_local.py tap_local/profiles.py tap_local/weights.py ./tap_local/
COPY tap_local/validation/local_reference_tap_web_heavy_v1.json tap_local/validation/tap-web-heavy-v1-run1.csv ./tap_local/validation/
COPY tap_local/examples/result/ ./tap_local/examples/result/
COPY --from=frontend-build /build/dist/ ./frontend/dist/
USER 10001:10001
CMD ["sh", "-c", "rm -f /run/dap/api.sock && exec uvicorn dap_web.app:app --uds /run/dap/api.sock --workers 1"]
