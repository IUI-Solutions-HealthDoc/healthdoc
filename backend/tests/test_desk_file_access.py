"""What the front desk may do with files. MinIO is replaced: the rules under test
are the router's and the service's, not the object store's."""
from __future__ import annotations

import uuid
from datetime import UTC, datetime

import httpx
import pytest
from fastapi import FastAPI
from sqlalchemy import func, select

from app.auth.deps import AuthUser, DbUser, get_current_db_user, get_current_user
from app.common.db import get_db
from app.common.enums import ScanStatus
from app.files import service
from app.files.models import FileRecord
from app.files.router import router
from app.patients.models import Patient

pytestmark = pytest.mark.asyncio

_PDF = b"%PDF-1.4\n" + b"0" * 64


class _Store:
    def __init__(self) -> None:
        self.puts = 0

    def put_object(self, *_args, **_kwargs) -> None:
        self.puts += 1

    def remove_object(self, *_args) -> None:
        pass


@pytest.fixture
def store(monkeypatch) -> _Store:
    store = _Store()

    async def clean(*_args, **_kwargs):
        return ScanStatus.SKIPPED

    monkeypatch.setattr(service, "ensure_bucket", lambda _bucket: None)
    monkeypatch.setattr(service, "get_minio_client", lambda: store)
    monkeypatch.setattr(service, "require_clean", clean)
    return store


@pytest.fixture
async def desk(db, seed, store):
    department, _, user = seed
    caller = DbUser(id=user.id, keycloak_sub=user.keycloak_sub, username=user.username,
                    facility_id=department.facility_id, roles=["receptionist"])
    app = FastAPI()
    app.include_router(router)

    async def session():
        yield db

    app.dependency_overrides[get_db] = session
    app.dependency_overrides[get_current_db_user] = lambda: caller
    app.dependency_overrides[get_current_user] = lambda: AuthUser(sub=user.keycloak_sub, roles=caller.roles)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://test") as client:
        yield client, caller


async def _patient(db, caller, **extra) -> Patient:
    patient = Patient(
        id=uuid.uuid4(), uhid=f"T-{uuid.uuid4().hex[:10]}", full_name="File Patient", sex="unknown",
        age_years=40, identity_path="demographics_only", facility_id=caller.facility_id,
        created_by=caller.id, **extra,
    )
    db.add(patient)
    await db.flush()
    return patient


async def _upload(client, key: str | None = None, **form):
    return await client.post(
        "/files/upload", files={"upload": ("scan.pdf", _PDF, "application/pdf")},
        data={"owner_module": "patients", **form},
        headers={"Idempotency-Key": key or str(uuid.uuid4())},
    )


async def test_the_desk_files_registration_papers_but_not_order_attachments(desk) -> None:
    client, _ = desk
    assert (await _upload(client)).status_code == 201
    assert (await _upload(client, owner_module="consent")).status_code == 201
    refused = await _upload(client, owner_module="orders")
    assert refused.status_code == 403
    assert refused.json()["detail"]["code"] == "owner_module_not_permitted"


async def test_an_order_attachment_reads_as_absent_to_the_desk(db, desk) -> None:
    client, caller = desk
    record = FileRecord(
        id=uuid.uuid4(), bucket="b", object_key="k", original_name="report.pdf",
        content_type="application/pdf", size_bytes=1, sha256="0" * 64, owner_module="orders",
        facility_id=caller.facility_id, uploaded_by=caller.id, sensitivity="normal",
        scan_status="skipped",
    )
    db.add(record)
    await db.flush()
    assert (await client.get(f"/files/{record.id}")).status_code == 404
    assert (await client.get(f"/files/{record.id}/download-url")).status_code == 404
    caller.roles = ["doctor"]
    assert (await client.get(f"/files/{record.id}")).status_code == 200


async def test_a_retried_upload_does_not_store_a_second_copy(db, desk, store) -> None:
    client, _ = desk
    missing = await client.post(
        "/files/upload", files={"upload": ("scan.pdf", _PDF, "application/pdf")},
        data={"owner_module": "patients"},
    )
    assert missing.status_code == 400
    first = await _upload(client, "same-key")
    again = await _upload(client, "same-key")
    assert again.json() == first.json()
    assert store.puts == 1
    assert await db.scalar(select(func.count()).select_from(FileRecord)) == 1
    changed = await _upload(client, "same-key", sensitivity="normal", owner_module="consent")
    assert changed.status_code == 409
    assert changed.json()["detail"]["code"] == "idempotency_key_reuse"


async def test_nothing_is_filed_on_a_deleted_or_merged_chart(db, desk, store) -> None:
    client, caller = desk
    kept = await _patient(db, caller)
    deleted = await _patient(db, caller, deleted_at=datetime.now(UTC))
    merged = await _patient(db, caller, status="merged", merged_into_patient_id=kept.id)
    assert (await _upload(client, patient_id=str(deleted.id))).status_code == 404
    refused = await _upload(client, patient_id=str(merged.id))
    assert refused.status_code == 409
    assert refused.json()["detail"]["merged_into_patient_id"] == str(kept.id)
    assert kept.uhid in refused.json()["detail"]["message"]
    assert store.puts == 0
    assert (await _upload(client, patient_id=str(kept.id))).status_code == 201
