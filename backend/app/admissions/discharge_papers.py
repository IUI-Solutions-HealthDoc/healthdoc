"""What the ward should know before a discharge, and the summary it hands over.

A nurse could discharge a patient whose doctor had not asked for it, and the
form said nothing about that or about a bill nobody had issued. The summary
could not be printed at all: only a patient with a portal login ever saw it.
"""
from __future__ import annotations

from datetime import datetime
from html import escape
from uuid import UUID
from zoneinfo import ZoneInfo

from sqlalchemy import and_, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.admissions.models import (
    Admission,
    AdmissionChecklistTask,
    ClinicalDisposition,
    Discharge,
)
from app.billing.models import Invoice
from app.users.models import Facility, User

#: Leaving as planned needs a doctor's decision. A patient who dies, absconds
#: or leaves against advice doesn't wait for one.
PLANNED = ("discharged", "transferred")

_TYPE_LABEL = {
    "discharged": "Discharged",
    "dama": "Left against medical advice",
    "deceased": "Deceased",
    "absconded": "Absconded",
    "transferred": "Transferred to another facility",
}


async def doctor_decision(db: AsyncSession, admission: Admission) -> dict | None:
    """The open request to discharge or transfer this patient, if there is one."""
    row = (
        await db.execute(
            select(ClinicalDisposition, User.full_name)
            .outerjoin(User, User.id == ClinicalDisposition.created_by)
            .where(
                ClinicalDisposition.disposition_type.in_(("discharge", "transfer")),
                ClinicalDisposition.status == "pending",
                or_(
                    ClinicalDisposition.visit_id == admission.visit_id,
                    # Another visit's request counts only if it is about this stay.
                    and_(
                        ClinicalDisposition.patient_id == admission.patient_id,
                        ClinicalDisposition.created_at >= admission.admitted_at,
                    ),
                ),
            )
            .order_by(ClinicalDisposition.created_at.desc())
            .limit(1)
        )
    ).first()
    if row is None:
        return None
    decision, name = row
    return {"doctor_name": name, "decided_at": decision.created_at, "reason": decision.reason}


async def open_mandatory_items(db: AsyncSession, admission_id: UUID) -> list[str]:
    rows = await db.execute(
        select(AdmissionChecklistTask.title).where(
            AdmissionChecklistTask.admission_id == admission_id,
            AdmissionChecklistTask.is_mandatory.is_(True),
            AdmissionChecklistTask.status == "pending",
        )
    )
    return list(rows.scalars())


async def bill_status(db: AsyncSession, visit_id: UUID) -> str:
    """none | not_issued | unpaid | settled. Said, never enforced (ADR 0002)."""
    statuses = set(
        (
            await db.execute(
                select(Invoice.status).where(
                    Invoice.visit_id == visit_id, Invoice.status != "cancelled"
                )
            )
        ).scalars()
    )
    if not statuses:
        return "none"
    if "draft" in statuses:
        return "not_issued"
    if statuses & {"issued", "partially_paid"}:
        return "unpaid"
    return "settled"


def _day(value: datetime | None, zone: ZoneInfo) -> str:
    return value.astimezone(zone).strftime("%d %b %Y, %I:%M %p") if value else "—"


def summary_html(
    *,
    chart: dict,
    discharge: Discharge,
    facility: Facility,
    prepared_by: str | None,
) -> str:
    """One printable page, holding only what was recorded."""
    zone = ZoneInfo(facility.timezone or "Asia/Kolkata")
    patient, stay = chart["patient"], chart["admission"]
    admitted = datetime.fromisoformat(stay["admitted_at"]) if stay["admitted_at"] else None

    def cell(label: str, value: object) -> str:
        return f"<div><strong>{label}:</strong> {escape(str(value)) if value not in (None, '') else '—'}</div>"

    def section(title: str, body: str) -> str:
        return f"<h3>{title}</h3>{body}" if body else ""

    age_sex = " / ".join(
        str(part)
        for part in (
            f"{patient['age_years']} years" if patient["age_years"] is not None else None,
            (patient["sex"] or "").capitalize() or None,
        )
        if part
    )
    diagnoses = "".join(
        f"<li>{escape(d['diagnosis_text'] or '')}"
        f"{' (' + escape(d['icd_code']) + ')' if d['icd_code'] else ''}</li>"
        for d in chart["diagnoses"]
    )
    medicines = "".join(
        "<tr>"
        + "".join(
            f"<td>{escape(str(value)) if value not in (None, '') else '—'}</td>"
            for value in (
                m["medicine_name"], m["dosage"], m["route"], m["frequency"],
                f"{m['duration_days']} days" if m["duration_days"] else None, m["instructions"],
            )
        )
        + "</tr>"
        for m in chart["medications"]
        if m["status"] not in ("stopped", "cancelled")
    )
    follow_up = discharge.follow_up_date.strftime("%d %b %Y") if discharge.follow_up_date else None
    place = ", ".join(part for part in (facility.block, facility.district) if part)
    return f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Discharge summary {escape(patient['uhid'] or '')}</title>
<style>body{{font-family:system-ui,sans-serif;max-width:780px;margin:24px auto;color:#111;font-size:13px}}
h2,h3{{margin:0}}h3{{margin-top:18px;font-size:14px;border-bottom:1px solid #d1d5db;padding-bottom:4px}}
table{{width:100%;border-collapse:collapse;margin-top:8px}}th,td{{border:1px solid #d1d5db;padding:6px;text-align:left}}th{{background:#f3f4f6}}
.meta{{display:grid;grid-template-columns:1fr 1fr;gap:6px;border:1px solid #e5e7eb;padding:12px;border-radius:8px;margin-top:12px}}
.text{{white-space:pre-wrap;margin:8px 0}}.sign{{display:flex;justify-content:space-between;margin-top:56px}}.sign div{{border-top:1px solid #111;padding-top:4px;width:40%}}</style>
</head><body>
<h2>{escape(facility.name)}</h2>{f'<div>{escape(place)}</div>' if place else ''}
<p><strong>Discharge summary</strong></p>
<div class="meta">
{cell('Patient', patient['full_name'])}{cell('Patient number', patient['uhid'])}
{cell('Age / sex', age_sex)}{cell('Ward / bed', f"{stay['ward_name']} / {stay['bed_number']}")}
{cell('Admitted', _day(admitted, zone))}{cell('Left', _day(discharge.discharged_at, zone))}
{cell('Outcome', _TYPE_LABEL.get(discharge.discharge_type, discharge.discharge_type))}{cell('Follow-up', follow_up)}
{cell('Sent to', discharge.destination_facility_name) if discharge.destination_facility_name else ''}
</div>
{section('Reason for admission', f'<p class="text">{escape(stay["reason"])}</p>' if stay['reason'] else '')}
{section('Diagnosis', f'<ul>{diagnoses}</ul>' if diagnoses else '')}
<h3>Summary</h3><p class="text">{escape(discharge.discharge_summary or 'Not recorded')}</p>
{section('Medicines prescribed during the stay', '<table><thead><tr><th>Medicine</th><th>Dose</th><th>Route</th><th>How often</th><th>For</th><th>Instructions</th></tr></thead><tbody>' + medicines + '</tbody></table>' if medicines else '')}
<p style="margin-top:18px">Entered by: {escape(prepared_by or '—')}</p>
<div class="sign"><div>Doctor's name and signature</div><div>Patient or attendant</div></div>
</body></html>"""
