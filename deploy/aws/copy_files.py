"""Copy every stored file from the old storage server into this one, or back.

`healthdoc copy-live` and `copy-back` run this in the backend image. The database refers to
files by bucket and name, so both stay the same. Each copy is read back and
compared, and it can run again: a file that is already there is replaced.
"""
from __future__ import annotations

import hashlib
import os
import sys
import tempfile
from typing import BinaryIO

from minio import Minio

PIECE = 1024 * 1024


def digest_into(response, file: BinaryIO | None = None) -> str:
    """Read a download to its end, keep it in `file` if given, and return its SHA-256."""
    digest = hashlib.sha256()
    try:
        for piece in response.stream(PIECE):
            digest.update(piece)
            if file is not None:
                file.write(piece)
    finally:
        response.close()
        response.release_conn()
    return digest.hexdigest()


def copy(source: Minio, target: Minio) -> tuple[int, int]:
    files = size = 0
    for bucket in source.list_buckets():
        if not target.bucket_exists(bucket.name):
            target.make_bucket(bucket.name)
        for entry in source.list_objects(bucket.name, recursive=True):
            name = entry.object_name
            details = source.stat_object(bucket.name, name)
            own = {key: value for key, value in (details.metadata or {}).items() if key.lower().startswith("x-amz-meta-")}
            with tempfile.TemporaryFile() as file:
                expected = digest_into(source.get_object(bucket.name, name), file)
                file.seek(0)
                target.put_object(bucket.name, name, file, details.size,
                               content_type=details.content_type or "application/octet-stream", metadata=own)
            if digest_into(target.get_object(bucket.name, name)) != expected:
                # Not the name: it holds the hospital's and the file's number.
                raise SystemExit(f"File {files + 1} in {bucket.name} arrived damaged. Run this again.")
            files, size = files + 1, size + details.size
    return files, size


def main() -> None:
    old_host = os.environ["OLD_FILES_HOST"].removeprefix("https://").rstrip("/")
    # HTTPS only: patients' files cross the internet here.
    old = Minio(old_host, os.environ["OLD_FILES_USER"], os.environ["OLD_FILES_PASSWORD"], secure=True)
    here = Minio("minio:9000", os.environ["MINIO_ROOT_USER"], os.environ["MINIO_ROOT_PASSWORD"], secure=False)
    files, size = copy(here, old) if sys.argv[1:] == ["back"] else copy(old, here)
    print(f"Copied {files} files, {size:,} bytes, and read each one back.")


if __name__ == "__main__":
    main()
