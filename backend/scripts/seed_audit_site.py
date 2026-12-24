"""Fill a separate, empty HealthDoc installation for a security auditor.

An auditor attacks what they test, so they get a site of their own, never the
one that holds patients. This gives it:

- one account for every role at a first hospital, with a random password each;
- a second hospital with three accounts and two patients, so the auditor can
  try to reach one hospital's records from the other.

`python -m scripts.seed_demo_clinic` then adds a day of invented patients.
See deploy/railway/AUDIT-SITE.md.

It refuses to run where any other hospital exists. That is what keeps it off
the live site. Running it again adds what is missing and changes no password.

    python -m scripts.seed_audit_site --credentials-out /tmp/audit-logins.csv
"""
from __future__ import annotations

import argparse
import asyncio
import csv
import os
import secrets
import string
import sys
import uuid
from datetime import UTC, datetime
from typing import TextIO

import httpx
from sqlalchemy import select, text

# Registers every mapped model, as in seed_demo_clinic.
import app.main  # noqa: F401
from app.common.db import SessionLocal
from app.departments.models import Department
from app.opd.models import Visit
from app.patients.models import Patient
from app.patients.service import generate_uhid
from app.users.models import Facility, User
from app.users.service import KeycloakAdmin
from scripts.seed_dev_data import DISPLAY_NAMES, MONITOR_LOGINS, seed, seed_monitors

FIRST_HOSPITAL = "DEV001"  # seed_dev_data's code
SECOND_HOSPITAL = "AUDIT2"

#: Same accounts and roles as scripts/dev_setup.sh.
FIRST_LOGINS = {
    "dev.receptionist": "receptionist", "dev.doctor": "doctor", "dev.nurse": "nurse",
    "dev.labtech": "lab_tech", "dev.radiology": "radiology_tech", "dev.pharmacist": "pharmacist",
    "dev.admin": "admin", "dev.auditor": "auditor", "dev.patient": "patient", "dev.hod": "hod",
    "dev.emergency": "emergency", "dev.billing": "billing", "dev.supervisor": "supervisor",
    # Merging two patient files needs two different supervisors.
    "dev.supervisor2": "supervisor", "dev.superadmin": "superadmin", "dev.monitor": "monitor",
}
SECOND_LOGINS = {
    "audit2.receptionist": ("Second Hospital Receptionist", "receptionist"),
    "audit2.doctor": ("Second Hospital Doctor", "doctor"),
    "audit2.admin": ("Second Hospital Admin", "admin"),
}
SECOND_PATIENTS = (("Audit Patient One", "male", 41), ("Audit Patient Two", "female", 35))


def new_password() -> str:
    """Random, and always has every kind of character the realm policy asks for."""
    kinds = (string.ascii_uppercase, string.ascii_lowercase, string.digits, "@#%*!")
    kinds += (string.ascii_letters + string.digits,) * 16
    return "".join(secrets.choice(kind) for kind in kinds)


async def refuse_if_in_use(db) -> None:
    codes = set((await db.execute(select(Facility.code))).scalars())
    others = sorted(codes - {FIRST_HOSPITAL, SECOND_HOSPITAL})
    if others:
        raise SystemExit(f"Refusing: this database already holds {', '.join(others)}. "
                         "Run this only on a new, empty installation made for an audit.")


async def ensure_login(admin: KeycloakAdmin, out: csv.DictWriter, file: TextIO,
                       username: str, full_name: str, role: str) -> str:
    """The Keycloak id for this account, creating it if needed."""
    async with httpx.AsyncClient(timeout=10) as client:
        token = await admin._token(client)  # noqa: SLF001 -- same admin session create_user uses
        found = await client.get(
            f"{admin.base}/admin/realms/{admin.realm}/users",
            params={"username": username, "exact": "true"},
            headers={"Authorization": f"Bearer {token}"},
        )
        found.raise_for_status()
        rows = found.json()
    if rows:
        print(f"  {username}: already there, password unchanged")
        return rows[0]["id"]
    password = new_password()
    subject = await admin.create_user(
        username=username, full_name=full_name, email=f"{username}@healthdoc.example",
        temporary_password=password, roles=[role],
    )
    out.writerow({"username": username, "role": role, "password": password})
    # Keep each password even if a later step fails: it is stored nowhere else.
    file.flush()
    return subject


async def seed_second_hospital(subjects: dict[str, str]) -> None:
    async with SessionLocal() as db, db.begin():
        facility = (await db.execute(
            select(Facility).where(Facility.code == SECOND_HOSPITAL))).scalar_one_or_none()
        if facility is not None:
            return
        facility = Facility(id=uuid.uuid4(), code=SECOND_HOSPITAL, name="Second Audit Hospital",
                            name_hi="दूसरा ऑडिट अस्पताल", state_code="DL", district="New Delhi",
                            timezone="Asia/Kolkata", facility_type="hospital", ownership="government",
                            is_active=True)
        db.add(facility)
        await db.flush()
        department = Department(id=uuid.uuid4(), name="General Medicine", name_hi="जनरल मेडिसिन",
                                code="GENMED", facility_id=facility.id)
        db.add(department)
        await db.flush()
        users = {}
        for username, (full_name, role) in SECOND_LOGINS.items():
            users[role] = User(id=uuid.uuid4(), keycloak_sub=subjects[username], username=username,
                               full_name=full_name, email=f"{username}@healthdoc.example",
                               facility_id=facility.id, is_active=True,
                               department_id=department.id if role == "doctor" else None)
            db.add(users[role])
        await db.flush()
        now = datetime.now(UTC)
        for number, (name, sex, age) in enumerate(SECOND_PATIENTS, 1):
            patient = Patient(
                id=uuid.uuid4(), facility_id=facility.id, full_name=name, sex=sex, age_years=age,
                mobile=f"900000000{number}", identity_path="demographics_only",
                identity_status="identity_unverified", created_by=users["receptionist"].id,
                uhid=await generate_uhid(db, facility.state_code, facility.code, facility.timezone),
            )
            db.add(patient)
            await db.flush()
            db.add(Visit(id=uuid.uuid4(), patient_id=patient.id, facility_id=facility.id,
                         department_id=department.id, visit_number=f"VST-AUDIT2-{number:04d}",
                         visit_type="opd", status="in_service", visit_date=now,
                         created_by=users["receptionist"].id))


async def run(credentials_out: str) -> None:
    async with SessionLocal() as db:
        await refuse_if_in_use(db)
    admin = KeycloakAdmin()
    # Readable by this user only, and never over an earlier list.
    try:
        descriptor = os.open(credentials_out, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        raise SystemExit(f"{credentials_out} already exists. Name a new file.") from None
    with os.fdopen(descriptor, "w", newline="", encoding="utf-8") as file:
        out = csv.DictWriter(file, fieldnames=["username", "role", "password"])
        out.writeheader()
        first = [(name, await ensure_login(admin, out, file, name, DISPLAY_NAMES.get(name, "Dev Monitor"), role))
                 for name, role in FIRST_LOGINS.items()]
        second = {name: await ensure_login(admin, out, file, name, full_name, role)
                  for name, (full_name, role) in SECOND_LOGINS.items()}
    await seed([login for login in first if login[0] not in MONITOR_LOGINS])
    await seed_monitors([login for login in first if login[0] in MONITOR_LOGINS])
    await seed_second_hospital(second)
    async with SessionLocal() as db:
        hospitals = (await db.execute(text(
            "SELECT f.code, count(u.id) FROM facilities f LEFT JOIN users u ON u.facility_id = f.id"
            " GROUP BY f.code ORDER BY f.code"))).all()
    for code, staff in hospitals:
        print(f"{code}: {staff} accounts")
    print(f"Passwords of the accounts just created are in {credentials_out}. "
          "Hand them over privately, then delete the file.")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--credentials-out", required=True, metavar="FILE",
                        help="new file for the generated passwords")
    asyncio.run(run(parser.parse_args().credentials_out))
    return 0


if __name__ == "__main__":
    sys.exit(main())
