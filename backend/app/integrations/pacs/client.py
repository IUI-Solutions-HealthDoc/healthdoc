"""Orthanc / DICOMweb PACS client (QIDO-RS, WADO-RS viewer link, MWL lookup).

Configured via optional `ORTHANC_BASE_URL` (e.g. `http://orthanc:8042`). When
unset, calls fail gracefully with `None` / empty lists so facilities without a
local PACS server continue operating cleanly with MinIO scan attachments.
"""
from __future__ import annotations

import logging
import os
from typing import Any

import httpx

logger = logging.getLogger(__name__)


def orthanc_base_url() -> str | None:
    raw = os.environ.get("ORTHANC_BASE_URL", "").strip()
    return raw.rstrip("/") if raw else None


def _orthanc_auth() -> tuple[str, str] | None:
    user = os.environ.get("ORTHANC_USERNAME", "").strip()
    pw = os.environ.get("ORTHANC_PASSWORD", "").strip()
    return (user, pw) if user and pw else None


async def lookup_study_by_accession(accession_number: str) -> str | None:
    """Query Orthanc DICOMweb QIDO-RS for StudyInstanceUID matching accession_number."""
    base = orthanc_base_url()
    if not base or not accession_number:
        return None
    url = f"{base}/dicom-web/studies"
    try:
        async with httpx.AsyncClient(timeout=8.0, auth=_orthanc_auth()) as client:
            resp = await client.get(url, params={"AccessionNumber": accession_number})
            resp.raise_for_status()
            studies: list[dict[str, Any]] = resp.json()
            if not studies:
                return None
            uid_attr = studies[0].get("0020000D", {})
            vals = uid_attr.get("Value") or []
            return str(vals[0]) if vals else None
    except Exception:
        logger.warning("Orthanc QIDO-RS lookup failed for accession=%s", accession_number, exc_info=True)
        return None


def ohif_viewer_url(study_uid: str) -> str | None:
    """Return configured OHIF / Stone viewer URL for a StudyInstanceUID, if any."""
    viewer = os.environ.get("PACS_VIEWER_BASE_URL", "").strip().rstrip("/")
    if not viewer or not study_uid:
        return None
    return f"{viewer}/viewer?StudyInstanceUIDs={study_uid}"
