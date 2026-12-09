"""Prepare the four public ABodyBuilder2 weights before moving the analysis offline."""
import argparse
import hashlib
import re
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from http.client import IncompleteRead
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen


WEIGHTS = {
    "antibody_model_1": "b63013452ad420b9bb3eeb6968216a6e",
    "antibody_model_2": "e640916c5f1f8d5d8b2090688b6da64a",
    "antibody_model_3": "4b87b871b195ad4c53d9ee557bd2a47d",
    "antibody_model_4": "f731fe2474f0d4533a27aa9412844d47",
}
WEIGHT_SIZES = {
    "antibody_model_1": 61050011,
    "antibody_model_2": 214267291,
    "antibody_model_3": 214267291,
    "antibody_model_4": 214267291,
}
CHUNK_SIZE = 16 * 1024 * 1024
READ_SIZE = 1024 * 1024
MAX_ATTEMPTS = 5


def digest(path):
    checksum = hashlib.md5()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(READ_SIZE), b""):
            checksum.update(chunk)
    return checksum.hexdigest()


def checked_weights(folder):
    if folder is None:
        raise ValueError("Supply --weights DIR containing the four ABodyBuilder2 antibody_model files.")
    for name, checksum in WEIGHTS.items():
        target = folder / name
        if not target.is_file() or digest(target) != checksum:
            raise ValueError(f"Missing or invalid Zenodo 7258553 weight: {target}")


def transfer_range(url, dest, end, size, attempt):
    start = dest.tell()
    # Include the requested span in the URL so an intermediary cache cannot
    # replay a different partial response for the same file.
    request = Request(f"{url}?dap_range={start}-{end}-{attempt}", headers={
        "Range": f"bytes={start}-{end}", "Accept-Encoding": "identity",
    })
    with urlopen(request, timeout=60) as remote:
        span = remote.headers.get("Content-Range", "")
        match = re.fullmatch(r"bytes (\d+)-(\d+)/(\d+)", span)
        if remote.status != 206 or not match:
            raise ValueError(f"Expected HTTP 206 with Content-Range, got HTTP {remote.status} {span!r}")
        first, last, total = map(int, match.groups())
        if first != start or total != size or not first <= last <= end:
            raise ValueError(f"Unexpected Content-Range {span!r}")
        while dest.tell() <= last:
            data = remote.read(min(READ_SIZE, last + 1 - dest.tell()))
            if not data:
                raise IncompleteRead(b"", last + 1 - dest.tell())
            dest.write(data)


def download_weight(name, folder):
    checksum, size = WEIGHTS[name], WEIGHT_SIZES[name]
    target = folder / name
    if target.is_file() and target.stat().st_size == size and digest(target) == checksum:
        print(f"Verified {name}", flush=True)
        return

    url = f"https://zenodo.org/api/records/7258553/files/{name}/content"
    with tempfile.TemporaryDirectory(dir=folder) as tmp:
        staged = Path(tmp) / name
        with staged.open("wb") as dest:
            while dest.tell() < size:
                end = min(dest.tell() + CHUNK_SIZE, size) - 1
                for attempt in range(1, MAX_ATTEMPTS + 1):
                    try:
                        transfer_range(url, dest, end, size, attempt)
                    except (OSError, IncompleteRead, ValueError) as error:
                        if attempt == MAX_ATTEMPTS:
                            raise RuntimeError(f"Could not download {name} at byte {dest.tell()}: {error}") from error
                        delay = 2
                        if isinstance(error, HTTPError) and error.code == 429:
                            retry_after = error.headers.get("Retry-After", "")
                            delay = min(30, int(retry_after)) if retry_after.isdecimal() else 10
                        print(f"Retrying {name} from byte {dest.tell()}: {error}", file=sys.stderr, flush=True)
                        time.sleep(delay)
                    else:
                        break
                print(f"{name}: {dest.tell()}/{size} bytes", flush=True)
        if staged.stat().st_size != size or digest(staged) != checksum:
            raise RuntimeError(f"Size or checksum mismatch for {name}")
        staged.replace(target)
        print(f"Downloaded and verified {name}", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    args = parser.parse_args()
    args.folder.mkdir(parents=True, exist_ok=True)
    with ThreadPoolExecutor(max_workers=len(WEIGHTS)) as executor:
        downloads = [executor.submit(download_weight, name, args.folder) for name in WEIGHTS]
        for download in downloads:
            download.result()


if __name__ == "__main__":
    main()
